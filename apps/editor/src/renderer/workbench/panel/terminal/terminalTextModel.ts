/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  xterm scrollback as a read-only `VimTextModel`. Lines are physical buffer rows
 *  (wrapped rows stay separate), matching what terminal selections use. Columns
 *  are 1-based string indices, like the editor core; terminal cells are mapped
 *  in both directions so the controller can draw a cursor / selection and
 *  translate a mouse click back onto a character.
 *--------------------------------------------------------------------------------------------*/

import type { VimRange, VimTextModel } from '../../editor/vim/vimTypes.js'
import { mapStringIndexToCell, type CellTarget } from './terminalBufferText.js'

export interface TerminalCellLike {
  getWidth(): number
  getChars(): string
}

export interface TerminalLineLike {
  readonly isWrapped: boolean
  readonly length: number
  getCell(x: number, cell?: TerminalCellLike): TerminalCellLike | undefined
  translateToString(trimRight?: boolean): string
}

export interface TerminalBufferLike {
  readonly length: number
  getLine(y: number): TerminalLineLike | undefined
  getNullCell(): TerminalCellLike
}

/** String index (0-based) inside the trimmed row content, mapped to a cell column. */
export function cellAtStringIndex(
  buffer: TerminalBufferLike,
  lineIndex: number,
  stringIndex: number,
): number | null {
  const mapped = mapStringIndexToCell(buffer, lineIndex, 0, Math.max(0, stringIndex))
  if (mapped === null) return null
  if (mapped.y !== lineIndex) {
    // Landing past the row's content (an exclusive end or a click beyond the
    // text) is the cell one past its last character, not the next row.
    const text = buffer.getLine(lineIndex)?.translateToString(true) ?? ''
    return stringIndex >= text.length ? renderedCellLength(buffer, lineIndex) : null
  }
  return mapped.x
}

/** Cell column mapped back to a string index (0-based); wide-char spacer cells count once. */
export function stringIndexAtCell(
  buffer: TerminalBufferLike,
  lineIndex: number,
  cellIndex: number,
): number {
  const line = buffer.getLine(lineIndex)
  if (!line) return 0
  const cell = buffer.getNullCell()
  const limit = Math.max(0, Math.min(cellIndex, line.length))
  let index = 0
  for (let x = 0; x < limit; x++) {
    line.getCell(x, cell)
    if (cell.getWidth() > 0) index += cell.getChars().length || 1
  }
  // Clicking a wide character's trailing spacer belongs to that character, not
  // to the next one.
  if (limit > 0 && line.getCell(limit, cell)?.getWidth() === 0) {
    for (let x = limit - 1; x >= 0; x--) {
      line.getCell(x, cell)
      if (cell.getWidth() > 0) return index - (cell.getChars().length || 1)
    }
  }
  return index
}

/** How many cells the character at `stringIndex` occupies (2 for a wide char). */
export function charCellWidth(
  buffer: TerminalBufferLike,
  lineIndex: number,
  stringIndex: number,
): number {
  const line = buffer.getLine(lineIndex)
  if (!line) return 1
  const x = cellAtStringIndex(buffer, lineIndex, stringIndex)
  if (x === null) return 1
  const cell = line.getCell(x, buffer.getNullCell())
  return Math.max(1, cell?.getWidth() ?? 1)
}

/** Number of cells the row actually renders (trailing blanks excluded). */
export function renderedCellLength(buffer: TerminalBufferLike, lineIndex: number): number {
  const line = buffer.getLine(lineIndex)
  if (!line) return 0
  const cell = buffer.getNullCell()
  for (let x = line.length - 1; x >= 0; x--) {
    line.getCell(x, cell)
    if (cell.getChars() !== '') return x + (cell.getWidth() || 1)
  }
  return 0
}

export class TerminalTextModel implements VimTextModel {
  constructor(private readonly _buffer: TerminalBufferLike) {}

  getLineCount(): number {
    return Math.max(1, this._buffer.length)
  }

  getLineContent(lineNumber: number): string {
    const line = this._buffer.getLine(lineNumber - 1)
    return line ? line.translateToString(true) : ''
  }

  getValueInRange(range: VimRange): string {
    const startLine = Math.max(1, Math.min(this.getLineCount(), range.startLineNumber))
    const endLine = Math.max(startLine, Math.min(this.getLineCount(), range.endLineNumber))
    let value = ''
    for (let line = startLine; line <= endLine; line++) {
      const text = this.getLineContent(line)
      const from =
        line === startLine ? Math.max(0, Math.min(text.length, range.startColumn - 1)) : 0
      const to =
        line === endLine ? Math.max(from, Math.min(text.length, range.endColumn - 1)) : text.length
      if (line > startLine) value += '\n'
      value += text.slice(from, to)
    }
    return value
  }

  getEOL(): string {
    return '\n'
  }

  /** Line index in the xterm buffer (0-based). */
  lineIndex(lineNumber: number): number {
    return Math.max(0, Math.min(this._buffer.length - 1, lineNumber - 1))
  }

  /** Cell column of a 1-based column, or null when the row/position is gone. */
  cellForColumn(lineNumber: number, column: number, target: CellTarget = 'char'): number | null {
    const lineIndex = this.lineIndex(lineNumber)
    const text = this.getLineContent(lineNumber)
    const stringIndex = Math.max(0, Math.min(text.length, column - 1))
    if (stringIndex === text.length && target === 'exclusiveEnd') {
      const mapped = mapStringIndexToCell(this._buffer, lineIndex, 0, stringIndex, 'exclusiveEnd')
      if (mapped === null) return null
      // A row whose content fills every cell has no boundary column of its own:
      // the mapping falls through to the next row's column 0, which must still
      // paint this row's (full-width) selection.
      return mapped.y === lineIndex ? mapped.x : renderedCellLength(this._buffer, lineIndex)
    }
    return cellAtStringIndex(this._buffer, lineIndex, stringIndex)
  }

  /** 1-based column for a cell column (mouse clicks land on the character in that cell). */
  columnForCell(lineNumber: number, cellIndex: number): number {
    return stringIndexAtCell(this._buffer, this.lineIndex(lineNumber), cellIndex) + 1
  }

  charWidth(lineNumber: number, column: number): number {
    return charCellWidth(this._buffer, this.lineIndex(lineNumber), Math.max(0, column - 1))
  }

  renderedLength(lineNumber: number): number {
    return renderedCellLength(this._buffer, this.lineIndex(lineNumber))
  }
}
