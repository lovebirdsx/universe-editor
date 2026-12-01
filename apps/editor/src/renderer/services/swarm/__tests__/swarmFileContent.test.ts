import { describe, expect, it } from 'vitest'
import {
  latestSwarmComparison,
  latestSwarmSnapshot,
  planSwarmComparisonFiles,
  type SwarmComparison,
} from '../swarmFileContent.js'
import type { SwarmReviewDetailDto, SwarmReviewFileDto } from '@universe-editor/extensions-common'

function detailWithVersions(versions: SwarmReviewDetailDto['versions']): SwarmReviewDetailDto {
  return {
    id: '42',
    state: 'needsReview',
    stateLabel: 'Needs Review',
    author: 'dev',
    description: '',
    updated: 0,
    versions,
    participants: [],
    transitions: [],
    commentCount: 0,
    openTaskCount: 0,
    testStatus: 'none',
  }
}

describe('latestSwarmSnapshot', () => {
  it('returns null when the review has no versions', () => {
    expect(latestSwarmSnapshot(null)).toBeNull()
    expect(latestSwarmSnapshot(detailWithVersions([]))).toBeNull()
  })

  it('prefers the latest version and its immutable archive shelf', () => {
    const detail = detailWithVersions([
      { version: 1, change: '100', pending: false, time: 0 },
      { version: 2, change: '200', archiveChange: '201', pending: true, time: 0 },
    ])
    expect(latestSwarmSnapshot(detail)).toEqual({ change: '201', rev: 2, immutable: true })
  })

  it('falls back to the pending change when there is no archive shelf', () => {
    const detail = detailWithVersions([{ version: 3, change: '300', pending: true, time: 0 }])
    expect(latestSwarmSnapshot(detail)).toEqual({ change: '300', rev: 3, immutable: false })
  })
})

describe('latestSwarmComparison', () => {
  it('compares the latest version against the depot base', () => {
    expect(latestSwarmComparison({ change: '201', rev: 2, immutable: true })).toEqual({
      rightChange: '201',
      rightRev: 2,
      rightImmutable: true,
      leftChange: null,
      leftVersion: 0,
      leftImmutable: false,
    })
  })
})

function swarmFile(path: string, status: string, baseRevision: string | null): SwarmReviewFileDto {
  return { status, path, depotFile: `//depot/${path}`, localPath: null, baseRevision }
}

function comparison(leftChange: string | null): SwarmComparison {
  return {
    rightChange: '200',
    rightRev: 2,
    rightImmutable: false,
    leftChange,
    leftVersion: leftChange === null ? 0 : 1,
    leftImmutable: false,
  }
}

describe('planSwarmComparisonFiles', () => {
  it('depot-base comparison reads only the right list', () => {
    const planned = planSwarmComparisonFiles(null, [swarmFile('a.ts', 'M', '3')], comparison(null))
    expect(planned).toHaveLength(1)
    expect(planned[0]?.sides.originalRevision).toBe('#3')
    expect(planned[0]?.sides.modifiedRevision).toBe('@=200')
  })

  it('keeps a file only the left version touched', () => {
    // v1 modifies a.ts, v2 does not: right side falls back to the depot base.
    const planned = planSwarmComparisonFiles(
      [swarmFile('a.ts', 'M', '3')],
      [swarmFile('b.ts', 'M', '1')],
      comparison('100'),
    )
    const a = planned.find((p) => p.file.path === 'a.ts')
    expect(a?.sides.originalRevision).toBe('@=100')
    expect(a?.sides.modifiedRevision).toBe('#3')
    expect(a?.file.status).toBe('M')
  })

  it('treats a file added in both versions as a modification, not a pure add', () => {
    const planned = planSwarmComparisonFiles(
      [swarmFile('b.ts', 'A', null)],
      [swarmFile('b.ts', 'A', null)],
      comparison('100'),
    )
    expect(planned).toHaveLength(1)
    expect(planned[0]?.sides.originalRevision).toBe('@=100')
    expect(planned[0]?.sides.modifiedRevision).toBe('@=200')
    expect(planned[0]?.file.status).toBe('M')
  })

  it('marks a file added only in the right version as added', () => {
    const planned = planSwarmComparisonFiles(
      [swarmFile('a.ts', 'M', '3')],
      [swarmFile('a.ts', 'M', '3'), swarmFile('c.ts', 'A', null)],
      comparison('100'),
    )
    const c = planned.find((p) => p.file.path === 'c.ts')
    // Left version never had c.ts and the depot lacks it (pure add) → absent.
    expect(c?.sides.originalRevision).toBeNull()
    expect(c?.sides.modifiedRevision).toBe('@=200')
    expect(c?.file.status).toBe('A')
  })

  it('drops a file both versions deleted', () => {
    // Deleted on both trees → nothing to show between them.
    const planned = planSwarmComparisonFiles(
      [swarmFile('a.ts', 'D', '3')],
      [swarmFile('a.ts', 'D', '3')],
      comparison('100'),
    )
    expect(planned).toHaveLength(0)
  })

  it('shows a file deleted on the left but restored on the right as added', () => {
    // v1 deletes a.ts; v2 leaves it at the depot base (which still has it).
    const planned = planSwarmComparisonFiles([swarmFile('a.ts', 'D', '3')], [], comparison('100'))
    expect(planned).toHaveLength(1)
    expect(planned[0]?.sides.originalRevision).toBeNull()
    expect(planned[0]?.sides.modifiedRevision).toBe('#3')
    expect(planned[0]?.file.status).toBe('A')
  })
})
