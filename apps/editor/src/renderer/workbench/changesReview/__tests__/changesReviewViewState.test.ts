import { afterEach, describe, expect, it } from 'vitest'
import {
  CHANGES_REVIEW_VIEW_STATE_LIMIT,
  _resetChangesReviewViewStateForTests,
  expandedGapsFor,
  getChangesReviewViewState,
  saveChangesReviewViewState,
  withExpandedGaps,
  type ChangesReviewViewSnapshot,
} from '../changesReviewViewState.js'

/** The collapsed-files set doubles as an identity tag: an evicted entry reads back empty. */
function snapshot(tag: string): ChangesReviewViewSnapshot {
  return { expandAll: false, collapsedFiles: new Set([tag]), expandedGaps: new Map() }
}

function retainedTag(reviewId: string): string | undefined {
  return [...getChangesReviewViewState(reviewId).collapsedFiles][0]
}

afterEach(() => {
  _resetChangesReviewViewStateForTests()
})

describe('changesReviewViewState', () => {
  it('keeps only the most recently used snapshots, counting reads as use', () => {
    for (let i = 0; i < CHANGES_REVIEW_VIEW_STATE_LIMIT; i++) {
      saveChangesReviewViewState(`r${i}`, snapshot(`tag-${i}`))
    }
    // Reading r0 marks it recently used, so the overflow evicts r1 instead.
    expect(retainedTag('r0')).toBe('tag-0')
    saveChangesReviewViewState('overflow', snapshot('tag-overflow'))

    expect(retainedTag('r0')).toBe('tag-0')
    expect(retainedTag('r1')).toBeUndefined()
    expect(retainedTag('overflow')).toBe('tag-overflow')
  })

  it('ignores expanded gap ids saved under a different diff revision', () => {
    const withGaps = withExpandedGaps(snapshot('t'), 'file', 3, new Set(['g:1:1:5']))
    expect([...expandedGapsFor(withGaps, 'file', 3)]).toEqual(['g:1:1:5'])
    expect(expandedGapsFor(withGaps, 'file', 4).size).toBe(0)
  })
})
