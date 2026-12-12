import { afterEach, describe, expect, it, vi } from 'vitest'
import { URI } from '@universe-editor/platform'
import type { ShowCommitChangesPayload } from '@universe-editor/extensions-common'
import {
  CHANGES_REVIEW_VIEW_STATE_LIMIT,
  MAX_REVIEW_SNAPSHOTS,
  _resetReviewSnapshotsForTests,
  _resetReviewViewStateForTests,
  buildReviewDiff,
  clearReviewSnapshot,
  collectReviewHunks,
  createReviewSnapshot,
  extractDiffLines,
  findAdjacentReviewHunk,
  gapsForFile,
  getReviewSnapshot,
  getReviewViewState,
  isUnchangedDiff,
  runReviewStream,
  saveReviewViewState,
  splitColorizedHtml,
  withGapExpansion,
  type ReviewFileMetadata,
  type ReviewPlanReady,
  type ReviewStreamUpdate,
} from '../changesReviewModel.js'
import {
  ChangesReviewEditorInput,
  ChangesReviewViewRegistry,
  parseChangesReviewTarget,
} from '../../editor/ChangesReviewEditorInput.js'
import { DIFF_PERSIST_BUDGET_BYTES } from '../../editor/DiffEditorInput.js'

afterEach(() => {
  _resetReviewSnapshotsForTests()
  _resetReviewViewStateForTests()
  ChangesReviewViewRegistry._resetForTests()
})

function entry(key: string): ReviewFileMetadata {
  return {
    key,
    uri: URI.file(`/repo/${key}`),
    path: `/repo/${key}`,
    displayPath: key,
    dir: '',
    status: 'modified',
    badges: [],
  }
}

describe('changesReviewModel — diff & hunk helpers', () => {
  it('normalizes CRLF, preserves EOF newlines, folds context, and splits colorized HTML', () => {
    expect(isUnchangedDiff(buildReviewDiff('a\nb\n', 'a\r\nb\r\n'))).toBe(true)
    const eof = buildReviewDiff('a\nb', 'a\nb\n')
    expect(isUnchangedDiff(eof)).toBe(false)
    expect(eof.stats).toEqual({ additions: 1, deletions: 1 })

    const base = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`)
    const next = [...base]
    next[1] = 'edited-2'
    next[18] = 'edited-19'
    const diff = buildReviewDiff(base.join('\n'), next.join('\n'), 2)
    expect(diff.stats).toEqual({ additions: 2, deletions: 2 })
    expect(diff.segments.map((s) => s.kind)).toEqual(['hunk', 'gap', 'hunk'])
    expect(extractDiffLines(diff)).toEqual({ baseline: base, current: next })

    expect(splitColorizedHtml('<span>a</span><br/><span>b</span><br/>', ['a', 'b'])).toEqual([
      '<span>a</span>',
      '<span>b</span>',
    ])
    expect(splitColorizedHtml('<span>drift</span>', ['<a&b>', 'c'])).toEqual([
      '&lt;a&amp;b&gt;',
      'c',
    ])
  })

  it('navigates across files with wrap-around and tolerates anchor drift', () => {
    const diffA = buildReviewDiff(
      Array.from({ length: 20 }, (_, i) => `a${i + 1}`).join('\n'),
      Array.from({ length: 20 }, (_, i) => (i === 1 ? 'A2' : i === 15 ? 'A16' : `a${i + 1}`)).join(
        '\n',
      ),
      1,
    )
    const diffB = buildReviewDiff('x\ny\nz\n', 'x\nz\n', 1)
    const hunks = collectReviewHunks([
      { key: 'a.ts', diff: diffA },
      { key: 'b.ts', diff: diffB },
    ])
    expect(hunks).toHaveLength(3)
    expect(findAdjacentReviewHunk(hunks, undefined, 'next')).toBe(hunks[0])
    expect(findAdjacentReviewHunk(hunks, undefined, 'previous')).toBe(hunks[2])
    expect(findAdjacentReviewHunk(hunks, hunks[2], 'next')).toBe(hunks[0])
    expect(findAdjacentReviewHunk(hunks, hunks[0], 'previous')).toBe(hunks[2])

    // The active hunk disappeared on refresh: land on the following one, never skip it.
    expect(
      findAdjacentReviewHunk(hunks, { fileKey: 'a.ts', anchor: 'gone', sortLine: 5 }, 'next'),
    ).toBe(hunks[1])
    expect(
      findAdjacentReviewHunk(hunks, { fileKey: 'removed.ts', anchor: '1:1', sortLine: 1 }, 'next'),
    ).toBe(hunks[0])
  })
})

describe('changesReviewModel — runReviewStream', () => {
  const readyPlan = (
    entries: ReviewFileMetadata[],
    fetchContent: ReviewPlanReady['fetchContent'],
  ): ReviewPlanReady => ({
    kind: 'ready',
    subtitle: 'sub',
    emptyMessage: 'empty',
    entries,
    fetchContent,
  })

  it('streams concurrently, classifies results, reuses unchanged files, and stops on abort', async () => {
    let active = 0
    let maxActive = 0
    const snapshot = createReviewSnapshot()
    const updates: ReviewStreamUpdate[] = []
    const entries = [entry('a.ts'), entry('b.bin'), entry('c.big'), entry('d.err'), entry('e.miss')]
    await runReviewStream(
      async () =>
        readyPlan(entries, async (e) => {
          active++
          maxActive = Math.max(maxActive, active)
          await Promise.resolve()
          active--
          switch (e.key) {
            case 'a.ts':
              return { kind: 'text', baseline: 'old\n', current: 'new\n' }
            case 'b.bin':
              return { kind: 'binary' }
            case 'c.big':
              return { kind: 'too-large' }
            case 'd.err':
              throw new Error('disk fail')
            default:
              return { kind: 'unavailable', reason: 'missing' }
          }
        }),
      {
        reason: 'initial',
        signal: new AbortController().signal,
        snapshot,
        concurrency: 2,
        coalesceMs: 0,
        onUpdate: (u) => updates.push(u),
      },
    )

    expect(maxActive).toBeLessThanOrEqual(2)
    expect(updates[0]).toMatchObject({ kind: 'ready', refreshing: true })
    const first = updates.at(-1)!
    if (first.kind !== 'ready') return
    expect(first.refreshing).toBe(false)
    expect(first.stats).toEqual({ additions: 1, deletions: 1 })
    expect(first.files.map((f) => f.state)).toEqual([
      'ready',
      'binary',
      'too-large',
      'error',
      'unavailable',
    ])
    snapshot.previousFiles = new Map(first.files.map((f) => [f.key, f]))

    const updates2: ReviewStreamUpdate[] = []
    await runReviewStream(
      async () =>
        readyPlan([entry('a.ts'), entry('b.bin')], async (e) =>
          e.key === 'a.ts'
            ? { kind: 'text', baseline: 'old\n', current: 'new\n' }
            : { kind: 'text', baseline: '', current: 'now-text\n' },
        ),
      {
        reason: 'live',
        signal: new AbortController().signal,
        snapshot,
        coalesceMs: 0,
        onUpdate: (u) => updates2.push(u),
      },
    )
    const second = updates2.at(-1)!
    if (second.kind !== 'ready') return
    expect(second.files[0]).toBe(first.files[0])
    expect(second.files[1]?.revision).toBeGreaterThan(first.files[1]!.revision)
    expect(snapshot.revisions.has('e.miss')).toBe(false)

    const controller = new AbortController()
    const aborted: ReviewStreamUpdate[] = []
    await runReviewStream(
      async () =>
        readyPlan([entry('a.ts')], async () => {
          controller.abort()
          return { kind: 'text', baseline: '1', current: '2' }
        }),
      {
        reason: 'initial',
        signal: controller.signal,
        snapshot: createReviewSnapshot(),
        coalesceMs: 0,
        onUpdate: (u) => aborted.push(u),
      },
    )
    expect(aborted).toHaveLength(1)
  })
})

describe('changesReviewModel — bounded caches', () => {
  it('evicts snapshots beyond MAX_REVIEW_SNAPSHOTS and clears on dispose', () => {
    const first = getReviewSnapshot('r0')
    for (let i = 1; i <= MAX_REVIEW_SNAPSHOTS; i++) getReviewSnapshot(`r${i}`)
    expect(getReviewSnapshot('r0')).not.toBe(first)
    const second = getReviewSnapshot('r1')
    clearReviewSnapshot('r1')
    expect(getReviewSnapshot('r1')).not.toBe(second)
  })

  it('isolates gap state by group and revision, and enforces the view-state LRU', () => {
    const s1 = withGapExpansion(getReviewViewState('rev', 1), 'a.ts', 2, 'g1', 10)
    saveReviewViewState('rev', s1, 1)
    expect(gapsForFile(getReviewViewState('rev', 1), 'a.ts', 2).get('g1')).toBe(10)
    expect(gapsForFile(getReviewViewState('rev', 1), 'a.ts', 3).size).toBe(0)
    expect(gapsForFile(getReviewViewState('rev', 2), 'a.ts', 2).size).toBe(0)

    for (let i = 0; i <= CHANGES_REVIEW_VIEW_STATE_LIMIT; i++) {
      saveReviewViewState(`k${i}`, { ...getReviewViewState(`k${i}`), expandAll: true }, 1)
    }
    expect(getReviewViewState('k0', 1).expandAll).toBe(false)
    expect(getReviewViewState(`k${CHANGES_REVIEW_VIEW_STATE_LIMIT}`, 1).expandAll).toBe(true)
  })
})

describe('ChangesReviewEditorInput & registry', () => {
  function commitPayload(overrides?: Partial<ShowCommitChangesPayload>): ShowCommitChangesPayload {
    return {
      providerId: 'git',
      title: 'abc1234',
      commitRef: 'abc1234',
      openExternalCommand: 'git-graph.openFileDiff',
      files: [{ path: 'a.ts', oldPath: null, status: 'M', resourcePath: null, args: {} }],
      ...overrides,
    }
  }

  it('keys identity by commit scope/rootUri and Swarm comparison, and validates targets', () => {
    const c1 = new ChangesReviewEditorInput({ kind: 'commit', payload: commitPayload() })
    const c2 = new ChangesReviewEditorInput({
      kind: 'commit',
      payload: commitPayload({ rootUri: 'X:/repo-b' }),
    })
    expect(c1.id).not.toBe(c2.id)

    const sw1 = new ChangesReviewEditorInput({ kind: 'swarm', reviewId: '42', comparison: null })
    const sw2 = new ChangesReviewEditorInput({
      kind: 'swarm',
      reviewId: '42',
      comparison: {
        rightChange: '200',
        rightRev: 2,
        rightImmutable: true,
        leftChange: '100',
        leftVersion: 1,
        leftImmutable: true,
      },
    })
    expect(sw1.id).not.toBe(sw2.id)
    expect(ChangesReviewEditorInput.deserialize(sw2.serialize())?.id).toBe(sw2.id)
    expect(parseChangesReviewTarget({ kind: 'scm', providerId: 'git', groupId: '' })).toBeNull()
    expect(
      parseChangesReviewTarget({ kind: 'swarm', reviewId: '42', comparison: { bad: 1 } }),
    ).toBeNull()
  })

  it('enforces the persistence budget, keeps serialize() intact, and guards snapshots on migrate', () => {
    const big = new ChangesReviewEditorInput({
      kind: 'commit',
      payload: commitPayload({
        files: [
          {
            path: 'a.ts',
            oldPath: null,
            status: 'M',
            resourcePath: null,
            args: { pad: 'x'.repeat(DIFF_PERSIST_BUDGET_BYTES) },
          },
        ],
      }),
    })
    expect(big.serializeForPersistence(DIFF_PERSIST_BUDGET_BYTES)).toBeNull()
    expect(ChangesReviewEditorInput.deserialize(big.serialize())?.id).toBe(big.id)

    const existing = new ChangesReviewEditorInput({ kind: 'session', sessionId: 's1' })
    const snap = getReviewSnapshot(existing.id)
    existing.migrateFrom(new ChangesReviewEditorInput({ kind: 'session', sessionId: 's1' }))
    expect(getReviewSnapshot(existing.id)).toBe(snap)
    existing.dispose()
    expect(getReviewSnapshot(existing.id)).not.toBe(snap)
  })

  it('scopes navigation strictly to the group while focus falls back', () => {
    const c1 = { focus: vi.fn(), navigate: vi.fn(() => true) }
    const c2 = { focus: vi.fn(), navigate: vi.fn(() => true) }
    const ctx = { ownerDocument: {} as Document }
    const d1 = ChangesReviewViewRegistry.register('rev', c1, { ...ctx, groupId: 1 })
    const d2 = ChangesReviewViewRegistry.register('rev', c2, { ...ctx, groupId: 2 })
    expect(ChangesReviewViewRegistry.navigate('rev', 'next', 1)).toBe(true)
    expect(c1.navigate).toHaveBeenCalledWith('next')
    expect(c2.navigate).not.toHaveBeenCalled()
    expect(ChangesReviewViewRegistry.navigate('rev', 'next', 99)).toBe(false)
    // A group-scoped focus request must not be satisfied by a sibling group.
    expect(ChangesReviewViewRegistry.focus('rev', 99)).toBe(false)
    expect(c2.focus).not.toHaveBeenCalled()
    // Without a group id the best-effort fallback still applies.
    expect(ChangesReviewViewRegistry.focus('rev')).toBe(true)
    expect(c2.focus).toHaveBeenCalledTimes(1)
    d1.dispose()
    d2.dispose()
    expect(ChangesReviewViewRegistry.focus('rev')).toBe(false)
  })
})
