/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Maps a Mermaid subgraph view toggle back into the markdown model's fenced
 *  code block. The AST gives the 0-based opening-fence line and the block text;
 *  we validate the model still has exactly that fence at that line (nested
 *  container fences are dedented by the parser and fail the match), compute the
 *  minimal change with `setMermaidSubgraphView`, and translate its offsets into
 *  a single Monaco edit with explicit undo boundaries.
 *--------------------------------------------------------------------------------------------*/

import { setMermaidSubgraphView, type MermaidSubgraphView } from '@universe-editor/mermaid-runtime'

export interface MermaidFenceRange {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
}

export interface MermaidFenceModelEdit extends MermaidFenceRange {
  readonly text: string
}

export type MermaidFenceEditResult =
  | { readonly kind: 'edit'; readonly edit: MermaidFenceModelEdit }
  | { readonly kind: 'noop' }
  | { readonly kind: 'unmapped' }

export type MermaidSubgraphSourceToggleResult = 'applied' | 'noop' | 'unmapped'

export interface MermaidFenceSourceToggle {
  /** 0-based source line of the opening fence (`code_fence.line`). */
  readonly line: number
  /** Fenced code text as produced by the markdown parser. */
  readonly code: string
  readonly id: string
  readonly view: MermaidSubgraphView
}

export interface MermaidFenceTextModel {
  getLinesContent(): string[]
  getEOL(): string
  pushStackElement(): void
  pushEditOperations(
    beforeCursorState: never[] | null,
    edits: Array<{ range: MermaidFenceRange; text: string }>,
    cursorStateComputer: () => null,
  ): unknown
}

const FENCE_START_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/
const BACKTICK_FENCE_END_RE = /^ {0,3}(`{3,})[ \t]*$/
const TILDE_FENCE_END_RE = /^ {0,3}(~{3,})[ \t]*$/

export function computeMermaidFenceEdit(
  lines: readonly string[],
  fenceLine: number,
  code: string,
  id: string,
  view: MermaidSubgraphView,
  eol = '\n',
): MermaidFenceEditResult {
  if (fenceLine < 0 || fenceLine >= lines.length) return { kind: 'unmapped' }
  const opening = FENCE_START_RE.exec(lines[fenceLine] ?? '')
  if (opening === null) return { kind: 'unmapped' }
  const marker = opening[1] ?? ''
  const info = (opening[2] ?? '').trim()
  if (marker.startsWith('`') && info.includes('`')) return { kind: 'unmapped' }
  if ((info.split(/\s+/)[0] ?? '').toLowerCase() !== 'mermaid') return { kind: 'unmapped' }

  const contentLines: string[] = []
  let index = fenceLine + 1
  while (index < lines.length && !isFenceEnd(lines[index] ?? '', marker)) {
    contentLines.push(lines[index] ?? '')
    index++
  }
  if (contentLines.join('\n') !== code) return { kind: 'unmapped' }

  const edit = setMermaidSubgraphView(code, id, view)
  if (edit === null) return { kind: 'noop' }
  const start = positionAt(contentLines, edit.start)
  const end = positionAt(contentLines, edit.end)
  const firstContentLineNumber = fenceLine + 2
  return {
    kind: 'edit',
    edit: {
      startLineNumber: firstContentLineNumber + start.lineIndex,
      startColumn: start.column,
      endLineNumber: firstContentLineNumber + end.lineIndex,
      endColumn: end.column,
      text: normalizeEol(edit.text, eol),
    },
  }
}

export function applyMermaidSubgraphSourceToggle(
  model: MermaidFenceTextModel,
  request: MermaidFenceSourceToggle,
): MermaidSubgraphSourceToggleResult {
  const result = computeMermaidFenceEdit(
    model.getLinesContent(),
    request.line,
    request.code,
    request.id,
    request.view,
    model.getEOL(),
  )
  if (result.kind === 'unmapped') return 'unmapped'
  if (result.kind === 'noop') return 'noop'
  const { edit } = result
  model.pushStackElement()
  model.pushEditOperations(
    null,
    [
      {
        range: {
          startLineNumber: edit.startLineNumber,
          startColumn: edit.startColumn,
          endLineNumber: edit.endLineNumber,
          endColumn: edit.endColumn,
        },
        text: edit.text,
      },
    ],
    () => null,
  )
  model.pushStackElement()
  return 'applied'
}

function isFenceEnd(line: string, marker: string): boolean {
  const match = (marker.startsWith('`') ? BACKTICK_FENCE_END_RE : TILDE_FENCE_END_RE).exec(line)
  return match !== null && (match[1] ?? '').length >= marker.length
}

function positionAt(
  lines: readonly string[],
  offset: number,
): { readonly lineIndex: number; readonly column: number } {
  let remaining = offset
  for (let index = 0; index < lines.length; index++) {
    const length = lines[index]?.length ?? 0
    if (remaining <= length) return { lineIndex: index, column: remaining + 1 }
    remaining -= length + 1
  }
  const lastIndex = Math.max(0, lines.length - 1)
  return { lineIndex: lastIndex, column: (lines[lastIndex]?.length ?? 0) + 1 }
}

function normalizeEol(text: string, eol: string): string {
  if (eol === '\n') return text
  return text.replace(/\r\n|\r|\n/g, eol)
}
