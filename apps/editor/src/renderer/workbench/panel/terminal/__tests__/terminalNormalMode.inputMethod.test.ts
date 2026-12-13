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
  }
  const inputMethod = {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => true),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
  }
  const make = (surfaceKey = 'terminal:t1') =>
    new TerminalNormalModeController({
      surfaceKey,
      target: makeTerminal(),
      vimModeService: vim,
      inputMethodService: inputMethod,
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
    expect(inputMethod.restore).not.toHaveBeenCalled()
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
})
