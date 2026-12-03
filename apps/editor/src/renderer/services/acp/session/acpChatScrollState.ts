/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpChatScrollStateService — durable per-session scroll position for the ACP chat
 *  timeline, so reopening a session (closing its tab and resuming it from the
 *  Sessions list, or an editor restart that relaunches saved tabs) restores the
 *  place the user was reading instead of snapping to the bottom.
 *
 *  AcpChatViewStateCache remains the synchronous hot-path store ChatBody reads
 *  and writes; this service attaches to it as the persister and mirrors only the
 *  compact slice that is worth keeping (scrollTop / stuck / anchor). Row
 *  measurements, collapse overrides and inner-expansion state are deliberately
 *  NOT persisted — they are large and regenerate cheaply, while a wrong position
 *  is what the user actually notices.
 *
 *  Entries are keyed by the durable `sessionIdOnAgent` (ChatBody passes it as
 *  viewKey), so an entry survives close → resume and a full restart. Storage is
 *  WORKSPACE-scoped via PersistedStateBase: a position belongs to the
 *  conversations of that folder. Writes are suppressed until the initial load
 *  lands so a save racing cold-start hydration cannot clobber the persisted row
 *  with the freshly-mounted chat's default `{scrollTop: 0, stuck: true}`.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  ILoggerService,
  IStorageService,
  ITelemetryService,
  IWorkspaceService,
  InstantiationType,
  registerSingleton,
} from '@universe-editor/platform'
import { PersistedStateBase } from '../persistedStateBase.js'
import {
  AcpChatViewStateCache,
  type AcpChatAnchor,
  type AcpChatScrollPersister,
  type AcpChatScrollSnapshot,
} from './acpChatViewStateCache.js'

export interface IAcpChatScrollStateService extends AcpChatScrollPersister {
  readonly _serviceBrand: undefined
  initialize(): Promise<void>
  /** Synchronous read of the last saved position for one session. */
  get(sessionId: string): AcpChatScrollSnapshot | undefined
  /** Mirror one ChatBody persist into the durable store (debounced write). */
  save(sessionId: string, snapshot: AcpChatScrollSnapshot): void
  /** Drop one session's entry (explicit session deletion); close/reopen must NOT call this. */
  remove(sessionId: string): void
}

export const IAcpChatScrollStateService = createDecorator<IAcpChatScrollStateService>(
  'acpChatScrollStateService',
)

const STORAGE_KEY = 'acp.chatScrollState'
const SCHEMA_VERSION = 1
/** Plenty for the sessions a person actively reads; the oldest entries fall off. */
const MAX_ENTRIES = 100

interface PersistedScrollEntry {
  readonly scrollTop: number
  readonly stuck: boolean
  readonly anchor?: AcpChatAnchor
  readonly updatedAt: number
}

interface PersistedShape {
  readonly schemaVersion: number
  /** LRU order, oldest first — a Map's insertion order, replayed on load. */
  readonly entries: ReadonlyArray<readonly [string, PersistedScrollEntry]>
}

export class AcpChatScrollStateService
  extends PersistedStateBase<Map<string, PersistedScrollEntry>>
  implements IAcpChatScrollStateService
{
  declare readonly _serviceBrand: undefined

  /**
   * True once the initial load landed. Distinct from the base's loaded flag:
   * that one flips back to false during a workspace swap, where writes are
   * already suspended by the base and must resume afterwards without being
   * mistaken for the pre-hydration phase.
   */
  private _ready = false
  /** A save arrived before hydration; replay it once the load lands. */
  private _preReadyDirty = false

  constructor(
    @IStorageService storage: IStorageService,
    @IWorkspaceService workspace: IWorkspaceService,
    @ITelemetryService telemetry: ITelemetryService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    super(storage, workspace, telemetry, loggerService, {
      storageKey: STORAGE_KEY,
      loggerId: 'acpChatScrollState',
      loggerName: 'ACP Chat Scroll State',
      persistFailureEvent: 'acp.chat_scroll_state_persist_failed',
    })
    AcpChatViewStateCache.attachPersister(this)
    this._register({
      dispose: () => AcpChatViewStateCache.detachPersister(this),
    })
  }

  override async initialize(): Promise<void> {
    await super.initialize()
    if (this._ready) return
    this._ready = true
    if (this._preReadyDirty) {
      this._preReadyDirty = false
      this._scheduleWrite()
    }
  }

  get(sessionId: string): AcpChatScrollSnapshot | undefined {
    const entry = this._state.get(sessionId)
    if (!entry) return undefined
    return snapshotFromEntry(entry)
  }

  save(sessionId: string, snapshot: AcpChatScrollSnapshot): void {
    if (sessionId.length === 0 || !Number.isFinite(snapshot.scrollTop)) return
    const entry: PersistedScrollEntry = {
      scrollTop: Math.max(0, snapshot.scrollTop),
      stuck: snapshot.stuck,
      ...(snapshot.anchor !== undefined ? { anchor: snapshot.anchor } : {}),
      updatedAt: Date.now(),
    }
    // Delete + set refreshes the Map's insertion order → LRU eviction below.
    this._state.delete(sessionId)
    this._state.set(sessionId, entry)
    while (this._state.size > MAX_ENTRIES) {
      const oldest = this._state.keys().next()
      if (oldest.done) break
      this._state.delete(oldest.value)
    }
    if (!this._ready) {
      this._preReadyDirty = true
      return
    }
    this._scheduleWrite()
  }

  remove(sessionId: string): void {
    if (!this._state.delete(sessionId)) return
    if (!this._ready) {
      this._preReadyDirty = true
      return
    }
    this._scheduleWrite()
  }

  // -- PersistedStateBase hooks ------------------------------------------

  protected override _emptyState(): Map<string, PersistedScrollEntry> {
    return new Map()
  }

  protected override _serialize(state: Map<string, PersistedScrollEntry>): PersistedShape {
    return { schemaVersion: SCHEMA_VERSION, entries: [...state.entries()] }
  }

  protected override _deserialize(raw: unknown): Map<string, PersistedScrollEntry> | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const o = raw as PersistedShape
    if (o.schemaVersion !== SCHEMA_VERSION) {
      this._logger.warn(`ignoring ${STORAGE_KEY} with schemaVersion=${o.schemaVersion}`)
      return undefined
    }
    if (!Array.isArray(o.entries)) return undefined
    const state = new Map<string, PersistedScrollEntry>()
    for (const pair of o.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const [sessionId, entry] = pair as unknown as readonly [unknown, unknown]
      if (typeof sessionId !== 'string' || sessionId.length === 0) continue
      if (typeof entry !== 'object' || entry === null) continue
      const e = entry as PersistedScrollEntry
      if (typeof e.scrollTop !== 'number' || !Number.isFinite(e.scrollTop)) continue
      if (typeof e.stuck !== 'boolean') continue
      const anchor = e.anchor === undefined ? undefined : readAnchor(e.anchor)
      if (e.anchor !== undefined && anchor === undefined) continue
      state.delete(sessionId)
      state.set(sessionId, {
        scrollTop: Math.max(0, e.scrollTop),
        stuck: e.stuck,
        ...(anchor !== undefined ? { anchor } : {}),
        updatedAt:
          typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) ? e.updatedAt : 0,
      })
    }
    while (state.size > MAX_ENTRIES) {
      const oldest = state.keys().next()
      if (oldest.done) break
      state.delete(oldest.value)
    }
    return state
  }

  /**
   * A save that landed before hydration (the chat mounted during the cold-start
   * window) is the live value and must win over the row it raced with — the
   * base's documented contract for id-keyed entries.
   */
  protected override _mergeOnLoad(
    loaded: Map<string, PersistedScrollEntry>,
    current: Map<string, PersistedScrollEntry>,
  ): Map<string, PersistedScrollEntry> {
    const merged = new Map(loaded)
    for (const [sessionId, entry] of current) {
      merged.delete(sessionId)
      merged.set(sessionId, entry)
    }
    while (merged.size > MAX_ENTRIES) {
      const oldest = merged.keys().next()
      if (oldest.done) break
      merged.delete(oldest.value)
    }
    return merged
  }

  protected override _onStateReplaced(_state: Map<string, PersistedScrollEntry>): void {
    // No observable mirror — the cache pulls via get() on demand.
  }
}

function snapshotFromEntry(entry: PersistedScrollEntry): AcpChatScrollSnapshot {
  return entry.anchor !== undefined
    ? { scrollTop: entry.scrollTop, stuck: entry.stuck, anchor: entry.anchor }
    : { scrollTop: entry.scrollTop, stuck: entry.stuck }
}

/** Validate a persisted anchor; entries carrying a malformed one are dropped as a whole. */
function readAnchor(raw: unknown): AcpChatAnchor | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const a = raw as AcpChatAnchor
  if (typeof a.key !== 'string' || a.key.length === 0) return undefined
  if (typeof a.offset !== 'number' || !Number.isFinite(a.offset)) return undefined
  if (a.wireId !== undefined && typeof a.wireId !== 'string') return undefined
  if (
    a.index !== undefined &&
    (typeof a.index !== 'number' || !Number.isInteger(a.index) || a.index < 0)
  ) {
    return undefined
  }
  return {
    key: a.key,
    offset: Math.max(0, a.offset),
    ...(a.wireId !== undefined ? { wireId: a.wireId } : {}),
    ...(a.index !== undefined ? { index: a.index } : {}),
  }
}

registerSingleton(IAcpChatScrollStateService, AcpChatScrollStateService, InstantiationType.Delayed)
