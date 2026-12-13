/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type { QuickPickState } from '@universe-editor/workbench-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetVimInputMethodForTests } from '../../services/inputMethod/vimInputMethod.js'
import { QuickInputImeContribution } from '../QuickInputImeContribution.js'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function harness(autoSwitch = true) {
  const stateEmitter = new Emitter<QuickPickState | null>()
  const configEmitter = new Emitter<{ affectsConfiguration(key: string): boolean }>()
  const state = { current: null as QuickPickState | null, autoSwitch }
  const quickInput = {
    get currentState() {
      return state.current
    },
    onDidChangeState: stateEmitter.event,
  }
  const inputMethod = {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => true),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
  }
  const config = {
    get: (key: string) =>
      key === 'quickInput.autoSwitchInputMethod' ? state.autoSwitch : undefined,
    onDidChangeConfiguration: configEmitter.event,
  }
  const contribution = new QuickInputImeContribution(
    quickInput as never,
    inputMethod as never,
    config as never,
  )
  const show = (next: QuickPickState | null): void => {
    state.current = next
    stateEmitter.fire(next)
  }
  return {
    contribution,
    inputMethod,
    showPick: () => show({ type: 'pick' }),
    showInput: () => show({ type: 'input' }),
    hide: () => show(null),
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
})
