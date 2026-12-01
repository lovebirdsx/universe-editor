/*---------------------------------------------------------------------------------------------
 *  Review plumbing shared by the SCM, commit and Swarm sources: status letters,
 *  reviewable groups, refresh diffing and the provider content command. Pure
 *  (no React / no SCM service), so the rules are unit-tested directly.
 *--------------------------------------------------------------------------------------------*/

import type { ISourceControlResourceStateDto } from '@universe-editor/extensions-common'
import type { ReviewStatus } from './reviewTypes.js'

export { createConcurrencyLimiter } from '../../services/scm/concurrencyLimiter.js'

/**
 * The wire DTO carries no status field; providers encode it in `contextValue`
 * (git uses the porcelain letter). Unknown values fall back to `modified` — the
 * block still renders, it just loses the precise badge.
 */
const STATUS_BY_CONTEXT_VALUE: Readonly<Record<string, ReviewStatus>> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  U: 'conflicted',
  '?': 'untracked',
}

export function reviewStatusOf(contextValue: string | undefined): ReviewStatus {
  return (contextValue && STATUS_BY_CONTEXT_VALUE[contextValue]) || 'modified'
}

/** Both revision texts the provider's content command returns for one file. */
export interface CommitFileDiffContent {
  readonly original: string
  readonly modified: string
}

/** Provider command returning both revision texts of one changed file. */
export function commitFileContentCommand(providerId: string): string {
  return `${providerId}-graph.getFileDiffContent`
}

/**
 * Groups whose working-tree files can be reviewed as a continuous diff: git's
 * un-staged `workingTree`, plus Perforce's pending changelists (`default` and
 * numbered `cl:<n>`). Shelved and resolve groups are excluded — their files are
 * not on local disk to diff against the have-revision baseline.
 */
export function isReviewableScmGroup(providerId: string, groupId: string): boolean {
  if (groupId === 'workingTree') return true
  return providerId === 'perforce' && (groupId === 'default' || groupId.startsWith('cl:'))
}

export function isNewFileStatus(status: ReviewStatus): boolean {
  return status === 'added' || status === 'untracked'
}

export interface ScmReviewKeyStatus {
  readonly key: string
  readonly status: ReviewStatus
}

/**
 * Keys whose content must be (re)hydrated: brand-new resources or resources whose
 * status changed. Unchanged rows keep their previous baseline/diff, so an SCM
 * refresh that only re-pushes the same resources costs no extra `git show`.
 */
export function changedScmEntryKeys(
  previous: ReadonlyMap<string, ReviewStatus>,
  next: readonly ScmReviewKeyStatus[],
): ReadonlySet<string> {
  const changed = new Set<string>()
  for (const entry of next) {
    if (previous.get(entry.key) !== entry.status) changed.add(entry.key)
  }
  return changed
}

/** Resources without a host file (depot-only rows) cannot be read or diffed. */
export function isReviewableResource(resource: ISourceControlResourceStateDto): boolean {
  return resource.noHostFile !== true && resource.resourceUri.length > 0
}
