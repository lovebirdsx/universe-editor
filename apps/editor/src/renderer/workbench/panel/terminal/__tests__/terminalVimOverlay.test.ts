/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Decoration contract for the terminal Vim overlay: Normal mode paints only the
 *  block cursor (no full-line band), while Visual keeps per-row selection cells.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal } from '@xterm/xterm'
import { describe, expect, it, vi } from 'vitest'
import { createTerminalVimOverlay, type TerminalVimColors } from '../terminalVimOverlay.js'
import { TerminalTextModel } from '../terminalTextModel.js'
import { FakeTerminal } from './fakeTerminal.js'

interface MarkerLike {
  isDisposed: boolean
  dispose(): void
}

interface DecorationOptions {
  readonly marker: MarkerLike
  readonly x?: number
  readonly width?: number
  readonly layer?: 'bottom' | 'top'
  readonly backgroundColor?: string
}

interface DecorationRecord {
  readonly x: number
  readonly width: number
  readonly layer: 'bottom' | 'top' | undefined
  readonly backgroundColor: string | undefined
  disposed: boolean
}

class RecordingTerminal extends FakeTerminal {
  readonly markerOffsets: number[] = []
  readonly markers: MarkerLike[] = []
  readonly decorations: DecorationRecord[] = []

  registerMarker(offset = 0): MarkerLike {
    this.markerOffsets.push(offset)
    const marker: MarkerLike = {
      isDisposed: false,
      dispose() {
        marker.isDisposed = true
      },
    }
    this.markers.push(marker)
    return marker
  }

  registerDecoration(options: DecorationOptions): { dispose(): void } {
    const record: DecorationRecord = {
      x: options.x ?? 0,
      width: options.width ?? 1,
      layer: options.layer,
      backgroundColor: options.backgroundColor,
      disposed: false,
    }
    this.decorations.push(record)
    return {
      dispose() {
        record.disposed = true
      },
    }
  }
}

const COLORS: TerminalVimColors = {
  cursor: 'cursor-color',
  selection: 'selection-color',
}

function setup(lines: readonly string[], cols = 80) {
  // rows == lines.length keeps baseY at 0, so marker offsets equal line indices.
  const term = new RecordingTerminal({ lines, rows: lines.length, cols, cursorY: 0 })
  const overlay = createTerminalVimOverlay(term as unknown as Terminal, () => COLORS)
  const model = new TerminalTextModel(term.buffer.active)
  return { term, overlay, model }
}

describe('terminal vim overlay', () => {
  it('paints only the block cursor in Normal mode', () => {
    const { term, overlay, model } = setup(['alpha', 'beta'])
    overlay.render({ line: 2, column: 3 }, 'normal', null, model)

    expect(term.markerOffsets).toEqual([1])
    expect(term.decorations).toHaveLength(1)
    expect(term.decorations[0]).toMatchObject({
      x: 2,
      width: 1,
      layer: 'bottom',
      backgroundColor: 'cursor-color',
    })
    // The removed current-line band was exactly terminal-wide.
    expect(term.decorations.some((decoration) => decoration.width === term.cols)).toBe(false)
  })

  it('sizes the Normal cursor to a wide character', () => {
    const { term, overlay, model } = setup(['中a'])
    overlay.render({ line: 1, column: 1 }, 'normal', null, model)

    expect(term.decorations[0]).toMatchObject({ x: 0, width: 2 })
  })

  it('draws one full-row selection per line in Visual line mode', () => {
    const { term, overlay, model } = setup(['alpha', 'beta', 'gamma'])
    overlay.render(
      { line: 3, column: 1 },
      'visual-line',
      {
        mode: 'visual-line',
        anchor: { line: 1, column: 1 },
        cursor: { line: 3, column: 1 },
      },
      model,
    )

    expect(term.decorations).toHaveLength(4)
    const rows = term.decorations.filter((decoration) => decoration.width === term.cols)
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row).toMatchObject({ x: 0, layer: 'bottom', backgroundColor: 'selection-color' })
    }
  })

  it('maps a characterwise Visual range onto cells', () => {
    const { term, overlay, model } = setup(['abcdef'])
    overlay.render(
      { line: 1, column: 4 },
      'visual',
      {
        mode: 'visual',
        anchor: { line: 1, column: 2 },
        cursor: { line: 1, column: 4 },
      },
      model,
    )

    expect(term.decorations).toHaveLength(2)
    expect(term.decorations[1]).toMatchObject({
      x: 1,
      width: 3,
      backgroundColor: 'selection-color',
    })
  })

  it('flashes a yanked row and clears it after 300ms', () => {
    vi.useFakeTimers()
    try {
      const { term, overlay, model } = setup(['alpha', 'beta'])
      overlay.render({ line: 1, column: 1 }, 'normal', null, model)
      overlay.flashYank(
        {
          range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
          linewise: true,
          startLine: 1,
          endLine: 1,
        },
        model,
      )

      const yanked = term.decorations.filter(
        (decoration) => decoration.backgroundColor === 'selection-color',
      )
      expect(yanked).toHaveLength(1)
      expect(yanked[0]).toMatchObject({ x: 0, width: term.cols })
      expect(yanked[0]?.disposed).toBe(false)

      vi.advanceTimersByTime(300)
      expect(yanked[0]?.disposed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears a yank flash on the next render', () => {
    const { term, overlay, model } = setup(['alpha'])
    overlay.render({ line: 1, column: 1 }, 'normal', null, model)
    overlay.flashYank(
      {
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
        linewise: true,
        startLine: 1,
        endLine: 1,
      },
      model,
    )
    const flashed = term.decorations.find(
      (decoration) => decoration.backgroundColor === 'selection-color',
    )

    overlay.render({ line: 1, column: 2 }, 'normal', null, model)

    expect(flashed?.disposed).toBe(true)
  })

  it('disposes decorations and ignores render after dispose', () => {
    const { term, overlay, model } = setup(['alpha'])
    overlay.render({ line: 1, column: 1 }, 'normal', null, model)
    const marker = term.markers[0]!
    const decoration = term.decorations[0]!

    overlay.dispose()
    expect(marker.isDisposed).toBe(true)
    expect(decoration.disposed).toBe(true)

    overlay.render({ line: 1, column: 1 }, 'normal', null, model)
    expect(term.markers).toHaveLength(1)
    expect(term.decorations).toHaveLength(1)
  })
})
