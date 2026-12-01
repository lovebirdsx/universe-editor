import { describe, expect, it } from 'vitest'
import type { DiffLine } from '../../agents/lineDiff.js'
import type { ReviewFile } from '../reviewTypes.js'
import {
  annotateLines,
  buildReviewDiff,
  diffByteSize,
  estimateLineCount,
  normalizeEolForDiff,
  ReviewRevisionAllocator,
} from '../reviewDiff.js'

function line(kind: DiffLine['kind'], text: string): DiffLine {
  return { kind, text }
}

function textOf(count: number, edit?: (index: number) => string): string {
  return Array.from({ length: count }, (_, i) => edit?.(i) ?? `line ${i + 1}`).join('\n') + '\n'
}

describe('annotateLines', () => {
  it('tracks old and new line numbers independently', () => {
    const lines = annotateLines([
      line('ctx', 'a'),
      line('del', 'b'),
      line('add', 'B'),
      line('ctx', 'c'),
    ])
    expect(lines).toEqual([
      { kind: 'ctx', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'del', text: 'b', oldLine: 2, newLine: undefined },
      { kind: 'add', text: 'B', oldLine: undefined, newLine: 2 },
      { kind: 'ctx', text: 'c', oldLine: 3, newLine: 3 },
    ])
  })
})

describe('normalizeEolForDiff', () => {
  it('folds CRLF so a line-ending-only change is not a rewrite', () => {
    expect(normalizeEolForDiff('a\r\nb\r\n')).toBe('a\nb\n')
    expect(buildReviewDiff('a\r\nb\r\n', 'a\nb\n').unchanged).toBe(true)
  })
})

describe('buildReviewSegments', () => {
  it('returns no segments when nothing changed', () => {
    const diff = buildReviewDiff(textOf(5), textOf(5))
    expect(diff.unchanged).toBe(true)
    expect(diff.segments).toEqual([])
    expect(diff.stats).toEqual({ additions: 0, deletions: 0 })
  })

  it('folds leading and trailing unchanged gaps around one change', () => {
    const oldText = textOf(20)
    const newText = textOf(20, (i) => (i === 9 ? 'changed' : `line ${i + 1}`))
    const diff = buildReviewDiff(oldText, newText)
    expect(diff.stats).toEqual({ additions: 1, deletions: 1 })
    expect(diff.segments.map((s) => s.kind)).toEqual(['gap', 'lines', 'gap'])
    const [leading, middle, trailing] = diff.segments
    expect(leading).toMatchObject({ kind: 'gap', hiddenCount: 6 })
    expect(trailing).toMatchObject({ kind: 'gap', hiddenCount: 7 })
    expect(middle!.kind === 'lines' && middle!.lines.some((l) => l.kind === 'add')).toBe(true)
  })

  it('merges two nearby changes into one hunk', () => {
    const oldText = textOf(20)
    const newText = textOf(20, (i) => (i === 5 || i === 11 ? 'changed' : `line ${i + 1}`))
    const diff = buildReviewDiff(oldText, newText)
    expect(diff.segments.filter((s) => s.kind === 'lines')).toHaveLength(1)
  })

  it('shows the whole file when every line is an addition', () => {
    const diff = buildReviewDiff('', 'x\ny\n')
    expect(diff.stats).toEqual({ additions: 2, deletions: 0 })
    expect(diff.segments).toHaveLength(1)
    expect(diff.segments[0]).toMatchObject({ kind: 'lines' })
  })

  it('keeps gap ids stable for the same hidden range', () => {
    const oldText = textOf(30)
    const newText = textOf(30, (i) => (i === 14 ? 'changed' : `line ${i + 1}`))
    const ids = () =>
      buildReviewDiff(oldText, newText).segments.flatMap((s) => (s.kind === 'gap' ? [s.id] : []))
    expect(ids()).toEqual(ids())
  })
})

describe('helpers', () => {
  it('estimates line counts across texts', () => {
    expect(estimateLineCount('', 'a\nb\n')).toBe(2)
    expect(estimateLineCount('a', 'b\nc')).toBe(3)
  })

  it('sums byte sizes', () => {
    expect(diffByteSize('abc', 'de')).toBe(5)
  })
})

describe('EOF newline', () => {
  it('flags a trailing-newline-only change instead of reporting no differences', () => {
    const diff = buildReviewDiff('a\nb\n', 'a\nb')
    expect(diff.unchanged).toBe(false)
    expect(diff.stats.additions + diff.stats.deletions).toBeGreaterThan(0)
  })

  it('stays unchanged for identical texts', () => {
    expect(buildReviewDiff('a\nb\n', 'a\nb\n').unchanged).toBe(true)
  })
})

describe('ReviewRevisionAllocator', () => {
  function file(key: string, baseline: string, current: string): ReviewFile {
    return {
      key,
      path: key,
      displayPath: key,
      dir: '',
      uri: undefined as never,
      status: 'modified',
      badges: [],
      state: 'ready',
      detail: undefined,
      baseline,
      current,
      diff: undefined,
      refreshing: false,
      revision: 0,
      target: { kind: 'session', change: undefined as never },
    }
  }

  it('reuses a revision while the content is unchanged and bumps it on change', () => {
    const allocator = new ReviewRevisionAllocator()
    const first = allocator.assign(file('a', 'x', 'y'))

    expect(allocator.assign(file('a', 'x', 'y')).revision).toBe(first.revision)
    // A refresh returning different text must never reuse the cached diff.
    expect(allocator.assign(file('a', 'x', 'z')).revision).toBe(first.revision + 1)
    // Revisions are per file, not a shared counter.
    expect(allocator.assign(file('b', 'x', 'y')).revision).toBe(1)
  })
})
