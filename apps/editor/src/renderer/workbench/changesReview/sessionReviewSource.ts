/*---------------------------------------------------------------------------------------------
 *  Session-change → review-file mapping. Pure: the tracker already carries both
 *  full texts, so this only translates statuses/badges and leaves the diff to be
 *  computed lazily by the review hook.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import type { SessionFileChange } from '../../services/acp/session/sessionChangeTracker.js'
import type { ReviewBadge, ReviewFile, ReviewStatus } from './reviewTypes.js'

function dirname(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index === -1 ? '' : path.slice(0, index)
}

function statusOf(change: SessionFileChange): ReviewStatus {
  // `degraded` means the change is known but its baseline/texts were downgraded;
  // it is still shown as a modification, with a badge explaining the downgrade.
  return change.status === 'degraded' ? 'modified' : change.status
}

export function toSessionReviewFile(change: SessionFileChange, key?: string): ReviewFile {
  const badges: ReviewBadge[] = []
  if (change.origin === 'watched') badges.push('inferred')
  if (change.status === 'degraded') badges.push('degraded')
  if (change.baselineSource === 'none') badges.push('baseline-unavailable')

  const unavailable = !change.hasTexts
  return {
    key: key ?? change.path,
    path: change.path,
    displayPath: change.path,
    dir: dirname(change.path),
    uri: change.uri,
    status: statusOf(change),
    badges,
    state: unavailable ? 'unavailable' : 'ready',
    detail: unavailable
      ? localize('changesReview.unavailable', 'Contents are not available.')
      : undefined,
    baseline: change.baseline,
    current: change.current,
    diff: undefined,
    refreshing: false,
    revision: 0,
    target: { kind: 'session', change },
  }
}

export function toSessionReviewFiles(
  changes: readonly SessionFileChange[],
  keyOf: (change: SessionFileChange) => string,
): ReviewFile[] {
  return changes.map((change) => toSessionReviewFile(change, keyOf(change)))
}
