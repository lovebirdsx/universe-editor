/*---------------------------------------------------------------------------------------------
 *  ChangesReviewEditorInput — a virtual EditorInput for one multi-file review tab
 *  (an agent session's changes, one SCM group's changes, a commit's changes or
 *  one Swarm review's files). Only the target is serialised; file contents are
 *  re-read by the editor component, so a restored tab degrades gracefully when
 *  the session/group/review is gone.
 *--------------------------------------------------------------------------------------------*/

import { EditorInput, localize, URI } from '@universe-editor/platform'
import type { ShowCommitChangesPayload } from '@universe-editor/extensions-common'
import type { SwarmComparison } from '../swarm/swarmFileContent.js'
import { ChangesReviewFocusRegistry } from './ChangesReviewFocusRegistry.js'

export type ChangesReviewTarget =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'scm'
      readonly providerId: string
      readonly rootUri: string | undefined
      readonly groupId: string
    }
  | { readonly kind: 'commit'; readonly payload: ShowCommitChangesPayload }
  | {
      readonly kind: 'swarm'
      readonly reviewId: string
      /** Explicit version comparison (the review editor's selection); null
       *  resolves the latest version against the depot base (Swarm Changes). */
      readonly comparison: SwarmComparison | null
    }

interface ISerializedChangesReview {
  readonly schema: 1
  readonly target: ChangesReviewTarget
}

/** Fingerprint of a commit's file set: the same commit opened from different
 *  scopes (whole graph vs. path-filtered) must not dedupe onto one tab. */
function commitScopeKey(payload: ShowCommitChangesPayload): string {
  const parts = [`${payload.files.length}`]
  for (const file of payload.files) parts.push(`${file.path} ${file.status}`)
  parts.push(payload.revealPath ?? '')
  return hashText(parts.join(''))
}

function hashText(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${text.length}:${hash >>> 0}`
}

function targetKey(target: ChangesReviewTarget): string {
  if (target.kind === 'session') return `session:${encodeURIComponent(target.sessionId)}`
  if (target.kind === 'commit') {
    return `commit:${encodeURIComponent(target.payload.providerId)}:${encodeURIComponent(target.payload.commitRef)}:${commitScopeKey(target.payload)}`
  }
  if (target.kind === 'swarm') {
    const c = target.comparison
    const comparison = c
      ? [
          encodeURIComponent(c.rightChange ?? ''),
          c.rightRev ?? '',
          c.rightImmutable ? 1 : 0,
          encodeURIComponent(c.leftChange ?? ''),
          c.leftVersion,
          c.leftImmutable ? 1 : 0,
        ].join(':')
      : 'latest'
    return `swarm:${encodeURIComponent(target.reviewId)}:${comparison}`
  }
  return `scm:${encodeURIComponent(target.providerId)}:${encodeURIComponent(target.rootUri ?? '')}:${encodeURIComponent(target.groupId)}`
}

export class ChangesReviewEditorInput extends EditorInput {
  static readonly TYPE_ID = 'changesReview'

  constructor(private readonly _target: ChangesReviewTarget) {
    super()
  }

  get target(): ChangesReviewTarget {
    return this._target
  }

  override get typeId(): string {
    return ChangesReviewEditorInput.TYPE_ID
  }

  override get resource(): URI {
    return URI.from({
      scheme: 'universe',
      path: `/changesReview/${encodeURIComponent(targetKey(this._target))}`,
    })
  }

  override get id(): string {
    return `changesReview:${targetKey(this._target)}`
  }

  override getName(): string {
    if (this._target.kind === 'session') {
      return localize('changesReview.title.session', 'Session Changes')
    }
    if (this._target.kind === 'commit') {
      return localize('changesReview.title.commit', 'Commit Changes')
    }
    if (this._target.kind === 'swarm') {
      return localize('changesReview.title.swarm', 'Swarm Review')
    }
    return localize('changesReview.title.scm', 'Changes')
  }

  override focus(groupId?: number): boolean {
    return ChangesReviewFocusRegistry.focus(this.id, groupId)
  }

  override serialize(): ISerializedChangesReview {
    return { schema: 1, target: this._target }
  }

  static deserialize(data: unknown): ChangesReviewEditorInput | null {
    const d = data as ISerializedChangesReview | null
    if (!d || d.schema !== 1 || !d.target) return null
    const target = d.target
    if (target.kind === 'session') {
      return typeof target.sessionId === 'string' && target.sessionId.length > 0
        ? new ChangesReviewEditorInput({ kind: 'session', sessionId: target.sessionId })
        : null
    }
    if (target.kind === 'scm') {
      if (typeof target.providerId !== 'string' || typeof target.groupId !== 'string') return null
      const rootUri = typeof target.rootUri === 'string' ? target.rootUri : undefined
      return new ChangesReviewEditorInput({
        kind: 'scm',
        providerId: target.providerId,
        rootUri,
        groupId: target.groupId,
      })
    }
    if (target.kind === 'commit') {
      const payload = target.payload
      if (
        payload === undefined ||
        payload === null ||
        typeof payload.providerId !== 'string' ||
        typeof payload.commitRef !== 'string' ||
        typeof payload.openExternalCommand !== 'string' ||
        !Array.isArray(payload.files)
      ) {
        return null
      }
      return new ChangesReviewEditorInput({ kind: 'commit', payload })
    }
    if (target.kind === 'swarm') {
      if (typeof target.reviewId !== 'string' || target.reviewId.length === 0) return null
      const c = target.comparison
      if (c === undefined || c === null) {
        return new ChangesReviewEditorInput({
          kind: 'swarm',
          reviewId: target.reviewId,
          comparison: null,
        })
      }
      if (
        typeof c.rightImmutable !== 'boolean' ||
        typeof c.leftImmutable !== 'boolean' ||
        typeof c.leftVersion !== 'number' ||
        (c.rightChange !== null && typeof c.rightChange !== 'string') ||
        (c.leftChange !== null && typeof c.leftChange !== 'string') ||
        (c.rightRev !== null && typeof c.rightRev !== 'number')
      ) {
        return null
      }
      return new ChangesReviewEditorInput({
        kind: 'swarm',
        reviewId: target.reviewId,
        comparison: {
          rightChange: c.rightChange,
          rightRev: c.rightRev,
          rightImmutable: c.rightImmutable,
          leftChange: c.leftChange,
          leftVersion: c.leftVersion,
          leftImmutable: c.leftImmutable,
        },
      })
    }
    return null
  }
}
