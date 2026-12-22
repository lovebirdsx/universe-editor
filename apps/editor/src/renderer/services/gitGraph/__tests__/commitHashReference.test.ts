/*---------------------------------------------------------------------------------------------
 *  Tests for commit hash recognition and the synthetic Git Graph target URI.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { URI } from '@universe-editor/platform'
import {
  gitGraphCommitTargetUri,
  parseCommitHashReference,
  parseGitGraphCommitTarget,
} from '../commitHashReference.js'

const HASH = 'a'.repeat(40)

describe('parseCommitHashReference', () => {
  it('accepts 7-40 hex digits and normalizes case', () => {
    expect(parseCommitHashReference('f66a21592')).toBe('f66a21592')
    expect(parseCommitHashReference('  F66A215  ')).toBe('f66a215')
    expect(parseCommitHashReference('A'.repeat(40))).toBe('a'.repeat(40))
  })

  it('rejects wrong lengths, separators and non-hex characters', () => {
    expect(parseCommitHashReference('f66a21')).toBeUndefined()
    expect(parseCommitHashReference('f'.repeat(41))).toBeUndefined()
    expect(parseCommitHashReference('f66a2159z')).toBeUndefined()
    expect(parseCommitHashReference('f66a 2159')).toBeUndefined()
    expect(parseCommitHashReference('')).toBeUndefined()
  })
})

describe('Git Graph commit target URIs', () => {
  it('round-trips a full hash through the synthetic universe URI', () => {
    expect(parseGitGraphCommitTarget(gitGraphCommitTargetUri(HASH))).toEqual({ hash: HASH })
    expect(parseGitGraphCommitTarget(gitGraphCommitTargetUri(HASH.toUpperCase()))).toEqual({
      hash: HASH,
    })
    expect(parseGitGraphCommitTarget(gitGraphCommitTargetUri(HASH, '/repo/sub'))).toEqual({
      hash: HASH,
      repoRoot: '/repo/sub',
    })
  })

  it('rejects other resources and short hashes', () => {
    expect(parseGitGraphCommitTarget(URI.file('/repo/a.md'))).toBeUndefined()
    expect(parseGitGraphCommitTarget(gitGraphCommitTargetUri('abc1234'))).toBeUndefined()
    expect(
      parseGitGraphCommitTarget(
        URI.from({ scheme: 'universe', path: '/other', query: `commit=${HASH}` }),
      ),
    ).toBeUndefined()
  })
})
