import { describe, expect, it } from 'vitest'
import {
  changedScmEntryKeys,
  createConcurrencyLimiter,
  isNewFileStatus,
  isReviewableResource,
  isReviewableScmGroup,
  reviewStatusOf,
} from '../scmReviewSource.js'

describe('reviewStatusOf', () => {
  it('maps git porcelain letters', () => {
    expect(reviewStatusOf('M')).toBe('modified')
    expect(reviewStatusOf('A')).toBe('added')
    expect(reviewStatusOf('D')).toBe('deleted')
    expect(reviewStatusOf('R')).toBe('renamed')
    expect(reviewStatusOf('C')).toBe('copied')
    expect(reviewStatusOf('U')).toBe('conflicted')
    expect(reviewStatusOf('?')).toBe('untracked')
  })

  it('falls back to modified for unknown or missing context values', () => {
    expect(reviewStatusOf('opened')).toBe('modified')
    expect(reviewStatusOf(undefined)).toBe('modified')
  })
})

describe('scm review rules', () => {
  it('reviews git working-tree and perforce pending changelists only', () => {
    expect(isReviewableScmGroup('git', 'workingTree')).toBe(true)
    expect(isReviewableScmGroup('perforce', 'workingTree')).toBe(true)
    expect(isReviewableScmGroup('perforce', 'default')).toBe(true)
    expect(isReviewableScmGroup('perforce', 'cl:1234')).toBe(true)
    expect(isReviewableScmGroup('git', 'default')).toBe(false)
    expect(isReviewableScmGroup('git', 'cl:1234')).toBe(false)
    expect(isReviewableScmGroup('git', 'index')).toBe(false)
    expect(isReviewableScmGroup('perforce', 'shelved:1234')).toBe(false)
    expect(isReviewableScmGroup('perforce', 'resolve')).toBe(false)
  })

  it('treats added and untracked files as new', () => {
    expect(isNewFileStatus('added')).toBe(true)
    expect(isNewFileStatus('untracked')).toBe(true)
    expect(isNewFileStatus('modified')).toBe(false)
  })

  it('skips resources without a host file', () => {
    expect(isReviewableResource({ resourceUri: 'X:/a.ts' })).toBe(true)
    expect(isReviewableResource({ resourceUri: '//depot/a.ts', noHostFile: true })).toBe(false)
  })
})

describe('changedScmEntryKeys', () => {
  it('hydrates new and status-changed entries only', () => {
    const previous = new Map([
      ['a', 'modified' as const],
      ['b', 'modified' as const],
    ])
    const changed = changedScmEntryKeys(previous, [
      { key: 'a', status: 'modified' },
      { key: 'b', status: 'deleted' },
      { key: 'c', status: 'added' },
    ])
    expect([...changed].sort()).toEqual(['b', 'c'])
  })
})

describe('createConcurrencyLimiter', () => {
  it('never runs more than the limit at once', async () => {
    const run = createConcurrencyLimiter(2)
    let active = 0
    let peak = 0
    const tasks = Array.from({ length: 6 }, () =>
      run(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active--
      }),
    )
    await Promise.all(tasks)
    expect(peak).toBe(2)
    expect(active).toBe(0)
  })
})
