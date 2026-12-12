import {
  EditorInput,
  localize,
  toDisposable,
  URI,
  type IDisposable,
} from '@universe-editor/platform'
import {
  isShowCommitChangesPayload,
  type ShowCommitChangesPayload,
} from '@universe-editor/extensions-common'
import { DIFF_PERSIST_BUDGET_BYTES } from './DiffEditorInput.js'
import type { SwarmComparison } from '../swarm/openSwarmFileDiff.js'
import { clearReviewSnapshot, hashText } from '../changesReview/changesReviewModel.js'
import { currentWorkbenchDocumentOrUndefined } from '../windows/workbenchDocuments.js'

export type ChangesReviewNavigationDirection = 'next' | 'previous'

export interface IChangesReviewViewController {
  focus(): void
  navigate(direction: ChangesReviewNavigationDirection): boolean
}

interface ViewRegistration {
  readonly groupId: number | undefined
  readonly ownerDocument: Document | undefined
  readonly controller: IChangesReviewViewController
}

class ChangesReviewViewRegistryImpl {
  private readonly _map = new Map<string, ViewRegistration[]>()

  register(
    inputId: string,
    controller: IChangesReviewViewController,
    options: { readonly groupId: number | undefined; readonly ownerDocument: Document },
  ): IDisposable {
    const entry: ViewRegistration = {
      groupId: options.groupId,
      ownerDocument: options.ownerDocument,
      controller,
    }
    const list = this._map.get(inputId) ?? []
    list.push(entry)
    this._map.set(inputId, list)
    return toDisposable(() => {
      const current = this._map.get(inputId)
      const index = current?.indexOf(entry) ?? -1
      if (!current || index === -1) return
      current.splice(index, 1)
      if (current.length === 0) this._map.delete(inputId)
    })
  }

  focus(inputId: string, groupId?: number): boolean {
    // A request for one group must never be satisfied by the same review open
    // in another window/split; without a group id, best-effort is intended.
    const registration = this._resolve(inputId, groupId, groupId === undefined)
    if (!registration) return false
    registration.controller.focus()
    return true
  }

  /** Navigation strictly targets the invoking editor group, never a sibling split/window. */
  navigate(inputId: string, direction: ChangesReviewNavigationDirection, groupId: number): boolean {
    const registration = this._resolve(inputId, groupId, false)
    return registration ? registration.controller.navigate(direction) : false
  }

  private _resolve(
    inputId: string,
    groupId: number | undefined,
    allowFallback: boolean,
  ): ViewRegistration | undefined {
    const list = this._map.get(inputId)
    if (!list || list.length === 0) return undefined
    if (groupId !== undefined) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.groupId === groupId) return list[i]
      }
      if (!allowFallback) return undefined
    }
    const activeDocument = currentWorkbenchDocumentOrUndefined()
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.ownerDocument === activeDocument) return list[i]
    }
    return list[list.length - 1]
  }

  _resetForTests(): void {
    this._map.clear()
  }
}

export const ChangesReviewViewRegistry = new ChangesReviewViewRegistryImpl()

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
      readonly comparison: SwarmComparison | null
    }

interface ISerializedChangesReview {
  readonly schema: 1
  readonly target: ChangesReviewTarget
}

function commitScopeKey(payload: ShowCommitChangesPayload): string {
  const parts = [`${payload.files.length}`]
  for (const file of payload.files) parts.push(`${file.path}\0${file.status}`)
  parts.push(payload.revealPath ?? '', payload.rootUri ?? '')
  return hashText(parts.join('\n'))
}

function targetKey(target: ChangesReviewTarget): string {
  if (target.kind === 'session') return `session:${encodeURIComponent(target.sessionId)}`
  if (target.kind === 'commit') {
    return `commit:${encodeURIComponent(target.payload.providerId)}:${encodeURIComponent(target.payload.commitRef)}:${commitScopeKey(target.payload)}`
  }
  if (target.kind === 'swarm') {
    const c = target.comparison
    const comp = c
      ? [
          encodeURIComponent(c.rightChange ?? ''),
          c.rightRev ?? '',
          c.rightImmutable ? 1 : 0,
          encodeURIComponent(c.leftChange ?? ''),
          c.leftVersion,
          c.leftImmutable ? 1 : 0,
        ].join(':')
      : 'latest'
    return `swarm:${encodeURIComponent(target.reviewId)}:${comp}`
  }
  return `scm:${encodeURIComponent(target.providerId)}:${encodeURIComponent(target.rootUri ?? '')}:${encodeURIComponent(target.groupId)}`
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0

function parseSwarmComparison(value: unknown): SwarmComparison | null {
  if (!isRecord(value)) return null
  const { rightChange, rightRev, rightImmutable, leftChange, leftVersion, leftImmutable } = value
  if (
    typeof rightImmutable !== 'boolean' ||
    typeof leftImmutable !== 'boolean' ||
    typeof leftVersion !== 'number' ||
    (rightChange !== null && typeof rightChange !== 'string') ||
    (leftChange !== null && typeof leftChange !== 'string') ||
    (rightRev !== null && typeof rightRev !== 'number')
  ) {
    return null
  }
  return { rightChange, rightRev, rightImmutable, leftChange, leftVersion, leftImmutable }
}

/** Single runtime validator for persisted and command-supplied review targets. */
export function parseChangesReviewTarget(raw: unknown): ChangesReviewTarget | null {
  if (!isRecord(raw)) return null
  const kind = raw['kind']
  if (kind === 'session') {
    return isNonEmpty(raw['sessionId']) ? { kind: 'session', sessionId: raw['sessionId'] } : null
  }
  if (kind === 'scm') {
    const { providerId, groupId, rootUri } = raw
    if (
      !isNonEmpty(providerId) ||
      !isNonEmpty(groupId) ||
      (rootUri !== undefined && typeof rootUri !== 'string')
    ) {
      return null
    }
    return { kind: 'scm', providerId, rootUri, groupId }
  }
  if (kind === 'commit') {
    return isShowCommitChangesPayload(raw['payload'])
      ? { kind: 'commit', payload: raw['payload'] }
      : null
  }
  if (kind === 'swarm') {
    if (!isNonEmpty(raw['reviewId'])) return null
    const comp = raw['comparison']
    if (comp === undefined || comp === null) {
      return { kind: 'swarm', reviewId: raw['reviewId'], comparison: null }
    }
    const parsed = parseSwarmComparison(comp)
    return parsed ? { kind: 'swarm', reviewId: raw['reviewId'], comparison: parsed } : null
  }
  return null
}

export class ChangesReviewEditorInput extends EditorInput {
  static readonly TYPE_ID = 'changesReview'

  private readonly _id: string
  private readonly _resource: URI
  private _absorbed = false

  constructor(private readonly _target: ChangesReviewTarget) {
    super()
    const key = targetKey(_target)
    this._id = `changesReview:${key}`
    this._resource = URI.from({
      scheme: 'universe',
      path: `/changesReview/${encodeURIComponent(key)}`,
    })
  }

  get target(): ChangesReviewTarget {
    return this._target
  }

  override get typeId(): string {
    return ChangesReviewEditorInput.TYPE_ID
  }

  override get resource(): URI {
    return this._resource
  }

  override get id(): string {
    return this._id
  }

  override getName(): string {
    if (this._target.kind === 'session')
      return localize('changesReview.title.session', 'Session Changes')
    if (this._target.kind === 'commit')
      return localize('changesReview.title.commit', 'Commit Changes')
    if (this._target.kind === 'swarm') return localize('changesReview.title.swarm', 'Swarm Review')
    return localize('changesReview.title.scm', 'Changes')
  }

  override focus(groupId?: number): boolean {
    return ChangesReviewViewRegistry.focus(this._id, groupId)
  }

  override migrateFrom(other: EditorInput): void {
    if (other instanceof ChangesReviewEditorInput) other._absorbed = true
    super.migrateFrom(other)
  }

  override dispose(): void {
    if (!this._absorbed) clearReviewSnapshot(this._id)
    super.dispose()
  }

  override serialize(): ISerializedChangesReview {
    return { schema: 1, target: this._target }
  }

  override serializeForPersistence(
    maxBytes = DIFF_PERSIST_BUDGET_BYTES,
  ): ISerializedChangesReview | null {
    const serialized = this.serialize()
    return new TextEncoder().encode(JSON.stringify(serialized)).byteLength <= maxBytes
      ? serialized
      : null
  }

  static deserialize(data: unknown): ChangesReviewEditorInput | null {
    const d = data as ISerializedChangesReview | null
    if (!d || d.schema !== 1) return null
    const target = parseChangesReviewTarget(d.target)
    return target ? new ChangesReviewEditorInput(target) : null
  }
}
