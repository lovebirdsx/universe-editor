import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VimSurfaceMode } from '@universe-editor/workbench-ui'
import {
  releaseInputMethod,
  requestInputMethod,
  suspendInputMethod,
} from '../../../../services/inputMethod/vimInputMethod.js'
import type { VimMode } from '../../../editor/vim/vimTypes.js'
import {
  TerminalNormalModeController,
  createTerminalSurfaceActions,
  type TerminalEscapeToNormal,
  type TerminalSearchActions,
} from '../terminalNormalMode.js'
import { FakeTerminal, type FakeTerminalOptions } from './fakeTerminal.js'

// The window-wide owner model lives in services/inputMethod/vimInputMethod.ts (own tests);
// here only the terminal's use of it is asserted.
vi.mock('../../../../services/inputMethod/vimInputMethod.js', () => ({
  requestInputMethod: vi.fn(),
  releaseInputMethod: vi.fn(),
  suspendInputMethod: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(requestInputMethod).mockClear()
  vi.mocked(releaseInputMethod).mockClear()
  vi.mocked(suspendInputMethod).mockClear()
})

type KeyModifiers = {
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly meta?: boolean
  readonly shift?: boolean
}

function key(name: string, modifiers: KeyModifiers = {}): KeyboardEvent {
  return {
    key: name,
    ctrlKey: modifiers.ctrl ?? false,
    altKey: modifiers.alt ?? false,
    metaKey: modifiers.meta ?? false,
    shiftKey: modifiers.shift ?? false,
    keyCode: 0,
    isComposing: false,
    getModifierState: () => false,
    preventDefault: () => {},
    stopPropagation: () => {},
    stopImmediatePropagation: () => {},
  } as unknown as KeyboardEvent
}

function press(
  controller: TerminalNormalModeController,
  strokes: string | readonly string[],
): void {
  // A bare string is one key (`'Escape'` must not split into letters); pass an
  // array for a multi-stroke sequence.
  const list = typeof strokes === 'string' ? [strokes] : strokes
  for (const stroke of list) controller.handleKeyDown(key(stroke))
}

function fakeVimService(enabled = true) {
  const modes = new Map<string, VimSurfaceMode>()
  const state = { enabled, surfaceEnabled: true }
  return {
    modes,
    state,
    getEnabled: () => state.enabled,
    isSurfaceEnabled: () => state.surfaceEnabled,
    getMode: (key: string, fallback: VimSurfaceMode) => modes.get(key) ?? fallback,
    setMode: vi.fn((key: string, mode: VimSurfaceMode) => {
      modes.set(key, mode)
    }),
    reportUnsupportedKey: vi.fn(),
    reportYank: vi.fn(),
  }
}

function fakeInputMethod() {
  return {
    _serviceBrand: undefined,
    switchToEnglish: vi.fn(async () => true),
    suspend: vi.fn(async () => undefined),
    restore: vi.fn(async () => {}),
  }
}

function terminalWith(
  lines: readonly string[],
  extras: Omit<FakeTerminalOptions, 'lines'> = {},
): FakeTerminal {
  return new FakeTerminal({
    lines,
    rows: extras.rows ?? Math.max(lines.length, 1),
    viewportY: extras.viewportY ?? 0,
    cursorY: extras.cursorY ?? 0,
    ...extras,
  })
}

function makeController(
  overrides: {
    enabled?: boolean
    inputMethod?: ReturnType<typeof fakeInputMethod>
    autoSwitch?: () => boolean
    autoSwitchOnFocus?: () => boolean
    isSearchFocused?: () => boolean
    terminal?: FakeTerminal
    escapeToNormal?: () => TerminalEscapeToNormal
    search?: TerminalSearchActions
    useClipboard?: () => boolean
    readYankFeedback?: () => boolean
    onSubModeChange?: (mode: VimMode) => void
  } = {},
) {
  const target = overrides.terminal ?? new FakeTerminal()
  const vim = fakeVimService(overrides.enabled ?? true)
  const copy = vi.fn(async () => {})
  const writeClipboard = vi.fn()
  const search: TerminalSearchActions = overrides.search ?? {
    open: vi.fn(),
    repeat: vi.fn(),
    searchWord: vi.fn(),
    clear: vi.fn(),
  }
  const controller = new TerminalNormalModeController({
    surfaceKey: 'terminal:t1',
    target,
    getElement: () => null,
    vimModeService: vim,
    ...(overrides.inputMethod !== undefined ? { inputMethodService: overrides.inputMethod } : {}),
    ...(overrides.autoSwitch !== undefined ? { autoSwitchInputMethod: overrides.autoSwitch } : {}),
    ...(overrides.autoSwitchOnFocus !== undefined
      ? { autoSwitchInputMethodOnFocus: overrides.autoSwitchOnFocus }
      : { autoSwitchInputMethodOnFocus: () => true }),
    ...(overrides.isSearchFocused !== undefined
      ? { isSearchFocused: overrides.isSearchFocused }
      : {}),
    ...(overrides.escapeToNormal !== undefined ? { escapeToNormal: overrides.escapeToNormal } : {}),
    copySelection: copy,
    writeClipboard,
    ...(overrides.useClipboard !== undefined
      ? { readUseSystemClipboard: overrides.useClipboard }
      : {}),
    ...(overrides.readYankFeedback !== undefined
      ? { readYankFeedback: overrides.readYankFeedback }
      : {}),
    ...(overrides.onSubModeChange !== undefined
      ? { onSubModeChange: overrides.onSubModeChange }
      : {}),
    search,
  })
  return { controller, target, vim, copy, writeClipboard, search }
}

describe('TerminalNormalModeController modes', () => {
  it('enters terminal-normal, focuses the terminal and remembers the surface', () => {
    const { controller, target, vim } = makeController()

    expect(controller.enterNormalMode()).toBe(true)
    expect(target.focused).toBe(1)
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
    expect(controller.isNormalMode()).toBe(true)
  })

  it('does nothing when the global Vim switch is off', () => {
    const { controller, target, vim } = makeController({ enabled: false })

    expect(controller.enterNormalMode()).toBe(false)
    expect(vim.setMode).not.toHaveBeenCalled()
    expect(target.focused).toBe(0)
    expect(controller.isNormalMode()).toBe(false)
  })

  it('does nothing when the terminal surface is disabled', () => {
    const { controller, vim } = makeController()
    vim.state.surfaceEnabled = false

    expect(controller.enterNormalMode()).toBe(false)
    expect(controller.isNormalMode()).toBe(false)
  })

  it('leaves to insert and keeps focus in the terminal', () => {
    const { controller, target, vim } = makeController()
    controller.enterNormalMode()

    expect(controller.exitNormalMode()).toBe(true)
    expect(vim.modes.get('terminal:t1')).toBe('insert')
    expect(target.focused).toBe(2)
  })

  it('Escape with a Visual selection clears it and stays in Normal mode', () => {
    const { controller, vim } = makeController()
    controller.enterNormalMode()
    controller.startSelection()

    expect(controller.exitNormalMode()).toBe(false)
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
    expect(controller.getVisual()).toBeNull()
  })

  it('falls back to the shell cursor for the initial position', () => {
    const terminal = new FakeTerminal({
      lines: ['alpha beta', 'gamma delta', 'epsilon zeta'],
      rows: 3,
      viewportY: 0,
      cursorY: 1,
      cursorX: 6,
    })
    const { controller } = makeController({ terminal })

    controller.enterNormalMode()

    expect(controller.getCursor()).toEqual({ line: 2, column: 7 })
  })

  it('reports the sub-mode back to normal when detached in Visual', () => {
    const onSubModeChange = vi.fn()
    const { controller } = makeController({ onSubModeChange })
    controller.enterNormalMode()
    press(controller, 'v')
    onSubModeChange.mockClear()

    controller.dispose()

    expect(onSubModeChange).toHaveBeenCalledWith('normal')
  })
})

describe('TerminalNormalModeController escape policy', () => {
  it('enters Normal on the normal buffer with auto', () => {
    const { controller } = makeController()

    expect(controller.enterNormalOnEscape()).toBe(true)
    expect(controller.isNormalMode()).toBe(true)
  })

  it('passes Esc through on the alternate screen with auto', () => {
    const { controller } = makeController({
      terminal: new FakeTerminal({ bufferType: 'alternate' }),
    })

    expect(controller.enterNormalOnEscape()).toBe(false)
    expect(controller.isNormalMode()).toBe(false)
  })

  it('always enters even on the alternate screen', () => {
    const { controller } = makeController({
      terminal: new FakeTerminal({ bufferType: 'alternate' }),
      escapeToNormal: () => 'always',
    })

    expect(controller.enterNormalOnEscape()).toBe(true)
    expect(controller.isNormalMode()).toBe(true)
  })

  it('off keeps Esc for the shell', () => {
    const { controller } = makeController({ escapeToNormal: () => 'off' })

    expect(controller.enterNormalOnEscape()).toBe(false)
    expect(controller.isNormalMode()).toBe(false)
  })

  it('double requires a second Esc inside the window', () => {
    const { controller } = makeController({ escapeToNormal: () => 'double' })

    expect(controller.enterNormalOnEscape()).toBe(false)
    expect(controller.isNormalMode()).toBe(false)
    expect(controller.enterNormalOnEscape()).toBe(true)
    expect(controller.isNormalMode()).toBe(true)
  })

  it('double only pairs consecutive Esc presses', () => {
    const { controller } = makeController({ escapeToNormal: () => 'double' })

    expect(controller.enterNormalOnEscape()).toBe(false)
    // A key on its way to the shell breaks the pair.
    controller.noteInsertKey('a')
    expect(controller.enterNormalOnEscape()).toBe(false)
    expect(controller.isNormalMode()).toBe(false)
    expect(controller.enterNormalOnEscape()).toBe(true)
  })

  it('noteInsertKey keeps Esc (and only Esc) in the pair', () => {
    const { controller } = makeController({ escapeToNormal: () => 'double' })

    expect(controller.enterNormalOnEscape()).toBe(false)
    controller.noteInsertKey('Escape')
    expect(controller.enterNormalOnEscape()).toBe(true)
  })

  it('does not consume Esc while already in Normal', () => {
    const { controller } = makeController()
    controller.enterNormalMode()

    expect(controller.enterNormalOnEscape()).toBe(false)
  })
})

describe('TerminalNormalModeController cursor motions', () => {
  const LINES = ['alpha beta', 'gamma delta', 'epsilon zeta']

  function setup(): ReturnType<typeof makeController> & { terminal: FakeTerminal } {
    const terminal = terminalWith(LINES)
    const result = makeController({ terminal })
    result.controller.enterNormalMode()
    return { ...result, terminal }
  }

  it('j / k move the virtual cursor between lines', () => {
    const { controller } = setup()

    press(controller, 'j')
    expect(controller.getCursor().line).toBe(2)
    press(controller, 'j')
    expect(controller.getCursor().line).toBe(3)
    press(controller, 'j')
    expect(controller.getCursor().line).toBe(3)
    press(controller, 'k')
    expect(controller.getCursor().line).toBe(2)
  })

  it('h / l move by characters and clamp at the line edges', () => {
    const { controller } = setup()

    press(controller, 'l')
    expect(controller.getCursor()).toEqual({ line: 1, column: 2 })
    press(controller, 'h')
    press(controller, 'h')
    expect(controller.getCursor()).toEqual({ line: 1, column: 1 })
  })

  it('w / b / e use word motions', () => {
    const { controller } = setup()

    press(controller, 'w')
    expect(controller.getCursor()).toEqual({ line: 1, column: 7 })
    press(controller, 'b')
    expect(controller.getCursor()).toEqual({ line: 1, column: 1 })
    press(controller, 'e')
    expect(controller.getCursor()).toEqual({ line: 1, column: 5 })
  })

  it('0 / $ go to the line edges', () => {
    const { controller } = setup()

    press(controller, '$')
    expect(controller.getCursor()).toEqual({ line: 1, column: 10 })
    press(controller, '0')
    expect(controller.getCursor()).toEqual({ line: 1, column: 1 })
  })

  it('gg / G jump to the first and last buffer lines', () => {
    const { controller } = setup()

    press(controller, ['g', 'g'])
    expect(controller.getCursor().line).toBe(1)
    press(controller, 'G')
    expect(controller.getCursor().line).toBe(3)
  })

  it('applies counts: 3j / 2l', () => {
    const { controller } = setup()

    press(controller, ['3', 'j'])
    expect(controller.getCursor().line).toBe(3)
    press(controller, ['2', 'l'])
    expect(controller.getCursor().column).toBe(3)
  })

  it('H / M / L target the visible viewport lines', () => {
    const terminal = new FakeTerminal({
      lines: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`),
      rows: 5,
      viewportY: 5,
      cursorY: 0,
    })
    const { controller } = makeController({ terminal })
    controller.enterNormalMode()

    press(controller, 'H')
    expect(controller.getCursor().line).toBe(6)
    press(controller, 'M')
    expect(controller.getCursor().line).toBe(8)
    press(controller, 'L')
    expect(controller.getCursor().line).toBe(10)
  })

  it('zt / zz / zb reveal the cursor line at the viewport edge', () => {
    const terminal = new FakeTerminal({
      lines: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`),
      rows: 5,
      viewportY: 5,
      cursorY: 0,
    })
    const { controller } = makeController({ terminal })
    controller.enterNormalMode()
    press(controller, 'H')
    press(controller, ['2', 'j'])
    expect(controller.getCursor().line).toBe(8)

    press(controller, ['z', 't'])
    expect(terminal.scrollToLineCalls.at(-1)).toBe(7)
    press(controller, ['z', 'z'])
    expect(terminal.scrollToLineCalls.at(-1)).toBe(5)
    press(controller, ['z', 'b'])
    expect(terminal.scrollToLineCalls.at(-1)).toBe(3)
  })

  it('mouse clicks put the cursor on the clicked line and cell', () => {
    const { controller } = setup()

    controller.handleMouseClick(2, 6)

    expect(controller.getCursor()).toEqual({ line: 2, column: 7 })
  })

  it('follows output while the cursor sits on the last line', () => {
    const terminal = new FakeTerminal({
      lines: ['a', 'b'],
      rows: 5,
      viewportY: 0,
      cursorY: 1,
    })
    const { controller } = makeController({ terminal })
    controller.enterNormalMode()
    expect(controller.getCursor().line).toBe(2)

    terminal.appendLine('c')
    controller.refreshAfterWrite()

    expect(controller.getCursor().line).toBe(3)
  })
})

describe('TerminalNormalModeController yank', () => {
  const LINES = ['alpha beta', 'gamma delta', 'epsilon zeta']

  function setup(): ReturnType<typeof makeController> & { terminal: FakeTerminal } {
    const terminal = terminalWith(LINES)
    const result = makeController({ terminal })
    result.controller.enterNormalMode()
    return { ...result, terminal }
  }

  it('yy copies the current line and stays in Normal mode', () => {
    const { controller, vim, writeClipboard } = setup()

    press(controller, ['y', 'y'])

    expect(writeClipboard).toHaveBeenCalledWith('alpha beta\n')
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
    expect(vim.reportYank).toHaveBeenCalledWith({
      text: 'alpha beta\n',
      register: null,
      lineCount: 1,
      charCount: 10,
      surfaceKey: 'terminal:t1',
    })
  })

  it('yw yanks from the cursor to the next word', () => {
    const { controller, vim, writeClipboard } = setup()

    press(controller, ['y', 'w'])

    expect(writeClipboard).toHaveBeenCalledWith('alpha ')
    expect(vim.reportYank).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'alpha ', lineCount: 1, charCount: 6 }),
    )
  })

  it('skips the yank summary when vim.yankFeedback is off', () => {
    const terminal = terminalWith(LINES)
    const { controller, vim } = makeController({
      terminal,
      readYankFeedback: () => false,
    })
    controller.enterNormalMode()

    press(controller, ['y', 'y'])

    expect(vim.reportYank).not.toHaveBeenCalled()
  })

  it('keeps yank respects vim.useSystemClipboard=false for the unnamed register', () => {
    const terminal = terminalWith(LINES)
    const { controller, writeClipboard } = makeController({ terminal, useClipboard: () => false })
    controller.enterNormalMode()

    press(controller, ['y', 'y'])

    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('refuses write operators', () => {
    const { controller, vim, writeClipboard } = setup()

    press(controller, ['d', 'd'])

    expect(vim.reportUnsupportedKey).toHaveBeenCalledWith('dd')
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(vim.reportYank).not.toHaveBeenCalled()
    expect(controller.getMode()).toBe('normal')
  })

  it('refuses single-key write commands', () => {
    const { controller, vim } = setup()

    press(controller, 'x')

    expect(vim.reportUnsupportedKey).toHaveBeenCalledWith('x')
    expect(controller.getMode()).toBe('normal')
  })

  it('a mouse selection yanks on y, but not while a count is being typed', () => {
    const { controller, terminal, writeClipboard } = setup()
    terminal.select('gamma')

    press(controller, ['3', 'y'])
    expect(writeClipboard).not.toHaveBeenCalled()

    // `3y` is an operator waiting for a motion; Esc drops it without copying.
    press(controller, 'Escape')
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('copies a mouse selection on y when nothing is pending', () => {
    const { controller, terminal, vim, writeClipboard } = setup()
    terminal.select('gamma')

    press(controller, 'y')

    expect(writeClipboard).toHaveBeenCalledWith('gamma')
    expect(vim.reportYank).toHaveBeenCalledWith({
      text: 'gamma',
      register: '*',
      lineCount: 1,
      charCount: 5,
      surfaceKey: 'terminal:t1',
    })
  })
})

describe('TerminalNormalModeController Visual', () => {
  const LINES = ['alpha beta', 'gamma delta', 'epsilon zeta']

  function setup(): ReturnType<typeof makeController> {
    const terminal = terminalWith(LINES)
    const result = makeController({ terminal })
    result.controller.enterNormalMode()
    return result
  }

  it('v enters characterwise Visual, V linewise', () => {
    const { controller } = setup()

    press(controller, 'v')
    expect(controller.getMode()).toBe('visual')
    expect(controller.getVisual()?.mode).toBe('visual')

    press(controller, 'v')
    expect(controller.getMode()).toBe('normal')

    press(controller, 'V')
    expect(controller.getMode()).toBe('visual-line')
  })

  it('y in Visual copies the range and stays in Normal', () => {
    const { controller, vim, writeClipboard } = setup()

    press(controller, ['v', 'e', 'y'])

    expect(writeClipboard).toHaveBeenCalledWith('alpha')
    expect(vim.reportYank).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'alpha', lineCount: 1, charCount: 5 }),
    )
    expect(controller.getMode()).toBe('normal')
    expect(controller.getVisual()).toBeNull()
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
  })

  it('V + j + y yanks whole lines', () => {
    const { controller, writeClipboard } = setup()

    press(controller, ['V', 'j', 'y'])

    expect(writeClipboard).toHaveBeenCalledWith('alpha beta\ngamma delta\n')
    expect(controller.getMode()).toBe('normal')
  })

  it('o swaps the Visual endpoints', () => {
    const { controller } = setup()
    press(controller, ['v', 'l', 'l'])

    press(controller, 'o')

    const visual = controller.getVisual()
    expect(visual?.anchor).toEqual({ line: 1, column: 3 })
    expect(visual?.cursor).toEqual({ line: 1, column: 1 })
  })

  it('gv reselects the last Visual range', () => {
    const { controller } = setup()
    press(controller, ['v', 'l', 'y'])
    expect(controller.getVisual()).toBeNull()

    press(controller, ['g', 'v'])

    expect(controller.getMode()).toBe('visual')
    expect(controller.getVisual()?.anchor).toEqual({ line: 1, column: 1 })
    expect(controller.getVisual()?.cursor).toEqual({ line: 1, column: 2 })
  })
})

describe('TerminalNormalModeController search routing', () => {
  it('routes / ? n N * # through the search actions', () => {
    const terminal = terminalWith(['alpha beta', 'gamma delta'])
    const search: TerminalSearchActions = {
      open: vi.fn(),
      repeat: vi.fn(),
      searchWord: vi.fn(),
      clear: vi.fn(),
    }
    const { controller } = makeController({ terminal, search })
    controller.enterNormalMode()

    press(controller, '/')
    expect(search.open).toHaveBeenCalledWith('forward', 1)
    press(controller, '?')
    expect(search.open).toHaveBeenCalledWith('backward', 1)
    press(controller, 'n')
    expect(search.repeat).toHaveBeenCalledWith(false, 1)
    press(controller, 'N')
    expect(search.repeat).toHaveBeenCalledWith(true, 1)
    press(controller, '*')
    expect(search.searchWord).toHaveBeenCalledWith('alpha', 'forward', 1)
    press(controller, '#')
    expect(search.searchWord).toHaveBeenCalledWith('alpha', 'backward', 1)
  })

  it('Normal-mode Esc clears search highlights and stays in Normal', () => {
    const search: TerminalSearchActions = {
      open: vi.fn(),
      repeat: vi.fn(),
      searchWord: vi.fn(),
      clear: vi.fn(),
    }
    const { controller, vim } = makeController({ search })
    controller.enterNormalMode()

    press(controller, 'Escape')

    expect(search.clear).toHaveBeenCalledTimes(1)
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
  })

  it('uses the editor keyword class for * and # (so foo$bar is one word)', () => {
    const terminal = terminalWith(['foo$bar baz'])
    const search: TerminalSearchActions = {
      open: vi.fn(),
      repeat: vi.fn(),
      searchWord: vi.fn(),
      clear: vi.fn(),
    }
    const { controller } = makeController({ terminal, search })
    controller.enterNormalMode()

    press(controller, '*')

    expect(search.searchWord).toHaveBeenCalledWith('foo$bar', 'forward', 1)
  })

  it('i / a / q leave Normal mode for the shell', () => {
    for (const stroke of ['i', 'a', 'q']) {
      const { controller, vim } = makeController()
      controller.enterNormalMode()

      press(controller, stroke)

      expect(vim.modes.get('terminal:t1')).toBe('insert')
    }
  })
})

describe('TerminalNormalModeController pending state', () => {
  it('exposes a pending hint after a prefix key', () => {
    const { controller } = makeController()
    controller.enterNormalMode()

    press(controller, 'g')

    expect(controller.getPendingHint()?.prefix).toContain('g')
    expect(controller.isAwaitingCharArg()).toBe(false)
  })

  it('hands a typed count to the shared engine and clears it', () => {
    const { controller } = makeController()
    controller.enterNormalMode()

    press(controller, '3')

    expect(controller.takeCount()).toBe(3)
    expect(controller.getPendingHint()).toBeUndefined()
  })
})

describe('TerminalNormalModeController input method', () => {
  it('claims English on entry and re-runs the Insert one-shot on exit', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod })

    controller.enterNormalMode()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')

    vi.mocked(releaseInputMethod).mockClear()
    controller.exitNormalMode()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenCalledTimes(1)
    expect(releaseInputMethod).not.toHaveBeenCalled()
  })

  it('keeps the Insert one-shot independent of vim.autoSwitchInputMethod', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod, autoSwitch: () => false })

    controller.enterNormalMode()
    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()

    controller.exitNormalMode()

    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenCalledTimes(1)
  })

  it('hands the input method back when focus leaves and re-asserts it on return', () => {
    const inputMethod = fakeInputMethod()
    const { controller, vim } = makeController({ inputMethod })
    controller.enterNormalMode()
    vi.mocked(requestInputMethod).mockClear()

    controller.handleFocusOut()
    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
    expect(requestInputMethod).not.toHaveBeenCalled()
    // Leaving focus is not leaving Normal mode.
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')

    controller.handleFocusIn()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
  })

  it('switches a focused Insert terminal to English once, then suspends the hold', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod })

    controller.handleFocusIn()

    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, {
      preserveUserChoice: true,
    })

    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    controller.syncInputMethod()

    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('does not switch on focus when the option is omitted (default disabled)', () => {
    const inputMethod = fakeInputMethod()
    const controller = new TerminalNormalModeController({
      surfaceKey: 'terminal:t1',
      target: new FakeTerminal(),
      vimModeService: fakeVimService(),
      inputMethodService: inputMethod,
      copySelection: async () => {},
    })

    controller.handleFocusIn()

    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('honours terminal.integrated.autoSwitchInputMethodOnFocus=false', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod, autoSwitchOnFocus: () => false })

    controller.handleFocusIn()

    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
  })

  it('does not switch while the search box owns focus and re-applies when focus returns', () => {
    const inputMethod = fakeInputMethod()
    const state = { searchFocused: true }
    const { controller } = makeController({
      inputMethod,
      isSearchFocused: () => state.searchFocused,
    })

    controller.handleFocusIn()
    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)

    state.searchFocused = false
    controller.handleFocusIn()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, {
      preserveUserChoice: true,
    })
  })

  it('re-runs the Insert one-shot after a focus switch', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod })
    controller.handleFocusIn()
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()

    controller.enterNormalMode()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).not.toHaveBeenCalled()

    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    controller.exitNormalMode()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenCalledTimes(1)
    expect(releaseInputMethod).not.toHaveBeenCalled()
  })

  it('re-arms before the synchronous mode-change subscriber runs', () => {
    const inputMethod = fakeInputMethod()
    const { controller, vim } = makeController({ inputMethod })
    controller.handleFocusIn()
    vim.setMode.mockImplementation((key, mode) => {
      vim.modes.set(key, mode)
      if (mode === 'insert') controller.syncInputMethod()
    })
    controller.enterNormalMode()
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    vi.mocked(releaseInputMethod).mockClear()

    controller.exitNormalMode()

    expect(releaseInputMethod).not.toHaveBeenCalled()
    expect(requestInputMethod).toHaveBeenCalledTimes(1)
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenCalledTimes(1)
  })

  it('restores when leaving Normal with the focus switch turned off', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({
      inputMethod,
      autoSwitchOnFocus: () => false,
    })
    controller.handleFocusIn()
    controller.enterNormalMode()
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    vi.mocked(releaseInputMethod).mockClear()

    controller.exitNormalMode()

    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('releases on focus out and re-arms on the next focus in', () => {
    const inputMethod = fakeInputMethod()
    const { controller } = makeController({ inputMethod })
    controller.handleFocusIn()
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    vi.mocked(releaseInputMethod).mockClear()

    controller.handleFocusOut()
    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)

    vi.mocked(requestInputMethod).mockClear()
    controller.handleFocusIn()
    expect(requestInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, 'english')
    expect(suspendInputMethod).toHaveBeenLastCalledWith(controller, inputMethod, {
      preserveUserChoice: true,
    })
  })

  it('stops the switch when the option is turned off at runtime', () => {
    const inputMethod = fakeInputMethod()
    const state = { enabled: true }
    const { controller } = makeController({
      inputMethod,
      autoSwitchOnFocus: () => state.enabled,
    })
    controller.handleFocusIn()
    vi.mocked(requestInputMethod).mockClear()
    vi.mocked(suspendInputMethod).mockClear()
    vi.mocked(releaseInputMethod).mockClear()

    state.enabled = false
    controller.syncInputMethod()

    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
    expect(requestInputMethod).not.toHaveBeenCalled()
    expect(suspendInputMethod).not.toHaveBeenCalled()
  })

  it('re-asserts English after a remount when the remembered mode is still Normal', () => {
    const inputMethod = fakeInputMethod()
    const first = makeController({ inputMethod })
    first.controller.enterNormalMode()

    // Reparent: the old view detaches, the mode memory stays, a new controller
    // attaches to the same surface key and sees focus come back.
    first.controller.dispose()
    expect(first.vim.modes.get('terminal:t1')).toBe('terminal-normal')
    expect(releaseInputMethod).toHaveBeenLastCalledWith(first.controller, inputMethod)

    const second = new TerminalNormalModeController({
      surfaceKey: 'terminal:t1',
      target: first.target,
      vimModeService: first.vim,
      inputMethodService: inputMethod,
      copySelection: first.copy,
    })
    expect(second.isNormalMode()).toBe(true)
    second.handleFocusIn()
    expect(requestInputMethod).toHaveBeenLastCalledWith(second, inputMethod, 'english')
  })

  it('follows a runtime vim.enabled / mode change through syncInputMethod', () => {
    const inputMethod = fakeInputMethod()
    const { controller, vim } = makeController({ inputMethod })
    controller.enterNormalMode()
    vi.mocked(releaseInputMethod).mockClear()

    vim.state.enabled = false
    controller.syncInputMethod()

    expect(releaseInputMethod).toHaveBeenLastCalledWith(controller, inputMethod)
  })
})

describe('createTerminalSurfaceActions', () => {
  function setup(): ReturnType<typeof makeController> & { terminal: FakeTerminal } {
    const terminal = new FakeTerminal({
      lines: Array.from({ length: 10 }, (_, i) => `line ${i + 1}`),
      rows: 4,
      viewportY: 0,
      cursorY: 0,
    })
    const result = makeController({ terminal })
    result.controller.enterNormalMode()
    return { ...result, terminal }
  }

  it('maps move / scroll / page / first / last onto the controller', () => {
    const { controller, terminal } = setup()
    const actions = createTerminalSurfaceActions(controller)
    // The shell cursor starts at the bottom page; start from the first line.
    actions.first?.(0)
    expect(controller.getCursor().line).toBe(1)

    actions.move?.('down', 2)
    expect(controller.getCursor().line).toBe(3)
    actions.scrollViewport?.('down', 3)
    expect(terminal.scrollLinesCalls).toEqual([3])
    actions.page?.('down', 1)
    expect(controller.getCursor().line).toBe(5)
    actions.first?.(0)
    expect(controller.getCursor().line).toBe(1)
    actions.last?.(0)
    expect(controller.getCursor().line).toBe(10)
  })

  it('treats a count on gg / G as the 1-based buffer line', () => {
    const { controller } = setup()
    const actions = createTerminalSurfaceActions(controller)

    actions.first?.(6)
    expect(controller.getCursor().line).toBe(6)
    actions.last?.(2)
    expect(controller.getCursor().line).toBe(2)
  })

  it('forwards the context menu request with its count', () => {
    const { controller } = setup()
    const contextMenu = vi.fn()

    createTerminalSurfaceActions(controller, { contextMenu }).contextMenu?.(3)

    expect(contextMenu).toHaveBeenCalledWith(3)
  })

  it('routes strokes and Esc through the controller', () => {
    const { controller, vim } = setup()
    const actions = createTerminalSurfaceActions(controller)

    expect(actions.handleStroke?.(key('l'))).toBe(true)
    expect(controller.getCursor().column).toBe(2)

    actions.escape?.(1)
    expect(vim.modes.get('terminal:t1')).toBe('insert')
  })

  it('lets the host decide on Esc while the shell owns the keyboard', () => {
    const { controller, vim } = makeController()
    const actions = createTerminalSurfaceActions(controller)

    expect(actions.enterNormalOnEscape?.(key('Escape'))).toBe(true)
    expect(vim.modes.get('terminal:t1')).toBe('terminal-normal')
  })
})
