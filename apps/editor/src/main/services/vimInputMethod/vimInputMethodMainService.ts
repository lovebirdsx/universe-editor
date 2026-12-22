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
import type {
  IVimInputMethodService,
  SuspendInputMethodOptions,
} from '../../../shared/ipc/vimInputMethodService.js'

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
// A posted layout switch normally reaches the OS within a frame.
const ENGLISH_SWITCH_PENDING_MS = 1000

/** Minimal BrowserWindow surface needed to observe OS input-language switches. */
export interface InputMethodTrackedWindow {
  hookWindowMessage?(message: number, callback: (wParam: Buffer, lParam: Buffer) => void): void
  unhookWindowMessage?(message: number): void
  isDestroyed?(): boolean
  isFocused?(): boolean
  on?(event: 'focus' | 'blur' | 'closed', listener: () => void): unknown
  removeListener?(event: 'focus' | 'blur' | 'closed', listener: () => void): unknown
  once?(event: 'closed', listener: () => void): unknown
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
  | { readonly kind: 'conversion'; readonly hwnd: number; readonly layoutHkl: number }

export type VimInputMethodDesired = 'english' | 'native' | 'suspended'

/**
 * Input-method state shared by every workbench window. Windows keeps the input
 * language per UI thread, and Electron creates all BrowserWindows on the same
 * thread, so per-window copies would fight each other. Background windows only
 * register `desired`; the focused window applies it.
 */
export class VimInputMethodSharedState {
  saved: SavedInputMethod | null = null
  englishHeld = false
  suspended = false
  /** Skip restoring saved if the user switches by hand during this suspension. */
  suspendedPreserveUserChoice = false
  /** A suspended session with preserveUserChoice saw the user change the layout. */
  manualChangeWhileSuspended = false
  /** The layout the user picked during a suspended session (0 when unknown). */
  manualLayoutHkl = 0
  /** A layout-switch request to English was posted but not observed yet. */
  englishSwitchPending = false
  englishSwitchPendingAt = 0
  activeHwnd = 0
  readonly desiredByOwner = new Map<object, VimInputMethodDesired>()
  focusedOwner: object | null = null
  /** False until any tracked window reports focus; keeps headless tests simple. */
  focusKnown = false
  /** Serializes OS switches across windows so background calls cannot interleave. */
  chain: Promise<void> = Promise.resolve()
}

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
  private hookReassertCount = 0
  private hookReassertWindowStart = 0
  private disposed = false
  private blurRestoreTimer: ReturnType<typeof setTimeout> | null = null
  private readonly trackedWindows = new Map<InputMethodTrackedWindow, IDisposable>()
  private readonly loadApi: () => Promise<Win32Imports | null>
  private readonly now: () => number
  /** Latest suspend policy, replayed when focus later applies a deferred suspend. */
  private pendingSuspendOptions: SuspendInputMethodOptions | undefined

  constructor(
    private readonly logger: ILogger,
    loadApi?: () => Promise<Win32Imports | null>,
    now: () => number = Date.now,
    private readonly shared: VimInputMethodSharedState = new VimInputMethodSharedState(),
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
    if (
      this.disposed ||
      (typeof win.hookWindowMessage !== 'function' && typeof win.on !== 'function')
    ) {
      return Disposable.None
    }
    let cleanedUp = false
    const onClosed = (): void => {
      handle.dispose()
    }
    const onFocus = (): void => {
      this.handleWindowFocus()
    }
    const onBlur = (): void => {
      this.handleWindowBlur()
    }
    const handle = toDisposable(() => {
      if (cleanedUp) return
      cleanedUp = true
      this.trackedWindows.delete(win)
      win.removeListener?.('closed', onClosed)
      win.removeListener?.('focus', onFocus)
      win.removeListener?.('blur', onBlur)
      if (win.isDestroyed?.() !== true) {
        win.unhookWindowMessage?.(WM_INPUTLANGCHANGE)
      }
    })
    win.hookWindowMessage?.(WM_INPUTLANGCHANGE, (_wParam: Buffer, lParam: Buffer) => {
      const observedHkl = lParam.length >= 4 ? lParam.readUInt32LE(0) : 0
      void this.onInputLanguageChanged(win, observedHkl)
    })
    win.once?.('closed', onClosed)
    win.on?.('focus', onFocus)
    win.on?.('blur', onBlur)
    this.trackedWindows.set(win, handle)
    if (win.isFocused?.() === true) this.handleWindowFocus()
    return handle
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.shared.desiredByOwner.delete(this)
    if (this.shared.focusedOwner === this) this.shared.focusedOwner = null
    if (this.blurRestoreTimer !== null) {
      clearTimeout(this.blurRestoreTimer)
      this.blurRestoreTimer = null
    }
    for (const tracked of [...this.trackedWindows.values()]) tracked.dispose()
    this.trackedWindows.clear()
  }

  private handleWindowFocus(): void {
    if (this.disposed) return
    this.shared.focusKnown = true
    this.shared.focusedOwner = this
    if (this.blurRestoreTimer !== null) {
      clearTimeout(this.blurRestoreTimer)
      this.blurRestoreTimer = null
    }
    void this.applyDesired()
  }

  private handleWindowBlur(): void {
    if (this.disposed) return
    this.shared.focusKnown = true
    if (this.hasFocusedWindow() || this.shared.focusedOwner !== this) return
    this.shared.focusedOwner = null
    // Window switching fires blur before the next focus: let the new window
    // claim the IME first, and only restore once the app really lost focus.
    if (this.blurRestoreTimer !== null) clearTimeout(this.blurRestoreTimer)
    this.blurRestoreTimer = setTimeout(() => {
      this.blurRestoreTimer = null
      if (this.disposed || this.shared.focusedOwner !== null) return
      // Keep the baseline: a suspended surface still expects English when the
      // window comes back, and its later restore needs the saved method.
      void this.enqueue(() => this.doRestore(true))
    }, 0)
  }

  private hasFocusedWindow(): boolean {
    for (const win of this.trackedWindows.keys()) {
      if (win.isDestroyed?.() === true) continue
      if (win.isFocused?.() === true) return true
    }
    return false
  }

  switchToEnglish(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    this.shared.desiredByOwner.set(this, 'english')
    // A background window only registers its intent; returning true keeps the
    // renderer from treating the deferral as a platform failure.
    if (!this.shouldApply('english')) return Promise.resolve(true)
    return this.enqueue(async () => {
      // The queue may outlive the focus change that scheduled this operation.
      if (!this.shouldApply('english')) return true
      return this.doSwitchToEnglish()
    })
  }

  /**
   * Release the English hold while a Vim-owned text input (the flash pattern
   * box) owns focus. The box must open in English, but the user may switch by
   * hand, and that choice is not the IME Insert restores: `saved` is kept as is
   * and the next `switchToEnglish()` re-holds English without replacing it.
   */
  suspend(options?: SuspendInputMethodOptions): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.pendingSuspendOptions = options
    this.shared.desiredByOwner.set(this, 'suspended')
    if (!this.shouldApply('suspended')) return Promise.resolve()
    const suspendOptions = options
    return this.enqueue(async () => {
      if (this.shouldApply('suspended')) await this.doSuspend(suspendOptions)
    })
  }

  restore(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.shared.desiredByOwner.set(this, 'native')
    if (!this.shouldApply('native')) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.shouldApply('native')) await this.doRestore()
    })
  }

  private shouldApply(desired: VimInputMethodDesired): boolean {
    const shared = this.shared
    // No focus report yet (unit tests / early startup): behave as before.
    if (!shared.focusKnown) return true
    if (shared.focusedOwner === this) return true
    // No workbench window is focused: only give the IME back, never carry
    // English into another application.
    return shared.focusedOwner === null && desired === 'native'
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.shared.chain.then(operation, operation)
    this.shared.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private applyDesired(): Promise<void> {
    // Capture now: a focus event fires before the renderer declares its first
    // desired state, and reading it inside the queued task would apply a later
    // request's value a second time.
    const desired = this.shared.desiredByOwner.get(this)
    if (desired === undefined || !this.shouldApply(desired)) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.disposed || this.shared.desiredByOwner.get(this) !== desired) return
      if (!this.shouldApply(desired)) return
      if (desired === 'english') {
        await this.doSwitchToEnglish()
      } else if (desired === 'suspended') {
        await this.doSuspend(this.pendingSuspendOptions)
      } else {
        await this.doRestore()
      }
    })
  }

  private async doSwitchToEnglish(): Promise<boolean> {
    if (this.disposed) return false
    const api = await this.loadApi()
    if (api === null || this.disposed) return false
    // Focus moved while the API was loading: the intent stays registered and the
    // focus handler will apply it, so report success rather than a refusal.
    if (!this.shouldApply('english')) return true
    // A suspended hold was released for a Vim-owned text input; re-holding must
    // not let the input's hand-picked layout replace the Insert restore target.
    if (this.shared.suspended) {
      const preserve = this.shared.suspendedPreserveUserChoice
      const manualChanged = this.shared.manualChangeWhileSuspended
      const manualLayoutHkl = this.shared.manualLayoutHkl
      this.shared.suspended = false
      this.clearSuspendedSession()
      if (preserve && manualChanged) this.adoptUserChoiceBeforeRehold(api, manualLayoutHkl)
      return this.reassertEnglish(api, false)
    }
    // A fresh English hold ends any stale suspended policy (e.g. a failed
    // conditional restore that kept its saved target for a retry).
    this.clearSuspendedSession()
    // Once English is held (or a previous switch is still waiting to restore),
    // re-check what is really active without clobbering the state to restore.
    if (this.shared.englishHeld || this.shared.saved !== null) return this.reassertEnglish(api)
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
          this.markEnglishSwitchPending()
          this.shared.saved = { kind: 'layout', hwnd, hkl: currentHkl }
        } else {
          this.clearEnglishSwitchPending()
        }
        this.shared.englishHeld = true
        this.shared.activeHwnd = hwnd
        return true
      }

      // No en-US layout installed: flip the IME's own Chinese/English mode.
      const outcome = this.setConversionMode(api, hwnd, false)
      if (outcome === 'failed') {
        this.logger.warn('[vim] could not switch the IME to English (no en-US layout)')
        return false
      }
      // Already English: nothing to restore later, but English is active.
      if (outcome === 'changed') {
        this.shared.saved = { kind: 'conversion', hwnd, layoutHkl: currentHkl }
      }
      this.shared.englishHeld = true
      this.shared.activeHwnd = hwnd
      return true
    } catch (error) {
      this.logger.warn('[vim] failed to switch input method to English', error)
      return false
    }
  }

  private async doSuspend(options?: SuspendInputMethodOptions): Promise<void> {
    if (this.disposed) return
    const api = await this.loadApi()
    if (api === null || this.disposed || !this.shouldApply('suspended')) return
    const preserve = options?.preserveUserChoice === true
    // Replaying the same suspension (focus / desired replay) must not pull the
    // user's hand-picked layout back to English or reset their choice tracking.
    if (this.shared.suspended && this.shared.suspendedPreserveUserChoice && preserve) return
    // Normal already asked for English; a quick Esc -> s can reach us before
    // the OS applied it, so apply it here without replacing an existing saved
    // target. A missing target (first switch failed or was deferred) still
    // records the current method so leaving can restore it.
    // A failure is best-effort: stay suspended anyway, or the language-change
    // hook would pull the box back to English the moment the user picks Chinese.
    this.reassertEnglish(api, this.shared.saved === null)
    this.shared.suspended = true
    this.shared.suspendedPreserveUserChoice = preserve
    this.shared.manualChangeWhileSuspended = false
    this.shared.manualLayoutHkl = 0
    this.shared.englishHeld = false
    this.shared.activeHwnd = 0
  }

  /**
   * Re-holding English after a preserveUserChoice suspension must make the
   * user's hand-picked method the new restore target, not the pre-focus
   * baseline we deliberately skipped restoring.
   */
  private adoptUserChoiceBeforeRehold(api: Win32Imports, manualLayoutHkl: number): void {
    try {
      const { hwnd, threadId } = this.resolveTarget(api)
      if (hwnd === 0) return
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl !== 0) {
        const chosen =
          manualLayoutHkl !== 0
            ? manualLayoutHkl
            : threadId !== 0
              ? api.GetKeyboardLayout(threadId)
              : 0
        if (chosen === 0) return
        // The user ended on English by hand: there is nothing to restore later.
        this.shared.saved = chosen === englishHkl ? null : { kind: 'layout', hwnd, hkl: chosen }
        return
      }
      if (manualLayoutHkl === 0) return
      if (this.shared.saved?.kind === 'conversion') {
        this.shared.saved = { ...this.shared.saved, hwnd, layoutHkl: manualLayoutHkl }
      } else {
        this.shared.saved = { kind: 'layout', hwnd, hkl: manualLayoutHkl }
      }
    } catch (error) {
      this.logger.warn('[vim] failed to keep the hand-picked input method', error)
    }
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
    const fallback =
      this.shared.activeHwnd !== 0 ? this.shared.activeHwnd : (this.shared.saved?.hwnd ?? 0)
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
      if (this.shared.saved?.kind === 'conversion') {
        const currentHkl =
          threadId !== 0 ? api.GetKeyboardLayout(threadId) : this.shared.saved.layoutHkl
        const outcome = this.setConversionMode(api, hwnd, false)
        if (outcome === 'failed') return false
        // The user may have flipped the IME back to Chinese, or the saved target
        // may be gone: the window in use now is what Insert must restore.
        if (outcome === 'changed' && rememberHandPicked) {
          this.shared.saved = { kind: 'conversion', hwnd, layoutHkl: currentHkl }
        } else if (this.shared.saved.hwnd !== hwnd) {
          this.shared.saved = { ...this.shared.saved, hwnd, layoutHkl: currentHkl }
        }
        this.shared.englishHeld = true
        this.shared.activeHwnd = hwnd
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
          this.markEnglishSwitchPending()
          // The user picked this layout by hand while we held English: it is the
          // target Insert has to restore, so replace any stale saved state.
          if (rememberHandPicked) {
            this.shared.saved = { kind: 'layout', hwnd, hkl: currentHkl }
          } else if (this.shared.saved !== null && this.shared.saved.hwnd !== hwnd) {
            this.shared.saved = { ...this.shared.saved, hwnd }
          }
        } else {
          this.clearEnglishSwitchPending()
          if (this.shared.saved !== null && this.shared.saved.hwnd !== hwnd) {
            // Still English: retarget the restore state at the window in use, so a
            // closed or stale saved hwnd cannot strand Insert in English.
            this.shared.saved = { ...this.shared.saved, hwnd }
          }
        }
        this.shared.englishHeld = true
        this.shared.activeHwnd = hwnd
        return true
      }
      const currentHkl = threadId !== 0 ? api.GetKeyboardLayout(threadId) : 0
      const outcome = this.setConversionMode(api, hwnd, false)
      if (outcome === 'failed') return false
      if (
        (outcome === 'changed' && rememberHandPicked) ||
        (this.shared.saved !== null && this.shared.saved.hwnd !== hwnd)
      ) {
        this.shared.saved = { kind: 'conversion', hwnd, layoutHkl: currentHkl }
      }
      this.shared.englishHeld = true
      this.shared.activeHwnd = hwnd
      return true
    } catch (error) {
      this.logger.warn('[vim] failed to re-assert English input method', error)
      return false
    }
  }

  private onInputLanguageChanged(
    win: InputMethodTrackedWindow,
    observedHkl: number = 0,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (win.isDestroyed?.() === true || win.isFocused?.() === false) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.disposed) return
      if (win.isDestroyed?.() === true || win.isFocused?.() === false) return
      if (this.shared.suspended) {
        await this.noteSuspendedLanguageChange(win, observedHkl)
        return
      }
      if (
        !this.shared.englishHeld ||
        this.shared.desiredByOwner.get(this) !== 'english' ||
        !this.shouldApply('english')
      ) {
        return
      }
      const api = await this.loadApi()
      if (api === null || !this.shared.englishHeld || this.disposed) return
      try {
        const { hwnd, threadId } = this.resolveTarget(api)
        if (hwnd === 0 || threadId === 0) return
        const currentHkl = api.GetKeyboardLayout(threadId)
        const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
        if (englishHkl !== 0 && this.shared.saved?.kind !== 'conversion') {
          if (currentHkl === englishHkl) {
            this.clearEnglishSwitchPending()
            // Our own pull-back: keep the restore state, but point it at the window
            // the user is typing in now.
            if (this.shared.saved !== null && this.shared.saved.hwnd !== hwnd) {
              this.shared.saved = { ...this.shared.saved, hwnd }
            }
            return
          }
          if (!this.consumeHookReassertBudget()) return
          if (api.PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, englishHkl) === 0) {
            this.logger.warn(
              `[vim] failed to re-request English on language change for hwnd ${hwnd}`,
            )
            return
          }
          this.markEnglishSwitchPending()
          // The user switched by hand while English was locked: remember it so
          // Insert restores the layout they actually chose.
          this.shared.saved = { kind: 'layout', hwnd, hkl: currentHkl }
          return
        }
        const outcome = this.setConversionMode(api, hwnd, false, () =>
          this.consumeHookReassertBudget(),
        )
        if (outcome === 'failed') {
          this.logger.warn('[vim] failed to re-assert English conversion mode on language change')
        } else if (
          outcome === 'changed' ||
          (this.shared.saved !== null && this.shared.saved.hwnd !== hwnd)
        ) {
          this.shared.saved = { kind: 'conversion', hwnd, layoutHkl: currentHkl }
        }
      } catch (error) {
        this.logger.warn('[vim] failed to handle input-language change', error)
      }
    })
  }

  /**
   * A suspended one-shot terminal switch stops holding English so the user can
   * pick Chinese by hand. Track whether a layout change moved away from the
   * forced English layout so exit does not restore over the user's choice.
   */
  private async noteSuspendedLanguageChange(
    win: InputMethodTrackedWindow,
    observedHkl: number,
  ): Promise<void> {
    const shared = this.shared
    if (!shared.suspended || !shared.suspendedPreserveUserChoice) return
    const saved = shared.saved
    if (win.isDestroyed?.() === true || win.isFocused?.() === false) return
    const api = await this.loadApi()
    if (api === null || this.disposed || !shared.suspended) return
    try {
      const target = this.resolveTarget(api).hwnd || saved?.hwnd || 0
      const threadId = target !== 0 ? api.GetWindowThreadProcessId(target, [null]) : 0
      const currentHkl =
        observedHkl !== 0 ? observedHkl : threadId !== 0 ? api.GetKeyboardLayout(threadId) : 0
      if (currentHkl === 0) return
      if (saved?.kind === 'conversion') {
        if (currentHkl !== saved.layoutHkl) {
          shared.manualChangeWhileSuspended = true
          shared.manualLayoutHkl = currentHkl
        }
        return
      }
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl === 0) {
        // Conversion mode with no saved target (already English on entry): a
        // language change can only be a layout picked by hand.
        if (saved === null) {
          shared.manualChangeWhileSuspended = true
          shared.manualLayoutHkl = currentHkl
        }
        return
      }
      if (currentHkl === englishHkl) {
        if (shared.englishSwitchPending) {
          this.clearEnglishSwitchPending()
          return
        }
        // The user picked English by hand (possibly after switching away first).
        shared.manualChangeWhileSuspended = true
        shared.manualLayoutHkl = englishHkl
        return
      }
      shared.manualChangeWhileSuspended = true
      shared.manualLayoutHkl = currentHkl
    } catch (error) {
      this.logger.warn('[vim] failed to track input-language change while suspended', error)
    }
  }

  private markEnglishSwitchPending(): void {
    this.shared.englishSwitchPending = true
    this.shared.englishSwitchPendingAt = this.now()
  }

  private clearEnglishSwitchPending(): void {
    this.shared.englishSwitchPending = false
    this.shared.englishSwitchPendingAt = 0
  }

  private hasPendingEnglishSwitch(): boolean {
    if (!this.shared.englishSwitchPending) return false
    if (this.now() - this.shared.englishSwitchPendingAt <= ENGLISH_SWITCH_PENDING_MS) return true
    this.clearEnglishSwitchPending()
    return false
  }

  private clearSuspendedSession(): void {
    this.shared.suspendedPreserveUserChoice = false
    this.shared.manualChangeWhileSuspended = false
    this.shared.manualLayoutHkl = 0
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

  /**
   * Restore the saved input method. `keepSaved` is used by the app-blur path:
   * other applications must not inherit English, but a suspended surface still
   * needs the baseline once the window regains focus. A preserveUserChoice
   * session where the user changed the method clears that stale baseline; the
   * next suspension captures the user's choice as its new baseline.
   */
  private async doRestore(keepSaved = false): Promise<void> {
    if (!this.shouldApply('native')) return
    const preserveUserChoice = this.shared.suspendedPreserveUserChoice
    const manualChanged = this.shared.manualChangeWhileSuspended
    const manualLayoutHkl = this.shared.manualLayoutHkl
    const saved = this.shared.saved
    const api = await this.loadApi()
    if (this.disposed || !this.shouldApply('native')) return
    this.shared.englishHeld = false
    this.shared.suspended = false
    this.shared.activeHwnd = 0
    if (api === null || saved === null) {
      this.clearSuspendedSession()
      this.clearEnglishSwitchPending()
      return
    }
    if (preserveUserChoice) {
      // Skip restoring the pre-focus input method once the user has picked a
      // different one by hand; a stale baseline must not override their choice.
      const unchanged = manualChanged ? false : this.isStillForcedEnglish(api, saved)
      if (unchanged === false) {
        if (manualChanged && saved.kind === 'layout') {
          this.reapplyUserLayoutChoice(api, manualLayoutHkl)
        }
        this.clearEnglishSwitchPending()
        this.clearSuspendedSession()
        if (this.shared.saved === saved) this.shared.saved = null
        return
      }
    }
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
      if (!keepSaved && this.shared.saved === saved) this.shared.saved = null
      this.clearEnglishSwitchPending()
      this.clearSuspendedSession()
    } catch (error) {
      this.logger.warn('[vim] failed to restore input method', error)
    }
  }

  /**
   * A late English request posted before the user switched by hand (or an
   * English state that took over while they picked another layout) must not
   * leave the user stranded in English after they leave.
   */
  private reapplyUserLayoutChoice(api: Win32Imports, choiceHkl: number): void {
    if (choiceHkl === 0) return
    try {
      const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
      if (englishHkl === 0 || choiceHkl === englishHkl) return
      const { hwnd, threadId } = this.resolveTarget(api)
      if (hwnd === 0 || threadId === 0) return
      const currentHkl = api.GetKeyboardLayout(threadId)
      const pending = this.hasPendingEnglishSwitch()
      if (currentHkl === choiceHkl && !pending) return
      if (currentHkl !== englishHkl && !pending) return
      if (api.PostMessageW(hwnd, WM_INPUTLANGCHANGEREQUEST, 0, choiceHkl) === 0) {
        this.logger.warn(`[vim] failed to keep the user's input language for hwnd ${hwnd}`)
      }
    } catch (error) {
      this.logger.warn('[vim] failed to reapply the user input method', error)
    }
  }

  /**
   * Whether the OS input method is still the English state forced by the last
   * switch. `null` means it could not be read and callers should keep the old
   * restore behaviour. Conversion-mode Shift toggles that leave English and come
   * back do not emit WM_INPUTLANGCHANGE and therefore read as English here.
   */
  private isStillForcedEnglish(
    api: Win32Imports,
    saved: Exclude<SavedInputMethod, null>,
  ): boolean | null {
    try {
      const target = this.resolveTarget(api).hwnd || saved.hwnd
      if (target === 0) return null
      const threadId = api.GetWindowThreadProcessId(target, [null])
      if (threadId === 0) return null
      const currentHkl = api.GetKeyboardLayout(threadId)
      if (saved.kind === 'layout') {
        const englishHkl = api.LoadKeyboardLayoutW(EN_US_KLID, KLF_LOAD_ONLY)
        if (englishHkl === 0) return null
        if (currentHkl === englishHkl) {
          this.clearEnglishSwitchPending()
          return true
        }
        // The async English request may simply not have reached the OS yet. If
        // another layout is already active, the user switched while we were
        // waiting rather than the request still being in flight.
        if (!this.hasPendingEnglishSwitch()) return false
        if (currentHkl === saved.hkl) return true
        return false
      }
      if (currentHkl !== saved.layoutHkl) return false
      const native = this.readConversionNative(api, target)
      if (native === null) return null
      return !native
    } catch (error) {
      this.logger.warn('[vim] failed to read the current input method', error)
      return null
    }
  }

  /** `null` when the IME conversion status cannot be read. */
  private readConversionNative(api: Win32Imports, hwnd: number): boolean | null {
    const threadId = api.GetWindowThreadProcessId(hwnd, [null])
    if (threadId === 0) return null
    const currentThread = api.GetCurrentThreadId()
    const attached = api.AttachThreadInput(currentThread, threadId, 1) !== 0
    try {
      const himc = api.ImmGetContext(hwnd)
      if (himc === 0) return null
      try {
        const conversion: [number | null] = [null]
        const sentence: [number | null] = [null]
        if (api.ImmGetConversionStatus(himc, conversion, sentence) === 0) return null
        return ((conversion[0] ?? 0) & IME_CMODE_NATIVE) !== 0
      } finally {
        api.ImmReleaseContext(hwnd, himc)
      }
    } finally {
      if (attached) api.AttachThreadInput(currentThread, threadId, 0)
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
