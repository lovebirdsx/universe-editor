/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Recognition of git commit hashes written in backticks (e.g. `f66a21592`).
 *--------------------------------------------------------------------------------------------*/

import { URI } from '@universe-editor/platform'

const COMMIT_HASH_REF = /^[0-9a-fA-F]{7,40}$/
const FULL_COMMIT_HASH = /^[0-9a-f]{40}$/i

/** Returns the normalized (lower-case) hash, or undefined when the text is not a hash. */
export function parseCommitHashReference(text: string): string | undefined {
  const trimmed = text.trim()
  return COMMIT_HASH_REF.test(trimmed) ? trimmed.toLowerCase() : undefined
}

export interface GitGraphCommitTarget {
  readonly hash: string
  readonly repoRoot?: string
}

/** Synthetic editor target F12 returns; EditorOpenerContribution routes it to Git Graph. */
export function gitGraphCommitTargetUri(hash: string, repoRoot?: string): URI {
  const query = new URLSearchParams({ commit: hash })
  if (repoRoot !== undefined) query.set('repo', repoRoot)
  return URI.from({ scheme: 'universe', path: '/gitGraph', query: query.toString() })
}

export function parseGitGraphCommitTarget(uri: URI): GitGraphCommitTarget | undefined {
  if (uri.scheme !== 'universe' || uri.path !== '/gitGraph') return undefined
  const params = new URLSearchParams(uri.query)
  const commit = params.get('commit')
  if (commit === null || !FULL_COMMIT_HASH.test(commit)) return undefined
  const repo = params.get('repo')
  return repo ? { hash: commit.toLowerCase(), repoRoot: repo } : { hash: commit.toLowerCase() }
}
