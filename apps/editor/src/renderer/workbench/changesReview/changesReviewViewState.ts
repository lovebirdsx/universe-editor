/*---------------------------------------------------------------------------------------------
 *  ChangesReviewViewState — per-review-tab UI state (regions expand-all, per-file
 *  collapse, expanded gaps) kept outside React so switching tabs away and back
 *  restores it. In-memory only: the snapshot is tiny and purely presentational.
 *  Gap ids are bound to the diff revision they were computed from, so a stale
 *  set from a previous revision is ignored rather than mis-expanded.
 *--------------------------------------------------------------------------------------------*/

export interface ExpandedGapsEntry {
  readonly revision: number
  readonly ids: ReadonlySet<string>
}

export interface ChangesReviewViewSnapshot {
  /** Every unchanged-region gap is expanded (the header's expand-all toggle). */
  readonly expandAll: boolean
  /** File keys whose section is collapsed via the file header chevron. */
  readonly collapsedFiles: ReadonlySet<string>
  /** Expanded gap ids per file key. */
  readonly expandedGaps: ReadonlyMap<string, ExpandedGapsEntry>
}

const EMPTY_GAP_IDS: ReadonlySet<string> = new Set()

/** Bounded so closed tabs cannot accumulate; iteration order doubles as the LRU order. */
export const CHANGES_REVIEW_VIEW_STATE_LIMIT = 50

const snapshots = new Map<string, ChangesReviewViewSnapshot>()

function touch(reviewId: string, snapshot: ChangesReviewViewSnapshot): void {
  snapshots.delete(reviewId)
  snapshots.set(reviewId, snapshot)
  if (snapshots.size > CHANGES_REVIEW_VIEW_STATE_LIMIT) {
    const oldest = snapshots.keys().next()
    if (!oldest.done) snapshots.delete(oldest.value)
  }
}

export function getChangesReviewViewState(reviewId: string): ChangesReviewViewSnapshot {
  const existing = snapshots.get(reviewId)
  if (!existing) {
    return { expandAll: false, collapsedFiles: new Set(), expandedGaps: new Map() }
  }
  touch(reviewId, existing)
  return existing
}

export function saveChangesReviewViewState(
  reviewId: string,
  snapshot: ChangesReviewViewSnapshot,
): void {
  touch(reviewId, snapshot)
}

/** Gap ids to render expanded for one file; a revision change invalidates them. */
export function expandedGapsFor(
  snapshot: ChangesReviewViewSnapshot,
  fileKey: string,
  revision: number,
): ReadonlySet<string> {
  const entry = snapshot.expandedGaps.get(fileKey)
  return entry?.revision === revision ? entry.ids : EMPTY_GAP_IDS
}

export function withExpandedGaps(
  snapshot: ChangesReviewViewSnapshot,
  fileKey: string,
  revision: number,
  ids: ReadonlySet<string>,
): ChangesReviewViewSnapshot {
  const expandedGaps = new Map(snapshot.expandedGaps)
  if (ids.size === 0) expandedGaps.delete(fileKey)
  else expandedGaps.set(fileKey, { revision, ids })
  return { ...snapshot, expandedGaps }
}

export function _resetChangesReviewViewStateForTests(): void {
  snapshots.clear()
}
