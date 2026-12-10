/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Win32 input-method switching for Vim mode. Kept in the main process because
 *  the renderer cannot suppress IME composition from JavaScript — by the time a
 *  Normal-mode keydown arrives as `keyCode === 229` the IME already owns it.
 *
 *  Two mechanisms, tried in order:
 *  - Keyboard layout: `LoadKeyboardLayoutW` + `WM_INPUTLANGCHANGEREQUEST` (what
 *    im-select does). Works when en-US is installed beside the Chinese layout.
 *  - IME conversion mode: `ImmSetConversionStatus` on the focused window's input
 *    context, i.e. the Shift in/out of a TSF IME such as Microsoft Pinyin. Used
 *    when the en-US layout cannot be loaded.
 *
 *  Non-Windows platforms are a silent no-op. Every failure path is logged, not
 *  thrown: Vim mode must keep working when the OS refuses to switch.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, toDisposable, type IDisposable, type ILogger } from '@universe-editor/platform'
import type { IVimInputMethodService } from '../../../shared/ipc/vimInputMethodService.js'

const IME_CMODE_NATIVE = 0x0001
// 0 = load the layout without activating it on the calling (main) thread; the
// activation itself is the WM_INPUTLANGCHANGEREQUEST below, targeted at the
// foreground window. KLF_ACTIVATE would also flip every other window's IME.
const KLF_LOAD_ONLY = 0
const WM_INPUTLANGCHANGEREQUEST = 0x0050
export const WM_INPUTLANGCHANGE = 0x0051
const EN_US_KLID = '00000409'
const HOOK_REASSERT_WINDOW_MS = 500
const MAX_HOOK_REASSERTS = 3

/** Minimal BrowserWindow surface needed to observe OS input-language switches. */
export interface InputMethodTrackedWindow {
  hookWindowMessage?(message: number, callback: (wParam: Buffer, lParam: Buffer) => void): void
  unhookWindowMessage?(message: number): void
  isDestroyed?(): boolean
  isFocused?(): boolean
  once?(event: 'closed', listener: () => void): unknown
  removeListener?(event: 'closed', listener: () => void): unknown
}

export interface Win32Imports {
  GetForegroundWindow(): number
  GetWindowThreadProcessId(hwnd: number, processId: [number | null]): number
  GetCurrentThreadId(): number
  GetKeyboardLayout(threadId: number): number
  LoadKeyboardLayoutW(klid: string, flags: number): number
  PostMessageW(hwnd: number, message: number, wParam: number, lParam: number): number
  AttachThreadInput(attach: number, attachTo: number, attachFlag: number): number
  ImmGetContext(hwnd: number): number
  ImmGetConversionStatus(
    himc: number,
    conversion: [number | null],
    sentence: [number | null],
  ): number
  ImmSetConversionStatus(himc: number, conversion: number, sentence: number): number
  ImmReleaseContext(hwnd: number, himc: number): number
}

type SavedInputMethod =
  | { readonly kind: 'layout'; readonly hwnd: number; readonly hkl: number }
  | { readonly kind: 'conversion'; readonly hwnd: number }

let win32Promise: Promise<Win32Imports | null> | null = null

function loadWin32(logger: ILogger): Promise<Win32Imports | null> {
  win32Promise ??= (async () => {
    if (process.platform !== 'win32') return null
    try {
      // Lazy: koffi is a native module, and non-Windows builds should never
      // touch it just to have Vim mode available.
      const koffi = (await import('koffi')).default
      const user32 = koffi.load('user32.dll')
      const imm32 = koffi.load('imm32.dll')
      const kernel32 = koffi.load('kernel32.dll')
      return {
        GetForegroundWindow: user32.func('uintptr_t __stdcall GetForegroundWindow()'),
        GetWindowThreadProcessId: user32.func(
          'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *lpdwProcessId)',
        ),
        GetCurrentThreadId: kernel32.func('uint32_t __stdcall GetCurrentThreadId()'),
        GetKeyboardLayout: user32.func('uintptr_t __stdcall GetKeyboardLayout(uint32_t idThread)'),
        LoadKeyboardLayoutW: user32.func(
          'uintptr_t __stdcall LoadKeyboardLayoutW(const char16_t *pwszKLID, uint32_t Flags)',
        ),
        PostMessageW: user32.func(
          'int __stdcall PostMessageW(uintptr_t hWnd, uint32_t Msg, uintptr_t wParam, intptr_t lParam)',
        ),
        AttachThreadInput: user32.func(
          'int __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int fAttach)',
        ),
        ImmGetContext: imm32.func('uintptr_t __stdcall ImmGetContext(uintptr_t hwnd)'),
        ImmGetConversionStatus: imm32.func(
          'int __stdcall ImmGetConversionStatus(uintptr_t himc, _Out_ uint32_t *conversion, _Out_ uint32_t *sentence)',
        ),
        ImmSetConversionStatus: imm32.func(
          'int __stdcall ImmSetConversionStatus(uintptr_t himc, uint32_t conversion, uint32_t sentence)',
        ),
        ImmReleaseContext: imm32.func(
          'int __stdcall ImmReleaseContext(uintptr_t hwnd, uintptr_t himc)',
        ),
      } as unknown as Win32Imports
    } catch (error) {
      logger.warn('[vim] input method support unavailable', error)
      return null
    }
  })()
  return win32Promise
}

export class VimInputMethodMainService implements IVimInputMethodService, IDisposable {
  readonly _serviceBrand: undefined
  private saved: SavedInputMethod | null = null
  private englishHeld = false
  private suspended = false
  private activeHwnd = 0
  private hookReassertCount = 0
  private hookReassertWindowStart = 0
  private disposed = false
  private readonly trackedWindows = new Set<IDisposable>()
  private readonly loadApi: () => Promise<Win32Imports | null>
  private readonly now: () => number

  constructor(
    private readonly logger: ILogger,
    loadApi?: () => Promise<Win32Imports | null>,
    now: () => number = Date.now,
  ) {
    this.loadApi = loadApi ?? (() => loadWin32(this.logger))
    this.now = now
  }

  /**
   * Watch a window's `WM_INPUTLANGCHANGE` so OS-level switches (`Win+Space`,
   * `Alt+Shift`, taskbar indicator) while Vim holds English are pulled back
   * immediately without overwriting the input method to restore on leave.
   */
  trackWindow(win: InputMethodTrackedWindow): IDisposable {
    if (this.disposed || typeof win.hookWindowMessage !== 'function') {
      return Disposable.None
    }
    let cleanedUp = false
    const onClosed = (): void => {
      handle.dispose()
    }
    const handle = toDisposable(() => {
      if (cleanedUp) return
      cleanedUp = true
      this.trackedWindows.delete(handle)
      win.removeListener?.('closed', onClosed)
      if (win.isDestroyed?.() !== true) {
        win.unhookWindowMessage?.(WM_INPUTLANGCHANGE)
      }
    })
    win.hookWindowMessage(WM_INPUTLANGCHANGE, () => {
      void this.onInputLanguageChanged(win)
    })
    win.once?.('closed', onClosed)
    this.trackedWindows.add(handle)
    return handle
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.englishHeld = false
    this.suspended = false
    this.activeHwnd = 0
    for (const tracked of [...this.trackedWindows]) tracked.dispose()
    this.trackedWindows.clear()
  }

  async switchToEnglish(): Promise<boolean> {
    if (this.disposed) return false
    const api = await this.loadApi()
    if (api === null || this.disposed) return false
    // A suspended hold was released for a Vim-owned text input; re-holding must
    // not let the input's hand-picked layout replace the Insert restore target.
    if (this.suspended) {
      this.suspended = false
      return this.reassertEnglish(api, false)
    }
    // Once English is held (or a previous switch is still waiting to restore),
    // re-check what is really active without clobbering the state to restore.
    if (this.englishHeld || this.saved !== null) return this.reassertEnglish(api)
    try {
      const { hwnd, threadId } = this.resolveTarget(api)
      if (hwnd === 0 || threadId === 0) return false

      const currentHkl = api.GetKeyboardLayout(threadId)
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl !== 0) {
        if (currentHkl !== englishHkl) {
          if (api.PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, englishHkl) === 0) {
            this.logger.warn(`[vim] failed to request input-language change for hwnd ${hwnd}`)
            return false
          }
          this.saved = { kind: 'layout', hwnd, hkl: currentHkl }
        }
        this.englishHeld = true
        this.activeHwnd = hwnd
        return true
      }

      // No en-US layout installed: flip the IME's own Chinese/English mode.
      const outcome = this.setConversionMode(api, hwnd, false)
      if (outcome === 'failed') {
        this.logger.warn('[vim] could not switch the IME to English (no en-US layout)')
        return false
      }
      // Already English: nothing to restore later, but English is active.
      if (outcome === 'changed') this.saved = { kind: 'conversion', hwnd }
      this.englishHeld = true
      this.activeHwnd = hwnd
      return true
    } catch (error) {
      this.logger.warn('[vim] failed to switch input method to English', error)
      return false
    }
  }

  /**
   * Release the English hold while a Vim-owned text input (the flash pattern
   * box) owns focus. The box must open in English, but the user may switch by
   * hand, and that choice is not the IME Insert restores: `saved` is kept as is
   * and the next `switchToEnglish()` re-holds English without replacing it.
   */
  async suspend(): Promise<void> {
    if (this.disposed) return
    const api = await this.loadApi()
    if (api === null || this.disposed) return
    // Normal already asked for English; a quick Esc -> s can reach us before
    // the OS applied it, so apply it here without touching the saved target.
    // A failure is best-effort: stay suspended anyway, or the language-change
    // hook would pull the box back to English the moment the user picks Chinese.
    this.reassertEnglish(api, false)
    this.suspended = true
    this.englishHeld = false
    this.activeHwnd = 0
  }

  /**
   * Window a switch/restore should target. The global foreground window is only
   * trusted when it belongs to this process: right after Win+Space the IME's own
   * UI window can be foreground, and saving that hwnd (or its layout) would
   * poison the restore target into a window that soon disappears.
   */
  private resolveTarget(api: Win32Imports): { hwnd: number; threadId: number } {
    const foreground = api.GetForegroundWindow()
    if (foreground !== 0) {
      const processId: [number | null] = [null]
      const threadId = api.GetWindowThreadProcessId(foreground, processId)
      if (threadId !== 0 && (processId[0] === null || processId[0] === process.pid)) {
        return { hwnd: foreground, threadId }
      }
    }
    const fallback = this.activeHwnd !== 0 ? this.activeHwnd : (this.saved?.hwnd ?? 0)
    if (fallback === 0) return { hwnd: 0, threadId: 0 }
    return { hwnd: fallback, threadId: api.GetWindowThreadProcessId(fallback, [null]) }
  }

  /**
   * English was claimed earlier; make sure it still is, without losing the state
   * to restore. `rememberHandPicked` is false when re-holding after a suspended
   * text input: the layout picked inside that input must not become Insert's
   * restore target.
   */
  private reassertEnglish(api: Win32Imports, rememberHandPicked = true): boolean {
    try {
      const { hwnd, threadId } = this.resolveTarget(api)
      if (hwnd === 0) return false
      if (this.saved?.kind === 'conversion') {
        const outcome = this.setConversionMode(api, hwnd, false)
        if (outcome === 'failed') return false
        // The user may have flipped the IME back to Chinese, or the saved target
        // may be gone: the window in use now is what Insert must restore.
        if (outcome === 'changed' && rememberHandPicked) {
          this.saved = { kind: 'conversion', hwnd }
        } else if (this.saved.hwnd !== hwnd) {
          this.saved = { ...this.saved, hwnd }
        }
        this.englishHeld = true
        this.activeHwnd = hwnd
        return true
      }
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl !== 0) {
        if (threadId === 0) return false
        const currentHkl = api.GetKeyboardLayout(threadId)
        if (currentHkl !== englishHkl) {
          if (api.PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, englishHkl) === 0) {
            this.logger.warn(`[vim] failed to re-request English for hwnd ${hwnd}`)
            return false
          }
          // The user picked this layout by hand while we held English: it is the
          // target Insert has to restore, so replace any stale saved state.
          if (rememberHandPicked) {
            this.saved = { kind: 'layout', hwnd, hkl: currentHkl }
          } else if (this.saved !== null && this.saved.hwnd !== hwnd) {
            this.saved = { ...this.saved, hwnd }
          }
        } else if (this.saved !== null && this.saved.hwnd !== hwnd) {
          // Still English: retarget the restore state at the window in use, so a
          // closed or stale saved hwnd cannot strand Insert in English.
          this.saved = { ...this.saved, hwnd }
        }
        this.englishHeld = true
        this.activeHwnd = hwnd
        return true
      }
      const outcome = this.setConversionMode(api, hwnd, false)
      if (outcome === 'failed') return false
      if (
        (outcome === 'changed' && rememberHandPicked) ||
        (this.saved !== null && this.saved.hwnd !== hwnd)
      ) {
        this.saved = { kind: 'conversion', hwnd }
      }
      this.englishHeld = true
      this.activeHwnd = hwnd
      return true
    } catch (error) {
      this.logger.warn('[vim] failed to re-assert English input method', error)
      return false
    }
  }

  private async onInputLanguageChanged(win: InputMethodTrackedWindow): Promise<void> {
    if (!this.englishHeld || this.disposed) return
    if (win.isDestroyed?.() === true || win.isFocused?.() === false) return
    const api = await this.loadApi()
    if (api === null || !this.englishHeld || this.disposed) return
    if (win.isDestroyed?.() === true || win.isFocused?.() === false) return
    try {
      const { hwnd, threadId } = this.resolveTarget(api)
      if (hwnd === 0 || threadId === 0) return
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl !== 0 && this.saved?.kind !== 'conversion') {
        const currentHkl = api.GetKeyboardLayout(threadId)
        if (currentHkl === englishHkl) {
          // Our own pull-back: keep the restore state, but point it at the window
          // the user is typing in now.
          if (this.saved !== null && this.saved.hwnd !== hwnd) {
            this.saved = { ...this.saved, hwnd }
          }
          return
        }
        if (!this.consumeHookReassertBudget()) return
        if (api.PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, englishHkl) === 0) {
          this.logger.warn(`[vim] failed to re-request English on language change for hwnd ${hwnd}`)
          return
        }
        // The user switched by hand while English was locked: remember it so
        // Insert restores the layout they actually chose.
        this.saved = { kind: 'layout', hwnd, hkl: currentHkl }
        return
      }
      const outcome = this.setConversionMode(api, hwnd, false, () =>
        this.consumeHookReassertBudget(),
      )
      if (outcome === 'failed') {
        this.logger.warn('[vim] failed to re-assert English conversion mode on language change')
      } else if (outcome === 'changed' || (this.saved !== null && this.saved.hwnd !== hwnd)) {
        this.saved = { kind: 'conversion', hwnd }
      }
    } catch (error) {
      this.logger.warn('[vim] failed to handle input-language change', error)
    }
  }

  private consumeHookReassertBudget(): boolean {
    const timestamp = this.now()
    if (timestamp - this.hookReassertWindowStart > HOOK_REASSERT_WINDOW_MS) {
      this.hookReassertWindowStart = timestamp
      this.hookReassertCount = 0
    }
    if (this.hookReassertCount >= MAX_HOOK_REASSERTS) {
      this.logger.warn('[vim] input language kept changing while locked; backing off')
      return false
    }
    this.hookReassertCount++
    return true
  }

  async restore(): Promise<void> {
    this.englishHeld = false
    this.suspended = false
    this.activeHwnd = 0
    const saved = this.saved
    if (saved === null) return
    const api = await this.loadApi()
    if (api === null) return
    // Restore where the user is typing now, not where Normal was entered: the
    // saved window may have been closed or belongs to another workbench window.
    // `saved` is cleared only once the OS accepted the restore: a transient
    // failure must stay retryable, or the user is stranded in English.
    try {
      const target = this.resolveTarget(api).hwnd || saved.hwnd
      if (saved.kind === 'layout') {
        if (api.PostMessageW(target, WM_INPUTLANGCHANGEREQUEST, 0, saved.hkl) === 0) {
          if (
            target === saved.hwnd ||
            api.PostMessageW(saved.hwnd, WM_INPUTLANGCHANGEREQUEST, 0, saved.hkl) === 0
          ) {
            this.logger.warn(`[vim] failed to restore input language for hwnd ${saved.hwnd}`)
            return
          }
        }
      } else if (this.setConversionMode(api, target, true) === 'failed') {
        if (target === saved.hwnd || this.setConversionMode(api, saved.hwnd, true) === 'failed') {
          this.logger.warn('[vim] failed to restore the IME conversion mode')
          return
        }
      }
      if (this.saved === saved) this.saved = null
    } catch (error) {
      this.logger.warn('[vim] failed to restore input method', error)
    }
  }

  /** `unchanged` means the IME was already in the requested mode. */
  private setConversionMode(
    api: Win32Imports,
    hwnd: number,
    native: boolean,
    beforeChange?: () => boolean,
  ): 'changed' | 'unchanged' | 'failed' {
    const threadId = api.GetWindowThreadProcessId(hwnd, [null])
    if (threadId === 0) return 'failed'
    const currentThread = api.GetCurrentThreadId()
    // The IME context lives on the window's UI thread; attach before touching it.
    const attached = api.AttachThreadInput(currentThread, threadId, 1) !== 0
    try {
      const himc = api.ImmGetContext(hwnd)
      if (himc === 0) return 'failed'
      try {
        const conversion: [number | null] = [null]
        const sentence: [number | null] = [null]
        if (api.ImmGetConversionStatus(himc, conversion, sentence) === 0) return 'failed'
        const currentConversion = conversion[0] ?? 0
        if (((currentConversion & IME_CMODE_NATIVE) !== 0) === native) return 'unchanged'
        if (beforeChange !== undefined && !beforeChange()) return 'unchanged'
        const nextConversion = native
          ? currentConversion | IME_CMODE_NATIVE
          : currentConversion & ~IME_CMODE_NATIVE
        return api.ImmSetConversionStatus(himc, nextConversion, sentence[0] ?? 0) !== 0
          ? 'changed'
          : 'failed'
      } finally {
        api.ImmReleaseContext(hwnd, himc)
      }
    } finally {
      if (attached) api.AttachThreadInput(currentThread, threadId, 0)
    }
  }
}
