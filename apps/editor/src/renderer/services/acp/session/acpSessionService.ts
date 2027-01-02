/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionService — facade for the multi-session ACP layer.
 *
 *  Responsibilities (everything else is delegated):
 *    - register / lookup of live `AcpSession` instances by local id / agent
 *      session id / history id
 *    - observable aggregation: `sessions`, `activeSessionId`, `activeSession`
 *    - IAcpClientNotificationSink dispatch (route session/update + auto-approve
 *      or surface a permission card)
 *    - workspace-swap orchestration (suspend persist → clear state → close
 *      live sessions → hand off to coordinator)
 *
 *  Session creation/resume specifics live on the session itself; restore /
 *  hydrate / delete-on-agent live on the AcpSessionRestoreCoordinator.
 *--------------------------------------------------------------------------------------------*/

import {
  autorun,
  createDecorator,
  ConfigurationTarget,
  Disposable,
  Emitter,
  generateUuid,
  IConfigurationService,
  IFileService,
  ILoggerService,
  INotificationService,
  IStorageService,
  ITelemetryService,
  IUriIdentityService,
  IWindowsService,
  IWorkspaceService,
  IWorkspaceTrustManagementService,
  REMOTE_SCHEME,
  Severity,
  StorageScope,
  localize,
  observableValue,
  URI,
  type ILogger,
  type IObservable,
  type ISettableObservable,
  type Event,
} from '@universe-editor/platform'
import {
  type CompleteElicitationNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type LoadSessionRequest,
  type McpServer,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import {
  agentIdToMcpAffinity,
  filterMcpServersByCapabilities,
  filterWireByNames,
  findMcpServerByName,
  mcpServerRawToRecord,
  mcpServerTransport,
  mergeMcpServerRawLayers,
  normalizeMcpServers,
  parseMcpJson,
  readMcpServerDefinitionsLayered,
  resolveMcpServerSelection,
  type McpAgentAffinity,
  type McpServerDefinition,
  type McpServerRawLayer,
} from '../acpMcpServers.js'
import { IAgentMcpConfigService } from '../agentMcpConfigService.js'
import {
  IAcpClientService,
  type IAcpClientConnection,
  type IAcpClientNotificationSink,
} from '../acpClientService.js'
import { IAcpAgentRegistry } from '../acpAgentRegistry.js'
import { supportsSystemPromptAppend } from '../agentPromptCapabilities.js'
import { IEnvironmentSnapshotService } from '../../../../shared/ipc/environmentSnapshotService.js'
import {
  AcpSessionCreateProfiler,
  formatSessionCreateProfile,
  type ISessionCreateProfileHandle,
  type SessionCreateProfile,
} from '../acpSessionCreateProfiler.js'
import {
  ACP_EXT_METHODS,
  ACP_META_KEYS,
  isPlainMetaObject,
  readCodexModelKnownInCatalog,
  withCodexLocalConfigMeta,
} from './acpExtMethods.js'
import { isAuthRequiredError } from './acpAuthError.js'
import { formatAcpErrorMessage, isSessionNotFoundError } from './acpErrorClassify.js'
import { IAcpPermissionHandler } from '../acpPermissionHandler.js'
import { IAcpAuthGuidanceService } from './acpAuthGuidanceService.js'
import { IAcpCodexAutoReviewGuard } from './acpCodexAutoReviewGuard.js'
import { IAcpSessionFactory } from './acpSessionFactory.js'
import {
  IAcpModelCandidateService,
  type AcpAgentModelCandidates,
} from '../acpModelCandidateService.js'
import { contextWindowFor, type AcpModelCandidate } from '../acpModelCandidates.js'
import {
  effectiveEntryAuthority,
  IAcpSessionHistoryService,
  isForeignWorkspaceSession,
  isTranscriptlessEmptyRow,
  type AcpSessionHistoryEntry,
  type SessionHistoryScope,
} from './acpSessionHistory.js'
import { IAcpAgentDefaultsService } from './acpAgentDefaultsService.js'
import {
  recordProviderBinding,
  sessionProviderBindingState,
  type AcpSessionProviderBinding,
} from './acpSessionProviderBinding.js'
import { IAcpConfigOptionsCacheService } from './acpConfigOptionsCache.js'
import { ISubProjectService } from './acpSubProjectService.js'
import { IAcpLastSessionCwdService, rememberedCwdForWindow } from './acpLastSessionCwdService.js'
import { AcpChatViewStateCache } from './acpChatViewStateCache.js'
import type { CollapseMode } from './acpChatViewStateCache.js'
import { DEFAULT_COLLAPSE_MODE, isCollapseMode } from './acpCollapseMode.js'
import { AcpPromptDraftCache } from './acpPromptDraftCache.js'
import type { AcpPromptDraft } from './acpPromptDraftCache.js'
import { AcpElicitationDraftCache } from './acpElicitationDraftCache.js'
import {
  AcpSession,
  BACKGROUND_ACTIVITY_METHOD,
  COMPACTION_METHOD,
  LIVENESS_PING_METHOD,
  MCP_SERVER_STATUS_METHOD,
  PLAN_AUTO_EXECUTE_DELAY_MS,
  RESURRECTION_METHOD,
  type AcpConnectionLostEvent,
  type AcpAutoResolve,
  type AcpAutoResolveState,
  type AcpPendingElicitation,
  type AcpPendingPermission,
  type AcpSettleReason,
  type AcpSettleSource,
  type AcpUrlElicitationState,
  type IAcpSession,
  type IAcpSessionInitState,
  type RewindFilesResult,
  type TimelineItem,
} from './acpSession.js'
import { isResidentLive } from './acpSessionStatus.js'
import { MAX_RECOVERY_ATTEMPTS, recoveryBackoffMs } from './acpSessionRecovery.js'
import { readSyntheticDenial } from './acpSessionUpdateMeta.js'
import {
  PLAN_AUTO_EXECUTE_SETTING,
  isPlanModeConfigOptions,
  planApproveOptionIds,
  selectPlanAutoExecuteOptionId,
} from './planAutoExecute.js'
import {
  claudePlanAutoModeOptions,
  isClaudeAgent,
  readPlanPermissionPolicy,
  selectSkipOneShotOption,
  type PlanPermissionPolicy,
} from './planPermissionPolicy.js'
import {
  snapshotClaudeAuthEnv,
  type ClaudeAuthEnvSnapshot,
} from '../../../../shared/ai/agentActiveAuth.js'
import { IClaudeConfigService } from '../../../../shared/ipc/claudeConfigService.js'
import type { ClaudeSettings } from '../../../../shared/ipc/claudeConfigService.js'
import { ICodexConfigService } from '../../../../shared/ipc/codexConfigService.js'
import {
  ACP_ACTIVE_SESSION_STORAGE_KEY,
  AcpSessionRestoreCoordinator,
} from './acpSessionRestoreCoordinator.js'
import { AcpSessionRegistry } from './acpSessionRegistry.js'
import type { SelectionContext } from '../promptContext.js'
import type { PromptImage } from '../promptImage.js'

export type { SelectionContext, PromptImage }
export {
  AcpAbortError,
  type AcpMessage,
  type AcpMessageMetrics,
  type AcpMessageRole,
  type AcpGenerationModelStat,
  type AcpToolCall,
  type AcpToolCallDiff,
  type AcpToolCallLocation,
  type AcpToolCallStatus,
  type AcpChildItem,
  type AcpPlanEntry,
  type AcpPlanEntryStatus,
  type AcpPendingPermission,
  type AcpPendingElicitation,
  type AcpAutoResolve,
  type AcpAutoResolveState,
  type AcpPermissionSettledEvent,
  type AcpElicitationSettledEvent,
  type AcpSettleReason,
  type AcpSettleSource,
  type AcpUrlElicitationState,
  type AcpRecoveryState,
  type AcpSessionStatus,
  type AcpSubagentStats,
  type AcpUsage,
  type IAcpSession,
  type IAcpSessionInitState,
  type RewindFilesResult,
  type TimelineItem,
} from './acpSession.js'
import { AcpForeignWorktreeError } from './acpErrors.js'
import { shouldPauseAcpAutoResume } from './acpAutoResumeGuard.js'
import { selectOptionHasValue, snapshotConfigSelections } from '../configOptionLabel.js'
import { buildSideTaskModelOverrides, readSideTaskModels } from '../sideTaskConfig.js'
import { IExtensionMcpServersService } from '../../extensions/extensionMcpServersService.js'
import { IMcpServerEnablementService } from '../mcpServerEnablementService.js'
import {
  createRestoredAutomationProfile,
  visibleAutomationPermissionOptions,
  type AcpAutomationProfile,
} from './acpAutomationProfile.js'

/**
 * Re-exported from ./acpErrors.js (the consolidated ACP error family) so the
 * historical `acpSessionService` import path keeps working — the UI's
 * cross-worktree activation flow catches this by type.
 */
export { AcpForeignWorktreeError }
export type { McpServerDefinition } from '../acpMcpServers.js'

export interface IAcpCreateSessionOptions {
  /**
   * Session working directory override. Defaults to the current workspace
   * folder. The agent deep link passes its resolved `cwd` here so the session
   * runs in the directory the link named, not merely the window's workspace.
   */
  readonly cwd?: string
  /**
   * The `remote-ssh` authority the session runs on. Defaults to the current
   * workspace folder's authority (undefined for a local workspace). The agent
   * deep link passes this alongside its resolved `cwd` for remote links.
   */
  readonly authority?: string
  /**
   * Whether creating this session updates the persisted "last session cwd"
   * memory used as the default for future plain new-session actions. Defaults
   * to true; automated trigger runs pass false so their configured cwd never
   * hijacks the user's next manual new session.
   */
  readonly rememberCwd?: boolean
  /**
   * Title override (defaults to `agentName HH:MM`). Used by the empty-session
   * MCP reload so the replacement session keeps the old title seamlessly; a
   * caller-protected (manual) title must additionally be re-locked via
   * `renameTitle` on the new session.
   */
  readonly title?: string
  /**
   * Per-session MCP server whitelist to pin (`null` = inherit the defaults).
   * Applied synchronously before the background connect so the very first
   * session/new already carries it — used by the empty-session MCP reload,
   * which replaces the session instead of resuming it.
   */
  readonly mcpServerNames?: readonly string[] | null
  /**
   * Unsent prompt draft to seed into AcpPromptDraftCache under the new
   * session's id BEFORE the session is registered/activated — the prompt input
   * reads the cache once at mount, so seeding after activation would be too
   * late. Used by the empty-session MCP reload to carry the user's half-typed
   * input over the transparent session swap.
   */
  readonly promptDraft?: AcpPromptDraft
  /**
   * AI Fix session: config selections never write back to the per-agent
   * defaults (`AcpAgentDefaultsService`), so an AI Fix choice cannot leak into
   * ordinary chat defaults. Per-session history still records them. The flag is
   * persisted on the history entry so a resume rebuilds the same isolation.
   */
  readonly aiFix?: boolean
  /**
   * Desired configOption values layered on top of the per-agent defaults for
   * this session only (`{ ...agentDefaults, ...overrides }`). Must be passed
   * here (not set after creation) because the connect path re-seeds the desired
   * map and would clobber a later override.
   */
  readonly configDesiredOverrides?: Readonly<Record<string, string>>
  /**
   * Editor-owned helper session (delivery conflict resolution). Hidden from
   * every list/notification surface, never persisted, and never activated.
   */
  readonly internal?: boolean
  /**
   * Internal session allowed to edit files inside its own cwd (delivery
   * conflict resolution). Derived (read/search only) when omitted.
   */
  readonly internalWritable?: boolean
  /**
   * Whether a newly created session becomes the active one. Defaults to true;
   * internal sessions always stay inactive.
   */
  readonly activate?: boolean
  /**
   * Behaviour profile for an automated run. The module that starts the run
   * supplies its permission / plan / completion policy here; ACP only stores
   * the profile's opaque origin metadata and calls its policy methods. Manual
   * sessions leave this unset and keep their existing behavior.
   */
  readonly automationProfile?: AcpAutomationProfile
  /**
   * Extra `additionalDirectories` to advertise to the local agent (merged with
   * the editor's bundled agent-skills root). Ignored for remote sessions, whose
   * agent cannot see local paths.
   */
  readonly additionalDirectories?: readonly string[]
  /**
   * Static text appended to the agent's preset system prompt
   * (`_meta.systemPrompt: { append }`, claude fork only). Persisted with the
   * session: every later load / resume / reconnect must carry the same value or
   * the fork's fingerprint check rebuilds the session and drops it.
   */
  readonly systemPromptAppend?: string
}

export type McpServerConnectionResolution =
  | { readonly kind: 'ok'; readonly server: McpServer }
  | { readonly kind: 'not-found' }

export interface AcpSessionReplaceStart {
  /** Local id of the session being replaced. */
  readonly id: string
  readonly sessionIdOnAgent: string
}

export interface AcpSessionReplaceEnd extends AcpSessionReplaceStart {
  readonly replacement: IAcpSession | undefined
}

export interface IAcpSessionService {
  readonly _serviceBrand: undefined
  readonly sessions: IObservable<readonly IAcpSession[]>
  readonly activeSessionId: IObservable<string | undefined>
  readonly activeSession: IObservable<IAcpSession | undefined>
  /** True while a `session/list` hydrate sweep (initial or manual refresh) is in flight. */
  readonly hydrating?: IObservable<boolean>
  /** Fired after a session is removed from `sessions`. Carries the closed session id. */
  readonly onDidCloseSession: Event<string>
  /**
   * Bracket a close+replace rebuild (MCP selection change): `Will` fires before
   * the old session closes, `Did` once the successor is registered (or with
   * `replacement: undefined` when the rebuild failed). Lets observers such as
   * the mobile bridge treat the gap as a restart instead of a close.
   */
  readonly onWillReplaceSession: Event<AcpSessionReplaceStart>
  readonly onDidReplaceSession: Event<AcpSessionReplaceEnd>
  createSession(agentId?: string, options?: IAcpCreateSessionOptions): Promise<IAcpSession>
  /**
   * Resume a previously-persisted session by its (agent-issued) sessionId.
   * Spawns a fresh agent process, validates `agentCapabilities.loadSession`,
   * replays the conversation via `session/load`, and registers the session
   * before issuing the load so streaming `session/update` notifications during
   * replay are routed correctly. Concurrent calls for the same sessionId
   * dedupe onto a single in-flight promise. `activate` defaults to true; mobile
   * callers pass false so resuming a session does not steal PC focus.
   */
  resumeSession(sessionId: string, options?: { activate?: boolean }): Promise<IAcpSession>
  /**
   * Resume a session that belongs to a DIFFERENT worktree as a read-only
   * preview: spawns the agent against the session's own cwd and replays the
   * conversation via `session/load` so its history can be viewed, but the
   * resulting session is flagged `readOnly` (no prompt / config mutation) and is
   * NOT made the active session — it must not displace the current worktree's
   * working session. The split-brain guard is intentionally bypassed because a
   * read-only replay has no side effects on the foreign worktree.
   */
  resumeSessionReadOnly(sessionId: string): Promise<IAcpSession>
  setActive(sessionId: string): void
  closeSession(sessionId: string): Promise<void>
  getById(sessionId: string): IAcpSession | undefined
  /**
   * If a previously-active session id was persisted (workspace scope), resume
   * it. No-op when no pending restore exists, when a session is already
   * active, or when the history entry has been removed. Idempotent — the pending
   * id is claimed on first call so concurrent invocations resume at most once.
   */
  tryRestoreActiveSession(): Promise<void>
  /**
   * Lazily kick off the cross-agent `session/list` hydrate sweep. Idempotent
   * per workspace cwd: a second call within the same workspace is a no-op
   * unless `onDidChangeWorkspaceScope` has fired since. Wired to the Sessions
   * view visibility autorun so we never spawn agent subprocesses inside the
   * workspace cwd until the user actually opens the Sessions UI.
   */
  requestHydrateIfNeeded(): void
  /**
   * 用户主动触发的刷新：强制重新执行 `session/list` 扫描，无视
   * `requestHydrateIfNeeded` 的 cwd 幂等门。返回 Promise 便于 UI 展示
   * loading 状态；并发调用会折叠到同一次 sweep。
   */
  refreshSessions(): Promise<void>
  /**
   * Best-effort: ask the owning agent to delete a session via `session/delete`.
   * Returns `'unsupported'` if the agent did not advertise
   * `sessionCapabilities.delete` at last hydrate, `'unknown'` if we have no
   * history entry for the id, `'ok'` if the call succeeded, `'error'` for any
   * RPC / spawn failure (caller is expected to still remove the local row).
   */
  deleteOnAgent(sessionId: string): Promise<'ok' | 'unsupported' | 'unknown' | 'error'>
  /**
   * Resolve the session's transcript file path, history cache first, then a
   * lazy `session/list` roundtrip against the owning agent. Needed because a
   * session created during this window's lifetime only gains `transcriptPath`
   * on the next hydrate sweep — without this the reveal-in-OS action has
   * nothing to open for a running session. A resolved path is written back to
   * history. Returns undefined when no path can be determined.
   */
  resolveTranscriptPath(sessionId: string): Promise<string | undefined>
  /**
   * Manually rename a session by its local or agent-issued id. A live (non
   * read-only) session is renamed through the view-model so the title is pushed
   * to the agent and protected from hydrate; a history-only row is renamed
   * locally with the `manualTitle` guard. Foreign (other-worktree) sessions are
   * rejected — their title in this bucket is only a hydrate cache and would be
   * overwritten by the owning worktree on the next reconcile. Returns `true` if
   * the rename was applied.
   */
  renameSession(sessionId: string, title: string): boolean
  /**
   * Fork a session into a NEW independent session (分叉). The fork contains the
   * conversation up to (and including) `messageId` — an earlier user turn — with
   * everything after it dropped; omit `messageId` to fork from the current tip.
   * `options.afterCompaction` forks AFTER a successful compaction card instead
   * (the fork inherits the compacted context up to that card and drops later
   * turns). The original session is left untouched. Backed by the agent's
   * UNSTABLE `session/fork` (gated on `sessionCapabilities.fork`): the fork is
   * created resident on the agent, then resumed here via `session/load` so its
   * truncated history replays into a fresh live session that is registered and
   * made active. `activate` defaults to true; mobile callers pass false. Rejects
   * if the agent does not advertise fork support. Returns the new session.
   */
  forkSession(
    sessionId: string,
    messageId?: string,
    options?: { activate?: boolean; afterCompaction?: string },
  ): Promise<IAcpSession>
  /**
   * Fork a LIVE session into a **side task** (侧边任务): a read-only-mode child
   * chat that inherits the parent's full conversation as agent-side context but
   * presents as a fresh, empty chat (the forked baseline replay is suppressed
   * from the timeline). The child row is linked to the parent via `sideTaskOf`
   * and, when the caller supplies one, `sideTaskQuote`; it is hidden from the
   * session list and surfaced through the parent chat's side-tasks popover.
   *
   * `quote` is the text the user pulled aside to ask about. It is optional: a
   * side task can be started from the active session alone, in which case the
   * child gets a placeholder title and renders no quote chip, and the caller
   * pre-fills no prompt.
   *
   * Unlike {@link forkSession} the child is NOT made active — the caller opens
   * it in a right-split editor tab. Requires the parent to be live (resident
   * and non-read-only) so its current config / MCP selection can be inherited;
   * the same fork capability gate applies. Returns the new session.
   */
  forkSideTask(
    parentSessionId: string,
    quote?: { text: string; label: string },
    options?: { internal?: boolean },
  ): Promise<IAcpSession>
  /**
   * Rewind a live session to an earlier user message (回退) — delegates to the
   * view-model's {@link IAcpSession.rewindTo}. `dryRun` previews the file impact
   * without mutating anything. `rewindFiles` (default true) rolls back the
   * agent-edited files; pass `false` to keep the working-tree edits and only
   * truncate the conversation. Returns the agent's {@link RewindFilesResult}, or
   * `undefined` when the session isn't live / doesn't support rewind.
   */
  rewindSession(
    sessionId: string,
    messageId: string,
    options?: { dryRun?: boolean; rewindFiles?: boolean },
  ): Promise<RewindFilesResult | undefined>
  /**
   * The MCP definition pool the session picker shows: `acp.mcpServers` merged
   * with the active agent's own config files (`~/.claude.json`, codex
   * `config.toml`, and for claude-code the workspace-root `.mcp.json`),
   * annotated with transport / disabled / source / agentAffinity. Updated on
   * config changes and by {@link refreshMcpServerDefinitions} (the picker
   * calls it on open so a `.mcp.json` edited on disk is picked up without a
   * file watcher). When several agents' sessions are open the pool shows the
   * union — per-agent filtering happens at session/wire resolution.
   */
  readonly mcpServerDefinitions: IObservable<readonly McpServerDefinition[]>
  /**
   * Re-read the pool. `agentId` narrows the pool to one agent's layers
   * (per-agent isolation); omitted → the union across agents (picker view).
   * Fire-and-forget safe.
   */
  refreshMcpServerDefinitions(agentId?: string): Promise<void>
  /**
   * Read + parse the project `.mcp.json` at the workspace root (both the
   * Claude-Code envelope and the bare Record form). Returns `{}` when there is
   * no workspace / no file / broken JSON. Exposed for the MCP settings panel,
   * which renders this file as a read-only group. This file feeds only
   * claude-code sessions (per-agent isolation).
   */
  readProjectMcpJson(): Promise<Record<string, unknown>>
  /**
   * Resolve ONE MCP server's full connection config by name, as the replay
   * debugger needs it — the layer stack the wire path uses, but deliberately
   * without the session whitelist and the default-disable overrides: replaying
   * a server the session currently has *off* is exactly what a debugger is for.
   * `not-found` means no layer for this agent declares that name.
   */
  resolveMcpServerConnection(args: {
    readonly agentId: string | undefined
    readonly serverName: string
    readonly cwd?: string
    readonly authority?: string
  }): Promise<McpServerConnectionResolution>
  /**
   * Change the session's MCP whitelist (`null` = inherit the defaults).
   * Persists the pin to the history row (once the durable id exists), then
   * converges the live connection: a connected session whose effective server
   * set changed is seamlessly reloaded (`session/load` — the agent keeps the
   * conversation, MCP processes restart with the new list). The pin is
   * session-scoped only — it never changes what new sessions start with.
   * No-op for read-only previews.
   */
  setSessionMcpServers(sessionId: string, names: readonly string[] | null): void
  /**
   * Per-attempt createSession handshake profiles (ring buffer, most recent
   * last). Exposed for diagnostics and the e2e probe — see
   * `AcpSessionCreateProfiler`.
   */
  getSessionCreateProfiles(): readonly SessionCreateProfile[]
}

export const IAcpSessionService = createDecorator<IAcpSessionService>('acpSessionService')

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000

/** Watchdog tick for stalled-turn detection. */
const STALL_WATCHDOG_TICK_MS = 60_000

/** Default silence after which a running turn is declared wedged (10 minutes). */
const DEFAULT_STALL_TIMEOUT_MS = 10 * 60_000

/** Default idle time after which an all-idle agent process is stopped (5 minutes). */
const DEFAULT_IDLE_PROCESS_TIMEOUT_MS = 5 * 60_000

/** Configuration key controlling which sessions the history list surfaces. */
const HISTORY_SCOPE_KEY = 'acp.sessions.historyScope'

/**
 * fork 契约：vendor/claude-agent-acp/src/permissions/options/shared.ts 的
 * `PERMISSION_OPTION_ID.allowWithUpdates`。带它的选项 = CLI 自己的作用域化批准
 * （updatedPermissions 会一并应用），kind 恒为 `allow_always`，靠 optionId 区分。
 */
const ALLOW_WITH_UPDATES_OPTION_ID = 'allow-with-updates'

/**
 * 自带作用域的 allow_always 选项：点选它们只应用 Agent 的规则，不等于对整个
 * tool kind 的永久批准，因此不能写进 `acp.permissions.autoApprove`。
 */
const SCOPED_ALLOW_ALWAYS_OPTION_IDS: ReadonlySet<string> = new Set([
  ALLOW_WITH_UPDATES_OPTION_ID,
  'allow-skill-exact',
  'allow-skill-prefix',
])

/** ext-notification method the agent fork uses to forward raw Claude SDK messages. */
const SDK_MESSAGE_EXT_METHOD = ACP_EXT_METHODS.sdkMessage

/**
 * `_meta` passed on session/new + session/load that asks the agent fork to
 * forward only the Claude SDK system-init message (which carries the MCP server
 * connection snapshot) via `extNotification(_claude/sdkMessage)`. Filtering to
 * `init` keeps the rest of the raw SDK stream off the wire.
 */
const EMIT_INIT_SDK_MESSAGE_META = {
  claudeCode: { emitRawSDKMessages: [{ type: 'system', subtype: 'init' }] },
}

/**
 * The `_meta.claudeCode` block for a handshake: the init-message filter above,
 * plus — for a Claude session — this session's plan-permission policy pin
 * (`_meta.claudeCode.options.settings.useAutoModeDuringPlan`) and its auth env
 * pin (`...settings.env`). Non-Claude agents never get either, so their sessions
 * are untouched by the Claude settings.
 */
function claudeCodeMeta(
  planPolicy: PlanPermissionPolicy | undefined,
  authEnv: ClaudeAuthEnvSnapshot | undefined,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...EMIT_INIT_SDK_MESSAGE_META.claudeCode,
    // The editor generates and pushes its own session titles
    // (AcpSessionTitleService). Without this the fork would also call the
    // CLI's small-model title helper at turn-end, racing that title and
    // billing an extra request per session.
    disableSessionTitles: true,
    ...(planPolicy !== undefined || authEnv !== undefined
      ? { options: claudePlanAutoModeOptions(planPolicy, authEnv) }
      : {}),
    ...extra,
  }
}

/**
 * Top-level `_meta.systemPrompt` for the claude fork. `{ append }` (never a
 * bare string) keeps the claude_code preset; omitted entirely when the session
 * has no append. See `ACP_META_KEYS.systemPrompt`.
 */
function systemPromptMeta(systemPromptAppend: string | undefined): Record<string, unknown> {
  return systemPromptAppend === undefined
    ? {}
    : { [ACP_META_KEYS.systemPrompt]: { append: systemPromptAppend } }
}

/**
 * `_meta` for session/load + session/resume: the init-message filter above,
 * plus the model this session is remembered to run (`history.configOptions.model`).
 * The fork re-asserts it after load — a resume otherwise lands on the
 * transcript's bare API name, dropping the "[1m]" context-lane spelling and
 * clamping the effective window to 200k. See `ACP_META_KEYS.resumeModel`.
 */
function buildResumeMeta(
  entry: AcpSessionHistoryEntry | undefined,
  candidates: readonly AcpModelCandidate[],
  planPolicy: PlanPermissionPolicy | undefined,
  authEnv: ClaudeAuthEnvSnapshot | undefined,
  systemPromptAppend: string | undefined,
  declaredWindows: Readonly<Record<string, number>> | undefined,
): Record<string, unknown> {
  const resumeModel = entry?.configOptions?.['model']
  const extraModels = candidates.map((c) => c.id)
  const contextWindow = contextWindowFor(candidates, resumeModel, declaredWindows)
  const extraModelEffort = buildExtraModelEffortMeta(candidates)
  return {
    ...systemPromptMeta(systemPromptAppend),
    claudeCode: claudeCodeMeta(
      planPolicy,
      authEnv,
      resumeModel !== undefined ? { resumeModel } : undefined,
    ),
    // Every load/resume rebuilds the fork's model picker from scratch, so the
    // extra candidates must ride along or gateway models vanish from the
    // dropdown (and set_config_option rejects values outside its options).
    ...(extraModels.length > 0 ? { [ACP_META_KEYS.extraModels]: extraModels } : {}),
    ...(contextWindow !== undefined ? { [ACP_META_KEYS.modelContextWindow]: contextWindow } : {}),
    ...(extraModelEffort.length > 0 ? { [ACP_META_KEYS.extraModelEffort]: extraModelEffort } : {}),
  }
}

/**
 * `_meta` for session/new: the init-message filter plus the extra model
 * candidates the fork appends to its catalogue. `extraModels` is deliberately
 * top-level (not under `claudeCode`) — both forks read it, and appending is
 * their concern, not the native CLI's.
 *
 * `pick` is the model the agent's own config file selects, i.e. the one the new
 * session will actually run. It is passed explicitly rather than inferred from
 * `candidates[0]`: when the config file names no model the fork runs its own
 * default, and `candidates[0]` is then just the provider's first declared model —
 * stamping its window would hand the fork one model's window for another.
 */
function buildNewSessionMeta(
  candidates: readonly AcpModelCandidate[],
  pick: string | undefined,
  planPolicy: PlanPermissionPolicy | undefined,
  authEnv: ClaudeAuthEnvSnapshot | undefined,
  systemPromptAppend: string | undefined,
  declaredWindows: Readonly<Record<string, number>> | undefined,
): Record<string, unknown> {
  const extraModels = candidates.map((c) => c.id)
  const contextWindow = contextWindowFor(candidates, pick, declaredWindows)
  const extraModelEffort = buildExtraModelEffortMeta(candidates)
  return {
    ...systemPromptMeta(systemPromptAppend),
    claudeCode: claudeCodeMeta(planPolicy, authEnv),
    ...(extraModels.length > 0 ? { [ACP_META_KEYS.extraModels]: extraModels } : {}),
    ...(contextWindow !== undefined ? { [ACP_META_KEYS.modelContextWindow]: contextWindow } : {}),
    ...(extraModelEffort.length > 0 ? { [ACP_META_KEYS.extraModelEffort]: extraModelEffort } : {}),
  }
}

/**
 * `_meta` for session/fork: the model candidates and the resolved window only.
 * Deliberately NOT the resume meta — the claudeCode block there tunes the native
 * CLI's raw-message stream for a load, and fork has never asked for it.
 * 权限快照随 fork 请求传递；当前 fork 仅复制记录，实际设置在后续 load 时生效。
 *
 * `model` is what the fork will actually run on: a side task's configured pin
 * wins over the source row's remembered model, and stamping the wrong one would
 * hand the forked thread one model's window for another until the load lands.
 */
function buildForkMeta(
  candidates: readonly AcpModelCandidate[],
  planPolicy: PlanPermissionPolicy | undefined,
  authEnv: ClaudeAuthEnvSnapshot | undefined,
  model: string | undefined,
  declaredWindows: Readonly<Record<string, number>> | undefined,
  forClaude: boolean,
): Record<string, unknown> {
  const extraModels = candidates.map((c) => c.id)
  const contextWindow = contextWindowFor(candidates, model, declaredWindows)
  const extraModelEffort = buildExtraModelEffortMeta(candidates)
  return {
    // A forked Claude thread is a new session whose titles the editor owns just
    // like a new/loaded one; codex forks have no agent-side title generator.
    ...(forClaude
      ? {
          claudeCode: {
            disableSessionTitles: true,
            ...(planPolicy !== undefined || authEnv !== undefined
              ? { options: claudePlanAutoModeOptions(planPolicy, authEnv) }
              : {}),
          },
        }
      : planPolicy !== undefined || authEnv !== undefined
        ? { claudeCode: { options: claudePlanAutoModeOptions(planPolicy, authEnv) } }
        : {}),
    ...(extraModels.length > 0 ? { [ACP_META_KEYS.extraModels]: extraModels } : {}),
    ...(contextWindow !== undefined ? { [ACP_META_KEYS.modelContextWindow]: contextWindow } : {}),
    ...(extraModelEffort.length > 0 ? { [ACP_META_KEYS.extraModelEffort]: extraModelEffort } : {}),
  }
}

/**
 * The effort capability payload for the extra model candidates: only models
 * whose `supportsReasoningEffort` the editor declares a non-empty list for.
 * Empty and absent lists are both omitted — the fork treats either as a bare
 * no-effort entry, which is what we want for a gateway model of unknown effort.
 */
function buildExtraModelEffortMeta(
  candidates: readonly AcpModelCandidate[],
): Array<{ id: string; effortLevels: readonly string[] }> {
  const out: Array<{ id: string; effortLevels: readonly string[] }> = []
  for (const c of candidates) {
    const effortLevels = c.effortLevels
    if (effortLevels !== undefined && effortLevels.length > 0) {
      out.push({ id: c.id, effortLevels })
    }
  }
  return out
}

/**
 * Merge the auth-relevant env of the layered Claude settings (user < project <
 * local, key-by-key). Blank strings in a higher layer shadow lower values, just
 * like Claude's native merge.
 */
export function mergeClaudeAuthEnvSettings(
  user: ClaudeSettings,
  project: ClaudeSettings | undefined,
  local: ClaudeSettings | undefined,
): ClaudeSettings {
  return {
    ...user,
    env: {
      ...(user.env ?? {}),
      ...(project?.env ?? {}),
      ...(local?.env ?? {}),
    },
  }
}

/**
 * Host-native absolute cwd for the scoped config layer IPC. Remote hosts are
 * POSIX-only (`/` prefix); local accepts POSIX or Windows drive-letter paths.
 * Anything else is skipped so the main process never rejects the target.
 */
function scopedConfigCwd(
  cwd: string | undefined,
  authority: string | undefined,
): string | undefined {
  if (cwd === undefined || cwd.length === 0 || cwd.includes('\0')) return undefined
  if (authority !== undefined) return cwd.startsWith('/') ? cwd : undefined
  return cwd.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(cwd) ? cwd : undefined
}

/**
 * Policy for unattended internal sessions. Delivery commit-message sessions are
 * read-only; conflict resolution may edit inside its own cwd. Only one-shot
 * `allow_once` options are ever selected, never `allow_always`.
 */
export function decideInternalPermission(
  params: RequestPermissionRequest,
  session: { readonly internalWritable: boolean; readonly cwd: string | undefined },
  uriIdentity: IUriIdentityService,
): string | undefined {
  // Read-only internal sessions (commit message generation) must not modify
  // the worktree even if the agent ignores its pinned read-only mode.
  const allowedKinds: ReadonlySet<string> = session.internalWritable
    ? new Set(['read', 'edit', 'delete', 'move', 'search'])
    : new Set(['read', 'search'])
  const kind = params.toolCall.kind
  const locations = params.toolCall.locations ?? []
  const cwd = session.cwd
  const withinCwd =
    cwd !== undefined &&
    locations.every((location) => uriIdentity.relativePathUnder(cwd, location.path) !== null)
  const writes = kind === 'edit' || kind === 'delete' || kind === 'move'
  // Writes must name their targets; a location-less default would let an agent
  // touch arbitrary paths. Reads may omit locations (the fs gateway still
  // enforces its own sandbox).
  const locationsOk = writes
    ? locations.length > 0 && withinCwd
    : locations.length === 0 || withinCwd
  if (kind == null || !allowedKinds.has(kind) || !locationsOk) return undefined
  return params.options.find((candidate) => candidate.kind === 'allow_once')?.optionId
}

export class AcpSessionService
  extends Disposable
  implements IAcpSessionService, IAcpClientNotificationSink
{
  declare readonly _serviceBrand: undefined

  private readonly _sessionStore = new AcpSessionRegistry()
  readonly sessions: IObservable<readonly IAcpSession[]> = this._sessionStore.sessions
  private readonly _createProfiler = new AcpSessionCreateProfiler()
  readonly activeSessionId: IObservable<string | undefined> = this._sessionStore.activeSessionId
  readonly activeSession: IObservable<IAcpSession | undefined> = this._sessionStore.activeSession
  private readonly _hydrating = observableValue<boolean>('acp.hydrating', false)
  readonly hydrating: IObservable<boolean> = this._hydrating
  private _hydrateTracked: Promise<void> | null = null

  private readonly _onDidCreate = this._register(new Emitter<IAcpSession>())
  readonly onDidCreate = this._onDidCreate.event

  private readonly _onDidCloseSession = this._register(new Emitter<string>())
  readonly onDidCloseSession = this._onDidCloseSession.event

  private readonly _onWillReplaceSession = this._register(new Emitter<AcpSessionReplaceStart>())
  readonly onWillReplaceSession = this._onWillReplaceSession.event

  private readonly _onDidReplaceSession = this._register(new Emitter<AcpSessionReplaceEnd>())
  readonly onDidReplaceSession = this._onDidReplaceSession.event

  /**
   * MCP definition pool mirror (the union across agents: global config + each
   * agent's own config files + the project `.mcp.json`). Seeded synchronously
   * from the global config; the agent/project layers join on the first
   * {@link refreshMcpServerDefinitions} / session creation. Consumers that
   * present a single session's view (the picker) narrow this union by
   * `agentAffinity` — see `filterPoolForSession`.
   */
  readonly mcpServerDefinitions: ISettableObservable<readonly McpServerDefinition[]>

  /**
   * The effective MCP whitelist snapshotted when each session's connection
   * attached, keyed by local session id. The drift autorun compares the
   * session's *current* selection against this to decide whether a reload is
   * needed — comparing against the wire seed would false-positive on servers
   * dropped by capability gating.
   */
  private readonly _mcpSelectionAtAttach = new Map<string, readonly string[] | null>()

  /**
   * The Claude plan-permission policy each session was created / resumed under,
   * keyed by local session id. The native classifier setting is baked into the
   * agent session at handshake time, so a mid-session edit of the personal
   * setting must NOT change what the client does for that session: the snapshot
   * keeps the client's decisions aligned with the CLI's actual configuration.
   * Reconnects, rebuilds and the load that follows a fork all reuse it.
   */
  private readonly _planPolicyBySession = new Map<string, PlanPermissionPolicy>()

  /**
   * Plan pins already written onto a live agent session. From then on a missing
   * pin means "drop it", not "read the setting again" — a fork's seed must
   * never be replaced by whatever the personal setting says later.
   */
  private readonly _planPinsDelivered = new Set<string>()

  /** Pin keys a running reconnect is relying on (see `_holdPinsThroughReconnect`). */
  private readonly _heldPinKeys = new Set<string>()

  /**
   * The auth env (`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` /
   * `ANTHROPIC_BASE_URL`) each Claude session handshook under, keyed like
   * {@link _planPolicyBySession}. A live CLI rebuilds its HTTP dispatcher when
   * the shared `settings.json` env changes — killing in-flight requests — so the
   * session's view is pinned to the flag-settings tier instead. Switching
   * providers only affects sessions built (or reopened) afterwards; a true
   * close, a failed handshake and a workspace swap drop the snapshot.
   *
   * It holds a live credential, so it is reclaimed as soon as its session is
   * gone for good — a true close or a discarded row — and not while a reconnect
   * is still holding it.
   */
  private readonly _authEnvBySession = new Map<string, ClaudeAuthEnvSnapshot>()

  /**
   * Safe provider descriptor captured alongside the first handshake of each
   * live session. Reused on reconnect (especially Claude, whose credentials are
   * pinned) so a mid-session config edit cannot rewrite what the process uses.
   */
  private readonly _providerBindingBySession = new Map<string, AcpSessionProviderBinding>()

  /** Serializes provider-binding history writes per durable session id. */
  private readonly _providerBindingWrites = new Map<string, Promise<void>>()

  /** Session ids (agent-issued) with an MCP reload currently in flight. */
  private readonly _mcpReloadingSessions = new Set<string>()

  /**
   * `agentId\0modelId` pairs already warned about a missing context window, so
   * the notice appears once per model rather than on every reconnect.
   */
  private readonly _missingWindowWarned = new Set<string>()

  /**
   * Consented url-mode elicitations awaiting the agent's `elicitation/complete`,
   * keyed by the request's `elicitationId`. Entries are removed when the card
   * is torn down (decline / cancel / dismiss / session close).
   */
  private readonly _pendingUrlElicitations = new Map<
    string,
    ISettableObservable<AcpUrlElicitationState>
  >()

  private readonly _logger: ILogger
  private readonly _coordinator: AcpSessionRestoreCoordinator

  /**
   * In-flight `resumeSession` promises keyed by sessionId. Concurrent callers
   * (e.g. AcpSessionEditor's useEffect + a click handler) dedupe onto the
   * same promise so we never spawn two agent subprocesses for one session.
   */
  private readonly _resumingBySessionId = new Map<string, Promise<IAcpSession>>()

  /**
   * Tail of the history-replay queue. A `session/load` streams a whole
   * transcript into the renderer view model in one burst; on an editor restart
   * with several session tabs open, every one of them auto-resumes in the same
   * frame and their bursts overlap, multiplying the peak by the number of tabs.
   * Replays therefore take turns. Only the replay window is serialized — the
   * spawn/initialize handshake before it still runs in parallel, so the wait a
   * user sees is bounded by transcript streaming, not by process startup.
   */
  private _replayQueue: Promise<void> = Promise.resolve()

  /** While true, the activeSessionId autorun skips writing to storage. */
  private _suspendActivePersist = false

  /**
   * Sessions with a hot-reconnect loop currently running, keyed by local id.
   * Guards against overlapping loops (auto crash event + manual retry).
   */
  private readonly _reconnectingSessions = new Set<string>()

  constructor(
    @IAcpClientService private readonly _client: IAcpClientService,
    @IAcpAgentRegistry private readonly _registry: IAcpAgentRegistry,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IConfigurationService private readonly _config: IConfigurationService,
    @INotificationService private readonly _notification: INotificationService,
    @ITelemetryService private readonly _telemetry: ITelemetryService,
    @IAcpPermissionHandler private readonly _permission: IAcpPermissionHandler,
    @ILoggerService loggerService: ILoggerService,
    @IAcpSessionHistoryService private readonly _history: IAcpSessionHistoryService,
    @IStorageService private readonly _storage: IStorageService,
    @IAcpAgentDefaultsService private readonly _agentDefaults: IAcpAgentDefaultsService,
    @IAcpConfigOptionsCacheService
    private readonly _configOptionsCache: IAcpConfigOptionsCacheService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IAcpAuthGuidanceService private readonly _authGuidance: IAcpAuthGuidanceService,
    @IAcpCodexAutoReviewGuard
    private readonly _autoReviewGuard: IAcpCodexAutoReviewGuard,
    @IAcpSessionFactory private readonly _sessionFactory: IAcpSessionFactory,
    @IFileService private readonly _fileService: IFileService,
    @IExtensionMcpServersService
    private readonly _extensionMcpServers: IExtensionMcpServersService,
    @IMcpServerEnablementService
    private readonly _mcpEnablement: IMcpServerEnablementService,
    @IAgentMcpConfigService
    private readonly _agentMcpConfig: IAgentMcpConfigService,
    @IWindowsService private readonly _windows: IWindowsService,
    @IEnvironmentSnapshotService
    private readonly _envSnapshot: IEnvironmentSnapshotService,
    @IAcpModelCandidateService
    private readonly _modelCandidates: IAcpModelCandidateService,
    @ISubProjectService private readonly _subProjectService: ISubProjectService,
    @IAcpLastSessionCwdService private readonly _lastSessionCwd: IAcpLastSessionCwdService,
    @IClaudeConfigService private readonly _claudeConfig: IClaudeConfigService,
    @ICodexConfigService private readonly _codexConfig: ICodexConfigService,
    @IWorkspaceTrustManagementService
    private readonly _workspaceTrust?: IWorkspaceTrustManagementService,
  ) {
    super()
    this._logger = loggerService.createLogger({ id: 'acpSession', name: 'ACP Session' })
    // Start the sidecar load early. Prompt dispatch awaits the same idempotent
    // promise before its first save, so pre-existing records cannot be clobbered.
    void this._sessionFactory.messageAttachments.initialize()
    void this._sessionFactory.throughput.initialize()
    this.mcpServerDefinitions = observableValue<readonly McpServerDefinition[]>(
      'acp.mcpServerDefinitions',
      [],
    )
    void this.refreshMcpServerDefinitions()
    // Install the notification sink on the (singleton) client service. The
    // pool fans out session/update + session/request_permission via this sink,
    // routing by params.sessionId, so a single sink supports the shared
    // connection per (agentId, cwd).
    this._client.setNotificationSink(this)

    this._coordinator = this._register(
      new AcpSessionRestoreCoordinator(
        this._client,
        this._registry,
        this._history,
        this._storage,
        this._notification,
        this._telemetry,
        loggerService,
        this._uriIdentity,
        this._subProjectService,
        {
          resumeSession: (sessionId) => this.resumeSession(sessionId),
          hasActiveSession: () => this.activeSessionId.get() !== undefined,
          getCurrentCwd: () => this._currentCwd(),
          getCurrentAuthority: () => this._currentAuthority(),
          whenWorkspaceReady: () => this._workspace.whenReady,
          getLiveSessionIds: () => this._sessionStore.liveIds(),
          getHistoryScope: () => this._historyScope(),
          shouldSkipAutoResume: () => shouldPauseAcpAutoResume(this._windows),
        },
      ),
    )
    this._coordinator.start()
    this._startStallWatchdog()

    // Persist the active session's agent-issued id so we can restore it on the
    // next editor launch. We persist the durable `sessionIdOnAgent`, not the
    // local id — a freshly created session has no agent id until its connection
    // attaches, so the write is deferred until then (the autorun re-fires when
    // sessionIdOnAgent flips from undefined). A session with no agent id yet
    // leaves the stored pointer untouched rather than clobbering it.
    this._register(
      autorun((r) => {
        const session = this.activeSession.read(r)
        const sessionId = session?.sessionIdOnAgent.read(r)
        if (this._suspendActivePersist) return
        if (sessionId) {
          void this._storage.set(ACP_ACTIVE_SESSION_STORAGE_KEY, sessionId, StorageScope.WORKSPACE)
        } else if (session === undefined) {
          void this._storage.remove(ACP_ACTIVE_SESSION_STORAGE_KEY, StorageScope.WORKSPACE)
        }
      }),
    )
    // Workspace swap: close all live sessions and re-read the active-session
    // pointer from the new bucket.
    this._register(this._storage.onDidChangeWorkspaceScope(() => void this._onWorkspaceSwap()))
    // History scope changed: re-run a replace-mode sweep so the list re-converges
    // (narrowing prunes worktree/cross-project rows; widening pulls them back).
    this._register(
      this._config.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(HISTORY_SCOPE_KEY)) {
          void this.refreshSessions().catch(() => {
            // refresh failures are non-fatal and already logged by the coordinator.
          })
        }
      }),
    )
    // Global MCP config edited: keep the definition pool mirror fresh. Inheriting
    // sessions pick the change up on their next (re)connect — we intentionally
    // do NOT reload live sessions for a config edit; only an explicit picker
    // toggle reloads.
    this._register(
      this._config.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('acp.mcpServers')) {
          void this.refreshMcpServerDefinitions()
        }
      }),
    )
    // Extension-contributed MCP servers changed (install / uninstall / trust /
    // gate setting): refresh the pool mirror. Same live-session semantics as a
    // config edit — next (re)connect picks it up.
    this._register(
      this._extensionMcpServers.onDidChange(() => void this.refreshMcpServerDefinitions()),
    )
    // MCP default-enable overrides changed (storage-backed, user/workspace
    // scope): refresh the pool mirror so the picker's "default" toggles and
    // the next session's wire list reflect the new overrides. Live sessions
    // are NOT reloaded — same semantics as a config edit.
    this._register(this._mcpEnablement.onDidChange(() => void this.refreshMcpServerDefinitions()))
    // Agent-owned MCP files changed on disk (`~/.claude.json`, codex
    // `config.toml`): refresh the pool mirror — same "no live reload"
    // semantics as a settings edit.
    this._register(this._agentMcpConfig.onDidChange(() => void this.refreshMcpServerDefinitions()))
  }

  private _currentCwd(): string | undefined {
    return this._workspace.current?.folder.fsPath
  }

  /**
   * Last-resort cwd when neither the picker, the remembered value, nor an open
   * folder yields one (empty window): the user's home directory. Same semantic
   * as agent deep links (`resolveAgentDeepLinkCwd`). Only reachable for local
   * sessions — an empty window always has an undefined authority, and the
   * remembered-cwd gate accepts only the local memory there.
   */
  private _homeCwd(): string | undefined {
    const ipc = typeof window !== 'undefined' ? window.ipc : undefined
    const home = ipc?.home
    return typeof home === 'string' && home.length > 0 ? home : undefined
  }

  /**
   * Default cwd for sessions created without an explicit one: the directory
   * the most recent session was created with, when it still belongs to this
   * window — same host (authority) and inside the open folder. Stale
   * directories are weeded out asynchronously by the service itself; this
   * read must stay synchronous so `createSession` keeps its sync-publish
   * shape.
   */
  private _rememberedCwd(): string | undefined {
    return rememberedCwdForWindow(
      this._lastSessionCwd.lastCwd(),
      this._workspace.current?.folder,
      this._uriIdentity,
    )
  }

  private _currentAuthority(): string | undefined {
    const folder = this._workspace.current?.folder
    if (!folder || folder.scheme !== REMOTE_SCHEME) return undefined
    return folder.authority || undefined
  }

  private _entryAuthority(entry: AcpSessionHistoryEntry): string | undefined {
    return effectiveEntryAuthority(
      entry,
      this._currentCwd(),
      this._currentAuthority(),
      this._uriIdentity,
    )
  }

  private _historyScope(): SessionHistoryScope {
    const raw = this._config.get<string>(HISTORY_SCOPE_KEY)
    return raw === 'worktree' || raw === 'all' || raw === 'workspace' ? raw : 'worktree'
  }

  /**
   * The user switched (or closed) the workspace folder. All live sessions point
   * at agent processes spawned with the OLD cwd, so we tear them down and let
   * the coordinator re-read the active-session pointer from the new bucket.
   *
   * Order is critical: `_suspendActivePersist` MUST go up *before* clearing
   * `activeSession`, otherwise the autorun fires while activeSession is
   * undefined and writes "remove" into the new bucket — deleting whatever
   * active-id the new workspace actually had stored.
   */
  private async _onWorkspaceSwap(): Promise<void> {
    this._suspendActivePersist = true
    const oldSessions = this._sessionStore.clear()
    this._resumingBySessionId.clear()
    // Resumed sessions are keyed by their durable id, so a leftover snapshot
    // would be picked up by the same id after switching back — pinning a
    // credential the user has since replaced.
    this._authEnvBySession.clear()
    this._providerBindingBySession.clear()
    for (const session of oldSessions) {
      void session.close().catch((err) => {
        this._logger.warn(`close on workspace swap failed: ${(err as Error).message}`)
      })
    }
    // Sessions belong to the OLD cwd; their connections must die immediately so
    // the new workspace doesn't accidentally reuse a process rooted in the old
    // sandbox during the 30s grace window.
    this._client.drainAll()
    try {
      await this._coordinator.onWorkspaceSwap()
    } finally {
      this._suspendActivePersist = false
    }
  }

  tryRestoreActiveSession(): Promise<void> {
    return this._coordinator.tryRestoreActiveSession()
  }

  requestHydrateIfNeeded(): void {
    void this._trackHydrate(this._coordinator.requestHydrate())
  }

  refreshSessions(): Promise<void> {
    return this._trackHydrate(this._coordinator.refresh())
  }

  private _trackHydrate(promise: Promise<void>): Promise<void> {
    this._hydrating.set(true, undefined)
    const settled = promise.finally(() => {
      if (this._hydrateTracked === settled) {
        this._hydrateTracked = null
        this._hydrating.set(false, undefined)
      }
    })
    this._hydrateTracked = settled
    return settled
  }

  getSessionCreateProfiles(): readonly SessionCreateProfile[] {
    return this._createProfiler.lastProfiles()
  }

  async createSession(agentId?: string, options?: IAcpCreateSessionOptions): Promise<IAcpSession> {
    const resolvedAgentId = agentId ?? this._registry.defaultAgentId()
    const profile = this._createProfiler.begin(resolvedAgentId)
    const agentName = this._registry.get(resolvedAgentId).name
    const collapseModes = this._config.get<Record<string, string>>('acp.defaultCollapseModes') ?? {}
    const configuredCollapseMode = collapseModes[resolvedAgentId]
    const initialCollapseMode: CollapseMode = isCollapseMode(configuredCollapseMode)
      ? configuredCollapseMode
      : DEFAULT_COLLAPSE_MODE
    const cwd = options?.cwd ?? this._rememberedCwd() ?? this._currentCwd() ?? this._homeCwd()
    const authority = options?.authority ?? this._currentAuthority()
    const internal = options?.internal === true
    if (cwd !== undefined && !internal && options?.rememberCwd !== false) {
      this._lastSessionCwd.remember(cwd, authority)
    }
    const now = new Date()
    const hh = String(now.getHours()).padStart(2, '0')
    const mm = String(now.getMinutes()).padStart(2, '0')
    const title = options?.title ?? `${agentName} ${hh}:${mm}`
    // The contract can travel either as a generic option or inside the
    // automation profile; the latter is what a resume reads back from history.
    const systemPromptAppend =
      options?.systemPromptAppend ?? options?.automationProfile?.systemPromptAppend

    // Build + publish the session synchronously with a stable local id so the
    // chat UI renders (and accepts input) immediately. The agent process spawn +
    // ACP handshake + session/new run in the background; the user's prompts are
    // queued by AcpSession until attachConnection lands. This is what makes "new
    // session" feel instant instead of blocking for 1-5s on the handshake.
    const session = this._sessionFactory.create({
      id: generateUuid(),
      agentId: resolvedAgentId,
      title,
      collapseMode: initialCollapseMode,
      withTitleService: !internal,
      ...(internal ? { internal: true } : {}),
      ...(internal && options?.internalWritable === true ? { internalWritable: true } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(authority !== undefined ? { authority } : {}),
      ...(options?.aiFix === true ? { suppressConfigDefaults: true } : {}),
      ...(options?.automationProfile !== undefined
        ? { automationProfile: options.automationProfile }
        : {}),
      ...(systemPromptAppend !== undefined ? { systemPromptAppend } : {}),
      ...(internal
        ? {}
        : {
            onCollapseModeChanged: (mode: CollapseMode) =>
              this._persistCollapseMode(resolvedAgentId, mode),
          }),
    })
    this._register(session)
    this._wireAuthGuidance(session)
    this._wireRecovery(session)
    this._wireConfigOptionsCache(session)
    this._wireAutoReviewGuard(session)
    this._wireMcpDrift(session)
    // Optimistic config bar: seed the last-known option bag for this agent
    // (currentValue overridden by the user's saved per-agent defaults) so the
    // config switches render the instant the session appears, instead of
    // popping in 1-5s later when session/new returns the real bag. The real bag
    // replaces this once the handshake lands (see _connectSession).
    const seededOptions = this._seedConfigOptions(resolvedAgentId, options?.configDesiredOverrides)
    if (seededOptions.length > 0) {
      session.setConfigDesired({
        ...this._agentDefaults.getDefaults(resolvedAgentId),
        ...options?.configDesiredOverrides,
      })
      session.seedConfigOptions(seededOptions)
    }
    // A caller-supplied pin must land before _connectSession snapshots the
    // selection for session/new. The drift autorun is inert here (no
    // sessionIdOnAgent yet), so this cannot trigger a spurious reload.
    if (options?.mcpServerNames !== undefined) {
      session.mcpServerSelection.set(options.mcpServerNames, undefined)
    }
    // Seed the rescued draft before activation: the prompt input reads the
    // draft cache once at mount, and registering the session (next line) is
    // what triggers that mount.
    if (options?.promptDraft !== undefined) {
      AcpPromptDraftCache.save(session.id, options.promptDraft)
    }
    this._sessionStore.add(session, {
      activate: options?.activate !== false && !internal,
    })
    this._resolveProvisionalProviderBinding(session, resolvedAgentId, cwd, authority)
    this._telemetry.publicLog('acp.session_created', { agentId: resolvedAgentId })
    if (!internal) this._onDidCreate.fire(session)

    void this._connectSession(session, resolvedAgentId, cwd, authority, profile, options)
    return session
  }

  /** Memoized snapshot read for {@link _builtinAgentDirs}. */
  private _builtinSkillsRoot: Promise<string | undefined> | undefined

  /**
   * `additionalDirectories` seed carrying the editor's bundled agent skills
   * (`<resources>/agent-skills`, laid out as `.claude/skills/...`). Both agent
   * forks discover skills under every additional root, so bundled skills (e.g.
   * `/new-extension`) surface as slash commands in every session. Local
   * sessions only: a remote agent runs on the remote host where this local
   * path does not exist.
   */
  private async _builtinAgentDirs(
    authority: string | undefined,
  ): Promise<{ additionalDirectories?: string[] }> {
    if (authority !== undefined) return {}
    this._builtinSkillsRoot ??= this._envSnapshot.getSnapshot().then(
      (snapshot) => snapshot.builtinAgentSkillsRoot,
      () => undefined,
    )
    const root = await this._builtinSkillsRoot
    return root !== undefined ? { additionalDirectories: [root] } : {}
  }

  /**
   * The `additionalDirectories` wire field: the bundled agent-skills root (local
   * sessions only, via {@link _builtinAgentDirs}) plus any caller-supplied roots
   * (an automated run's `runDir`). A remote agent cannot see local paths, so the
   * bundled root is skipped there — but caller roots already live on the remote
   * host (main creates them per authority) and must still be advertised, or the
   * agent could not write its run directory. Duplicates are collapsed so a
   * caller passing the skills root does not advertise it twice.
   */
  private async _additionalDirectories(
    authority: string | undefined,
    extra: readonly string[] | undefined,
  ): Promise<{ additionalDirectories?: string[] }> {
    const builtin = await this._builtinAgentDirs(authority)
    const merged = [...new Set([...(builtin.additionalDirectories ?? []), ...(extra ?? [])])]
    return merged.length > 0 ? { additionalDirectories: merged } : {}
  }

  /**
   * Extra model candidates (id + known context window) to advertise in the
   * handshake `_meta` for `agentId`, plus the model the agent's own config file
   * picks. Best-effort: candidate resolution failing must never block session
   * creation/resume, so every failure collapses to no candidates and no pick (and
   * the `extraModels` / `modelContextWindow` keys are omitted from `_meta`
   * entirely).
   */
  private async _extraModelsFor(
    agentId: string,
    authority: string | undefined,
    cwd: string | undefined,
  ): Promise<AcpAgentModelCandidates> {
    try {
      return await this._modelCandidates.extraModelsForAgent(agentId, authority, cwd)
    } catch (err) {
      this._logger.warn(`extraModelsForAgent failed: ${(err as Error).message}`)
      return { pick: undefined, candidates: [] }
    }
  }

  /**
   * The codex personal project layer (`<cwd>/.codex/config.local.toml`) is
   * editor-managed — the native Codex CLI never reads it — so every codex
   * handshake must forward it via `_meta.codex.localConfig`. Only codex sessions
   * get it; a missing/relative cwd or a failed read just omits the key.
   */
  private async _codexLocalConfigMeta(
    agentId: string,
    cwd: string | undefined,
    authority: string | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    if (agentId !== 'codex') return undefined
    // The file lives inside the workspace and may have been committed; an
    // untrusted folder could otherwise inject approval/sandbox/MCP settings.
    if (this._workspaceTrust !== undefined && !this._workspaceTrust.isWorkspaceTrusted()) {
      return undefined
    }
    const hostCwd = scopedConfigCwd(cwd, authority)
    if (hostCwd === undefined) return undefined
    try {
      const localConfig = await this._codexConfig.readLayer(
        { scope: 'local', cwd: hostCwd },
        authority,
      )
      return isPlainMetaObject(localConfig) && Object.keys(localConfig).length > 0
        ? localConfig
        : undefined
    } catch (err) {
      this._logger.warn(
        `failed to read codex local config for ${hostCwd}: ${(err as Error).message}`,
      )
      return undefined
    }
  }

  /**
   * The system-prompt append a resumed automated session must carry. It was
   * persisted with the automation origin at creation, so resume re-sends the
   * exact same bytes the agent fork fingerprinted. Only agents advertising the
   * capability receive it; others ran with the contract inlined.
   */
  private _resumeSystemPromptAppend(entry: AcpSessionHistoryEntry): string | undefined {
    const append = entry.automation?.systemPromptAppend
    if (append === undefined) return undefined
    return supportsSystemPromptAppend(this._registry.get(entry.agentId)) ? append : undefined
  }

  /**
   * Warn once per (agent, model) when the codex model a session runs has no known
   * context window ANYWHERE: neither in codex's own catalogue nor in the editor's
   * AI settings. codex then manages it on its 272K fallback, which may be wrong.
   * The warning lives here (not in the fork, which would re-emit it every turn)
   * and points the user at aiSettings.json where they can declare `maxInputTokens`.
   *
   * `knownInCatalog` is the fork's own verdict, read off the session response
   * `_meta` — the only authoritative source, and why this runs AFTER the session
   * call rather than while assembling its params. `true` clears the warning
   * outright: codex knows the window and reports the real value, so asking the
   * user to type a number codex already has would be both noise and a chance to
   * type it wrong. `undefined` (a fork predating the field) keeps the old
   * editor-only judgement.
   *
   * The model judged is the one the session will actually run — the remembered
   * `resumeModel` when there is one, else the config file's pick. With neither
   * there is nothing to name: the fork runs its own default, whose id we do not
   * know, and naming a candidate instead would blame an unrelated model.
   * Matching `contextWindowFor`, a remembered model absent from the candidates
   * counts as unknown UNLESS the user declared its window in `models`
   * (`aiSettings.json`) — that declaration is exactly what this warning asks for,
   * and a subscription session has no provider entry to carry it instead.
   */
  private _maybeWarnMissingContextWindow(
    agentId: string,
    candidates: readonly AcpModelCandidate[],
    resumeModel: string | undefined,
    pick: string | undefined,
    knownInCatalog: boolean | undefined,
    declaredWindows: Readonly<Record<string, number>> | undefined,
  ): void {
    if (agentId !== 'codex') return
    if (knownInCatalog === true) return
    const model = resumeModel ?? pick
    if (model === undefined) return
    if (contextWindowFor(candidates, model, declaredWindows) !== undefined) return
    const dedupeKey = `${agentId}\0${model}`
    if (this._missingWindowWarned.has(dedupeKey)) return
    this._missingWindowWarned.add(dedupeKey)
    this._logger.warn(
      `codex model "${model}" has no known context window (not in codex's catalogue, no maxInputTokens in AI settings) — running on codex's fallback`,
    )
    this._notification.notify({
      severity: Severity.Warning,
      sticky: true,
      message: localize(
        'acp.modelContextWindowUnknown',
        'The context window for "{model}" is unknown, so it runs on a default that may be wrong. Set "maxInputTokens" for it under "models" in aiSettings.json (command: AI: Open Settings JSON).',
        { model },
      ),
    })
  }

  /**
   * Background connect for a freshly created session: spawn + initialize +
   * session/new, then hand the live connection to the session via
   * `attachConnection` (which flushes any queued prompts) and register it in
   * durable history. On failure the session is sealed via `failConnection` and
   * the user is guided to fix auth / sees the error. Throughout the handshake
   * (and after a failure) the session stays visible in the session list via
   * SessionListBody's optimistic pending rows — the durable history row only
   * exists once session/new returns.
   */
  private async _connectSession(
    session: AcpSession,
    resolvedAgentId: string,
    cwd: string | undefined,
    authority: string | undefined,
    profile: ISessionCreateProfileHandle,
    options?: IAcpCreateSessionOptions,
  ): Promise<void> {
    const agentName = this._registry.get(resolvedAgentId).name
    const timeoutMs = this._config.get<number>('acp.startupTimeoutMs') ?? DEFAULT_STARTUP_TIMEOUT_MS
    // The pin is read at the moment session/new is issued so a toggle made
    // while connecting still lands; a later toggle is caught by the drift
    // autorun once the session attaches. The attach snapshot stores the pin
    // itself (not the resolved value) so inheriting sessions never drift
    // against the defaults.
    const selection = session.mcpServerSelection.get()
    profile.step('willResolveMcp')
    const mcpServers = await this._resolveSessionWireMcpServers(
      resolvedAgentId,
      selection,
      true,
      cwd,
      authority,
    )
    profile.step('didResolveMcp')
    let conn: IAcpClientConnection | undefined
    try {
      // Snapshot auth and the provider descriptor before spawning: the agent
      // must launch and be attributed against the same configuration state.
      const authEnv = await this._handshakeAuthEnv(session.id, resolvedAgentId, authority, cwd)
      const providerBinding = await this._captureProviderBinding(
        resolvedAgentId,
        authority,
        cwd,
        authEnv,
      )
      this._rememberProviderBinding(session.id, providerBinding)
      profile.step('willConnect')
      conn = await this._client.connect(resolvedAgentId, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(authority !== undefined ? { authority } : {}),
        profile,
      })
      profile.step('didConnect')
      const activeConn = conn
      const initResult = await withTimeout(activeConn.initializeResult, timeoutMs, 'ACP initialize')
      const { kept, dropped } = filterMcpServersByCapabilities(
        mcpServers,
        initResult.agentCapabilities?.mcpCapabilities,
      )
      this._warnDroppedMcpServers(agentName, dropped)
      const {
        pick,
        candidates: extraModels,
        declaredWindows,
      } = await this._extraModelsFor(resolvedAgentId, authority, cwd)
      // Snapshot the plan-permission policy at the handshake: the value is
      // pinned onto the agent session here, so this is what both sides run.
      const planPolicy = this._handshakePlanPolicy(session.id, resolvedAgentId)
      // Same for the auth env: pinning it keeps a later provider switch from
      // resetting this session's live CLI (see _authEnvBySession).
      const codexLocalConfig = await this._codexLocalConfigMeta(resolvedAgentId, cwd, authority)
      const newParams: NewSessionRequest = {
        cwd: cwd ?? '',
        mcpServers: kept,
        ...(await this._additionalDirectories(authority, options?.additionalDirectories)),
        _meta: withCodexLocalConfigMeta(
          buildNewSessionMeta(
            extraModels,
            pick,
            planPolicy,
            authEnv,
            session.systemPromptAppend,
            declaredWindows,
          ),
          codexLocalConfig,
        ),
      }
      profile.step('willNewSession')
      const result = await withTimeout(
        activeConn.conn.newSession(newParams),
        timeoutMs,
        'ACP session/new',
      )
      profile.step('didNewSession')
      this._maybeWarnMissingContextWindow(
        resolvedAgentId,
        extraModels,
        undefined,
        pick,
        readCodexModelKnownInCatalog(result._meta),
        declaredWindows,
      )
      // The session may have been closed by the user while connecting.
      if (session.status.get() === 'closed') {
        activeConn.dispose()
        return
      }
      activeConn.attachSession(result.sessionId)
      const mcpSeed = kept.map((s) => ({ name: s.name, transport: mcpServerTransport(s) }))
      const initState: IAcpSessionInitState = {
        ...(result.configOptions ? { configOptions: result.configOptions } : {}),
        ...(mcpSeed.length > 0 ? { mcpServers: mcpSeed } : {}),
      }
      // Record the session in persistent history now that we have the agent id.
      // A toggled-while-connecting selection is pinned onto the row here; an
      // untouched session stores nothing (inherit semantics live on read).
      const liveSelection = session.mcpServerSelection.get()
      const persistedSystemPromptAppend = session.systemPromptAppend
      this._history.add({
        agentId: resolvedAgentId,
        sessionIdOnAgent: result.sessionId,
        title: session.title,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(authority !== undefined ? { authority } : {}),
        hasMessages: false,
        ...(liveSelection !== null ? { mcpServerNames: [...liveSelection] } : {}),
        ...(options?.aiFix === true ? { aiFix: true } : {}),
        ...(options?.internal === true ? { internal: true } : {}),
        ...(options?.automationProfile !== undefined
          ? {
              automation: {
                ...options.automationProfile.origin,
                // Persisted so a resume keeps the exact prompt fingerprint and
                // the runDir permission scope.
                ...(persistedSystemPromptAppend !== undefined &&
                options.automationProfile.origin.systemPromptAppend === undefined
                  ? { systemPromptAppend: persistedSystemPromptAppend }
                  : {}),
              },
            }
          : {}),
      })
      profile.step('didHistoryAdd')
      this._mcpSelectionAtAttach.set(session.id, selection)
      // Seed the saved per-agent defaults BEFORE applying the bag so the state
      // machine reconciles it flicker-free (server default → saved value, with
      // no intermediate frame) and queues the real RPC for the agent to adopt.
      session.setConfigDesired({
        ...this._agentDefaults.getDefaults(resolvedAgentId),
        ...options?.configDesiredOverrides,
      })
      session.applyInitState(initState)
      // Snapshot the (reconciled) configOption selections into history so the
      // sidebar can show model / effort on this row even after it stops being
      // live — including the default selection the user never touched.
      this._snapshotConfigToHistory(result.sessionId, session.configOptions.get())
      if (result.configOptions) {
        this._configOptionsCache.set(resolvedAgentId, result.configOptions)
      }
      session.attachConnection(activeConn, result.sessionId)
      this._rememberProviderBinding(result.sessionId, providerBinding)
      void this._recordProviderBinding(session, result.sessionId, providerBinding)
      profile.step('didAttach')
      this._logger.info(formatSessionCreateProfile(profile.end()))
    } catch (err) {
      if (conn) conn.dispose()
      this._discardHandshakePins(session.id)
      const msg = (err as Error).message
      this._logger.warn(
        `createSession failed: ${msg} — ${formatSessionCreateProfile(profile.fail(msg))}`,
      )
      session.failConnection(msg)
      if (isAuthRequiredError(err)) {
        // No usable credentials yet — point the user straight at the
        // Authentication panel instead of a dead-end error toast.
        this._authGuidance.promptSessionStartAuth()
      } else {
        this._notification.notify({
          severity: Severity.Error,
          message: localize('acp.sessionStartFailed', 'Failed to start agent session: {msg}', {
            msg,
          }),
        })
      }
      this._telemetry.publicLogError('acp.session_create_failed', {
        agentId: resolvedAgentId,
        error: msg,
      })
    }
  }

  /**
   * Mirror the current configOption selections (value + friendly label) onto the
   * durable history row so the sidebar can show model / effort after the session
   * stops being live. Snapshots the default selection too — the per-option
   * `setHistoryConfigOption` only fires on a *user-driven* change, so without
   * this a never-touched session would persist no model/effort at all.
   */
  private _snapshotConfigToHistory(
    sessionIdOnAgent: string,
    options: readonly SessionConfigOption[],
  ): void {
    const { values, labels } = snapshotConfigSelections(options)
    for (const [configId, value] of Object.entries(values)) {
      this._history.setHistoryConfigOption(sessionIdOnAgent, configId, value, labels[configId])
    }
  }

  /**
   * Find a live session by either its stable local id or its agent-issued
   * sessionId. Callers may hold either: the local id is used by freshly-created
   * sessions / editor inputs opened in this run, while the agent id is what
   * history rows, persisted editor inputs, and protocol notifications carry.
   */
  private _findSession(sessionId: string): AcpSession | undefined {
    return this._sessionStore.find(sessionId)
  }

  setActive(sessionId: string): void {
    this._sessionStore.setActive(sessionId)
  }

  async resumeSession(sessionId: string, options?: { activate?: boolean }): Promise<IAcpSession> {
    const activate = options?.activate !== false
    // Concurrent callers (e.g. AcpSessionEditor's useEffect + a sidebar click
    // landing in the same frame) must dedupe — otherwise both race past the
    // existing-session check and we spawn two agent subprocesses, the second
    // of which overwrites the first in _sessions and corrupts the routing
    // map. The in-flight promise is settled before being removed.
    const inflight = this._resumingBySessionId.get(sessionId)
    if (inflight) {
      // The first caller's activation choice must not leak to later callers: a
      // non-activating mobile resume can win the race, and the PC caller that
      // joins it still expects the session to become active.
      const resumed = await inflight
      if (activate) this.setActive(resumed.id)
      return resumed
    }
    const existing = this._findSession(sessionId)
    if (existing && isResidentLive(existing)) {
      if (activate) this.setActive(existing.id)
      // Dormant: the session object, its timeline and its tab are all intact —
      // only the agent process is gone. Wake it in place rather than building a
      // SECOND session for the same durable id: a session created in this run
      // has a local uuid that differs from its agent id, so the store's
      // replace-by-local-id would not find the dormant instance and both would
      // live on, with the registry's lookup order handing every notification to
      // the stale one. Fire-and-forget so the tab opens immediately; the
      // recovery bar reports the wake.
      if (existing.isDormant.get()) void existing.ensureAwake()
      return existing
    }
    const promise = this._resumeSessionInner(sessionId, {
      readOnly: false,
      activate,
    }).finally(() => {
      this._resumingBySessionId.delete(sessionId)
    })
    this._resumingBySessionId.set(sessionId, promise)
    return promise
  }

  async resumeSessionReadOnly(sessionId: string): Promise<IAcpSession> {
    // Dedupe with the same in-flight map as resumeSession: a read-only preview
    // and a (hypothetical) live resume for the same id must never both spawn.
    const inflight = this._resumingBySessionId.get(sessionId)
    if (inflight) return inflight
    const existing = this._findSession(sessionId)
    if (existing && isResidentLive(existing)) {
      // Already live (read-only or not): reuse it. Do NOT setActive — a foreign
      // preview must not steal the current worktree's active session. A dormant
      // session is reused as-is and deliberately NOT woken: a read-only view
      // needs no agent process, and spawning one would undo the idle reclaim.
      return existing
    }
    const promise = this._resumeSessionInner(sessionId, { readOnly: true }).finally(() => {
      this._resumingBySessionId.delete(sessionId)
    })
    this._resumingBySessionId.set(sessionId, promise)
    return promise
  }

  /**
   * Take the next slot in {@link _replayQueue}, resolving to the release
   * callback once the previous replay has finished. Callers MUST release in a
   * `finally` — a leaked slot stalls every later resume. Nothing between
   * acquire and release may itself resume a session, or the queue deadlocks;
   * the load RPC it wraps is bounded by `withTimeout`.
   */
  private _acquireReplaySlot(): Promise<() => void> {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const waitFor = this._replayQueue
    const settled = waitFor.catch(() => undefined)
    this._replayQueue = settled.then(() => held)
    return settled.then(() => release)
  }

  private async _resumeSessionInner(
    sessionId: string,
    options: {
      readOnly: boolean
      activate?: boolean
      withTitleService?: boolean
      internal?: boolean
    },
  ): Promise<IAcpSession> {
    const { readOnly } = options
    try {
      await this._sessionFactory.messageAttachments.initialize()
    } catch {
      // A broken sidecar must not make the agent transcript itself unreadable.
    }
    try {
      await this._sessionFactory.throughput.initialize()
    } catch {
      // Restored history stays readable without throughput metrics.
    }
    // History hydration is fire-and-forget at bootstrap; on editor restart the
    // restored AcpSessionEditorInput triggers an auto-resume via useEffect that
    // races with the load. Wait for hydration so a transient empty-state
    // lookup doesn't masquerade as a genuine "unknown id".
    //
    // The scroll-state cache hydrates in parallel: ChatScroll mounts mid-replay
    // (the spinner is replaced by the first replayed row), reads its saved
    // position exactly once at mount, and must not race the store read. Waiting
    // on the cache singleton avoids threading another dependency through this
    // constructor (and its dozens of test construction sites).
    const [historyResult] = await Promise.allSettled([
      this._history.initialize(),
      AcpChatViewStateCache.whenHydrated(),
    ])
    // Never reconcile against an unhydrated/empty history copy: a failed load
    // would otherwise look like "every session was deleted" and wipe all
    // persisted throughput partitions.
    if (historyResult.status === 'fulfilled') {
      const persistedIds = new Set<string>()
      for (const persisted of this._history.list()) {
        persistedIds.add(persisted.id)
        persistedIds.add(persisted.sessionIdOnAgent)
      }
      this._sessionFactory.throughput.pruneMissingSessions(persistedIds)
    }
    const entry = this._history.get(sessionId)
    if (!entry) {
      throw new Error(`Unknown agent session id: ${sessionId}`)
    }
    const internal = entry.internal === true || options.internal === true
    // Split-brain guard: a session carries the cwd it was created in. Resuming it
    // here would spawn the agent against that cwd while this window's views stay
    // on the open folder. If the session belongs to a different worktree, refuse
    // to spawn — the UI routes the user through cross-worktree activation. cwd
    // undefined (legacy/global) is treated as "belongs here" to stay compatible.
    // Skipped for read-only previews: a `session/load` replay has no side effects
    // on the foreign worktree, so viewing its history across the boundary is safe.
    const currentCwd = this._currentCwd()
    const currentAuthority = this._currentAuthority()
    const effectiveAuthority = this._entryAuthority(entry)
    const cwd = entry.cwd
    if (
      !readOnly &&
      cwd !== undefined &&
      isForeignWorkspaceSession(entry, currentCwd, currentAuthority, this._uriIdentity)
    ) {
      this._logger.info(
        `[acp] refusing cross-worktree resume of ${sessionId}: session cwd=${cwd} authority=${effectiveAuthority ?? 'local'} current=${currentCwd} authority=${currentAuthority ?? 'local'}`,
      )
      throw new AcpForeignWorktreeError(sessionId, cwd, currentCwd)
    }
    // A session reopened after a true close picks up the current credentials,
    // exactly like a new session. Pin them before spawn so the process and the
    // provider descriptor both run against this single snapshot.
    const authEnv = await this._handshakeAuthEnv(
      entry.sessionIdOnAgent,
      entry.agentId,
      effectiveAuthority,
      cwd,
    )
    const providerBinding = await this._captureProviderBinding(
      entry.agentId,
      effectiveAuthority,
      cwd,
      authEnv,
    )
    this._rememberProviderBinding(entry.sessionIdOnAgent, providerBinding)
    let conn: IAcpClientConnection
    try {
      conn = await this._client.connect(entry.agentId, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(effectiveAuthority !== undefined ? { authority: effectiveAuthority } : {}),
        leaseFor: entry.sessionIdOnAgent,
      })
    } catch (err) {
      // connect() now bounds the spawn+initialize handshake, so a stall surfaces
      // here as a rejection instead of an infinite "Resuming agent session…"
      // spinner. _onResumeFailure decides whether to surface this (real session)
      // or discard it silently (empty session the agent never persisted);
      // resumeSession's `finally` then clears the in-flight dedup entry so the
      // poisoned promise can no longer make every later Retry/switch a no-op.
      this._discardHandshakePins(entry.sessionIdOnAgent)
      this._onResumeFailure(entry, err, readOnly)
    }
    const timeoutMs = this._config.get<number>('acp.startupTimeoutMs') ?? DEFAULT_STARTUP_TIMEOUT_MS
    // MCP waterfall: session pin (history row) → inherit the non-disabled
    // pool. Resolved once here and applied identically to the session
    // view-model, the attach snapshot, and the wire list.
    const mcpSelection = entry.mcpServerNames !== undefined ? entry.mcpServerNames : null
    let session: AcpSession | undefined
    let registered = false
    let releaseReplaySlot: (() => void) | undefined
    try {
      const initResult = await withTimeout(conn.initializeResult, timeoutMs, 'ACP initialize')
      if (initResult.agentCapabilities?.loadSession !== true) {
        throw new Error('Agent does not advertise agentCapabilities.loadSession — cannot resume')
      }
      const title = entry.title
      // Automated sessions get the persisted static contract back on every
      // resume: it is byte-identical by construction, so the fork's fingerprint
      // matches the session created before the editor restart.
      const systemPromptAppend = this._resumeSystemPromptAppend(entry)
      // Construct the AcpSession BEFORE session/load so any session/update
      // notifications the agent emits during replay route to the right
      // session. Resumed sessions are keyed by the agent-issued id (id ===
      // sessionIdOnAgent) — they are durable and already known. attachConnection
      // (below) sets sessionIdOnAgent so routing works during the load replay.
      const persistedThroughput = this._sessionFactory.throughput.getSnapshot(
        entry.sessionIdOnAgent,
      )
      session = this._sessionFactory.create({
        id: entry.sessionIdOnAgent,
        agentId: entry.agentId,
        title,
        initState: {
          ...(entry.usage ? { usage: entry.usage } : {}),
          ...(entry.plan && entry.plan.length > 0 ? { plan: entry.plan } : {}),
          ...(entry.accumulatedRunningMs
            ? { accumulatedRunningMs: entry.accumulatedRunningMs }
            : {}),
          mcpServerSelection: mcpSelection === null ? null : [...mcpSelection],
          ...(persistedThroughput !== undefined ? { throughput: persistedThroughput } : {}),
        },
        collapseMode: isCollapseMode(entry.collapseMode)
          ? entry.collapseMode
          : DEFAULT_COLLAPSE_MODE,
        // No title service on resume: restored sessions already carry a durable
        // title, so we must not regenerate (and overwrite) it on the next turn.
        // Side tasks are the exception — their row title is only the quote-label
        // placeholder, so the first turn should derive/generate the real one.
        withTitleService: options.withTitleService === true && !internal,
        readOnly,
        ...(internal ? { internal: true } : {}),
        // A read-only preview or a resumed remote session runs on the entry's
        // host, which need not be this window's — cost must follow the entry.
        ...(cwd !== undefined ? { cwd } : {}),
        ...(effectiveAuthority !== undefined ? { authority: effectiveAuthority } : {}),
        // AI Fix sessions keep their defaults-write isolation across restarts,
        // and so do side tasks: their rows carry editor-forced values (the
        // read-only mode pin, the configured side-task model) that the state
        // machine pushes back to the agent. Unsuppressed, those pushes would
        // `setDefault()` the pins onto every future session of the agent — the
        // side task would silently redefine that agent's defaults.
        ...(entry.aiFix === true || entry.sideTaskOf !== undefined
          ? { suppressConfigDefaults: true }
          : {}),
        // A resumed automated session keeps the restricted permission policy;
        // its serializable origin (incl. runDir scope) comes from history and
        // the rest of the profile falls back to the safe defaults.
        ...(entry.automation !== undefined
          ? { automationProfile: createRestoredAutomationProfile(entry.automation) }
          : {}),
        ...(systemPromptAppend !== undefined ? { systemPromptAppend } : {}),
        ...(internal
          ? {}
          : {
              onCollapseModeChanged: (mode: CollapseMode) =>
                this._persistCollapseMode(entry.agentId, mode),
            }),
      })
      session.setProviderBindings(sessionProviderBindingState(entry.providerBindings ?? []))
      session.attachConnection(conn, entry.sessionIdOnAgent)
      this._register(session)
      this._wireAuthGuidance(session)
      this._wireRecovery(session)
      this._wireConfigOptionsCache(session)
      this._wireAutoReviewGuard(session)
      // Snapshot the attach-time pin BEFORE wiring the drift autorun: `autorun`
      // runs synchronously on creation, and `attachConnection` above may already
      // have flipped the status to 'idle'. A missing snapshot makes a pinned
      // session (history row `mcpServerNames`) read as drifted and reload itself
      // on every resume — the false reload toasts "MCP servers changed", steals
      // the active pointer (its resumeSession defaults to activate:true), and
      // destroys a just-forked side task's quote prefill. Store the selection
      // itself, not the resolved wire list, so capability-dropped servers cannot
      // false-positive (same rule as the create path).
      this._mcpSelectionAtAttach.set(session.id, session.mcpServerSelection.get())
      this._wireMcpDrift(session)
      const captured = session
      // Read-only foreign previews register so getById/timeline work, but must
      // not become the active session — that belongs to the current worktree.
      // Side tasks likewise stay inactive: the caller opens them in a
      // right-split tab without stealing the parent chat's active slot.
      const prior = this._sessionStore.replace(captured, {
        activate: options.activate !== false && !readOnly && !internal,
      })
      registered = true
      prior?.dispose()

      // The session is now registered, so getById hits and the editor swaps the
      // "Resuming…" placeholder for ChatBody — but the timeline is still empty
      // until session/load replays it below. Mark the replay so ChatBody keeps
      // showing a loading placeholder instead of flashing the empty-session hint.
      //
      // Everything that configures how the replay lands is set up here, BEFORE
      // taking a turn in the replay queue: the session is already routable, so
      // an update arriving while we wait must meet a fully-armed session.
      session.beginHistoryReplay()
      // Prompts retracted by a cancel-restore stay in the agent transcript —
      // filter them (and their interruption marker) out of the replay so the
      // reloaded timeline matches what the user saw after cancelling.
      session.setRetractedMessageIds(entry.retractedMessageIds)
      // Side tasks: the fork exists only as agent-side context — drop the
      // baseline replay from the timeline so the child looks like a fresh chat.
      // The flag lives on the history row (not a resume option) so it also
      // covers later reopens — restarts and closed-tab resumes, where no fork
      // caller is around to pass the option. The anchor (the side task's first
      // own prompt id, recorded by sendPrompt) lifts the suppression at the
      // replay boundary so the side task's own turns still land. The rewind
      // replay arms itself the same way off the row (AcpSession._beginRewindReplay).
      if (entry.sideTaskOf !== undefined) {
        session.suppressReplayToTimeline(entry.sideTaskAnchorMessageId)
      }

      const mcpServers = await this._resolveSessionWireMcpServers(
        entry.agentId,
        mcpSelection,
        true,
        cwd,
        effectiveAuthority,
      )
      const { kept, dropped } = filterMcpServersByCapabilities(
        mcpServers,
        initResult.agentCapabilities?.mcpCapabilities,
      )
      this._warnDroppedMcpServers(this._registry.get(entry.agentId).name, dropped)
      const mcpSeed = kept.map((s) => ({ name: s.name, transport: mcpServerTransport(s) }))
      if (mcpSeed.length > 0) session.applyInitState({ mcpServers: mcpSeed })
      const {
        pick,
        candidates: extraModels,
        declaredWindows,
      } = await this._extraModelsFor(entry.agentId, effectiveAuthority, cwd)
      // Resumed sessions are keyed by their durable id (id === sessionIdOnAgent),
      // so that is where a fork seeded its policy: the load below re-uses it and
      // the fork's first plan-mode request is judged by the same setting the
      // fork was created under.
      const planPolicy = this._handshakePlanPolicy(entry.sessionIdOnAgent, entry.agentId)
      const codexLocalConfig = await this._codexLocalConfigMeta(
        entry.agentId,
        cwd,
        effectiveAuthority,
      )
      const loadParams: LoadSessionRequest = {
        sessionId: entry.sessionIdOnAgent,
        cwd: cwd ?? '',
        mcpServers: kept,
        ...(await this._builtinAgentDirs(effectiveAuthority)),
        _meta: withCodexLocalConfigMeta(
          buildResumeMeta(
            entry,
            extraModels,
            planPolicy,
            authEnv,
            systemPromptAppend,
            declaredWindows,
          ),
          codexLocalConfig,
        ),
      }
      // Replays take turns across sessions (see _replayQueue). The slot wraps
      // only the session/load RPC — the spawn/initialize handshake above and
      // the replay setup below it still overlap freely, so what a user waits
      // for is transcript streaming, not another session's process startup.
      releaseReplaySlot = await this._acquireReplaySlot()
      const loadResult = await withTimeout(
        conn.conn.loadSession(loadParams),
        timeoutMs,
        'ACP session/load',
      )
      void this._recordProviderBinding(session, entry.sessionIdOnAgent, providerBinding)
      this._maybeWarnMissingContextWindow(
        entry.agentId,
        extraModels,
        entry.configOptions?.['model'],
        pick,
        readCodexModelKnownInCatalog(loadResult?._meta),
        declaredWindows,
      )
      // Replay finished: timeline is now populated, so ChatBody can render the
      // history (or the genuine empty-session hint if this session truly has none).
      session.endHistoryReplay()
      // Per-session history wins over per-agent defaults: a user who picked
      // distinct values for a specific session expects them on resume even if
      // the global default has since changed. Seed BEFORE applying the bag so
      // the state machine reconciles it flicker-free; the connection is already
      // attached here, so applyInitState flushes the resulting RPCs immediately.
      session.setConfigDesired({
        ...this._agentDefaults.getDefaults(entry.agentId),
        ...(entry.configOptions ?? {}),
      })
      if (loadResult?.configOptions) {
        session.applyInitState({ configOptions: loadResult.configOptions })
        this._snapshotConfigToHistory(entry.sessionIdOnAgent, session.configOptions.get())
        this._configOptionsCache.set(entry.agentId, loadResult.configOptions)
      }
      this._telemetry.publicLog('acp.session_resumed', {
        agentId: entry.agentId,
      })
      if (!internal) this._onDidCreate.fire(session)
      return session
    } catch (err) {
      if (registered && session) {
        const captured = session
        // Rollback: drop the partial session before bubbling the error.
        this._sessionStore.remove(captured.id)
        captured.dispose()
      } else {
        conn.dispose()
      }
      // Nothing is registered yet, so both the seed and the snapshot await'ed
      // above belong to this failed attempt only.
      this._discardHandshakePins(entry.sessionIdOnAgent)
      // `return` (the helper is `never`): with a `finally` present TS no longer
      // infers the catch block as terminating on its own.
      return this._onResumeFailure(entry, err, readOnly)
    } finally {
      releaseReplaySlot?.()
    }
  }

  /**
   * Subscribe to a session's `onDidRequireAuth` and surface a single actionable
   * notification routing the user to the Authentication settings. The agent only
   * raises authRequired once the first prompt is sent (session creation itself
   * succeeds), so this is the path that catches an unconfigured agent in practice.
   * The cooldown that collapses bursts lives in IAcpAuthGuidanceService.
   */
  private _wireAuthGuidance(session: IAcpSession): void {
    const prompt = this._authGuidance.createSessionAuthPrompt(session.agentId)
    this._register(session.onDidRequireAuth(prompt))
  }

  /**
   * Hot-reconnect orchestration. When a live session's agent process dies
   * (crash) or wedges (watchdog stall), the session parks itself in
   * `connecting` and fires `onDidLoseConnection`; this loop re-handshakes in
   * place — fresh spawn (the pool dropped the dead entry) + `session/resume`
   * against the same durable id, which restores the agent-side context
   * WITHOUT replaying history (the local timeline is already complete). On
   * success the session reattaches and resumes its interrupted turn; on
   * exhaustion it seals to `errored` with a manual-retry affordance.
   */
  private _wireRecovery(session: AcpSession): void {
    this._register(session.onDidLoseConnection((e) => void this._reconnectSession(session, e)))
  }

  /**
   * Resolve a session for an explicit user action, waking it first when the idle
   * reaper had stopped its agent process. The single place the wake tier is
   * applied on the facade, so `forkSideTask` / `rewindSession` / activation all
   * behave identically instead of each re-deriving "is this connection dead?".
   *
   * Returns undefined when there is nothing to operate on: no resident session,
   * a read-only foreign preview (must never spawn against another worktree), a
   * session the user closed, or a wake that failed. The caller decides the
   * failure shape — throw for a destructive action, degrade quietly otherwise.
   */
  private async _awakeSession(sessionId: string): Promise<AcpSession | undefined> {
    const session = this._findSession(sessionId)
    if (!session || session.readOnly) return undefined
    const outcome = await session.ensureAwake()
    return outcome === 'closed' || outcome === 'failed' ? undefined : session
  }

  private async _reconnectSession(
    session: AcpSession,
    event: AcpConnectionLostEvent,
  ): Promise<void> {
    if (this._reconnectingSessions.has(session.id)) return
    return this._reconnectSessionHeld(session, event)
  }

  /**
   * Runs the recovery loop with this session's pins held for its whole duration:
   * a failed handshake inside the loop must not release a credential the next
   * attempt (and a cold reopen of a row that outlives the budget) still runs on.
   * The pins read for the handshake are covered by the same hold, whichever id
   * they were keyed to.
   */
  private async _reconnectSessionHeld(
    session: AcpSession,
    event: AcpConnectionLostEvent,
  ): Promise<void> {
    this._reconnectingSessions.add(session.id)
    const durable = session.sessionIdOnAgent.get()
    this._holdPinKeys(session, durable)
    try {
      // Mutable across retries: an empty-session rebuild (see `rebuild` below)
      // moves the session onto a NEW durable id, and a retry after that point
      // must look the history row up under the new key — reading the dead id
      // would find nothing, fall back to `session/resume` against a session the
      // agent no longer has, and burn the whole recovery budget.
      let sid = session.sessionIdOnAgent.get()
      if (sid === undefined) {
        // Never attached — there is no durable session to resume against.
        session.sealRecoveryFailure('connection lost before the session was established')
        return
      }
      // A stalled process is alive but wedged: kill it so the reconnect below
      // spawns fresh instead of reattaching to the same wedged turn. A restart
      // must kill it for the same reason plus one more — `connect()` leases from
      // a refcounted pool keyed by agentId+cwd, so without evicting we would
      // re-lease the *same* process and its spawn env (the whole point of the
      // restart) would never change. Other sessions sharing the pooled process
      // crash out and recover on their own `onDidLoseConnection`.
      if (event.reason === 'stalled' || event.reason === 'restart') {
        const stalledEntry = this._history.get(sid)
        this._client.killConnectionFor(session.agentId, stalledEntry?.cwd, stalledEntry?.authority)
      }
      const timeoutMs =
        this._config.get<number>('acp.startupTimeoutMs') ?? DEFAULT_STARTUP_TIMEOUT_MS
      const agentName = this._registry.get(session.agentId).name
      let lastError = 'unknown error'
      for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS; attempt++) {
        if (session.status.get() === 'closed' || !session.isReconnecting) return
        session.recovery.set({
          phase: 'reconnecting',
          attempt,
          maxAttempts: MAX_RECOVERY_ATTEMPTS,
          reason: event.reason,
        })
        try {
          const entry = this._history.get(sid)
          const cwd = entry?.cwd ?? this._currentCwd() ?? this._homeCwd()
          const authority = entry?.authority ?? this._currentAuthority()
          // An EMPTY session (created but never messaged) has no agent-side
          // transcript, so `session/resume` can only answer resourceNotFound —
          // three attempts of that burn the recovery budget and seal the session
          // as "automatic recovery failed". Rebuild it with `session/new`
          // instead: the local session object, its editor tab, draft and config
          // all survive; only the durable id moves (see `rebuiltSessionId`).
          // A side task is excluded by the predicate: it has a transcript.
          const rebuild = isTranscriptlessEmptyRow(entry)
          if (rebuild) {
            this._logger.info(
              `session ${sid} has no agent-side transcript — rebuilding with session/new instead of resume`,
            )
          }
          // Reconnect keeps the credentials the session started under. For
          // Claude the binding also stays fixed to the original snapshot; for
          // Codex, which re-reads config on spawn, resolve the fresh binding so
          // a genuine switch is appended rather than silently rewritten.
          const authEnv = await this._handshakeAuthEnv(session.id, session.agentId, authority, cwd)
          const providerBinding =
            (isClaudeAgent(session.agentId)
              ? this._lookupProviderBinding(session.id, sid)
              : undefined) ??
            (await this._captureProviderBinding(session.agentId, authority, cwd, authEnv))
          if (isClaudeAgent(session.agentId)) {
            this._rememberProviderBinding(session.id, providerBinding)
          }
          const conn = await this._client.connect(session.agentId, {
            ...(cwd !== undefined ? { cwd } : {}),
            ...(authority !== undefined ? { authority } : {}),
            // A rebuild learns its durable id only from session/new, so the
            // lease's terminal-ownership tag is set by `attachSession` below —
            // pre-binding the dead id here would strand its terminals.
            ...(rebuild ? {} : { leaseFor: sid }),
            silent: true,
          })
          try {
            const initResult = await withTimeout(conn.initializeResult, timeoutMs, 'ACP initialize')
            if (!rebuild && initResult.agentCapabilities?.loadSession !== true) {
              throw new Error(`${agentName} does not support session/resume — cannot reconnect`)
            }
            const { kept, dropped } = filterMcpServersByCapabilities(
              await this._resolveSessionWireMcpServers(
                session.agentId,
                session.mcpServerSelection.get(),
                attempt === 1,
                cwd,
                authority,
              ),
              initResult.agentCapabilities?.mcpCapabilities,
            )
            this._warnDroppedMcpServers(agentName, dropped)
            const {
              pick,
              candidates: extraModels,
              declaredWindows,
            } = await this._extraModelsFor(session.agentId, authority, cwd)
            const agentDirs = await this._builtinAgentDirs(authority)
            // Reconnect keeps the session's original snapshot — the mid-session
            // setting may have changed, but this session's CLI side is
            // re-created from the same value it started with.
            const planPolicy = this._handshakePlanPolicy(session.id, session.agentId)
            const codexLocalConfig = await this._codexLocalConfigMeta(
              session.agentId,
              cwd,
              authority,
            )
            let rebuiltSessionId: string | undefined
            // The SDK types these as `T | null` (absent bag), so keep the null
            // and gate on `!= null` at the applyInitState call below.
            let reportedConfigOptions: readonly SessionConfigOption[] | null | undefined
            let knownInCatalog: boolean | undefined
            if (rebuild) {
              const newResult = await withTimeout(
                conn.conn.newSession({
                  cwd: cwd ?? '',
                  mcpServers: kept,
                  ...agentDirs,
                  _meta: withCodexLocalConfigMeta(
                    buildNewSessionMeta(
                      extraModels,
                      pick,
                      planPolicy,
                      authEnv,
                      session.systemPromptAppend,
                      declaredWindows,
                    ),
                    codexLocalConfig,
                  ),
                }),
                timeoutMs,
                'ACP session/new',
              )
              rebuiltSessionId = newResult.sessionId
              reportedConfigOptions = newResult.configOptions
              knownInCatalog = readCodexModelKnownInCatalog(newResult._meta)
            } else {
              const resumeResult = await withTimeout(
                conn.conn.resumeSession({
                  sessionId: sid,
                  cwd: cwd ?? '',
                  mcpServers: kept,
                  ...agentDirs,
                  _meta: withCodexLocalConfigMeta(
                    buildResumeMeta(
                      entry,
                      extraModels,
                      planPolicy,
                      authEnv,
                      session.systemPromptAppend,
                      declaredWindows,
                    ),
                    codexLocalConfig,
                  ),
                }),
                timeoutMs,
                'ACP session/resume',
              )
              reportedConfigOptions = resumeResult.configOptions
              knownInCatalog = readCodexModelKnownInCatalog(resumeResult._meta)
            }
            this._maybeWarnMissingContextWindow(
              session.agentId,
              extraModels,
              rebuild ? undefined : entry?.configOptions?.['model'],
              pick,
              knownInCatalog,
              declaredWindows,
            )
            if (session.status.get() === 'closed' || !session.isReconnecting) {
              conn.dispose()
              return
            }
            const attachId = rebuiltSessionId ?? sid
            // The rebuilt agent session re-seeds its config from settings.json
            // (runtime mode/effort/etc. are lost; only the model survives via
            // SDK live state). Re-seed the state machine with the session's
            // saved selections exactly like the startup-resume path does, so
            // the reconciled bag keeps showing the user's values and queues the
            // push-back RPCs the attach below flushes onto the agent.
            session.setConfigDesired({
              ...this._agentDefaults.getDefaults(session.agentId),
              ...(entry?.configOptions ?? {}),
            })
            if (reportedConfigOptions != null) {
              session.applyInitState({ configOptions: reportedConfigOptions })
            }
            // Move the durable history row onto the new id immediately BEFORE
            // the attach, so everything the attach touches (title/first-prompt
            // backfill, the active-session pointer autorun) already sees the new
            // key, while nothing that could still throw runs in between — a
            // throw after the rekey would leave the row on the new id and the
            // session on the old one. The row keeps its title/config/cwd/MCP
            // pin, so the rebuild is invisible to the session list. `sid` moves
            // too: a later retry must look the row up under the live key.
            if (rebuiltSessionId !== undefined) {
              this._history.rekey(sid, rebuiltSessionId)
              this._sessionFactory.messageAttachments.removeSession(sid)
              this._sessionFactory.throughput.removeSession(sid)
              this._logger.info(`rebuilt empty session ${sid} as ${rebuiltSessionId} on restart`)
              sid = rebuiltSessionId
            }
            conn.attachSession(attachId)
            session.reattachConnection(conn, attachId)
            this._rememberProviderBinding(sid, providerBinding)
            void this._recordProviderBinding(session, sid, providerBinding)
            this._mcpSelectionAtAttach.set(session.id, session.mcpServerSelection.get())
          } catch (err) {
            conn.dispose()
            throw err
          }
          this._telemetry.publicLog('acp.session_recovered', {
            agentId: session.agentId,
            reason: event.reason,
            attempts: attempt,
          })
          session.recovery.clear()
          // The re-asserted config (mode/model) must land on the rebuilt agent
          // before the interrupted turn resumes — otherwise the continuation
          // prompt races ahead of the push-back and runs under the reset
          // defaults (e.g. asking for permission again after bypass was on).
          await session.whenConfigOptionsSettled()
          // Resume the turn that was in-flight when the connection died.
          await session.continueInterruptedTurn()
          return
        } catch (err) {
          lastError = (err as Error).message
          this._logger.warn(
            `reconnect attempt ${attempt}/${MAX_RECOVERY_ATTEMPTS} for ${sid} failed: ${lastError}`,
          )
          if (attempt < MAX_RECOVERY_ATTEMPTS) {
            const delay = recoveryBackoffMs(attempt + 1)
            session.recovery.set({
              phase: 'reconnecting',
              attempt: attempt + 1,
              maxAttempts: MAX_RECOVERY_ATTEMPTS,
              reason: event.reason,
              nextAttemptAt: Date.now() + delay,
            })
            // Wakes early on cancelRecovery/close; the loop re-checks liveness.
            await session.recovery.sleep(delay).catch(() => {})
          }
        }
      }
      this._logger.warn(`reconnect exhausted for ${sid}: ${lastError}`)
      session.sealRecoveryFailure(
        `Agent connection lost and automatic reconnect failed: ${lastError}`,
      )
      this._telemetry.publicLogError('acp.session_recovery_failed', {
        agentId: session.agentId,
        reason: event.reason,
        error: lastError,
      })
    } finally {
      this._reconnectingSessions.delete(session.id)
      // A connection lost while this loop was finishing (after the reattach
      // cleared the session's latch) had its onDidLoseConnection swallowed by
      // the dedup above. Re-run so the session isn't stranded in `connecting`
      // forever. Healthy outcomes (reattached / sealed / closed / cancelled)
      // all leave isReconnecting false, so this is a no-op for them.
      if (session.isReconnecting && session.status.get() !== 'closed') {
        const st = session.recoveryState.get()
        // Preserve `stalled`/`restart` — collapsing either to `crash` skips the
        // pool eviction above, which for a restart means silently re-leasing the
        // old process with the old spawn env.
        const carried =
          st?.phase === 'reconnecting' && (st.reason === 'stalled' || st.reason === 'restart')
            ? st.reason
            : 'crash'
        void this._reconnectSession(session, { reason: carried })
      }
    }
  }

  /**
   * Stall watchdog: a session stuck in `running` with no inbound update for
   * `acp.turnStallTimeoutMs` (default 10min, 0 disables) is treated like a
   * crash — the agent process is alive but its turn is wedged (e.g. a hung
   * subprocess the agent spawned), so it is killed and hot-reconnected.
   * Sessions with a pending automatic-retry (backoff) attempt are skipped:
   * their wait is expected silence, not a wedge. Sessions awaiting user input
   * (AskUserQuestion / permission card) are also skipped: the wire is silent
   * while the user thinks, and that wait is unbounded by nature. So are
   * sessions running a compaction: the fork reports its lifecycle via
   * ext-notifications, never session/update, so the wire stays quiet for as
   * long as it takes.
   */
  private _startStallWatchdog(): void {
    const interval = setInterval(() => {
      this._checkStalledSessions()
      this._reclaimIdleConnections()
    }, STALL_WATCHDOG_TICK_MS)
    this._register({ dispose: () => clearInterval(interval) })
  }

  private _checkStalledSessions(): void {
    const stallMs = this._config.get<number>('acp.turnStallTimeoutMs') ?? DEFAULT_STALL_TIMEOUT_MS
    if (stallMs <= 0) return
    const now = Date.now()
    for (const session of this._sessionStore.sessions.get()) {
      if (!(session instanceof AcpSession)) continue
      if (session.readOnly || session.status.get() !== 'running') continue
      // A session mid-backoff has a real pending automatic attempt — its wait
      // is bounded by the countdown, so exempt it. No pending timer means
      // either the retry loop already unwound (a leftover state) or its
      // attempt is on the wire waiting for output; neither provides a bounded
      // wait, so both must fall back to the stall watchdog instead of being
      // exempted forever.
      if (session.recovery.hasPending) continue
      // Awaiting user input (question / permission card) is expected silence —
      // the agent is demonstrably alive (it just asked), and the wait lasts as
      // long as the user thinks.
      if (session.pendingElicitation.get() !== undefined) continue
      if (session.pendingPermission.get() !== undefined) continue
      // A running compaction is expected silence too: its lifecycle arrives
      // via ext-notifications rather than session/update, so it never bumps
      // lastActivityAt mid-run no matter how long it takes.
      if (session.compactionInProgress) continue
      // An autonomous follow-up turn (background-task wakeup) holds no prompt
      // RPC, so there is nothing to abort and resume — declaring it stalled
      // would kill a working turn. `_universe/background_activity` snapshots
      // keep lastActivityAt fresh while it runs.
      if (session.autonomousTurnActive) continue
      const silentMs = now - session.lastActivityAt
      if (silentMs < stallMs) continue
      this._logger.warn(
        `session ${session.id} (agent id ${session.sessionIdOnAgent.get() ?? 'unattached'}) stalled (no updates for ${Math.round(silentMs / 1000)}s) — hot-reconnecting`,
      )
      this._telemetry.publicLog('acp.session_stall_detected', { agentId: session.agentId })
      session.handleStall()
    }
  }

  /**
   * Idle-process reaper: when EVERY live session sharing one pooled connection
   * (agentId + cwd) has been idle for `acp.idleProcessTimeoutMs` (default 5min,
   * <=0 disables), the agent process is stopped to release memory. This is the
   * same fate as a mid-idle crash — every affected session silently seals and
   * re-handshakes on the next sendPrompt, so no session state is touched here.
   * A session whose pool cwd cannot be resolved (not yet attached, or its
   * history row lacks one) poisons the whole agent for this tick: the pool key
   * would be a guess and we never kill on a guess.
   */
  private _reclaimIdleConnections(): void {
    const idleMs =
      this._config.get<number>('acp.idleProcessTimeoutMs') ?? DEFAULT_IDLE_PROCESS_TIMEOUT_MS
    if (idleMs <= 0) return
    const now = Date.now()
    const poisonedAgents = new Set<string>()
    const groups = new Map<
      string,
      { agentId: string; cwd: string; authority: string | undefined; sessions: AcpSession[] }
    >()
    for (const session of this._sessionStore.sessions.get()) {
      if (!(session instanceof AcpSession)) continue
      const sid = session.sessionIdOnAgent.get()
      const entry = sid === undefined ? undefined : this._history.get(sid)
      const cwd = entry?.cwd
      if (cwd === undefined) {
        poisonedAgents.add(session.agentId)
        continue
      }
      const authority = entry?.authority
      const key = `${session.agentId}\0${authority ?? ''}\0${cwd}`
      let group = groups.get(key)
      if (!group) {
        group = { agentId: session.agentId, cwd, authority, sessions: [] }
        groups.set(key, group)
      }
      group.sessions.push(session)
    }
    for (const group of groups.values()) {
      if (poisonedAgents.has(group.agentId)) continue
      // An all-closed group has no live pool entry to kill: user-closed leases
      // are reaped by the pool's own grace eviction, and silently sealed ones
      // ride a connection the pool already evicted. Skipping also keeps a
      // sealed group from re-logging and re-reporting every tick forever.
      if (group.sessions.every((session) => session.status.get() === 'closed')) continue
      if (group.sessions.some((session) => !this._isIdleReclaimable(session, now, idleMs))) {
        continue
      }
      const silentSeconds = Math.round(
        Math.max(...group.sessions.map((session) => now - session.lastActivityAt)) / 1000,
      )
      this._logger.info(
        `all ${group.sessions.length} session(s) of ${group.agentId} (cwd ${group.cwd}${group.authority ? ` authority ${group.authority}` : ''}) idle for ${silentSeconds}s — stopping the agent process; it re-handshakes on the next prompt`,
      )
      this._telemetry.publicLog('acp.idle_process_reclaimed', {
        agentId: group.agentId,
        sessions: group.sessions.length,
      })
      this._client.killConnectionFor(group.agentId, group.cwd, group.authority)
    }
  }

  /**
   * One session may see its shared process reclaimed only when it is fully at
   * rest: no live turn, no in-flight recovery (a `retrying` backoff or a
   * `reconnecting` re-handshake), no card awaiting the user, no compaction or
   * background work — and, unless it is already closed or read-only (both
   * complete without the agent), it must carry a durable transcript so
   * `session/resume` can resurrect it after the kill. An `exhausted` recovery
   * is terminal (no timer, no attempt) and must not block reclaim.
   */
  private _isIdleReclaimable(session: AcpSession, now: number, idleMs: number): boolean {
    const status = session.status.get()
    if (status !== 'idle' && status !== 'errored' && status !== 'closed') return false
    // Only in-flight recovery blocks reclaim: `retrying` has a live backoff
    // attempt, `reconnecting` is still re-handshaking. `exhausted` is terminal,
    // so a fatal / quota / auth termination must not leave the agent process
    // unreclaimed forever. The two in-flight phases are belt-and-braces rather
    // than load-bearing — `retrying` reads as 'running' and `reconnecting` as
    // 'connecting', so the status filter above already excluded both. Keeping
    // the check costs nothing and this decides whether to kill a process.
    const recovery = session.recovery.state.get()
    if (recovery?.phase === 'retrying' || recovery?.phase === 'reconnecting') return false
    if (session.pendingElicitation.get() !== undefined) return false
    if (session.pendingPermission.get() !== undefined) return false
    if (session.compactionInProgress) return false
    // The status filter already covers autonomous turns (they read as
    // 'running'); background tasks can outlive the turn while the session
    // reads 'idle', so they need their own signal.
    if (session.autonomousTurnActive) return false
    if (session.backgroundTaskCount.get() > 0) return false
    if (!session.readOnly && status !== 'closed') {
      const sid = session.sessionIdOnAgent.get()
      if (sid !== undefined && this._history.get(sid)?.hasMessages === false) return false
    }
    return now - session.lastActivityAt >= idleMs
  }

  /**
   * Centralised resume-failure policy. A session with no agent-side transcript
   * cannot be revived after a restart, so we discard it silently: drop the
   * history row (it leaves the session list) and let the restored editor tab
   * close itself, with NO error notification. Two ways to reach that verdict:
   *
   *  - a transcriptless empty row — we created it and know it was never
   *    messaged. A side task looks empty by the same flag but does have an
   *    agent-side transcript, so it keeps its row like any other session.
   *  - the agent answered `resourceNotFound` — the authoritative "no such
   *    session". This is the only signal for rows imported by the hydrate sweep
   *    (`bulkMergeFromAgent`), which carry no `hasMessages` at all: `session/list`
   *    does not report message counts, so the flag stays `undefined` and the
   *    check above can never fire for them.
   *
   * Any other failure (crash, timeout, auth) keeps the row and surfaces the
   * error as before, so the user still has something to retry. Always rethrows
   * so callers see the error.
   */
  private _onResumeFailure(entry: AcpSessionHistoryEntry, err: unknown, readOnly = false): never {
    const msg = formatAcpErrorMessage(err)
    if (readOnly) {
      // Read-only preview failures (e.g. agent without loadSession) are not
      // user errors: the UI falls back to the metadata-only preview. Log only.
      this._logger.info(`read-only resume failed for ${entry.id}: ${msg}`)
    } else if (isTranscriptlessEmptyRow(entry) || isSessionNotFoundError(err)) {
      this._logger.info(`discarding empty session that failed to resume: ${entry.id}`)
      this._discardHandshakePins(entry.sessionIdOnAgent)
      this._history.remove(entry.id)
      this._sessionFactory.messageAttachments.removeSession(entry.id)
      this._sessionFactory.throughput.removeSession(entry.id)
    } else {
      this._logger.warn(`resumeSession failed: ${msg}`)
      this._notification.notify({
        severity: Severity.Error,
        message: localize('acp.sessionResumeFailed', 'Failed to resume agent session: {msg}', {
          msg,
        }),
      })
      this._telemetry.publicLogError('acp.session_resume_failed', {
        agentId: entry.agentId,
        error: msg,
      })
    }
    throw err
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this._findSession(sessionId)
    if (!session) return
    const localId = session.id
    // An empty session was never persisted agent-side, so there is nothing to
    // resume: drop its history row with the session instead of leaving a dead
    // row in the list. Side tasks are excluded by the predicate (their forked
    // baseline IS an agent-side transcript) and read-only previews never own
    // the row they display.
    const durable = session.sessionIdOnAgent.get()
    if (
      durable !== undefined &&
      !session.readOnly &&
      isTranscriptlessEmptyRow(this._history.get(durable))
    ) {
      this._discardHandshakePins(durable)
      this._history.remove(durable)
      this._sessionFactory.messageAttachments.removeSession(durable)
      this._sessionFactory.throughput.removeSession(durable)
    }
    await session.close()
    this._sessionStore.remove(localId)
    this._mcpSelectionAtAttach.delete(localId)
    this._forgetSessionPins(session)
    AcpChatViewStateCache.clear(localId)
    AcpPromptDraftCache.clear(localId)
    AcpElicitationDraftCache.clearSession(localId)
    this._telemetry.publicLog('acp.session_closed', { sessionId: localId })
    this._onDidCloseSession.fire(localId)
  }

  /**
   * Drop the pins of a row whose session is gone (a failed resume of an empty or
   * deleted session), so a later reopen starts from the current settings.
   *
   * Both pins are treated the same way: neither is ever poisoned by a failed
   * attempt (the plan is a setting value, the auth env is read once under a
   * hold), so they are kept for the retry and for a cold reopen — only a true
   * close, an idle-reaped session without a transcript, or a dropped row frees
   * them. A key a reconnect is currently holding is left alone too.
   */
  /**
   * Session ids agreeing with `session`, both local and durable. Captured at the
   * moment the session goes away, because `session.id` can be rekeyed to the
   * durable id while the agent has not rekeyed the history row yet.
   */
  private _pinKeysOf(session: AcpSession): string[] {
    const durable = session.sessionIdOnAgent.get()
    return durable === undefined || durable === session.id ? [session.id] : [session.id, durable]
  }

  /** Freeze every key a session's pins can be found under while recovery runs. */
  private _holdPinKeys(session: AcpSession, durable: string | undefined): void {
    for (const key of this._pinKeysOf(session)) this._heldPinKeys.add(key)
    if (durable !== undefined) this._heldPinKeys.add(durable)
  }

  /**
   * Permanently drop the pins of a session that is going away, freeing any hold
   * first. Never touches a key another session still owns (e.g. a durable id two
   * rows briefly share during a rebuild rekey) — that session must keep its own
   * credential.
   */
  private _forgetSessionPins(session: AcpSession): void {
    for (const key of this._pinKeysOf(session)) {
      this._heldPinKeys.delete(key)
      if (this._findSession(key) !== session) continue
      this._planPolicyBySession.delete(key)
      this._authEnvBySession.delete(key)
      this._providerBindingBySession.delete(key)
    }
  }

  private _discardHandshakePins(sessionId: string): void {
    if (this._heldPinKeys.has(sessionId)) return
    this._planPolicyBySession.delete(sessionId)
    this._planPinsDelivered.delete(sessionId)
    this._authEnvBySession.delete(sessionId)
    this._providerBindingBySession.delete(sessionId)
  }

  getById(sessionId: string): IAcpSession | undefined {
    return this._findSession(sessionId)
  }

  async deleteOnAgent(sessionId: string): Promise<'ok' | 'unsupported' | 'unknown' | 'error'> {
    const result = await this._coordinator.deleteOnAgent(sessionId)
    await this._sessionFactory.messageAttachments.initialize().catch(() => {})
    this._sessionFactory.messageAttachments.removeSession(sessionId)
    await this._sessionFactory.throughput.initialize().catch(() => {})
    this._sessionFactory.throughput.removeSession(sessionId)
    return result
  }

  resolveTranscriptPath(sessionId: string): Promise<string | undefined> {
    return this._coordinator.fetchTranscriptPath(sessionId)
  }

  renameSession(sessionId: string, title: string): boolean {
    const trimmed = title.trim().replace(/\s+/g, ' ')
    if (trimmed.length === 0) return false
    const live = this._findSession(sessionId)
    if (live && !live.readOnly && isResidentLive(live)) {
      // Includes dormant sessions. Deliberately NOT woken: the local title +
      // manualTitle guard land immediately, and `renameTitle` buffers the value
      // so `attachConnection` pushes it to the agent on the next natural wake.
      // Spawning a process just to record a title would undo the idle reclaim.
      live.renameTitle(trimmed)
      this._telemetry.publicLog('acp.session_renamed', { live: true })
      return true
    }
    // History-only row (not live, or a closed/foreign-preview instance). Rename
    // it locally with the manualTitle guard so hydrate can't clobber it. The
    // agent-side push happens on the next live resume (its history row already
    // carries the title). Foreign rows are rejected: their title here is only a
    // hydrate cache the owning worktree reconciles back.
    const entry = this._history.get(sessionId)
    if (!entry) return false
    const currentCwd = this._currentCwd()
    const currentAuthority = this._currentAuthority()
    if (isForeignWorkspaceSession(entry, currentCwd, currentAuthority, this._uriIdentity)) {
      return false
    }
    this._history.updateInfo(entry.id, { title: trimmed }, { overwriteProtectedTitle: true })
    this._history.setHistoryManualTitle(entry.id)
    this._telemetry.publicLog('acp.session_renamed', { live: false })
    return true
  }

  async forkSession(
    sessionId: string,
    messageId?: string,
    options?: { activate?: boolean; afterCompaction?: string },
  ): Promise<IAcpSession> {
    if (messageId !== undefined && options?.afterCompaction !== undefined) {
      throw new Error('forkSession accepts messageId or afterCompaction, not both')
    }
    // Resolve the source session's durable coordinates. A live session carries
    // its agent-issued id; otherwise fall back to the persisted history row.
    const live = this._findSession(sessionId)
    const sourceAgentSessionId = live?.sessionIdOnAgent.get() ?? sessionId
    const entry = this._history.get(sourceAgentSessionId)
    if (!entry) throw new Error(`Unknown session to fork: ${sessionId}`)

    const afterCompaction = options?.afterCompaction
    const forkMcpSelection = this._forkMcpSelection(live, entry)
    const newSessionId = await this._forkOnAgent(
      sourceAgentSessionId,
      entry,
      forkMcpSelection,
      messageId,
      undefined,
      afterCompaction,
    )
    try {
      await this._sessionFactory.messageAttachments.initialize()
    } catch {
      // Fork remains usable even if its local attachment sidecar cannot load.
    }

    // Register the fork as a durable history row so resumeSession can load it.
    const forkTitle = localize('acp.session.forkTitle', '{title} (fork)', { title: entry.title })
    // Carry the source session's config (model / effort / …) onto the fork's row.
    // The forked agent thread starts on its own defaults; resumeSession seeds these
    // as the "desired" values and pushes them back to the agent, so the fork keeps
    // running the config the source was using instead of silently reverting to
    // defaults. Prefer the live session's current selections; fall back to the
    // source row's cached snapshot when the source isn't resident.
    const forkConfig = live
      ? snapshotConfigSelections(live.configOptions.get())
      : {
          values: entry.configOptions ?? {},
          labels: entry.configLabels ?? {},
        }
    const forkAuthority = this._entryAuthority(entry)
    const forkCollapseMode = this._forkCollapseMode(live, entry)
    this._history.add({
      agentId: entry.agentId,
      sessionIdOnAgent: newSessionId,
      title: forkTitle,
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(forkAuthority !== undefined ? { authority: forkAuthority } : {}),
      hasMessages: true,
      ...(forkMcpSelection !== null ? { mcpServerNames: [...forkMcpSelection] } : {}),
      ...(forkCollapseMode !== undefined ? { collapseMode: forkCollapseMode } : {}),
      ...(Object.keys(forkConfig.values).length > 0
        ? { configOptions: forkConfig.values, configLabels: forkConfig.labels }
        : {}),
    })
    const copiedMessageIds =
      afterCompaction !== undefined
        ? live
          ? messageIdsBeforeCompaction(live.timeline.get(), afterCompaction)
          : []
        : live
          ? messageIdsThrough(live.messages.get(), messageId)
          : messageId === undefined
            ? undefined
            : []
    this._sessionFactory.messageAttachments.copySession(
      sourceAgentSessionId,
      newSessionId,
      copiedMessageIds,
    )
    this._telemetry.publicLog('acp.session_forked', {
      agentId: entry.agentId,
      fromMessage: messageId !== undefined,
    })
    // Load + replay the fork's (truncated) history into a fresh live session.
    // Desktop callers keep the default (activate); mobile passes false so a
    // phone-initiated fork cannot replace the PC's active session.
    return this.resumeSession(newSessionId, { activate: options?.activate ?? true })
  }

  async forkSideTask(
    parentSessionId: string,
    quote?: { text: string; label: string },
    options?: { internal?: boolean },
  ): Promise<IAcpSession> {
    // Side tasks fork the parent's CURRENT tip, so the parent must be resident
    // (a history-only row would fork a stale tip) and writable (a read-only
    // foreign preview must not spawn side effects in another worktree). A parent
    // the idle reaper put to sleep is woken first — its tip is intact, only the
    // process was reclaimed.
    const live = await this._awakeSession(parentSessionId)
    if (!live) {
      throw new Error(`Cannot fork a side task from session: ${parentSessionId}`)
    }
    const sourceAgentSessionId = live.sessionIdOnAgent.get() ?? parentSessionId
    const entry = this._history.get(sourceAgentSessionId)
    if (!entry) throw new Error(`Unknown session to fork: ${parentSessionId}`)

    const forkMcpSelection = this._forkMcpSelection(live, entry)
    // The child inherits the parent's config but is pinned to the agent's
    // read-only mode so the side chat can explain and query without touching
    // source / files / git. claude uses `dontAsk` (deny-not-pre-approved →
    // write tools refuse) rather than `plan`, which would run the plan/exit-plan
    // flow and drop a plan onto the side chat's timeline. codex keeps its
    // `read-only` sandbox mode. The user can still switch modes explicitly
    // afterwards. Agents whose mode list lacks the value simply ignore the push
    // (the config state machine skips unknown values).
    const readOnlyMode = entry.agentId === 'claude-code' ? 'dontAsk' : 'read-only'
    const liveBag = live.configOptions.get()
    const forkConfig = snapshotConfigSelections(liveBag)
    // A configured side-task model replaces the inherited one — validated
    // against the parent's LIVE bag, which is the very option list the fork will
    // advertise (and the only place claude's synthesized `[1m]` lane rows exist).
    // An unusable pin is dropped with a log line rather than blocking the fork.
    const sideModel = buildSideTaskModelOverrides(
      liveBag,
      entry.agentId,
      readSideTaskModels(this._config),
      (msg) => this._logger.warn(msg),
    )
    const newSessionId = await this._forkOnAgent(
      sourceAgentSessionId,
      entry,
      forkMcpSelection,
      undefined,
      sideModel.model?.value,
    )
    const configOptions = { ...forkConfig.values, mode: readOnlyMode, ...sideModel.values }
    const configLabels = { ...forkConfig.labels, mode: readOnlyMode, ...sideModel.labels }
    const forkAuthority = this._entryAuthority(entry)
    const forkCollapseMode = this._forkCollapseMode(live, entry)
    this._history.add({
      agentId: entry.agentId,
      sessionIdOnAgent: newSessionId,
      // Without a quote there is nothing to derive a title from; the placeholder
      // holds until the title service replaces it after the first turn.
      title: quote?.label ?? localize('acp.sideTask.untitled', 'New Side Task'),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(forkAuthority !== undefined ? { authority: forkAuthority } : {}),
      hasMessages: false,
      sideTaskOf: sourceAgentSessionId,
      ...(quote !== undefined ? { sideTaskQuote: quote.text } : {}),
      ...(forkMcpSelection !== null ? { mcpServerNames: [...forkMcpSelection] } : {}),
      ...(forkCollapseMode !== undefined ? { collapseMode: forkCollapseMode } : {}),
      configOptions,
      configLabels,
      ...(options?.internal === true ? { internal: true } : {}),
    })
    // The model value itself stays out of telemetry, like `acp.config_option_set`.
    this._telemetry.publicLog('acp.side_task_forked', {
      agentId: entry.agentId,
      modelPinned: sideModel.model !== undefined,
    })
    // The replay suppression is derived from the history row's sideTaskOf flag
    // inside _resumeSessionInner. The child is not made active — the caller
    // opens it in a right-split editor tab. The title service rides along so
    // the first turn replaces the quote-label placeholder with a derived +
    // AI-generated title.
    return this._resumeSessionInner(newSessionId, {
      readOnly: false,
      activate: false,
      withTitleService: options?.internal !== true,
      ...(options?.internal === true ? { internal: true } : {}),
    })
  }

  /**
   * The MCP whitelist a fork inherits from its source: the live session's
   * current selection wins over the persisted row, so a session the user
   * trimmed servers off of forks trimmed as well instead of silently reverting
   * to the defaults.
   */
  private _forkMcpSelection(
    live: IAcpSession | undefined,
    entry: AcpSessionHistoryEntry,
  ): readonly string[] | null {
    return live && !live.readOnly
      ? live.mcpServerSelection.get()
      : entry.mcpServerNames !== undefined
        ? entry.mcpServerNames
        : null
  }

  /**
   * The timeline display mode a fork inherits: the live session's current value
   * wins (the row is only its autorun-maintained mirror); a non-resident source
   * falls back to the persisted row. Same live-over-row rule as
   * {@link _forkMcpSelection}, so a fork reads like the conversation it copies.
   */
  private _forkCollapseMode(
    live: IAcpSession | undefined,
    entry: AcpSessionHistoryEntry,
  ): CollapseMode | undefined {
    if (live !== undefined) return live.collapseMode.get()
    return isCollapseMode(entry.collapseMode) ? entry.collapseMode : undefined
  }

  /**
   * Shared fork RPC for {@link forkSession} / {@link forkSideTask}: guards the
   * cross-worktree split-brain case, leases a temp connection, validates the
   * agent's fork capability, and issues `session/fork`. Returns the new
   * agent-issued session id. The caller owns history-row registration and the
   * resume that turns the fork into a live session.
   */
  private async _forkOnAgent(
    sourceAgentSessionId: string,
    entry: AcpSessionHistoryEntry,
    mcpSelection: readonly string[] | null,
    messageId?: string,
    modelOverride?: string,
    afterCompaction?: string,
  ): Promise<string> {
    // Fork spawns / resumes the agent against the source's cwd. Refuse a
    // cross-worktree fork for the same reason resume does — it would run the
    // agent against a directory this window isn't rooted in.
    const cwd = entry.cwd
    const currentCwd = this._currentCwd()
    const currentAuthority = this._currentAuthority()
    const effectiveAuthority = this._entryAuthority(entry)
    if (
      cwd !== undefined &&
      isForeignWorkspaceSession(entry, currentCwd, currentAuthority, this._uriIdentity)
    ) {
      throw new AcpForeignWorktreeError(sourceAgentSessionId, cwd, currentCwd)
    }

    const timeoutMs = this._config.get<number>('acp.startupTimeoutMs') ?? DEFAULT_STARTUP_TIMEOUT_MS
    const conn = await this._client.connect(entry.agentId, {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(effectiveAuthority !== undefined ? { authority: effectiveAuthority } : {}),
    })
    try {
      const initResult = await withTimeout(conn.initializeResult, timeoutMs, 'ACP initialize')
      if (initResult.agentCapabilities?.sessionCapabilities?.fork == null) {
        throw new Error('Agent does not advertise sessionCapabilities.fork — cannot fork')
      }
      const mcpServers = await this._resolveSessionWireMcpServers(
        entry.agentId,
        mcpSelection,
        true,
        cwd,
        effectiveAuthority,
      )
      const { kept } = filterMcpServersByCapabilities(
        mcpServers,
        initResult.agentCapabilities?.mcpCapabilities,
      )
      // Read the policy once for the whole fork — from the source session's own
      // snapshot when it is live, so a fork inherits what its parent is actually
      // running — then seed it under the fork's durable id: the session/load the
      // caller runs next reuses the seed, so the fork request and the resumed
      // session cannot disagree.
      const planPolicy = this._forkPlanPolicy(this._livePinKey(sourceAgentSessionId), entry.agentId)
      // A fork is a NEW session: it starts on the credentials now in effect,
      // never the source's own snapshot. The pin is keyed to the forked id
      // only (below), so the session/load that follows reuses it while the
      // source's id keeps whatever it had.
      const forClaude = isClaudeAgent(entry.agentId)
      const authEnv = forClaude ? await this._readAuthEnv(effectiveAuthority, cwd) : undefined
      const forkModels = await this._extraModelsFor(entry.agentId, effectiveAuthority, cwd)
      const codexLocalConfig = await this._codexLocalConfigMeta(
        entry.agentId,
        cwd,
        effectiveAuthority,
      )
      const result = await withTimeout(
        conn.conn.unstable_forkSession({
          sessionId: sourceAgentSessionId,
          cwd: cwd ?? '',
          mcpServers: kept,
          ...(await this._builtinAgentDirs(effectiveAuthority)),
          _meta: withCodexLocalConfigMeta(
            {
              // Fork assembles a fresh thread config, so the candidates + window
              // must ride along exactly as they do on new/load — otherwise the
              // forked thread runs its first turn on codex's 272K fallback until
              // the resume below re-injects them.
              ...buildForkMeta(
                forkModels.candidates,
                planPolicy,
                authEnv,
                modelOverride ?? entry.configOptions?.['model'],
                forkModels.declaredWindows,
                forClaude,
              ),
              // Ask the fork to truncate at this user turn (回退 point) or after the
              // given compaction card instead of the session tip. Absent anchor →
              // the agent forks from the tip; an anchor the agent cannot resolve to
              // a transcript position (deleted/corrupt transcript) is REFUSED — it
              // must not hand back a full copy of the source session.
              ...(afterCompaction !== undefined
                ? { forkAfterCompaction: afterCompaction }
                : messageId !== undefined
                  ? { rewindTo: messageId }
                  : {}),
            },
            codexLocalConfig,
          ),
        }),
        timeoutMs,
        'ACP session/fork',
      )
      if (planPolicy !== undefined) {
        this._planPolicyBySession.set(result.sessionId, planPolicy)
        // The fork handshake carried it; the load below only reuses it.
        this._planPinsDelivered.add(result.sessionId)
      }
      if (authEnv !== undefined) {
        this._authEnvBySession.set(result.sessionId, authEnv)
      }
      return result.sessionId
    } finally {
      // Drop the temp lease used only for the fork RPC; the resume below opens
      // its own lease (reusing the same pooled process) to load + replay.
      conn.dispose()
    }
  }

  async rewindSession(
    sessionId: string,
    messageId: string,
    options?: { dryRun?: boolean; rewindFiles?: boolean },
  ): Promise<RewindFilesResult | undefined> {
    // Rewind (including the dry-run impact preview) is an ext-method, so a
    // dormant session needs its process back before it can answer.
    const session = await this._awakeSession(sessionId)
    if (!session || !session.rewindSupported.get()) return undefined
    return session.rewindTo(messageId, options ?? {})
  }

  /**
   * Build the optimistic `configOptions` bag for a brand-new session of `agentId`
   * from the persisted cache, overriding each option's `currentValue` with the
   * user's saved per-agent default so the placeholder shows exactly the value the
   * session will end up with (avoiding a server-default → user-value flicker).
   * Returns an empty array when nothing is cached (cold start / first session).
   */
  private _seedConfigOptions(
    agentId: string,
    overrides?: Readonly<Record<string, string>>,
  ): readonly SessionConfigOption[] {
    const cached = this._configOptionsCache.get(agentId)
    if (cached.length === 0) return cached
    return overrideConfigOptionValues(cached, {
      ...this._agentDefaults.getDefaults(agentId),
      ...overrides,
    }).bag
  }

  /**
   * Persist the session's full `configOptions` bag into the per-agent cache as
   * it evolves. Unlike the one-shot write after `session/new`/`session/load`,
   * this stays subscribed so options the agent advertises *later* via
   * `config_option_update` (e.g. `thought_level`, which only appears once init
   * finishes) also land in the cache. Without this the optimistic config bar on
   * the next new session would be missing those late-arriving switches.
   *
   * Gated on `sessionIdOnAgent` so we never cache the optimistic placeholder bag
   * (which carries locally-overridden currentValues) before the real handshake.
   */
  private _wireConfigOptionsCache(session: AcpSession): void {
    this._register(
      autorun((r) => {
        if (session.sessionIdOnAgent.read(r) === undefined) return
        const bag = session.configOptions.read(r)
        if (bag.length === 0) return
        this._configOptionsCache.set(session.agentId, bag)
      }),
    )
  }

  /**
   * Remember the user's timeline display mode as the agent's default for future
   * sessions, but only while the `acp.rememberCollapseMode` toggle is on. Called
   * from `setCollapseMode` alone, so create/resume seeds (which set the initial
   * value directly) never write back here.
   */
  private _persistCollapseMode(agentId: string, mode: CollapseMode): void {
    if (this._config.get<boolean>('acp.rememberCollapseMode') !== true) return
    const current = this._config.get<Record<string, string>>('acp.defaultCollapseModes') ?? {}
    if (current[agentId] === mode) return
    this._config.update(
      'acp.defaultCollapseModes',
      { ...current, [agentId]: mode },
      ConfigurationTarget.User,
    )
  }

  /**
   * Codex's Auto review routes its approvals to a reviewer model served by the
   * configured provider — one a gateway binding does not define, so every
   * escalation would fail. The guard says so rather than leaving it a mystery.
   */
  private _wireAutoReviewGuard(session: AcpSession): void {
    this._register(this._autoReviewGuard.watchSession(session))
  }

  // -- IAcpClientNotificationSink ---------------------------------------

  onSessionUpdate(params: SessionNotification): void {
    const session = this._findSession(params.sessionId)
    if (!session) return
    const update = params.update
    // The CLI fabricates one fake "user-rejected" tool result per aborted
    // tool_use, so one assistant message can carry a whole batch. Report at
    // most once per turn (`reportSyntheticDenial`), never for history replays —
    // those re-emit every historical incident on each session/load.
    if (
      update.sessionUpdate === 'tool_call_update' &&
      readSyntheticDenial(update) &&
      !session.isReplayingHistory.get() &&
      session.reportSyntheticDenial()
    ) {
      this._notification.notify({
        severity: Severity.Warning,
        message: localize(
          'acp.syntheticDenialDetected',
          'A tool call was interrupted by an abnormal upstream response and misreported as a user rejection. The sub-agent has stopped — resend your request to continue.',
        ),
      })
    }
    session.applyUpdate(update)
  }

  onExtNotification(method: string, params: Record<string, unknown>): void {
    if (method === COMPACTION_METHOD) {
      this._handleCompactionNotification(params)
      return
    }
    if (method === RESURRECTION_METHOD) {
      this._handleResurrectionNotification(params)
      return
    }
    if (method === LIVENESS_PING_METHOD) {
      const sessionId = params['sessionId']
      if (typeof sessionId !== 'string') return
      this._findSession(sessionId)?.applyLivenessPing()
      return
    }
    if (method === BACKGROUND_ACTIVITY_METHOD) {
      const sessionId = params['sessionId']
      const backgroundTasks = params['backgroundTasks']
      const autonomousTurn = params['autonomousTurn']
      if (
        typeof sessionId !== 'string' ||
        typeof backgroundTasks !== 'number' ||
        typeof autonomousTurn !== 'boolean'
      ) {
        return
      }
      this._findSession(sessionId)?.applyBackgroundActivity({ backgroundTasks, autonomousTurn })
      return
    }
    if (method === MCP_SERVER_STATUS_METHOD) {
      const sessionId = params['sessionId']
      if (typeof sessionId !== 'string' || !Array.isArray(params['servers'])) return
      this._findSession(sessionId)?.applyMcpServerSnapshot(readMcpServerStatuses(params['servers']))
      return
    }
    if (method !== SDK_MESSAGE_EXT_METHOD) return
    const sessionId = params['sessionId']
    const message = params['message']
    if (typeof sessionId !== 'string' || message == null || typeof message !== 'object') return
    const m = message as { type?: unknown; subtype?: unknown; mcp_servers?: unknown }
    if (m.type !== 'system' || m.subtype !== 'init' || !Array.isArray(m.mcp_servers)) return
    const session = this._findSession(sessionId)
    if (!session) return
    session.applyMcpServerSnapshot(readMcpServerStatuses(m.mcp_servers))
  }

  private _handleCompactionNotification(params: Record<string, unknown>): void {
    const sessionId = params['sessionId']
    const id = params['id']
    const phase = params['phase']
    if (typeof sessionId !== 'string' || typeof id !== 'string') return
    if (phase !== 'start' && phase !== 'success' && phase !== 'failed') return
    const session = this._findSession(sessionId)
    if (!session) return
    const reason = typeof params['reason'] === 'string' ? params['reason'] : undefined
    const anchor =
      typeof params['anchor'] === 'string' && params['anchor'].length > 0
        ? params['anchor']
        : undefined
    session.applyCompaction(id, phase === 'start' ? 'running' : phase, reason, anchor)
  }

  private _handleResurrectionNotification(params: Record<string, unknown>): void {
    const sessionId = params['sessionId']
    const id = params['id']
    const phase = params['phase']
    if (typeof sessionId !== 'string' || typeof id !== 'string') return
    if (phase !== 'start' && phase !== 'success' && phase !== 'failed') return
    const session = this._findSession(sessionId)
    if (!session) return
    const replayCount =
      typeof params['replayCount'] === 'number' ? params['replayCount'] : undefined
    const reason = typeof params['reason'] === 'string' ? params['reason'] : undefined
    session.applyResurrection(id, phase === 'start' ? 'running' : phase, {
      ...(replayCount !== undefined ? { replayCount } : {}),
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  async onRequestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    // 未知会话先拒绝：没有会话就没有身份（Claude？）与模式（plan？）可判，
    // 凭它自动批准等于无凭无据。
    const session = this._findSession(params.sessionId)
    if (!session) {
      this._logger.warn(`request_permission for unknown session ${params.sessionId}`)
      return { outcome: { outcome: 'cancelled' } }
    }
    if (session.internal) return this._resolveInternalPermission(params, session)
    // An automation profile overrides the user's personal auto-approval settings:
    // its owner decides the silent approvals, `allow_always` is neither offered
    // nor persisted, and the profile's plan policy (triggers pin `skip`) governs
    // requests asked while planning. A Claude plan automation still auto-exits to
    // bypass on the final plan review (see _automationPlanAutoResolve).
    const automation = session.automationProfile
    const claudePlan =
      automation === undefined && isClaudeAgent(session.agentId) && this._isPlanMode(session)
    if (automation !== undefined) {
      const optionId = automation.decidePermission(params)
      if (optionId !== undefined) {
        this._telemetry.publicLog('acp.permission_automated_run_dir_approved', {
          kind: params.toolCall.kind ?? 'unknown',
        })
        return { outcome: { outcome: 'selected', optionId } }
      }
      // Planning still uses the one-shot skip path: approve exactly the agent's
      // `allow-once` option, never a durable one. switch_mode is left to
      // _automationPlanAutoResolve so the fixed bypass exit is not pre-empted.
      if (
        automation.planPolicy === 'skip' &&
        isClaudeAgent(session.agentId) &&
        this._isPlanMode(session) &&
        params.toolCall.kind !== 'switch_mode'
      ) {
        const planOptionId = selectSkipOneShotOption(params)
        if (planOptionId !== undefined) {
          this._telemetry.publicLog('acp.permission_automated_plan_skip_approved', {
            optionId: planOptionId,
            kind: params.toolCall.kind ?? 'unknown',
          })
          this._logger.debug(
            `自动化计划权限策略 skip：静默选中 ${planOptionId}（仅本次，不写规则），kind=${
              params.toolCall.kind ?? 'unknown'
            }`,
          )
          return { outcome: { outcome: 'selected', optionId: planOptionId } }
        }
        this._logger.warn(
          `自动化计划权限策略 skip 回退人工卡片（未提供一次性允许选项）：options=${this._optionSummary(params)}`,
        )
      }
    } else if (claudePlan) {
      // Claude 的计划会话由三档权限策略（agentSettings.claude.planPermissionPolicy）
      // 接管，且不走旧的通用 kind 自动批准旁路：manual/auto 一律人工，skip 只选
      // Agent 给的一次性「允许」选项——都不写永久规则。
      const policy = this._planPolicy(session.id)
      if (policy === 'skip') {
        const optionId = selectSkipOneShotOption(params)
        if (optionId !== undefined) {
          this._telemetry.publicLog('acp.permission_plan_skip_approved', {
            optionId,
            kind: params.toolCall.kind ?? 'unknown',
          })
          this._logger.debug(
            `计划权限策略 skip：静默选中 ${optionId}（仅本次，不写规则），kind=${params.toolCall.kind ?? 'unknown'}`,
          )
          return { outcome: { outcome: 'selected', optionId } }
        }
        // 没有精确的一次性允许选项就回人工卡片，绝不退而选择永久授权。
        this._logger.warn(
          `计划权限策略 skip 回退人工卡片（未提供一次性允许选项）：options=${this._optionSummary(params)}`,
        )
      }
    } else {
      // 非 Claude 或非计划会话维持既有行为：通用 kind 自动批准（switch_mode 除外，
      // ExitPlanMode 的自动化只由 acp.plan.autoExecute 驱动）。
      const auto = this._permission.tryAutoApprove(params)
      if (auto && params.toolCall.kind !== 'switch_mode') {
        this._telemetry.publicLog('acp.permission_auto_approved', {
          kind: params.toolCall.kind ?? 'unknown',
        })
        return auto
      }
    }
    const allowAlways =
      automation !== undefined ? undefined : params.options.find((o) => o.kind === 'allow_always')
    // plan 审查的自动执行：设置非 off 且目标选项确实在本次 options 里才附加
    // （例如 ALLOW_BYPASS 关闭时 bypassPermissions 缺席，降级为普通弹卡）。
    // 自动化会话不读个人设置：Claude plan 固定以 bypassPermissions 退出计划，
    // 其它请求仍走人工卡。
    const autoResolveSpec =
      automation !== undefined
        ? this._automationPlanAutoResolve(session, params)
        : this._planAutoResolve(params)
    const requestId = generateUuid()
    return await new Promise<RequestPermissionResponse>((resolve) => {
      let settled = false
      let stopAutoResolve: (() => void) | undefined
      const settle = (
        result: RequestPermissionResponse,
        source: AcpSettleSource,
        reason: AcpSettleReason,
        optionId?: string,
      ): void => {
        // 首次结算生效，后续调用（重复点击 / PC 与手机竞速 / 自动执行与手动
        // 同刻）必须整体 no-op，否则 persistAllow 与 telemetry 会重复落。
        if (settled) return
        settled = true
        stopAutoResolve?.()
        if (session.pendingPermission.get() === pending) {
          session.pendingPermission.set(undefined, undefined)
        }
        session.notifyPermissionSettled({
          requestId,
          outcome: result.outcome.outcome === 'selected' ? 'selected' : 'cancelled',
          ...(optionId !== undefined ? { optionId } : {}),
          source,
          reason,
        })
        resolve(result)
      }
      const settleSelected = (
        optionId: string,
        source: AcpSettleSource,
        reason: AcpSettleReason,
        feedback?: string,
      ): void => {
        if (settled) return
        if (
          automation === undefined &&
          allowAlways &&
          optionId === allowAlways.optionId &&
          params.toolCall.kind &&
          params.toolCall.kind !== 'switch_mode' &&
          // 作用域化选项自带规则（CLI 会应用 updatedPermissions），把它当成
          // 「整个 kind 永久批准」会远超选项标签承诺的范围。
          !SCOPED_ALLOW_ALWAYS_OPTION_IDS.has(optionId)
        ) {
          this._permission.persistAllow(params.toolCall.kind)
        }
        this._telemetry.publicLog('acp.permission_resolved', { optionId, source })
        const trimmed = feedback?.trim()
        settle(
          {
            outcome: {
              outcome: 'selected',
              optionId,
              // ExitPlanMode 的「继续规划」意见走 ACP `_meta` 透传给 fork，由其作为
              // deny message 反馈给 agent（fork 端读 `_meta.feedback`）。
              ...(trimmed ? { _meta: { feedback: trimmed } } : {}),
            },
          },
          source,
          reason,
          optionId,
        )
      }
      const settleCancelled = (source: AcpSettleSource, reason: AcpSettleReason): void => {
        if (settled) return
        this._telemetry.publicLog('acp.permission_cancelled', { source })
        settle({ outcome: { outcome: 'cancelled' } }, source, reason)
      }
      const autoResolve =
        autoResolveSpec !== undefined
          ? this._createAutoResolve(
              session,
              requestId,
              autoResolveSpec.optionId,
              autoResolveSpec.delayMs,
              () => settleSelected(autoResolveSpec.optionId, 'auto', 'auto'),
            )
          : undefined
      if (autoResolve !== undefined) stopAutoResolve = () => autoResolve.cancel()
      const pending: AcpPendingPermission = {
        requestId,
        toolCallId: params.toolCall.toolCallId,
        title: params.toolCall.title ?? params.toolCall.toolCallId,
        ...(params.toolCall.kind != null ? { kind: params.toolCall.kind } : {}),
        options: (automation !== undefined
          ? visibleAutomationPermissionOptions(params.options)
          : params.options
        ).map((o) => ({
          optionId: o.optionId,
          name: o.name,
          ...(o.kind !== undefined ? { kind: o.kind } : {}),
        })),
        ...(autoResolve !== undefined ? { autoResolve } : {}),
        steerDraft: observableValue<string>(
          `acp.permission.steerDraft.${session.id}.${requestId}`,
          '',
        ),
        resolve: (optionId, feedback) => settleSelected(optionId, 'pc', 'selected', feedback),
        cancel: () => settleCancelled('pc', 'cancelled'),
        resolveWithSource: (optionId, source, feedback) =>
          settleSelected(optionId, source, 'selected', feedback),
        cancelWithSource: (source, reason) => settleCancelled(source, reason ?? 'cancelled'),
      }
      session.presentPermission(pending)
    })
  }

  /**
   * Owns the plan auto-execute countdown. Deliberately lives here (not in
   * PermissionCard) so it keeps running while the session tab is unmounted and
   * the phone can pause/resume it through the bridge.
   */
  private _createAutoResolve(
    session: AcpSession,
    requestId: string,
    optionId: string,
    delayMs: number,
    fire: () => void,
  ): AcpAutoResolve {
    const state = observableValue<AcpAutoResolveState>(
      `acp.permission.autoResolve.${session.id}.${requestId}`,
      { paused: false, remainingMs: delayMs, cancelled: false },
    )
    let deadlineAt = Date.now() + delayMs
    let remainingMs = delayMs
    let paused = false
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const publish = (): void => {
      state.set(
        {
          ...(paused || cancelled ? {} : { deadlineAt }),
          paused,
          remainingMs,
          cancelled,
        },
        undefined,
      )
    }
    const clear = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const schedule = (): void => {
      clear()
      deadlineAt = Date.now() + remainingMs
      timer = setTimeout(() => {
        timer = undefined
        if (paused || cancelled) return
        cancelled = true
        remainingMs = 0
        publish()
        fire()
      }, remainingMs)
    }
    schedule()
    publish()
    return {
      optionId,
      delayMs,
      state,
      pause: () => {
        if (paused || cancelled) return
        remainingMs = Math.max(0, deadlineAt - Date.now())
        paused = true
        clear()
        publish()
      },
      resume: () => {
        if (!paused || cancelled) return
        paused = false
        schedule()
        publish()
      },
      cancel: () => {
        if (cancelled) return
        cancelled = true
        clear()
        publish()
      },
    }
  }

  /**
   * ExitPlanMode / codex plan review（kind 'switch_mode'）的自动执行判定。返回 undefined
   * 表示走普通人工弹卡：自动执行关闭、非计划请求，或该档位认可的批准选项不在本次 options 里。
   * `modeOverride` 供自动化会话使用，直接指定目标档位而不读个人设置。
   */
  private _planAutoResolve(
    params: RequestPermissionRequest,
    modeOverride?: string,
  ): { optionId: string; delayMs: number } | undefined {
    // 非计划请求直接返回，否则每个普通权限请求都会落一条「回退人工确认」诊断。
    if (params.toolCall.kind !== 'switch_mode') return undefined
    const mode = modeOverride ?? this._config.get<string>(PLAN_AUTO_EXECUTE_SETTING)
    const optionId = mode ? selectPlanAutoExecuteOptionId(params.options, mode) : undefined
    if (!optionId) {
      if (mode && mode !== 'off') {
        const expected = planApproveOptionIds(mode)
        const label = modeOverride === undefined ? '计划自动执行' : '自动化计划退出'
        this._logger.warn(
          expected.length > 0
            ? `${label}回退人工确认：mode=${mode}, 期望选项=${expected.join('|')}, options=${this._optionSummary(params)}`
            : `${label}未生效：无法识别的设置值 mode=${mode}，回退人工确认`,
        )
      }
      return undefined
    }
    return { optionId, delayMs: PLAN_AUTO_EXECUTE_DELAY_MS }
  }

  /**
   * 自动化会话的计划审批：Claude plan 完成后固定以 bypassPermissions 继续，不读个人
   * `acp.plan.autoExecute`。非 Claude、非 plan 模式或 Agent 未提供该批准选项时返回
   * undefined，回人工卡（fail-closed）。
   */
  private _automationPlanAutoResolve(
    session: AcpSession,
    params: RequestPermissionRequest,
  ): { optionId: string; delayMs: number } | undefined {
    if (params.toolCall.kind !== 'switch_mode') return undefined
    if (!isClaudeAgent(session.agentId) || !this._isPlanMode(session)) return undefined
    const spec = this._planAutoResolve(params, 'bypassPermissions')
    if (spec !== undefined) {
      this._telemetry.publicLog('acp.permission_automated_plan_auto_execute', {
        optionId: spec.optionId,
      })
    }
    return spec
  }

  /** 会话当前是否处于 plan 模式（Claude 计划权限策略的前置条件）。 */
  private _isPlanMode(session: AcpSession): boolean {
    return isPlanModeConfigOptions(session.configOptions.get())
  }

  /**
   * The plan-permission policy of a Claude session: the snapshot taken at its
   * first handshake, or — for a session that somehow has none — a fresh read of
   * the personal setting, pinned so a later edit cannot split the client from
   * the CLI.
   */
  private _planPolicy(sessionId: string): PlanPermissionPolicy {
    // An automation profile owns plan permissions *while planning*; trigger runs
    // pin `skip` (one-shot allow-only) regardless of the personal
    // `planPermissionPolicy` / native-plan-auto setting. The final plan review is
    // handled separately by _automationPlanAutoResolve.
    const automation = this._findSession(sessionId)?.automationProfile
    if (automation !== undefined) return automation.planPolicy
    const existing = this._planPolicyBySession.get(sessionId)
    if (existing !== undefined) return existing
    // A delivered pin that is now missing was dropped on purpose (the seed was
    // all the session needed); re-reading would silently replace it.
    if (this._planPinsDelivered.has(sessionId)) return readPlanPermissionPolicy(this._config)
    const policy = readPlanPermissionPolicy(this._config)
    this._planPolicyBySession.set(sessionId, policy)
    return policy
  }

  /**
   * A live source's pin without seeding anything: the fork's own id gets the
   * policy, so a fresh read here would only leak an entry keyed to the source.
   */
  private _sourcePlanPolicy(sessionId: string): PlanPermissionPolicy | undefined {
    if (this._planPinsDelivered.has(sessionId)) return this._planPolicyBySession.get(sessionId)
    return this._planPolicy(sessionId)
  }

  /** {@link _planPolicy} for a session about to handshake; non-Claude agents get no pin. */
  private _handshakePlanPolicy(
    sessionId: string,
    agentId: string,
  ): PlanPermissionPolicy | undefined {
    if (!isClaudeAgent(agentId)) return undefined
    const policy = this._planPolicy(sessionId)
    this._planPinsDelivered.add(sessionId)
    return policy
  }

  /**
   * The policy a fork starts under: the live source session's own snapshot when
   * it has one (so a fork never disagrees with the session it was split from),
   * otherwise the personal setting read now. An automation source's policy is
   * never inherited — its unattended approvals must not widen a user-driven
   * fork. Undefined for non-Claude agents.
   */
  private _forkPlanPolicy(
    sourceAgentSessionId: string,
    agentId: string,
  ): PlanPermissionPolicy | undefined {
    if (!isClaudeAgent(agentId)) return undefined
    const source = this._findSession(sourceAgentSessionId)
    if (source?.automationProfile !== undefined) return readPlanPermissionPolicy(this._config)
    const sourcePolicy = source === undefined ? undefined : this._sourcePlanPolicy(source.id)
    return sourcePolicy ?? readPlanPermissionPolicy(this._config)
  }

  /**
   * Whether the row a handshake pin is keyed to is still a live session. A pin
   * left behind by an early failure or a connect-then-close would otherwise
   * keep a credential (and its plan policy) around for a row the user reaped.
   * Matches both ids: a rebuilt session takes its durable id as its local id.
   */
  private _hasLiveSession(sessionId: string): boolean {
    return this._findSession(sessionId) !== undefined
  }

  /**
   * {@link _authEnvBySession} for a session about to handshake: its own snapshot
   * when it has one (reconnect / rebuild / post-fork load), otherwise a fresh
   * read of the shared settings, which is then pinned. Non-Claude agents get no
   * pin; a failed read fails open (no pin at all) rather than blocking the
   * handshake.
   */
  private async _handshakeAuthEnv(
    sessionId: string,
    agentId: string,
    authority: string | undefined,
    cwd: string | undefined,
  ): Promise<ClaudeAuthEnvSnapshot | undefined> {
    if (!isClaudeAgent(agentId)) return undefined
    if (!this._hasLiveSession(sessionId) && !this._heldPinKeys.has(sessionId)) {
      this._authEnvBySession.delete(sessionId)
    }
    const existing = this._authEnvBySession.get(sessionId)
    if (existing !== undefined) return existing
    const snapshot = await this._readAuthEnv(authority, cwd)
    if (snapshot !== undefined) this._authEnvBySession.set(sessionId, snapshot)
    return snapshot
  }

  /** The pin key of a live session id: its local id, else the id itself. */
  private _livePinKey(agentSessionId: string): string {
    return this._findSession(agentSessionId)?.id ?? agentSessionId
  }

  /**
   * Provisional display before the first bind. It is deliberately not written
   * to history: the handshake capture replaces it with what actually ran.
   */
  private _resolveProvisionalProviderBinding(
    session: AcpSession,
    agentId: string,
    cwd: string | undefined,
    authority: string | undefined,
  ): void {
    const pending = this._sessionFactory.resolveProviderBinding(agentId, authority, cwd)
    if (pending === undefined) return
    void pending
      .then((binding) => {
        if (binding === undefined) return
        const current = session.providerBindings.get()
        if (current.status === 'recorded') return
        session.setProviderBindings(sessionProviderBindingState([], binding))
      })
      .catch((err) => {
        this._logger.debug(`provisional provider binding failed: ${(err as Error).message}`)
      })
  }

  private async _captureProviderBinding(
    agentId: string,
    authority: string | undefined,
    cwd: string | undefined,
    authEnv: ClaudeAuthEnvSnapshot | undefined,
  ): Promise<AcpSessionProviderBinding | undefined> {
    const pinned = isClaudeAgent(agentId) && authEnv !== undefined ? { authEnv } : undefined
    const pending = this._sessionFactory.resolveProviderBinding(agentId, authority, cwd, pinned)
    if (pending === undefined) return undefined
    try {
      return await pending
    } catch (err) {
      this._logger.warn(`resolve provider binding failed: ${(err as Error).message}`)
      return undefined
    }
  }

  private _rememberProviderBinding(
    sessionId: string,
    binding: AcpSessionProviderBinding | undefined,
  ): void {
    if (binding !== undefined) this._providerBindingBySession.set(sessionId, binding)
  }

  private _lookupProviderBinding(
    sessionId: string,
    durableId: string,
  ): AcpSessionProviderBinding | undefined {
    return (
      this._providerBindingBySession.get(sessionId) ?? this._providerBindingBySession.get(durableId)
    )
  }

  private _recordProviderBinding(
    session: AcpSession,
    durableId: string,
    binding: AcpSessionProviderBinding | undefined,
  ): Promise<void> {
    if (binding === undefined) return Promise.resolve()
    const previous = this._providerBindingWrites.get(durableId) ?? Promise.resolve()
    const write = previous
      .then(() => {
        const entry = this._history.get(durableId)
        if (entry === undefined) return
        const next: readonly AcpSessionProviderBinding[] = recordProviderBinding(
          entry.providerBindings ?? [],
          binding,
        )
        this._history.setHistoryProviderBindings(durableId, next)
        session.setProviderBindings(sessionProviderBindingState(next))
      })
      .catch((err) => {
        this._logger.warn(`record provider binding failed: ${(err as Error).message}`)
      })
    this._providerBindingWrites.set(durableId, write)
    void write.finally(() => {
      if (this._providerBindingWrites.get(durableId) === write) {
        this._providerBindingWrites.delete(durableId)
      }
    })
    return write
  }

  private async _readAuthEnv(
    authority: string | undefined,
    cwd: string | undefined,
  ): Promise<ClaudeAuthEnvSnapshot | undefined> {
    let user: ClaudeSettings
    try {
      user = await this._claudeConfig.read(authority)
    } catch (err) {
      this._logger.warn(`claude auth env snapshot read failed: ${formatAcpErrorMessage(err)}`)
      return undefined
    }
    const hostCwd = scopedConfigCwd(cwd, authority)
    const workspaceTrusted = this._workspaceTrust?.isWorkspaceTrusted() ?? true
    if (hostCwd === undefined || !workspaceTrusted) return snapshotClaudeAuthEnv(user)
    try {
      const [project, local] = await Promise.all([
        this._claudeConfig.readLayer({ scope: 'project', cwd: hostCwd }, authority),
        this._claudeConfig.readLayer({ scope: 'local', cwd: hostCwd }, authority),
      ])
      return snapshotClaudeAuthEnv(mergeClaudeAuthEnvSettings(user, project, local))
    } catch (err) {
      this._logger.debug(
        `claude layer auth env read failed for ${hostCwd}; falling back to user settings: ${formatAcpErrorMessage(err)}`,
      )
      return snapshotClaudeAuthEnv(user)
    }
  }

  private _optionSummary(params: RequestPermissionRequest): string {
    return JSON.stringify(params.options.map(({ optionId, kind }) => ({ optionId, kind })))
  }

  /**
   * Internal sessions (delivery commit message / conflict resolution) run
   * unattended, so they must never park a permission card. Only in-cwd file
   * edits are approved — and only with a one-shot option, never `allow_always`
   * (that would persist a rule onto the user's real agent defaults). Anything
   * that can execute commands, fetch, switch modes or leave the worktree is
   * rejected outright.
   */
  private _resolveInternalPermission(
    params: RequestPermissionRequest,
    session: IAcpSession,
  ): RequestPermissionResponse {
    const optionId = decideInternalPermission(params, session, this._uriIdentity)
    if (optionId !== undefined) {
      this._telemetry.publicLog('acp.permission_internal_approved', {
        kind: params.toolCall.kind ?? undefined,
      })
      return { outcome: { outcome: 'selected', optionId } }
    }
    const reject =
      params.options.find((candidate) => candidate.kind === 'reject_once') ??
      params.options.find((candidate) => candidate.kind === 'reject_always')
    this._logger.info(
      `[acp] internal session denied permission: kind=${params.toolCall.kind ?? 'unknown'} locations=${(params.toolCall.locations ?? []).length}`,
    )
    return reject !== undefined
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  async onCreateElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    // Session-scoped elicitations route by sessionId; request-scoped ones
    // (auth/config phases before any session exists) have no card host, so
    // they settle as cancel — the agent falls back to a non-interactive path.
    // (The custom-mode variant's index signature types `sessionId` as unknown
    // — guard it back to a string before use.)
    const rawSessionId = 'sessionId' in params ? params.sessionId : undefined
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined
    const session = sessionId !== undefined ? this._findSession(sessionId) : undefined
    if (!session) {
      this._logger.warn(`elicitation/create for unknown session ${sessionId ?? '(request-scoped)'}`)
      return { action: 'cancel' }
    }
    if (session.internal) return { action: 'cancel' }
    const isUrl = params.mode === 'url'
    const rawElicitationId = 'elicitationId' in params ? params.elicitationId : undefined
    const elicitationId = typeof rawElicitationId === 'string' ? rawElicitationId : undefined
    this._telemetry.publicLog('acp.elicitation_shown', {
      sessionId,
      mode: params.mode,
    })
    return await new Promise<CreateElicitationResponse>((resolve) => {
      let settled = false
      const requestId = generateUuid()
      const urlState = isUrl
        ? observableValue<AcpUrlElicitationState>(
            `acp.elicitation.urlState.${session.id}`,
            'consent',
          )
        : undefined
      const teardown = (): void => {
        if (session.pendingElicitation.get() === pending) {
          session.pendingElicitation.set(undefined, undefined)
        }
        if (elicitationId !== undefined) this._pendingUrlElicitations.delete(elicitationId)
      }
      const settle = (
        result: CreateElicitationResponse,
        source: AcpSettleSource,
        reason: 'resolved' | 'superseded',
      ): void => {
        if (settled) return
        settled = true
        this._telemetry.publicLog('acp.elicitation_resolved', {
          sessionId,
          mode: params.mode,
          action: typeof result.action === 'string' ? result.action : 'unknown',
          source,
        })
        // url accept keeps the card up in the waiting state until the agent's
        // elicitation/complete arrives (or the user dismisses it); every other
        // exit tears the card down immediately.
        if (urlState && result.action === 'accept') {
          urlState.set('waiting', undefined)
        } else {
          teardown()
        }
        const action: 'accept' | 'decline' | 'cancel' =
          result.action === 'accept' ? 'accept' : result.action === 'decline' ? 'decline' : 'cancel'
        session.notifyElicitationSettled({ requestId, action, source, reason })
        resolve(result)
      }
      const pending: AcpPendingElicitation = {
        requestId,
        request: params,
        ...(urlState ? { urlState } : {}),
        resolve: (result) => settle(result, 'pc', 'resolved'),
        cancel: () => {
          // Always tear the card down — after a url accept the promise is
          // already settled (a late cancel is a wire no-op) but session close /
          // supersede must still unregister the elicitationId and clear the card.
          teardown()
          settle({ action: 'cancel' }, 'pc', 'resolved')
        },
        resolveWithSource: (result, source) => settle(result, source, 'resolved'),
        cancelWithSource: (source, reason) => {
          teardown()
          settle({ action: 'cancel' }, source, reason ?? 'resolved')
        },
        ...(urlState ? { dismiss: () => teardown() } : {}),
      }
      if (urlState && elicitationId !== undefined) {
        this._pendingUrlElicitations.set(elicitationId, urlState)
      }
      session.presentElicitation(pending)
    })
  }

  onCompleteElicitation(params: CompleteElicitationNotification): void {
    const rawId = 'elicitationId' in params ? params.elicitationId : undefined
    const elicitationId = typeof rawId === 'string' ? rawId : undefined
    const urlState =
      elicitationId !== undefined ? this._pendingUrlElicitations.get(elicitationId) : undefined
    // Per spec, unknown elicitation ids must be silently ignored.
    if (!urlState) {
      this._logger.info(
        `elicitation/complete for unknown elicitation ${elicitationId ?? '(no id)'}`,
      )
      return
    }
    // Only a consented card transitions; a complete racing the consent card is
    // the agent's protocol violation — keep the consent UI decisive.
    if (urlState.get() === 'waiting') urlState.set('done', undefined)
  }

  /**
   * The shared (agent-agnostic) `acp.mcpServers` raw values of every layer,
   * lowest priority first: the extension-contributed runtime record
   * (declarative `contributes.mcpServers`, never persisted), then the settings
   * layers (mirrors `IConfigurationService.get` precedence). Layers compose
   * per server name — a workspace entry overrides only the same-named global
   * one, never the whole map; a user entry likewise overrides an extension one.
   *
   * Agent-owned sources (`~/.claude.json`, codex `config.toml`, `.mcp.json`)
   * are NOT here — they are appended per agent by
   * {@link _mcpLayers} (per-agent isolation).
   */
  private _mcpSettingsLayers(): McpServerRawLayer[] {
    const raw = (t: ConfigurationTarget): unknown =>
      this._config.getLayerSnapshot(t)['acp.mcpServers']
    return [
      { source: 'extension', raw: this._extensionMcpServers.rawRecord },
      { source: 'global', raw: raw(ConfigurationTarget.VSCodeUser) },
      { source: 'global', raw: raw(ConfigurationTarget.User) },
      { source: 'project', raw: raw(ConfigurationTarget.VSCodeWorkspace) },
      { source: 'project', raw: raw(ConfigurationTarget.Project) },
      { source: 'global', raw: raw(ConfigurationTarget.Memory) },
    ]
  }

  /**
   * Every MCP layer one agent's pool/wire sees: shared settings layers, then
   * the agent-owned layers — `agent-user` sits between extension and the
   * user settings layers (a user settings.json edit shadows the CLI file),
   * `agent-project` above everything (project wins). `agentId === undefined`
   * collects every known agent's layers into one list (sequential, so merge
   * precedence is deterministic); the union only becomes a *view* because
   * `readMcpServerDefinitionsLayered` omits the affinity filter when no
   * concrete affinity is passed (the picker mirror), while the session/wire
   * paths always pass the session's affinity and stay isolated.
   */
  private async _mcpLayers(
    agentId: string | undefined,
    cwd: string | undefined,
    authority: string | undefined,
  ): Promise<McpServerRawLayer[]> {
    const shared = this._mcpSettingsLayers()
    const userAgentLayers: McpServerRawLayer[] = []
    const projectAgentLayers: McpServerRawLayer[] = []
    const collect = async (id: string): Promise<void> => {
      const layers = await this._agentMcpConfig.readAgentMcpLayers(id, cwd, authority)
      userAgentLayers.push(...layers.userLayers)
      projectAgentLayers.push(...layers.projectLayers)
    }
    if (agentId !== undefined) {
      await collect(agentId)
    } else {
      // Deterministic layer order: merge precedence must not depend on IPC
      // completion order (claude's read is one RPC, codex's two).
      for (const id of ['claude-code', 'codex']) await collect(id)
    }
    if (agentId === undefined || agentId === 'claude-code') {
      // `.mcp.json` is a claude-code source (per-agent isolation) even though
      // the file itself is agent-agnostic — codex sessions never see it.
      const mcpJsonRaw = await this.readProjectMcpJson()
      projectAgentLayers.push({
        source: 'agent-project',
        raw: mcpJsonRaw,
        agentAffinity: 'claude-code',
      })
    }
    // Insertion order = priority: agent-user layers go right after the
    // extension layer (lowest agent-overridable rung), agent-project last.
    // The union view stays one row per name; cross-agent visibility for a
    // same-named entry shadowed by a shared layer is handled by `sharedWith`
    // in `readMcpServerDefinitionsLayered`, not by duplicating layers here.
    return [shared[0]!, ...userAgentLayers, ...shared.slice(1), ...projectAgentLayers]
  }

  private _readMcpServers(
    layers: readonly McpServerRawLayer[],
    agentAffinity: McpAgentAffinity | undefined,
  ): McpServer[] {
    const filtered = layers.filter(
      (l) => l.agentAffinity === undefined || l.agentAffinity === agentAffinity,
    )
    return normalizeMcpServers(mergeMcpServerRawLayers(filtered), (m) =>
      this._logger.warn(`mcpServers: ${m}`),
    )
  }

  // -- MCP definition pool & session selection ---------------------------

  /** Pool `disabled` annotation source: the storage-backed enablement overrides. */
  private readonly _isMcpDefaultDisabled = (name: string): boolean =>
    !this._mcpEnablement.isEnabled(name)

  /**
   * Read + parse the project `.mcp.json` at the workspace root. Returns an
   * empty record when there is no workspace, no file, or the file is broken —
   * the project layer is purely additive and must never break session flows.
   */
  async readProjectMcpJson(): Promise<Record<string, unknown>> {
    const folder = this._workspace.current?.folder
    if (!folder) return {}
    try {
      const bytes = await this._fileService.readFile(URI.joinPath(folder, '.mcp.json'))
      return parseMcpJson(new TextDecoder().decode(bytes), (m) => this._logger.warn(m))
    } catch {
      return {}
    }
  }

  async resolveMcpServerConnection(args: {
    readonly agentId: string | undefined
    readonly serverName: string
    readonly cwd?: string
    readonly authority?: string
  }): Promise<McpServerConnectionResolution> {
    // Same cold-start barrier as both wire paths: the extension layer resolves
    // asynchronously and the enablement overrides hydrate from storage, so an
    // unguarded read can miss the very entry being asked for.
    await Promise.all([this._extensionMcpServers.whenReady, this._mcpEnablement.whenReady])
    const layers = await this._mcpLayers(args.agentId, args.cwd, args.authority)
    const wire = this._readMcpServers(layers, agentIdToMcpAffinity(args.agentId))
    const server = findMcpServerByName(wire, args.serverName)
    return server !== undefined ? { kind: 'ok', server } : { kind: 'not-found' }
  }

  async refreshMcpServerDefinitions(agentId?: string): Promise<void> {
    // Cold-start barriers: the extension layer resolves asynchronously
    // (execPath snapshot fetch) and the enablement overrides hydrate from
    // storage — don't publish a pool that silently misses either.
    await Promise.all([this._extensionMcpServers.whenReady, this._mcpEnablement.whenReady])
    const cwd = this._currentCwd()
    const authority = this._currentAuthority()
    const affinity = agentIdToMcpAffinity(agentId)
    const layers = await this._mcpLayers(agentId, cwd, authority)
    // `.mcp.json` winners carry `fromMcpJson` for the picker's source badge;
    // the mark applies only to definitions whose affinity is claude-code (or
    // to the union view, where the affinity badge disambiguates).
    const mcpJsonNames = new Set(
      layers
        .filter((l) => l.agentAffinity === 'claude-code' && l.source === 'agent-project')
        .flatMap((l) => Object.keys(mcpServerRawToRecord(l.raw))),
    )
    const defs = readMcpServerDefinitionsLayered(
      layers,
      (m) => this._logger.warn(`mcpServers: ${m}`),
      this._isMcpDefaultDisabled,
      affinity,
    ).map((d) => (mcpJsonNames.has(d.name) ? { ...d, fromMcpJson: true } : d))
    this.mcpServerDefinitions.set(defs, undefined)
  }

  /**
   * Resolve a session's effective MCP wire list: merged pool (shared settings
   * + the agent's own config files) → whitelist filter (`null` selection =
   * every non-`disabled` pool entry) → warning for whitelisted names that no
   * longer exist in the pool.
   */
  private async _resolveSessionWireMcpServers(
    agentId: string,
    selection: readonly string[] | null,
    warnStale: boolean,
    cwd?: string,
    authority?: string,
  ): Promise<McpServer[]> {
    await Promise.all([this._extensionMcpServers.whenReady, this._mcpEnablement.whenReady])
    const affinity = agentIdToMcpAffinity(agentId)
    const layers = await this._mcpLayers(agentId, cwd, authority)
    const wire = this._readMcpServers(layers, affinity)
    // Recompute the pool from the same snapshot instead of reading the async
    // mirror: the mirror's refresh (config-change → fs read) races session
    // creation, and a stale mirror silently filters the wire list down to [].
    const pool = readMcpServerDefinitionsLayered(
      layers,
      (m) => this._logger.warn(`mcpServers: ${m}`),
      this._isMcpDefaultDisabled,
      affinity,
    )
    const { enabledNames, staleNames } = resolveMcpServerSelection(pool, selection)
    if (warnStale && staleNames.length > 0) {
      this._logger.warn(
        `mcpServers: session whitelist names not in the definition pool, skipped: ${staleNames.join(', ')}`,
      )
    }
    return filterWireByNames(wire, new Set(enabledNames))
  }

  setSessionMcpServers(sessionId: string, names: readonly string[] | null): void {
    const session = this._findSession(sessionId)
    if (!session || session.readOnly || !isResidentLive(session)) return
    const next = names === null ? null : [...names]
    if (selectionEquals(session.mcpServerSelection.get(), next)) return
    // Session-scoped pin only: the default set for new sessions is governed
    // exclusively by the enablement overrides (IMcpServerEnablementService),
    // never by the latest picker choice.
    session.mcpServerSelection.set(next, undefined)
    this._telemetry.publicLog('acp.session_mcp_selection_changed', {
      agentId: session.agentId,
      inherit: next === null,
      count: next?.length ?? 0,
    })
    const sid = session.sessionIdOnAgent.get()
    if (sid !== undefined) this._history.setHistoryMcpServerNames(sid, next)
    if (session.isDormant.get()) {
      // The pin is persisted; making it take effect needs a `session/load`, so
      // wake the reclaimed process first. `_wireMcpDrift` would also converge
      // once the status flips back to idle — the explicit call just removes the
      // dependency on that autorun's ordering, and the attach-snapshot equality
      // guard in `_convergeMcpDrift` keeps the two from reloading twice.
      void session.ensureAwake().then(() => this._convergeMcpDrift(session))
      return
    }
    this._convergeMcpDrift(session)
  }

  /**
   * Subscribe a session for MCP drift: when the current selection diverges
   * from what the connection attached with (and the turn is not mid-flight),
   * seamlessly reload the session so the agent process restarts its MCP
   * servers with the new list. A drift surfacing while `running` simply waits
   * — the autorun re-fires when the status flips back to idle. A
   * `run_in_background` task reads as idle too, so its count is read here as
   * well: it both holds the converge back and, by changing, re-fires the
   * autorun once the task ends and the waiting drift can finally apply.
   *
   * The autorun runs synchronously on creation, so callers MUST record the
   * session's `_mcpSelectionAtAttach` snapshot BEFORE wiring this — otherwise a
   * pinned session's first run compares against `undefined` and reloads itself.
   */
  private _wireMcpDrift(session: AcpSession): void {
    this._register(
      autorun((r) => {
        const selection = session.mcpServerSelection.read(r)
        const status = session.status.read(r)
        const sid = session.sessionIdOnAgent.read(r)
        const replaying = session.isReplayingHistory.read(r)
        const backgroundTasks = session.backgroundTaskCount.read(r)
        if (sid === undefined || status === 'closed') return
        if (session.readOnly) return
        // Mid-replay the session is attached but its history is still loading;
        // reloading now would race the replay. The autorun re-fires when
        // endHistoryReplay flips this back.
        if (replaying) return
        if (status !== 'idle' || backgroundTasks > 0) return
        const attached = this._mcpSelectionAtAttach.get(session.id)
        if (selectionEquals(attached ?? null, selection)) return
        this._convergeMcpDrift(session)
      }),
    )
  }

  private _convergeMcpDrift(session: IAcpSession): void {
    const sid = session.sessionIdOnAgent.get()
    if (sid === undefined) {
      // Still connecting: `_connectSession` snapshots the pin at the moment
      // session/new is issued; a change made afterwards is caught by the
      // drift autorun once the session attaches. Nothing to do here.
      return
    }
    // The reload close+resumes the session, which kills whatever the agent is
    // running — a `run_in_background` task included, even though the core
    // status already reads 'idle' for it. The drift autorun re-fires when the
    // task ends, so the waiting change still lands.
    if (
      session.status.get() !== 'idle' ||
      session.backgroundTaskCount.get() > 0 ||
      session.isReplayingHistory.get()
    ) {
      return
    }
    const attached = this._mcpSelectionAtAttach.get(session.id)
    const selection = session.mcpServerSelection.get()
    // Both callers re-check the snapshot: the drift autorun fires on the
    // explicit change itself (attached still holds the pre-change pin), and a
    // 'drift' converge unconditionally reloading alongside the 'explicit' one
    // double-reloads the session — the close+resume pair races itself.
    if (!selectionEquals(attached ?? null, selection)) {
      void this._reloadSessionForMcpChange(session)
    }
  }

  /**
   * Seamless MCP reload: close the live session and immediately resume it via
   * `session/load`. The agent forks detect the changed `mcpServers` fingerprint
   * and recreate the underlying session process with the new MCP set, replaying
   * the conversation — the user keeps the timeline, the MCP servers restart.
   * We warn up front because the restart invalidates the model's prompt cache,
   * making the next turn slower (and, on metered plans, pricier).
   */
  private async _reloadSessionForMcpChange(session: IAcpSession): Promise<void> {
    const sid = session.sessionIdOnAgent.get()
    if (sid === undefined || this._mcpReloadingSessions.has(sid)) return
    this._mcpReloadingSessions.add(sid)
    const localId = session.id
    let replacing = false
    let replacement: IAcpSession | undefined
    try {
      this._notification.notify({
        severity: Severity.Info,
        message: localize(
          'acp.mcp.reloading',
          'MCP servers changed — restarting the session to apply. This invalidates the model prompt cache, so the next turn may be slower.',
        ),
      })
      this._telemetry.publicLog('acp.session_mcp_reload', { agentId: session.agentId })
      this._logger.info(`reloading session ${sid} to apply MCP server changes`)
      // The reload swaps the session object (and, for a non-empty session, its
      // local id). Rescue the unsent prompt draft before closeSession wipes it
      // so the remounted input restores what the user had typed.
      const draft = AcpPromptDraftCache.load(session.id)
      // An empty session (created but never messaged) was never persisted by
      // the agent, so session/load cannot revive it — replace it with a fresh
      // session pinned to the new selection instead of resuming the old one.
      // A side task is excluded there: it HAS an agent-side transcript (the
      // forked baseline) and carries identity — `sideTaskOf`, the read-only
      // mode pin and `acp.sideTask.models` — none of which a fresh session
      // would get back, so it must take the resume path below.
      const entry = this._history.get(sid)
      this._onWillReplaceSession.fire({ id: localId, sessionIdOnAgent: sid })
      replacing = true
      if (entry !== undefined && isTranscriptlessEmptyRow(entry)) {
        const pin = session.mcpServerSelection.get()
        const title = session.title
        await this.closeSession(sid)
        const fresh = await this.createSession(session.agentId, {
          title,
          ...(pin !== null ? { mcpServerNames: pin } : {}),
          // createSession seeds this under the new id BEFORE activation — the
          // prompt input reads the draft cache once at mount, so handing it
          // over afterwards would be too late.
          ...(draft !== undefined ? { promptDraft: draft } : {}),
        })
        replacement = fresh
        // The title override is unlocked, so a user-chosen (manual) title must
        // be re-locked to keep its protection against auto titles.
        if (entry.manualTitle === true) fresh.renameTitle(title)
        this.setActive(fresh.id)
        return
      }
      await this.closeSession(sid)
      // A resumed session is keyed by the agent id (id === sid), so the draft
      // can be re-seeded up front — before resumeSession registers (and
      // activates) the session, which is what mounts the prompt input.
      if (draft !== undefined) AcpPromptDraftCache.save(sid, draft)
      const resumed = await this.resumeSession(sid)
      replacement = resumed
      this.setActive(resumed.id)
    } catch (err) {
      this._logger.warn(`MCP session reload failed: ${(err as Error).message}`)
      this._notification.notify({
        severity: Severity.Error,
        message: localize('acp.mcp.reloadFailed', 'Failed to restart the session: {message}', {
          message: (err as Error).message,
        }),
      })
    } finally {
      this._mcpReloadingSessions.delete(sid)
      if (replacing) {
        this._onDidReplaceSession.fire({ id: localId, sessionIdOnAgent: sid, replacement })
      }
    }
  }

  private _warnDroppedMcpServers(
    agentName: string,
    dropped: ReadonlyArray<{ name: string; transport: 'http' | 'sse' }>,
  ): void {
    if (dropped.length === 0) return
    for (const d of dropped) {
      this._logger.warn(
        `mcpServers: "${d.name}" uses ${d.transport} transport which ${agentName} does not support, skipped`,
      )
    }
    const names = dropped.map((d) => `"${d.name}"`).join(', ')
    this._notification.notify({
      severity: Severity.Warning,
      message: localize(
        'acp.mcpTransportUnsupported',
        '{agent} does not support the configured MCP transport for {names}; these servers were skipped.',
        { agent: agentName, names },
      ),
    })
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

/** Order-sensitive equality for two selection values (`null` = inherit). */
function selectionEquals(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (a.length !== b.length) return false
  return a.every((x, i) => x === b[i])
}

/**
 * Normalize an MCP status payload (claude's system-init `mcp_servers` or the
 * codex fork's `_universe/mcp_server_status` `servers`) into the shape
 * {@link AcpSession.applyMcpServerSnapshot} accepts, dropping malformed entries.
 */
function readMcpServerStatuses(raw: readonly unknown[]): Array<{ name: string; status: string }> {
  return raw
    .filter((s): s is { name: string; status: string } => {
      if (s == null || typeof s !== 'object') return false
      const o = s as { name?: unknown; status?: unknown }
      return typeof o.name === 'string' && typeof o.status === 'string'
    })
    .map((s) => ({ name: s.name, status: s.status }))
}

function messageIdsThrough(
  messages: readonly { readonly role: string; readonly messageId?: string }[],
  anchorMessageId?: string,
): readonly string[] {
  const ids: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' || message.messageId === undefined) continue
    ids.push(message.messageId)
    if (anchorMessageId !== undefined && message.messageId === anchorMessageId) return ids
  }
  return anchorMessageId === undefined ? ids : []
}

function messageIdsBeforeCompaction(
  timeline: readonly TimelineItem[],
  anchor: string,
): readonly string[] {
  const ids: string[] = []
  for (const item of timeline) {
    if (item.kind === 'compaction' && item.compaction.forkAnchor === anchor) return ids
    if (
      item.kind === 'message' &&
      item.message.role === 'user' &&
      item.message.messageId !== undefined
    ) {
      ids.push(item.message.messageId)
    }
  }
  return []
}

/**
 * Override each select option's `currentValue` with the user's saved value
 * (`desired[optionId]`) when one exists, differs, and is offered by the option.
 * Used both to build the optimistic seed bag AND to pre-reconcile the
 * authoritative `session/new` / `session/load` bag before it lands in the
 * observable — so the server default for an option the user has a saved
 * preference for never flashes on screen.
 *
 * Returns the (possibly new) bag plus the ids that were actually overridden.
 * Those ids identify options whose *server* value differs from the user's
 * choice and therefore still need a real `setConfigOption` RPC to the agent —
 * the visual override alone does not change anything agent-side.
 */
function overrideConfigOptionValues(
  bag: readonly SessionConfigOption[],
  desired: Readonly<Record<string, string>>,
): { bag: readonly SessionConfigOption[]; overridden: readonly string[] } {
  if (bag.length === 0 || Object.keys(desired).length === 0) return { bag, overridden: [] }
  const overridden: string[] = []
  const next = bag.map((opt) => {
    if (opt.type !== 'select') return opt
    const want = desired[opt.id]
    if (want === undefined || want === opt.currentValue) return opt
    // Only override to a value the option actually offers; otherwise leave the
    // server value so the bar never shows an unselectable entry.
    if (!selectOptionHasValue(opt, want)) return opt
    overridden.push(opt.id)
    return { ...opt, currentValue: want }
  })
  return overridden.length > 0 ? { bag: next, overridden } : { bag, overridden: [] }
}
