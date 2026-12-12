import { describe, expect, it } from 'vitest'
import { TerminalTextModel } from '../terminalTextModel.js'
import { FakeTerminal } from './fakeTerminal.js'

function modelFor(lines: readonly string[]): TerminalTextModel {
  return new TerminalTextModel(new FakeTerminal({ lines, rows: 3 }).buffer.active)
}

describe('TerminalTextModel', () => {
  it('exposes physical buffer lines as 1-based lines', () => {
    const model = modelFor(['alpha', 'beta', ''])

    expect(model.getLineCount()).toBe(3)
    expect(model.getLineContent(1)).toBe('alpha')
    expect(model.getLineContent(3)).toBe('')
    expect(model.getLineContent(4)).toBe('')
  })

  it('reads a characterwise range across lines', () => {
    const model = modelFor(['alpha', 'beta'])

    expect(
      model.getValueInRange({
        startLineNumber: 1,
        startColumn: 3,
        endLineNumber: 2,
        endColumn: 3,
      }),
    ).toBe('pha\nbe')
  })

  it('maps string columns to cells and back for ASCII', () => {
    const model = modelFor(['alpha beta'])

    for (let column = 1; column <= 10; column++) {
      expect(model.cellForColumn(1, column)).toBe(column - 1)
      expect(model.columnForCell(1, column - 1)).toBe(column)
    }
    expect(model.charWidth(1, 1)).toBe(1)
    expect(model.renderedLength(1)).toBe(10)
  })

  it('accounts for wide characters: two cells, one string index', () => {
    const model = modelFor(['a中b'])

    // Cells: a(0), 中(1 width 2), spacer(2 width 0), b(3).
    expect(model.cellForColumn(1, 1)).toBe(0)
    expect(model.cellForColumn(1, 2)).toBe(1)
    expect(model.cellForColumn(1, 3)).toBe(3)
    expect(model.columnForCell(1, 0)).toBe(1)
    expect(model.columnForCell(1, 1)).toBe(2)
    expect(model.columnForCell(1, 2)).toBe(2)
    expect(model.columnForCell(1, 3)).toBe(3)
    expect(model.charWidth(1, 2)).toBe(2)
    expect(model.renderedLength(1)).toBe(4)
  })

  it('clamps columns past the end of the line', () => {
    const model = modelFor(['ab'])

    expect(model.cellForColumn(1, 99)).toBe(2)
    expect(model.columnForCell(1, 99)).toBe(3)
  })

  it('maps the exclusive end to the row boundary, even when the row is full width', () => {
    const short = modelFor(['ab'])
    expect(short.cellForColumn(1, 3, 'exclusiveEnd')).toBe(2)

    // A row whose content fills every cell has no padding cell: the underlying
    // mapping falls through to the next row and must not collapse to column 0.
    const full = new TerminalTextModel(
      new FakeTerminal({ lines: ['a'.repeat(80)], rows: 3, cols: 80 }).buffer.active,
    )
    expect(full.cellForColumn(1, 81, 'exclusiveEnd')).toBe(80)
  })

  it('returns the EOL as a newline', () => {
    expect(modelFor(['a']).getEOL()).toBe('\n')
  })
})
