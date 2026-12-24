import { describe, expect, it } from 'vitest'
import type { GitGraphBranchDto } from '@universe-editor/extensions-common'
import {
  branchDisplayName,
  effectiveBranchRefs,
  headLocalBranch,
  isBranchRef,
  localFullName,
  normalizeBranchFilter,
  remoteFullName,
  sameBranchFilter,
  upstreamFullName,
} from '../branchFilter.js'
import type { GitGraphBranchFilter } from '../gitGraphViewState.js'

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)

const main: GitGraphBranchDto = {
  name: 'main',
  fullName: 'refs/heads/main',
  kind: 'local',
  tip: H1,
  committerDate: 200,
  upstream: 'refs/remotes/origin/main',
  isHead: true,
}

const originMain: GitGraphBranchDto = {
  name: 'origin/main',
  fullName: 'refs/remotes/origin/main',
  kind: 'remote',
  tip: H1,
  committerDate: 200,
  upstream: null,
  isHead: false,
}

const feature: GitGraphBranchDto = {
  name: 'feature/x',
  fullName: 'refs/heads/feature/x',
  kind: 'local',
  tip: H2,
  committerDate: 100,
  upstream: null,
  isHead: false,
}

const branches = [main, originMain, feature]

describe('branch refname helpers', () => {
  it('validates full branch refnames', () => {
    expect(isBranchRef('refs/heads/main')).toBe(true)
    expect(isBranchRef('refs/remotes/origin/main')).toBe(true)
    expect(isBranchRef('--all')).toBe(false)
    expect(isBranchRef('refs/tags/v1')).toBe(false)
  })

  it('prefixes short names and leaves full refnames untouched', () => {
    expect(localFullName('main')).toBe('refs/heads/main')
    expect(localFullName('refs/heads/main')).toBe('refs/heads/main')
    expect(remoteFullName('origin/main')).toBe('refs/remotes/origin/main')
    expect(remoteFullName('refs/remotes/origin/main')).toBe('refs/remotes/origin/main')
  })

  it('resolves upstream full refname only for local branches with an upstream', () => {
    expect(upstreamFullName(main)).toBe('refs/remotes/origin/main')
    expect(upstreamFullName(originMain)).toBeNull()
    expect(upstreamFullName(feature)).toBeNull()
    expect(upstreamFullName({ ...feature, upstream: 'refs/heads/main' })).toBe('refs/heads/main')
  })

  it('finds the checked-out local branch by isHead before falling back to headName', () => {
    expect(headLocalBranch(branches, null)?.fullName).toBe('refs/heads/main')
    expect(
      headLocalBranch(
        branches.map((b) => ({ ...b, isHead: false })),
        'feature/x',
      )?.fullName,
    ).toBe('refs/heads/feature/x')
  })
})

describe('normalizeBranchFilter', () => {
  it('returns null for an empty or missing filter', () => {
    expect(normalizeBranchFilter(null, branches)).toBeNull()
    expect(normalizeBranchFilter({ refs: [], linkUpstream: true }, branches)).toBeNull()
  })

  it('prunes unknown refs while keeping the explicit selection only', () => {
    expect(
      normalizeBranchFilter(
        { refs: ['refs/heads/main', 'refs/heads/deleted'], linkUpstream: true },
        branches,
      ),
    ).toEqual({
      refs: ['refs/heads/main'],
      linkUpstream: true,
    })
  })

  it('keeps explicit refs intact when linking is off', () => {
    expect(
      normalizeBranchFilter({ refs: ['refs/heads/main'], linkUpstream: false }, branches),
    ).toEqual({ refs: ['refs/heads/main'], linkUpstream: false })
  })

  it('drops a filter whose branches no longer exist', () => {
    expect(
      normalizeBranchFilter({ refs: ['refs/heads/deleted'], linkUpstream: true }, branches),
    ).toBeNull()
  })

  it('keeps valid refs untouched when the branch list is not loaded yet', () => {
    expect(
      normalizeBranchFilter(
        { refs: ['refs/heads/main', '--all', 'refs/tags/v1'], linkUpstream: true },
        null,
      ),
    ).toEqual({
      refs: ['refs/heads/main'],
      linkUpstream: true,
    })
  })

  it('tolerates malformed persisted shapes', () => {
    expect(
      normalizeBranchFilter({ refs: 'main' } as unknown as GitGraphBranchFilter, branches),
    ).toBeNull()
    expect(
      normalizeBranchFilter(
        { refs: [42, 'refs/heads/main'], linkUpstream: 'yes' } as unknown as GitGraphBranchFilter,
        branches,
      ),
    ).toEqual({ refs: ['refs/heads/main'], linkUpstream: true })
  })
})

describe('effectiveBranchRefs', () => {
  it('derives linked upstreams without storing them in the filter', () => {
    expect(
      effectiveBranchRefs(
        { refs: ['refs/heads/main', 'refs/heads/feature/x'], linkUpstream: true },
        branches,
      ),
    ).toEqual(['refs/heads/main', 'refs/heads/feature/x', 'refs/remotes/origin/main'])
  })

  it('skips derived remote upstreams when remotes are hidden but keeps explicit ones', () => {
    expect(
      effectiveBranchRefs({ refs: ['refs/heads/main'], linkUpstream: true }, branches, false),
    ).toEqual(['refs/heads/main'])
    expect(
      effectiveBranchRefs(
        { refs: ['refs/heads/main', 'refs/remotes/origin/main'], linkUpstream: true },
        branches,
        false,
      ),
    ).toEqual(['refs/heads/main', 'refs/remotes/origin/main'])
    expect(
      effectiveBranchRefs(
        { refs: ['refs/remotes/origin/main'], linkUpstream: true },
        branches,
        false,
      ),
    ).toEqual(['refs/remotes/origin/main'])
  })

  it('returns an empty list when there is no filter', () => {
    expect(effectiveBranchRefs(null, branches)).toEqual([])
  })
})

describe('branchDisplayName', () => {
  it('prefers short names from the live list and strips prefixes otherwise', () => {
    expect(branchDisplayName('refs/remotes/origin/main', branches)).toBe('origin/main')
    expect(branchDisplayName('refs/heads/gone', branches)).toBe('gone')
    expect(branchDisplayName('refs/remotes/origin/gone', branches)).toBe('origin/gone')
  })
})

describe('sameBranchFilter', () => {
  it('compares refs in order and the upstream switch', () => {
    const a: GitGraphBranchFilter = { refs: ['refs/heads/main'], linkUpstream: true }
    expect(sameBranchFilter(a, { ...a, refs: [...a.refs] })).toBe(true)
    expect(sameBranchFilter(a, { ...a, linkUpstream: false })).toBe(false)
    expect(
      sameBranchFilter(a, { refs: ['refs/heads/main', 'refs/heads/x'], linkUpstream: true }),
    ).toBe(false)
    expect(sameBranchFilter(null, null)).toBe(true)
    expect(sameBranchFilter(a, null)).toBe(false)
  })
})
