/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  VimInputMethodMainService,
  VimInputMethodSharedState,
  WM_INPUTLANGCHANGE,
  type InputMethodTrackedWindow,
  type Win32Imports,
} from '../vimInputMethodMainService.js'

function createFakeWindow(initialFocused = true) {
  let focused = initialFocused
  let destroyed = false
  const hooks = new Map<number, (wParam: Buffer, lParam: Buffer) => void>()
  const listeners = new Map<string, Set<() => void>>()
  const addListener = (event: string, cb: () => void): void => {
    let set = listeners.get(event)
    if (set === undefined) {
      set = new Set()
      listeners.set(event, set)
    }
    set.add(cb)
  }
  const removeListener = (event: string, cb: () => void): void => {
    listeners.get(event)?.delete(cb)
  }
  const emit = (event: string): void => {
    for (const cb of [...(listeners.get(event) ?? [])]) cb()
  }
  const win: InputMethodTrackedWindow = {
    hookWindowMessage: vi.fn((msg, cb) => {
      hooks.set(msg, cb)
    }),
    unhookWindowMessage: vi.fn((msg) => {
      hooks.delete(msg)
    }),
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    on: vi.fn((event: 'focus' | 'blur' | 'closed', cb: () => void) => {
      addListener(event, cb)
      return win
    }),
    once: vi.fn((event: 'closed', cb: () => void) => {
      addListener(event, cb)
      return win
    }),
    removeListener: vi.fn((event: 'focus' | 'blur' | 'closed', cb: () => void) => {
      removeListener(event, cb)
      return win
    }),
  }
  return {
    win,
    setFocused(next: boolean) {
      focused = next
    },
    emitFocus() {
      focused = true
      emit('focus')
    },
    emitBlur() {
      focused = false
      emit('blur')
    },
    emitLanguageChange(hkl = 0) {
      const lParam = Buffer.alloc(8)
      if (hkl !== 0) lParam.writeUInt32LE(hkl, 0)
      hooks.get(WM_INPUTLANGCHANGE)?.(Buffer.alloc(8), lParam)
    },
    close() {
      destroyed = true
      emit('closed')
    },
    isHooked: () => hooks.has(WM_INPUTLANGCHANGE),
  }
}

const ZH_CN_HKL = 0x08040804
const ZH_TW_HKL = 0x04040404
const EN_US_HKL = 0x04090409
const HWND = 0x100
const THREAD_ID = 42
const MAIN_THREAD_ID = 7

function createLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    flush: vi.fn(),
    dispose: vi.fn(),
  } as never
}

function createApi(overrides: Partial<Win32Imports> = {}): Win32Imports {
  return {
    GetForegroundWindow: () => HWND,
    GetWindowThreadProcessId: () => THREAD_ID,
    GetCurrentThreadId: () => MAIN_THREAD_ID,
    GetKeyboardLayout: () => ZH_CN_HKL,
    LoadKeyboardLayoutW: () => EN_US_HKL,
    PostMessageW: () => 1,
    AttachThreadInput: () => 1,
    ImmGetContext: () => 0,
    ImmGetConversionStatus: () => 0,
    ImmSetConversionStatus: () => 0,
    ImmReleaseContext: () => 1,
    ...overrides,
  }
}

describe('VimInputMethodMainService', () => {
  it('switches through the keyboard layout and restores the saved HKL', async () => {
    const posts: number[][] = []
    const api = createApi({
      PostMessageW: (...args: number[]) => {
        posts.push(args)
        return 1
      },
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(posts).toEqual([[HWND, 0x0050, 0, EN_US_HKL]])

    await service.restore()
    expect(posts).toEqual([
      [HWND, 0x0050, 0, EN_US_HKL],
      [HWND, 0x0050, 0, ZH_CN_HKL],
    ])
  })

  it('reports English without posting when the layout is already en-US', async () => {
    const post = vi.fn(() => 1)
    const api = createApi({
      GetKeyboardLayout: () => EN_US_HKL,
      LoadKeyboardLayoutW: () => EN_US_HKL,
      PostMessageW: post,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(post).not.toHaveBeenCalled()
  })

  it('is idempotent while a switch is already saved and English is really active', async () => {
    const post = vi.fn(() => 1)
    let layout = ZH_CN_HKL
    const api = createApi({ PostMessageW: post, GetKeyboardLayout: () => layout })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()
    layout = EN_US_HKL
    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('re-asserts English when the user switched back by hand, keeping the original layout to restore', async () => {
    const posts: number[][] = []
    // The layout never becomes en-US: the user flipped back to Chinese after the first switch.
    const api = createApi({
      PostMessageW: (...args: number[]) => {
        posts.push(args)
        return 1
      },
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()
    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(posts).toEqual([
      [HWND, 0x0050, 0, EN_US_HKL],
      [HWND, 0x0050, 0, EN_US_HKL],
    ])

    await service.restore()
    expect(posts[2]).toEqual([HWND, 0x0050, 0, ZH_CN_HKL])
  })

  it('re-asserts English in conversion mode when the IME was flipped back to native', async () => {
    let conversion = 0x0001
    const setStatus = vi.fn((_himc: number, value: number) => {
      conversion = value
      return 1
    })
    const api = createApi({
      LoadKeyboardLayoutW: () => 0,
      ImmGetContext: () => 0x200,
      ImmGetConversionStatus: (_himc, out) => {
        out[0] = conversion
        return 1
      },
      ImmSetConversionStatus: setStatus,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()
    conversion = 0x0001
    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(setStatus).toHaveBeenCalledTimes(2)
    expect(conversion).toBe(0)
  })

  it('falls back to the IME conversion mode when no en-US layout is installed', async () => {
    let conversion = 0x0001
    const setStatus = vi.fn((_himc: number, value: number) => {
      conversion = value
      return 1
    })
    const api = createApi({
      LoadKeyboardLayoutW: () => 0,
      ImmGetContext: () => 0x200,
      ImmGetConversionStatus: (_himc, out) => {
        out[0] = conversion
        return 1
      },
      ImmSetConversionStatus: setStatus,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(true)
    expect(setStatus).toHaveBeenLastCalledWith(0x200, 0, 0)

    await service.restore()
    expect(setStatus).toHaveBeenLastCalledWith(0x200, 0x0001, 0)
  })

  it('attaches and detaches the window thread around the IME context', async () => {
    const attach = vi.fn(() => 1)
    const api = createApi({
      LoadKeyboardLayoutW: () => 0,
      AttachThreadInput: attach,
      ImmGetContext: () => 0x200,
      ImmGetConversionStatus: (_himc, out) => {
        out[0] = 0x0001
        return 1
      },
      ImmSetConversionStatus: () => 1,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()

    expect(attach).toHaveBeenNthCalledWith(1, MAIN_THREAD_ID, THREAD_ID, 1)
    expect(attach).toHaveBeenNthCalledWith(2, MAIN_THREAD_ID, THREAD_ID, 0)
  })

  it('logs and reports false when no IME context is available', async () => {
    const logger = createLogger()
    const api = createApi({ LoadKeyboardLayoutW: () => 0, ImmGetContext: () => 0 })
    const service = new VimInputMethodMainService(logger, async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(false)
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalled()
  })

  it('is a silent no-op without a Win32 API (non-Windows)', async () => {
    const logger = createLogger()
    const service = new VimInputMethodMainService(logger, async () => null)

    await expect(service.switchToEnglish()).resolves.toBe(false)
    await expect(service.restore()).resolves.toBeUndefined()
    await expect(service.suspend()).resolves.toBeUndefined()
    expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).not.toHaveBeenCalled()
  })

  describe('suspending the English hold for a Vim text input', () => {
    const ZH_TW_HKL = 0x04040404

    function createTrackingApi(state: { layout: number; posts: number[][] }): Win32Imports {
      return createApi({
        GetKeyboardLayout: () => state.layout,
        PostMessageW: (hwnd: number, message: number, wParam: number, lParam: number) => {
          state.posts.push([hwnd, message, wParam, lParam])
          state.layout = lParam
          return 1
        },
      })
    }

    it('keeps the Insert restore target while the box lets the user switch by hand', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTrackingApi(state),
      )

      // Entering Normal switched Chinese to English and saved the Chinese layout.
      await service.switchToEnglish()
      expect(state.layout).toBe(EN_US_HKL)

      // `s` opens the pattern box: the lock is released but English stays on.
      await service.suspend()
      expect(state.layout).toBe(EN_US_HKL)

      // The user picks a different Chinese layout by hand inside the box.
      state.layout = ZH_TW_HKL

      // Closing the box re-holds English without replacing what Insert restores.
      await expect(service.switchToEnglish()).resolves.toBe(true)
      expect(state.layout).toBe(EN_US_HKL)

      // Insert still restores the layout saved when Normal began, not the box's pick.
      await service.restore()
      expect(state.layout).toBe(ZH_CN_HKL)
      expect(state.posts.at(-1)).toEqual([HWND, 0x0050, 0, ZH_CN_HKL])
    })

    it('applies English itself when the Normal switch has not reached the OS yet', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTrackingApi(state),
      )

      await service.switchToEnglish()
      expect(state.layout).toBe(EN_US_HKL)

      // A quick Esc -> s can open the box before the OS applied the switch.
      state.layout = ZH_CN_HKL
      await service.suspend()
      expect(state.layout).toBe(EN_US_HKL)

      // The original Chinese layout is still the target Insert restores.
      await service.restore()
      expect(state.layout).toBe(ZH_CN_HKL)
    })

    it('re-holds conversion-mode English when the user flipped back before suspending', async () => {
      let conversion = 0x0001
      const setStatus = vi.fn((_himc: number, value: number) => {
        conversion = value
        return 1
      })
      const api = createApi({
        LoadKeyboardLayoutW: () => 0,
        ImmGetContext: () => 0x200,
        ImmGetConversionStatus: (_himc, out) => {
          out[0] = conversion
          return 1
        },
        ImmSetConversionStatus: setStatus,
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)

      await service.switchToEnglish()
      // The user flipped the IME back to Chinese while Normal still held English.
      conversion = 0x0001
      await service.suspend()
      expect(conversion).toBe(0)

      // The restore target is unchanged: Insert still goes back to native mode.
      await service.restore()
      expect(conversion).toBe(0x0001)
    })

    it('does not leak a hand-picked layout into Insert when Normal began in English', async () => {
      const state = { layout: EN_US_HKL, posts: [] as number[][] }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTrackingApi(state),
      )

      // Nothing to save: Normal was entered while the IME was already English.
      await service.switchToEnglish()
      expect(state.posts).toHaveLength(0)

      await service.suspend()
      state.layout = ZH_CN_HKL
      await service.switchToEnglish()
      expect(state.layout).toBe(EN_US_HKL)

      // No restore target: Insert keeps English like it did when Normal began.
      await service.restore()
      expect(state.layout).toBe(EN_US_HKL)
      expect(state.posts).toEqual([[HWND, 0x0050, 0, EN_US_HKL]])
    })

    it('still restores the saved input method when the editor is torn down while suspended', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTrackingApi(state),
      )

      await service.switchToEnglish()
      await service.suspend()
      await service.restore()

      expect(state.layout).toBe(ZH_CN_HKL)
    })

    it('re-holds conversion-mode English after a suspended input without changing the restore mode', async () => {
      let conversion = 0x0001
      const setStatus = vi.fn((_himc: number, value: number) => {
        conversion = value
        return 1
      })
      const api = createApi({
        LoadKeyboardLayoutW: () => 0,
        ImmGetContext: () => 0x200,
        ImmGetConversionStatus: (_himc, out) => {
          out[0] = conversion
          return 1
        },
        ImmSetConversionStatus: setStatus,
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)

      await service.switchToEnglish()
      expect(conversion).toBe(0)
      await service.suspend()

      // The user flips the IME back to Chinese inside the box; closing re-holds English.
      conversion = 0x0001
      await expect(service.switchToEnglish()).resolves.toBe(true)
      expect(conversion).toBe(0)

      // Insert still restores native (Chinese) mode as it would without the box.
      await service.restore()
      expect(conversion).toBe(0x0001)
    })
  })

  it('returns false when the foreground window is unavailable', async () => {
    const api = createApi({ GetForegroundWindow: () => 0 })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(false)
  })

  it('keeps the saved layout when the restore request fails so a retry still works', async () => {
    let failRestore = false
    const posts: number[][] = []
    const api = createApi({
      PostMessageW: (...args: number[]) => {
        posts.push(args)
        return failRestore ? 0 : 1
      },
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()
    failRestore = true
    await service.restore()
    failRestore = false
    await service.restore()

    expect(posts.slice(1)).toEqual([
      [HWND, 0x0050, 0, ZH_CN_HKL],
      [HWND, 0x0050, 0, ZH_CN_HKL],
    ])
    // Restored for real this time: the next restore has nothing to do.
    await service.restore()
    expect(posts).toHaveLength(3)
  })

  it('keeps the saved layout when restore throws', async () => {
    let throwOnRestore = false
    const post = vi.fn(() => {
      if (throwOnRestore) throw new Error('boom')
      return 1
    })
    const service = new VimInputMethodMainService(createLogger(), async () =>
      createApi({ PostMessageW: post }),
    )

    await service.switchToEnglish()
    throwOnRestore = true
    await service.restore()
    throwOnRestore = false
    await service.restore()

    expect(post).toHaveBeenCalledTimes(3)
  })

  it('keeps the saved IME state when the conversion restore fails', async () => {
    let conversion = 0x0001
    let failSet = false
    const setStatus = vi.fn((_himc: number, value: number) => {
      if (failSet) return 0
      conversion = value
      return 1
    })
    const api = createApi({
      LoadKeyboardLayoutW: () => 0,
      ImmGetContext: () => 0x200,
      ImmGetConversionStatus: (_himc, out) => {
        out[0] = conversion
        return 1
      },
      ImmSetConversionStatus: setStatus,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await service.switchToEnglish()
    failSet = true
    await service.restore()
    failSet = false
    await service.restore()

    expect(conversion).toBe(0x0001)
  })

  it('reports an IME that is already in English mode without saving anything', async () => {
    const setStatus = vi.fn(() => 1)
    const api = createApi({
      LoadKeyboardLayoutW: () => 0,
      ImmGetContext: () => 0x200,
      ImmGetConversionStatus: (_himc, out) => {
        out[0] = 0
        return 1
      },
      ImmSetConversionStatus: setStatus,
    })
    const service = new VimInputMethodMainService(createLogger(), async () => api)

    await expect(service.switchToEnglish()).resolves.toBe(true)
    await service.restore()
    expect(setStatus).not.toHaveBeenCalled()
  })

  describe('restore target follows the window in use', () => {
    const OTHER_HWND = 0x200
    const OTHER_THREAD = 43

    function createTwoWindowApi(state: {
      foreground: number
      failOld: boolean
      layouts: Map<number, number>
      posts: number[][]
    }): Win32Imports {
      return createApi({
        GetForegroundWindow: () => state.foreground,
        GetWindowThreadProcessId: (hwnd: number) => (hwnd === HWND ? THREAD_ID : OTHER_THREAD),
        GetKeyboardLayout: (threadId: number) => state.layouts.get(threadId) ?? EN_US_HKL,
        PostMessageW: (hwnd: number, message: number, wParam: number, lParam: number) => {
          state.posts.push([hwnd, message, wParam, lParam])
          if (hwnd === HWND && state.failOld) return 0
          state.layouts.set(hwnd === HWND ? THREAD_ID : OTHER_THREAD, lParam)
          return 1
        },
      })
    }

    it('restores into the window in use when the saved window is gone', async () => {
      const state = {
        foreground: HWND,
        failOld: false,
        layouts: new Map([
          [THREAD_ID, ZH_CN_HKL],
          [OTHER_THREAD, ZH_CN_HKL],
        ]),
        posts: [] as number[][],
      }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTwoWindowApi(state),
      )

      await service.switchToEnglish()
      expect(state.layouts.get(THREAD_ID)).toBe(EN_US_HKL)

      // The saved window disappears; the user works in another workbench window
      // and picks Chinese by hand before pressing Esc.
      state.failOld = true
      state.foreground = OTHER_HWND
      state.layouts.set(OTHER_THREAD, ZH_CN_HKL)

      await service.switchToEnglish()
      await service.restore()
      expect(state.layouts.get(OTHER_THREAD)).toBe(ZH_CN_HKL)
      expect(state.posts.filter((post) => post[0] === OTHER_HWND)).toEqual([
        [OTHER_HWND, 0x0050, 0, EN_US_HKL],
        [OTHER_HWND, 0x0050, 0, ZH_CN_HKL],
      ])
    })

    it('retargets a stale saved window even when the current window is still English', async () => {
      const state = {
        foreground: HWND,
        failOld: false,
        layouts: new Map([
          [THREAD_ID, ZH_CN_HKL],
          [OTHER_THREAD, EN_US_HKL],
        ]),
        posts: [] as number[][],
      }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTwoWindowApi(state),
      )

      await service.switchToEnglish()

      state.failOld = true
      state.foreground = OTHER_HWND

      await service.switchToEnglish()
      await service.restore()
      expect(state.layouts.get(OTHER_THREAD)).toBe(ZH_CN_HKL)
    })

    it('re-asserting a hand-picked layout saves it for Insert', async () => {
      const state = {
        foreground: HWND,
        failOld: false,
        layouts: new Map([[THREAD_ID, EN_US_HKL]]),
        posts: [] as number[][],
      }
      const service = new VimInputMethodMainService(createLogger(), async () =>
        createTwoWindowApi(state),
      )

      // Normal was entered in English: nothing to restore, English stays held.
      await service.switchToEnglish()
      expect(state.posts).toHaveLength(0)

      // The user Win+Space'd to Chinese while English was held; Esc re-asserts
      // English but must remember the hand-picked layout for Insert.
      state.layouts.set(THREAD_ID, ZH_CN_HKL)
      await service.switchToEnglish()
      expect(state.layouts.get(THREAD_ID)).toBe(EN_US_HKL)

      await service.restore()
      expect(state.layouts.get(THREAD_ID)).toBe(ZH_CN_HKL)
    })

    it('ignores a foreground window owned by another process', async () => {
      const posts: number[][] = []
      const api = createApi({
        GetWindowThreadProcessId: (_hwnd: number, processId: [number | null]) => {
          processId[0] = process.pid + 1
          return THREAD_ID
        },
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          return 1
        },
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)

      await expect(service.switchToEnglish()).resolves.toBe(false)
      expect(posts).toHaveLength(0)
    })
  })

  describe('WM_INPUTLANGCHANGE lock while holding English', () => {
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0))

    it('pulls a Win+Space switch back to English and preserves the original saved HKL', async () => {
      let currentLayout = ZH_CN_HKL
      const posts: number[][] = []
      const api = createApi({
        GetKeyboardLayout: () => currentLayout,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          currentLayout = args[3]!
          return 1
        },
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)
      const tracked = createFakeWindow()
      const subscription = service.trackWindow(tracked.win)

      await service.switchToEnglish()
      expect(currentLayout).toBe(EN_US_HKL)

      // User presses Win+Space in Normal mode: OS flips to Chinese and fires WM_INPUTLANGCHANGE.
      currentLayout = ZH_CN_HKL
      tracked.emitLanguageChange()
      await flushAsync()
      expect(currentLayout).toBe(EN_US_HKL)
      expect(posts).toEqual([
        [HWND, 0x0050, 0, EN_US_HKL],
        [HWND, 0x0050, 0, EN_US_HKL],
      ])

      // The follow-up WM_INPUTLANGCHANGE from our own pull-back is a no-op.
      tracked.emitLanguageChange()
      await flushAsync()
      expect(posts).toHaveLength(2)

      // Leaving Normal still restores the Chinese layout that was active before Normal.
      await service.restore()
      expect(currentLayout).toBe(ZH_CN_HKL)

      subscription.dispose()
      service.dispose()
    })

    it('pulls Win+Space back and remembers the hand-picked layout for Insert', async () => {
      let currentLayout = EN_US_HKL
      const posts: number[][] = []
      const api = createApi({
        GetKeyboardLayout: () => currentLayout,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          currentLayout = args[3]!
          return 1
        },
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await expect(service.switchToEnglish()).resolves.toBe(true)
      expect(posts).toHaveLength(0)

      // User presses Win+Space while Normal holds English.
      currentLayout = ZH_CN_HKL
      tracked.emitLanguageChange()
      await flushAsync()
      expect(currentLayout).toBe(EN_US_HKL)
      expect(posts).toEqual([[HWND, 0x0050, 0, EN_US_HKL]])

      // The hand-picked layout is the target Insert restores, even though Normal
      // was entered in English.
      await service.restore()
      expect(posts).toHaveLength(2)
      expect(currentLayout).toBe(ZH_CN_HKL)

      service.dispose()
    })

    it('does not interfere with Win+Space after restore() or when the window is unfocused', async () => {
      let currentLayout = ZH_CN_HKL
      const posts: number[][] = []
      const api = createApi({
        GetKeyboardLayout: () => currentLayout,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          currentLayout = args[3]!
          return 1
        },
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      tracked.setFocused(false)
      currentLayout = ZH_CN_HKL
      tracked.emitLanguageChange()
      await flushAsync()
      expect(posts).toHaveLength(1)

      tracked.setFocused(true)
      await service.restore()
      expect(posts).toHaveLength(2)

      // Now in Insert mode: Win+Space is honored freely.
      currentLayout = ZH_CN_HKL
      tracked.emitLanguageChange()
      await flushAsync()
      expect(posts).toHaveLength(2)

      service.dispose()
    })

    it('pulls conversion mode back on WM_INPUTLANGCHANGE when no en-US layout exists', async () => {
      let conversion = 0x0001
      const setStatus = vi.fn((_himc: number, value: number) => {
        conversion = value
        return 1
      })
      const api = createApi({
        LoadKeyboardLayoutW: () => 0,
        ImmGetContext: () => 0x200,
        ImmGetConversionStatus: (_himc, out) => {
          out[0] = conversion
          return 1
        },
        ImmSetConversionStatus: setStatus,
      })
      const service = new VimInputMethodMainService(createLogger(), async () => api)
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      expect(conversion).toBe(0)

      conversion = 0x0001
      tracked.emitLanguageChange()
      await flushAsync()
      expect(conversion).toBe(0)
      expect(setStatus).toHaveBeenCalledTimes(2)

      service.dispose()
    })

    it('backs off if an external tool keeps fighting the layout in a tight loop', async () => {
      let now = 1_000
      const logger = createLogger()
      const posts: number[][] = []
      // PostMessageW succeeds, yet the OS layout stubbornly remains Chinese.
      const api = createApi({
        GetKeyboardLayout: () => ZH_CN_HKL,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          return 1
        },
      })
      const service = new VimInputMethodMainService(
        logger,
        async () => api,
        () => now,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      expect(posts).toHaveLength(1)

      for (let i = 0; i < 6; i++) {
        tracked.emitLanguageChange()
        await flushAsync()
      }
      // 1 initial switch + at most 3 hook pull-backs in the 500ms window.
      expect(posts).toHaveLength(4)
      expect((logger as unknown as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith(
        expect.stringContaining('backing off'),
      )

      // Once the cooldown window passes, pull-back works again.
      now += 600
      tracked.emitLanguageChange()
      await flushAsync()
      expect(posts).toHaveLength(5)

      service.dispose()
    })

    it('unhooks cleanly on window close or service dispose without double-unhooking', () => {
      const service = new VimInputMethodMainService(createLogger(), async () => null)
      const first = createFakeWindow()
      const second = createFakeWindow()
      service.trackWindow(first.win)
      service.trackWindow(second.win)

      expect(first.isHooked()).toBe(true)
      expect(second.isHooked()).toBe(true)

      // Destroyed window close does not call unhookWindowMessage on a dead native handle.
      first.close()
      expect(first.win.unhookWindowMessage).not.toHaveBeenCalled()

      // Live window unhooks on service dispose.
      service.dispose()
      expect(second.win.unhookWindowMessage).toHaveBeenCalledTimes(1)
      expect(second.isHooked()).toBe(false)
    })
  })

  describe('cross-window shared state', () => {
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0))

    function createSharedHarness() {
      let layout = ZH_CN_HKL
      const api = createApi({
        GetKeyboardLayout: () => layout,
        PostMessageW: (...args: number[]) => {
          layout = args[3]!
          return 1
        },
      })
      const shared = new VimInputMethodSharedState()
      const serviceA = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )
      const serviceB = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )
      const windowA = createFakeWindow(false)
      const windowB = createFakeWindow(false)
      serviceA.trackWindow(windowA.win)
      serviceB.trackWindow(windowB.win)
      return {
        shared,
        serviceA,
        serviceB,
        windowA,
        windowB,
        layout: () => layout,
        setLayout: (next: number) => {
          layout = next
        },
      }
    }

    it('keeps a background restore from clobbering the focused window English', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await expect(h.serviceA.switchToEnglish()).resolves.toBe(true)
      expect(h.layout()).toBe(EN_US_HKL)

      // B is native by expectation but is not focused: its restore is a no-op.
      await h.serviceB.restore()
      expect(h.layout()).toBe(EN_US_HKL)
      expect(h.shared.desiredByOwner.get(h.serviceB)).toBe('native')

      // Focusing B restores the Chinese layout A saved when it switched.
      h.windowB.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(ZH_CN_HKL)

      // Back to A: its English expectation is reapplied.
      h.windowA.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(EN_US_HKL)

      h.serviceA.dispose()
      h.serviceB.dispose()
    })

    it('gives English back when the app loses focus and reapplies it on return', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await h.serviceA.switchToEnglish()
      expect(h.layout()).toBe(EN_US_HKL)

      h.windowA.emitBlur()
      await flushAsync()
      expect(h.layout()).toBe(ZH_CN_HKL)

      h.windowA.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(EN_US_HKL)

      h.serviceA.dispose()
      h.serviceB.dispose()
    })

    it('keeps the saved method across an app blur while suspended', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await h.serviceA.switchToEnglish()
      await h.serviceA.suspend()
      expect(h.shared.saved).not.toBeNull()

      h.windowA.emitBlur()
      await flushAsync()
      expect(h.layout()).toBe(ZH_CN_HKL)

      h.windowA.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(EN_US_HKL)

      await h.serviceA.restore()
      expect(h.layout()).toBe(ZH_CN_HKL)

      h.serviceA.dispose()
      h.serviceB.dispose()
    })

    it('defers a queued English switch when another window takes focus', async () => {
      let layout = ZH_CN_HKL
      const api = createApi({
        GetKeyboardLayout: () => layout,
        PostMessageW: (...args: number[]) => {
          layout = args[3]!
          return 1
        },
      })
      let releaseApi!: () => void
      const apiGate = new Promise<void>((resolve) => {
        releaseApi = resolve
      })
      const shared = new VimInputMethodSharedState()
      const serviceA = new VimInputMethodMainService(
        createLogger(),
        async () => {
          await apiGate
          return api
        },
        undefined,
        shared,
      )
      const serviceB = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )
      const windowA = createFakeWindow(false)
      const windowB = createFakeWindow(false)
      serviceA.trackWindow(windowA.win)
      serviceB.trackWindow(windowB.win)

      windowA.emitFocus()
      const switching = serviceA.switchToEnglish()
      // Let the queued task reach the async API load before focus moves.
      await Promise.resolve()
      windowB.emitFocus()
      expect(shared.focusedOwner).toBe(serviceB)
      releaseApi()
      await expect(switching).resolves.toBe(true)
      expect(layout).toBe(ZH_CN_HKL)
      expect(shared.desiredByOwner.get(serviceA)).toBe('english')

      // Returning to A replays the intent that was registered while it waited.
      windowA.emitFocus()
      await flushAsync()
      expect(layout).toBe(EN_US_HKL)

      serviceA.dispose()
      serviceB.dispose()
    })

    it('registers a background switch without touching the OS until focused', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await expect(h.serviceB.switchToEnglish()).resolves.toBe(true)
      expect(h.layout()).toBe(ZH_CN_HKL)
      expect(h.shared.desiredByOwner.get(h.serviceB)).toBe('english')

      h.windowB.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(EN_US_HKL)

      h.serviceA.dispose()
      h.serviceB.dispose()
    })

    it('clears its desired state on dispose without dropping the shared baseline', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await h.serviceA.switchToEnglish()

      h.serviceA.dispose()
      expect(h.shared.desiredByOwner.has(h.serviceA)).toBe(false)
      expect(h.shared.saved).not.toBeNull()

      // The remaining window can still restore the saved baseline.
      h.windowB.emitFocus()
      await h.serviceB.restore()
      expect(h.layout()).toBe(ZH_CN_HKL)

      h.serviceB.dispose()
    })

    it('applies the preserved-user-choice policy on a deferred restore', async () => {
      const h = createSharedHarness()
      h.windowA.emitFocus()
      await h.serviceA.switchToEnglish()
      await h.serviceA.suspend({ preserveUserChoice: true })
      h.setLayout(ZH_TW_HKL)

      // B records its restore while unfocused; focus replays it later.
      await h.serviceB.restore()
      expect(h.layout()).toBe(ZH_TW_HKL)

      h.windowB.emitFocus()
      await flushAsync()
      expect(h.layout()).toBe(ZH_TW_HKL)
      expect(h.shared.saved).toBeNull()

      h.serviceA.dispose()
      h.serviceB.dispose()
    })
  })

  describe('preserving the user input-method choice while suspended', () => {
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0))

    function createTrackingApi(state: { layout: number; posts: number[][] }): Win32Imports {
      return createApi({
        GetKeyboardLayout: () => state.layout,
        PostMessageW: (hwnd: number, message: number, wParam: number, lParam: number) => {
          state.posts.push([hwnd, message, wParam, lParam])
          state.layout = lParam
          return 1
        },
      })
    }

    function createConversionApi(state: { layout: number; conversion: number }) {
      const setStatus = vi.fn((_himc: number, value: number) => {
        state.conversion = value
        return 1
      })
      const api = createApi({
        GetKeyboardLayout: () => state.layout,
        LoadKeyboardLayoutW: () => 0,
        ImmGetContext: () => 0x200,
        ImmGetConversionStatus: (_himc, out) => {
          out[0] = state.conversion
          return 1
        },
        ImmSetConversionStatus: setStatus,
      })
      return { api, setStatus }
    }

    it('restores the pre-focus layout when the user left English alone', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      expect(state.layout).toBe(EN_US_HKL)

      await service.restore()

      expect(state.layout).toBe(ZH_CN_HKL)
      expect(state.posts.at(-1)).toEqual([HWND, 0x0050, 0, ZH_CN_HKL])
      expect(shared.saved).toBeNull()
    })

    it('keeps the layout the user picked instead of restoring', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL

      await service.restore()

      expect(state.layout).toBe(ZH_TW_HKL)
      expect(state.posts).toHaveLength(1)
      expect(shared.saved).toBeNull()

      await service.restore()
      expect(state.posts).toHaveLength(1)
    })

    it('remembers a manual layout switch even when the user switches back to English', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })

      state.layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()
      state.layout = EN_US_HKL
      tracked.emitLanguageChange(EN_US_HKL)
      await flushAsync()

      await service.restore()
      expect(state.layout).toBe(EN_US_HKL)
      expect(shared.saved).toBeNull()

      service.dispose()
    })

    it('does not mistake a pending English request for a user switch', async () => {
      const posts: number[][] = []
      const shared = new VimInputMethodSharedState()
      // PostMessageW succeeds but the OS layout has not changed yet.
      const api = createApi({
        GetKeyboardLayout: () => ZH_CN_HKL,
        PostMessageW: (hwnd: number, message: number, wParam: number, lParam: number) => {
          posts.push([hwnd, message, wParam, lParam])
          return 1
        },
      })
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      await service.restore()

      expect(posts.at(-1)).toEqual([HWND, 0x0050, 0, ZH_CN_HKL])
      expect(shared.saved).toBeNull()
    })

    it('honours the policy when the app blurs while suspended', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitBlur()
      await flushAsync()
      await flushAsync()

      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
      service.dispose()
    })

    it('restores conversion-mode Chinese when the user left it alone', async () => {
      const state = { layout: ZH_CN_HKL, conversion: 0x0001 }
      const shared = new VimInputMethodSharedState()
      const { api } = createConversionApi(state)
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      await service.restore()

      expect(state.conversion).toBe(0x0001)
      expect(shared.saved).toBeNull()
    })

    it('keeps conversion-mode English when the user flipped back to Chinese', async () => {
      const state = { layout: ZH_CN_HKL, conversion: 0x0001 }
      const shared = new VimInputMethodSharedState()
      const { api, setStatus } = createConversionApi(state)
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      expect(setStatus).toHaveBeenCalledTimes(1)
      state.conversion = 0x0001

      await service.restore()

      expect(setStatus).toHaveBeenCalledTimes(1)
      expect(state.conversion).toBe(0x0001)
      expect(shared.saved).toBeNull()
    })

    it('keeps conversion-mode state when the user switched layouts', async () => {
      const state = { layout: ZH_CN_HKL, conversion: 0x0001 }
      const shared = new VimInputMethodSharedState()
      const { api, setStatus } = createConversionApi(state)
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL

      await service.restore()

      expect(setStatus).toHaveBeenCalledTimes(1)
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
    })

    it('adopts a hand-picked layout when English is re-held for Normal or a picker', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()

      // Esc into Normal (or a filter picker taking over) re-holds English.
      await service.switchToEnglish()
      expect(state.layout).toBe(EN_US_HKL)
      await service.suspend({ preserveUserChoice: true })

      await service.restore()
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
      service.dispose()
    })

    it('adopts a hand-picked layout even when the terminal began in English', async () => {
      const state = { layout: EN_US_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      expect(shared.saved).toBeNull()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()

      await service.switchToEnglish()
      expect(state.layout).toBe(EN_US_HKL)
      await service.suspend({ preserveUserChoice: true })
      await service.restore()

      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
      service.dispose()
    })

    it('keeps English when the hand-picked choice was English before re-holding', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()
      state.layout = EN_US_HKL
      tracked.emitLanguageChange(EN_US_HKL)
      await flushAsync()

      await service.switchToEnglish()
      expect(shared.saved).toBeNull()
      await service.suspend({ preserveUserChoice: true })
      await service.restore()

      expect(state.layout).toBe(EN_US_HKL)
      expect(state.posts.some((post) => post[3] === ZH_CN_HKL)).toBe(false)
      service.dispose()
    })

    it('captures the original layout when suspend runs without a prior applied switch', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )

      await service.suspend({ preserveUserChoice: true })
      expect(state.layout).toBe(EN_US_HKL)
      expect(shared.saved).not.toBeNull()

      await service.restore()
      expect(state.layout).toBe(ZH_CN_HKL)
      expect(shared.saved).toBeNull()
    })

    it('keeps the hand-picked layout when the same suspension is replayed', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      const subscription = service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()
      const postsBeforeReplay = state.posts.length

      // Focus / desired replay applies the suspended state again.
      await service.suspend({ preserveUserChoice: true })
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(state.posts).toHaveLength(postsBeforeReplay)

      await service.restore()
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
      subscription.dispose()
      service.dispose()
    })

    it('recaptures the user layout when focus replays a suspension after blur', async () => {
      const state = { layout: ZH_CN_HKL, posts: [] as number[][] }
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => createTrackingApi(state),
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      state.layout = ZH_TW_HKL
      tracked.emitBlur()
      await flushAsync()
      await flushAsync()
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()

      tracked.emitFocus()
      await flushAsync()
      await flushAsync()
      expect(state.layout).toBe(EN_US_HKL)

      await service.restore()
      expect(state.layout).toBe(ZH_TW_HKL)
      expect(shared.saved).toBeNull()
      service.dispose()
    })

    it('does not trust an expired pending English request as a user switch', async () => {
      let now = 1_000
      let layout = ZH_CN_HKL
      const posts: number[][] = []
      const api = createApi({
        GetKeyboardLayout: () => layout,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          return 1
        },
      })
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        () => now,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      // The OS never applied the English request; the user switched by hand
      // while the window was unfocused, so no language-change hook was seen.
      layout = ZH_TW_HKL
      now += 5_000
      await service.restore()

      expect(layout).toBe(ZH_TW_HKL)
      expect(posts.some((post) => post[3] === ZH_CN_HKL)).toBe(false)
      expect(shared.saved).toBeNull()
    })

    it('reapplies the user layout after a late English request lands', async () => {
      let layout = ZH_CN_HKL
      const posts: number[][] = []
      const api = createApi({
        GetKeyboardLayout: () => layout,
        PostMessageW: (...args: number[]) => {
          posts.push(args)
          return 1
        },
      })
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )
      const tracked = createFakeWindow()
      service.trackWindow(tracked.win)

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      layout = ZH_TW_HKL
      tracked.emitLanguageChange(ZH_TW_HKL)
      await flushAsync()

      await service.restore()
      expect(posts.at(-1)).toEqual([HWND, 0x0050, 0, ZH_TW_HKL])
      expect(shared.saved).toBeNull()
      service.dispose()
    })

    it('restores conservatively when the conversion status cannot be read', async () => {
      let conversion = 0x0001
      let failNextRead = false
      const setStatus = vi.fn((_himc: number, value: number) => {
        conversion = value
        return 1
      })
      const api = createApi({
        GetKeyboardLayout: () => ZH_CN_HKL,
        LoadKeyboardLayoutW: () => 0,
        ImmGetContext: () => 0x200,
        ImmGetConversionStatus: (_himc, out) => {
          if (failNextRead) {
            failNextRead = false
            return 0
          }
          out[0] = conversion
          return 1
        },
        ImmSetConversionStatus: setStatus,
      })
      const shared = new VimInputMethodSharedState()
      const service = new VimInputMethodMainService(
        createLogger(),
        async () => api,
        undefined,
        shared,
      )

      await service.switchToEnglish()
      await service.suspend({ preserveUserChoice: true })
      failNextRead = true
      await service.restore()

      expect(conversion).toBe(0x0001)
      expect(shared.saved).toBeNull()
    })
  })
})
