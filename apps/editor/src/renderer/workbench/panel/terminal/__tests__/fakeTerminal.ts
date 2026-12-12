/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Structural xterm fake for the terminal Vim tests: real lines and cells, so
 *  `TerminalTextModel` can map string indices to cells (including wide chars)
 *  without a browser. The viewport arithmetic mirrors xterm's normal buffer.
 *--------------------------------------------------------------------------------------------*/

import type {
  TerminalNormalModeBufferState,
  TerminalNormalModeTarget,
} from '../terminalNormalMode.js'
import type {
  TerminalBufferLike,
  TerminalCellLike,
  TerminalLineLike,
} from '../terminalTextModel.js'

export class FakeCell implements TerminalCellLike {
  private _chars = ''
  private _width = 0

  getWidth(): number {
    return this._width
  }

  getChars(): string {
    return this._chars
  }

  set(chars: string, width: number): void {
    this._chars = chars
    this._width = width
  }
}

/** East Asian wide / fullwidth ranges the tests exercise (`中`, `あ`, `Ａ`). */
function isWide(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  )
}

class FakeLine implements TerminalLineLike {
  readonly isWrapped = false
  private readonly _cells: { readonly chars: string; readonly width: number }[] = []

  constructor(text: string) {
    for (const char of text) {
      if (isWide(char)) {
        this._cells.push({ chars: char, width: 2 })
        this._cells.push({ chars: '', width: 0 })
      } else {
        this._cells.push({ chars: char, width: 1 })
      }
    }
  }

  get length(): number {
    return this._cells.length
  }

  getCell(x: number, cell?: TerminalCellLike): TerminalCellLike | undefined {
    const source = this._cells[x]
    if (source === undefined) return undefined
    if (cell instanceof FakeCell) {
      cell.set(source.chars, source.width)
      return cell
    }
    const created = new FakeCell()
    created.set(source.chars, source.width)
    return created
  }

  translateToString(trimRight = false): string {
    const text = this._cells.map((cell) => cell.chars).join('')
    return trimRight ? text.replace(/\s+$/u, '') : text
  }
}

export interface FakeTerminalOptions {
  readonly lines?: readonly string[]
  readonly rows?: number
  readonly cols?: number
  readonly bufferType?: 'normal' | 'alternate'
  readonly viewportY?: number
  readonly cursorY?: number
  readonly cursorX?: number
  readonly selectionText?: string
}

const DEFAULT_LINES = Array.from({ length: 100 }, (_, i) => `row ${i + 1}`)

export class FakeTerminal implements TerminalNormalModeTarget {
  readonly cols: number
  rows: number
  readonly lines: FakeLine[]
  bufferType: 'normal' | 'alternate'
  cursorX: number
  cursorY: number
  viewportY: number
  focused = 0
  scrollLinesCalls: number[] = []
  scrollToLineCalls: number[] = []
  selectionText: string
  private _hasSelection: boolean

  constructor(options: FakeTerminalOptions = {}) {
    this.lines = (options.lines ?? DEFAULT_LINES).map((text) => new FakeLine(text))
    this.rows = options.rows ?? 10
    this.cols = options.cols ?? 80
    this.bufferType = options.bufferType ?? 'normal'
    this.cursorX = options.cursorX ?? 0
    this.cursorY = options.cursorY ?? this.rows - 1
    this.viewportY = options.viewportY ?? this.baseY
    this.selectionText = options.selectionText ?? ''
    this._hasSelection = this.selectionText !== ''
  }

  get baseY(): number {
    return Math.max(0, this.lines.length - this.rows)
  }

  get buffer(): { readonly active: TerminalNormalModeBufferState & TerminalBufferLike } {
    return {
      active: {
        cursorY: this.cursorY,
        viewportY: this.viewportY,
        baseY: this.baseY,
        cursorX: this.cursorX,
        type: this.bufferType,
        length: this.lines.length,
        getLine: (y) => this.lines[y],
        getNullCell: () => new FakeCell(),
      },
    }
  }

  appendLine(text: string): void {
    this.lines.push(new FakeLine(text))
  }

  scrollLines(amount: number): void {
    this.scrollLinesCalls.push(amount)
    this.viewportY = Math.max(0, Math.min(this.baseY, this.viewportY + amount))
  }

  scrollToLine(line: number): void {
    this.scrollToLineCalls.push(line)
    this.viewportY = Math.max(0, Math.min(this.baseY, line))
  }

  getSelection(): string {
    return this.selectionText
  }

  hasSelection(): boolean {
    return this._hasSelection
  }

  /** Simulate a mouse-made xterm selection. */
  select(text: string): void {
    this.selectionText = text
    this._hasSelection = text !== ''
  }

  clearSelection(): void {
    this._hasSelection = false
    this.selectionText = ''
  }

  focus(): void {
    this.focused++
  }

  // Event subscriptions the TerminalInstance effect wires up unconditionally.
  onWriteParsed(): { dispose(): void } {
    return { dispose() {} }
  }

  onResize(): { dispose(): void } {
    return { dispose() {} }
  }

  onKey(): { dispose(): void } {
    return { dispose() {} }
  }
}
