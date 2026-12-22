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

/** Synthetic editor target F12 returns; EditorOpenerContribution routes it to Git Graph. */
export function gitGraphCommitTargetUri(hash: string): URI {
  return URI.from({ scheme: 'universe', path: '/gitGraph', query: `commit=${hash}` })
}

export function parseGitGraphCommitTarget(uri: URI): string | undefined {
  if (uri.scheme !== 'universe' || uri.path !== '/gitGraph') return undefined
  const commit = new URLSearchParams(uri.query).get('commit')
  return commit !== null && FULL_COMMIT_HASH.test(commit) ? commit.toLowerCase() : undefined
}
