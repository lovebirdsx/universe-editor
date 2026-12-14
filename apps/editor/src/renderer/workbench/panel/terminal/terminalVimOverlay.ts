/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Decoration layer for terminal Vim Normal mode: a block cursor on the character
 *  and per-row selection blocks. Everything is anchored with xterm markers, so
 *  scrolling, output and resizes keep it glued to the right buffer line. xterm's
 *  native selection is left alone for the mouse.
 *--------------------------------------------------------------------------------------------*/

import type { Terminal } from '@xterm/xterm'
import type { VimMode, VimPosition } from '../../editor/vim/vimTypes.js'
import type { VimOperatorRange } from '../../editor/vim/vimOperators.js'
import { visualOperatorRange, type VimVisualSelection } from '../../editor/vim/vimVisual.js'
import type { TerminalTextModel } from './terminalTextModel.js'

export interface TerminalVimColors {
  readonly cursor: string
  readonly selection: string
}

const DEFAULT_COLORS: TerminalVimColors = {
  cursor: 'rgba(128, 128, 128, 0.55)',
  selection: 'rgba(96, 144, 224, 0.45)',
}

/** xterm decorations have no CSS fade; the highlight is a plain timed block. */
const YANK_CLEAR_MS = 300

export interface TerminalVimOverlay {
  render(
    cursor: VimPosition,
    mode: VimMode,
    visual: VimVisualSelection | null,
    model: TerminalTextModel,
  ): void
  /** Briefly mark the range a yank copied; the next render clears it. */
  flashYank(target: VimOperatorRange, model: TerminalTextModel): void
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
  let yankDecorations: DecorationHandle[] = []
  let yankTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const clearDecorations = (): void => {
    for (const decoration of decorations) decoration.dispose()
    decorations = []
  }

  const clearYankDecorations = (): void => {
    if (yankTimer !== undefined) {
      clearTimeout(yankTimer)
      yankTimer = undefined
    }
    for (const decoration of yankDecorations) decoration.dispose()
    yankDecorations = []
  }

  const clearMarker = (): void => {
    marker?.dispose()
    marker = null
  }

  const clear = (): void => {
    clearDecorations()
    clearYankDecorations()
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
    options: { x: number; width: number; color: string },
    sink: DecorationHandle[] = decorations,
  ): void => {
    const width = Math.max(1, options.width)
    const decoration = term.registerDecoration({
      marker: anchor,
      x: Math.max(0, options.x),
      width,
      layer: 'bottom',
      backgroundColor: options.color,
    })
    if (decoration !== undefined) sink.push(decoration)
  }

  const paintRange = (
    target: VimOperatorRange,
    model: TerminalTextModel,
    color: string,
    sink: DecorationHandle[],
  ): void => {
    for (let line = target.startLine; line <= target.endLine; line++) {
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
      addDecoration(
        anchor,
        {
          x: startCell,
          width: Math.max(1, endCell - startCell),
          color,
        },
        sink,
      )
    }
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

    const cell = model.cellForColumn(cursor.line, cursor.column) ?? 0
    const width = model.charWidth(cursor.line, cursor.column)
    addDecoration(current, {
      x: cell,
      width,
      color: mode === 'normal' ? colors.cursor : colors.selection,
    })

    if (visual === null) return
    paintRange(visualOperatorRange(model, visual), model, colors.selection, decorations)
  }

  const flashYank = (target: VimOperatorRange, model: TerminalTextModel): void => {
    if (disposed) return
    clearYankDecorations()
    paintRange(target, model, readColors().selection, yankDecorations)
    yankTimer = setTimeout(() => {
      yankTimer = undefined
      for (const decoration of yankDecorations) decoration.dispose()
      yankDecorations = []
    }, YANK_CLEAR_MS)
  }

  return {
    render,
    flashYank,
    clear,
    dispose: () => {
      if (disposed) return
      disposed = true
      clear()
    },
  }
}
