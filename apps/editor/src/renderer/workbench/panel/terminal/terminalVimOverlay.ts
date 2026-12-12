/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Decoration layer for terminal Vim Normal mode: a block cursor on the character
 *  plus a subtle current-line highlight, and per-row selection blocks. Everything
 *  is anchored with xterm markers, so scrolling, output and resizes keep it glued
 *  to the right buffer line. xterm's native selection is left alone for the mouse.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal } from '@xterm/xterm'
import type { VimMode, VimPosition } from '../../editor/vim/vimTypes.js'
import { visualOperatorRange, type VimVisualSelection } from '../../editor/vim/vimVisual.js'
import type { TerminalTextModel } from './terminalTextModel.js'

export interface TerminalVimColors {
  readonly cursor: string
  readonly line: string
  readonly selection: string
}

const DEFAULT_COLORS: TerminalVimColors = {
  cursor: 'rgba(128, 128, 128, 0.55)',
  line: 'rgba(128, 128, 128, 0.16)',
  selection: 'rgba(96, 144, 224, 0.45)',
}

export interface TerminalVimOverlay {
  render(
    cursor: VimPosition,
    mode: VimMode,
    visual: VimVisualSelection | null,
    model: TerminalTextModel,
  ): void
  clear(): void
  dispose(): void
}

interface DecorationHandle {
  dispose(): void
}

export function createTerminalVimOverlay(
  term: Terminal,
  readColors: () => TerminalVimColors = () => DEFAULT_COLORS,
): TerminalVimOverlay {
  let marker: ReturnType<Terminal['registerMarker']> | null = null
  let decorations: DecorationHandle[] = []
  let disposed = false

  const clearDecorations = (): void => {
    for (const decoration of decorations) decoration.dispose()
    decorations = []
  }

  const clearMarker = (): void => {
    marker?.dispose()
    marker = null
  }

  const clear = (): void => {
    clearDecorations()
    clearMarker()
  }

  const offsetToCurrentRow = (lineIndex: number): number => {
    const active = term.buffer.active
    return lineIndex - (active.baseY + active.cursorY)
  }

  const markerFor = (lineIndex: number): ReturnType<Terminal['registerMarker']> | null => {
    const limit = Math.max(0, term.buffer.active.length - 1)
    const line = Math.max(0, Math.min(limit, lineIndex))
    const registered = term.registerMarker(offsetToCurrentRow(line))
    return registered.isDisposed ? null : registered
  }

  const addDecoration = (
    anchor: ReturnType<Terminal['registerMarker']>,
    options: { x: number; width: number; layer: 'bottom' | 'top'; color: string },
  ): void => {
    const width = Math.max(1, options.width)
    const decoration = term.registerDecoration({
      marker: anchor,
      x: Math.max(0, options.x),
      width,
      layer: options.layer,
      backgroundColor: options.color,
    })
    if (decoration !== undefined) decorations.push(decoration)
  }

  const render = (
    cursor: VimPosition,
    mode: VimMode,
    visual: VimVisualSelection | null,
    model: TerminalTextModel,
  ): void => {
    if (disposed) return
    clear()
    const colors = readColors()
    const lineIndex = model.lineIndex(cursor.line)
    const current = markerFor(lineIndex)
    if (current === null) return
    marker = current

    // The current-line band sits under the text; the block cursor overlays the
    // character itself. Both are anchored to the same marker.
    addDecoration(current, {
      x: 0,
      width: term.cols,
      layer: 'bottom',
      color: colors.line,
    })

    const cell = model.cellForColumn(cursor.line, cursor.column) ?? 0
    const width = model.charWidth(cursor.line, cursor.column)
    addDecoration(current, {
      x: cell,
      width,
      layer: 'bottom',
      color: mode === 'normal' ? colors.cursor : colors.selection,
    })

    if (visual === null) return
    const target = visualOperatorRange(model, visual)
    const startLine = target.startLine
    const endLine = target.endLine
    for (let line = startLine; line <= endLine; line++) {
      const anchor = markerFor(model.lineIndex(line))
      if (anchor === null) continue
      let startCell = 0
      let endCell = term.cols
      if (!target.linewise) {
        if (line === target.range.startLineNumber) {
          startCell = model.cellForColumn(line, target.range.startColumn) ?? 0
        }
        if (line === target.range.endLineNumber) {
          endCell =
            model.cellForColumn(line, target.range.endColumn, 'exclusiveEnd') ??
            model.renderedLength(line)
        }
      }
      addDecoration(anchor, {
        x: startCell,
        width: Math.max(1, endCell - startCell),
        layer: 'bottom',
        color: colors.selection,
      })
    }
  }

  return {
    render,
    clear,
    dispose: () => {
      if (disposed) return
      disposed = true
      clear()
    },
  }
}
