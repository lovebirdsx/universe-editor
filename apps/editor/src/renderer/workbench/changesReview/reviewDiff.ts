/*---------------------------------------------------------------------------------------------
 *  Pure diff shaping for the changes review editor: line numbering, context
 *  hunk/gap segmentation (GitHub-style collapsed unchanged regions), stats and
 *  the content-identity rule behind diff reuse. Free of React/DOM.
 *--------------------------------------------------------------------------------------------*/

import { computeLineDiff, type DiffLine } from '../agents/lineDiff.js'
import type {
  ReviewDiff,
  ReviewFile,
  ReviewLine,
  ReviewSegment,
  ReviewStats,
} from './reviewTypes.js'

/** Context lines kept around each change before an unchanged gap folds. */
export const CONTEXT_LINES = 3

/** Files larger than this are not read/diffed; the block shows a "too large" state. */
export const MAX_DIFF_BYTES = 2 * 1024 * 1024

/** Normalise CRLF to LF so a HEAD blob (LF) and a CRLF working copy don't read as a full rewrite. */
export function normalizeEolForDiff(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n')
}

/** Approximate byte size of two texts, used for the too-large guard. */
export function diffByteSize(oldText: string, newText: string): number {
  return oldText.length + newText.length
}

function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${hash >>> 0}`
}

/** Stable fingerprint of a diff's inputs; equal fingerprints mean no recompute. */
export function diffFingerprint(oldText: string, newText: string): string {
  return `${hashText(oldText)}|${hashText(newText)}`
}

/** Cheap line-count estimate used to decide eager vs. viewport-deferred diffing. */
export function estimateLineCount(...texts: readonly string[]): number {
  let count = 0
  for (const text of texts) {
    if (text.length === 0) continue
    let newlines = 0
    let index = text.indexOf('\n')
    while (index !== -1) {
      newlines++
      index = text.indexOf('\n', index + 1)
    }
    count += newlines + (text.endsWith('\n') ? 0 : 1)
  }
  return count
}

/** Attach old/new line numbers to the raw diff sequence. */
export function annotateLines(lines: readonly DiffLine[]): ReviewLine[] {
  let oldLine = 1
  let newLine = 1
  const out: ReviewLine[] = []
  for (const line of lines) {
    if (line.kind === 'ctx') {
      out.push({ kind: 'ctx', text: line.text, oldLine, newLine })
      oldLine++
      newLine++
    } else if (line.kind === 'del') {
      out.push({ kind: 'del', text: line.text, oldLine, newLine: undefined })
      oldLine++
    } else {
      out.push({ kind: 'add', text: line.text, oldLine: undefined, newLine })
      newLine++
    }
  }
  return out
}

interface LineRange {
  readonly start: number
  readonly end: number
}

function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  if (ranges.length === 0) return []
  const merged: LineRange[] = []
  let current = ranges[0]!
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i]!
    if (next.start <= current.end + 1) {
      current = { start: current.start, end: Math.max(current.end, next.end) }
    } else {
      merged.push(current)
      current = next
    }
  }
  merged.push(current)
  return merged
}

function gapId(lines: readonly ReviewLine[]): string {
  const first = lines[0]
  return `g:${first?.oldLine ?? 0}:${first?.newLine ?? 0}:${lines.length}`
}

function segmentStats(lines: readonly ReviewLine[]): ReviewStats {
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.kind === 'add') additions++
    else if (line.kind === 'del') deletions++
  }
  return { additions, deletions }
}

/**
 * Slice annotated lines into visible hunk ranges (each change ± context, adjacent
 * ranges merged) and collapsed gaps. Gap segments carry their own lines so a
 * single gap can be expanded without changing the segmentation.
 */
export function buildReviewSegments(
  lines: readonly ReviewLine[],
  contextLines: number = CONTEXT_LINES,
): { readonly segments: readonly ReviewSegment[]; readonly stats: ReviewStats } {
  const stats = segmentStats(lines)
  const changeIndexes: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind !== 'ctx') changeIndexes.push(i)
  }
  if (changeIndexes.length === 0) return { segments: [], stats }

  const ranges: LineRange[] = changeIndexes.map((index) => ({
    start: Math.max(0, index - contextLines),
    end: Math.min(lines.length - 1, index + contextLines),
  }))
  const merged = mergeRanges(ranges)
  const segments: ReviewSegment[] = []
  let cursor = 0
  for (const range of merged) {
    if (range.start > cursor) {
      const hidden = lines.slice(cursor, range.start)
      segments.push({ kind: 'gap', id: gapId(hidden), hiddenCount: hidden.length, lines: hidden })
    }
    segments.push({ kind: 'lines', lines: lines.slice(range.start, range.end + 1) })
    cursor = range.end + 1
  }
  if (cursor < lines.length) {
    const hidden = lines.slice(cursor)
    segments.push({ kind: 'gap', id: gapId(hidden), hiddenCount: hidden.length, lines: hidden })
  }
  return { segments, stats }
}

/** Full shaping pass: normalise EOL, diff, annotate, fold. */
export function buildReviewDiff(
  oldText: string,
  newText: string,
  contextLines: number = CONTEXT_LINES,
): ReviewDiff {
  const oldNorm = normalizeEolForDiff(oldText)
  const newNorm = normalizeEolForDiff(newText)
  const lines = annotateLines(computeLineDiff(oldNorm, newNorm))
  const { segments, stats } = buildReviewSegments(lines, contextLines)
  if (segments.length === 0 && oldNorm !== newNorm && lines.length > 0) {
    // Only the EOF newline differs, which the line model strips. Show it as a
    // one-line change instead of "no text differences".
    const last = lines[lines.length - 1]!
    const marked = [
      ...lines.slice(0, -1),
      { kind: 'del' as const, text: last.text, oldLine: last.oldLine, newLine: undefined },
      { kind: 'add' as const, text: last.text, oldLine: undefined, newLine: last.newLine },
    ]
    const eof = buildReviewSegments(marked, contextLines)
    return { segments: eof.segments, stats: eof.stats, unchanged: false }
  }
  return { segments, stats, unchanged: segments.length === 0 }
}

interface RevisionEntry {
  readonly fingerprint: string
  readonly revision: number
}

/** Content identity: both texts plus the load state that produced them. */
export function reviewContentFingerprint(file: ReviewFile): string {
  return `${diffFingerprint(file.baseline, file.current)}:${file.state}:${file.detail ?? ''}`
}

/**
 * `useReviewDiffs` reuses a diff while a file's revision is unchanged, so a
 * revision tracks content identity: a refresh that re-reads the same texts
 * keeps it, changed texts always get a fresh one.
 */
export class ReviewRevisionAllocator {
  private _entries = new Map<string, RevisionEntry>()

  /** Same content keeps its revision; changed content gets a fresh one. */
  assign(file: ReviewFile): ReviewFile {
    const fingerprint = reviewContentFingerprint(file)
    const previous = this._entries.get(file.key)
    const revision =
      previous?.fingerprint === fingerprint ? previous.revision : (previous?.revision ?? 0) + 1
    this._entries.set(file.key, { fingerprint, revision })
    return { ...file, revision }
  }

  /** Assign a whole generation, dropping entries for files that disappeared. */
  assignAll(files: readonly ReviewFile[]): readonly ReviewFile[] {
    const assigned = files.map((file) => this.assign(file))
    const live = new Set(files.map((file) => file.key))
    for (const key of this._entries.keys()) {
      if (!live.has(key)) this._entries.delete(key)
    }
    return assigned
  }

  /** Forget every entry (target switched); revisions restart cleanly. */
  reset(): void {
    this._entries.clear()
  }
}
