/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type { QuickPickState } from '@universe-editor/workbench-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  releaseInputMethod,
  requestInputMethod,
  resetVimInputMethodForTests,
  reassertInputMethod,
  suspendInputMethod,
} from '../../services/inputMethod/vimInputMethod.js'
import {
  QuickInputImeContribution,
  type IQuickInputImeWindowSource,
} from '../QuickInputImeContribution.js'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function fakeWindow(focused = true) {
  const target = new EventTarget()
  const state = { focused }
  const doc = {
    defaultView: target,
    hasFocus: () => state.focused,
  } as unknown as Document
  return {
    doc,
    blur: () => {
      state.focused = false
      target.dispatchEvent(new Event('blur'))
    },
    focus: () => {
      state.focused = true
      target.dispatchEvent(new Event('focus'))
    },
  }
}

function harness(optionsOrAuto: { autoSwitch?: boolean; withWindow?: boolean } | boolean = {}) {
  const options = typeof optionsOrAuto === 'boolean' ? { autoSwitch: optionsOrAuto } : optionsOrAuto
  const stateEmitter = new Emitter<QuickPickState | null>()
  const configEmitter = new Emitter<{ affectsConfiguration(key: string): boolean }>()
  const browsingEmitter = new Emitter<boolean>()
  const addDocumentEmitter = new Emitter<Document>()
  const removeDocumentEmitter = new Emitter<Document>()
  const calls: string[] = []
  const state = {
    current: null as QuickPickState | null,
    autoSwitch: options.autoSwitch ?? true,
  }
  const vim = { active: false, browsing: false }
  const quickInput = {
    get currentState() {
      return state.current
    },
    onDidChangeState: stateEmitter.event,
  }
  const quickPickVim = {
    onDidChangeBrowsing: browsingEmitter.event,
    isActive: () => vim.active,
    isBrowsing: () => vim.browsing,
    attachPanel: vi.fn(),
  }
  const inputMethod = {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => {
      calls.push('switch')
      return true
    }),
    suspend: vi.fn(async () => {
      calls.push('suspend')
    }),
    restore: vi.fn(async () => {
      calls.push('restore')
    }),
  }
  const config = {
    get: (key: string) =>
      key === 'quickInput.autoSwitchInputMethod' ? state.autoSwitch : undefined,
    onDidChangeConfiguration: configEmitter.event,
  }
  const win = options.withWindow === true ? fakeWindow() : undefined
  const documents: Document[] = win === undefined ? [] : [win.doc]
  const windows: IQuickInputImeWindowSource = {
    getDocuments: () => documents,
    onDidAddDocument: addDocumentEmitter.event,
    onDidRemoveDocument: removeDocumentEmitter.event,
  }
  const contribution = new QuickInputImeContribution(
    quickInput as never,
    quickPickVim as never,
    inputMethod as never,
    config as never,
    windows,
  )
  const show = (next: QuickPickState | null, browsing = false): void => {
    state.current = next
    vim.active = next?.type === 'pick'
    vim.browsing = next?.type === 'pick' && browsing
    stateEmitter.fire(next)
  }
  return {
    contribution,
    inputMethod,
    quickPickVim,
    calls,
    win,
    showPick: () => show({ type: 'pick' }),
    showBrowse: () => show({ type: 'pick' }, true),
    showInput: () => show({ type: 'input' }),
    // The picker service fires its state change before QuickPickVimService has
    // necessarily flipped browsing off; mirror that ordering.
    hide: () => {
      const wasBrowsing = vim.browsing
      state.current = null
      stateEmitter.fire(null)
      vim.active = false
      vim.browsing = false
      if (wasBrowsing) browsingEmitter.fire(false)
    },
    setBrowsing: (browsing: boolean) => {
      vim.active = state.current?.type === 'pick'
      vim.browsing = vim.active && browsing
      browsingEmitter.fire(vim.browsing)
    },
    setAutoSwitch: (enabled: boolean) => {
      state.autoSwitch = enabled
      configEmitter.fire({
        affectsConfiguration: (key) => key === 'quickInput.autoSwitchInputMethod',
      })
    },
  }
}

describe('QuickInputImeContribution', () => {
  beforeEach(() => resetVimInputMethodForTests())
  afterEach(() => resetVimInputMethodForTests())

  it('borrows English for a filtering picker and restores it on close', async () => {
    const h = harness()
    h.showPick()
    await flush()
    expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(h.inputMethod.suspend).toHaveBeenCalledTimes(1)

    h.hide()
    await flush()
    expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('does not touch the input method for a free-text input box', async () => {
    const h = harness()
    h.showInput()
    await flush()
    expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
    expect(h.inputMethod.suspend).not.toHaveBeenCalled()
  })

  it('does not borrow while the setting is off', async () => {
    const h = harness(false)
    h.showPick()
    await flush()
    expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
    expect(h.inputMethod.suspend).not.toHaveBeenCalled()
  })

  it('borrows only once across repeated state pushes', async () => {
    const h = harness()
    h.showPick()
    h.showPick()
    h.showPick()
    await flush()
    expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(h.inputMethod.suspend).toHaveBeenCalledTimes(1)
  })

  it('returns the borrow when a picker turns into a free-text input', async () => {
    const h = harness()
    h.showPick()
    await flush()
    h.showInput()
    await flush()
    expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    h.hide()
    await flush()
    expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('borrows again for a picker opened after the previous one closed', async () => {
    const h = harness()
    h.showPick()
    await flush()
    h.hide()
    await flush()
    h.showPick()
    await flush()
    expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(2)
    expect(h.inputMethod.suspend).toHaveBeenCalledTimes(2)
  })

  it('returns the borrow when the setting is turned off while open', async () => {
    const h = harness()
    h.showPick()
    await flush()
    h.setAutoSwitch(false)
    await flush()
    expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('borrows when the setting is turned on while a picker is open', async () => {
    const h = harness(false)
    h.showPick()
    await flush()
    expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
    h.setAutoSwitch(true)
    await flush()
    expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
  })

  it('returns the borrow when disposed while a picker is open', async () => {
    const h = harness()
    h.showPick()
    await flush()
    h.contribution.dispose()
    await flush()
    expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  describe('browse English override', () => {
    it('forces English in browse even when auto-switch is off', async () => {
      const h = harness(false)
      h.showPick()
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()

      h.setBrowsing(true)
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
      expect(h.inputMethod.suspend).not.toHaveBeenCalled()

      h.setBrowsing(false)
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('keeps the borrow session under browse and restores it when leaving browse', async () => {
      const h = harness()
      h.showPick()
      await flush()
      expect(h.calls).toEqual(['switch', 'suspend'])

      // User switched to Chinese by hand during filtering: borrow is not a lock.
      h.inputMethod.switchToEnglish.mockClear()
      h.inputMethod.suspend.mockClear()
      h.inputMethod.restore.mockClear()
      reassertInputMethod(null, h.inputMethod)
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()

      // Entering browse forces English again.
      h.setBrowsing(true)
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

      // Leaving browse only drops the override: back to the borrowed
      // (suspended) state, without forcing English or restoring the open method.
      h.inputMethod.switchToEnglish.mockClear()
      h.inputMethod.suspend.mockClear()
      h.inputMethod.restore.mockClear()
      h.setBrowsing(false)
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
      expect(h.inputMethod.restore).not.toHaveBeenCalled()
      expect(h.inputMethod.suspend).toHaveBeenCalledTimes(1)

      // Manual Shift is still allowed in filter, and closing restores.
      reassertInputMethod(null, h.inputMethod)
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
      h.hide()
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('releases the override before returning the borrow when a browsing picker closes', async () => {
      const h = harness()
      h.showPick()
      await flush()
      h.setBrowsing(true)
      await flush()
      h.calls.length = 0

      h.hide()
      await flush()
      // Releasing the override first lets the borrow return restore the pre-open
      // method directly (the queued suspend collapses into the final restore).
      expect(h.calls).toEqual(['restore'])
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('closes a picker opened directly in browse with the pre-open method', async () => {
      const h = harness()
      h.showBrowse()
      await flush()
      // Borrow underpins browse, then the override holds English.
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(2)

      h.hide()
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('hands a browsing picker suspension back to the pre-existing suspended surface', async () => {
      const h = harness()
      const terminal = {}
      requestInputMethod(terminal, h.inputMethod, 'english')
      await flush()
      suspendInputMethod(terminal, h.inputMethod, { preserveUserChoice: true })
      await flush()
      h.inputMethod.switchToEnglish.mockClear()
      h.inputMethod.suspend.mockClear()
      h.inputMethod.restore.mockClear()

      h.showBrowse()
      await flush()
      h.hide()
      await flush()

      // The suspend that drops the browse lock still reaches main with the
      // preserved policy, and no restore happens while the terminal is suspended.
      expect(h.inputMethod.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })
      expect(h.inputMethod.restore).not.toHaveBeenCalled()

      releaseInputMethod(terminal, h.inputMethod)
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('turns auto-switch off while browsing without disturbing the English lock', async () => {
      const h = harness()
      h.showPick()
      await flush()
      h.setBrowsing(true)
      await flush()
      h.inputMethod.switchToEnglish.mockClear()
      h.inputMethod.suspend.mockClear()
      h.inputMethod.restore.mockClear()

      h.setAutoSwitch(false)
      await flush()
      // The borrow base change is deferred until browse ends.
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
      expect(h.inputMethod.suspend).not.toHaveBeenCalled()
      expect(h.inputMethod.restore).not.toHaveBeenCalled()

      h.setBrowsing(false)
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('turns auto-switch on while browsing and borrows on return to filter', async () => {
      const h = harness(false)
      h.showPick()
      h.setBrowsing(true)
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

      h.setAutoSwitch(true)
      await flush()
      expect(h.inputMethod.suspend).not.toHaveBeenCalled()

      h.inputMethod.switchToEnglish.mockClear()
      h.inputMethod.suspend.mockClear()
      h.inputMethod.restore.mockClear()
      h.setBrowsing(false)
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
      expect(h.inputMethod.suspend).toHaveBeenCalledTimes(1)
    })

    it('releases the override before the borrow when disposed while browsing', async () => {
      const h = harness()
      h.showPick()
      await flush()
      h.setBrowsing(true)
      await flush()
      h.calls.length = 0

      h.contribution.dispose()
      await flush()
      expect(h.calls).toEqual(['restore'])
    })
  })

  describe('window focus', () => {
    it('releases the browse English lock on blur and re-asserts it on focus', async () => {
      const h = harness({ autoSwitch: false, withWindow: true })
      h.showBrowse()
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

      h.win!.blur()
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
      expect(h.quickPickVim.isBrowsing()).toBe(true)

      h.win!.focus()
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(2)
      expect(h.quickPickVim.isBrowsing()).toBe(true)

      h.setBrowsing(false)
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(2)
    })

    it('keeps the borrow suspended on blur while browsing and re-asserts on focus', async () => {
      const h = harness({ withWindow: true })
      h.showPick()
      await flush()
      h.setBrowsing(true)
      await flush()
      const suspendBeforeBlur = h.inputMethod.suspend.mock.calls.length
      expect(suspendBeforeBlur).toBe(1)

      h.win!.blur()
      await flush()
      // Override released back to the borrowed suspension; nothing restored.
      expect(h.inputMethod.suspend).toHaveBeenCalledTimes(suspendBeforeBlur + 1)
      expect(h.inputMethod.restore).not.toHaveBeenCalled()
      expect(h.quickPickVim.isBrowsing()).toBe(true)

      const switchBeforeFocus = h.inputMethod.switchToEnglish.mock.calls.length
      h.win!.focus()
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(switchBeforeFocus + 1)

      h.hide()
      await flush()
      expect(h.inputMethod.restore).toHaveBeenCalledTimes(1)
    })

    it('does not acquire the browse override while the window is unfocused', async () => {
      const h = harness({ autoSwitch: false, withWindow: true })
      h.win!.blur()
      h.showBrowse()
      await flush()
      expect(h.inputMethod.switchToEnglish).not.toHaveBeenCalled()

      h.win!.focus()
      await flush()
      expect(h.inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    })
  })
})
