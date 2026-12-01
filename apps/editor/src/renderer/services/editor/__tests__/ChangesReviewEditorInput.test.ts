import { describe, expect, it } from 'vitest'
import { ChangesReviewEditorInput } from '../ChangesReviewEditorInput.js'

describe('ChangesReviewEditorInput', () => {
  it('gives each review target its own stable id', () => {
    const session = new ChangesReviewEditorInput({ kind: 'session', sessionId: 's-1' })
    const scm = new ChangesReviewEditorInput({
      kind: 'scm',
      providerId: 'git',
      rootUri: 'X:/repo',
      groupId: 'workingTree',
    })
    const otherGroup = new ChangesReviewEditorInput({
      kind: 'scm',
      providerId: 'git',
      rootUri: 'X:/repo',
      groupId: 'index',
    })

    expect(session.id).toBe('changesReview:session:s-1')
    expect(session.id).toBe(new ChangesReviewEditorInput({ kind: 'session', sessionId: 's-1' }).id)
    expect(scm.id).not.toBe(otherGroup.id)
    expect(scm.resource.scheme).toBe('universe')
  })

  it('round-trips session and scm targets through serialization', () => {
    const session = new ChangesReviewEditorInput({ kind: 'session', sessionId: 's-2' })
    expect(ChangesReviewEditorInput.deserialize(session.serialize())?.id).toBe(session.id)

    const scm = new ChangesReviewEditorInput({
      kind: 'scm',
      providerId: 'git',
      rootUri: undefined,
      groupId: 'workingTree',
    })
    expect(ChangesReviewEditorInput.deserialize(scm.serialize())?.id).toBe(scm.id)
  })

  it('round-trips a commit target and keeps its identity stable per commit', () => {
    const commit = new ChangesReviewEditorInput({
      kind: 'commit',
      payload: {
        providerId: 'git',
        title: 'a1b2c3d fix crash',
        commitRef: 'a1b2c3d',
        openExternalCommand: 'git-graph.openFileDiff',
        files: [],
      },
    })
    expect(commit.id.startsWith('changesReview:commit:git:a1b2c3d:')).toBe(true)
    const restored = ChangesReviewEditorInput.deserialize(commit.serialize())
    expect(restored?.id).toBe(commit.id)
    expect(restored?.getName()).toBe(commit.getName())
  })

  it('gives the same commit different ids for different review scopes', () => {
    const makeInput = (paths: readonly string[]) =>
      new ChangesReviewEditorInput({
        kind: 'commit',
        payload: {
          providerId: 'perforce',
          title: 'Changelist 100',
          commitRef: '100',
          openExternalCommand: 'perforce-graph.openFileDiff',
          files: paths.map((path) => ({
            path,
            oldPath: null,
            status: 'M',
            resourcePath: `X:/ws/${path}`,
            args: {},
          })),
        },
      })
    // Whole-graph vs. path-filtered views of one CL must not dedupe together.
    expect(makeInput(['a.ts', 'b.ts']).id).not.toBe(makeInput(['a.ts']).id)
    // Same scope re-opened → identical id (dedup still works).
    expect(makeInput(['a.ts', 'b.ts']).id).toBe(makeInput(['a.ts', 'b.ts']).id)
  })

  it('round-trips a swarm target with and without an explicit comparison', () => {
    const latest = new ChangesReviewEditorInput({
      kind: 'swarm',
      reviewId: '42',
      comparison: null,
    })
    expect(latest.id).toBe('changesReview:swarm:42:latest')
    expect(ChangesReviewEditorInput.deserialize(latest.serialize())?.id).toBe(latest.id)

    const explicit = new ChangesReviewEditorInput({
      kind: 'swarm',
      reviewId: '42',
      comparison: {
        rightChange: '900',
        rightRev: 3,
        rightImmutable: false,
        leftChange: null,
        leftVersion: 0,
        leftImmutable: false,
      },
    })
    const restored = ChangesReviewEditorInput.deserialize(explicit.serialize())
    expect(restored?.id).toBe(explicit.id)
    expect(restored?.getName()).toBe(explicit.getName())
  })

  it('rejects malformed serialized data', () => {
    expect(ChangesReviewEditorInput.deserialize(null)).toBeNull()
    expect(ChangesReviewEditorInput.deserialize({})).toBeNull()
    expect(ChangesReviewEditorInput.deserialize({ schema: 2, target: {} })).toBeNull()
    expect(
      ChangesReviewEditorInput.deserialize({
        schema: 1,
        target: { kind: 'session', sessionId: '' },
      }),
    ).toBeNull()
    expect(
      ChangesReviewEditorInput.deserialize({ schema: 1, target: { kind: 'other' } }),
    ).toBeNull()
    expect(
      ChangesReviewEditorInput.deserialize({
        schema: 1,
        target: { kind: 'commit', payload: { providerId: 'git' } },
      }),
    ).toBeNull()
    expect(
      ChangesReviewEditorInput.deserialize({
        schema: 1,
        target: { kind: 'swarm', reviewId: '' },
      }),
    ).toBeNull()
    expect(
      ChangesReviewEditorInput.deserialize({
        schema: 1,
        target: { kind: 'swarm', reviewId: '1', comparison: { rightImmutable: 'no' } },
      }),
    ).toBeNull()
  })
})
