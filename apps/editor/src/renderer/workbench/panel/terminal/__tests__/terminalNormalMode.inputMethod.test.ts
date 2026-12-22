/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  The terminal's use of the window-wide input-method ownership guard, against the
 *  real guard (the mocked unit tests live in terminalNormalMode.test.ts). The bug
 *  these pin: the terminal used to keep a private "I switched" flag, so after focus
 *  moved to another English owner it still restored Chinese under it, and a return
 *  to the terminal never switched back to English.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VimSurfaceMode } from '@universe-editor/workbench-ui'
import {
  requestInputMethod,
  resetVimInputMethodForTests,
} from '../../../../services/inputMethod/vimInputMethod.js'
import {
  TerminalNormalModeController,
  type TerminalNormalModeTarget,
} from '../terminalNormalMode.js'
import { FakeTerminal } from './fakeTerminal.js'

afterEach(() => {
  resetVimInputMethodForTests()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function makeTerminal(): TerminalNormalModeTarget {
  return new FakeTerminal({ rows: 10, cursorY: 0 })
}

function setup() {
  const modes = new Map<string, VimSurfaceMode>()
  const vim = {
    getEnabled: () => true,
    isSurfaceEnabled: () => true,
    getMode: (key: string, fallback: VimSurfaceMode) => modes.get(key) ?? fallback,
    setMode: (key: string, mode: VimSurfaceMode) => {
      modes.set(key, mode)
    },
    reportUnsupportedKey: vi.fn(),
    reportYank: vi.fn(),
  }
  const inputMethod = {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => true),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
  }
  const make = (
    surfaceKey = 'terminal:t1',
    options: {
      autoSwitchInputMethod?: () => boolean
      autoSwitchInputMethodOnFocus?: () => boolean
    } = {},
  ) =>
    new TerminalNormalModeController({
      surfaceKey,
      target: makeTerminal(),
      vimModeService: vim,
      inputMethodService: inputMethod,
      autoSwitchInputMethodOnFocus: options.autoSwitchInputMethodOnFocus ?? (() => true),
      ...(options.autoSwitchInputMethod === undefined
        ? {}
        : { autoSwitchInputMethod: options.autoSwitchInputMethod }),
      copySelection: async () => {},
    })
  return { make, inputMethod }
}

describe('TerminalNormalModeController input method (real ownership guard)', () => {
  it('does not restore Chinese under another owner that took English after focus moved', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()
    terminal.enterNormalMode()
    await settle()
    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

    // Focus moves into a Normal-mode editor, which takes the ownership first.
    requestInputMethod({}, inputMethod, 'english')
    terminal.handleFocusOut()
    await settle()

    expect(inputMethod.restore).not.toHaveBeenCalled()
  })

  it('switches back to English when focus returns to a terminal that is still in Normal mode', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()
    terminal.enterNormalMode()
    terminal.handleFocusOut()
    await settle()
    expect(inputMethod.restore).toHaveBeenCalledTimes(1)

    terminal.handleFocusIn()
    await settle()
    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(2)
  })

  it('leaves another owner’s English alone when a Normal terminal is detached', async () => {
    const { make, inputMethod } = setup()
    const background = make('terminal:bg')
    background.enterNormalMode()
    await settle()
    // Another surface now holds English; the background terminal going away is silent.
    requestInputMethod({}, inputMethod, 'english')

    background.dispose()
    await settle()

    expect(inputMethod.restore).not.toHaveBeenCalled()
  })

  it('restores once when the holding terminal is detached on reparent', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()
    terminal.enterNormalMode()
    await settle()

    terminal.dispose()
    await settle()

    expect(inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('switches a focused Insert terminal to English and leaves the hold suspended', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()

    terminal.handleFocusIn()
    await settle()

    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
    expect(inputMethod.suspend).toHaveBeenLastCalledWith({ preserveUserChoice: true })
    expect(inputMethod.restore).not.toHaveBeenCalled()
  })

  it('does not switch a focused Insert terminal when the focus switch is off', async () => {
    const { make, inputMethod } = setup()
    const terminal = make('terminal:t1', { autoSwitchInputMethodOnFocus: () => false })

    terminal.handleFocusIn()
    await settle()

    expect(inputMethod.switchToEnglish).not.toHaveBeenCalled()
    expect(inputMethod.suspend).not.toHaveBeenCalled()
  })

  it('does not repeat the switch when another sync runs in the same focus', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()

    terminal.handleFocusIn()
    await settle()
    terminal.syncInputMethod()
    await settle()

    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
  })

  it('restores the input method when the Insert terminal loses focus', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()

    terminal.handleFocusIn()
    await settle()
    terminal.handleFocusOut()
    await settle()

    expect(inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('keeps English through Normal → Insert instead of restoring the pre-Normal layout', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()

    terminal.enterNormalMode()
    await settle()
    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

    terminal.exitNormalMode()
    await settle()

    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
    expect(inputMethod.restore).not.toHaveBeenCalled()
    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)

    terminal.handleFocusOut()
    await settle()
    expect(inputMethod.restore).toHaveBeenCalledTimes(1)
  })

  it('does not restore when Normal → Insert happens before the switch settles', async () => {
    const { make, inputMethod } = setup()
    let finishSwitch!: (value: boolean) => void
    inputMethod.switchToEnglish.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishSwitch = resolve
        }),
    )
    const terminal = make()

    terminal.enterNormalMode()
    terminal.exitNormalMode()
    await settle()

    expect(inputMethod.suspend).not.toHaveBeenCalled()
    expect(inputMethod.restore).not.toHaveBeenCalled()

    finishSwitch(true)
    await settle()

    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
    expect(inputMethod.restore).not.toHaveBeenCalled()
  })

  it('re-holds English when re-entering Normal after the Insert one-shot', async () => {
    const { make, inputMethod } = setup()
    const terminal = make()

    terminal.enterNormalMode()
    await settle()
    terminal.exitNormalMode()
    await settle()
    terminal.enterNormalMode()
    await settle()

    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(2)
    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
    expect(inputMethod.restore).not.toHaveBeenCalled()
  })

  it('runs the Insert one-shot on exit even when vim.autoSwitchInputMethod=false', async () => {
    const { make, inputMethod } = setup()
    const terminal = make('terminal:t1', { autoSwitchInputMethod: () => false })

    terminal.enterNormalMode()
    await settle()
    expect(inputMethod.switchToEnglish).not.toHaveBeenCalled()

    terminal.exitNormalMode()
    await settle()

    expect(inputMethod.switchToEnglish).toHaveBeenCalledTimes(1)
    expect(inputMethod.suspend).toHaveBeenCalledTimes(1)
    expect(inputMethod.restore).not.toHaveBeenCalled()
  })
})
