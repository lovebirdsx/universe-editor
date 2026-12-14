/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it } from 'vitest'
import { getVimRegister, resetVimRegisterForTests, setVimRegister } from '../vimRegisters.js'
import { resetVimSessionForTests } from '../vimSession.js'
import type { VimEditorSelection, VimPosition } from '../vimTypes.js'
import { createVimHarness, type createTextEditor } from './fakeVimEditor.js'

type Fake = ReturnType<typeof createTextEditor>

beforeEach(() => {
  resetVimRegisterForTests()
  resetVimSessionForTests()
})

function caret(line: number, column: number): VimEditorSelection {
  return {
    startLineNumber: line,
    startColumn: column,
    endLineNumber: line,
    endColumn: column,
    selectionStartLineNumber: line,
    selectionStartColumn: column,
    positionLineNumber: line,
    positionColumn: column,
  }
}

function range(line: number, startColumn: number, endColumn: number): VimEditorSelection {
  return {
    startLineNumber: line,
    startColumn,
    endLineNumber: line,
    endColumn,
    selectionStartLineNumber: line,
    selectionStartColumn: startColumn,
    positionLineNumber: line,
    positionColumn: endColumn,
  }
}

/** A Monaco selection with a drag direction: anchor where the drag started, position the moving end. */
function drag(anchor: VimPosition, position: VimPosition): VimEditorSelection {
  const forward =
    anchor.line < position.line ||
    (anchor.line === position.line && anchor.column <= position.column)
  const start = forward ? anchor : position
  const end = forward ? position : anchor
  return {
    startLineNumber: start.line,
    startColumn: start.column,
    endLineNumber: end.line,
    endColumn: end.column,
    selectionStartLineNumber: anchor.line,
    selectionStartColumn: anchor.column,
    positionLineNumber: position.line,
    positionColumn: position.column,
  }
}

function setCarets(fake: Fake, ...positions: VimPosition[]): void {
  fake.editor.setSelections(positions.map((position) => caret(position.line, position.column)))
}

function setRanges(fake: Fake, ...ranges: VimEditorSelection[]): void {
  fake.editor.setSelections(ranges)
}

describe('multi-cursor motions', () => {
  it('moves every caret with j', () => {
    const h = createVimHarness(['abc', 'def', 'ghi'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('j')
    expect(h.fake.cursors()).toEqual([
      { line: 2, column: 1 },
      { line: 3, column: 1 },
    ])
  })

  it('collapses a mouse selection to its caret before moving', () => {
    const h = createVimHarness(['abc def'])
    setRanges(h.fake, range(1, 1, 4))
    h.keys('l')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 5 }])
    expect(h.fake.selection()).toMatchObject({ startColumn: 5, endColumn: 5 })
  })

  it('collapses each selection toward its own directional edge', () => {
    const h = createVimHarness(['alpha', 'bravo', 'charlie', 'delta', 'echo'])
    setRanges(h.fake, drag({ line: 1, column: 2 }, { line: 2, column: 3 }), caret(4, 1))
    h.keys('j')
    expect(h.fake.cursors()).toEqual([
      { line: 3, column: 3 },
      { line: 5, column: 1 },
    ])
  })
})

describe('multi-cursor x / s / ~', () => {
  it('deletes at every caret in one undo step', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('x')
    expect(h.fake.lines()).toEqual(['bc', 'ef'])
    expect(getVimRegister()).toEqual({ text: 'a\nd', linewise: false })
    expect(h.fake.undoDepth()).toBe(1)
    h.keys('u')
    expect(h.fake.lines()).toEqual(['abc', 'def'])
    expect(h.fake.cursors()).toHaveLength(2)
  })

  it('substitutes at every caret and then types into all of them', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('s')
    h.fake.typeText('X')
    h.keys('<Esc>')
    expect(h.fake.lines()).toEqual(['Xbc', 'Xef'])
    expect(h.fake.cursors()).toHaveLength(1)
  })

  it('toggles the case at every caret', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('~')
    expect(h.fake.lines()).toEqual(['Abc', 'Def'])
  })

  it('keeps the unnamed register at carets with the black-hole option', () => {
    const h = createVimHarness(['abc', 'def'], {
      config: { 'vim.deleteCharToBlackHole': true },
    })
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    setVimRegister({ text: 'keep', linewise: false })
    h.keys('x')
    expect(h.fake.lines()).toEqual(['bc', 'ef'])
    expect(getVimRegister()).toEqual({ text: 'keep', linewise: false })
  })

  it('keeps the unnamed register for a non-empty selection with the black-hole option', () => {
    const h = createVimHarness(['abc def'], {
      config: { 'vim.deleteCharToBlackHole': true },
    })
    setRanges(h.fake, range(1, 1, 4))
    setVimRegister({ text: 'keep', linewise: false })
    h.keys('x')
    expect(h.fake.lines()).toEqual([' def'])
    expect(getVimRegister()).toEqual({ text: 'keep', linewise: false })
  })
})

describe('multi-cursor operators', () => {
  it('deletes a word at every caret', () => {
    const h = createVimHarness(['one two', 'three four'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('dw')
    expect(h.fake.lines()).toEqual(['two', 'four'])
    expect(getVimRegister()).toEqual({ text: 'one \nthree ', linewise: false })
  })

  it('yanks at every caret and lands on each range start', () => {
    const h = createVimHarness(['one two', 'three four'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('yw')
    expect(getVimRegister()).toEqual({ text: 'one \nthree ', linewise: false })
    expect(h.fake.lines()).toEqual(['one two', 'three four'])
    expect(h.fake.cursors()).toEqual([
      { line: 1, column: 1 },
      { line: 2, column: 1 },
    ])
    expect(h.vim.reportYank).toHaveBeenCalledTimes(1)
    expect(h.vim.reportYank).toHaveBeenCalledWith(
      expect.objectContaining({ lineCount: 2, charCount: 10, surfaceKey: 'editor:test' }),
    )
  })
})

describe('selections d / c / y', () => {
  it('deletes every selection in one undo step and keeps them after undo', () => {
    const h = createVimHarness(['abcdef'])
    setRanges(h.fake, range(1, 1, 3), range(1, 5, 6))
    h.keys('d')
    expect(h.fake.lines()).toEqual(['cdf'])
    expect(getVimRegister()).toEqual({ text: 'ab\ne', linewise: false })
    h.keys('u')
    expect(h.fake.lines()).toEqual(['abcdef'])
    expect(h.fake.selections()).toHaveLength(2)
  })

  it('replaces every selection with an Insert session', () => {
    const h = createVimHarness(['abcdef'])
    setRanges(h.fake, range(1, 1, 3), range(1, 5, 7))
    h.keys('c')
    h.fake.typeText('X')
    h.keys('<Esc>')
    expect(h.fake.lines()).toEqual(['XcdX'])
    expect(h.fake.cursors()).toHaveLength(1)
  })

  it('yanks every selection joined with newlines', () => {
    const h = createVimHarness(['abcdef'])
    setRanges(h.fake, range(1, 1, 3), range(1, 5, 7))
    h.keys('y')
    expect(getVimRegister()).toEqual({ text: 'ab\nef', linewise: false })
    expect(h.fake.cursors()).toEqual([
      { line: 1, column: 1 },
      { line: 1, column: 5 },
    ])
    expect(h.vim.reportYank).toHaveBeenCalledTimes(1)
    expect(h.vim.reportYank).toHaveBeenCalledWith(
      expect.objectContaining({ lineCount: 1, charCount: 4 }),
    )
  })

  it('yanks overlapping linewise targets once in document order', () => {
    const h = createVimHarness(['a', 'b', 'c', 'd'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('yj')
    expect(getVimRegister()).toEqual({ text: 'a\nb\nc\n', linewise: true })
  })

  it('enters Insert for empty c targets instead of writing a blank register', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('c0')
    expect(getVimRegister()).toBeNull()
    h.fake.typeText('X')
    h.keys('<Esc>')
    expect(h.fake.lines()).toEqual(['Xabc', 'Xdef'])
  })
})

describe('single non-empty mouse selection', () => {
  it('keeps ordinary Normal commands working', () => {
    const h = createVimHarness(['abc', 'def'])
    setRanges(h.fake, range(1, 1, 3))
    h.keys('J')
    expect(h.callbacks.onUnsupportedKey).not.toHaveBeenCalled()
    expect(h.fake.lines()).toEqual(['abc def'])
  })

  it('does not collapse the selection on an idle Escape', () => {
    const h = createVimHarness(['abc'])
    setRanges(h.fake, range(1, 1, 3))
    h.keys('<Esc>')
    expect(h.fake.selections()).toHaveLength(1)
    expect(h.fake.selections()[0]).toMatchObject({ startColumn: 1, endColumn: 3 })
  })

  it('moves j below the selection and k above it', () => {
    const h = createVimHarness(['alpha beta', 'gamma delta', 'epsilon zeta', 'eta theta', ''])
    setRanges(h.fake, drag({ line: 2, column: 3 }, { line: 3, column: 5 }))
    h.keys('j')
    expect(h.fake.cursors()).toEqual([{ line: 4, column: 5 }])
    expect(h.fake.selection()).toEqual({
      startLineNumber: 4,
      startColumn: 5,
      endLineNumber: 4,
      endColumn: 5,
    })

    setRanges(h.fake, drag({ line: 2, column: 3 }, { line: 3, column: 5 }))
    h.keys('k')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 3 }])
  })

  it('uses the normalized edges even when the selection was dragged upward', () => {
    const h = createVimHarness(['alpha beta', 'gamma delta', 'epsilon zeta', 'eta theta', ''])
    setRanges(h.fake, drag({ line: 3, column: 5 }, { line: 2, column: 3 }))
    h.keys('j')
    expect(h.fake.cursors()).toEqual([{ line: 4, column: 5 }])

    setRanges(h.fake, drag({ line: 3, column: 5 }, { line: 2, column: 3 }))
    h.keys('k')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 3 }])
  })

  it('treats ArrowUp / ArrowDown like k / j for a selection', () => {
    const h = createVimHarness(['abcdefghij', 'klmnopqrst', 'uvwxyzabcd'])
    setRanges(h.fake, range(2, 3, 7))
    h.keys('<Down>')
    expect(h.fake.cursors()).toEqual([{ line: 3, column: 7 }])

    setRanges(h.fake, range(2, 3, 7))
    h.keys('<Up>')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 3 }])
  })

  it('applies a count from the directional edge', () => {
    const h = createVimHarness(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8'])
    setRanges(h.fake, drag({ line: 5, column: 2 }, { line: 6, column: 2 }))
    h.keys('2j')
    expect(h.fake.cursors()).toEqual([{ line: 8, column: 2 }])

    setRanges(h.fake, drag({ line: 5, column: 2 }, { line: 6, column: 2 }))
    h.keys('2k')
    expect(h.fake.cursors()).toEqual([{ line: 3, column: 2 }])
  })

  it('uses the same edges for gj / gk display rows', () => {
    const h = createVimHarness(['abcdefghijklm', 'abcdefghij'], { wrapWidth: 5 })
    setRanges(h.fake, drag({ line: 1, column: 7 }, { line: 1, column: 12 }))
    h.keys('gj')
    expect(h.fake.cursors()).toEqual([{ line: 2, column: 2 }])

    setRanges(h.fake, drag({ line: 1, column: 7 }, { line: 1, column: 12 }))
    h.keys('gk')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 2 }])
  })

  it('folds to the top edge when k cannot move', () => {
    const h = createVimHarness(['abc', 'def', 'ghi'])
    setRanges(h.fake, drag({ line: 1, column: 2 }, { line: 2, column: 3 }))
    h.keys('k')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 2 }])
    expect(h.fake.selection()).toEqual({
      startLineNumber: 1,
      startColumn: 2,
      endLineNumber: 1,
      endColumn: 2,
    })
  })
})

describe('multi-cursor Insert', () => {
  it('put one caret per cursor for i / a and dedupes I / A by line', () => {
    const i = createVimHarness(['abc', 'def'])
    setCarets(i.fake, { line: 1, column: 2 }, { line: 2, column: 2 })
    i.keys('i')
    i.fake.typeText('-')
    i.keys('<Esc>')
    expect(i.fake.lines()).toEqual(['a-bc', 'd-ef'])

    const a = createVimHarness(['abc', 'def'])
    setCarets(a.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    a.keys('A')
    a.fake.typeText('+')
    a.keys('<Esc>')
    expect(a.fake.lines()).toEqual(['abc+', 'def+'])

    const upper = createVimHarness(['abc'])
    setCarets(upper.fake, { line: 1, column: 1 }, { line: 1, column: 2 })
    upper.keys('A')
    expect(upper.fake.cursors()).toHaveLength(1)
  })

  it('does not record a multi-cursor Insert for dot repeat', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('i')
    h.fake.typeText('X')
    h.keys('<Esc>')
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('.')
    expect(h.fake.lines()).toEqual(['Xabc', 'Xdef'])
    expect(h.callbacks.onUnsupportedKey).toHaveBeenCalledWith('.')
  })
})

describe('multi-cursor Esc and refusals', () => {
  it('collapses multiple cursors on a bare Escape', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('<Esc>')
    expect(h.fake.cursors()).toEqual([{ line: 1, column: 1 }])
  })

  it('spends Escape on a pending prefix before collapsing', () => {
    const h = createVimHarness(['abc', 'def'])
    setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
    h.keys('2<Esc>')
    expect(h.fake.cursors()).toHaveLength(2)
  })

  it('refuses write commands on a read-only buffer without touching the selections', () => {
    const h = createVimHarness(['abcdef'], { readOnly: true })
    setRanges(h.fake, range(1, 1, 3), range(1, 5, 7))
    h.keys('d')
    expect(h.fake.lines()).toEqual(['abcdef'])
    expect(h.fake.selections()).toHaveLength(2)
  })

  it('reports unsupported multi-cursor commands without editing', () => {
    for (const key of ['.', 'p', 'J']) {
      const h = createVimHarness(['abc', 'def'])
      setCarets(h.fake, { line: 1, column: 1 }, { line: 2, column: 1 })
      h.keys(key)
      expect(h.fake.lines(), key).toEqual(['abc', 'def'])
      expect(h.fake.cursors(), key).toHaveLength(2)
      expect(h.callbacks.onUnsupportedKey, key).toHaveBeenCalledWith(key)
    }
  })
})

describe('multi-cursor context menu', () => {
  function harnessWithMenu() {
    const anchors: VimPosition[] = []
    const h = createVimHarness(['abcdef', 'ghijkl'], {
      controller: {
        showContextMenu: (anchor) => {
          anchors.push(anchor)
          return true
        },
      },
    })
    return { h, anchors }
  }

  it('opens at the primary caret instead of refusing with multiple carets', () => {
    const { h, anchors } = harnessWithMenu()
    setCarets(h.fake, { line: 1, column: 2 }, { line: 2, column: 2 })

    expect(h.keys('m')).toBe(true)
    expect(anchors).toEqual([{ line: 1, column: 2 }])
  })

  it('opens at the primary selection end instead of refusing with multiple selections', () => {
    const { h, anchors } = harnessWithMenu()
    setRanges(h.fake, range(1, 1, 4), range(2, 1, 3))

    expect(h.keys('m')).toBe(true)
    expect(anchors).toEqual([{ line: 1, column: 4 }])
  })
})
