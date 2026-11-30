/*---------------------------------------------------------------------------------------------
 *  ChangesReviewEditorInput — a virtual EditorInput for one multi-file review tab
 *  (an agent session's changes or one SCM group's changes). Only the target is
 *  serialised; file contents are re-read by the editor component, so a restored
 *  tab degrades gracefully when the session/group is gone.
 *--------------------------------------------------------------------------------------------*/

import { EditorInput, localize, URI } from '@universe-editor/platform'
import type { ShowCommitChangesPayload } from '@universe-editor/extensions-common'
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

interface ISerializedChangesReview {
  readonly schema: 1
  readonly target: ChangesReviewTarget
}

function targetKey(target: ChangesReviewTarget): string {
  if (target.kind === 'session') return `session:${encodeURIComponent(target.sessionId)}`
  if (target.kind === 'commit') {
    return `commit:${encodeURIComponent(target.payload.providerId)}:${encodeURIComponent(target.payload.commitRef)}`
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
    return null
  }
}
