/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Collect visible flash targets and assign prefix-free labels. The scan walks
 *  `getVisibleRanges()` only, so a Normal-mode jump never materialises the whole
 *  buffer; ranges from word wrap are deduplicated by match position.
 *--------------------------------------------------------------------------------------------*/

import { generateHintLabels, sanitizeHintChars } from '@universe-editor/workbench-ui'
import { createLineMatcher } from '../vimSearch.js'
import type { FlashCollectKind, FlashCollectOptions, FlashSpan, FlashTarget } from './flashTypes.js'
import type { VimPosition, VimRange, VimTextModel } from '../vimTypes.js'

interface LineSegment {
  readonly line: number
  /** 1-based, inclusive. */
  readonly start: number
  /** 1-based, exclusive. */
  readonly end: number
}

export function collectFlashTargets(options: FlashCollectOptions): FlashTarget[] {
  const editors = options.crossSplit ? options.editors : options.editors.slice(0, 1)
  const spans: FlashSpan[] = []
  const seen = new Set<string>()
  for (const [editorIndex, editor] of editors.entries()) {
    const model = editor.getModel()
    if (model === null) continue
    const ranges = editor.getVisibleRanges()
    for (const segment of visibleSegments(model, ranges)) {
      collectSegment(
        segment,
        editorIndex,
        model,
        options.kind,
        options.origin,
        spans,
        seen,
        options.excludeOrigin,
      )
    }
  }
  const kept = limitSpans(spans, options.origin, options.maxTargets)
  const labels = generateHintLabels(kept.length, sanitizeHintChars(options.labelChars))
  return kept.map((span, index) => ({ ...span, label: labels[index] ?? '' }))
}

function visibleSegments(model: VimTextModel, ranges: readonly VimRange[]): LineSegment[] {
  const segments: LineSegment[] = []
  const lineCount = model.getLineCount()
  for (const range of ranges) {
    const lastLine = Math.min(range.endLineNumber, lineCount)
    for (let line = range.startLineNumber; line <= lastLine; line++) {
      const text = model.getLineContent(line)
      const start = line === range.startLineNumber ? range.startColumn : 1
      const end = line === range.endLineNumber ? range.endColumn : text.length + 1
      if (end > start) segments.push({ line, start, end })
    }
  }
  return segments
}

function collectSegment(
  segment: LineSegment,
  editorIndex: number,
  model: VimTextModel,
  kind: FlashCollectKind,
  origin: VimPosition,
  spans: FlashSpan[],
  seen: Set<string>,
  exclude: FlashCollectOptions['excludeOrigin'],
): void {
  const text = model.getLineContent(segment.line)
  const matcher = matcherFor(kind)
  let hit = matcher.next(text, Math.max(0, segment.start - 1))
  while (hit !== null) {
    const column = hit.index + 1
    if (column >= segment.end) break
    const isOriginWord =
      exclude !== undefined && segment.line === exclude.line && column === exclude.column
    if (!isOriginWord && column + hit.length <= segment.end) {
      const span = spanFor(kind, editorIndex, segment.line, column, hit.length, text.length, origin)
      if (span !== null) {
        const key = `${span.editorIndex}:${span.line}:${span.column}:${span.length}`
        if (!seen.has(key)) {
          seen.add(key)
          spans.push(span)
        }
      }
    }
    hit = matcher.next(text, hit.index + Math.max(1, hit.length))
  }
}

function matcherFor(kind: FlashCollectKind) {
  return kind.type === 'find'
    ? createLineMatcher(kind.char, true, false)
    : createLineMatcher(kind.pattern, kind.caseSensitive, kind.wholeWord)
}

function spanFor(
  kind: FlashCollectKind,
  editorIndex: number,
  line: number,
  column: number,
  length: number,
  lineLength: number,
  origin: VimPosition,
): FlashSpan | null {
  if (kind.type === 'search') {
    return { editorIndex, line, column, length, landingColumn: column }
  }
  // Vim's f/t never cross the line; `;` repeats the same in-line motion, so a
  // cross-line pick would break the repeat semantics.
  if (line !== origin.line) return null
  const forward = kind.motion === 'f' || kind.motion === 't'
  const after = column > origin.column
  const before = column < origin.column
  if (forward ? !after : !before) return null
  const raw = kind.motion === 't' ? column - 1 : kind.motion === 'T' ? column + 1 : column
  const landingColumn = Math.min(Math.max(raw, 1), Math.max(lineLength, 1))
  if (landingColumn === origin.column) return null
  return { editorIndex, line, column, length, landingColumn }
}

function limitSpans(
  spans: readonly FlashSpan[],
  origin: VimPosition,
  maxTargets: number,
): FlashSpan[] {
  const ordered = [...spans].sort(compareSpans)
  if (ordered.length <= maxTargets) return ordered
  const source = ordered
    .filter((span) => span.editorIndex === 0)
    .sort((a, b) => distance(a, origin) - distance(b, origin))
    .slice(0, maxTargets)
    .sort(compareSpans)
  const others = ordered.filter((span) => span.editorIndex !== 0)
  return [...source, ...others.slice(0, Math.max(0, maxTargets - source.length))].sort(compareSpans)
}

function compareSpans(a: FlashSpan, b: FlashSpan): number {
  return (
    a.editorIndex - b.editorIndex || a.line - b.line || a.column - b.column || a.length - b.length
  )
}

function distance(span: FlashSpan, origin: VimPosition): number {
  return Math.abs(span.line - origin.line) * 100_000 + Math.abs(span.column - origin.column)
}
