/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionRestoreCoordinator — owns the bootstrap-time + workspace-swap
 *  restore protocol for the ACP session facade:
 *
 *    - persists/restores the previously-active historyId across editor launches
 *    - runs `session/list` against each known agent to surface CLI-created
 *      sessions in the sidebar
 *    - relays `session/delete` requests, with capability-aware fallback
 *
 *  Extracted from AcpSessionService so the facade stays focused on session
 *  registration + observable aggregation. The coordinator only knows the
 *  facade through three callbacks (resume / hasActive / getCwd).
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IStorageService,
  ILoggerService,
  INotificationService,
  ITelemetryService,
  IUriIdentityService,
  Severity,
  StorageScope,
  type ILogger,
} from '@universe-editor/platform'
import {
  type AgentCapabilities,
  type DeleteSessionRequest,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type SessionInfo,
} from '@agentclientprotocol/sdk'
import type { IAcpClientService, IAcpClientConnection } from '../acpClientService.js'
import type { IAcpAgentRegistry } from '../acpAgentRegistry.js'
import { ISubProjectService, PROJECT_ROOTS_KEY } from './acpSubProjectService.js'
import {
  effectiveEntryAuthority,
  isDescendantOrEqual,
  type IAcpSessionHistoryService,
  type SessionHistoryScope,
  type BulkMergeSessionInfo,
  type AcpSessionHistoryEntry,
} from './acpSessionHistory.js'
import type { IAcpSession } from './acpSession.js'

export const ACP_ACTIVE_SESSION_STORAGE_KEY = 'acp.activeSessionId'

/** Page cap for the hydrate sweep — 5 pages × default page size keeps cold-start latency bounded even on big histories. */
const HYDRATE_MAX_PAGES = 5
/** Per-agent timeout for the initialize+listSessions roundtrip. */
const HYDRATE_TIMEOUT_MS = 10_000
/** Cap on extra sub-root hydrates (configured + history-derived) beyond the workspace root. */
const MAX_SUB_ROOT_HYDRATES = 8

export interface RestoreCoordinatorCallbacks {
  /** Resume a session by its (agent-issued) sessionId — facade's `resumeSession`. */
  resumeSession(sessionId: string): Promise<IAcpSession>
  /** True if a session is currently active — facade's `activeSessionId.get() !== undefined`. */
  hasActiveSession(): boolean
  /** Current workspace cwd, used for hydrate scoping. */
  getCurrentCwd(): string | undefined
  /** Current workspace `remote-ssh` authority (undefined for local). */
  getCurrentAuthority(): string | undefined
  /**
   * Resolves once the workspace service has finished its initial hydration.
   * `requestHydrate()` awaits this before reading `getCurrentCwd()` so the
   * first sweep does not race the renderer's IPC roundtrip and end up
   * passing `cwd: null` to `session/list` (which agents treat as "no filter"
   * and return sessions across all workspaces).
   */
  whenWorkspaceReady(): Promise<void>
  /**
   * Snapshot of currently-live session ids. Used by the user-initiated
   * refresh path to protect live sessions from being pruned when an agent's
   * `session/list` response does not yet include them (e.g. a session that
   * was just created and hasn't been persisted on the agent side yet).
   */
  getLiveSessionIds(): ReadonlySet<string>
  /**
   * Current `acp.sessions.historyScope` setting. Controls both how the sweep
   * filters `session/list` (workspace/worktree pass cwd; all passes null) and
   * how strictly history merges by cwd.
   */
  getHistoryScope(): SessionHistoryScope
  /**
   * Crash-loop guard: when it resolves true (this window's renderer recently
   * died of OOM), `tryRestoreActiveSession` consumes the pending restore
   * without resuming — the user can still resume manually from the session
   * list. Absent = never skip.
   */
  shouldSkipAutoResume?(): Promise<boolean>
}

export class AcpSessionRestoreCoordinator extends Disposable {
  /**
   * Workspace-persisted sessionId of the previously-active session, captured
   * on startup and consumed by `tryRestoreActiveSession()` once. Cleared
   * after the first successful (or attempted) restore so the autorun-driven
   * persistence loop doesn't keep re-firing the lazy resume.
   */
  private _pendingRestoreSessionId: string | undefined
  /**
   * Resolves once `_loadPendingRestore()` has hydrated `_pendingRestoreSessionId`.
   * Mutable so we can re-run the restore after a workspace swap pulls in a
   * different `acp.activeSessionId` from the new bucket.
   */
  private _loadPendingRestorePromise: Promise<void> = Promise.resolve()

  /**
   * Generation token for `_hydrateHistoryFromAgents`. Workspace swaps and
   * back-to-back hydrate triggers increment this; in-flight calls capture
   * `myGen` at entry and drop their results when it no longer matches —
   * race-safe against user A→B→A flips where cwd strings would alias.
   */
  private _hydrateGen = 0
  /**
   * cwd of the last successful hydrate. `requestHydrate()` is a no-op when it
   * matches the current cwd (idempotency); workspace swaps reset this back to
   * `undefined` so the next visibility trigger re-hydrates the new bucket.
   */
  private _hydratedForCwd: string | undefined
  /**
   * In-flight hydrate promise, so concurrent `requestHydrate()` calls dedupe
   * onto the same sweep instead of spawning N agent subprocesses in parallel.
   */
  private _hydrateInFlight: Promise<void> | undefined
  /**
   * Capability snapshot per agentId, refreshed every time the hydrate sweep
   * finishes a connection's `initialize`. Read by `deleteOnAgent` to decide
   * whether to attempt `unstable_deleteSession` or fall back to local-only.
   */
  private readonly _agentCaps = new Map<string, AgentCapabilities>()

  private readonly _logger: ILogger

  constructor(
    private readonly _client: IAcpClientService,
    private readonly _registry: IAcpAgentRegistry,
    private readonly _history: IAcpSessionHistoryService,
    private readonly _storage: IStorageService,
    private readonly _notification: INotificationService,
    private readonly _telemetry: ITelemetryService,
    loggerService: ILoggerService,
    private readonly _uriIdentity: IUriIdentityService,
    private readonly _subProjects: ISubProjectService,
    private readonly _callbacks: RestoreCoordinatorCallbacks,
  ) {
    super()
    this._logger = loggerService.createLogger({
      id: 'acpSessionRestore',
      name: 'ACP Session Restore',
    })
  }

  /** Kick off bootstrap-time restore. Fire-and-forget. */
  start(): void {
    this._loadPendingRestorePromise = this._loadPendingRestore()
  }

  /**
   * Called by the facade after it has cleared its own observable state and
   * closed all live sessions on a workspace swap. We re-load the pending
   * restore id from the new bucket and reset hydrate state — the next time
   * the Sessions view becomes visible, `requestHydrate()` will re-sweep the
   * new cwd. In-flight hydrates from the old cwd are aborted via
   * `_hydrateGen`.
   */
  async onWorkspaceSwap(): Promise<void> {
    this._pendingRestoreSessionId = undefined
    this._hydratedForCwd = undefined
    this._hydrateInFlight = undefined
    this._hydrateGen++
    this._loadPendingRestorePromise = this._loadPendingRestore()
    await this._loadPendingRestorePromise
    void this.tryRestoreActiveSession()
  }

  /**
   * Lazy hydrate trigger. Wired to the Sessions view visibility autorun so the
   * `session/list` sweep — which spawns a `claude-code` subprocess inside
   * the workspace cwd — only runs when the user actually opens the Sessions
   * UI. Idempotent per cwd; concurrent calls dedupe onto the same in-flight
   * promise. Fire-and-forget by design.
   */
  requestHydrate(): Promise<void> {
    if (this._hydrateInFlight) return this._hydrateInFlight
    return this._kickHydrate(false)
  }

  /**
   * User-initiated refresh. Bypasses the `_hydratedForCwd` idempotency gate so
   * repeated clicks actually re-run `session/list` against each agent, and
   * also flips the hydrate sweep into "replace" mode so stale local entries
   * the agent no longer reports get pruned (live sessions are protected via
   * `getLiveHistoryIds`). Still shares `_hydrateInFlight` for concurrent
   * dedup — back-to-back clicks collapse onto the same sweep instead of
   * spawning N subprocesses.
   */
  refresh(): Promise<void> {
    this._hydratedForCwd = undefined
    if (this._hydrateInFlight) return this._hydrateInFlight
    return this._kickHydrate(true)
  }

  private _kickHydrate(replace: boolean): Promise<void> {
    const run = (async () => {
      await this._callbacks.whenWorkspaceReady()
      const cwd = this._callbacks.getCurrentCwd()
      if (cwd === undefined) return
      if (this._uriIdentity.arePathsEqual(this._hydratedForCwd, cwd)) return
      try {
        await this._hydrateHistoryFromAgents(cwd, this._callbacks.getCurrentAuthority(), replace)
        if (this._uriIdentity.arePathsEqual(this._callbacks.getCurrentCwd(), cwd)) {
          this._hydratedForCwd = cwd
        }
      } catch (err) {
        this._logger.warn(`hydrate failed: ${(err as Error).message}`)
      }
    })()
    this._hydrateInFlight = run.finally(() => {
      this._hydrateInFlight = undefined
    })
    return this._hydrateInFlight
  }

  async tryRestoreActiveSession(): Promise<void> {
    await this._loadPendingRestorePromise
    if (this._pendingRestoreSessionId === undefined) return
    if (this._callbacks.hasActiveSession()) {
      // User already created/switched a session — drop the pending restore so
      // the autorun-driven persist stays in sync with the live active session.
      this._pendingRestoreSessionId = undefined
      return
    }
    // History is loaded fire-and-forget at bootstrap; wait for it before
    // looking up the entry so the very first call after restart still works.
    try {
      await this._history.initialize()
    } catch {
      // best-effort
    }
    // Claim the pending id before awaiting resume so concurrent triggers
    // (e.g. autorun firing twice for visibility + active container) restore once.
    const sessionId = this._pendingRestoreSessionId
    this._pendingRestoreSessionId = undefined

    if (await this._callbacks.shouldSkipAutoResume?.()) {
      this._logger.info(
        `skipping auto-restore of session ${sessionId}: recent OOM crash in this window`,
      )
      return
    }

    try {
      await this._callbacks.resumeSession(sessionId)
    } catch (err) {
      // resumeSession owns the failure policy: a genuine session surfaces an
      // error to the user, an empty session (created but never messaged) is
      // discarded silently. Either way we only log here.
      this._logger.warn(`tryRestoreActiveSession failed: ${(err as Error).message}`)
    }
  }

  async deleteOnAgent(sessionId: string): Promise<'ok' | 'unsupported' | 'unknown' | 'error'> {
    const entry = this._history.get(sessionId)
    if (!entry) return 'unknown'
    const cachedCaps = this._agentCaps.get(entry.agentId)
    // Unknown caps are not "unsupported": the first hydrate may not have run
    // yet. Skipping the delete then would leave the agent-side transcript alive
    // and a later sweep would rebuild the row. Only a known agent that
    // advertises no delete support can short-circuit without connecting.
    if (cachedCaps !== undefined && cachedCaps.sessionCapabilities?.delete == null) {
      return 'unsupported'
    }
    const cwd = entry.cwd
    const authority = this._entryAuthority(entry)
    let conn: IAcpClientConnection | undefined
    try {
      conn = await this._client.connect(
        entry.agentId,
        cwd !== undefined
          ? { cwd, silent: true, ...(authority ? { authority } : {}) }
          : { silent: true, ...(authority ? { authority } : {}) },
      )
      const init = await withTimeout(
        conn.initializeResult,
        HYDRATE_TIMEOUT_MS,
        'ACP delete initialize',
      )
      const caps = init.agentCapabilities ?? {}
      // Refresh the snapshot: a reconnect may land on a build with different
      // capabilities, and the next delete should short-circuit correctly.
      this._agentCaps.set(entry.agentId, caps)
      if (caps.sessionCapabilities?.delete == null) return 'unsupported'
      const params: DeleteSessionRequest = { sessionId: entry.sessionIdOnAgent }
      await withTimeout(conn.conn.deleteSession(params), HYDRATE_TIMEOUT_MS, 'ACP session/delete')
      this._telemetry.publicLog('acp.session_delete_ok', { agentId: entry.agentId })
      return 'ok'
    } catch (err) {
      this._logger.warn(`deleteOnAgent failed: ${(err as Error).message}`)
      this._telemetry.publicLogError('acp.session_delete_failed', {
        agentId: entry.agentId,
        error: (err as Error).message,
      })
      return 'error'
    } finally {
      if (conn) conn.dispose()
    }
  }

  /** Surface load/restore failures via a user notification (caller decides when). */
  notifyFailure(message: string): void {
    this._notification.notify({ severity: Severity.Error, message })
  }

  private _entryAuthority(entry: AcpSessionHistoryEntry): string | undefined {
    return effectiveEntryAuthority(
      entry,
      this._callbacks.getCurrentCwd(),
      this._callbacks.getCurrentAuthority(),
      this._uriIdentity,
    )
  }

  /**
   * Resolve a session's transcript file path on demand. The path normally
   * reaches history via the hydrate sweep's `session/list` (`_meta.transcriptPath`),
   * but a session created during this window's lifetime has no transcript row
   * until the next sweep — so the reveal-in-OS action resolves it lazily here.
   * A found path is written back to history so later lookups are cache hits.
   * Returns undefined when the agent lacks `sessionCapabilities.list`, the
   * session is not listed, or the agent reports no transcript for it.
   */
  async fetchTranscriptPath(sessionId: string): Promise<string | undefined> {
    const entry = this._history.get(sessionId)
    if (!entry) return undefined
    const cached = entry.transcriptPath
    if (cached !== undefined && cached.length > 0) return cached
    const authority = this._entryAuthority(entry)
    let conn: IAcpClientConnection | undefined
    try {
      conn = await this._client.connect(
        entry.agentId,
        entry.cwd !== undefined
          ? {
              cwd: entry.cwd,
              silent: true,
              ...(authority ? { authority } : {}),
            }
          : { silent: true, ...(authority ? { authority } : {}) },
      )
      const init = await withTimeout(
        conn.initializeResult,
        HYDRATE_TIMEOUT_MS,
        'ACP transcript lookup initialize',
      )
      if (init.agentCapabilities?.sessionCapabilities?.list == null) return undefined
      let cursor: string | null | undefined
      for (let page = 0; page < HYDRATE_MAX_PAGES; page++) {
        const params: ListSessionsRequest = {
          cwd: entry.cwd ?? null,
          ...(cursor !== undefined ? { cursor } : {}),
        }
        const resp: ListSessionsResponse = await withTimeout(
          conn.conn.listSessions(params),
          HYDRATE_TIMEOUT_MS,
          'ACP transcript lookup session/list',
        )
        const hit = resp.sessions.find((s) => s.sessionId === entry.sessionIdOnAgent)
        if (hit) {
          const transcriptPath = toBulkMergeInfo(hit).transcriptPath
          if (typeof transcriptPath === 'string' && transcriptPath.length > 0) {
            this._history.setHistoryTranscriptPath(sessionId, transcriptPath)
            return transcriptPath
          }
          return undefined
        }
        cursor = resp.nextCursor ?? undefined
        if (!cursor) return undefined
      }
      return undefined
    } catch (err) {
      this._logger.warn(`fetchTranscriptPath failed for ${sessionId}: ${(err as Error).message}`)
      return undefined
    } finally {
      if (conn) conn.dispose()
    }
  }

  private async _loadPendingRestore(): Promise<void> {
    try {
      const sessionId = await this._storage.get<string>(
        ACP_ACTIVE_SESSION_STORAGE_KEY,
        StorageScope.WORKSPACE,
      )
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        this._pendingRestoreSessionId = sessionId
      }
    } catch (err) {
      this._logger.warn(`failed to read pending restore: ${(err as Error).message}`)
    }
  }

  /**
   * Per-agent: spawn a short-lived ACP connection, call `initialize` to learn
   * capabilities, and — if the agent advertises `sessionCapabilities.list` —
   * walk `session/list` to discover sessions we don't have local rows for.
   *
   * All errors are swallowed: listing failures must never break the editor's
   * createSession / resumeSession / closeSession paths. The local
   * IStorageService-backed history remains the fallback source of truth.
   *
   * Generation-token pattern (`_hydrateGen`): each call increments the
   * counter, captures `myGen`, and aborts if the counter has moved on by the
   * time the async result lands. This is race-safe against workspace
   * A→B→A flips where a naive cwd-string comparison would alias.
   */
  private async _hydrateHistoryFromAgents(
    cwd: string | undefined,
    authority: string | undefined,
    replace: boolean,
  ): Promise<void> {
    const myGen = ++this._hydrateGen
    try {
      await this._history.initialize()
    } catch {
      // best-effort — proceed even if local hydrate is empty
    }
    if (myGen !== this._hydrateGen) return
    const agentIds = this._registry.allAgentIds()
    await Promise.all(
      agentIds.map((agentId) => this._hydrateOneAgent(agentId, cwd, authority, myGen, replace)),
    )
    // Extra sub-roots: the workspace-root sweep above only surfaces sessions
    // whose cwd equals the root, so a chat started inside a configured
    // `acp.projectRoots` subdirectory — or any subdirectory we already have a
    // local history row for — would never refresh its title / prune agent-side
    // deletions. Hydrate each extra root too. Serialized (`for...of` + `await`)
    // so the concurrent agent-subprocess peak stays at `agentIds.length` rather
    // than `subRoots.length × agentIds.length`.
    //
    // `all` scope is exempt: it drops the cwd filter on `session/list`, so the
    // root sweep already reported every project's sessions and a per-sub-root
    // sweep would spawn extra agents for byte-identical results.
    if (cwd !== undefined && this._callbacks.getHistoryScope() !== 'all') {
      const configuredScopes = await this._subProjects.getHydratableConfiguredScopes()
      if (myGen !== this._hydrateGen) return
      const configured = configuredScopes.filter(
        (scope) =>
          scope.source === 'configured' && !this._uriIdentity.arePathsEqual(scope.cwd, cwd),
      )
      const seen = new Set<string>([this._subRootKey(cwd, authority)])
      for (const scope of configured) {
        seen.add(this._subRootKey(scope.cwd, scope.authority))
      }
      const derived = this._derivedSubRoots(cwd, authority, seen)
      if (derived.length > 0) {
        this._logger.debug(
          `derived ${derived.length} sub-root hydrate(s) from local history for cwd=${cwd}`,
        )
      }
      const all = [
        ...configured.map((scope) => ({ cwd: scope.cwd, authority: scope.authority })),
        ...derived,
      ]
      const capped = all.slice(0, MAX_SUB_ROOT_HYDRATES)
      const dropped = all.length - capped.length
      if (dropped > 0) {
        // Configured roots are merged first, so they only get dropped once the
        // user configured more than the cap — explicit intent being truncated,
        // not a heuristic, so that case is a warning rather than a note.
        const droppedConfigured = Math.max(0, configured.length - MAX_SUB_ROOT_HYDRATES)
        const detail =
          droppedConfigured > 0
            ? ` — ${droppedConfigured} of them configured ${PROJECT_ROOTS_KEY} entries, whose sessions will not refresh`
            : ''
        const message = `sub-root hydrate capped at ${MAX_SUB_ROOT_HYDRATES}: hydrating ${capped.length} of ${all.length} roots, dropped ${dropped}${detail}`
        if (droppedConfigured > 0) this._logger.warn(message)
        else this._logger.info(message)
      }
      for (const subRoot of capped) {
        if (myGen !== this._hydrateGen) return
        await Promise.all(
          agentIds.map((agentId) =>
            this._hydrateOneAgent(agentId, subRoot.cwd, subRoot.authority, myGen, replace, 'sweep'),
          ),
        )
      }
    }
  }

  /** Dedup key for a hydrate root: the sanctioned path identity key scoped by
   *  authority, so the same path on two hosts never collapses into one sweep. */
  private _subRootKey(cwd: string, authority: string | undefined): string {
    return `${authority ?? ''}|${this._uriIdentity.getPathComparisonKey(cwd)}`
  }

  /**
   * Extra hydrate roots derived from local history: any session whose cwd is a
   * strict descendant of `cwd` implies the user started a chat inside a
   * subdirectory the root sweep (and `acp.projectRoots`) would miss. Sibling
   * worktrees are deliberately NOT derived here — the root sweep already
   * surfaces them via the agent's own worktree expansion, and turning them into
   * per-worktree spawns would multiply subprocesses for no gain. Deduplicated
   * by comparison key against `seen` (root + configured) and sorted by
   * lastUsedAt desc so the cap drops the coldest entries.
   */
  private _derivedSubRoots(
    cwd: string,
    currentAuthority: string | undefined,
    seen: ReadonlySet<string>,
  ): readonly { cwd: string; authority: string | undefined }[] {
    const byKey = new Map<
      string,
      { cwd: string; authority: string | undefined; lastUsedAt: number }
    >()
    for (const entry of this._history.list()) {
      const entryCwd = entry.cwd
      if (entryCwd === undefined) continue
      if (this._uriIdentity.arePathsEqual(entryCwd, cwd)) continue
      if (!isDescendantOrEqual(this._uriIdentity, cwd, entryCwd)) continue
      const key = this._subRootKey(entryCwd, entry.authority ?? currentAuthority)
      if (seen.has(key)) continue
      const existing = byKey.get(key)
      if (existing === undefined || entry.lastUsedAt > existing.lastUsedAt) {
        byKey.set(key, {
          cwd: entryCwd,
          authority: entry.authority ?? currentAuthority,
          lastUsedAt: entry.lastUsedAt,
        })
      }
    }
    return Array.from(byKey.values())
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .map((sub) => ({ cwd: sub.cwd, authority: sub.authority }))
  }

  private async _hydrateOneAgent(
    agentId: string,
    cwd: string | undefined,
    authority: string | undefined,
    myGen: number,
    replace: boolean,
    pruneDomain: 'scope' | 'sweep' = 'scope',
  ): Promise<void> {
    let conn: IAcpClientConnection | undefined
    try {
      conn = await this._client.connect(
        agentId,
        cwd !== undefined
          ? { cwd, silent: true, ...(authority ? { authority } : {}) }
          : { silent: true, ...(authority ? { authority } : {}) },
      )
      if (myGen !== this._hydrateGen) return
      const init = await withTimeout(
        conn.initializeResult,
        HYDRATE_TIMEOUT_MS,
        'ACP hydrate initialize',
      )
      if (myGen !== this._hydrateGen) return
      this._agentCaps.set(agentId, init.agentCapabilities ?? {})
      const listCap = init.agentCapabilities?.sessionCapabilities?.list
      if (listCap == null) return
      const scope = this._callbacks.getHistoryScope()
      // `all` scope drops the cwd filter so the agent reports sessions from
      // every project; workspace/worktree keep the current cwd. Each agent
      // expands that cwd to its sibling git worktrees itself (Claude via the
      // SDK's includeWorktrees default, codex via `git worktree list`), so the
      // `worktree` scope surfaces sessions from every worktree of the repo.
      const listCwd = scope === 'all' ? null : (cwd ?? null)
      const collected: SessionInfo[] = []
      let cursor: string | null | undefined
      for (let page = 0; page < HYDRATE_MAX_PAGES; page++) {
        const params: ListSessionsRequest = {
          cwd: listCwd,
          ...(cursor !== undefined ? { cursor } : {}),
        }
        const resp: ListSessionsResponse = await withTimeout(
          conn.conn.listSessions(params),
          HYDRATE_TIMEOUT_MS,
          'ACP session/list',
        )
        if (myGen !== this._hydrateGen) return
        collected.push(...resp.sessions)
        cursor = resp.nextCursor ?? undefined
        if (!cursor) break
      }
      if (myGen !== this._hydrateGen) return
      const merged = collected.map(toBulkMergeInfo)
      // In replace mode we still call into history even when the agent
      // returned 0 sessions — that's a valid "the agent has nothing for this
      // workspace" signal and stale local rows should be pruned. In merge
      // mode we skip the empty case to avoid a wasted write+publish.
      if (replace) {
        this._history.replaceAgentEntries(
          agentId,
          merged,
          cwd,
          authority,
          this._callbacks.getLiveSessionIds(),
          scope,
          pruneDomain,
        )
      } else if (merged.length > 0) {
        this._history.bulkMergeFromAgent(agentId, merged, cwd, authority, scope)
      }
      this._logger.info(
        `hydrated ${merged.length} sessions from ${agentId} for cwd=${cwd} scope=${scope}`,
      )
      this._telemetry.publicLog('acp.session_hydrate_ok', {
        agentId,
        count: collected.length,
      })
    } catch (err) {
      this._logger.warn(`hydrate failed for ${agentId}: ${(err as Error).message}`)
      this._telemetry.publicLogError('acp.session_hydrate_failed', {
        agentId,
        error: (err as Error).message,
      })
    } finally {
      if (conn) conn.dispose()
    }
  }
}

/**
 * Map a protocol `SessionInfo` to the history layer's `BulkMergeSessionInfo`,
 * lifting the agent's `_meta.gitBranch` (our fork sets this from the SDK's
 * end-of-session git branch) and `_meta.transcriptPath` (the session's JSONL
 * transcript file path) into first-class fields.
 */
function toBulkMergeInfo(info: SessionInfo): BulkMergeSessionInfo {
  const meta = info._meta as { gitBranch?: unknown; transcriptPath?: unknown } | null | undefined
  const branch = typeof meta?.gitBranch === 'string' ? meta.gitBranch : undefined
  const transcriptPath = typeof meta?.transcriptPath === 'string' ? meta.transcriptPath : undefined
  return {
    sessionId: info.sessionId,
    cwd: info.cwd ?? null,
    title: info.title ?? null,
    updatedAt: info.updatedAt ?? null,
    ...(branch !== undefined ? { branch } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}
