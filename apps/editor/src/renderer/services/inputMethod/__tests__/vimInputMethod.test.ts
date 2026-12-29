/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquireEnglishOverride,
  borrowInputMethod,
  reassertInputMethod,
  releaseEnglishOverride,
  releaseInputMethod,
  requestInputMethod,
  resetVimInputMethodForTests,
  returnInputMethod,
  suspendInputMethod,
} from '../vimInputMethod.js'

function createService(overrides: { switchToEnglish?: () => Promise<boolean> } = {}) {
  return {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(overrides.switchToEnglish ?? (async () => true)),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('vimInputMethod', () => {
  beforeEach(() => resetVimInputMethodForTests())
  afterEach(() => resetVimInputMethodForTests())

  it('only forwards transitions, never repeats', async () => {
    const service = createService()
    const owner = {}
    requestInputMethod(owner, service, 'english')
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
    requestInputMethod(owner, service, 'native')
    requestInputMethod(owner, service, 'native')
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('serializes a fast english -> native pair in order', async () => {
    const order: string[] = []
    const service = {
      _serviceBrand: undefined,
      switchToEnglish: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push('english')
        return true
      }),
      suspend: vi.fn(async () => undefined),
      restore: vi.fn(async () => {
        order.push('native')
      }),
    }
    const owner = {}
    requestInputMethod(owner, service, 'english')
    requestInputMethod(owner, service, 'native')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['english', 'native'])
  })

  it('retries after main refuses the switch', async () => {
    const service = createService({ switchToEnglish: async () => false })
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('logs and falls back to native when the IPC call throws', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const service = createService({
      switchToEnglish: async () => {
        throw new Error('ipc down')
      },
    })
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('[vim]'), expect.any(Error))
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
    debug.mockRestore()
  })

  it('releases English only for the owner that holds it', async () => {
    const service = createService()
    const focused = {}
    const background = {}
    requestInputMethod(focused, service, 'english')
    await flush()
    releaseInputMethod(background, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()
    releaseInputMethod(focused, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('ignores a native request from a background owner while another holds English', async () => {
    const service = createService()
    const focused = {}
    const background = {}
    requestInputMethod(focused, service, 'english')
    await flush()
    // The background controller reacts to a config change and asks for native.
    requestInputMethod(background, service, 'native')
    await flush()
    expect(service.restore).not.toHaveBeenCalled()
    // The focused owner can still hand English back.
    requestInputMethod(focused, service, 'native')
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('lets a newly focused owner take over English without a second switch', async () => {
    const service = createService()
    const first = {}
    const second = {}
    requestInputMethod(first, service, 'english')
    requestInputMethod(second, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
    // The previous owner can no longer cancel English under the new one.
    releaseInputMethod(first, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()
    releaseInputMethod(second, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('does not hold English for an owner whose switch was refused', async () => {
    const service = createService({ switchToEnglish: async () => false })
    const owner = {}
    const other = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    // Ownership was dropped with the failed switch, so another owner may act freely.
    requestInputMethod(other, service, 'native')
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(0)
    requestInputMethod(other, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('re-asserts English for the current owner and coalesces back-to-back requests', async () => {
    const service = createService()
    const owner = {}
    const stranger = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

    // A background owner cannot trigger a re-assert.
    reassertInputMethod(stranger, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

    // Coalesces simultaneous re-assert calls into one IPC trip.
    reassertInputMethod(owner, service)
    reassertInputMethod(null, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('skips a queued re-assert if the owner already left for native', async () => {
    const order: string[] = []
    const service = {
      _serviceBrand: undefined,
      switchToEnglish: vi.fn(async () => {
        order.push('english')
        return true
      }),
      suspend: vi.fn(async () => undefined),
      restore: vi.fn(async () => {
        order.push('native')
      }),
    }
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()

    reassertInputMethod(owner, service)
    requestInputMethod(owner, service, 'native')
    await flush()
    expect(order).toEqual(['english', 'native'])
  })

  it('suspends English for a text input and re-holds it when the owner asks again', async () => {
    const service = createService()
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()

    suspendInputMethod(owner, service)
    await flush()
    expect(service.suspend).toHaveBeenCalledTimes(1)

    // While suspended the user may switch by hand; a re-assert must not fight it.
    reassertInputMethod(owner, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

    // Closing the input hands the keyboard back to the Normal surface.
    requestInputMethod(owner, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('restores when a suspended owner goes away before focus returns', async () => {
    const service = createService()
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    suspendInputMethod(owner, service)
    await flush()

    releaseInputMethod(owner, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
  })

  it('ignores suspend from an owner that does not hold English', async () => {
    const service = createService()
    const owner = {}
    const stranger = {}
    requestInputMethod(owner, service, 'english')
    await flush()

    suspendInputMethod(stranger, service)
    await flush()
    expect(service.suspend).not.toHaveBeenCalled()

    // The real owner can still hand English back.
    releaseInputMethod(owner, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('lets a newly focused surface take over English while another is suspended', async () => {
    const service = createService()
    const box = {}
    const other = {}
    requestInputMethod(box, service, 'english')
    await flush()
    suspendInputMethod(box, service)
    await flush()

    // Another editor gains text focus while the box is open: it is not blocked.
    requestInputMethod(other, service, 'english')
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)

    // The suspended surface no longer holds anything, so it cannot release English.
    releaseInputMethod(box, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()
    releaseInputMethod(other, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('falls back to native and restores when suspend fails', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const service = createService()
    service.suspend.mockRejectedValueOnce(new Error('ipc down'))
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()

    suspendInputMethod(owner, service)
    await flush()
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('[vim]'), expect.any(Error))
    // Main may have applied the suspend before the call failed: put it back.
    expect(service.restore).toHaveBeenCalledTimes(1)

    // The state is native: the owner no longer hands anything back.
    releaseInputMethod(owner, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
    debug.mockRestore()
  })

  it('does not fall back when the owner asked for English during a failed suspend', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const service = createService()
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()

    let rejectSuspend: ((error: Error) => void) | undefined
    service.suspend.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          rejectSuspend = reject
        }),
    )
    suspendInputMethod(owner, service)
    await Promise.resolve()
    expect(rejectSuspend).toBeDefined()

    // Esc closed the box before the failed suspend came back.
    requestInputMethod(owner, service, 'english')
    rejectSuspend!(new Error('ipc down'))
    await flush()

    expect(service.restore).not.toHaveBeenCalled()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
    debug.mockRestore()
  })

  it('skips a queued suspend when the owner is back in English before it runs', async () => {
    const service = createService({
      switchToEnglish: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return true
      },
    })
    const owner = {}
    requestInputMethod(owner, service, 'english')
    suspendInputMethod(owner, service)
    requestInputMethod(owner, service, 'english')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(service.suspend).not.toHaveBeenCalled()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('restores when the suspended surface turns native before focus returns', async () => {
    const service = createService()
    const owner = {}
    requestInputMethod(owner, service, 'english')
    await flush()
    suspendInputMethod(owner, service)
    await flush()

    // Closing the box into Insert asks for native directly instead of releasing.
    requestInputMethod(owner, service, 'native')
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('borrows English for a picker and restores the pre-open method on return', async () => {
    const service = createService()
    const picker = {}
    borrowInputMethod(picker, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(service.suspend).toHaveBeenCalledTimes(1)

    // The borrow is not a lock: a manual Shift re-assert must not fight it.
    reassertInputMethod(null, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

    returnInputMethod(picker, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('returns English to the Vim owner that held it before the picker opened', async () => {
    const service = createService()
    const editor = {}
    const picker = {}
    requestInputMethod(editor, service, 'english')
    await flush()
    borrowInputMethod(picker, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(service.suspend).toHaveBeenCalledTimes(1)

    returnInputMethod(picker, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
    expect(service.restore).not.toHaveBeenCalled()
  })

  it('takes over an existing suspension and hands it back on return', async () => {
    const service = createService()
    const box = {}
    const picker = {}
    requestInputMethod(box, service, 'english')
    await flush()
    suspendInputMethod(box, service)
    await flush()

    borrowInputMethod(picker, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(2)
    expect(service.suspend).toHaveBeenCalledTimes(2)

    // The box lost focus while the picker is open; its release must not restore
    // Chinese under the picker.
    releaseInputMethod(box, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()

    // Returning hands the suspension back without touching main: the box still
    // owns the saved method and can restore it when it is really done.
    returnInputMethod(picker, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()
    releaseInputMethod(box, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('forwards preserveUserChoice on suspend and clears it on the next hold', async () => {
    const service = createService()
    const terminal = {}
    const editor = {}
    requestInputMethod(terminal, service, 'english')
    await flush()
    suspendInputMethod(terminal, service, { preserveUserChoice: true })
    await flush()
    expect(service.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })

    requestInputMethod(editor, service, 'english')
    await flush()
    suspendInputMethod(editor, service)
    await flush()
    expect(service.suspend).toHaveBeenLastCalledWith()
  })

  it('carries preserveUserChoice through a picker taking over a suspension', async () => {
    const service = createService()
    const terminal = {}
    const picker = {}
    const secondPicker = {}
    requestInputMethod(terminal, service, 'english')
    await flush()
    suspendInputMethod(terminal, service, { preserveUserChoice: true })
    await flush()

    borrowInputMethod(picker, service)
    await flush()
    expect(service.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })

    returnInputMethod(picker, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()

    // Returning restores the terminal's suspended session, so a later takeover
    // must still see the preserved policy.
    vi.mocked(service.suspend).mockClear()
    borrowInputMethod(secondPicker, service)
    await flush()
    expect(service.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })
    returnInputMethod(secondPicker, service)
    await flush()

    releaseInputMethod(terminal, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  it('restores only after the last nested borrower returns', async () => {
    const service = createService()
    const first = {}
    const second = {}
    borrowInputMethod(first, service)
    borrowInputMethod(second, service)
    await flush()
    expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(service.suspend).toHaveBeenCalledTimes(1)

    returnInputMethod(first, service)
    await flush()
    expect(service.restore).not.toHaveBeenCalled()

    returnInputMethod(second, service)
    await flush()
    expect(service.restore).toHaveBeenCalledTimes(1)
  })

  describe('temporary English override', () => {
    it('forces English from native and restores native on release', async () => {
      const service = createService()
      const override = {}
      acquireEnglishOverride(override, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
      expect(service.suspend).not.toHaveBeenCalled()

      // Unlike borrow, the override is a lock: re-assert works while active.
      reassertInputMethod(null, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(2)

      releaseEnglishOverride(override, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })

    it('is idempotent per owner and ignores unknown releases', async () => {
      const service = createService()
      const override = {}
      acquireEnglishOverride(override, service)
      acquireEnglishOverride(override, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

      releaseEnglishOverride(override, service)
      releaseEnglishOverride(override, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })

    it('restores a borrowed picker suspension without touching borrow state', async () => {
      const service = createService()
      const picker = {}
      const override = {}
      borrowInputMethod(picker, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
      expect(service.suspend).toHaveBeenCalledTimes(1)

      acquireEnglishOverride(override, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(2)

      releaseEnglishOverride(override, service)
      await flush()
      expect(service.suspend).toHaveBeenCalledTimes(2)
      expect(service.restore).not.toHaveBeenCalled()

      // Back in the borrowed (suspended) state: Shift is not pulled back, and
      // closing the picker still restores the method active before it opened.
      reassertInputMethod(null, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(2)

      returnInputMethod(picker, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })

    it('preserves the suspension owner and preserveUserChoice policy on release', async () => {
      const service = createService()
      const terminal = {}
      const picker = {}
      const override = {}
      requestInputMethod(terminal, service, 'english')
      await flush()
      suspendInputMethod(terminal, service, { preserveUserChoice: true })
      await flush()

      borrowInputMethod(picker, service)
      await flush()
      expect(service.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })

      acquireEnglishOverride(override, service)
      await flush()
      releaseEnglishOverride(override, service)
      await flush()
      expect(service.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })
      expect(service.restore).not.toHaveBeenCalled()

      // Returning the borrow hands the original terminal suspension back, so
      // releasing it still follows the preserved policy in main.
      returnInputMethod(picker, service)
      await flush()
      expect(service.restore).not.toHaveBeenCalled()
      releaseInputMethod(terminal, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })

    it('gives English ownership back to a surface that held it before the override', async () => {
      const service = createService()
      const editor = {}
      const override = {}
      requestInputMethod(editor, service, 'english')
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

      acquireEnglishOverride(override, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

      releaseEnglishOverride(override, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)
      expect(service.restore).not.toHaveBeenCalled()

      // Ownership is back on the editor, so its own release still restores.
      releaseInputMethod(editor, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })

    it('supports nested overrides and returns to the outer snapshot', async () => {
      const service = createService()
      const outer = {}
      const inner = {}
      acquireEnglishOverride(outer, service)
      await flush()
      acquireEnglishOverride(inner, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(1)

      releaseEnglishOverride(inner, service)
      await flush()
      expect(service.restore).not.toHaveBeenCalled()

      // The outer override still holds the lock, so a re-assert works.
      reassertInputMethod(null, service)
      await flush()
      expect(service.switchToEnglish).toHaveBeenCalledTimes(2)

      releaseEnglishOverride(outer, service)
      await flush()
      expect(service.restore).toHaveBeenCalledTimes(1)
    })
  })
})
