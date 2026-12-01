import type { URI } from '@universe-editor/platform'
import type { ChangeContentResult } from '@universe-editor/extensions-common'
import { computeLineDiff, type DiffLine } from '@universe-editor/acp-view-model'
import { BoundedCache } from '../memory/boundedCache.js'

export type ReviewStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'conflicted'
  | 'untracked'

export type ReviewBadge = 'inferred' | 'degraded' | 'baseline-unavailable'

export type ReviewLine =
  | {
      readonly kind: 'ctx'
      readonly text: string
      readonly oldLine: number
      readonly newLine: number
    }
  | { readonly kind: 'del'; readonly text: string; readonly oldLine: number }
  | { readonly kind: 'add'; readonly text: string; readonly newLine: number }

export interface ReviewHunkMeta {
  readonly anchor: string
  readonly oldStart: number | undefined
  readonly newStart: number | undefined
  /** Monotonic new-file coordinate for stable ordering across add/del/ctx hunks. */
  readonly sortLine: number
}

export type ReviewSegment =
  | { readonly kind: 'hunk'; readonly lines: readonly ReviewLine[]; readonly hunk: ReviewHunkMeta }
  | { readonly kind: 'gap'; readonly id: string; readonly lines: readonly ReviewLine[] }

export interface ReviewStats {
  readonly additions: number
  readonly deletions: number
}

export interface ReviewDiff {
  readonly segments: readonly ReviewSegment[]
  readonly stats: ReviewStats
}

export interface ReviewFileMetadata {
  readonly key: string
  readonly uri: URI
  readonly path: string
  readonly displayPath: string
  readonly dir: string
  readonly status: ReviewStatus
  readonly badges: readonly ReviewBadge[]
}

export type ReviewFileContent =
  | { readonly state: 'loading' }
  | { readonly state: 'binary' }
  | { readonly state: 'too-large' }
  | { readonly state: 'unavailable'; readonly detail?: string }
  | { readonly state: 'error'; readonly detail?: string }
  | { readonly state: 'ready'; readonly diff: ReviewDiff }

export type ReviewFile = ReviewFileMetadata & {
  readonly sig: string
  readonly revision: number
} & ReviewFileContent

export type ChangesReviewState =
  | {
      readonly phase: 'loading'
      readonly subtitle: string
      readonly onRefresh: (() => void) | undefined
    }
  | {
      readonly phase: 'ready'
      readonly subtitle: string
      readonly files: readonly ReviewFile[]
      readonly stats: ReviewStats
      readonly refreshing: boolean
      readonly message: string | null
      readonly emptyMessage: string
      readonly onRefresh: (() => void) | undefined
    }
  | {
      readonly phase: 'unavailable' | 'error'
      readonly subtitle: string
      readonly message: string
      readonly onRefresh: (() => void) | undefined
    }

export const CONTEXT_LINES = 3
export const AUTO_COLLAPSE_FILE_COUNT = 100
export const MAX_REVIEW_SNAPSHOTS = 4
export const CHANGES_REVIEW_VIEW_STATE_LIMIT = 50

const DEFAULT_CONCURRENCY = 6
const DEFAULT_COALESCE_MS = 32
const DIFF_SLICE_MS = 8

export function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${hash >>> 0}`
}

function normalizeEol(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n')
}

function annotateLines(lines: readonly DiffLine[]): ReviewLine[] {
  let oldLine = 1
  let newLine = 1
  return lines.map((line) => {
    if (line.kind === 'ctx')
      return { kind: 'ctx', text: line.text, oldLine: oldLine++, newLine: newLine++ }
    if (line.kind === 'del') return { kind: 'del', text: line.text, oldLine: oldLine++ }
    return { kind: 'add', text: line.text, newLine: newLine++ }
  })
}

function gapId(lines: readonly ReviewLine[]): string {
  const first = lines[0]
  if (first === undefined) return 'g:empty'
  const oldLine = first.kind === 'add' ? 'n' : first.oldLine
  const newLine = first.kind === 'del' ? 'n' : first.newLine
  return `g:${hashText(`${oldLine}:${newLine}:${lines.length}`)}`
}

function buildReviewSegments(lines: readonly ReviewLine[], contextLines: number): ReviewDiff {
  let additions = 0
  let deletions = 0
  const changeIndexes: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const kind = lines[i]!.kind
    if (kind === 'add') additions++
    else if (kind === 'del') deletions++
    if (kind !== 'ctx') changeIndexes.push(i)
  }
  const stats: ReviewStats = { additions, deletions }
  if (changeIndexes.length === 0) return { segments: [], stats }

  // newBefore[i] tracks new-file line count before index i so delete-only hunks sort accurately.
  const newBefore = new Int32Array(lines.length + 1)
  for (let i = 0; i < lines.length; i++) {
    newBefore[i + 1] = newBefore[i]! + (lines[i]!.kind === 'del' ? 0 : 1)
  }

  const merged: Array<{ start: number; end: number }> = []
  for (const idx of changeIndexes) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(lines.length - 1, idx + contextLines)
    const prev = merged[merged.length - 1]
    if (prev !== undefined && start <= prev.end + 1) prev.end = Math.max(prev.end, end)
    else merged.push({ start, end })
  }

  const segments: ReviewSegment[] = []
  let cursor = 0
  for (const range of merged) {
    if (range.start > cursor) {
      const hidden = lines.slice(cursor, range.start)
      segments.push({ kind: 'gap', id: gapId(hidden), lines: hidden })
    }
    const hunkLines = lines.slice(range.start, range.end + 1)
    const offset = hunkLines.findIndex((line) => line.kind !== 'ctx')
    const changeAt = range.start + (offset === -1 ? 0 : offset)
    const first = lines[changeAt]!
    const oldStart = first.kind === 'add' ? undefined : first.oldLine
    const newStart = first.kind === 'del' ? undefined : first.newLine
    const sortLine = first.kind === 'del' ? newBefore[changeAt]! : first.newLine
    segments.push({
      kind: 'hunk',
      lines: hunkLines,
      hunk: { anchor: `${oldStart ?? 'n'}:${newStart ?? 'n'}`, oldStart, newStart, sortLine },
    })
    cursor = range.end + 1
  }
  if (cursor < lines.length) {
    const hidden = lines.slice(cursor)
    segments.push({ kind: 'gap', id: gapId(hidden), lines: hidden })
  }
  return { segments, stats }
}

export function buildReviewDiff(
  baseline: string,
  current: string,
  contextLines: number = CONTEXT_LINES,
): ReviewDiff {
  const oldNorm = normalizeEol(baseline)
  const newNorm = normalizeEol(current)
  const lines = annotateLines(computeLineDiff(oldNorm, newNorm))
  const diff = buildReviewSegments(lines, contextLines)
  if (diff.segments.length === 0 && oldNorm !== newNorm && lines.length > 0) {
    // Only the EOF newline differs, which the line splitter drops; re-emit the last line.
    const n = lines.length
    const text = lines[n - 1]!.text
    return buildReviewSegments(
      [...lines.slice(0, -1), { kind: 'del', text, oldLine: n }, { kind: 'add', text, newLine: n }],
      contextLines,
    )
  }
  return diff
}

export function isUnchangedDiff(diff: ReviewDiff): boolean {
  return !diff.segments.some((segment) => segment.kind === 'hunk')
}

export interface ReviewHunk {
  readonly fileKey: string
  readonly fileIndex: number
  readonly segmentIndex: number
  readonly anchor: string
  readonly oldStart: number | undefined
  readonly newStart: number | undefined
  readonly sortLine: number
}

export interface ReviewHunkPosition {
  readonly fileKey: string
  readonly anchor: string
  readonly sortLine: number
}

export function collectReviewHunks(
  files: readonly { readonly key: string; readonly diff?: ReviewDiff }[],
): ReviewHunk[] {
  const hunks: ReviewHunk[] = []
  files.forEach((file, fileIndex) => {
    file.diff?.segments.forEach((segment, segmentIndex) => {
      if (segment.kind !== 'hunk') return
      hunks.push({ fileKey: file.key, fileIndex, segmentIndex, ...segment.hunk })
    })
  })
  return hunks
}

/** Adjacent hunk in reading order, wrapping at both ends; falls back to fileIndex + sortLine on drift. */
export function findAdjacentReviewHunk(
  hunks: readonly ReviewHunk[],
  position: ReviewHunkPosition | undefined,
  direction: 'next' | 'previous',
): ReviewHunk | undefined {
  if (hunks.length === 0) return undefined
  if (position === undefined) return direction === 'next' ? hunks[0] : hunks[hunks.length - 1]
  const exactIdx = hunks.findIndex(
    (hunk) => hunk.fileKey === position.fileKey && hunk.anchor === position.anchor,
  )
  if (exactIdx !== -1) {
    return hunks[(exactIdx + (direction === 'next' ? 1 : hunks.length - 1)) % hunks.length]
  }
  const fileIndex = hunks.find((hunk) => hunk.fileKey === position.fileKey)?.fileIndex
  if (fileIndex === undefined) return direction === 'next' ? hunks[0] : hunks[hunks.length - 1]
  if (direction === 'next') {
    return (
      hunks.find(
        (h) =>
          h.fileIndex > fileIndex || (h.fileIndex === fileIndex && h.sortLine > position.sortLine),
      ) ?? hunks[0]
    )
  }
  for (let i = hunks.length - 1; i >= 0; i--) {
    const h = hunks[i]!
    if (h.fileIndex < fileIndex || (h.fileIndex === fileIndex && h.sortLine < position.sortLine)) {
      return h
    }
  }
  return hunks[hunks.length - 1]
}

export function escapeHtmlText(text: string): string {
  return text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
}

/** Reconstruct baseline/current full line arrays directly from diff segments so
 *  `ReviewFile` never needs to retain duplicate raw file strings in memory. */
export function extractDiffLines(diff: ReviewDiff): { baseline: string[]; current: string[] } {
  const baseline: string[] = []
  const current: string[] = []
  for (const segment of diff.segments) {
    for (const line of segment.lines) {
      if (line.kind !== 'add') baseline.push(line.text)
      if (line.kind !== 'del') current.push(line.text)
    }
  }
  return { baseline, current }
}

/** Monaco emits a trailing `<br/>` per line; fall back to escaped text on drift. */
export function splitColorizedHtml(html: string, fallbackLines: readonly string[]): string[] {
  const parts = html.split('<br/>')
  if (parts.length === fallbackLines.length + 1 && parts[parts.length - 1] === '') parts.pop()
  return parts.length === fallbackLines.length ? parts : fallbackLines.map(escapeHtmlText)
}

export type ReviewLoadReason = 'initial' | 'live' | 'manual'

export interface ReviewPlanReady {
  readonly kind: 'ready'
  readonly subtitle: string
  readonly emptyMessage: string
  readonly message?: string | null
  readonly entries: readonly ReviewFileMetadata[]
  readonly fetchContent: (
    entry: ReviewFileMetadata,
    signal: AbortSignal,
  ) => Promise<ChangeContentResult>
}

export interface ReviewPlanUnavailable {
  readonly kind: 'unavailable'
  readonly subtitle: string
  readonly message: string
  readonly retryOnCommand?: string
}

export interface ReviewPlanError {
  readonly kind: 'error'
  readonly subtitle: string
  readonly message: string
}

export type ReviewTerminalPlan = ReviewPlanUnavailable | ReviewPlanError
export type ReviewPlan = ReviewPlanReady | ReviewTerminalPlan

export type ReviewStreamReadyUpdate = {
  readonly kind: 'ready'
  readonly subtitle: string
  readonly emptyMessage: string
  readonly message: string | null
  readonly files: readonly ReviewFile[]
  readonly stats: ReviewStats
  readonly refreshing: boolean
}

export type ReviewStreamUpdate = ReviewStreamReadyUpdate | ReviewTerminalPlan

export interface ReviewSnapshot {
  update: ReviewStreamReadyUpdate | undefined
  previousFiles: ReadonlyMap<string, ReviewFile>
  readonly revisions: Map<string, number>
  meta?: unknown
}

export function createReviewSnapshot(): ReviewSnapshot {
  return { update: undefined, previousFiles: new Map(), revisions: new Map() }
}

const snapshots = new BoundedCache<ReviewSnapshot>(
  () => 1,
  MAX_REVIEW_SNAPSHOTS,
  MAX_REVIEW_SNAPSHOTS,
)

export function getReviewSnapshot(cacheKey: string): ReviewSnapshot {
  const existing = snapshots.get(cacheKey)
  if (existing !== undefined) return existing
  const created = createReviewSnapshot()
  snapshots.set(cacheKey, created)
  return created
}

export function clearReviewSnapshot(cacheKey: string): void {
  snapshots.delete(cacheKey)
}

export function _resetReviewSnapshotsForTests(): void {
  snapshots.clear()
}

export interface RunReviewStreamOptions {
  readonly reason: ReviewLoadReason
  readonly signal: AbortSignal
  readonly snapshot: ReviewSnapshot
  readonly concurrency?: number
  readonly coalesceMs?: number
  readonly onUpdate: (update: ReviewStreamUpdate) => void
}

function sameMeta(a: ReviewFileMetadata, b: ReviewFileMetadata): boolean {
  return (
    a.key === b.key &&
    a.status === b.status &&
    a.displayPath === b.displayPath &&
    a.dir === b.dir &&
    a.path === b.path &&
    a.badges.length === b.badges.length &&
    a.badges.every((badge, i) => badge === b.badges[i])
  )
}

function nextRevision(snapshot: ReviewSnapshot, key: string): number {
  const rev = (snapshot.revisions.get(key) ?? 0) + 1
  snapshot.revisions.set(key, rev)
  return rev
}

function sumStats(files: readonly ReviewFile[]): ReviewStats {
  let additions = 0
  let deletions = 0
  for (const file of files) {
    if (file.state === 'ready') {
      additions += file.diff.stats.additions
      deletions += file.diff.stats.deletions
    }
  }
  return { additions, deletions }
}

function sigForResult(result: ChangeContentResult): string {
  switch (result.kind) {
    case 'text':
      return `ready:${hashText(result.baseline)}:${hashText(result.current)}`
    case 'binary':
    case 'too-large':
      return result.kind
    case 'unavailable':
      return `unavailable:${result.reason ?? ''}`
  }
}

/**
 * Single-pipeline streaming engine: publishes the file list immediately, then
 * fetches and diffs entries concurrently (yielding after 8ms of sync diff time).
 * Live/manual runs reuse unchanged `ReviewFile` references and revisions.
 */
export async function runReviewStream(
  loadPlan: (ctx: {
    readonly signal: AbortSignal
    readonly reason: ReviewLoadReason
  }) => Promise<ReviewPlan>,
  options: RunReviewStreamOptions,
): Promise<void> {
  const { reason, signal, snapshot, onUpdate } = options
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS

  const plan = await loadPlan({ signal, reason })
  if (signal.aborted) return
  if (plan.kind !== 'ready') {
    onUpdate(plan)
    return
  }

  const liveKeys = new Set(plan.entries.map((entry) => entry.key))
  for (const key of snapshot.revisions.keys()) {
    if (!liveKeys.has(key)) snapshot.revisions.delete(key)
  }

  const slots: ReviewFile[] = plan.entries.map((entry) => {
    if (reason !== 'initial') {
      const prev = snapshot.previousFiles.get(entry.key)
      if (prev !== undefined && prev.state !== 'loading') {
        return sameMeta(prev, entry) ? prev : { ...prev, ...entry }
      }
    }
    return {
      ...entry,
      state: 'loading',
      sig: 'loading',
      revision: nextRevision(snapshot, entry.key),
    }
  })

  const readyUpdate = (refreshing: boolean): ReviewStreamReadyUpdate => ({
    kind: 'ready',
    subtitle: plan.subtitle,
    emptyMessage: plan.emptyMessage,
    message: plan.message ?? null,
    files: [...slots],
    stats: sumStats(slots),
    refreshing,
  })

  onUpdate(readyUpdate(plan.entries.length > 0))
  if (plan.entries.length === 0) return

  let pendingTimer: ReturnType<typeof setTimeout> | undefined
  const flushPending = (): void => {
    pendingTimer = undefined
    if (!signal.aborted) onUpdate(readyUpdate(true))
  }
  const schedulePublish = (): void => {
    if (coalesceMs <= 0) {
      flushPending()
      return
    }
    if (pendingTimer === undefined) pendingTimer = setTimeout(flushPending, coalesceMs)
  }

  let syncDiffMs = 0
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < plan.entries.length) {
      const index = nextIndex++
      const entry = plan.entries[index]!
      if (signal.aborted) return
      let result: ChangeContentResult
      let thrownError: string | undefined
      try {
        result = await plan.fetchContent(entry, signal)
      } catch (err) {
        thrownError = err instanceof Error ? err.message : String(err)
        result = { kind: 'unavailable' }
      }
      if (signal.aborted) return

      const sig = thrownError !== undefined ? `error:${thrownError}` : sigForResult(result)
      if (slots[index]!.sig === sig) continue

      let content: ReviewFileContent
      if (thrownError !== undefined) {
        content = { state: 'error', detail: thrownError }
      } else if (result.kind === 'text') {
        if (syncDiffMs >= DIFF_SLICE_MS) {
          syncDiffMs = 0
          await new Promise<void>((r) => setTimeout(r, 0))
          if (signal.aborted) return
        }
        const t0 = performance.now()
        const diff = buildReviewDiff(result.baseline, result.current)
        syncDiffMs += performance.now() - t0
        content = { state: 'ready', diff }
      } else if (result.kind === 'unavailable') {
        content =
          result.reason === undefined
            ? { state: 'unavailable' }
            : { state: 'unavailable', detail: result.reason }
      } else {
        content = { state: result.kind }
      }

      slots[index] = { ...entry, sig, revision: nextRevision(snapshot, entry.key), ...content }
      schedulePublish()
    }
  }

  try {
    const workerCount = Math.max(1, Math.min(concurrency, plan.entries.length))
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    if (signal.aborted) return
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer)
      pendingTimer = undefined
    }
    onUpdate(readyUpdate(false))
  } finally {
    if (pendingTimer !== undefined) clearTimeout(pendingTimer)
  }
}

export type GapExpansion = 'all' | number

export interface ReviewViewState {
  readonly expandAll: boolean
  readonly collapsedFiles: ReadonlySet<string>
  readonly gaps: ReadonlyMap<
    string,
    { readonly revision: number; readonly entries: ReadonlyMap<string, GapExpansion> }
  >
  readonly autoCollapsed: boolean
}

const EMPTY_GAPS: ReadonlyMap<string, GapExpansion> = new Map()
const viewStates = new BoundedCache<ReviewViewState>(
  () => 1,
  CHANGES_REVIEW_VIEW_STATE_LIMIT,
  CHANGES_REVIEW_VIEW_STATE_LIMIT,
)

export function stateKey(reviewId: string, groupId?: number): string {
  return `${groupId ?? 'default'}\0${reviewId}`
}

export function getReviewViewState(reviewId: string, groupId?: number): ReviewViewState {
  return (
    viewStates.get(stateKey(reviewId, groupId)) ?? {
      expandAll: false,
      collapsedFiles: new Set(),
      gaps: new Map(),
      autoCollapsed: false,
    }
  )
}

export function saveReviewViewState(
  reviewId: string,
  state: ReviewViewState,
  groupId?: number,
): void {
  viewStates.set(stateKey(reviewId, groupId), state)
}

export function gapsForFile(
  state: ReviewViewState,
  fileKey: string,
  revision: number,
): ReadonlyMap<string, GapExpansion> {
  const entry = state.gaps.get(fileKey)
  return entry?.revision === revision ? entry.entries : EMPTY_GAPS
}

export function withGapExpansion(
  state: ReviewViewState,
  fileKey: string,
  revision: number,
  gapId: string,
  expansion: GapExpansion,
): ReviewViewState {
  const prev = state.gaps.get(fileKey)
  const entries = new Map<string, GapExpansion>(prev?.revision === revision ? prev.entries : [])
  entries.set(gapId, expansion)
  const gaps = new Map(state.gaps)
  gaps.set(fileKey, { revision, entries })
  return { ...state, gaps }
}

export function _resetReviewViewStateForTests(): void {
  viewStates.clear()
}
