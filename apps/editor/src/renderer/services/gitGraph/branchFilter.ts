/*---------------------------------------------------------------------------------------------
 *  Pure helpers for the Git Graph branch filter: explicit selection validation,
 *  upstream derivation, pruning of deleted branches and display names. Kept free
 *  of React/DI so the editor and the filter popover share one definition of
 *  "which refs are effective".
 *--------------------------------------------------------------------------------------------*/

import type { GitGraphBranchDto } from '@universe-editor/extensions-common'
import type { GitGraphBranchFilter } from './gitGraphViewState.js'

const BRANCH_REF = /^refs\/(?:heads|remotes)\/\S+$/

/** True for a full local or remote-tracking branch refname accepted by git. */
export function isBranchRef(ref: string): boolean {
  return BRANCH_REF.test(ref)
}

/** Local branch full refname for a short name such as `main`. */
export function localFullName(shortName: string): string {
  return shortName.startsWith('refs/heads/') ? shortName : `refs/heads/${shortName}`
}

/** Remote-tracking refname for a short upstream name such as `origin/main`. */
export function remoteFullName(shortName: string): string {
  return shortName.startsWith('refs/remotes/') ? shortName : `refs/remotes/${shortName}`
}

/** The upstream ref of a local branch, or null when the branch has none. */
export function upstreamFullName(branch: GitGraphBranchDto): string | null {
  if (branch.kind !== 'local' || !branch.upstream) return null
  return isBranchRef(branch.upstream) ? branch.upstream : remoteFullName(branch.upstream)
}

/** The local branch currently checked out in HEAD, preferring the live list flag. */
export function headLocalBranch(
  branches: readonly GitGraphBranchDto[],
  headName: string | null,
): GitGraphBranchDto | undefined {
  return (
    branches.find((branch) => branch.kind === 'local' && branch.isHead) ??
    (headName === null
      ? undefined
      : branches.find((branch) => branch.kind === 'local' && branch.name === headName))
  )
}

/**
 * Validate a filter and prune refs that no longer exist. `refs` holds the
 * explicitly checked branches only; upstreams implied by `linkUpstream` are
 * derived at query time by {@link effectiveBranchRefs}. `branches === null`
 * means the branch list is not known yet, in which case only the refname
 * format is checked.
 */
export function normalizeBranchFilter(
  filter: GitGraphBranchFilter | null,
  branches: readonly GitGraphBranchDto[] | null,
): GitGraphBranchFilter | null {
  if (!filter || !Array.isArray(filter.refs)) return null
  const linkUpstream = typeof filter.linkUpstream === 'boolean' ? filter.linkUpstream : true
  const known = branches === null ? null : new Set(branches.map((branch) => branch.fullName))
  const refs: string[] = []
  const seen = new Set<string>()
  for (const ref of filter.refs) {
    if (typeof ref !== 'string' || !isBranchRef(ref)) continue
    if (known !== null && !known.has(ref)) continue
    if (seen.has(ref)) continue
    seen.add(ref)
    refs.push(ref)
  }
  if (refs.length === 0) return null
  return { refs, linkUpstream }
}

/**
 * Full refnames passed to `git log` for a filter (empty = all branches):
 * explicit selections plus, when linking is on, each selected local branch's
 * upstream. Derived remote upstreams are skipped while remote branches are
 * hidden; explicitly selected remote branches are still honored.
 */
export function effectiveBranchRefs(
  filter: GitGraphBranchFilter | null,
  branches: readonly GitGraphBranchDto[] | null,
  includeRemotes = true,
): string[] {
  const normalized = normalizeBranchFilter(filter, branches)
  if (!normalized) return []
  const refs = [...normalized.refs]
  if (!normalized.linkUpstream || branches === null) return refs
  const known = new Map(branches.map((branch) => [branch.fullName, branch]))
  const present = new Set(refs)
  for (const ref of normalized.refs) {
    const branch = known.get(ref)
    if (!branch || branch.kind !== 'local') continue
    const upstream = upstreamFullName(branch)
    if (!upstream || present.has(upstream) || !known.has(upstream)) continue
    if (!includeRemotes && upstream.startsWith('refs/remotes/')) continue
    present.add(upstream)
    refs.push(upstream)
  }
  return refs
}

/** Short display name for a ref, preferring the live branch list. */
export function branchDisplayName(ref: string, branches: readonly GitGraphBranchDto[]): string {
  const found = branches.find((b) => b.fullName === ref)
  if (found) return found.name
  return ref.replace(/^refs\/(?:heads|remotes)\//, '')
}

export function sameBranchFilter(
  a: GitGraphBranchFilter | null,
  b: GitGraphBranchFilter | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.linkUpstream === b.linkUpstream &&
    a.refs.length === b.refs.length &&
    a.refs.every((ref, i) => ref === b.refs[i])
  )
}
