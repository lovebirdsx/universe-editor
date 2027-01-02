/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/acpSessionService.ts
 *  Drives AcpSessionService with a fake AcpClientService backed by an
 *  in-memory ACP stream pair + a stub Agent implementation. We dispatch
 *  session/update notifications via the sink the service registers on
 *  connect() to exercise the streaming / tool-call / plan code paths
 *  without going through the SDK wire.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  autorun,
  ConfigurationService,
  ConfigurationTarget,
  Emitter,
  Event,
  NoopTelemetryService,
  NullLogger,
  observableValue,
  Severity,
  StorageScope,
  URI,
  UriIdentityService,
} from '@universe-editor/platform'
import type {
  IConfigurationService,
  INotification,
  INotificationHandle,
  INotificationService,
  IObservable,
  ISettableObservable,
  IStorageService,
  ITelemetryService,
  IWorkspace,
  IWorkspaceService,
} from '@universe-editor/platform'

const FAKE_URI_IDENTITY = new UriIdentityService('linux')
import {
  AgentSideConnection,
  ClientSideConnection,
  PROTOCOL_VERSION,
  type Agent,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type Client,
  type ContentBlock,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type McpCapabilities,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk'
import { AcpSessionService, mergeClaudeAuthEnvSettings } from '../acpSessionService.js'
import type { IAcpSessionProviderContext } from '../acpSessionProviderContext.js'
import type { AcpAutomationProfile } from '../acpAutomationProfile.js'
import {
  AcpSession,
  PLAN_AUTO_EXECUTE_DELAY_MS,
  REWIND_SESSION_METHOD,
  SIDE_TASK_ROLE_PROMPT,
  orphanToolCallNotice,
} from '../acpSession.js'
import type { IAcpSession } from '../acpSession.js'
import type { AcpPendingElicitation, AcpPendingPermission } from '../acpSessionModel.js'
import { ACP_CAPABILITIES_META_KEY, SUBAGENT_TRANSCRIPT_CAPABILITY } from '../acpExtMethods.js'
import { AcpSessionHistoryService } from '../acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../acpSideTaskIndex.js'
import { AcpCompactionStatsService } from '../acpCompactionStats.js'
import { AcpAgentDefaultsService } from '../acpAgentDefaultsService.js'
import { AcpAuthGuidanceService } from '../acpAuthGuidanceService.js'
import { AcpSessionFactory } from '../acpSessionFactory.js'
import { InMemoryAcpMessageAttachmentStore } from '../acpMessageAttachmentStore.js'
import { PLAN_PERMISSION_POLICY_KEY } from '../planPermissionPolicy.js'
import { AcpPromptDraftCache } from '../acpPromptDraftCache.js'
import { AcpPromptCancelledDraftStash } from '../acpPromptCancelledDraftStash.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'
import { StubConfigOptionsCache } from './stubConfigOptionsCache.js'
import { StubExtensionMcpServersService } from './stubExtensionMcpServers.js'
import { StubMcpServerEnablementService } from './stubMcpServerEnablement.js'
import { StubAgentMcpConfigService } from './stubAgentMcpConfig.js'
import { StubFileService } from './stubFileService.js'
import { StubSessionTitleService } from './stubSessionTitleService.js'
import type { IAcpSessionTitleService } from '../acpSessionTitleService.js'
import {
  IAcpClientService,
  getDefaultInitParamsForTests,
  type IAcpClientConnection,
  type IAcpClientNotificationSink,
} from '../../acpClientService.js'
import type { IAcpAgentRegistry } from '../../acpAgentRegistry.js'
import type { IAcpPermissionHandler } from '../../acpPermissionHandler.js'
import { createInMemoryAcpPair } from '../../testing/inMemoryAcpPair.js'
import { SIDE_TASK_MODELS_KEY } from '../../sideTaskConfig.js'
import { stubEnvSnapshotService } from './stubEnvSnapshotService.js'
import { stubAcpModelCandidateService } from './stubAcpModelCandidateService.js'
import { stubAcpCodexAutoReviewGuard } from './stubAcpCodexAutoReviewGuard.js'
import { stubSubProjectService } from './stubSubProjectService.js'
import { stubLastSessionCwdServiceForTest } from './stubLastSessionCwdService.js'
import { stubClaudeConfigService, type StubClaudeConfigService } from './stubClaudeConfigService.js'
import { stubCodexConfigService, type StubCodexConfigService } from './stubCodexConfigService.js'
import type { IAcpModelCandidateService } from '../../acpModelCandidateService.js'
import { stubWindowsService } from './stubWindowsService.js'
import type { IEnvironmentSnapshotService } from '../../../../../shared/ipc/environmentSnapshotService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

class FakeAgentRegistry implements IAcpAgentRegistry {
  declare readonly _serviceBrand: undefined
  list() {
    return [
      { id: 'fake', name: 'Fake Agent', command: '/x', args: [] },
      { id: 'claude-code', name: 'Claude Code', command: '/claude', args: [] },
      { id: 'codex', name: 'Codex', command: '/codex', args: [] },
    ]
  }
  allAgentIds(): readonly string[] {
    // Empty on purpose — these tests exercise createSession/resumeSession in
    // isolation; the protocol-hydrate sweep that consumes allAgentIds() runs
    // through its own dedicated tests with a real ACP pair.
    return []
  }
  get(agentId: string) {
    const found = this.list().find((a) => a.id === agentId)
    if (found) return found
    throw new Error(`unknown agent ${agentId}`)
  }
  resolve(agentId: string) {
    return { command: this.get(agentId).command, args: this.get(agentId).args }
  }
  defaultAgentId(): string {
    return 'fake'
  }
  readonly defaultAgentIdObs = observableValue<string>('fake.defaultAgentId', 'fake')
  setDefaultAgentId(_agentId: string): void {}
  async health(): Promise<{ available: boolean }> {
    return { available: true }
  }
}

class FakeWorkspaceService implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  current: IWorkspace | null = null
  private readonly _onDidChangeWorkspace = new Emitter<IWorkspace | null>()
  readonly onDidChangeWorkspace = this._onDidChangeWorkspace.event
  readonly recent: readonly never[] = []
  private readonly _onDidChangeRecent = new Emitter<readonly never[]>()
  readonly onDidChangeRecent = this._onDidChangeRecent.event
  readonly whenReady: Promise<void> = Promise.resolve()
  async openFolder() {}
  async closeFolder() {}
  async clearRecent() {}
  async removeRecent() {}
}

/** Workspace rooted at a local folder — `_currentCwd()` resolves to `folder.fsPath`. */
class FolderWorkspaceService extends FakeWorkspaceService {
  constructor(folderPath: string) {
    super()
    this.current = { folder: URI.file(folderPath), name: folderPath }
  }
}

class StubNotificationService implements INotificationService {
  declare readonly _serviceBrand: undefined
  readonly notifications: IObservable<readonly INotification[]> = observableValue<
    readonly INotification[]
  >('stub.notifications', [])
  readonly unreadCount: IObservable<number> = observableValue<number>('stub.unread', 0)
  readonly centerVisible: IObservable<boolean> = observableValue<boolean>('stub.center', false)
  readonly captured: { message: string; severity: unknown }[] = []
  notify(opts: { severity: unknown; message: string }): INotificationHandle {
    this.captured.push({ message: opts.message, severity: opts.severity })
    return { close: () => {} } as unknown as INotificationHandle
  }
  prompt(): Promise<void> {
    return Promise.resolve()
  }
  status(): INotificationHandle {
    return { close: () => {} } as unknown as INotificationHandle
  }
  dismiss(): void {}
  clearAll(): void {}
  toggleCenter(): void {}
  markAllAsRead(): void {}
  cancelProgress(): void {}
}

class StubPermissionHandler implements IAcpPermissionHandler {
  declare readonly _serviceBrand: undefined
  autoApproveResult: RequestPermissionResponse | undefined = undefined
  readonly persisted: string[] = []
  tryAutoApprove(_params: RequestPermissionRequest): RequestPermissionResponse | undefined {
    return this.autoApproveResult
  }
  persistAllow(kind: string): void {
    this.persisted.push(kind)
  }
}

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly store = new Map<string, unknown>()
  readonly onDidChangeWorkspaceScope = Event.None
  async get<T = unknown>(key: string, _scope?: StorageScope): Promise<T | undefined> {
    return this.store.get(key) as T | undefined
  }
  async set(key: string, value: unknown): Promise<void> {
    this.store.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this.store.delete(key)
  }
}

/** Extract the text of every `text` block, in order. */
function textBlocksOf(blocks: readonly ContentBlock[]): string[] {
  return blocks
    .filter((b): b is ContentBlock & { type: 'text' } => b.type === 'text')
    .map((b) => b.text)
}

function makeHistory(): AcpSessionHistoryService {
  return new AcpSessionHistoryService(
    new FakeStorage(),
    new FakeWorkspaceService(),
    new NoopTelemetryService(),
    new StubLoggerService(),
    FAKE_URI_IDENTITY,
    new AcpSideTaskIndexService(
      new FakeStorage(),
      new NoopTelemetryService(),
      new StubLoggerService(),
    ),
  )
}

function makeCompactionStats(): AcpCompactionStatsService {
  return new AcpCompactionStatsService(
    new FakeStorage(),
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
}

function makeAgentDefaults(): AcpAgentDefaultsService {
  return new AcpAgentDefaultsService(
    new FakeStorage(),
    new FakeWorkspaceService(),
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
}

// ---------------------------------------------------------------------------
// Stub Agent — replays a configurable script of responses to the four
// AcpSessionService outbound methods (initialize, newSession, prompt, cancel).
// Tests can also override individual handlers per-instance.
// ---------------------------------------------------------------------------

interface StubAgentOptions {
  /** When true, prompt() never resolves — used to exercise cancelTurn. */
  promptHangs?: boolean
  /**
   * When true, each prompt() returns a deferred whose resolve/reject is pushed
   * to `promptDeferreds` — lets tests orchestrate the settle order of several
   * concurrent (steering) prompts.
   */
  promptControl?: boolean
  /** When true, initialize() never resolves — used to exercise startup timeout. */
  initializeHangs?: boolean
  /** Advertised MCP transports; omitted means the agent supports none (stdio only). */
  mcpCapabilities?: McpCapabilities
  /** When true, advertise loadSession so resumeSession can proceed. */
  loadSession?: boolean
  /** When true, loadSession() never resolves — used to inject updates mid-replay. */
  loadSessionHangs?: boolean
  /**
   * Number of leading loadSession() calls that reject (a failing resume attempt).
   * Counted across every connection's agent, because a retry lands on a fresh
   * Connection (and therefore a fresh StubAgent) while still being the "same"
   * user-visible retry.
   */
  loadSessionFailures?: number
  /** configOptions the agent returns from newSession (and loadSession). */
  newSessionConfigOptions?: readonly SessionConfigOption[]
  /**
   * configOptions the agent returns from loadSession. Separate from
   * `newSessionConfigOptions` so a test can model the catalog a resume really
   * sees (the read-only pin of a side task is only effective when the agent
   * advertises the pinned value).
   */
  loadSessionConfigOptions?: readonly SessionConfigOption[]
  /** Fixed PromptResponse to return (e.g. to echo a specific userMessageId). */
  promptResponse?: PromptResponse
  /** When true, advertise sessionCapabilities.fork so forkSession can proceed. */
  forkCapable?: boolean
  /**
   * When true, advertise the universe rewind capability via initialize `_meta`
   * so rewindSession is unlocked. `filesRolledBackByAgent` controls whether the
   * agent rolls files back itself (Claude) or leaves it to the client (Codex).
   */
  rewindCapable?: boolean
  filesRolledBackByAgent?: boolean
  /** sessionId returned from unstable_forkSession (the new forked session id). */
  forkedSessionId?: string
  /** Result returned from extMethod(REWIND_SESSION_METHOD). */
  rewindResult?: Record<string, unknown>
  /** Extra delay before initialize() resolves — exercises slow-handshake paths. */
  initializeDelayMs?: number
  /** Extra delay before newSession() resolves — exercises slow session/new. */
  newSessionDelayMs?: number
  /**
   * When defined, newSession/loadSession/resumeSession report
   * `_meta.codex.modelKnownInCatalog` with this value — the fork's own-catalogue
   * verdict the editor reads to gate the context-window warning. Absent models an
   * old fork dist that never reports the field.
   */
  modelKnownInCatalog?: boolean
}

class StubAgent implements Agent {
  readonly initializeCalls: InitializeRequest[] = []
  readonly newSessionCalls: NewSessionRequest[] = []
  readonly loadSessionCalls: LoadSessionRequest[] = []
  readonly resumeSessionCalls: ResumeSessionRequest[] = []
  readonly promptCalls: PromptRequest[] = []
  readonly cancelCalls: CancelNotification[] = []
  readonly setConfigOptionCalls: SetSessionConfigOptionRequest[] = []
  readonly extMethodCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly forkCalls: ForkSessionRequest[] = []
  /** Set by the fake client right after construction so the agent can stream. */
  connection?: AgentSideConnection
  /**
   * Updates the rewind ext-method streams before answering — the shortened
   * history the fork replays while the editor's replay window is still open.
   * Assigned per test because the anchor messageId only exists after sendPrompt.
   */
  rewindSessionUpdates: readonly SessionNotification[] = []
  /** Awaited inside the rewind ext-method — holds the replay window open. */
  rewindSessionGate: (() => Promise<void>) | undefined = undefined
  /** Deferred controls for promptControl mode, one per in-flight prompt(). */
  readonly promptDeferreds: Array<{
    resolve: () => void
    reject: (err: Error) => void
  }> = []

  constructor(
    private readonly _agentSessionId: string,
    private readonly _opts: StubAgentOptions = {},
    /** Shared across the client's connections — see `loadSessionFailures`. */
    private readonly _loadFailureBudget?: { remaining: number },
  ) {}

  initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.initializeCalls.push(params)
    if (this._opts.initializeHangs) return new Promise<never>(() => {})
    const response = {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: (this._opts.loadSession ?? false) || (this._opts.loadSessionHangs ?? false),
        promptCapabilities: {},
        ...(this._opts.forkCapable ? { sessionCapabilities: { fork: {} } } : {}),
        ...(this._opts.mcpCapabilities ? { mcpCapabilities: this._opts.mcpCapabilities } : {}),
        ...(this._opts.rewindCapable
          ? {
              _meta: {
                [ACP_CAPABILITIES_META_KEY]: {
                  rewind: {
                    filesRolledBackByAgent: this._opts.filesRolledBackByAgent ?? true,
                  },
                },
              },
            }
          : {}),
      },
      authMethods: [],
    } as unknown as InitializeResponse
    const delay = this._opts.initializeDelayMs
    if (delay !== undefined) {
      return new Promise((resolve) => setTimeout(() => resolve(response), delay))
    }
    return Promise.resolve(response)
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.newSessionCalls.push(params)
    const response = {
      sessionId: this._agentSessionId,
      ...(this._opts.newSessionConfigOptions
        ? { configOptions: this._opts.newSessionConfigOptions }
        : {}),
      ...(this._opts.modelKnownInCatalog !== undefined
        ? { _meta: { codex: { modelKnownInCatalog: this._opts.modelKnownInCatalog } } }
        : {}),
    } as unknown as NewSessionResponse
    const delay = this._opts.newSessionDelayMs
    if (delay !== undefined) {
      return new Promise((resolve) => setTimeout(() => resolve(response), delay))
    }
    return Promise.resolve(response)
  }

  prompt(params: PromptRequest): Promise<PromptResponse> {
    this.promptCalls.push(params)
    if (this._opts.promptHangs) return new Promise<never>(() => {})
    if (this._opts.promptControl) {
      return new Promise<PromptResponse>((resolve, reject) => {
        this.promptDeferreds.push({
          resolve: () => resolve({ stopReason: 'end_turn' } as unknown as PromptResponse),
          reject,
        })
      })
    }
    return Promise.resolve(
      this._opts.promptResponse ?? ({ stopReason: 'end_turn' } as unknown as PromptResponse),
    )
  }

  cancel(params: CancelNotification): Promise<void> {
    this.cancelCalls.push(params)
    return Promise.resolve()
  }

  setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    this.setConfigOptionCalls.push(params)
    return Promise.resolve({} as unknown as SetSessionConfigOptionResponse)
  }

  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.loadSessionCalls.push(params)
    if (this._opts.loadSessionHangs) return new Promise<never>(() => {})
    if (this._loadFailureBudget !== undefined && this._loadFailureBudget.remaining > 0) {
      this._loadFailureBudget.remaining--
      return Promise.reject(new RequestError(-32603, 'load RPC exploded', {}))
    }
    const response = {
      ...(this._opts.loadSessionConfigOptions !== undefined
        ? { configOptions: this._opts.loadSessionConfigOptions }
        : {}),
      ...(this._opts.modelKnownInCatalog !== undefined
        ? { _meta: { codex: { modelKnownInCatalog: this._opts.modelKnownInCatalog } } }
        : {}),
    } as unknown as LoadSessionResponse
    return Promise.resolve(response)
  }

  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    this.resumeSessionCalls.push(params)
    const response = {
      ...(this._opts.modelKnownInCatalog !== undefined
        ? { _meta: { codex: { modelKnownInCatalog: this._opts.modelKnownInCatalog } } }
        : {}),
    } as unknown as ResumeSessionResponse
    return Promise.resolve(response)
  }

  authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse | void> {
    return Promise.resolve()
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.extMethodCalls.push({ method, params })
    if (method === REWIND_SESSION_METHOD) {
      // Streamed INSIDE the RPC: the editor brackets its replay window around
      // this call, exactly like the fork's replaySessionHistory does.
      for (const update of this.rewindSessionUpdates) {
        await this.connection?.sessionUpdate(update)
      }
      await (this.rewindSessionGate?.() ?? Promise.resolve())
      return this._opts.rewindResult ?? { canRewind: true }
    }
    return {}
  }

  unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    this.forkCalls.push(params)
    return Promise.resolve({
      sessionId: this._opts.forkedSessionId ?? `${this._agentSessionId}-fork`,
    } as unknown as ForkSessionResponse)
  }
}

/**
 * Captures the sink + connection so tests can inject inbound traffic.
 */
interface ConnectedSession {
  readonly sink: IAcpClientNotificationSink
  readonly agent: StubAgent
  readonly agentConn: AgentSideConnection
  readonly clientConn: ClientSideConnection
  /** Set to true once the returned IAcpClientConnection.dispose() runs. */
  disposed: boolean
  /**
   * Dispose the lease exactly like the pool does when it evicts a dead entry —
   * closes both stream ends, so the SDK aborts the signal and the session's
   * close listener seals it (the way to simulate a reaper kill / crash).
   */
  disposeLease: () => void
}

interface FakeAcpClientOptions {
  readonly stubOptions?: StubAgentOptions
}

class FakeAcpClientService implements IAcpClientService {
  declare readonly _serviceBrand: undefined
  /** One ConnectedSession per connect() call, in order. */
  readonly connected: ConnectedSession[] = []
  private _agentSeq = 0
  private _sink: IAcpClientNotificationSink | undefined
  private _loadFailureBudget: { remaining: number } | undefined

  constructor(private readonly _opts: FakeAcpClientOptions = {}) {}

  setNotificationSink(sink: IAcpClientNotificationSink): void {
    this._sink = sink
  }

  drainAll(): void {
    // best-effort close of in-flight streams in tests
  }

  killConnectionFor(): void {}

  async connect(_agentId: string): Promise<IAcpClientConnection> {
    const sink = this._sink
    if (!sink) throw new Error('FakeAcpClientService.connect: sink not installed')
    const agentSessionId = `agent-${++this._agentSeq}`
    const pair = createInMemoryAcpPair()
    const budget = (this._loadFailureBudget ??= {
      remaining: this._opts.stubOptions?.loadSessionFailures ?? 0,
    })
    const agent = new StubAgent(agentSessionId, this._opts.stubOptions ?? {}, budget)
    const agentConn = new AgentSideConnection(() => agent, pair.agentStream)
    agent.connection = agentConn
    const clientImpl: Client = {
      requestPermission: (params) => sink.onRequestPermission(params),
      sessionUpdate: async (params) => {
        sink.onSessionUpdate(params)
      },
      extNotification: async (method, params) => {
        sink.onExtNotification?.(method, params)
      },
    }
    const clientConn = new ClientSideConnection(() => clientImpl, pair.clientStream)

    const initializeResult = clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    })
    initializeResult.catch(() => {})

    const disposeLease = (): void => {
      session.disposed = true
      // Close both writers to signal end-of-stream — SDK then aborts the
      // ClientSideConnection's signal and resolves `closed`. We swallow
      // double-close errors so dispose() stays idempotent.
      void pair.clientStream.writable.close().catch(() => {})
      void pair.agentStream.writable.close().catch(() => {})
    }
    const session: ConnectedSession = {
      sink,
      agent,
      agentConn,
      clientConn,
      disposed: false,
      disposeLease,
    }
    this.connected.push(session)
    return {
      conn: clientConn,
      initializeResult,
      attachSession: (): void => {},
      dispose: disposeLease,
    }
  }
}

describe('AcpSessionService', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService
  let notifications: StubNotificationService
  let permission: StubPermissionHandler
  let config: IConfigurationService
  let history: AcpSessionHistoryService
  let providerContext: IAcpSessionProviderContext
  beforeEach(() => {
    client = new FakeAcpClientService()
    notifications = new StubNotificationService()
    permission = new StubPermissionHandler()
    config = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const changeTracker = new StubSessionChangeTracker()
    const titleService = new StubSessionTitleService()
    const compactionStats = makeCompactionStats()
    providerContext = {
      _serviceBrand: undefined,
      onDidChangeContext: Event.None,
      getProviderContext: () => undefined,
      refresh: async () => undefined,
      resolveProviderBinding: async () => ({
        kind: 'provider',
        providerId: 'acme',
        protocol: 'anthropic-messages',
        endpointHost: 'gateway.example.com',
        source: { kind: 'layer', layer: 'local' },
      }),
    } as IAcpSessionProviderContext
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        changeTracker,
        titleService,
        compactionStats,
        new InMemoryAcpMessageAttachmentStore(),
        providerContext,
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  })

  afterEach(() => {
    svc.dispose()
  })

  it('records the actual provider binding after the session starts', async () => {
    const session = await svc.createSession()
    await session.whenConnected()
    await vi.waitFor(() => {
      const durable = session.sessionIdOnAgent.get()
      expect(durable).toBeDefined()
      expect(history.get(durable!)?.providerBindings).toEqual([
        {
          kind: 'provider',
          providerId: 'acme',
          protocol: 'anthropic-messages',
          endpointHost: 'gateway.example.com',
          source: { kind: 'layer', layer: 'local' },
        },
      ])
    })
    expect(session.providerBindings?.get().status).toBe('recorded')
  })

  it('advertises subagent-transcript in the default init params', () => {
    const caps = getDefaultInitParamsForTests().clientCapabilities
    expect(caps?._meta?.[SUBAGENT_TRANSCRIPT_CAPABILITY]).toBe(true)
  })

  it('createSession spawns a connection and appends to sessions / sets active', async () => {
    const session = await svc.createSession()
    await session.whenConnected()
    expect(session.agentId).toBe('fake')
    expect(svc.sessions.get()).toHaveLength(1)
    expect(svc.activeSession.get()?.id).toBe(session.id)
    expect(svc.activeSessionId.get()).toBe(session.id)
  })

  it('createSession passes options.cwd to session/new instead of the workspace folder', async () => {
    const session = await svc.createSession(undefined, { cwd: '/tmp/deep-link-cwd' })
    await session.whenConnected()
    expect(client.connected[0]!.agent.newSessionCalls[0]!.cwd).toBe('/tmp/deep-link-cwd')
  })

  it('createSession in an empty window falls back to the user home as cwd', async () => {
    vi.stubGlobal('window', { ipc: { home: '/home/testuser' } })
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      expect(client.connected[0]!.agent.newSessionCalls[0]!.cwd).toBe('/home/testuser')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('createSession without options reuses the cwd remembered from the previous create', async () => {
    const lastSessionCwd = stubLastSessionCwdServiceForTest()
    const folderSvc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FolderWorkspaceService('/ws'),
      config,
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      lastSessionCwd,
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )

    // Explicit scope pick → remembered.
    const explicit = await folderSvc.createSession(undefined, { cwd: '/ws/sub' })
    await explicit.whenConnected()
    expect(lastSessionCwd.lastCwd()).toEqual({ cwd: '/ws/sub' })

    // Plain create → defaults to the remembered directory, not the workspace root.
    const plain = await folderSvc.createSession()
    await plain.whenConnected()
    expect(client.connected[1]!.agent.newSessionCalls[0]!.cwd).toBe('/ws/sub')
    folderSvc.dispose()
  })

  it('createSession with rememberCwd: false leaves the remembered cwd untouched', async () => {
    const lastSessionCwd = stubLastSessionCwdServiceForTest()
    lastSessionCwd.remember('/ws/sub', undefined)
    const folderSvc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FolderWorkspaceService('/ws'),
      config,
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      lastSessionCwd,
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )

    // Automated-style create: its explicit cwd must not overwrite the memory.
    const automated = await folderSvc.createSession(undefined, {
      cwd: '/ws/trigger',
      rememberCwd: false,
    })
    await automated.whenConnected()
    expect(client.connected[0]!.agent.newSessionCalls[0]!.cwd).toBe('/ws/trigger')
    expect(lastSessionCwd.lastCwd()).toEqual({ cwd: '/ws/sub' })

    // A plain create still defaults to the remembered directory.
    const plain = await folderSvc.createSession()
    await plain.whenConnected()
    expect(client.connected[1]!.agent.newSessionCalls[0]!.cwd).toBe('/ws/sub')
    folderSvc.dispose()
  })

  it('createSession ignores a remembered cwd outside the workspace (foreign)', async () => {
    const lastSessionCwd = stubLastSessionCwdServiceForTest()
    lastSessionCwd.remember('/elsewhere/src', undefined)
    const folderSvc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FolderWorkspaceService('/ws'),
      config,
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      lastSessionCwd,
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )

    const session = await folderSvc.createSession()
    await session.whenConnected()
    // Falls back to the workspace root.
    expect(client.connected[0]!.agent.newSessionCalls[0]!.cwd).toBe('/ws')
    folderSvc.dispose()
  })

  it('createSession ignores a remembered cwd from a different authority', async () => {
    const lastSessionCwd = stubLastSessionCwdServiceForTest()
    lastSessionCwd.remember('/ws/sub', 'ssh-remote+box')
    const folderSvc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FolderWorkspaceService('/ws'),
      config,
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      lastSessionCwd,
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )

    const session = await folderSvc.createSession()
    await session.whenConnected()
    expect(client.connected[0]!.agent.newSessionCalls[0]!.cwd).toBe('/ws')
    folderSvc.dispose()
  })

  it('registers createSession sessions so they dispose with the service (no leak)', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    expect(conn.disposed).toBe(false)
    svc.dispose()
    // Disposing the service must cascade to the session's connection. Without
    // `this._register(session)` in createSession the session is orphaned and
    // its DisposableStore leaks (reported by DisposableTracker on teardown).
    expect(conn.disposed).toBe(true)
  })

  it('records a complete create profile for the handshake', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const profiles = svc.getSessionCreateProfiles()
    expect(profiles).toHaveLength(1)
    const profile = profiles[0]!
    expect(profile.agentId).toBe('fake')
    expect(profile.failed).toBeUndefined()
    expect(profile.endedAt).toBeDefined()
    // The fake client service does not emit the client-layer steps
    // (willResolveBinary / willSpawn / willInitialize) — those belong to the
    // real AcpClientService. The service-layer sequence must be complete.
    expect(profile.steps.map((s) => s.name)).toEqual([
      'willResolveMcp',
      'didResolveMcp',
      'willConnect',
      'didConnect',
      'willNewSession',
      'didNewSession',
      'didHistoryAdd',
      'didAttach',
    ])
    const ats = profile.steps.map((s) => s.at)
    expect([...ats].sort((a, b) => a - b)).toEqual(ats)
  })

  it('captures a slow session/new in the create profile', async () => {
    const slowClient = new FakeAcpClientService({ stubOptions: { newSessionDelayMs: 30 } })
    const slowSvc = new AcpSessionService(
      slowClient,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await slowSvc.createSession()
    await s.whenConnected()
    const profile = slowSvc.getSessionCreateProfiles()[0]!
    const at = (name: string) => profile.steps.find((st) => st.name === name)!.at
    expect(at('didNewSession') - at('willNewSession')).toBeGreaterThanOrEqual(25)
    slowSvc.dispose()
  })

  it('setActive switches the active session', async () => {
    const a = await svc.createSession()
    const b = await svc.createSession()
    await a.whenConnected()
    await b.whenConnected()
    expect(svc.activeSession.get()?.id).toBe(b.id)
    svc.setActive(a.id)
    expect(svc.activeSession.get()?.id).toBe(a.id)
    expect(svc.activeSessionId.get()).toBe(a.id)
  })

  it('routes session/update notifications to the matching session by agentSessionId', async () => {
    const a = await svc.createSession()
    const b = await svc.createSession()
    await a.whenConnected()
    await b.whenConnected()
    const connA = client.connected[0]!
    const connB = client.connected[1]!

    connA.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello A' },
      },
    })
    connB.sink.onSessionUpdate({
      sessionId: 'agent-2',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello B' },
      },
    })

    const aMsgs = a.messages.get()
    const bMsgs = b.messages.get()
    expect(aMsgs.map((m) => m.text)).toEqual(['hello A'])
    expect(bMsgs.map((m) => m.text)).toEqual(['hello B'])
  })

  it('streams chunks into a single message while the turn is open and flushes on completion', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'foo' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'bar' },
      },
    })
    // The second chunk merges in place inside the 16ms batch window — wait for
    // the commit so `.get()` reflects the merged text.
    await new Promise((r) => setTimeout(r, 25))
    const msgsMid = s.messages.get()
    expect(msgsMid).toHaveLength(1)
    expect(msgsMid[0]?.text).toBe('foobar')
    expect(msgsMid[0]?.role).toBe('agent')
  })

  it('stamps a client-generated messageId on the user message and sends it as _meta.messageId', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    await s.sendPrompt('anchor me')

    const user = s.messages.get().find((m) => m.role === 'user')
    expect(user?.messageId).toBeTruthy()
    expect(conn.agent.promptCalls).toHaveLength(1)
    // The id sent on the wire matches the one stamped on the local message.
    expect(conn.agent.promptCalls[0]?._meta?.messageId).toBe(user?.messageId)
  })

  it('adopts the agent-echoed userMessageId when it differs from the sent id', async () => {
    // Build a service whose stub echoes a different userMessageId on the response.
    svc.dispose()
    client = new FakeAcpClientService({
      stubOptions: {
        promptResponse: { stopReason: 'end_turn', _meta: { userMessageId: 'agent-uuid-xyz' } },
      },
    })
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notifications,
      new NoopTelemetryService(),
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    await s.whenConnected()

    await s.sendPrompt('reconcile me')

    const user = s.messages.get().find((m) => m.role === 'user')
    expect(user?.messageId).toBe('agent-uuid-xyz')
  })

  it('batches observer notifications across a burst of chunks (16ms throttle)', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    let observerFires = 0
    const sub = autorun((r) => {
      s.messages.read(r)
      observerFires++
    })
    try {
      expect(observerFires).toBe(1)
      for (let i = 0; i < 10; i++) {
        conn.sink.onSessionUpdate({
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `c${i}` },
          },
        })
      }
      // Chunks after the first merge in place inside the batch window: no
      // observer notification, and the merged text only lands at commit.
      expect(observerFires).toBe(1)

      await new Promise((r) => setTimeout(r, 24))
      expect(observerFires).toBe(2)
      expect(
        s.messages
          .get()
          .map((m) => m.text)
          .join(''),
      ).toBe('c0c1c2c3c4c5c6c7c8c9')
    } finally {
      sub.dispose()
    }
  })

  it('tracks tool calls and updates them in place', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'Read file',
        kind: 'read',
        status: 'in_progress',
      },
    })
    let calls = s.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.status).toBe('in_progress')

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'output' } }],
      },
    })
    calls = s.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.status).toBe('completed')
    expect(calls[0]?.text).toBe('output')
    expect(calls[0]?.title).toBe('Read file')
  })

  it('tool_call_update overrides title and kind when the agent reveals them later', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-exec',
        title: '',
        status: 'pending',
      },
    })
    let calls = s.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.title).toBe('')
    expect(calls[0]?.kind).toBe('unknown')

    const revealedTitle = 'execute cd /tmp && pnpm typecheck'
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-exec',
        title: revealedTitle,
        kind: 'execute',
        status: 'in_progress',
      },
    })
    calls = s.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.title).toBe(revealedTitle)
    expect(calls[0]?.kind).toBe('execute')
    expect(calls[0]?.status).toBe('in_progress')
  })

  it('publishes plan entries verbatim', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'step one', priority: 'high', status: 'pending' },
          { content: 'step two', priority: 'medium', status: 'pending' },
        ],
      },
    })
    const plan = s.plan.get()
    expect(plan).toEqual([
      { content: 'step one', priority: 'high', status: 'pending' },
      { content: 'step two', priority: 'medium', status: 'pending' },
    ])
  })

  it('preserves per-entry status across plan snapshots', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'a', priority: 'medium', status: 'completed' },
          { content: 'b', priority: 'medium', status: 'in_progress' },
          { content: 'c', priority: 'medium', status: 'pending' },
        ],
      },
    })
    expect(s.plan.get().map((e) => e.status)).toEqual(['completed', 'in_progress', 'pending'])
  })

  it('mirrors the plan snapshot onto the history entry', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'step one', priority: 'high', status: 'in_progress' }],
      },
    })
    expect(history.get('agent-1')?.plan).toEqual([
      { content: 'step one', priority: 'high', status: 'in_progress' },
    ])
  })

  it('an empty plan snapshot clears the history mirror', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'step one', priority: 'high', status: 'pending' }],
      },
    })
    expect(history.get('agent-1')?.plan).toBeDefined()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'plan', entries: [] },
    })
    expect(history.get('agent-1')?.plan).toBeUndefined()
  })

  it('closeSession removes the session and clears the active pointer instead of activating another', async () => {
    const a = await svc.createSession()
    const b = await svc.createSession()
    await svc.closeSession(b.id)
    expect(svc.sessions.get().map((x) => x.id)).toEqual([a.id])
    expect(svc.activeSessionId.get()).toBeUndefined()
    expect(svc.activeSession.get()).toBeUndefined()
    await svc.closeSession(a.id)
    expect(svc.activeSessionId.get()).toBeUndefined()
  })

  it('closing the active session leaves a background trigger-style session live but inactive', async () => {
    const background = await svc.createSession(undefined, { activate: false })
    const active = await svc.createSession()
    await active.whenConnected()
    expect(svc.activeSessionId.get()).toBe(active.id)

    await svc.closeSession(active.id)

    expect(svc.sessions.get().map((x) => x.id)).toEqual([background.id])
    expect(svc.activeSessionId.get()).toBeUndefined()
    expect(svc.activeSession.get()).toBeUndefined()
    // The background session itself is untouched — only the active pointer moved.
    expect(svc.getById(background.id)).toBe(background)
  })

  it('closing a background session leaves the active pointer untouched', async () => {
    const background = await svc.createSession(undefined, { activate: false })
    const active = await svc.createSession()
    await active.whenConnected()

    await svc.closeSession(background.id)

    expect(svc.sessions.get().map((x) => x.id)).toEqual([active.id])
    expect(svc.activeSessionId.get()).toBe(active.id)
  })

  it('cancelTurn sends a session/cancel notification to the agent', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    await s.cancelTurn()
    // Cancel arrives async over the SDK stream; flush microtasks.
    await new Promise((r) => setTimeout(r, 10))
    expect(conn.agent.cancelCalls).toHaveLength(1)
    expect(conn.agent.cancelCalls[0]?.sessionId).toBe('agent-1')
  })

  it('getById returns undefined for unknown ids', async () => {
    expect(svc.getById('nope')).toBeUndefined()
    const a = await svc.createSession()
    await a.whenConnected()
    expect(svc.getById(a.id)?.id).toBe(a.id)
  })

  it('cancelTurn aborts the pending session/prompt locally even if agent never responds', async () => {
    // For this test we need a hanging prompt(). Build a service whose fake
    // client wires a stub agent in promptHangs mode.
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('hi there')
    // Give the prompt request time to land on the agent side.
    await new Promise((r) => setTimeout(r, 10))
    expect(conn.agent.promptCalls).toHaveLength(1)
    expect(s.status.get()).toBe('running')

    let cancelRestoreFires = 0
    const sub = s.onDidCancelForRestore(() => cancelRestoreFires++)
    await s.cancelTurn()
    await promptPromise
    expect(s.status.get()).toBe('idle')
    // No '[cancelled]' sentinel — the cancel surfaces via onDidCancelForRestore
    // so the input box can restore the submitted draft instead.
    expect(s.messages.get().some((m) => m.text === '[cancelled]')).toBe(false)
    expect(cancelRestoreFires).toBe(1)
    // The just-sent user message is retracted too — the restored draft replaces
    // it, so the timeline keeps no trace of the cancelled turn.
    expect(s.messages.get().some((m) => m.role === 'user')).toBe(false)
    expect(s.timeline.get().filter((it) => it.kind === 'message')).toHaveLength(0)
    sub.dispose()
  })

  it('cancelTurn persists the retracted message id to history so a later resume filters the replay', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('hi there')
    await new Promise((r) => setTimeout(r, 10))
    const sentMessageId = s.messages.get().find((m) => m.role === 'user')?.messageId
    expect(sentMessageId).toBeDefined()

    await s.cancelTurn()
    await promptPromise

    // The persisted id is the same anchor the wire prompt carried — the
    // transcript's user row has this uuid, so resume replay can match on it.
    expect(conn.agent.promptCalls[0]?._meta?.['messageId']).toBe(sentMessageId)
    expect(history.get('agent-1')?.retractedMessageIds).toEqual([sentMessageId])
  })

  it('cancelTurn after partial agent output is a normal interruption — the turn stays, nothing is restored or persisted', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('hi there')
    await new Promise((r) => setTimeout(r, 10))
    // The agent starts answering — a single streamed character is enough to
    // turn a later cancel into a normal interruption.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'p' },
      },
    })

    let cancelRestoreFires = 0
    const sub = s.onDidCancelForRestore(() => cancelRestoreFires++)
    await s.cancelTurn()
    await promptPromise
    expect(s.status.get()).toBe('idle')

    // The user message and the partial answer both stay on the timeline, and
    // the interruption marker is appended locally — the live stream never
    // delivers the SDK's marker row, but a later resume replays it from the
    // transcript, so live appends the same trace to keep the two identical.
    const texts = s.messages.get().map((m) => `${m.role}:${m.text}`)
    expect(texts).toEqual(['user:hi there', 'agent:p', 'user:[Request interrupted by user]'])
    // No draft restore, no persisted retraction.
    expect(cancelRestoreFires).toBe(0)
    expect(history.get('agent-1')?.retractedMessageIds).toBeUndefined()
    sub.dispose()
  })

  it('cancelTurn with restorePrompt:false does not fire onDidCancelForRestore (rewind path)', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    await s.whenConnected()

    const promptPromise = s.sendPrompt('hi there')
    await new Promise((r) => setTimeout(r, 10))
    let cancelRestoreFires = 0
    const sub = s.onDidCancelForRestore(() => cancelRestoreFires++)
    await s.cancelTurn({ restorePrompt: false })
    await promptPromise
    expect(s.status.get()).toBe('idle')
    expect(cancelRestoreFires).toBe(0)
    // No restore → the sent user message stays on the timeline.
    expect(s.messages.get().some((m) => m.role === 'user' && m.text === 'hi there')).toBe(true)
    sub.dispose()
  })

  it('cancelTurn with no in-flight prompt does not fire onDidCancelForRestore', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    let cancelRestoreFires = 0
    const sub = s.onDidCancelForRestore(() => cancelRestoreFires++)
    await s.cancelTurn()
    expect(cancelRestoreFires).toBe(0)
    sub.dispose()
  })

  function syntheticDenialUpdate(toolCallId: string): SessionNotification {
    return {
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: "The user doesn't want to proceed with this tool use",
            },
          },
        ],
        _meta: { claudeCode: { syntheticDenial: true } },
      },
    }
  }

  it('notifies once for a batch of synthesized denials and marks every card', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // One assistant message can fabricate a whole batch (observed: 4 at once).
    for (const id of ['tc1', 'tc2', 'tc3', 'tc4']) {
      conn.sink.onSessionUpdate(syntheticDenialUpdate(id))
    }

    const denialNotices = notifications.captured.filter(
      (n) => n.severity === Severity.Warning && n.message.includes('misreported'),
    )
    expect(denialNotices).toHaveLength(1)
    const calls = s.toolCalls.get()
    expect(calls).toHaveLength(4)
    expect(calls.every((c) => c.syntheticDenial === true)).toBe(true)
  })

  it('re-arms the synthesized-denial notification on the next turn', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate(syntheticDenialUpdate('tc1'))
    await s.sendPrompt('try again')
    conn.sink.onSessionUpdate(syntheticDenialUpdate('tc2'))

    const denialNotices = notifications.captured.filter(
      (n) => n.severity === Severity.Warning && n.message.includes('misreported'),
    )
    expect(denialNotices).toHaveLength(2)
  })

  it('does not notify for an ordinary failed tool call and leaves the card as-is', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'command exited non-zero' } }],
      },
    })

    const denialNotices = notifications.captured.filter(
      (n) => n.severity === Severity.Warning && n.message.includes('misreported'),
    )
    expect(denialNotices).toHaveLength(0)
    const [call] = s.toolCalls.get()
    expect(call?.status).toBe('failed')
    expect(call?.syntheticDenial).toBeUndefined()
    expect(call?.text).toBe('command exited non-zero')
  })

  it('does not notify for synthesized denials during history replay', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    conn.sink.onSessionUpdate(syntheticDenialUpdate('tc1'))
    s.endHistoryReplay()

    const denialNotices = notifications.captured.filter(
      (n) => n.severity === Severity.Warning && n.message.includes('misreported'),
    )
    expect(denialNotices).toHaveLength(0)
    // The card still reads as an upstream interruption so a resumed session
    // presents it correctly.
    expect(s.toolCalls.get()[0]?.syntheticDenial).toBe(true)
  })

  describe('sub-agent cards', () => {
    function taskCall(id: string, meta: Record<string, unknown> = {}): SessionNotification {
      return {
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: 'Sub task',
          kind: 'think',
          status: 'in_progress',
          _meta: meta,
        },
      }
    }

    it('marks only the call the fork flagged as a sub-agent launch', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!

      conn.sink.onSessionUpdate(
        taskCall('tc1', { claudeCode: { toolName: 'Task', subagent: true } }),
      )
      // 0.85+ fork: non-AIR payloads no longer carry the `subagent` key, the
      // tool name alone identifies the launch.
      conn.sink.onSessionUpdate(taskCall('tc3', { claudeCode: { toolName: 'Agent' } }))
      conn.sink.onSessionUpdate(taskCall('tc2', { claudeCode: { toolName: 'Bash' } }))

      const byId = new Map(s.toolCalls.get().map((c) => [c.id, c]))
      expect(byId.get('tc1')?.subagent).toBe(true)
      expect(byId.get('tc3')?.subagent).toBe(true)
      expect(byId.get('tc2')?.subagent).toBeUndefined()
    })

    it('carries the marker across updates that omit it', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!

      conn.sink.onSessionUpdate(taskCall('tc1', { claudeCode: { subagent: true } }))
      // A plain status update — no `_meta` at all.
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' },
      })
      // The fork's bare `_meta`-only restamp: carries the stats, not the marker.
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          _meta: { '_universe/subagentStats': { inputTokens: 10, outputTokens: 2 } },
        },
      })

      const [call] = s.toolCalls.get()
      expect(call?.subagent).toBe(true)
      expect(call?.subagentStats?.inputTokens).toBe(10)
    })

    it('adopts a marker that only arrives on a later update', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!

      conn.sink.onSessionUpdate(taskCall('tc1'))
      expect(s.toolCalls.get()[0]?.subagent).toBeUndefined()

      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc1',
          _meta: { codex: { subagent: { threadId: 'th-1', path: 'root', activity: 'started' } } },
        },
      })
      expect(s.toolCalls.get()[0]?.subagent).toBe(true)
    })
  })

  describe('concurrent steering prompts', () => {
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10))

    function rebuildControlled(): void {
      svc.dispose()
      client = new FakeAcpClientService({ stubOptions: { promptControl: true } })
      const history = makeHistory()
      const agentDefaults = makeAgentDefaults()
      svc = new AcpSessionService(
        client,
        new FakeAgentRegistry(),
        new FakeWorkspaceService(),
        new ConfigurationService(),
        notifications,
        new NoopTelemetryService(),
        permission,
        new StubLoggerService(),
        history,
        new FakeStorage(),
        agentDefaults,
        new StubConfigOptionsCache(),
        FAKE_URI_IDENTITY,
        new AcpAuthGuidanceService(notifications, {
          executeCommand: async () => undefined,
        } as never),
        stubAcpCodexAutoReviewGuard(),
        new AcpSessionFactory(
          new NoopTelemetryService(),
          history,
          agentDefaults,
          new StubSessionChangeTracker(),
          new StubSessionTitleService(),
          makeCompactionStats(),
        ),
        new StubFileService(),
        new StubExtensionMcpServersService(),
        new StubMcpServerEnablementService(),

        new StubAgentMcpConfigService(),
        stubWindowsService(),
        stubEnvSnapshotService(),
        stubAcpModelCandidateService(),
        stubSubProjectService(),
        stubLastSessionCwdServiceForTest(),
        stubClaudeConfigService(),
        stubCodexConfigService(),
      )
    }

    it('stays running until the last of several concurrent prompts settles', async () => {
      rebuildControlled()
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!
      const p1 = s.sendPrompt('one')
      const p2 = s.sendPrompt('two')
      await tick()
      expect(conn.agent.promptCalls).toHaveLength(2)
      expect(s.status.get()).toBe('running')

      conn.agent.promptDeferreds[0]!.resolve()
      await tick()
      expect(s.status.get()).toBe('running') // one still in-flight

      conn.agent.promptDeferreds[1]!.resolve()
      await Promise.all([p1, p2])
      expect(s.status.get()).toBe('idle')
    })

    it('lands on errored with a single [error] when one of two prompts fails', async () => {
      rebuildControlled()
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!
      const p1 = s.sendPrompt('one')
      const p2 = s.sendPrompt('two')
      await tick()
      conn.agent.promptDeferreds[0]!.reject(new Error('boom'))
      conn.agent.promptDeferreds[1]!.resolve()
      await Promise.all([p1, p2])
      expect(s.status.get()).toBe('errored')
      const errors = s.messages.get().filter((m) => m.text?.startsWith('[error]'))
      expect(errors).toHaveLength(1)
    })

    it('cancelTurn interrupts all in-flight prompts with a single notification and one restore event', async () => {
      rebuildControlled()
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!
      const p1 = s.sendPrompt('one')
      const p2 = s.sendPrompt('two')
      await tick()
      expect(s.status.get()).toBe('running')

      let cancelRestoreFires = 0
      const sub = s.onDidCancelForRestore(() => cancelRestoreFires++)
      await s.cancelTurn()
      await Promise.all([p1, p2])
      expect(conn.agent.cancelCalls).toHaveLength(1)
      expect(s.messages.get().some((m) => m.text === '[cancelled]')).toBe(false)
      expect(cancelRestoreFires).toBe(1)
      // Only the latest dispatched prompt's user message is retracted (matching
      // the last-wins restore stash); the earlier one stays.
      expect(
        s.messages
          .get()
          .filter((m) => m.role === 'user')
          .map((m) => m.text),
      ).toEqual(['one'])
      expect(s.status.get()).toBe('idle')
      sub.dispose()
    })

    it('keeps the stashed submitted draft after a cancel; clears it after a clean settle', async () => {
      rebuildControlled()
      AcpPromptCancelledDraftStash._resetForTests()
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!

      // PromptInput stashes on submit; simulate that here.
      AcpPromptCancelledDraftStash.save(s.id, { text: 'one' })
      const p1 = s.sendPrompt('one')
      await tick()
      await s.cancelTurn()
      await p1
      // Cancel keeps the stash so onDidCancelForRestore can restore it.
      expect(AcpPromptCancelledDraftStash.drain(s.id)).toEqual({ text: 'one' })

      AcpPromptCancelledDraftStash.save(s.id, { text: 'two' })
      const p2 = s.sendPrompt('two')
      await tick()
      conn.agent.promptDeferreds[1]!.resolve()
      await p2
      // A clean settle drops the stash so it can't resurface on a later cancel.
      expect(AcpPromptCancelledDraftStash.drain(s.id)).toBeUndefined()
    })

    it('recovers from errored to running to idle when a new prompt is sent', async () => {
      rebuildControlled()
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!
      const p1 = s.sendPrompt('one')
      await tick()
      conn.agent.promptDeferreds[0]!.reject(new Error('boom'))
      await p1
      expect(s.status.get()).toBe('errored')

      const p2 = s.sendPrompt('two')
      await tick()
      expect(s.status.get()).toBe('running')
      conn.agent.promptDeferreds[1]!.resolve()
      await p2
      expect(s.status.get()).toBe('idle')
    })

    it('shows a steering message on the timeline immediately while a turn runs', async () => {
      rebuildControlled()
      const s = await svc.createSession()
      await s.whenConnected()
      void s.sendPrompt('first')
      await tick()
      expect(s.status.get()).toBe('running')
      // The steering prompt's user message lands synchronously, before its
      // prompt() ever resolves.
      void s.sendPrompt('steer me')
      const users = s.messages.get().filter((m) => m.role === 'user')
      expect(users.map((m) => m.text)).toEqual(['first', 'steer me'])
    })
  })

  it('auto-approves a permission request when the kind is on the allow list', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    permission.autoApproveResult = { outcome: { outcome: 'selected', optionId: 'opt1' } }
    const result = await svc.onRequestPermission({
      sessionId: 'agent-1',
      toolCall: { toolCallId: 'tc1', kind: 'read' },
      options: [{ optionId: 'opt1', name: 'Allow', kind: 'allow_once' }],
    } as RequestPermissionRequest)
    expect(result).toEqual({ outcome: { outcome: 'selected', optionId: 'opt1' } })
    expect(s.pendingPermission.get()).toBeUndefined()
  })

  it('routes interactive permission requests to the matching session and resolves via the card', async () => {
    const a = await svc.createSession()
    const b = await svc.createSession()
    await a.whenConnected()
    await b.whenConnected()
    void a // satisfy TS
    const pendingPromise = svc.onRequestPermission({
      sessionId: 'agent-2',
      toolCall: { toolCallId: 'tc2', kind: 'edit', title: 'Edit src/foo.ts' },
      options: [
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    } as RequestPermissionRequest)
    await new Promise((r) => setTimeout(r, 0))
    expect(a.pendingPermission.get()).toBeUndefined()
    const pending = b.pendingPermission.get()
    expect(pending?.title).toBe('Edit src/foo.ts')
    pending!.resolve('always')
    const result = await pendingPromise
    expect(result).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
    expect(b.pendingPermission.get()).toBeUndefined()
    expect(permission.persisted).toEqual(['edit'])
  })

  it('returns cancelled when the user denies via the card', async () => {
    const b = await svc.createSession()
    await b.whenConnected()
    const promise = svc.onRequestPermission({
      sessionId: 'agent-1',
      toolCall: { toolCallId: 'tc3' },
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
    } as RequestPermissionRequest)
    await new Promise((r) => setTimeout(r, 0))
    b.pendingPermission.get()!.cancel()
    await expect(promise).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  describe('permission settlement arbitration', () => {
    function permissionRequest(): RequestPermissionRequest {
      return {
        sessionId: 'agent-1',
        toolCall: { toolCallId: 'tc-settle', kind: 'edit', title: 'Edit src/foo.ts' },
        options: [
          { optionId: 'once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      } as RequestPermissionRequest
    }

    it('applies the first settlement only (repeated resolve/cancel are no-ops)', async () => {
      const session = await svc.createSession()
      await session.whenConnected()
      const resolved = vi.fn()
      session.onDidSettlePermission(resolved)
      const publicLog = vi.spyOn(NoopTelemetryService.prototype, 'publicLog')
      try {
        const promise = svc.onRequestPermission(permissionRequest())
        const pending = session.pendingPermission.get()!
        pending.resolve('always')
        // Bug repro: these used to run persistAllow + telemetry a second time.
        pending.resolve('always')
        pending.cancel()

        await expect(promise).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'always' },
        })
        expect(permission.persisted).toEqual(['edit'])
        expect(resolved).toHaveBeenCalledTimes(1)
        expect(
          publicLog.mock.calls.filter(([name]) => name === 'acp.permission_resolved'),
        ).toHaveLength(1)
      } finally {
        publicLog.mockRestore()
      }
    })

    it('records the settle source and request id on the session event', async () => {
      const session = await svc.createSession()
      await session.whenConnected()
      const resolved = vi.fn()
      session.onDidSettlePermission(resolved)
      const promise = svc.onRequestPermission(permissionRequest())
      const pending = session.pendingPermission.get()!
      expect(pending.requestId).toEqual(expect.any(String))
      pending.resolveWithSource('once', 'mobile')
      await expect(promise).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
      expect(resolved).toHaveBeenCalledWith({
        requestId: pending.requestId,
        outcome: 'selected',
        optionId: 'once',
        source: 'mobile',
        reason: 'selected',
      })
    })

    it('reports a superseded old request when a new one replaces it', async () => {
      const session = await svc.createSession()
      await session.whenConnected()
      const resolved = vi.fn()
      session.onDidSettlePermission(resolved)
      const first = svc.onRequestPermission(permissionRequest())
      const firstPending = session.pendingPermission.get()!
      const second = svc.onRequestPermission(permissionRequest())
      await expect(first).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
      expect(resolved).toHaveBeenCalledWith({
        requestId: firstPending.requestId,
        outcome: 'cancelled',
        source: 'pc',
        reason: 'superseded',
      })
      session.pendingPermission.get()!.cancel()
      await second
    })
  })

  it('cancels a pending permission card when the session closes', async () => {
    const b = await svc.createSession()
    await b.whenConnected()
    const promise = svc.onRequestPermission({
      sessionId: 'agent-1',
      toolCall: { toolCallId: 'tc4' },
      options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
    } as RequestPermissionRequest)
    await new Promise((r) => setTimeout(r, 0))
    expect(b.pendingPermission.get()).toBeDefined()
    await svc.closeSession(b.id)
    await expect(promise).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('returns cancelled when the request targets an unknown session', async () => {
    const result = await svc.onRequestPermission({
      sessionId: 'agent-nope',
      toolCall: { toolCallId: 'tc5' },
      options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
    } as RequestPermissionRequest)
    expect(result).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  describe('plan review auto-execute (acp.plan.autoExecute)', () => {
    const planOptions: RequestPermissionRequest['options'] = [
      {
        optionId: 'exit-plan-clear-auto',
        name: 'Yes, clear context (41% used) and use auto mode',
        kind: 'allow_always',
      },
      { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
      { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
      { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
      { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
    ]

    // codex fork 的计划审查卡只有「实现计划」一个批准项，没有 exit-plan-* 分档
    // （见 PlanReviewReporter）。选项 id 是独立契约，与 agentId 无关。
    const codexPlanOptions: RequestPermissionRequest['options'] = [
      { optionId: 'implement_plan', name: 'Yes, implement this plan', kind: 'allow_once' },
      {
        optionId: 'revise_plan',
        name: 'No, and tell Codex what to do differently',
        kind: 'reject_once',
      },
    ]

    function requestPlanReview(
      sessionId: string,
      options = planOptions,
    ): Promise<RequestPermissionResponse> {
      return svc.onRequestPermission({
        sessionId,
        toolCall: { toolCallId: 'tcp1', title: 'Ready to code?', kind: 'switch_mode' },
        options,
      })
    }

    it('fires the plan auto-execute from the service timer, even with no card mounted', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      vi.useFakeTimers()
      try {
        const settled = vi.fn()
        s.onDidSettlePermission(settled)
        const promise = requestPlanReview('agent-1')
        // No PermissionCard / React effect exists in this test — the service owns
        // the countdown, which is the whole point of the relocation.
        const pending = s.pendingPermission.get()!
        expect(pending.autoResolve?.state.get()).toMatchObject({
          paused: false,
          cancelled: false,
          remainingMs: PLAN_AUTO_EXECUTE_DELAY_MS,
        })
        expect(pending.autoResolve?.state.get().deadlineAt).toEqual(expect.any(Number))

        await vi.advanceTimersByTimeAsync(PLAN_AUTO_EXECUTE_DELAY_MS)
        await expect(promise).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'exit-plan-auto' },
        })
        expect(settled).toHaveBeenCalledTimes(1)
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({
            requestId: pending.requestId,
            optionId: 'exit-plan-auto',
            source: 'auto',
            reason: 'auto',
          }),
        )
      } finally {
        vi.useRealTimers()
      }
    })

    it('pausing keeps the remaining time and resuming restarts the countdown', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      vi.useFakeTimers()
      try {
        const promise = requestPlanReview('agent-1')
        const autoResolve = s.pendingPermission.get()!.autoResolve!
        let resolved = false
        void promise.then(() => {
          resolved = true
        })

        await vi.advanceTimersByTimeAsync(1000)
        autoResolve.pause()
        const paused = autoResolve.state.get()
        expect(paused).toMatchObject({ paused: true, remainingMs: 2000, cancelled: false })
        expect(paused.deadlineAt).toBeUndefined()

        await vi.advanceTimersByTimeAsync(10_000)
        expect(resolved).toBe(false)

        autoResolve.resume()
        expect(autoResolve.state.get()).toMatchObject({ paused: false, remainingMs: 2000 })
        expect(autoResolve.state.get().deadlineAt).toEqual(expect.any(Number))
        await vi.advanceTimersByTimeAsync(1999)
        expect(resolved).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await expect(promise).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'exit-plan-auto' },
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('cancelling the countdown leaves the request for the user', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      vi.useFakeTimers()
      try {
        const promise = requestPlanReview('agent-1')
        const pending = s.pendingPermission.get()!
        pending.autoResolve!.cancel()
        expect(pending.autoResolve!.state.get()).toMatchObject({
          paused: false,
          cancelled: true,
        })
        let resolved = false
        void promise.then(() => {
          resolved = true
        })
        await vi.advanceTimersByTimeAsync(10_000)
        expect(resolved).toBe(false)
        pending.resolve('reject')
        await expect(promise).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'reject' },
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it('manual and automatic settlement race settles exactly once', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      vi.useFakeTimers()
      try {
        const settled = vi.fn()
        s.onDidSettlePermission(settled)
        const promise = requestPlanReview('agent-1')
        const pending = s.pendingPermission.get()!
        await vi.advanceTimersByTimeAsync(PLAN_AUTO_EXECUTE_DELAY_MS)
        await expect(promise).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'exit-plan-auto' },
        })
        pending.resolve('exit-plan-default')
        expect(settled).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([
      ['bypassPermissions', 'exit-plan-bypass'],
      ['auto', 'exit-plan-auto'],
      ['acceptEdits', 'exit-plan-accept-edits'],
      ['default', 'exit-plan-default'],
    ])('将 %s 映射为保留上下文的 %s', async (mode, optionId) => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', mode, ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [
        ...planOptions,
        {
          optionId: 'exit-plan-accept-edits',
          name: 'Yes, and auto-accept edits',
          kind: 'allow_always',
        },
      ])
      await new Promise((r) => setTimeout(r, 0))
      const pending = s.pendingPermission.get()
      try {
        expect(pending?.autoResolve).toMatchObject({
          optionId,
          delayMs: PLAN_AUTO_EXECUTE_DELAY_MS,
        })
        pending!.resolve(optionId!)
        await expect(promise).resolves.toEqual({ outcome: { outcome: 'selected', optionId } })
      } finally {
        pending?.cancel()
      }
    })

    it.each(['off', 'unknown', 'auto'])('%s 没有对应批准选项时保留人工确认', async (mode) => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', mode, ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [
        planOptions[0]!,
        { optionId: 'exit-plan-auto', name: 'Reject', kind: 'reject_once' },
      ])
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('只提供清上下文选项时不自动执行', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [planOptions[0]!])
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('omits autoResolve when the setting is off or unset', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      const promise = requestPlanReview('agent-1')
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('omits autoResolve when the configured option is absent from the request options', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'acceptEdits', ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1')
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('目标选项缺失时记录诊断，且不输出计划正文', async () => {
      const warn = vi.spyOn(NullLogger.prototype, 'warn')
      try {
        const s = await svc.createSession()
        await s.whenConnected()
        config.update('acp.plan.autoExecute', 'acceptEdits', ConfigurationTarget.Memory)
        const promise = requestPlanReview('agent-1')
        await new Promise((r) => setTimeout(r, 0))
        s.pendingPermission.get()!.cancel()
        await promise
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('计划自动执行回退人工确认：mode=acceptEdits'),
        )
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('exit-plan-auto'))
        expect(warn.mock.calls.flat().join('\n')).not.toContain('Yes, clear context')
      } finally {
        warn.mockRestore()
      }
    })

    it('never silently auto-approves switch_mode even when the handler matches', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      permission.autoApproveResult = {
        outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' },
      }
      const promise = requestPlanReview('agent-1')
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()).toBeDefined()
      s.pendingPermission.get()!.cancel()
      await expect(promise).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    })

    it('does not persist switch_mode into the autoApprove list when bypass is chosen', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      const promise = requestPlanReview('agent-1')
      await new Promise((r) => setTimeout(r, 0))
      s.pendingPermission.get()!.resolve('exit-plan-bypass')
      await expect(promise).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' },
      })
      expect(permission.persisted).toEqual([])
    })

    it.each(['bypassPermissions', 'auto', 'acceptEdits', 'default'])(
      'codex 计划审查的 %s 档位自动实现计划 implement_plan',
      async (mode) => {
        const s = await svc.createSession()
        await s.whenConnected()
        config.update('acp.plan.autoExecute', mode, ConfigurationTarget.Memory)
        const promise = requestPlanReview('agent-1', codexPlanOptions)
        await new Promise((r) => setTimeout(r, 0))
        const pending = s.pendingPermission.get()
        try {
          expect(pending?.autoResolve).toMatchObject({
            optionId: 'implement_plan',
            delayMs: PLAN_AUTO_EXECUTE_DELAY_MS,
          })
          pending!.resolve('implement_plan')
          await expect(promise).resolves.toEqual({
            outcome: { outcome: 'selected', optionId: 'implement_plan' },
          })
        } finally {
          pending?.cancel()
        }
      },
    )

    it('codex 计划只提供 revise_plan 时不自动执行（绝不代选拒绝项）', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'bypassPermissions', ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [codexPlanOptions[1]!])
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('implement_plan 存在但 kind 为 reject 时不自动执行', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'bypassPermissions', ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [
        { optionId: 'implement_plan', name: 'Implement', kind: 'reject_once' },
        codexPlanOptions[1]!,
      ])
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it.each(['off', 'typo'])('%s 档位下 codex 计划卡不自动执行', async (mode) => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', mode, ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', codexPlanOptions)
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toBeUndefined()
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('两套选项同时存在时优先选设置对应的 exit-plan-* 档位', async () => {
      const s = await svc.createSession()
      await s.whenConnected()
      config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
      const promise = requestPlanReview('agent-1', [...planOptions, ...codexPlanOptions])
      await new Promise((r) => setTimeout(r, 0))
      expect(s.pendingPermission.get()?.autoResolve).toMatchObject({
        optionId: 'exit-plan-auto',
        delayMs: PLAN_AUTO_EXECUTE_DELAY_MS,
      })
      s.pendingPermission.get()!.cancel()
      await promise
    })

    it('codex 计划自动执行时不再记录回退诊断', async () => {
      const warn = vi.spyOn(NullLogger.prototype, 'warn')
      try {
        const s = await svc.createSession()
        await s.whenConnected()
        config.update('acp.plan.autoExecute', 'bypassPermissions', ConfigurationTarget.Memory)
        const promise = requestPlanReview('agent-1', codexPlanOptions)
        await new Promise((r) => setTimeout(r, 0))
        s.pendingPermission.get()!.cancel()
        await promise
        expect(warn.mock.calls.flat().join('\n')).not.toContain('计划自动执行')
      } finally {
        warn.mockRestore()
      }
    })

    it('档位无法识别时给出独立诊断，且不泄露选项文案', async () => {
      const warn = vi.spyOn(NullLogger.prototype, 'warn')
      try {
        const s = await svc.createSession()
        await s.whenConnected()
        config.update('acp.plan.autoExecute', 'typo', ConfigurationTarget.Memory)
        const promise = requestPlanReview('agent-1', codexPlanOptions)
        await new Promise((r) => setTimeout(r, 0))
        s.pendingPermission.get()!.cancel()
        await promise
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('无法识别的设置值 mode=typo'))
        expect(warn.mock.calls.flat().join('\n')).not.toContain('Yes, implement this plan')
      } finally {
        warn.mockRestore()
      }
    })
  })
})

describe('AcpSessionService — rewind / fork', () => {
  function makeService(client: FakeAcpClientService, tracker: StubSessionChangeTracker) {
    return makeServiceWithHistory(client, tracker).svc
  }

  function makeServiceWithHistory(
    client: FakeAcpClientService,
    tracker: StubSessionChangeTracker,
    overrides: {
      readonly candidates?: IAcpModelCandidateService
      readonly attachments?: InMemoryAcpMessageAttachmentStore
    } = {},
  ) {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const agentDefaults = makeAgentDefaults()
    const telemetry = new NoopTelemetryService()
    // Exposed so tests can write settings (side-task model pins) and assert the
    // session never writes its editor-forced values back into per-agent defaults.
    const config = new ConfigurationService()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        tracker,
        new StubSessionTitleService(),
        makeCompactionStats(),
        overrides.attachments ?? new InMemoryAcpMessageAttachmentStore(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      overrides.candidates ?? stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history, config, notification, agentDefaults }
  }

  /**
   * A live side-task session: its history row carries `sideTaskOf`, and the
   * first own prompt pinned the replay anchor (sendPrompt's write-once pin) —
   * the boundary the forked baseline ends at.
   */
  async function sideTaskSession(
    svc: AcpSessionService,
    history: AcpSessionHistoryService,
    promptCount = 1,
  ) {
    const session = await svc.createSession('claude-code')
    await session.whenConnected()
    history.add({
      agentId: 'claude-code',
      sessionIdOnAgent: 'agent-1',
      title: 'side chat',
      sideTaskOf: 'agent-parent',
    })
    for (let i = 1; i <= promptCount; i++) await session.sendPrompt(`side q${i}`)
    const anchor = history.get('agent-1')?.sideTaskAnchorMessageId
    if (anchor === undefined) throw new Error('side-task anchor was not pinned')
    return { session, anchor }
  }

  it('rewindSession sends the rewind ext-method with the target messageId and clears tracked changes', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, rewindCapable: true },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const conn = client.connected[0]!
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId
      expect(messageId).toBeTruthy()

      const result = await svc.rewindSession(s.id, messageId!)

      expect(result).toEqual({ canRewind: true })
      const rewindCall = conn.agent.extMethodCalls.find((c) => c.method === REWIND_SESSION_METHOD)
      expect(rewindCall?.params).toMatchObject({ sessionId: 'agent-1', messageId })
      // Files were rolled back, so the baseline change tracker must be reset.
      expect(tracker.clearedSessions).toContain('agent-1')
    } finally {
      svc.dispose()
    }
  })

  it('rewindSession dryRun previews without cancelling the turn or clearing changes', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        rewindCapable: true,
        rewindResult: { canRewind: true, filesChanged: ['a.ts'], insertions: 3, deletions: 1 },
      },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const conn = client.connected[0]!
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      const result = await svc.rewindSession(s.id, messageId!, { dryRun: true })

      expect(result).toMatchObject({ filesChanged: ['a.ts'], insertions: 3, deletions: 1 })
      const rewindCall = conn.agent.extMethodCalls.find((c) => c.method === REWIND_SESSION_METHOD)
      expect(rewindCall?.params).toMatchObject({ dryRun: true })
      // Preview must not mutate local state.
      expect(tracker.clearedSessions).not.toContain('agent-1')
      expect(conn.agent.cancelCalls).toHaveLength(0)
    } finally {
      svc.dispose()
    }
  })

  it('rewindSession with rewindFiles:false truncates the conversation but keeps tracked changes', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, rewindCapable: true },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const conn = client.connected[0]!
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      const result = await svc.rewindSession(s.id, messageId!, { rewindFiles: false })

      expect(result).toEqual({ canRewind: true })
      const rewindCall = conn.agent.extMethodCalls.find((c) => c.method === REWIND_SESSION_METHOD)
      expect(rewindCall?.params).toMatchObject({ rewindFiles: false })
      // Files were kept, so the change tracker must stay intact.
      expect(tracker.clearedSessions).not.toContain('agent-1')
    } finally {
      svc.dispose()
    }
  })

  it('rewindSession is a no-op for a non-claude agent (capability-gated)', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService()
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('fake')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const conn = client.connected[0]!
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      const result = await svc.rewindSession(s.id, messageId!)

      expect(result).toBeUndefined()
      expect(conn.agent.extMethodCalls.some((c) => c.method === REWIND_SESSION_METHOD)).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('codex rewindSession rolls files back via the change tracker (not the ext-method)', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { rewindCapable: true, filesRolledBackByAgent: false },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('codex')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const conn = client.connected[0]!
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId
      expect(messageId).toBeTruthy()

      const result = await svc.rewindSession(s.id, messageId!)

      expect(result).toEqual({ canRewind: true })
      // codex truncates history via the ext-method WITHOUT the rewindFiles flag…
      const rewindCall = conn.agent.extMethodCalls.find((c) => c.method === REWIND_SESSION_METHOD)
      expect(rewindCall?.params).toMatchObject({ sessionId: 'agent-1', messageId })
      expect(rewindCall?.params).not.toHaveProperty('rewindFiles')
      // …and rolls files back client-side via the tracker (never clear()).
      expect(tracker.restoredCalls.some((c) => c.sessionId === 'agent-1')).toBe(true)
      expect(tracker.clearedSessions).not.toContain('agent-1')
    } finally {
      svc.dispose()
    }
  })

  it('codex rewindSession with rewindFiles:false keeps files (no tracker restore)', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { rewindCapable: true, filesRolledBackByAgent: false },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('codex')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      await svc.rewindSession(s.id, messageId!, { rewindFiles: false })

      expect(tracker.restoredCalls.some((c) => c.sessionId === 'agent-1')).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('re-arms the side-task gate on rewind: the forked baseline stays off the timeline', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { rewindCapable: true } })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const { session, anchor } = await sideTaskSession(svc, history, 2)
      const target = session.messages.get().find((m) => m.text === 'side q2')?.messageId
      expect(target).toBeTruthy()

      // Rewind replays the truncated transcript from its HEAD, so the shortened
      // history starts with the whole forked parent baseline (vendor
      // acp-agent.ts replaySessionHistory) and only reaches the side task's own
      // turns at the anchor.
      client.connected[0]!.agent.rewindSessionUpdates = [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'parent question' },
            messageId: 'parent-1',
          } as never,
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'parent answer' },
          },
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tcParent',
            title: 'Parent edit',
            kind: 'edit',
            status: 'completed',
          },
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
          },
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'side q1' },
            messageId: anchor,
          } as never,
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'side a1' },
          },
        },
      ]

      await svc.rewindSession(session.id, target!)

      // The baseline never lands — messages, tool cards and the plan bar alike —
      // while the side task's own first turn (from the anchor on) is replayed.
      expect(session.messages.get().map((m) => m.text)).toEqual(['side q1', 'side a1'])
      expect(session.toolCalls.get().map((c) => c.id)).not.toContain('tcParent')
      expect(session.plan.get()).toEqual([])
      // The anchor turn survived this truncation, so the row keeps the boundary.
      expect(history.get('agent-1')?.sideTaskAnchorMessageId).toBe(anchor)
    } finally {
      svc.dispose()
    }
  })

  it('clears a side-task anchor the rewind truncated away, so the next prompt re-pins it', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { rewindCapable: true, filesRolledBackByAgent: false },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const { session, anchor } = await sideTaskSession(svc, history)
      // Only the baseline comes back: the anchor turn itself was cut.
      client.connected[0]!.agent.rewindSessionUpdates = [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'parent question' },
            messageId: 'parent-1',
          } as never,
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'parent answer' },
          },
        },
      ]

      await svc.rewindSession(session.id, anchor)

      expect(session.messages.get()).toEqual([])
      // A pin that can never match a replay again would make the next resume
      // suppress the side task's own turns too, so the row must drop it...
      expect(history.get('agent-1')?.sideTaskAnchorMessageId).toBeUndefined()

      // ...and the next own prompt re-pins the boundary (write-once, now absent).
      await session.sendPrompt('side q1 again')
      const repinned = history.get('agent-1')?.sideTaskAnchorMessageId
      expect(repinned).toBeDefined()
      expect(repinned).not.toBe(anchor)
    } finally {
      svc.dispose()
    }
  })

  it('keeps the side-task anchor when the agent refuses the rewind', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: {
        rewindCapable: true,
        filesRolledBackByAgent: false,
        rewindResult: { canRewind: false },
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const { session, anchor } = await sideTaskSession(svc, history)

      await svc.rewindSession(session.id, anchor)

      // Nothing was truncated, so the boundary is still live.
      expect(history.get('agent-1')?.sideTaskAnchorMessageId).toBe(anchor)
      // And the closure released the gate: post-rewind output flows again.
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'live after refused rewind' },
        },
      })
      expect(session.messages.get().map((m) => m.text)).toEqual(['live after refused rewind'])
    } finally {
      svc.dispose()
    }
  })

  it('still replays the full truncated history when a regular session rewinds', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { rewindCapable: true } })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const first = s.messages.get().find((m) => m.text === 'first turn')?.messageId
      await s.sendPrompt('second turn')
      const second = s.messages.get().find((m) => m.text === 'second turn')?.messageId

      client.connected[0]!.agent.rewindSessionUpdates = [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'first turn' },
            messageId: first,
          } as never,
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tcFirst',
            title: 'Read file',
            kind: 'read',
            status: 'completed',
          },
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'first answer' },
          },
        },
      ]

      await svc.rewindSession(s.id, second!)

      // No side-task row here: the gate must stay off and the replayed history
      // land whole.
      expect(s.messages.get().map((m) => m.text)).toEqual(['first turn', 'first answer'])
      expect(s.toolCalls.get().map((c) => c.id)).toEqual(['tcFirst'])
    } finally {
      svc.dispose()
    }
  })

  it('forkSession forks at the given message and registers + activates the new session', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-1' },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      const fork = await svc.forkSession(s.id, messageId)

      expect(fork.id).toBe('agent-fork-1')
      // The fork RPC carried the source id + the rewind anchor.
      const forkAgent = client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(forkAgent.agent.forkCalls[0]).toMatchObject({ sessionId: 'agent-1' })
      expect(forkAgent.agent.forkCalls[0]?._meta).toMatchObject({
        rewindTo: messageId,
        claudeCode: { disableSessionTitles: true },
      })
      // The new session is registered, distinct from the source, and active.
      expect(svc.getById('agent-fork-1')).toBeDefined()
      expect(svc.activeSession.get()?.id).toBe('agent-fork-1')
      expect(fork.id).not.toBe(s.id)
    } finally {
      svc.dispose()
    }
  })

  it('forkSession with activate:false leaves the source session active', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-fork-passive',
      },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const activeBefore = svc.activeSessionId.get()

      const fork = await svc.forkSession(s.id, undefined, { activate: false })

      expect(fork.id).toBe('agent-fork-passive')
      expect(svc.activeSessionId.get()).toBe(activeBefore)
    } finally {
      svc.dispose()
    }
  })

  it('forkSession with afterCompaction sends forkAfterCompaction instead of rewindTo', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-compact' },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      svc.onExtNotification('_universe/compaction', {
        sessionId: s.id,
        id: 'cmp-fork',
        phase: 'success',
        anchor: 'anchor-fork',
      })

      const fork = await svc.forkSession(s.id, undefined, { afterCompaction: 'anchor-fork' })

      expect(fork.id).toBe('agent-fork-compact')
      const forkAgent = client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(forkAgent.agent.forkCalls[0]?._meta).toMatchObject({
        forkAfterCompaction: 'anchor-fork',
      })
      expect(
        (forkAgent.agent.forkCalls[0]?._meta as Record<string, unknown> | undefined)?.rewindTo,
      ).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('forkSession afterCompaction copies attachments only before the compaction card', async () => {
    const tracker = new StubSessionChangeTracker()
    const attachments = new InMemoryAcpMessageAttachmentStore()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-fork-attachments',
      },
    })
    const { svc } = makeServiceWithHistory(client, tracker, { attachments })
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('before compaction')
      const beforeId = s.messages.get().find((m) => m.role === 'user')?.messageId
      const sid = s.sessionIdOnAgent.get()!
      const selection = {
        uri: 'file:///repo/src/a.ts',
        relPath: 'src/a.ts',
        text: 'const answer = 42',
        startLine: 1,
        endLine: 1,
        languageId: 'typescript',
      }
      if (beforeId === undefined) throw new Error('expected user messageId')
      attachments.saveSelections(sid, beforeId, [selection])
      svc.onExtNotification('_universe/compaction', {
        sessionId: s.id,
        id: 'cmp-attach',
        phase: 'success',
        anchor: 'anchor-attach',
      })
      await s.sendPrompt('after compaction')
      const afterId = s.messages
        .get()
        .filter((m) => m.role === 'user')
        .find((m) => m.messageId !== beforeId)?.messageId
      if (afterId === undefined) throw new Error('expected second user messageId')
      attachments.saveSelections(sid, afterId, [{ ...selection, text: 'after' }])

      const fork = await svc.forkSession(s.id, undefined, { afterCompaction: 'anchor-attach' })

      expect(attachments.getSelections(fork.id, beforeId)).toEqual([selection])
      expect(attachments.getSelections(fork.id, afterId)).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('forkSession rejects specifying both a message anchor and a compaction anchor', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-fork-both',
      },
    })
    const { svc } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await expect(
        svc.forkSession(s.id, 'msg-1', { afterCompaction: 'anchor-both' }),
      ).rejects.toThrow(/not both/i)
    } finally {
      svc.dispose()
    }
  })

  it('resumeSession joins an in-flight passive resume and a later active caller still activates', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, initializeDelayMs: 20 },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const source = await svc.createSession('claude-code')
      await source.whenConnected()
      const activeBefore = svc.activeSessionId.get()
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-race',
        title: 'race',
      })

      const passive = svc.resumeSession('agent-race', { activate: false })
      const active = svc.resumeSession('agent-race', { activate: true })
      const [resumed] = await Promise.all([passive, active])

      expect(resumed.id).toBe('agent-race')
      expect(svc.activeSessionId.get()).toBe('agent-race')
      expect(activeBefore).not.toBe('agent-race')
    } finally {
      svc.dispose()
    }
  })

  it('resumeSession with activate:false does not change the active session', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const source = await svc.createSession('claude-code')
      await source.whenConnected()
      const activeBefore = svc.activeSessionId.get()
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-passive',
        title: 'passive',
      })

      const resumed = await svc.resumeSession('agent-passive', { activate: false })

      expect(resumed.id).toBe('agent-passive')
      expect(svc.activeSessionId.get()).toBe(activeBefore)
    } finally {
      svc.dispose()
    }
  })

  it('forkSession carries the source session runtime config onto the fork history row', async () => {
    const tracker = new StubSessionChangeTracker()
    const forkConfig: readonly SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-opus-4-8',
        options: [
          { value: 'claude-fable-5', name: 'Claude Fable 5' },
          { value: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
        ],
      } as unknown as SessionConfigOption,
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-fork-2',
        newSessionConfigOptions: forkConfig,
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      await svc.forkSession(s.id, messageId)

      // The fork's durable row must inherit the source's model/effort so its
      // resume can push them back to the freshly-forked agent thread.
      const entry = history.get('agent-fork-2')
      expect(entry?.configOptions).toMatchObject({ model: 'claude-opus-4-8', effort: 'high' })
      expect(entry?.configLabels).toMatchObject({ model: 'Claude Opus 4.8', effort: 'High' })
    } finally {
      svc.dispose()
    }
  })

  it('forkSession inherits the source session’s timeline display mode', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-mode' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      s.setCollapseMode('onlyMessage')

      const fork = await svc.forkSession(s.id)

      expect(fork.collapseMode.get()).toBe('onlyMessage')
      expect(history.get('agent-fork-mode')?.collapseMode).toBe('onlyMessage')
    } finally {
      svc.dispose()
    }
  })

  it('forkSession falls back to the source row’s display mode when the source is not resident', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-away' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-away',
        title: 'away',
        collapseMode: 'expanded',
      })

      const fork = await svc.forkSession('agent-away')

      expect(fork.collapseMode.get()).toBe('expanded')
      expect(history.get('agent-fork-away')?.collapseMode).toBe('expanded')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask inherits the parent’s current timeline display mode', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-mode' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      s.setCollapseMode('hideThinking')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(side.collapseMode.get()).toBe('hideThinking')
      const entry = history.get('agent-side-mode')
      expect(entry?.collapseMode).toBe('hideThinking')
      expect(entry?.sideTaskOf).toBe('agent-1')
      // Side chats never steal the active session.
      expect(svc.activeSession.get()?.id).toBe(s.id)
    } finally {
      svc.dispose()
    }
  })

  it('a reopened side task keeps its inherited timeline display mode', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-reopen' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      s.setCollapseMode('collapsed')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      await svc.closeSession(side.id)

      const reopened = await svc.resumeSession('agent-side-reopen')

      expect(reopened.collapseMode.get()).toBe('collapsed')
      expect(history.get('agent-side-reopen')?.collapseMode).toBe('collapsed')
    } finally {
      svc.dispose()
    }
  })

  it('changing the parent mode after the fork leaves the side task untouched', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-snap' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      s.setCollapseMode('collapsed')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      s.setCollapseMode('expanded')

      expect(side.collapseMode.get()).toBe('collapsed')
      expect(history.get('agent-side-snap')?.collapseMode).toBe('collapsed')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask inherits a parent mode seeded from acp.defaultCollapseModes', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-config' },
    })
    const { svc, history, config } = makeServiceWithHistory(client, tracker)
    try {
      await config.update('acp.defaultCollapseModes', { 'claude-code': 'onlyMessage' })
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      // Regression: the create path still seeds from the configured default.
      expect(s.collapseMode.get()).toBe('onlyMessage')
      expect(history.get('agent-1')?.collapseMode).toBe('onlyMessage')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(side.collapseMode.get()).toBe('onlyMessage')
      expect(history.get('agent-side-config')?.collapseMode).toBe('onlyMessage')
    } finally {
      svc.dispose()
    }
  })

  it('createSession defaults an agent missing from acp.defaultCollapseModes to onlyMessage', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      const s = await svc.createSession('fake')
      await s.whenConnected()

      expect(s.collapseMode.get()).toBe('onlyMessage')
      expect(history.get('agent-1')?.collapseMode).toBe('onlyMessage')
    } finally {
      svc.dispose()
    }
  })

  it('remembers the picked display mode when acp.rememberCollapseMode is on', async () => {
    const client = new FakeAcpClientService()
    const { svc, config } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      await config.update('acp.rememberCollapseMode', true)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()

      s.setCollapseMode('expanded')

      expect(config.get<Record<string, string>>('acp.defaultCollapseModes')?.['claude-code']).toBe(
        'expanded',
      )
    } finally {
      svc.dispose()
    }
  })

  it('leaves acp.defaultCollapseModes untouched when acp.rememberCollapseMode is off', async () => {
    const client = new FakeAcpClientService()
    const { svc, config } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()

      s.setCollapseMode('expanded')

      // The configuration registry's shipped default is not loaded in unit
      // tests, so "no write" means the key never gains a writable-layer value.
      expect(config.get('acp.defaultCollapseModes')).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('a new session inherits the remembered display mode', async () => {
    const client = new FakeAcpClientService()
    const { svc, config } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      await config.update('acp.rememberCollapseMode', true)
      const first = await svc.createSession('claude-code')
      await first.whenConnected()
      first.setCollapseMode('collapsed')

      const second = await svc.createSession('claude-code')
      await second.whenConnected()

      expect(second.collapseMode.get()).toBe('collapsed')
    } finally {
      svc.dispose()
    }
  })

  it('resumeSession never writes the restored display mode back to acp.defaultCollapseModes', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const { svc, history, config } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      await config.update('acp.rememberCollapseMode', true)
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-resume-mode',
        title: 'restored',
        collapseMode: 'expanded',
      })

      const s = await svc.resumeSession('agent-resume-mode')

      expect(s.collapseMode.get()).toBe('expanded')
      expect(config.get('acp.defaultCollapseModes')).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('forkSession defaults to onlyMessage when the source row records no display mode', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-legacy' },
    })
    const { svc, history } = makeServiceWithHistory(client, new StubSessionChangeTracker())
    try {
      history.add({ agentId: 'fake', sessionIdOnAgent: 'agent-legacy', title: 'legacy' })

      const fork = await svc.forkSession('agent-legacy')

      expect(fork.collapseMode.get()).toBe('onlyMessage')
      expect(history.get('agent-fork-legacy')?.collapseMode).toBe('onlyMessage')
    } finally {
      svc.dispose()
    }
  })

  it('forkSession rejects when the agent does not advertise fork capability', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await expect(svc.forkSession(s.id)).rejects.toThrow(/fork/)
    } finally {
      svc.dispose()
    }
  })

  it('forkSession forks a dormant source and leaves it asleep', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-dorm' },
    })
    const { svc } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      // Simulate the idle reaper's kill: the fake killConnectionFor is a no-op,
      // so dispose the lease to abort the connection like a real process death.
      client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(s.status.get()).toBe('closed')
      })
      expect(s.isDormant.get()).toBe(true)

      const fork = await svc.forkSession(s.id)

      expect(fork.id).toBe('agent-fork-dorm')
      expect(svc.getById('agent-fork-dorm')).toBeDefined()
      // Forking reads the on-disk transcript over its own lease, so it must not
      // wake the source — the timeline's tip footer stays visible on a dormant
      // session precisely because of this.
      expect(s.status.get()).toBe('closed')
      expect(s.isDormant.get()).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask registers a child row with the quote and the read-only mode override', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-1' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })

      expect(side.id).toBe('agent-side-1')
      const entry = history.get('agent-side-1')
      expect(entry?.sideTaskOf).toBe('agent-1')
      expect(entry?.sideTaskQuote).toBe('quoted text')
      expect(entry?.title).toBe('quote summary')
      expect(entry?.configOptions?.['mode']).toBe('dontAsk')
      expect(entry?.configLabels?.['mode']).toBe('dontAsk')
      // Side chats never steal the active session.
      expect(svc.activeSession.get()?.id).toBe(s.id)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask without a quote leaves the row unquoted and titles it with the placeholder', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-3' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id)

      expect(side.id).toBe('agent-side-3')
      const entry = history.get('agent-side-3')
      expect(entry?.sideTaskOf).toBe('agent-1')
      // Absent, not the empty string: an empty quote would still render a chip.
      expect(entry?.sideTaskQuote).toBeUndefined()
      expect(entry?.title).toBe('New Side Task')
      expect(entry?.configOptions?.['mode']).toBe('dontAsk')
      expect(svc.activeSession.get()?.id).toBe(s.id)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask from a pinned parent does not schedule a spurious MCP reload', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-pinned' },
    })
    const { svc, config, notification } = makeServiceWithHistory(client, tracker)
    try {
      await config.update('acp.mcpServers', {
        fs: { command: 'node', args: [] },
        docs: { command: 'node', args: [] },
      })
      const parent = await svc.createSession('claude-code')
      await parent.whenConnected()
      await parent.sendPrompt('first turn')
      const parentSid = parent.sessionIdOnAgent.get()!

      // Pinning the parent is an intentional reload: exactly one toast.
      svc.setSessionMcpServers(parentSid, ['fs'])
      await vi.waitFor(() => {
        expect(client.connected).toHaveLength(2)
        expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
      })
      const reloadToasts = (): number =>
        notification.captured.filter((n) => n.message.includes('MCP servers changed')).length
      const before = reloadToasts()

      const side = await svc.forkSideTask(parentSid, {
        text: 'quoted text',
        label: 'quote summary',
      })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(side.mcpServerSelection.get()).toEqual(['fs'])
      expect(reloadToasts()).toBe(before)
      // forkSideTask is activate:false; the buggy reload's resumeSession
      // (default activate:true) would have stolen the active pointer.
      expect(svc.activeSession.get()?.id).toBe(parentSid)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask overrides an explicitly-selected mode with the read-only value', async () => {
    const tracker = new StubSessionChangeTracker()
    const modeConfig: readonly SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-2',
        newSessionConfigOptions: modeConfig,
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(history.get('agent-side-2')?.configOptions?.['mode']).toBe('dontAsk')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask pins the agent-advertised read-only mode and pushes it', async () => {
    const tracker = new StubSessionChangeTracker()
    const loadBag: readonly SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        // The mode the parent's transcript tail carries: the fork inherits it
        // unless the pin actually lands on the agent.
        currentValue: 'bypassPermissions',
        options: [
          { value: 'bypassPermissions', name: 'Bypass permissions' },
          { value: 'dontAsk', name: "Don't Ask" },
        ],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-advertised',
        loadSessionConfigOptions: loadBag,
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(history.get('agent-side-advertised')?.configOptions?.['mode']).toBe('dontAsk')
      expect(history.get('agent-side-advertised')?.configLabels?.['mode']).toBe("Don't Ask")
      const mode = side.configOptions.get().find((o) => o.id === 'mode')
      expect(mode?.type === 'select' ? mode.currentValue : undefined).toBe('dontAsk')
      // The push rides a microtask behind the load; wait for it to land.
      await vi.waitFor(() => {
        const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
        expect(pushes).toContainEqual(
          expect.objectContaining({ configId: 'mode', value: 'dontAsk' }),
        )
      })
    } finally {
      svc.dispose()
    }
  })

  it('keeps the inherited mode when the agent catalog lacks the pinned value', async () => {
    // Guards the catalog gap itself: a pinned value the agent does not
    // advertise is not selectable, so the side task falls back to the mode its
    // transcript carries. This is what the claude fork did before it
    // advertised dontAsk — the editor must not pretend the pin landed.
    const tracker = new StubSessionChangeTracker()
    const loadBag: readonly SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'bypassPermissions',
        options: [{ value: 'bypassPermissions', name: 'Bypass permissions' }],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-no-catalog-entry',
        loadSessionConfigOptions: loadBag,
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(history.get('agent-side-no-catalog-entry')?.configOptions?.['mode']).toBe(
        'bypassPermissions',
      )
      const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
      expect(pushes.filter((p) => p.configId === 'mode')).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask uses the codex read-only mode value for non-claude agents', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-3' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('codex')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(history.get('agent-side-3')?.configOptions?.['mode']).toBe('read-only')
    } finally {
      svc.dispose()
    }
  })

  // The model bag both session/new and session/load advertise: the parent runs
  // on `opus`, and the load carries that same value over — exactly what the
  // fork inherits unless a configured pin actually lands.
  function modelBag(): readonly SessionConfigOption[] {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'opus',
        options: [
          { value: 'opus', name: 'Opus' },
          { value: 'sonnet', name: 'Sonnet' },
        ],
      } as unknown as SessionConfigOption,
    ]
  }

  it('forkSideTask pins the configured side-task model, label, and context window', async () => {
    const tracker = new StubSessionChangeTracker()
    const bag = modelBag()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-pinned',
        newSessionConfigOptions: bag,
        loadSessionConfigOptions: bag,
      },
    })
    const candidates = stubAcpModelCandidateService({
      models: ['sonnet'],
      contextWindows: { sonnet: 1000 },
    })
    const { svc, history, config } = makeServiceWithHistory(client, tracker, { candidates })
    try {
      config.update(SIDE_TASK_MODELS_KEY, { 'claude-code': 'sonnet' }, ConfigurationTarget.User)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      const entry = history.get('agent-side-pinned')
      expect(entry?.configOptions?.['model']).toBe('sonnet')
      expect(entry?.configLabels?.['model']).toBe('Sonnet')
      // The fork's first turn must run on the pinned model's window, not the
      // parent's (the pin is resolved before the fork RPC).
      const forkAgent = client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(forkAgent.agent.forkCalls[0]?._meta).toMatchObject({ modelContextWindow: 1000 })
      const model = side.configOptions.get().find((o) => o.id === 'model')
      expect(model?.type === 'select' ? model.currentValue : undefined).toBe('sonnet')
      // The pin rides the same desired→push path a resume uses.
      await vi.waitFor(() => {
        const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
        expect(pushes).toContainEqual(
          expect.objectContaining({ configId: 'model', value: 'sonnet' }),
        )
      })
    } finally {
      svc.dispose()
    }
  })

  it('keeps the inherited model when the configured pin is not offered, without notifying', async () => {
    const tracker = new StubSessionChangeTracker()
    const bag = modelBag()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-bad-pin',
        newSessionConfigOptions: bag,
        loadSessionConfigOptions: bag,
      },
    })
    const { svc, history, config, notification } = makeServiceWithHistory(client, tracker)
    try {
      config.update(SIDE_TASK_MODELS_KEY, { 'claude-code': 'haiku' }, ConfigurationTarget.User)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(history.get('agent-side-bad-pin')?.configOptions?.['model']).toBe('opus')
      const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
      expect(pushes.filter((p) => p.configId === 'model')).toEqual([])
      // A stale pin is logged, never surfaced: forking is a frequent action.
      expect(notification.captured).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('leaves the side task untouched when the parent agent has no configured model', async () => {
    const tracker = new StubSessionChangeTracker()
    const bag = modelBag()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-unpinned',
        newSessionConfigOptions: bag,
        loadSessionConfigOptions: bag,
      },
    })
    const { svc, history, config } = makeServiceWithHistory(client, tracker)
    try {
      // A pin for a DIFFERENT agent must not touch this fork.
      config.update(SIDE_TASK_MODELS_KEY, { codex: 'sonnet' }, ConfigurationTarget.User)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })

      expect(history.get('agent-side-unpinned')?.configOptions?.['model']).toBe('opus')
    } finally {
      svc.dispose()
    }
  })

  it('applies the pin to every fork level, re-read from settings each time', async () => {
    const tracker = new StubSessionChangeTracker()
    const bag = modelBag()
    const stubOptions: StubAgentOptions = {
      forkCapable: true,
      loadSession: true,
      forkedSessionId: 'agent-side-nested-1',
      newSessionConfigOptions: bag,
      loadSessionConfigOptions: bag,
    }
    const client = new FakeAcpClientService({ stubOptions })
    const { svc, history, config } = makeServiceWithHistory(client, tracker)
    try {
      config.update(SIDE_TASK_MODELS_KEY, { 'claude-code': 'sonnet' }, ConfigurationTarget.User)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const first = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      expect(history.get('agent-side-nested-1')?.configOptions?.['model']).toBe('sonnet')

      // Forking FROM a side task pins again, against the value configured now —
      // not the one the parent side task happens to be running.
      config.update(SIDE_TASK_MODELS_KEY, { 'claude-code': 'opus' }, ConfigurationTarget.User)
      stubOptions.forkedSessionId = 'agent-side-nested-2'
      await svc.forkSideTask(first.id, { text: 'q', label: 'l' })

      expect(history.get('agent-side-nested-2')?.configOptions?.['model']).toBe('opus')
      expect(history.get('agent-side-nested-2')?.sideTaskOf).toBe('agent-side-nested-1')
    } finally {
      svc.dispose()
    }
  })

  it('never writes the side-task pins back into the per-agent defaults', async () => {
    // The read-only mode pin and a configured model pin both ride the
    // desired→push path; unsuppressed they would `setDefault()` onto every
    // future session of that agent (a side task silently redefining defaults).
    const tracker = new StubSessionChangeTracker()
    const bag: readonly SessionConfigOption[] = [
      ...modelBag(),
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'bypassPermissions',
        options: [
          { value: 'bypassPermissions', name: 'Bypass permissions' },
          { value: 'dontAsk', name: "Don't Ask" },
        ],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-isolated',
        newSessionConfigOptions: bag,
        loadSessionConfigOptions: bag,
      },
    })
    const { svc, agentDefaults, config } = makeServiceWithHistory(client, tracker)
    try {
      config.update(SIDE_TASK_MODELS_KEY, { 'claude-code': 'sonnet' }, ConfigurationTarget.User)
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      await vi.waitFor(() => {
        const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
        expect(pushes).toContainEqual(expect.objectContaining({ configId: 'mode' }))
      })

      expect(agentDefaults.defaults.get()['claude-code']).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('does not let an agent mode change overwrite the side-task history pin', async () => {
    const tracker = new StubSessionChangeTracker()
    const bag: readonly SessionConfigOption[] = [
      ...modelBag(),
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'bypassPermissions',
        options: [
          { value: 'bypassPermissions', name: 'Bypass permissions' },
          { value: 'dontAsk', name: "Don't Ask" },
        ],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        forkedSessionId: 'agent-side-pinned',
        newSessionConfigOptions: bag,
        loadSessionConfigOptions: bag,
      },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const side = await svc.forkSideTask(s.id, { text: 'q', label: 'l' })
      const sideSid = side.sessionIdOnAgent.get()!
      expect(history.get(sideSid)?.configOptions?.['mode']).toBe('dontAsk')
      // Let the restore push land before injecting the agent's own change,
      // otherwise the in-flight echo suppression would swallow it.
      await vi.waitFor(() => {
        const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
        expect(pushes).toContainEqual(
          expect.objectContaining({ configId: 'mode', value: 'dontAsk' }),
        )
      })

      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sideSid,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'bypassPermissions',
              options: [
                { value: 'bypassPermissions', name: 'Bypass permissions' },
                { value: 'dontAsk', name: "Don't Ask" },
              ],
            },
          ],
        },
      })

      // The live view follows the notification, but the editor-owned read-only
      // pin on the history row stays — resuming the side task stays read-only.
      expect(side.configOptions.get().find((o) => o.id === 'mode')?.currentValue).toBe(
        'bypassPermissions',
      )
      expect(history.get(sideSid)?.configOptions?.['mode']).toBe('dontAsk')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask suppresses the baseline replay on the child timeline', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: {
        forkCapable: true,
        loadSession: true,
        loadSessionHangs: true,
        forkedSessionId: 'agent-side-4',
      },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      // The child's session/load never settles, so forkSideTask stays pending
      // with the suppression window open — the agent replays the inherited
      // baseline mid-replay, exactly as a real loadSession would stream it.
      void svc.forkSideTask(s.id, { text: 'q', label: 'l' }).catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-4')).toBeDefined()
      })
      const side = svc.getById('agent-side-4')!
      const forkConn = client.connected.find((c) => c.agent.forkCalls.length > 0)!
      forkConn.sink.onSessionUpdate({
        sessionId: 'agent-side-4',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'baseline replay' },
        },
      })

      expect(side.timeline.get()).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('resuming a side-task row suppresses the baseline replay (re-open path)', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionHangs: true },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      // Simulate a re-open after restart: the row already carries the side-task
      // flag, and the plain resumeSession path (no fork caller) must suppress
      // the replayed baseline exactly like the fork-time resume does.
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-reopen',
        title: 'side chat',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
      })

      // session/load never settles, so resumeSession stays pending with the
      // suppression window open while the agent streams the baseline.
      void svc.resumeSession('agent-side-reopen').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-reopen')).toBeDefined()
      })
      const side = svc.getById('agent-side-reopen')!
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: 'agent-side-reopen',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'baseline replay' },
        },
      })

      expect(side.timeline.get()).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('resuming a side-task row keeps the side task’s own turns after the anchor', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionHangs: true },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      // Re-open after restart: the row carries the side-task flag AND the anchor
      // recorded when the side task sent its first prompt.
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-anchor',
        title: 'side chat',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
        sideTaskAnchorMessageId: 'anchor-msg',
      })

      void svc.resumeSession('agent-side-anchor').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-anchor')).toBeDefined()
      })
      const side = svc.getById('agent-side-anchor')!
      const sink = client.connected[0]!.sink

      // Baseline traffic before the anchor is suppressed…
      sink.onSessionUpdate({
        sessionId: 'agent-side-anchor',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'baseline user' },
          messageId: 'baseline-msg',
        } as never,
      })
      sink.onSessionUpdate({
        sessionId: 'agent-side-anchor',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'baseline agent' },
        },
      })
      expect(side.timeline.get()).toEqual([])

      // …but the anchor message and the side task's own turn after it survive.
      sink.onSessionUpdate({
        sessionId: 'agent-side-anchor',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'side-task first prompt' },
          messageId: 'anchor-msg',
        } as never,
      })
      sink.onSessionUpdate({
        sessionId: 'agent-side-anchor',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'side-task answer' },
        },
      })

      const texts = side.timeline
        .get()
        .filter((it) => it.kind === 'message')
        .map((it) => (it.kind === 'message' ? `${it.message.role}:${it.message.text}` : ''))
      expect(texts).toEqual(['user:side-task first prompt', 'agent:side-task answer'])
    } finally {
      svc.dispose()
    }
  })

  it('strips the hidden role lead from the replayed side-task first message', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionHangs: true },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-lead',
        title: 'side chat',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
        sideTaskAnchorMessageId: 'anchor-msg',
      })

      void svc.resumeSession('agent-side-lead').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-lead')).toBeDefined()
      })
      const side = svc.getById('agent-side-lead')!
      const sink = client.connected[0]!.sink

      // The agent persisted the anchor turn's wire prompt verbatim, so its
      // replay leads with the hidden role instruction as its own chunk…
      sink.onSessionUpdate({
        sessionId: 'agent-side-lead',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: SIDE_TASK_ROLE_PROMPT },
          messageId: 'anchor-msg',
        } as never,
      })
      // …followed by the user's own text under the same messageId.
      sink.onSessionUpdate({
        sessionId: 'agent-side-lead',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'explain this excerpt' },
          messageId: 'anchor-msg',
        } as never,
      })

      const messages = side.messages.get()
      expect(messages).toHaveLength(1)
      expect(messages[0]!.text).toBe('explain this excerpt')

      // Fused shape: an agent that merges the lead into the user's text block
      // gets the prefix stripped instead.
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-fused',
        title: 'side chat 2',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
        sideTaskAnchorMessageId: 'anchor-fused',
      })
      void svc.resumeSession('agent-side-fused').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-fused')).toBeDefined()
      })
      const fusedSink = client.connected[1]!.sink
      fusedSink.onSessionUpdate({
        sessionId: 'agent-side-fused',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: `${SIDE_TASK_ROLE_PROMPT}\n\nwhat does this do` },
          messageId: 'anchor-fused',
        } as never,
      })
      const fusedMessages = svc.getById('agent-side-fused')!.messages.get()
      expect(fusedMessages).toHaveLength(1)
      expect(fusedMessages[0]!.text).toBe('what does this do')
    } finally {
      svc.dispose()
    }
  })

  it('sendPrompt pins the anchor messageId on a side-task row (write-once)', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionHangs: true },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-pin',
        title: 'side chat',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
      })

      void svc.resumeSession('agent-side-pin').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-pin')).toBeDefined()
      })
      const side = svc.getById('agent-side-pin')!

      await side.sendPrompt('first side prompt')
      const afterFirst = history.get('agent-side-pin')
      expect(afterFirst?.sideTaskAnchorMessageId).toBeDefined()
      const anchor = afterFirst!.sideTaskAnchorMessageId!

      // A later prompt must not move the anchor.
      await side.sendPrompt('second side prompt')
      expect(history.get('agent-side-pin')?.sideTaskAnchorMessageId).toBe(anchor)
    } finally {
      svc.dispose()
    }
  })

  it('slips the hidden role prompt into a side task’s first turn only, never into the UI', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionHangs: true },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-side-role',
        title: 'side chat',
        sideTaskOf: 'agent-parent',
        sideTaskQuote: 'quoted text',
      })

      void svc.resumeSession('agent-side-role').catch(() => {})
      await vi.waitFor(() => {
        expect(svc.getById('agent-side-role')).toBeDefined()
      })
      const side = svc.getById('agent-side-role')!
      const agent = client.connected[0]!.agent

      await side.sendPrompt('explain this excerpt')
      const first = agent.promptCalls[0]!
      const firstBlock = first.prompt[0]!
      // First wire block is the hidden role instruction (a text block the model
      // reads before the user's own text).
      expect(firstBlock.type).toBe('text')
      if (firstBlock.type !== 'text') throw new Error('expected text block')
      expect(firstBlock.text).toContain('side-chat assistant')
      // The user's own text follows as a later block.
      const texts = textBlocksOf(first.prompt)
      expect(texts[texts.length - 1]).toBe('explain this excerpt')
      // …but the role prompt never lands on the UI timeline.
      const uiTexts = side.messages.get().map((m) => m.text)
      expect(uiTexts.some((t) => t.includes('side-chat assistant'))).toBe(false)
      expect(uiTexts).toContain('explain this excerpt')

      // Second turn: no re-injection.
      await side.sendPrompt('and another question')
      const second = agent.promptCalls[1]!
      const secondTexts = textBlocksOf(second.prompt)
      expect(secondTexts.some((t) => t.includes('side-chat assistant'))).toBe(false)
      expect(secondTexts).toContain('and another question')
    } finally {
      svc.dispose()
    }
  })

  it('does not inject the role prompt into a normal (non-side-task) session', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('hello there')
      const agent = client.connected[0]!.agent
      const first = agent.promptCalls[0]!
      const texts = textBlocksOf(first.prompt)
      expect(texts.some((t) => t.includes('side-chat assistant'))).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask rejects when the agent does not advertise fork capability', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await expect(svc.forkSideTask(s.id, { text: 'q', label: 'l' })).rejects.toThrow(/fork/)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask rejects read-only (foreign) sessions', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true },
    })
    const svc = makeService(client, tracker)
    try {
      await expect(svc.forkSideTask('no-such-session', { text: 'q', label: 'l' })).rejects.toThrow(
        /side task/,
      )
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask derives the child title from the question after the quote prefill', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-5' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })
      // The prefilled prompt leads with the quote block; the derived title must
      // come from the user's own question, not the quote (the stub title
      // service never generates, so the derived title is what lands).
      await side.sendPrompt('> quoted text\n>\n> more quote\n\nexplain this function')
      await new Promise((r) => setTimeout(r, 0))

      expect(history.get('agent-side-5')?.title).toBe('explain this function')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask keeps the quote-label title when the first prompt is only the quote', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-6' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })
      // Sending the prefill untouched carries no user prose — neither derive
      // nor AI generation may consume their one-shot attempt on it.
      await side.sendPrompt('> quoted text\n> nothing else')
      await new Promise((r) => setTimeout(r, 0))

      expect(history.get('agent-side-6')?.title).toBe('quote summary')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask wakes a dormant parent before forking', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-dorm' },
    })
    const { svc, history } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const sid = s.sessionIdOnAgent.get()!
      // Simulate the idle reaper's kill: the fake killConnectionFor is a no-op,
      // so dispose the lease to abort the connection like a real process death.
      client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(s.status.get()).toBe('closed')
      })
      expect(s.isDormant.get()).toBe(true)

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })

      expect(side.id).toBe('agent-side-dorm')
      expect(history.get('agent-side-dorm')?.sideTaskOf).toBe(sid)
      // The parent was woken in place: back to idle, no longer dormant.
      expect(s.isDormant.get()).toBe(false)
      expect(s.status.get()).toBe('idle')
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask refuses a session the user actually closed', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true },
    })
    const { svc } = makeServiceWithHistory(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      await svc.closeSession(s.id)
      await expect(svc.forkSideTask(s.id, { text: 'q', label: 'l' })).rejects.toThrow(
        `Cannot fork a side task from session: ${s.id}`,
      )
    } finally {
      svc.dispose()
    }
  })

  it('rewindSession wakes a dormant session before sending the rewind ext-method', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, rewindCapable: true, loadSession: true },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId
      expect(messageId).toBeTruthy()

      client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(s.status.get()).toBe('closed')
      })
      expect(s.isDormant.get()).toBe(true)

      const result = await svc.rewindSession(s.id, messageId!)

      expect(result).toEqual({ canRewind: true })
      // The wake reconnect reattached before the RPC went out, so the
      // ext-method landed on the fresh connection — and the baseline tracker
      // was reset as in the live path.
      const rewindAgent = client.connected.find((c) =>
        c.agent.extMethodCalls.some((e) => e.method === REWIND_SESSION_METHOD),
      )!
      expect(rewindAgent.agent.extMethodCalls[0]?.params).toMatchObject({
        sessionId: 'agent-1',
        messageId,
      })
      expect(tracker.clearedSessions).toContain('agent-1')
      expect(s.isDormant.get()).toBe(false)
      expect(s.status.get()).toBe('idle')
    } finally {
      svc.dispose()
    }
  })

  it('rewindSession returns undefined for a session the user closed', async () => {
    const tracker = new StubSessionChangeTracker()
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, rewindCapable: true, loadSession: true },
    })
    const svc = makeService(client, tracker)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId

      await svc.closeSession(s.id)
      expect(await svc.rewindSession(s.id, messageId!)).toBeUndefined()
      // No wake, no spawn for a gone session.
      expect(client.connected).toHaveLength(1)
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — startup timeout', () => {
  it('seals the session as errored when the agent never answers initialize', async () => {
    const client = new FakeAcpClientService({ stubOptions: { initializeHangs: true } })
    const config = new ConfigurationService()
    await config.update('acp.startupTimeoutMs', 50)
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    // createSession returns synchronously now; the handshake fails in the
    // background after the startup timeout fires, sealing the session via
    // failConnection (status → 'errored' + an '[error]' message) rather than
    // rejecting the createSession promise.
    const s = await svc.createSession()
    await s.whenConnected()
    expect(s.status.get()).toBe('errored')
    expect(s.messages.get().at(-1)?.text).toMatch(/timed out/)
    // The failed handshake is captured in the create profile ring buffer.
    const failed = svc.getSessionCreateProfiles().at(-1)
    expect(failed?.failed).toMatch(/timed out/)
    expect(failed?.steps.map((st) => st.name)).not.toContain('didNewSession')
    svc.dispose()
  })

  it('does not lose or hang a prompt queued before a failed connection', async () => {
    const client = new FakeAcpClientService({ stubOptions: { initializeHangs: true } })
    const config = new ConfigurationService()
    await config.update('acp.startupTimeoutMs', 50)
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    const s = await svc.createSession()
    // Submit a prompt while still connecting — it is buffered by the connection
    // state machine. This fire-and-forget promise must settle (never hang) even
    // when the connection ultimately fails.
    const queued = s.sendPrompt('do the thing')
    // The user's message surfaces immediately regardless of connection state.
    expect(s.messages.get().some((m) => m.role === 'user' && m.text === 'do the thing')).toBe(true)
    const queuedUser = s.messages.get().find((m) => m.role === 'user' && m.text === 'do the thing')
    expect(queuedUser?.messageId).toBeDefined()
    expect(s.queuedPromptMessageIds?.get().has(queuedUser!.messageId!)).toBe(true)
    await s.whenConnected()
    // The queued prompt promise settles (the prior implementation could leave it
    // pending forever); the connection failure is visible as an [error] message.
    await expect(queued).resolves.toBeUndefined()
    expect(s.queuedPromptMessageIds?.get().size).toBe(0)
    expect(s.status.get()).toBe('errored')
    expect(s.messages.get().some((m) => m.text.startsWith('[error]'))).toBe(true)
    // The queued prompt was never dispatched onto a dead connection.
    expect(client.connected[0]?.agent.promptCalls).toEqual([])
    svc.dispose()
  })
})

describe('AcpSessionService — mcpServers capability gating', () => {
  // A two-row model select, so compaction timing can be attributed to a bucket.
  const MODEL_A = 'claude-sonnet-4-6'
  const MODEL_B = 'claude-opus-4-8'
  const MODEL_CONFIG: readonly SessionConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: MODEL_A,
      options: [
        { value: MODEL_A, name: 'Sonnet' },
        { value: MODEL_B, name: 'Opus' },
      ],
    } as unknown as SessionConfigOption,
  ]

  function makeService(
    client: FakeAcpClientService,
    config: ConfigurationService,
    compactionStats: AcpCompactionStatsService = makeCompactionStats(),
    extensionMcp: StubExtensionMcpServersService = new StubExtensionMcpServersService(),
    enablement: StubMcpServerEnablementService = new StubMcpServerEnablementService(),
    agentMcpConfig: StubAgentMcpConfigService = new StubAgentMcpConfigService(),
  ) {
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        compactionStats,
      ),
      new StubFileService(),
      extensionMcp,
      enablement,
      agentMcpConfig,
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  it('forwards normalized stdio servers and drops http when the agent lacks the capability', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: ['srv.js'], env: { TOKEN: 'x' } },
      docs: { type: 'http', url: 'https://docs', headers: { Auth: 'k' } },
    })
    const svc = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers).toEqual([
      { name: 'fs', command: 'node', args: ['srv.js'], env: [{ name: 'TOKEN', value: 'x' }] },
    ])
    svc.dispose()
  })

  it('a session created right after an acp.mcpServers edit is not filtered by the stale mirror pool', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    const svc = makeService(client, config)
    await config.update('acp.mcpServers', {
      'universe-editor': { command: 'node', args: ['noop.cjs'] },
    })
    // Let the config-change mirror refresh land first, then force the mirror
    // back to its pre-edit value — simulating the fs race where session/new
    // resolves its wire list before the refresh completes.
    await new Promise((resolve) => setTimeout(resolve, 0))
    svc.mcpServerDefinitions.set([], undefined)
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers.map((m) => m.name)).toEqual(['universe-editor'])
    svc.dispose()
  })

  it('merges settings layers per server name: workspace overrides only the same-named user entry', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    config.loadLayer(ConfigurationTarget.User, {
      'acp.mcpServers': {
        fs: { command: 'node', args: ['user.js'] },
        docs: { command: 'npx', args: ['docs'] },
      },
    })
    config.loadLayer(ConfigurationTarget.Project, {
      'acp.mcpServers': {
        fs: { command: 'node', args: ['workspace.js'] },
      },
    })
    const svc = makeService(client, config)
    // The mirror refresh is async (agent MCP layers) — wait for the initial pass.
    await svc.refreshMcpServerDefinitions()
    // User-only entry survives alongside the workspace override; attribution
    // follows the winning layer.
    expect(svc.mcpServerDefinitions.get()).toEqual([
      {
        name: 'fs',
        transport: 'stdio',
        disabled: false,
        source: 'project',
        hasUserLevelDefinition: true,
      },
      {
        name: 'docs',
        transport: 'stdio',
        disabled: false,
        source: 'global',
        hasUserLevelDefinition: true,
      },
    ])
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers).toEqual([
      { name: 'fs', command: 'node', args: ['workspace.js'], env: [] },
      { name: 'docs', command: 'npx', args: ['docs'], env: [] },
    ])
    svc.dispose()
  })

  it('extension-contributed servers reach the wire as the lowest-priority layer', async () => {
    const client = new FakeAcpClientService()
    const extensionMcp = new StubExtensionMcpServersService()
    extensionMcp.setRecord({
      'universe-editor': {
        command: '/app/editor',
        args: ['bridge.mjs'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    })
    const svc = makeService(client, new ConfigurationService(), makeCompactionStats(), extensionMcp)
    await svc.refreshMcpServerDefinitions()
    expect(svc.mcpServerDefinitions.get()).toEqual([
      {
        name: 'universe-editor',
        transport: 'stdio',
        disabled: false,
        source: 'extension',
        hasUserLevelDefinition: true,
      },
    ])
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers).toEqual([
      {
        name: 'universe-editor',
        command: '/app/editor',
        args: ['bridge.mjs'],
        env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
      },
    ])
    svc.dispose()
  })

  it('a same-named user settings entry overrides the extension-contributed server', async () => {
    const client = new FakeAcpClientService()
    const extensionMcp = new StubExtensionMcpServersService()
    extensionMcp.setRecord({ bridge: { command: '/app/editor', args: ['ext.mjs'] } })
    const config = new ConfigurationService()
    config.loadLayer(ConfigurationTarget.User, {
      'acp.mcpServers': { bridge: { command: 'node', args: ['user.js'] } },
    })
    const svc = makeService(client, config, makeCompactionStats(), extensionMcp)
    await svc.refreshMcpServerDefinitions()
    expect(svc.mcpServerDefinitions.get()).toEqual([
      {
        name: 'bridge',
        transport: 'stdio',
        disabled: false,
        source: 'global',
        hasUserLevelDefinition: true,
      },
    ])
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers).toEqual([
      { name: 'bridge', command: 'node', args: ['user.js'], env: [] },
    ])
    svc.dispose()
  })

  it('refreshes the pool when the extension record changes; vanished servers leave the wire', async () => {
    const client = new FakeAcpClientService()
    const extensionMcp = new StubExtensionMcpServersService()
    const svc = makeService(client, new ConfigurationService(), makeCompactionStats(), extensionMcp)
    expect(svc.mcpServerDefinitions.get()).toEqual([])

    extensionMcp.setRecord({ bridge: { command: '/app/editor' } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(svc.mcpServerDefinitions.get()).toEqual([
      {
        name: 'bridge',
        transport: 'stdio',
        disabled: false,
        source: 'extension',
        hasUserLevelDefinition: true,
      },
    ])

    extensionMcp.setRecord({})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(svc.mcpServerDefinitions.get()).toEqual([])
    const s = await svc.createSession()
    await s.whenConnected()
    expect(client.connected[0]!.agent.newSessionCalls[0]!.mcpServers).toEqual([])
    svc.dispose()
  })

  it('enablement overrides apply to extension entries (source-agnostic) and refresh the pool', async () => {
    const extensionMcp = new StubExtensionMcpServersService()
    extensionMcp.setRecord({ bridge: { command: '/app/editor' } })
    const enablement = new StubMcpServerEnablementService()
    const svc = makeService(
      new FakeAcpClientService(),
      new ConfigurationService(),
      makeCompactionStats(),
      extensionMcp,
      enablement,
    )
    await enablement.setEnabled('bridge', false, StorageScope.GLOBAL)
    // The pool mirror picks the override up via the enablement change event.
    await vi.waitFor(() => {
      expect(svc.mcpServerDefinitions.get()).toEqual([
        {
          name: 'bridge',
          transport: 'stdio',
          disabled: true,
          source: 'extension',
          hasUserLevelDefinition: true,
        },
      ])
    })
    svc.dispose()
  })

  it('keeps http servers when the agent advertises mcpCapabilities.http', async () => {
    const client = new FakeAcpClientService({ stubOptions: { mcpCapabilities: { http: true } } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      docs: { type: 'http', url: 'https://docs', headers: {} },
    })
    const svc = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers).toEqual([
      { type: 'http', name: 'docs', url: 'https://docs', headers: [] },
    ])
    svc.dispose()
  })

  it('asks the agent to emit only the SDK system-init message via session/new _meta', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      },
    })
    svc.dispose()
  })

  it('seeds mcpServers from config and refreshes status from the init snapshot', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { fs: { command: 'node', args: [] } })
    const svc = makeService(client, config)
    const session = await svc.createSession()
    await session.whenConnected()
    expect(session.mcpServers.get()).toEqual([
      { name: 'fs', status: 'pending', transport: 'stdio' },
    ])
    svc.onExtNotification('_claude/sdkMessage', {
      sessionId: session.id,
      message: {
        type: 'system',
        subtype: 'init',
        mcp_servers: [{ name: 'fs', status: 'connected' }],
      },
    })
    expect(session.mcpServers.get()).toEqual([
      { name: 'fs', status: 'connected', transport: 'stdio' },
    ])
    svc.dispose()
  })

  it('refreshes mcpServers status from the codex _universe/mcp_server_status notification', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      good: { command: 'node', args: [] },
      broken: { command: 'node', args: [] },
    })
    const svc = makeService(client, config)
    const session = await svc.createSession()
    await session.whenConnected()
    expect(session.mcpServers.get()).toEqual([
      { name: 'good', status: 'pending', transport: 'stdio' },
      { name: 'broken', status: 'pending', transport: 'stdio' },
    ])
    svc.onExtNotification('_universe/mcp_server_status', {
      sessionId: session.id,
      servers: [
        { name: 'good', status: 'connected' },
        { name: 'broken', status: 'failed' },
      ],
    })
    expect(session.mcpServers.get()).toEqual([
      { name: 'good', status: 'connected', transport: 'stdio' },
      { name: 'broken', status: 'failed', transport: 'stdio' },
    ])
    svc.dispose()
  })

  it('ignores non-init / malformed extNotification payloads', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    svc.onExtNotification('_claude/sdkMessage', {
      sessionId: session.id,
      message: { type: 'result' },
    })
    svc.onExtNotification('_universe/mcp_server_status', { sessionId: session.id })
    svc.onExtNotification('_universe/mcp_server_status', {
      sessionId: session.id,
      servers: [{ name: 42, status: 'connected' }],
    })
    svc.onExtNotification('_other/method', { sessionId: session.id })
    expect(session.mcpServers.get()).toEqual([])
    svc.dispose()
  })

  it('routes _universe/compaction notifications to a timeline slot that settles in place', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-1',
      phase: 'start',
    })
    const running = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({ kind: 'compaction', compaction: { phase: 'running' } })

    // The terminal event shares the id, so it replaces the running slot in place
    // rather than appending a second card.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-1',
      phase: 'success',
    })
    const settled = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ kind: 'compaction', compaction: { phase: 'success' } })
    svc.dispose()
  })

  it('carries a compaction anchor from the notification onto the settled card', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-anchor',
      phase: 'start',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-anchor',
      phase: 'success',
      anchor: 'boundary-uuid-1',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-anchor',
      phase: 'success',
      anchor: 'boundary-uuid-1',
    })

    const card = session.timeline.get().find((it) => it.kind === 'compaction')
    expect(card).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'success', forkAnchor: 'boundary-uuid-1' },
    })
    svc.dispose()
  })

  it('does not record a second compaction duration when a late anchor arrives', async () => {
    const client = new FakeAcpClientService()
    const stats = makeCompactionStats()
    const recorded: number[] = []
    const origRecord = stats.record.bind(stats)
    stats.record = (agentId: string, durationMs: number, modelId: string | undefined) => {
      recorded.push(durationMs)
      origRecord(agentId, durationMs, modelId)
    }
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-late',
      phase: 'start',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-late',
      phase: 'success',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-late',
      phase: 'success',
      anchor: 'late-anchor',
    })

    expect(recorded).toHaveLength(1)
    const card = session.timeline.get().find((it) => it.kind === 'compaction')
    expect(card).toMatchObject({ compaction: { forkAnchor: 'late-anchor' } })
    svc.dispose()
  })

  it('carries the failure reason on a failed compaction', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-2',
      phase: 'failed',
      reason: 'boom',
    })
    const slot = session.timeline.get().find((it) => it.kind === 'compaction')
    expect(slot).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'failed', reason: 'boom' },
    })
    svc.dispose()
  })

  it('ignores malformed _universe/compaction payloads', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    // Missing id.
    svc.onExtNotification('_universe/compaction', { sessionId: session.id, phase: 'start' })
    // Unknown phase.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-x',
      phase: 'bogus',
    })
    expect(session.timeline.get().filter((it) => it.kind === 'compaction')).toEqual([])
    svc.dispose()
  })

  it('records the duration of a successful compaction back to the stats service', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { newSessionConfigOptions: MODEL_CONFIG },
    })
    const stats = makeCompactionStats()
    const recorded: Array<{ agentId: string; durationMs: number; modelId: string | undefined }> = []
    const origRecord = stats.record.bind(stats)
    stats.record = (agentId: string, durationMs: number, modelId: string | undefined) => {
      recorded.push({ agentId, durationMs, modelId })
      origRecord(agentId, durationMs, modelId)
    }
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-record',
      phase: 'start',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-record',
      phase: 'success',
    })
    // A settled success feeds the history so the next run can estimate — under
    // the model the session was on, which is the bucket the estimate came from.
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.agentId).toBe(session.agentId)
    expect(recorded[0]!.modelId).toBe(MODEL_A)
    expect(recorded[0]!.durationMs).toBeGreaterThanOrEqual(0)
    svc.dispose()
  })

  it('seeds expectedDurationMs on a running compaction from recorded history', async () => {
    const client = new FakeAcpClientService()
    const stats = makeCompactionStats()
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()
    // Pre-seed history for this agent so the running card carries an estimate.
    // No model option in this bag, so the sample lands in the unknown bucket.
    stats.record(session.agentId, 8000, undefined)

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-seed',
      phase: 'start',
    })
    const running = session.timeline.get().find((it) => it.kind === 'compaction')
    expect(running).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'running', expectedDurationMs: 8000 },
    })
    svc.dispose()
  })

  it('seeds the estimate from the model the session is on, not from another model', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { newSessionConfigOptions: MODEL_CONFIG },
    })
    const stats = makeCompactionStats()
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()
    // MODEL_B's slow runs must not pace MODEL_A's card.
    stats.record(session.agentId, 60_000, MODEL_B)
    stats.record(session.agentId, 8000, MODEL_A)

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-scoped',
      phase: 'start',
    })
    const running = session.timeline.get().find((it) => it.kind === 'compaction')
    expect(running).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'running', modelId: MODEL_A, expectedDurationMs: 8000 },
    })
    svc.dispose()
  })

  it('leaves the estimate unset when only another model has history', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { newSessionConfigOptions: MODEL_CONFIG },
    })
    const stats = makeCompactionStats()
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()
    stats.record(session.agentId, 60_000, MODEL_B)

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-unset',
      phase: 'start',
    })
    const slot = session.timeline.get().find((it) => it.kind === 'compaction')
    const compaction = slot?.kind === 'compaction' ? slot.compaction : undefined
    // Falls through to the card's own constant rather than borrowing MODEL_B's.
    expect(compaction?.modelId).toBe(MODEL_A)
    expect(compaction?.expectedDurationMs).toBeUndefined()
    svc.dispose()
  })

  it('records the sample under the model captured when the run started', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { newSessionConfigOptions: MODEL_CONFIG },
    })
    const stats = makeCompactionStats()
    const recorded: Array<{ durationMs: number; modelId: string | undefined }> = []
    const origRecord = stats.record.bind(stats)
    stats.record = (agentId: string, durationMs: number, modelId: string | undefined) => {
      recorded.push({ durationMs, modelId })
      origRecord(agentId, durationMs, modelId)
    }
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-switch',
      phase: 'start',
    })
    // Switching mid-run must not re-attribute work that already began.
    await session.setConfigOption('model', MODEL_B)
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-switch',
      phase: 'success',
    })

    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.modelId).toBe(MODEL_A)
    svc.dispose()
  })

  it('does not record a failed compaction into stats history', async () => {
    const client = new FakeAcpClientService()
    const stats = makeCompactionStats()
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-fail',
      phase: 'start',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-fail',
      phase: 'failed',
      reason: 'boom',
    })
    expect(stats.getExpectedDurationMs(session.agentId, undefined)).toBeUndefined()
    svc.dispose()
  })

  it('merges a restarted compaction into the stuck-running orphan slot', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    // The agent dies mid-compaction: the settle for cmp-a never arrives.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-a',
      phase: 'start',
    })
    const beforeIdx = session.timeline.get().findIndex((it) => it.kind === 'compaction')

    // After recovery the agent compacts again, reporting under a fresh id.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-b',
      phase: 'start',
    })
    const items = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'compaction',
      id: 'compaction:cmp-b',
      compaction: { phase: 'running' },
    })
    // The merged card keeps the orphan's timeline position instead of jumping
    // to the end.
    expect(session.timeline.get().findIndex((it) => it.kind === 'compaction')).toBe(beforeIdx)
    svc.dispose()
  })

  it('settles a stuck-running orphan when the terminal event arrives under a fresh id', async () => {
    const client = new FakeAcpClientService()
    const stats = makeCompactionStats()
    const recorded: number[] = []
    const origRecord = stats.record.bind(stats)
    stats.record = (agentId: string, durationMs: number, modelId: string | undefined) => {
      recorded.push(durationMs)
      origRecord(agentId, durationMs, modelId)
    }
    const svc = makeService(client, new ConfigurationService(), stats)
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-a',
      phase: 'start',
    })
    // e.g. a replayed isolated success, or a settle that outlived its start.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-b',
      phase: 'success',
    })
    const items = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'compaction',
      id: 'compaction:cmp-b',
      compaction: { phase: 'success' },
    })
    expect(recorded).toHaveLength(1)
    svc.dispose()
  })

  it('keeps an isolated terminal compaction appended when no orphan is running', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    // The replay path reports a settled compaction with no preceding start.
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-replay',
      phase: 'success',
    })
    const items = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'compaction',
      id: 'compaction:cmp-replay',
      compaction: { phase: 'success' },
    })
    svc.dispose()
  })

  it('treats a duplicate start for the same id as an in-place reset, not a second card', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-dup',
      phase: 'start',
    })
    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-dup',
      phase: 'start',
    })
    const items = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'compaction', compaction: { phase: 'running' } })
    svc.dispose()
  })

  it('settles a stuck-running orphan as failed when reconnect recovery is sealed', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/compaction', {
      sessionId: session.id,
      id: 'cmp-seal',
      phase: 'start',
    })
    ;(session as AcpSession).sealRecoveryFailure('connection lost')
    const items = session.timeline.get().filter((it) => it.kind === 'compaction')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'failed', reason: 'reconnect failed' },
    })
    svc.dispose()
  })

  it('routes _universe/sessionResurrection notifications to a timeline slot that settles in place', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()

    svc.onExtNotification('_universe/sessionResurrection', {
      sessionId: session.id,
      id: 'res-1',
      phase: 'start',
      replayCount: 2,
    })
    const running = session.timeline.get().filter((it) => it.kind === 'resurrection')
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({
      kind: 'resurrection',
      resurrection: { phase: 'running', replayCount: 2 },
    })

    // The terminal event shares the id, so it replaces the running slot in place
    // rather than appending a second card.
    svc.onExtNotification('_universe/sessionResurrection', {
      sessionId: session.id,
      id: 'res-1',
      phase: 'success',
      replayCount: 2,
    })
    const settled = session.timeline.get().filter((it) => it.kind === 'resurrection')
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({
      kind: 'resurrection',
      resurrection: { phase: 'success', replayCount: 2 },
    })
    svc.dispose()
  })

  it('carries the failure reason on a failed resurrection', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    svc.onExtNotification('_universe/sessionResurrection', {
      sessionId: session.id,
      id: 'res-2',
      phase: 'failed',
      reason: 'resume failed',
    })
    const slot = session.timeline.get().find((it) => it.kind === 'resurrection')
    expect(slot).toMatchObject({
      kind: 'resurrection',
      resurrection: { phase: 'failed', reason: 'resume failed' },
    })
    svc.dispose()
  })

  it('ignores malformed _universe/sessionResurrection payloads', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    // Missing id.
    svc.onExtNotification('_universe/sessionResurrection', {
      sessionId: session.id,
      phase: 'start',
    })
    // Unknown phase.
    svc.onExtNotification('_universe/sessionResurrection', {
      sessionId: session.id,
      id: 'res-x',
      phase: 'bogus',
    })
    expect(session.timeline.get().filter((it) => it.kind === 'resurrection')).toEqual([])
    svc.dispose()
  })

  it('attributes MCP tool calls to their server from _meta.claudeCode.toolName', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, new ConfigurationService())
    const session = await svc.createSession()
    await session.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: session.id,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'query',
        kind: 'other',
        status: 'pending',
        _meta: { claudeCode: { toolName: 'mcp__sqlite__query' } },
      },
    })
    expect(session.toolCalls.get()[0]?.mcpServer).toBe('sqlite')
    svc.dispose()
  })
})

describe('AcpSessionService — agent MCP config isolation', () => {
  function makeService(
    client: FakeAcpClientService,
    config: ConfigurationService,
    agentMcpConfig: StubAgentMcpConfigService,
    enablement: StubMcpServerEnablementService = new StubMcpServerEnablementService(),
  ) {
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      enablement,
      agentMcpConfig,
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  it('a claude-code session wires shared + claude layers, never codex ones', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { shared: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { claudeUser: { command: 'claude-user-srv' } })
    agentMcpConfig.setUserRecord('codex', { codexUser: { command: 'codex-user-srv' } })
    agentMcpConfig.setProjectRecord('codex', { codexProj: { command: 'codex-proj-srv' } })
    const svc = makeService(client, config, agentMcpConfig)
    const s = await svc.createSession('claude-code')
    await s.whenConnected()
    const names = client.connected[0]!.agent.newSessionCalls[0]!.mcpServers.map((m) => m.name)
    expect(names).toEqual(['claudeUser', 'shared'])
    svc.dispose()
  })

  it('a codex session wires shared + codex layers, never claude ones', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { shared: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { claudeUser: { command: 'claude-user-srv' } })
    agentMcpConfig.setUserRecord('codex', { codexUser: { command: 'codex-user-srv' } })
    agentMcpConfig.setProjectRecord('codex', { codexProj: { command: 'codex-proj-srv' } })
    const svc = makeService(client, config, agentMcpConfig)
    const s = await svc.createSession('codex')
    await s.whenConnected()
    const names = client.connected[0]!.agent.newSessionCalls[0]!.mcpServers.map((m) => m.name)
    expect(names).toEqual(['codexUser', 'shared', 'codexProj'])
    svc.dispose()
  })

  it('the workspace .mcp.json feeds only claude-code sessions, never codex', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    const agentMcpConfig = new StubAgentMcpConfigService()
    const svc = makeService(client, config, agentMcpConfig)
    // readProjectMcpJson reads the workspace-root file via IFileService; with no
    // workspace open there is nothing to read, so seed the layer through the
    // stubbed agent config instead and rely on refreshMcpServerDefinitions'
    // own .mcp.json merge for the claude-only assertion below.
    const readSpy = vi
      .spyOn(svc, 'readProjectMcpJson')
      .mockResolvedValue({ mcpJsonSrv: { command: 'mcp-json-srv' } })

    const claude = await svc.createSession('claude-code')
    await claude.whenConnected()
    const claudeNames = client.connected[0]!.agent.newSessionCalls[0]!.mcpServers.map((m) => m.name)
    expect(claudeNames).toEqual(['mcpJsonSrv'])
    svc.dispose()

    const client2 = new FakeAcpClientService()
    const svc2 = makeService(client2, new ConfigurationService(), new StubAgentMcpConfigService())
    vi.spyOn(svc2, 'readProjectMcpJson').mockResolvedValue({
      mcpJsonSrv: { command: 'mcp-json-srv' },
    })
    const codex = await svc2.createSession('codex')
    await codex.whenConnected()
    const codexNames = client2.connected[0]!.agent.newSessionCalls[0]!.mcpServers.map((m) => m.name)
    expect(codexNames).toEqual([])
    expect(readSpy).toHaveBeenCalled()
    svc2.dispose()
  })

  it('the pool mirror (no agentId) is the union across agents, each entry badged', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { shared: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { claudeUser: { command: 'claude-user-srv' } })
    agentMcpConfig.setUserRecord('codex', { codexUser: { command: 'codex-user-srv' } })
    const svc = makeService(client, config, agentMcpConfig)
    vi.spyOn(svc, 'readProjectMcpJson').mockResolvedValue({
      mcpJsonSrv: { command: 'mcp-json-srv' },
    })
    await svc.refreshMcpServerDefinitions()
    const pool = svc.mcpServerDefinitions.get()
    const byName = new Map(pool.map((d) => [d.name, d]))
    expect([...byName.keys()].sort()).toEqual(['claudeUser', 'codexUser', 'mcpJsonSrv', 'shared'])
    // Shared settings entries carry no affinity; agent-owned ones are badged.
    expect(byName.get('shared')?.agentAffinity).toBeUndefined()
    expect(byName.get('claudeUser')?.agentAffinity).toBe('claude-code')
    expect(byName.get('codexUser')?.agentAffinity).toBe('codex')
    expect(byName.get('mcpJsonSrv')?.agentAffinity).toBe('claude-code')
    expect(byName.get('mcpJsonSrv')?.fromMcpJson).toBe(true)
    svc.dispose()
  })

  it('refreshMcpServerDefinitions(agentId) narrows the pool to that agent', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { shared: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { claudeUser: { command: 'claude-user-srv' } })
    agentMcpConfig.setUserRecord('codex', { codexUser: { command: 'codex-user-srv' } })
    const svc = makeService(client, config, agentMcpConfig)

    await svc.refreshMcpServerDefinitions('codex')
    expect(svc.mcpServerDefinitions.get().map((d) => d.name)).toEqual(['codexUser', 'shared'])

    await svc.refreshMcpServerDefinitions('claude-code')
    expect(svc.mcpServerDefinitions.get().map((d) => d.name)).toEqual(['claudeUser', 'shared'])
    svc.dispose()
  })

  it('the union pool labels a shared-winner name with sharedWith for both shadowed agents', async () => {
    // Both agents define `s`; the shared settings layer outranks both agent-user
    // layers. The union shows ONE row per name — cross-agent visibility is
    // carried by `sharedWith` so each agent's picker still shows the row (its
    // wire path includes the shared winner), with a hint that the contents
    // come from the shared layer.
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { s: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { s: { command: 'claude-srv' } })
    agentMcpConfig.setUserRecord('codex', { s: { command: 'codex-srv' } })
    const svc = makeService(client, config, agentMcpConfig)
    await svc.refreshMcpServerDefinitions()
    const rows = svc.mcpServerDefinitions.get().filter((d) => d.name === 's')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.source).toBe('global')
    // The row is labeled with one agent's affinity (whichever layer merged
    // last); the OTHER agent must be recorded in sharedWith so its picker
    // keeps the row. Both agents appear across the two fields.
    expect([row.agentAffinity, ...(row.sharedWith ?? [])].sort()).toEqual(['claude-code', 'codex'])
    svc.dispose()
  })

  it('a codex session wires the shared winner even when the union pool labels the row claude-owned', async () => {
    // Same shape as above, asserting the wire path: codex's session/new must
    // include `s` (from the shared settings layer) — the union duplication is
    // view-only and must not leak extra servers onto the wire.
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', { s: { command: 'shared-srv' } })
    const agentMcpConfig = new StubAgentMcpConfigService()
    agentMcpConfig.setUserRecord('claude-code', { s: { command: 'claude-srv' } })
    agentMcpConfig.setUserRecord('codex', { s: { command: 'codex-srv' } })
    const svc = makeService(client, config, agentMcpConfig)
    const s = await svc.createSession('codex')
    await s.whenConnected()
    const wire = client.connected[0]!.agent.newSessionCalls[0]!.mcpServers
    expect(wire.map((m) => m.name)).toEqual(['s'])
    expect(wire[0]).toMatchObject({ command: 'shared-srv' })
    svc.dispose()
  })
})

describe('AcpSessionService — session MCP selection', () => {
  afterEach(() => AcpPromptDraftCache._resetForTests())

  function makeService(client: FakeAcpClientService, config: ConfigurationService) {
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const enablement = new StubMcpServerEnablementService()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      enablement,
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history, agentDefaults, enablement }
  }

  it('sends all non-disabled pool servers when the session inherits', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: ['fs.js'] },
      web: { command: 'node', args: ['web.js'] },
    })
    const { svc, enablement } = makeService(client, config)
    await enablement.setEnabled('web', false, StorageScope.GLOBAL)
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers.map((m) => m.name)).toEqual(['fs'])
    expect(s.mcpServerSelection.get()).toBeNull()
    svc.dispose()
  })

  it('seamlessly reloads on an explicit pin and updates the history row', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    // Give the session real content: an empty session is replaced instead of
    // resumed (see the empty-session case below).
    await s.sendPrompt('first turn')
    const sid = s.sessionIdOnAgent.get()!
    const events: string[] = []
    svc.onWillReplaceSession((e) => events.push(`will:${e.id}:${e.sessionIdOnAgent}`))
    svc.onDidReplaceSession((e) =>
      events.push(`did:${e.id}:${e.sessionIdOnAgent}:${e.replacement?.id ?? 'none'}`),
    )

    svc.setSessionMcpServers(s.id, ['fs'])

    // Reload is fire-and-forget: close + resume via session/load on a new
    // connection, with the narrowed wire list.
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
    })
    const loadParams = client.connected[1]!.agent.loadSessionCalls[0]!
    expect(loadParams.sessionId).toBe(sid)
    expect(loadParams.mcpServers.map((m) => m.name)).toEqual(['fs'])
    expect(history.get(sid)?.mcpServerNames).toEqual(['fs'])
    const resumed = svc.getById(sid)
    expect(resumed?.mcpServerSelection.get()).toEqual(['fs'])
    expect(svc.activeSession.get()?.id).toBe(sid)
    // Observers (the mobile bridge) see one bracketed replacement, not a close.
    await vi.waitFor(() => expect(events).toHaveLength(2))
    expect(events).toEqual([`will:${s.id}:${sid}`, `did:${s.id}:${sid}:${sid}`])
    svc.dispose()
  })

  // The reload close+resumes the session, which kills whatever the agent is
  // running — a `run_in_background` task included, even though its core status
  // already reads 'idle'. The pin waits the task out and lands when it ends.
  it('holds the reload back while background tasks outlive the settled turn', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')

    const backgroundTasks = s.backgroundTaskCount as ISettableObservable<number>
    backgroundTasks.set(1, undefined)
    svc.setSessionMcpServers(s.id, ['fs'])

    // The explicit converge is held back: no second connection opens.
    await new Promise((r) => setTimeout(r, 25))
    expect(client.connected).toHaveLength(1)

    // The task ends, the drift autorun re-fires and the waiting pin lands.
    backgroundTasks.set(0, undefined)
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
    })
    expect(client.connected[1]!.agent.loadSessionCalls[0]!.mcpServers.map((m) => m.name)).toEqual([
      'fs',
    ])
    svc.dispose()
  })

  it('replaces an empty session instead of resuming it on an explicit pin', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    const sid = s.sessionIdOnAgent.get()!
    const title = s.title
    const replaced: { id: string; replacementId: string | undefined }[] = []
    svc.onDidReplaceSession((e) => replaced.push({ id: e.id, replacementId: e.replacement?.id }))

    // Never messaged: the agent has nothing to session/load, so the reload
    // swaps in a fresh session pinned to the new selection.
    svc.setSessionMcpServers(s.id, ['fs'])

    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      const active = svc.activeSession.get()
      expect(active).toBeDefined()
      expect(active!.status.get()).toBe('idle')
    })
    // No session/load anywhere; the replacement went through session/new with
    // the narrowed wire list.
    expect(client.connected.flatMap((c) => c.agent.loadSessionCalls)).toHaveLength(0)
    expect(client.connected[0]!.agent.newSessionCalls).toHaveLength(1)
    expect(client.connected[1]!.agent.newSessionCalls).toHaveLength(1)
    const newParams = client.connected[1]!.agent.newSessionCalls[0]!
    expect(newParams.mcpServers.map((m) => m.name)).toEqual(['fs'])
    // The replacement is active, keeps the old title, and the history row was
    // swapped (old row removed, new row pinned).
    const active = svc.activeSession.get()!
    expect(active.id).not.toBe(s.id)
    expect(active.title).toBe(title)
    expect(history.get(sid)).toBeUndefined()
    const newSid = active.sessionIdOnAgent.get()!
    expect(newSid).not.toBe(sid)
    expect(history.get(newSid)?.mcpServerNames).toEqual(['fs'])
    expect(replaced).toEqual([{ id: s.id, replacementId: active.id }])
    svc.dispose()
  })

  it('reports a failed MCP reload as a replacement without a successor', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')
    const replaced: { id: string; replacement: unknown }[] = []
    svc.onDidReplaceSession((e) => replaced.push({ id: e.id, replacement: e.replacement }))
    vi.spyOn(svc, 'resumeSession').mockRejectedValueOnce(new Error('load failed'))

    svc.setSessionMcpServers(s.id, ['fs'])

    await vi.waitFor(() => expect(replaced).toHaveLength(1))
    expect(replaced[0]).toEqual({ id: s.id, replacement: undefined })
    svc.dispose()
  })

  // The mirror of the case above: a side task is created empty too, but the
  // agent DOES hold a transcript for it — the forked baseline — and its row is
  // the only home of the side-task identity plus the read-only mode and model
  // pins. Rebuilding it threw all of that away.
  it('resumes an empty side task instead of replacing it, keeping its row and pins', async () => {
    const bag: readonly SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'bypassPermissions',
        options: [
          { value: 'bypassPermissions', name: 'Bypass permissions' },
          { value: 'dontAsk', name: "Don't Ask" },
        ],
      } as unknown as SessionConfigOption,
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'opus',
        options: [
          { value: 'opus', name: 'Opus' },
          { value: 'haiku', name: 'Haiku' },
        ],
      } as unknown as SessionConfigOption,
    ]
    const client = new FakeAcpClientService({
      stubOptions: { loadSession: true, loadSessionConfigOptions: bag },
    })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history, agentDefaults } = makeService(client, config)
    // Exactly the row forkSideTask leaves behind before the child's first turn.
    history.add({
      agentId: 'claude-code',
      sessionIdOnAgent: 'agent-side-empty',
      title: 'side chat',
      hasMessages: false,
      sideTaskOf: 'agent-parent',
      configOptions: { mode: 'dontAsk', model: 'haiku' },
      configLabels: { mode: "Don't Ask", model: 'Haiku' },
    })
    const s = await svc.resumeSession('agent-side-empty')

    svc.setSessionMcpServers(s.id, ['fs'])

    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
      expect(svc.getById('agent-side-empty')).toBeDefined()
    })
    const loadParams = client.connected[1]!.agent.loadSessionCalls[0]!
    expect(loadParams.sessionId).toBe('agent-side-empty')
    expect(loadParams.mcpServers.map((m) => m.name)).toEqual(['fs'])
    // No session/new on the reload: the durable id, the row and the side-task
    // links survive, so the task stays out of the session list and attached to
    // its parent's SideTasksBar.
    expect(client.connected[1]!.agent.newSessionCalls).toHaveLength(0)
    expect(svc.activeSession.get()?.id).toBe('agent-side-empty')
    const entry = history.get('agent-side-empty')
    expect(entry?.sideTaskOf).toBe('agent-parent')
    expect(entry?.configOptions?.['mode']).toBe('dontAsk')
    // Both pins ride the resume's desired→push path…
    await vi.waitFor(() => {
      const pushes = client.connected.flatMap((c) => c.agent.setConfigOptionCalls)
      expect(pushes).toContainEqual(expect.objectContaining({ configId: 'mode', value: 'dontAsk' }))
      expect(pushes).toContainEqual(expect.objectContaining({ configId: 'model', value: 'haiku' }))
    })
    // …without redefining the agent's own new-session defaults.
    expect(agentDefaults.defaults.get()['claude-code']).toBeUndefined()
    svc.dispose()
  })

  it('resetting to inherit reloads back to the full wire list and clears the pin', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')
    const sid = s.sessionIdOnAgent.get()!

    // Narrow first so the reset back to inherit is itself a divergence.
    svc.setSessionMcpServers(s.id, ['fs'])
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
    })
    expect(client.connected[1]!.agent.loadSessionCalls[0]!.mcpServers.map((m) => m.name)).toEqual([
      'fs',
    ])

    svc.setSessionMcpServers(sid, null)

    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(3)
      expect(client.connected[2]!.agent.loadSessionCalls).toHaveLength(1)
    })
    const loadParams = client.connected[2]!.agent.loadSessionCalls[0]!
    expect(loadParams.mcpServers.map((m) => m.name)).toEqual(['fs', 'docs'])
    expect(history.get(sid)?.mcpServerNames).toBeUndefined()
    expect(svc.getById(sid)?.mcpServerSelection.get()).toBeNull()
    svc.dispose()
  })

  it('applies the history pin to session/load on resume', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    const sid = s.sessionIdOnAgent.get()!
    history.setHistoryMcpServerNames(sid, ['fs'])
    history.setHistoryHasMessages(sid)
    await svc.closeSession(sid)

    const resumed = await svc.resumeSession(sid)
    expect(resumed.mcpServerSelection.get()).toEqual(['fs'])
    const loadParams = client.connected[1]!.agent.loadSessionCalls[0]!
    expect(loadParams.mcpServers.map((m) => m.name)).toEqual(['fs'])
    svc.dispose()
  })

  it('does not reload when the selection still matches the attach snapshot', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')
    const sid = s.sessionIdOnAgent.get()!

    // Narrow to ['fs']: one reload, after which the attach snapshot IS ['fs'].
    svc.setSessionMcpServers(s.id, ['fs'])
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
    })
    expect(svc.getById(sid)?.status.get()).toBe('idle')

    // Re-assert the same pin: it already matches the attach snapshot, so no
    // second reload may be scheduled.
    svc.setSessionMcpServers(sid, ['fs'])
    await new Promise((r) => setTimeout(r, 0))
    expect(client.connected).toHaveLength(2)
    expect(svc.getById(sid)?.status.get()).toBe('idle')
    svc.dispose()
  })

  it('pins a dormant session and applies the pin through the wake reconnect', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc, history } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')
    const sid = s.sessionIdOnAgent.get()!

    client.connected[0]!.disposeLease()
    await vi.waitFor(() => {
      expect(s.status.get()).toBe('closed')
    })
    expect(s.isDormant.get()).toBe(true)

    svc.setSessionMcpServers(s.id, ['fs'])

    // The pin lands locally and on the history row immediately.
    expect(s.mcpServerSelection.get()).toEqual(['fs'])
    expect(history.get(sid)?.mcpServerNames).toEqual(['fs'])

    // The wake reconnect resumes the agent-side session with the pin baked in.
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.resumeSessionCalls).toHaveLength(1)
    })
    const resumeParams = client.connected[1]!.agent.resumeSessionCalls[0]!
    expect(resumeParams.sessionId).toBe(sid)
    expect(resumeParams.mcpServers?.map((m) => m.name)).toEqual(['fs'])

    // The drift autorun races the wake's attach-snapshot update (it fires on
    // the idle flip inside reattachConnection, before _mcpSelectionAtAttach is
    // re-keyed), so a seamless reload follows the wake and re-applies the pin
    // through a fresh session/load — the session object is swapped, but the
    // user-visible session keeps its durable id, pin and live status.
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(3)
      expect(client.connected[2]!.agent.loadSessionCalls).toHaveLength(1)
    })
    const loadParams = client.connected[2]!.agent.loadSessionCalls[0]!
    expect(loadParams.sessionId).toBe(sid)
    expect(loadParams.mcpServers.map((m) => m.name)).toEqual(['fs'])

    const live = svc.getById(sid)
    expect(live?.status.get()).toBe('idle')
    expect(live?.isDormant.get()).toBe(false)
    expect(live?.mcpServerSelection.get()).toEqual(['fs'])
    svc.dispose()
  })

  it('a session pin does not leak into the next new session', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()

    // Narrow this session to ['fs'] — the pin is session-scoped only…
    svc.setSessionMcpServers(s.id, ['fs'])
    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
    })

    // …so the next new session still starts with the full non-disabled pool.
    const s2 = await svc.createSession()
    await s2.whenConnected()
    const params = client.connected[2]!.agent.newSessionCalls[0]!
    expect(params.mcpServers.map((m) => m.name)).toEqual(['fs', 'docs'])
    svc.dispose()
  })

  it('a workspace enablement override wins over the global one for new sessions', async () => {
    const client = new FakeAcpClientService()
    const config = new ConfigurationService()
    await config.update(
      'acp.mcpServers',
      {
        fs: { command: 'node', args: [] },
        docs: { command: 'node', args: [] },
      },
      ConfigurationTarget.User,
    )
    const { svc, enablement } = makeService(client, config)
    // Global default: fs disabled. Workspace re-enables it and disables docs.
    await enablement.setEnabled('fs', false, StorageScope.GLOBAL)
    await enablement.setEnabled('fs', true, StorageScope.WORKSPACE)
    await enablement.setEnabled('docs', false, StorageScope.WORKSPACE)
    const s = await svc.createSession()
    await s.whenConnected()
    const params = client.connected[0]!.agent.newSessionCalls[0]!
    expect(params.mcpServers.map((m) => m.name)).toEqual(['fs'])
    // Settings stay untouched — enablement lives in storage, not in entries.
    expect(config.getLayerSnapshot(ConfigurationTarget.User)['acp.mcpServers']).toEqual({
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    svc.dispose()
  })

  it('carries the unsent prompt draft over the seamless reload', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    await s.sendPrompt('first turn')
    const sid = s.sessionIdOnAgent.get()!
    AcpPromptDraftCache.save(s.id, { text: 'half-typed follow-up', caret: 19 })

    svc.setSessionMcpServers(s.id, ['fs'])

    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      expect(client.connected[1]!.agent.loadSessionCalls).toHaveLength(1)
    })
    // The reload swapped the session object; the draft must be reachable under
    // the resumed session's id so the remounted prompt input restores it.
    const resumed = svc.getById(sid)!
    expect(AcpPromptDraftCache.load(resumed.id)?.text).toBe('half-typed follow-up')
    expect(AcpPromptDraftCache.load(s.id)).toBeUndefined()
    svc.dispose()
  })

  it('carries the unsent prompt draft to the replacement of an empty session', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const config = new ConfigurationService()
    await config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    const { svc } = makeService(client, config)
    const s = await svc.createSession()
    await s.whenConnected()
    AcpPromptDraftCache.save(s.id, { text: 'half-typed first message' })

    svc.setSessionMcpServers(s.id, ['fs'])

    await vi.waitFor(() => {
      expect(client.connected).toHaveLength(2)
      const active = svc.activeSession.get()
      expect(active).toBeDefined()
      expect(active!.status.get()).toBe('idle')
    })
    const active = svc.activeSession.get()!
    expect(active.id).not.toBe(s.id)
    expect(AcpPromptDraftCache.load(active.id)?.text).toBe('half-typed first message')
    expect(AcpPromptDraftCache.load(s.id)).toBeUndefined()
    svc.dispose()
  })
})

class FixedTitleService implements IAcpSessionTitleService {
  declare readonly _serviceBrand: undefined
  constructor(private readonly _title: string) {}
  generateTitle(): Promise<string | undefined> {
    return Promise.resolve(this._title)
  }
  generateConversationTitle(): Promise<{ kind: 'title'; title: string }> {
    return Promise.resolve({ kind: 'title', title: this._title })
  }
}

describe('AcpSessionService — AI session title push-back', () => {
  function makeServiceWithTitle(
    client: FakeAcpClientService,
    title: IAcpSessionTitleService,
  ): { svc: AcpSessionService; history: AcpSessionHistoryService } {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService() as ITelemetryService
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        title,
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history }
  }

  it('pushes the AI title to the agent and flags the history row', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Fix login bug'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('how do I fix the broken login page?')
      // _maybeGenerateTitle is fire-and-forget; let the microtasks drain.
      await new Promise((r) => setTimeout(r, 0))

      const agent = client.connected[0]!.agent
      const sid = session.sessionIdOnAgent.get()!
      expect(agent.extMethodCalls).toContainEqual({
        method: 'universe-editor/set_session_title',
        params: { sessionId: sid, title: 'Fix login bug' },
      })
      const entry = history.get(sid)
      expect(entry?.title).toBe('Fix login bug')
      expect(entry?.aiTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('does not push the first-prompt-derived title (only AI titles)', async () => {
    const client = new FakeAcpClientService()
    // Title service returns undefined → session keeps the first-prompt fallback.
    const { svc } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('just a first prompt')
      await new Promise((r) => setTimeout(r, 0))

      const agent = client.connected[0]!.agent
      expect(agent.extMethodCalls).toHaveLength(0)
    } finally {
      svc.dispose()
    }
  })

  it('renameSession pushes the manual title, flags the row, and blocks AI regeneration', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Generated'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      const applied = svc.renameSession(session.id, '  My Custom  Name  ')
      expect(applied).toBe(true)
      // _pushTitleToAgent is fire-and-forget over the in-memory pair; drain it.
      await new Promise((r) => setTimeout(r, 0))

      const agent = client.connected[0]!.agent
      expect(agent.extMethodCalls).toContainEqual({
        method: 'universe-editor/set_session_title',
        params: { sessionId: sid, title: 'My Custom Name' },
      })
      expect(history.get(sid)?.title).toBe('My Custom Name')
      expect(history.get(sid)?.manualTitle).toBe(true)

      // A first prompt afterwards must NOT let the AI title overwrite the manual one.
      await session.sendPrompt('do the thing')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).toBe('My Custom Name')
    } finally {
      svc.dispose()
    }
  })

  it('renameSession rejects blank titles', async () => {
    const client = new FakeAcpClientService()
    const { svc } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      expect(svc.renameSession(session.id, '   ')).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('renameSession writes the manual title on a dormant session without waking it', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('first turn')
      const sid = session.sessionIdOnAgent.get()!
      client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(session.status.get()).toBe('closed')
      })
      expect(session.isDormant.get()).toBe(true)

      expect(svc.renameSession(session.id, '  Manual  Name  ')).toBe(true)

      expect(history.get(sid)?.title).toBe('Manual Name')
      expect(history.get(sid)?.manualTitle).toBe(true)
      // The dead lease must not get the title RPC, and nothing spawns just to
      // record a title — the buffered value rides the next natural wake.
      expect(client.connected[0]!.agent.extMethodCalls).toEqual([])
      expect(client.connected).toHaveLength(1)
      expect(session.isDormant.get()).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('session_info_update does not clobber an AI-flagged title', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Fix login bug'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('how do I fix the broken login page?')
      await new Promise((r) => setTimeout(r, 0))
      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.aiTitle).toBe(true)

      // The agent reports its SDK summary (the raw first prompt) at turn end —
      // e.g. after /compact reset it. The AI title must survive.
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'session_info_update',
          title: 'how do I fix the broken login page?',
          updatedAt: new Date().toISOString(),
        },
      })
      expect(history.get(sid)?.title).toBe('Fix login bug')
    } finally {
      svc.dispose()
    }
  })

  it('adopts the title the agent reports after an input /rename', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Fix login bug'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('how do I fix the broken login page?')
      await new Promise((r) => setTimeout(r, 0))
      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.aiTitle).toBe(true)

      // The CLI's built-in /rename writes a custom title; the fork reports it
      // back at turn end. A name the user typed outranks the generated AI title.
      await session.sendPrompt('/rename 统一host')
      await new Promise((r) => setTimeout(r, 0))
      const updatedAt = Date.now() + 60_000
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'session_info_update',
          title: '统一host',
          updatedAt: new Date(updatedAt).toISOString(),
        },
      })

      expect(history.get(sid)?.title).toBe('统一host')
      expect(history.get(sid)?.manualTitle).toBe(true)
      expect(history.get(sid)?.lastUsedAt).toBe(updatedAt)
      // The agent already persisted the name itself; pushing it back would only
      // append a duplicate custom-title record.
      const agent = client.connected[0]!.agent
      expect(
        agent.extMethodCalls.filter(
          (call) =>
            call.method === 'universe-editor/set_session_title' &&
            (call.params as { title?: string }).title === '统一host',
        ),
      ).toHaveLength(0)

      // A later prompt must not let the AI title overwrite the user's rename.
      await session.sendPrompt('continue')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).toBe('统一host')
    } finally {
      svc.dispose()
    }
  })

  it('does not derive/generate a title from a /rename prompt', async () => {
    const client = new FakeAcpClientService()
    let titleCalls = 0
    const titleService: IAcpSessionTitleService = {
      _serviceBrand: undefined,
      generateTitle: () => {
        titleCalls += 1
        return Promise.resolve('AI Title')
      },
      generateConversationTitle: () => Promise.resolve({ kind: 'failed' as const }),
    }
    const { svc, history } = makeServiceWithTitle(client, titleService)
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!
      const placeholder = history.get(sid)?.title

      await session.sendPrompt('/rename Manual Name')
      await new Promise((r) => setTimeout(r, 0))

      expect(titleCalls).toBe(0)
      expect(history.get(sid)?.derivedTitle).not.toBe(true)
      expect(history.get(sid)?.firstPrompt).toBeUndefined()
      expect(history.get(sid)?.title).toBe(placeholder)
    } finally {
      svc.dispose()
    }
  })

  it('treats /name as the rename alias', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('/name Alias Name')
      await new Promise((r) => setTimeout(r, 0))
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', title: 'Alias Name' },
      })

      expect(history.get(sid)?.title).toBe('Alias Name')
      expect(history.get(sid)?.manualTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('adopts a CLI-generated title for a bare /rename', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('/rename')
      await new Promise((r) => setTimeout(r, 0))
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', title: 'Auto Generated' },
      })

      expect(history.get(sid)?.title).toBe('Auto Generated')
      expect(history.get(sid)?.manualTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('keeps a pending /rename when the agent reports an unrelated title', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('first real prompt')
      await new Promise((r) => setTimeout(r, 0))
      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.title).toBe('AI Title')

      await session.sendPrompt('/rename Expected Name')
      await new Promise((r) => setTimeout(r, 0))
      const sink = client.connected[0]!.sink
      sink.onSessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', title: 'Something Else' },
      })
      expect(history.get(sid)?.title).toBe('AI Title')
      expect(history.get(sid)?.manualTitle).not.toBe(true)

      // The pending rename survives the unrelated report and still lands.
      sink.onSessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', title: 'Expected Name' },
      })
      expect(history.get(sid)?.title).toBe('Expected Name')
      expect(history.get(sid)?.manualTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('does not let an in-flight AI title overwrite a manual rename', async () => {
    const client = new FakeAcpClientService()
    let resolveTitle!: (title: string | undefined) => void
    const deferred: IAcpSessionTitleService = {
      _serviceBrand: undefined,
      generateTitle: () =>
        new Promise<string | undefined>((resolve) => {
          resolveTitle = resolve
        }),
      generateConversationTitle: () => Promise.resolve({ kind: 'failed' as const }),
    }
    const { svc, history } = makeServiceWithTitle(client, deferred)
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!
      await session.sendPrompt('first prompt')
      await new Promise((r) => setTimeout(r, 0))

      svc.renameSession(session.id, 'Manual Name')
      await new Promise((r) => setTimeout(r, 0))
      resolveTitle('Late AI Title')
      await new Promise((r) => setTimeout(r, 0))

      expect(history.get(sid)?.title).toBe('Manual Name')
      expect(history.get(sid)?.manualTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('lets an explicit rename supersede a pending /rename report', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!
      await session.sendPrompt('/rename First Name')
      await new Promise((r) => setTimeout(r, 0))

      expect(svc.renameSession(session.id, 'Second Name')).toBe(true)
      await new Promise((r) => setTimeout(r, 0))
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: { sessionUpdate: 'session_info_update', title: 'First Name' },
      })

      expect(history.get(sid)?.title).toBe('Second Name')
    } finally {
      svc.dispose()
    }
  })

  it('does not spend title derivation/generation on a local built-in command prompt', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Real Task Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      // `/model opus` is handled locally by the agent — a throwaway turn. It
      // must not become the title, nor consume the one-shot AI generation.
      await session.sendPrompt('/model opus')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).not.toBe('/model opus')
      expect(history.get(sid)?.aiTitle).not.toBe(true)

      // The first real prompt derives + generates as if it were the first.
      await session.sendPrompt('fix the flaky scroll test')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).toBe('Real Task Title')
      expect(history.get(sid)?.aiTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('retries AI title generation on the next prompt when the first attempt yields nothing', async () => {
    const client = new FakeAcpClientService()
    let calls = 0
    const flaky: IAcpSessionTitleService = {
      _serviceBrand: undefined,
      generateTitle: () => Promise.resolve(++calls === 1 ? undefined : 'Retry Title'),
      generateConversationTitle: () => Promise.resolve({ kind: 'failed' as const }),
    }
    const { svc, history } = makeServiceWithTitle(client, flaky)
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('first prompt')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.aiTitle).not.toBe(true)

      await session.sendPrompt('second prompt')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).toBe('Retry Title')
      expect(history.get(sid)?.aiTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('forkSideTask resumes the child with the title service and AI-generates its title', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-ai' },
    })
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Scroll Logic Q&A'))
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })
      // The quote-label placeholder must be replaced by the AI title once the
      // first real turn lands — and the generation reads the question, not the
      // leading quote block.
      await side.sendPrompt('> quoted text\n\nhow does the scroll compensation work?')
      await new Promise((r) => setTimeout(r, 0))

      const entry = history.get('agent-side-ai')
      expect(entry?.title).toBe('Scroll Logic Q&A')
      expect(entry?.aiTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('feeds the side-task quote as context to the title generation', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-ctx' },
    })
    let seen: Parameters<IAcpSessionTitleService['generateTitle']>[2] | undefined
    const recording: IAcpSessionTitleService = {
      _serviceBrand: undefined,
      generateTitle: (_user, _agent, options) => {
        seen = options
        return Promise.resolve('Side Title')
      },
      generateConversationTitle: () => Promise.resolve({ kind: 'failed' as const }),
    }
    const { svc } = makeServiceWithTitle(client, recording)
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      await new Promise((r) => setTimeout(r, 0))
      // A regular session has no quote — the context must stay empty.
      expect(seen?.context?.quotedText).toBeUndefined()

      const side = await svc.forkSideTask(s.id, { text: 'const x = scrollTop', label: 'quote' })
      await side.sendPrompt('why does this jump?')
      await new Promise((r) => setTimeout(r, 0))
      expect(seen?.context?.quotedText).toBe('const x = scrollTop')
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — first-prompt-derived title protection', () => {
  function makeServiceWithTitle(
    client: FakeAcpClientService,
    title: IAcpSessionTitleService,
  ): { svc: AcpSessionService; history: AcpSessionHistoryService } {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService() as ITelemetryService
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        title,
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history }
  }

  function reportTitle(client: FakeAcpClientService, sid: string, title: string): void {
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: sid,
      update: {
        sessionUpdate: 'session_info_update',
        title,
        updatedAt: new Date().toISOString(),
      },
    })
  }

  it('keeps the derived title when the agent reports each new prompt as the summary', async () => {
    const client = new FakeAcpClientService()
    // No session-title model configured → generateTitle always yields undefined.
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('first message about login')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.title).toBe('first message about login')
      expect(history.get(sid)?.derivedTitle).toBe(true)

      // Turn 1 ends: the SDK summary falls back to lastPrompt.
      reportTitle(client, sid, 'first message about login')
      expect(history.get(sid)?.title).toBe('first message about login')

      await session.sendPrompt('second completely different message')
      await new Promise((r) => setTimeout(r, 0))
      // Turn 2 ends: lastPrompt is now the second prompt. The title must not follow it.
      reportTitle(client, sid, 'second completely different message')
      expect(history.get(sid)?.title).toBe('first message about login')
    } finally {
      svc.dispose()
    }
  })

  it('drops a truncated prompt echo but still applies updatedAt', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      const long = `refactor ${'the scroll compensation logic '.repeat(20)}`
      await session.sendPrompt(long)
      await new Promise((r) => setTimeout(r, 0))
      const derived = history.get(sid)?.title
      const before = history.get(sid)!.lastUsedAt

      const stamp = new Date(before + 60_000).toISOString()
      client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'session_info_update',
          title: `${long.replace(/\s+/g, ' ').trim().slice(0, 255)}…`,
          updatedAt: stamp,
        },
      })
      expect(history.get(sid)?.title).toBe(derived)
      expect(history.get(sid)?.lastUsedAt).toBe(Date.parse(stamp))
    } finally {
      svc.dispose()
    }
  })

  it('still applies a genuine agent title that is not a prompt echo', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      // No prompt sent yet → no derived title, no protection flag. The SDK's own
      // background aiTitle must still land.
      reportTitle(client, sid, 'Refactor auth module')
      expect(history.get(sid)?.title).toBe('Refactor auth module')
    } finally {
      svc.dispose()
    }
  })

  it('flags the derived title without pushing it to the agent', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      await session.sendPrompt('just a first prompt')
      await new Promise((r) => setTimeout(r, 0))

      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.derivedTitle).toBe(true)
      expect(client.connected[0]!.agent.extMethodCalls).toHaveLength(0)
    } finally {
      svc.dispose()
    }
  })

  it('applies the buffered derived title and flag once the connection attaches', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      // Prompt before the handshake completes — title/flag are buffered.
      const sent = session.sendPrompt('queued first prompt')
      const queuedUser = session.messages.get().find((m) => m.role === 'user')
      expect(queuedUser?.messageId).toBeDefined()
      expect(session.queuedPromptMessageIds?.get().has(queuedUser!.messageId!)).toBe(true)
      await session.whenConnected()
      await sent
      expect(session.queuedPromptMessageIds?.get().size).toBe(0)
      await new Promise((r) => setTimeout(r, 0))

      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.title).toBe('queued first prompt')
      expect(history.get(sid)?.derivedTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('lets the AI title overwrite the derived one', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('Fix Login Bug'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('how do I fix the broken login page?')
      await new Promise((r) => setTimeout(r, 0))
      const entry = history.get(sid)
      expect(entry?.title).toBe('Fix Login Bug')
      expect(entry?.aiTitle).toBe(true)
      expect(entry?.derivedTitle).toBe(true)
    } finally {
      svc.dispose()
    }
  })

  it('flags the side-task derived title without pushing it', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-side-derived' },
    })
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')

      const side = await svc.forkSideTask(s.id, { text: 'quoted text', label: 'quote summary' })
      await side.sendPrompt('> quoted text\n\nhow does the scroll compensation work?')
      await new Promise((r) => setTimeout(r, 0))

      const entry = history.get('agent-side-derived')
      expect(entry?.derivedTitle).toBe(true)
      expect(entry?.title).toBe('how does the scroll compensati')
      expect(
        client.connected.some((c) =>
          c.agent.extMethodCalls.some((m) => m.method === 'universe-editor/set_session_title'),
        ),
      ).toBe(false)
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — first prompt history mirror', () => {
  function makeServiceWithTitle(
    client: FakeAcpClientService,
    title: IAcpSessionTitleService,
  ): { svc: AcpSessionService; history: AcpSessionHistoryService } {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService() as ITelemetryService
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        title,
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history }
  }

  it('records the full first prompt and keeps it across later prompts and an AI title', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new FixedTitleService('AI Title'))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('multi-line first prompt\nsecond line of it')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.firstPrompt).toBe('multi-line first prompt\nsecond line of it')
      // The AI title replaced the derived one — the firstPrompt mirror must stand.
      expect(history.get(sid)?.title).toBe('AI Title')

      await session.sendPrompt('a later prompt')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.firstPrompt).toBe('multi-line first prompt\nsecond line of it')
    } finally {
      svc.dispose()
    }
  })

  it('records a first prompt sent while the session is still connecting', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      // Sent before attach: the history row does not exist yet, so the record
      // must be buffered and re-applied once the connection lands.
      await session.sendPrompt('queued while connecting')
      await session.whenConnected()
      await new Promise((r) => setTimeout(r, 0))

      const sid = session.sessionIdOnAgent.get()!
      expect(history.get(sid)?.firstPrompt).toBe('queued while connecting')
    } finally {
      svc.dispose()
    }
  })

  it('skips local built-in command prompts when recording the first prompt', async () => {
    const client = new FakeAcpClientService()
    const { svc, history } = makeServiceWithTitle(client, new StubSessionTitleService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!

      await session.sendPrompt('/model opus')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.firstPrompt).toBeUndefined()

      await session.sendPrompt('the real first prompt')
      await new Promise((r) => setTimeout(r, 0))
      expect(history.get(sid)?.firstPrompt).toBe('the real first prompt')
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — configOptions history snapshot', () => {
  // Codex's protocol ids: `model` + `reasoning_effort` (see vendor/codex-acp).
  const CODEX_CONFIG: readonly SessionConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gpt-5-codex',
      options: [{ value: 'gpt-5-codex', name: 'GPT-5 Codex' }],
    } as unknown as SessionConfigOption,
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'high' }],
    } as unknown as SessionConfigOption,
  ]

  function makeServiceWithHistory(client: FakeAcpClientService) {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    return { svc, history }
  }

  it('snapshots the default model + reasoning_effort (value AND label) into history on createSession', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { newSessionConfigOptions: CODEX_CONFIG },
    })
    const { svc, history } = makeServiceWithHistory(client)
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const sid = session.sessionIdOnAgent.get()!
      const entry = history.get(sid)
      expect(entry?.configOptions).toEqual({ model: 'gpt-5-codex', reasoning_effort: 'high' })
      expect(entry?.configLabels).toEqual({ model: 'GPT-5 Codex', reasoning_effort: 'high' })
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — stall watchdog', () => {
  const STALL_TIMEOUT_MS = 30_000

  function makeService(
    stallMs: number = STALL_TIMEOUT_MS,
    client: FakeAcpClientService = new FakeAcpClientService({ stubOptions: { promptHangs: true } }),
  ): AcpSessionService {
    const notifications = new StubNotificationService()
    const config: IConfigurationService = new ConfigurationService()
    void config.update('acp.turnStallTimeoutMs', stallMs, ConfigurationTarget.Memory)
    void config.update('acp.startupTimeoutMs', 5 * 60_000, ConfigurationTarget.Memory)
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      new NoopTelemetryService(),
      new StubPermissionHandler(),
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  async function makeRunningSession(): Promise<{ svc: AcpSessionService; session: AcpSession }> {
    const svc = makeService()
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    void session.sendPrompt('hi')
    // Let the prompt request land so the session flips to running.
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('running')
    return { svc, session }
  }

  function pendingElicitation(): AcpPendingElicitation {
    return {
      request: {},
      requestId: 'req-test',
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
    } as unknown as AcpPendingElicitation
  }

  function pendingPermission(): AcpPendingPermission {
    return {
      toolCallId: 'tc-1',
      title: 'run command',
      options: [{ optionId: 'allow', name: 'Allow' }],
      requestId: 'req-test',
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
      steerDraft: observableValue('steer:req-test', ''),
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('declares a silent running session stalled past the timeout', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 90_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('does not declare a stall right after a prompt dispatched following a long idle gap', async () => {
    // Regression: lastActivityAt used to advance only on inbound updates, so
    // the first prompt after a >stall-timeout idle gap was declared stalled on
    // the very next watchdog tick (silence measured from the PREVIOUS turn's
    // last update) and the shared agent process got killed mid-turn. Dispatch
    // now counts as activity, so silence is measured from the turn start.
    const stallMs = 90_000 // above the 60s watchdog tick so the first tick after dispatch is observable
    const svc = makeService(stallMs)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const stallSpy = vi.spyOn(session, 'handleStall')

    // Idle (no in-flight turn) far past the stall timeout — the watchdog skips
    // non-running sessions, so nothing fires.
    await vi.advanceTimersByTimeAsync(200_000)
    expect(stallSpy).not.toHaveBeenCalled()

    void session.sendPrompt('hi')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('running')

    // Next tick lands ~40s after the dispatch: well under the stall timeout,
    // no matter how long the session idled before it.
    await vi.advanceTimersByTimeAsync(45_000)
    expect(stallSpy).not.toHaveBeenCalled()

    // But a turn that then stays silent past the timeout still stalls.
    await vi.advanceTimersByTimeAsync(stallMs + 60_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('skips a session awaiting an elicitation answer', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    session.presentElicitation(pendingElicitation())
    await vi.advanceTimersByTimeAsync(3 * STALL_TIMEOUT_MS)
    expect(stallSpy).not.toHaveBeenCalled()
    expect(session.status.get()).toBe('running')
    svc.dispose()
  })

  it('skips a session awaiting a permission decision', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    session.presentPermission(pendingPermission())
    await vi.advanceTimersByTimeAsync(3 * STALL_TIMEOUT_MS)
    expect(stallSpy).not.toHaveBeenCalled()
    expect(session.status.get()).toBe('running')
    svc.dispose()
  })

  it('resumes watchdog coverage once the pending card settles', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    session.presentElicitation(pendingElicitation())
    await vi.advanceTimersByTimeAsync(3 * STALL_TIMEOUT_MS)
    expect(stallSpy).not.toHaveBeenCalled()
    session.pendingElicitation.set(undefined, undefined)
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 90_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('handleStall itself refuses while user input is pending (belt-and-braces)', async () => {
    const { svc, session } = await makeRunningSession()
    session.presentPermission(pendingPermission())
    session.handleStall()
    expect(session.status.get()).toBe('running')
    expect(session.isReconnecting).toBe(false)
    svc.dispose()
  })

  it('skips a session with a compaction in progress', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    session.applyCompaction('c-1', 'running')
    await vi.advanceTimersByTimeAsync(5 * STALL_TIMEOUT_MS)
    expect(stallSpy).not.toHaveBeenCalled()
    expect(session.status.get()).toBe('running')
    svc.dispose()
  })

  it('does not stall right after a long compaction settles', async () => {
    // Regression: compaction lifecycle travels via ext-notifications, which
    // used to never bump lastActivityAt. After a compaction longer than the
    // stall timeout settled, the silence was still measured from BEFORE the
    // compaction started, so the very next tick declared the turn wedged and
    // killed the agent mid-turn.
    const stallMs = 90_000 // above the 60s watchdog tick so tick alignment can't flake the assertions
    const svc = makeService(stallMs)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    void session.sendPrompt('hi')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('running')
    const stallSpy = vi.spyOn(session, 'handleStall')

    session.applyCompaction('c-1', 'running')
    // A compaction outliving the stall timeout is skipped while running…
    await vi.advanceTimersByTimeAsync(stallMs + 60_000)
    expect(stallSpy).not.toHaveBeenCalled()
    // …and its settle counts as activity, so the post-compaction turn gets a
    // fresh silence window instead of an instant stall.
    session.applyCompaction('c-1', 'success')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(stallSpy).not.toHaveBeenCalled()
    // But genuine post-compaction silence still stalls.
    await vi.advanceTimersByTimeAsync(stallMs + 60_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('handleStall itself refuses while a compaction is running (belt-and-braces)', async () => {
    const { svc, session } = await makeRunningSession()
    session.applyCompaction('c-1', 'running')
    session.handleStall()
    expect(session.status.get()).toBe('running')
    expect(session.isReconnecting).toBe(false)
    svc.dispose()
  })

  it('treats a liveness ping ext-notification as activity, with no timeline or output churn', async () => {
    // The codex fork's liveness probe keeps long silent turns (collab
    // sub-agent waits, output-less builds) alive. The ping CANNOT ride
    // session/update: the SDK zod-validates those params against the
    // SessionUpdate union before dispatch, so a private variant is rejected
    // and never reaches any handler (production bug). It travels as a custom
    // `_universe/liveness_ping` notification, which the SDK routes to the
    // client impl's extNotification hook — the channel exercised here. The
    // ping must refresh lastActivityAt while producing no visible output.
    const stallMs = 90_000 // above the 60s watchdog tick so tick alignment can't flake the assertions
    const svc = makeService(stallMs)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    void session.sendPrompt('hi')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('running')
    const stallSpy = vi.spyOn(session, 'handleStall')

    const agentSessionId = session.sessionIdOnAgent.get()
    if (agentSessionId === undefined) throw new Error('expected an attached session')
    const timelineBefore = session.timeline.get().length
    await vi.advanceTimersByTimeAsync(60_000)
    svc.onExtNotification('_universe/liveness_ping', { sessionId: agentSessionId })
    expect(session.timeline.get().length).toBe(timelineBefore)

    // The ping reset the silence window, so the next ticks see no stall…
    await vi.advanceTimersByTimeAsync(60_000)
    expect(stallSpy).not.toHaveBeenCalled()
    // …but genuine silence afterwards still stalls.
    await vi.advanceTimersByTimeAsync(stallMs + 60_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('routes a real-wire _universe/liveness_ping notification from agent to the stall watchdog', async () => {
    // End-to-end over the actual SDK dispatch: a custom-method notification
    // sent by AgentSideConnection.notify() must pass the SDK's validation and
    // land on the client impl's extNotification hook — unlike the old
    // session/update variant, which the SDK rejected with "Invalid params".
    const stallMs = 90_000
    const client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const svc = makeService(stallMs, client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    void session.sendPrompt('hi')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('running')
    const stallSpy = vi.spyOn(session, 'handleStall')

    const agentSessionId = session.sessionIdOnAgent.get()
    if (agentSessionId === undefined) throw new Error('expected an attached session')
    const agentConn = client.connected[0]?.agentConn
    if (!agentConn) throw new Error('expected a connected agent')
    await vi.advanceTimersByTimeAsync(60_000)
    await agentConn.notify('_universe/liveness_ping', { sessionId: agentSessionId })
    // Notifications have no response — flush the transform hops.
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(stallSpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(stallMs + 60_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('routes _universe/background_activity to the session, flipping autonomous turns to running', async () => {
    const svc = makeService()
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    expect(session.status.get()).toBe('idle')
    expect(session.backgroundTaskCount.get()).toBe(0)

    const agentSessionId = session.sessionIdOnAgent.get()
    if (agentSessionId === undefined) throw new Error('expected an attached session')
    svc.onExtNotification('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 2,
      autonomousTurn: false,
    })
    // Background tasks alone keep the core status idle — the display layer
    // folds them into 'background'.
    expect(session.status.get()).toBe('idle')
    expect(session.backgroundTaskCount.get()).toBe(2)

    // An autonomous follow-up turn occupies no prompt RPC yet must count as
    // running (its own segment starts here).
    svc.onExtNotification('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 1,
      autonomousTurn: true,
    })
    expect(session.status.get()).toBe('running')
    expect(session.runningStartedAt.get()).toBeTypeOf('number')

    svc.onExtNotification('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 0,
      autonomousTurn: false,
    })
    expect(session.status.get()).toBe('idle')
    expect(session.backgroundTaskCount.get()).toBe(0)
    expect(session.runningStartedAt.get()).toBeUndefined()
    expect(session.accumulatedRunningMs.get()).toBeGreaterThanOrEqual(0)
    svc.dispose()
  })

  it('routes a real-wire _universe/background_activity notification from agent to the session', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(STALL_TIMEOUT_MS, client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()

    const agentSessionId = session.sessionIdOnAgent.get()
    if (agentSessionId === undefined) throw new Error('expected an attached session')
    const agentConn = client.connected[0]?.agentConn
    if (!agentConn) throw new Error('expected a connected agent')
    await agentConn.notify('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 1,
      autonomousTurn: true,
    })
    // Notifications have no response — flush the transform hops.
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)

    expect(session.status.get()).toBe('running')
    expect(session.backgroundTaskCount.get()).toBe(1)
    svc.dispose()
  })

  it('ignores malformed _universe/background_activity payloads', async () => {
    const svc = makeService()
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()

    const agentSessionId = session.sessionIdOnAgent.get()
    if (agentSessionId === undefined) throw new Error('expected an attached session')
    svc.onExtNotification('_universe/background_activity', { sessionId: agentSessionId })
    svc.onExtNotification('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 'two',
      autonomousTurn: false,
    })
    svc.onExtNotification('_universe/background_activity', {
      sessionId: agentSessionId,
      backgroundTasks: 1,
    })
    svc.onExtNotification('_universe/background_activity', {
      backgroundTasks: 1,
      autonomousTurn: true,
    })
    expect(session.status.get()).toBe('idle')
    expect(session.backgroundTaskCount.get()).toBe(0)
    svc.dispose()
  })

  it('applyBackgroundActivity is a no-op once the session is closed', async () => {
    const svc = makeService()
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    await session.close()

    session.applyBackgroundActivity({ backgroundTasks: 3, autonomousTurn: true })
    expect(session.status.get()).toBe('closed')
    expect(session.backgroundTaskCount.get()).toBe(0)
    svc.dispose()
  })

  it('resets background activity when the connection is lost', async () => {
    const { svc, session } = await makeRunningSession()
    session.applyBackgroundActivity({ backgroundTasks: 2, autonomousTurn: true })
    expect(session.status.get()).toBe('running')
    expect(session.backgroundTaskCount.get()).toBe(2)

    session.handleStall()
    expect(session.isReconnecting).toBe(true)
    expect(session.backgroundTaskCount.get()).toBe(0)
    expect(session.autonomousTurnActive).toBe(false)
    svc.dispose()
  })

  it('watchdog skips a session running only on an autonomous turn', async () => {
    const stallMs = 90_000
    const svc = makeService(stallMs)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    session.applyBackgroundActivity({ backgroundTasks: 1, autonomousTurn: true })
    expect(session.status.get()).toBe('running')
    expect(session.autonomousTurnActive).toBe(true)
    const stallSpy = vi.spyOn(session, 'handleStall')

    // Far past the stall window with zero wire traffic — the watchdog must not
    // kill a turn that holds no prompt RPC to abort and resume.
    await vi.advanceTimersByTimeAsync(stallMs + 120_000)
    expect(stallSpy).not.toHaveBeenCalled()
    expect(session.isReconnecting).toBe(false)
    svc.dispose()
  })

  it('handleStall itself refuses an autonomous-only running session (belt-and-braces)', async () => {
    const svc = makeService()
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    session.applyBackgroundActivity({ backgroundTasks: 1, autonomousTurn: true })
    expect(session.status.get()).toBe('running')

    session.handleStall()
    expect(session.status.get()).toBe('running')
    expect(session.isReconnecting).toBe(false)
    svc.dispose()
  })

  it('declares a session stalled when its recovery state is a leftover retrying with no pending timer', async () => {
    const { svc, session } = await makeRunningSession()
    // A leftover `retrying` state with no armed timer: the retry loop already
    // unwound (or was torn down) while the prompt stays in flight, so the turn
    // must fall back to the stall watchdog rather than being exempted forever.
    session.recovery.set({
      phase: 'retrying',
      attempt: 2,
      maxAttempts: 3,
      reason: 'http_429',
      nextAttemptAt: Date.now() - 1000,
    })
    expect(session.recovery.hasPending).toBe(false)
    const stallSpy = vi.spyOn(session, 'handleStall')
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 90_000)
    expect(stallSpy).toHaveBeenCalled()
    svc.dispose()
  })

  it('does not declare a session stalled while a real backoff attempt is pending', async () => {
    const { svc, session } = await makeRunningSession()
    const stallSpy = vi.spyOn(session, 'handleStall')
    const sleep = session.recovery.sleep(300_000)
    expect(session.recovery.hasPending).toBe(true)
    try {
      await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 90_000)
      expect(stallSpy).not.toHaveBeenCalled()
    } finally {
      session.recovery.cancelPending()
      await sleep.catch(() => {})
      svc.dispose()
    }
  })
})

describe('AcpSessionService — idle process reaper', () => {
  const IDLE_MS = 30_000

  function makeService(
    idleMs: number = IDLE_MS,
    client: FakeAcpClientService = new FakeAcpClientService(),
  ): AcpSessionService {
    const notifications = new StubNotificationService()
    const config: IConfigurationService = new ConfigurationService()
    void config.update('acp.idleProcessTimeoutMs', idleMs, ConfigurationTarget.Memory)
    // One history instance shared by the service and the factory-held sessions,
    // like production DI — `setHistoryHasMessages` must land where the reaper
    // reads it.
    const history = makeHistory()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      new NoopTelemetryService(),
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        history,
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  /** A session that sent one prompt and settled back to idle (hasMessages: true). */
  async function makeIdleSession(svc: AcpSessionService, cwd = '/w'): Promise<AcpSession> {
    const session = await svc.createSession('fake', { cwd })
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    void session.sendPrompt('hi')
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('idle')
    return session
  }

  function pendingPermission(): AcpPendingPermission {
    return {
      toolCallId: 'tc-1',
      title: 'run command',
      options: [{ optionId: 'allow', name: 'Allow' }],
      requestId: 'req-test',
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
      steerDraft: observableValue('steer:req-test', ''),
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops a shared agent process once every session on it has been idle past the timeout — one kill per group', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const first = await makeIdleSession(svc)
    const second = await makeIdleSession(svc)
    expect(first.sessionIdOnAgent.get()).not.toBe(second.sessionIdOnAgent.get())
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(IDLE_MS + 60_000)
    expect(killSpy).toHaveBeenCalledTimes(1)
    expect(killSpy).toHaveBeenCalledWith('fake', '/w', undefined)
    svc.dispose()
  })

  it('does not reclaim a group while one of its sessions is running', async () => {
    const client = new FakeAcpClientService({ stubOptions: { promptControl: true } })
    const svc = makeService(IDLE_MS, client)
    const idle = await svc.createSession('fake', { cwd: '/w' })
    const busy = await svc.createSession('fake', { cwd: '/w' })
    if (!(idle instanceof AcpSession) || !(busy instanceof AcpSession)) {
      throw new Error('expected concrete AcpSession instances')
    }
    await idle.whenConnected()
    await busy.whenConnected()
    void idle.sendPrompt('settles')
    void busy.sendPrompt('hangs')
    await vi.advanceTimersByTimeAsync(10)
    client.connected[0]!.agent.promptDeferreds[0]!.resolve()
    await vi.advanceTimersByTimeAsync(10)
    expect(idle.status.get()).toBe('idle')
    expect(busy.status.get()).toBe('running')
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(3 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('does not reclaim while a permission decision is pending', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const session = await makeIdleSession(svc)
    session.presentPermission(pendingPermission())
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(3 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('does not reclaim while background tasks are still running', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const session = await makeIdleSession(svc)
    // Background tasks outlive the settled turn, so the session reads as idle —
    // killing the process would kill real work going on agent-side.
    session.applyBackgroundActivity({ backgroundTasks: 1, autonomousTurn: false })
    expect(session.status.get()).toBe('idle')
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(3 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('never reclaims when the timeout is disabled (0)', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(0, client)
    await makeIdleSession(svc)
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(10 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('does not reclaim an all-closed group (left to the pool grace eviction)', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const session = await makeIdleSession(svc)
    await session.close()
    expect(session.status.get()).toBe('closed')
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(3 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('does not reclaim a session that never sent a message (nothing to resume against)', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const session = await svc.createSession('fake', { cwd: '/w' })
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    expect(session.status.get()).toBe('idle')
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(3 * IDLE_MS + 60_000)
    expect(killSpy).not.toHaveBeenCalled()
    svc.dispose()
  })

  it('does not reclaim before the timeout elapses', async () => {
    const idleMs = 90_000 // above the 60s watchdog tick so tick alignment can't flake the assertions
    const client = new FakeAcpClientService()
    const svc = makeService(idleMs, client)
    await makeIdleSession(svc)
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    // One tick while still inside the idle window.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(killSpy).not.toHaveBeenCalled()

    // The first tick past the window reaps the connection.
    await vi.advanceTimersByTimeAsync(idleMs)
    expect(killSpy).toHaveBeenCalledTimes(1)
    svc.dispose()
  })

  it('does not re-reclaim a woken session on the next tick — the wake counts as activity', async () => {
    const idleMs = 90_000 // above the 60s watchdog tick so tick alignment can't flake the assertions
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const svc = makeService(idleMs, client)
    const session = await makeIdleSession(svc)
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    // Past the idle window: the reaper stops the process.
    await vi.advanceTimersByTimeAsync(idleMs + 60_000)
    expect(killSpy).toHaveBeenCalledTimes(1)

    // The fake kill is a no-op; the real one aborts the connection — simulate
    // the death by disposing the lease so the session seals dormant.
    client.connected[0]!.disposeLease()
    await vi.advanceTimersByTimeAsync(10)
    expect(session.status.get()).toBe('closed')
    expect(session.isDormant.get()).toBe(true)

    const wake = session.ensureAwake()
    await vi.advanceTimersByTimeAsync(10)
    expect(await wake).toBe('ready')
    expect(session.status.get()).toBe('idle')

    // The next tick lands ~60s after the wake — well inside the 90s idle
    // window, so the woken session gets the full grace period instead of being
    // reclaimed again the moment the user opened it.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(killSpy).toHaveBeenCalledTimes(1)

    // One more tick: idle time since the wake has now passed the window, so
    // the session is reclaimed again as usual. (In production that kill seals
    // the group and later ticks skip it as all-closed; the fake kill is a
    // no-op, so we stop right after the re-reclaim tick.)
    await vi.advanceTimersByTimeAsync(90_000)
    expect(killSpy).toHaveBeenCalledTimes(2)
    svc.dispose()
  })

  it('reclaims a session whose recovery exhausted (terminal, no pending attempt)', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(IDLE_MS, client)
    const session = await makeIdleSession(svc)
    // A fatal/quota/auth termination exhausts the retry tier: the recovery state
    // is terminal (no timer, no in-flight attempt), so it must not block reclaim.
    session.recovery.set({ phase: 'exhausted', attempt: 2, maxAttempts: 3, reason: 'fatal' })
    session.status.set('errored', undefined)
    const killSpy = vi.spyOn(client, 'killConnectionFor')

    await vi.advanceTimersByTimeAsync(IDLE_MS + 60_000)
    expect(killSpy).toHaveBeenCalledWith('fake', '/w', undefined)
    svc.dispose()
  })
})

describe('AcpSessionService builtin agent skills injection', () => {
  const SKILLS_ROOT = '/app/resources/agent-skills'

  function makeService(
    client: FakeAcpClientService,
    envSnapshot: IEnvironmentSnapshotService = stubEnvSnapshotService(),
  ) {
    const history = makeHistory()
    const notification = new StubNotificationService()
    const telemetry = new NoopTelemetryService()
    const agentDefaults = makeAgentDefaults()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      envSnapshot,
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  it('seeds session/new with the builtin skills root as an additionalDirectories entry', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubEnvSnapshotService(SKILLS_ROOT))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      expect(client.connected[0]!.agent.newSessionCalls[0]!.additionalDirectories).toEqual([
        SKILLS_ROOT,
      ])
    } finally {
      svc.dispose()
    }
  })

  it('does not inject the skills root into remote-authority sessions', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubEnvSnapshotService(SKILLS_ROOT))
    try {
      const session = await svc.createSession(undefined, { cwd: '/w', authority: 'ssh-remote+box' })
      await session.whenConnected()
      expect(client.connected[0]!.agent.newSessionCalls[0]!.additionalDirectories).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('still advertises caller-supplied roots to remote-authority sessions', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubEnvSnapshotService(SKILLS_ROOT))
    try {
      const runDir = '/home/user/triggers/runs/run-1'
      const session = await svc.createSession(undefined, {
        cwd: '/w',
        authority: 'ssh-remote+box',
        additionalDirectories: [runDir],
      })
      await session.whenConnected()
      expect(client.connected[0]!.agent.newSessionCalls[0]!.additionalDirectories).toEqual([runDir])
    } finally {
      svc.dispose()
    }
  })

  it('omits additionalDirectories when the snapshot has no skills root', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubEnvSnapshotService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      expect(client.connected[0]!.agent.newSessionCalls[0]!.additionalDirectories).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService extra model candidates injection', () => {
  const EXTRA_MODELS = ['gw/one', 'gw/two']

  function makeService(
    client: FakeAcpClientService,
    candidates: IAcpModelCandidateService,
    notification: StubNotificationService = new StubNotificationService(),
    history: AcpSessionHistoryService = makeHistory(),
  ): AcpSessionService {
    const telemetry = new NoopTelemetryService()
    const agentDefaults = makeAgentDefaults()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notification, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      candidates,
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  it('stamps the extra model candidates onto session/new _meta', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubAcpModelCandidateService({ models: EXTRA_MODELS }))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      expect(meta?.extraModels).toEqual(EXTRA_MODELS)
      expect(meta?.claudeCode).toEqual({
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      })
    } finally {
      svc.dispose()
    }
  })

  it('omits the extraModels key from session/new _meta when there are no candidates', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubAcpModelCandidateService())
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      expect(meta).toBeDefined()
      expect(meta).not.toHaveProperty('extraModels')
    } finally {
      svc.dispose()
    }
  })

  it('stamps the extra model effort levels onto session/new _meta', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        effortLevels: { 'gw/one': ['low', 'high'], 'gw/two': ['low', 'medium', 'high'] },
      }),
    )
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      expect(meta?.extraModelEffort).toEqual([
        { id: 'gw/one', effortLevels: ['low', 'high'] },
        { id: 'gw/two', effortLevels: ['low', 'medium', 'high'] },
      ])
    } finally {
      svc.dispose()
    }
  })

  it('omits the extraModelEffort key from session/new _meta when no candidate declares effort levels', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubAcpModelCandidateService({ models: EXTRA_MODELS }))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      expect(meta).not.toHaveProperty('extraModelEffort')
    } finally {
      svc.dispose()
    }
  })

  it('stamps the extra model effort levels onto session/load _meta', async () => {
    const client = new FakeAcpClientService({ stubOptions: { loadSession: true } })
    const history = makeHistory()
    history.add({
      agentId: 'claude-code',
      sessionIdOnAgent: 'agent-load-effort',
      title: 'resume me',
      hasMessages: true,
    })
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        effortLevels: { 'gw/one': ['low', 'high'] },
      }),
      new StubNotificationService(),
      history,
    )
    try {
      await svc.resumeSession('agent-load-effort')
      const meta = client.connected[0]!.agent.loadSessionCalls[0]!._meta
      expect(meta).toMatchObject({
        extraModelEffort: [{ id: 'gw/one', effortLevels: ['low', 'high'] }],
      })
    } finally {
      svc.dispose()
    }
  })

  it('stamps the extra model effort levels onto session/fork _meta', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-fork-effort' },
    })
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        effortLevels: { 'gw/one': ['low', 'high'], 'gw/two': ['low', 'medium', 'high'] },
      }),
    )
    try {
      const s = await svc.createSession('claude-code')
      await s.whenConnected()
      await s.sendPrompt('first turn')
      const messageId = s.messages.get().find((m) => m.role === 'user')?.messageId
      await svc.forkSession(s.id, messageId)
      const forkAgent = client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(forkAgent.agent.forkCalls[0]?._meta).toMatchObject({
        extraModelEffort: [
          { id: 'gw/one', effortLevels: ['low', 'high'] },
          { id: 'gw/two', effortLevels: ['low', 'medium', 'high'] },
        ],
      })
    } finally {
      svc.dispose()
    }
  })

  it('still establishes the session when candidate resolution rejects', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client, stubAcpModelCandidateService({ reject: true }))
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      expect(session.sessionIdOnAgent.get()).toBe('agent-1')
      expect(client.connected[0]!.agent.newSessionCalls[0]!._meta).not.toHaveProperty('extraModels')
    } finally {
      svc.dispose()
    }
  })

  it('stamps the current pick context window onto session/new _meta', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        contextWindows: { 'gw/one': 128000, 'gw/two': 64000 },
        pick: 'gw/one',
      }),
    )
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      // The window comes from the explicit pick, never from candidates[0].
      expect(meta?.modelContextWindow).toBe(128000)
    } finally {
      svc.dispose()
    }
  })

  it('omits modelContextWindow when no candidate declares one', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS, pick: 'gw/one' }),
    )
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      expect(meta).not.toHaveProperty('modelContextWindow')
    } finally {
      svc.dispose()
    }
  })

  it('stamps a user-declared window onto session/new _meta when no candidate declares one', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        pick: 'gw/one',
        declaredWindows: { 'gw/one': 922000 },
      }),
    )
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      // The ChatGPT-login path: no provider candidate carries a window, so the
      // user's `models` declaration is the one that must reach the fork.
      expect(meta?.modelContextWindow).toBe(922000)
    } finally {
      svc.dispose()
    }
  })

  it('does not warn when the user declared the codex model window', async () => {
    const client = new FakeAcpClientService()
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        pick: 'gw/one',
        declaredWindows: { 'gw/one': 922000 },
      }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      expect(notification.captured.some((n) => n.message.includes('maxInputTokens'))).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('warns once when a codex model has no known context window', async () => {
    const client = new FakeAcpClientService()
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS, pick: 'gw/one' }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      await (await svc.createSession('codex')).whenConnected()
      const warnings = notification.captured.filter((n) => n.message.includes('gw/one'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]!.message).toContain('maxInputTokens')
    } finally {
      svc.dispose()
    }
  })

  it('does not warn when the codex model window is known, nor for other agents', async () => {
    const client = new FakeAcpClientService()
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        contextWindows: { 'gw/one': 128000 },
        pick: 'gw/one',
      }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      expect(notification.captured.some((n) => n.message.includes('maxInputTokens'))).toBe(false)
    } finally {
      svc.dispose()
    }

    const client2 = new FakeAcpClientService()
    const notification2 = new StubNotificationService()
    const svc2 = makeService(
      client2,
      stubAcpModelCandidateService({ models: EXTRA_MODELS }),
      notification2,
    )
    try {
      await (await svc2.createSession('claude-code')).whenConnected()
      expect(notification2.captured.some((n) => n.message.includes('maxInputTokens'))).toBe(false)
    } finally {
      svc2.dispose()
    }
  })

  it('never stamps a modelContextWindow when the config file names no pick', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({
        models: EXTRA_MODELS,
        contextWindows: { 'gw/one': 128000 },
      }),
    )
    try {
      const session = await svc.createSession()
      await session.whenConnected()
      const meta = client.connected[0]!.agent.newSessionCalls[0]!._meta
      // No pick means codex runs its own default; candidates[0] is just the
      // provider's first declared model. Injecting its 128000 would hand gw/one's
      // window to whatever the fork actually runs — the reported bug this guards.
      expect(meta).not.toHaveProperty('modelContextWindow')
    } finally {
      svc.dispose()
    }
  })

  it('does not warn for a codex session with no pick', async () => {
    const client = new FakeAcpClientService()
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      expect(notification.captured.some((n) => n.message.includes('maxInputTokens'))).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('does not warn when the fork reports the model is in its own catalogue', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { modelKnownInCatalog: true },
    })
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS, pick: 'gw/one' }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      expect(notification.captured.some((n) => n.message.includes('maxInputTokens'))).toBe(false)
    } finally {
      svc.dispose()
    }
  })

  it('still warns when the fork reports the model is not in its catalogue', async () => {
    const client = new FakeAcpClientService({
      stubOptions: { modelKnownInCatalog: false },
    })
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS, pick: 'gw/one' }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      const warnings = notification.captured.filter((n) => n.message.includes('gw/one'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]!.message).toContain('maxInputTokens')
    } finally {
      svc.dispose()
    }
  })

  it('warns on the editor judgement when the fork predates the field', async () => {
    const client = new FakeAcpClientService()
    const notification = new StubNotificationService()
    const svc = makeService(
      client,
      stubAcpModelCandidateService({ models: EXTRA_MODELS, pick: 'gw/one' }),
      notification,
    )
    try {
      await (await svc.createSession('codex')).whenConnected()
      const warnings = notification.captured.filter((n) => n.message.includes('gw/one'))
      expect(warnings).toHaveLength(1)
    } finally {
      svc.dispose()
    }
  })
})

describe('AcpSessionService — orphan tool-call sweep', () => {
  const SWEEP_GRACE_MS = 5_000

  function makeService(
    client: FakeAcpClientService = new FakeAcpClientService(),
  ): AcpSessionService {
    const notifications = new StubNotificationService()
    return new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      new ConfigurationService(),
      notifications,
      new NoopTelemetryService(),
      new StubPermissionHandler(),
      new StubLoggerService(),
      makeHistory(),
      new FakeStorage(),
      makeAgentDefaults(),
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        new NoopTelemetryService(),
        makeHistory(),
        makeAgentDefaults(),
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),

      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
  }

  /**
   * A session whose agent announced `tc-1` (pending) and then answered with
   * `end_turn` — the sweep timer is armed, the card is still spinning.
   */
  async function turnEndedWithPendingTool(
    client: FakeAcpClientService,
  ): Promise<{ svc: AcpSessionService; session: AcpSession; conn: ConnectedSession }> {
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })
    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await prompt
    return { svc, session, conn }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('settles a still-pending tool card as cancelled once the grace window elapses', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    expect(call?.durationMs).toBeTypeOf('number')

    const slot = session.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'tc-1')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected the tool-call slot')
    expect(slot.call.status).toBe('cancelled')
    svc.dispose()
  })

  it('seals a streaming message when the autonomous turn ends with no prompt in flight', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!

    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: true })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'autonomous output' },
      },
    })
    await vi.advanceTimersByTimeAsync(25)

    const streaming = session.timeline.get().find((it) => it.kind === 'message')
    if (streaming?.kind !== 'message') throw new Error('expected message')
    expect(streaming.message.streaming).toBe(true)
    expect(session.status.get()).toBe('running')

    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: false })

    const sealed = session.timeline.get().find((it) => it.kind === 'message')
    if (sealed?.kind !== 'message') throw new Error('expected message')
    expect(sealed.message.streaming).toBe(false)
    expect(session.status.get()).toBe('idle')
    svc.dispose()
  })

  it('settles the card when the autonomousTurn:false activity lands after the turn (real-world ordering)', async () => {
    // Production logs: the agent's `autonomousTurn:false` background-activity
    // notification arrives AFTER the session/prompt response. A synchronous
    // sweep at turn end would read the stale `autonomousTurn === true` and skip
    // forever — this test fails against that implementation, pinning the
    // deferred grace-window behaviour that fixes the bug.
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })
    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: true })

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await prompt
    // The late notification: the turn already ended, only now does the agent
    // report that no autonomous turn is active.
    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: false })

    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    expect(call?.durationMs).toBeTypeOf('number')
    svc.dispose()
  })

  it('keeps a card settled by a terminal update that arrives inside the grace window', async () => {
    const { svc, session, conn } = await turnEndedWithPendingTool(new FakeAcpClientService())
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
      },
    })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('completed')
    expect(call?.settleReason).toBeUndefined()
    expect(call?.durationMs).toBeTypeOf('number')
    svc.dispose()
  })

  it('leaves a card alone while background tasks are still running', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.applyBackgroundActivity({ backgroundTasks: 1, autonomousTurn: false })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })

  it('leaves a card alone while an autonomous turn is still active', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })
    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: true })

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await prompt
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })

  it('leaves a card alone during a history replay', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.beginHistoryReplay()
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    session.endHistoryReplay()
    svc.dispose()
  })

  it('leaves a card alone while a permission request is pending', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.presentPermission({
      toolCallId: 'tc-1',
      title: 'run command',
      options: [{ optionId: 'allow', name: 'Allow' }],
      requestId: 'req-test',
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
      steerDraft: observableValue('steer:req-test', ''),
    })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })

  it('settles a still-pending tool card as cancelled after cancelTurn', async () => {
    const client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })

    await session.cancelTurn()
    await prompt
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    expect(call?.durationMs).toBeTypeOf('number')
    svc.dispose()
  })

  it('settles nested sub-agent tool cards along with their parent', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-parent',
        title: 'Run agent',
        kind: 'other',
        status: 'pending',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-child',
        title: 'Read file',
        kind: 'read',
        status: 'pending',
        _meta: { claudeCode: { parentToolUseId: 'tc-parent' } },
      },
    })

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await prompt
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const slot = session.timeline
      .get()
      .find((it) => it.kind === 'toolCall' && it.id === 'tc-parent')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected the parent tool-call slot')
    expect(slot.call.status).toBe('cancelled')
    expect(slot.call.settleReason).toBe(orphanToolCallNotice())
    expect(slot.call.durationMs).toBeTypeOf('number')

    // Child cards carry no startedAt (only top-level cards are timed), so they
    // flip status alone — asserting durationMs here would be wrong.
    const child = slot.call.children?.[0]
    expect(child?.kind).toBe('toolCall')
    if (child?.kind !== 'toolCall') throw new Error('expected the nested tool call')
    expect(child.call.status).toBe('cancelled')
    expect(child.call.settleReason).toBe(orphanToolCallNotice())
    expect(child.call.durationMs).toBeUndefined()
    svc.dispose()
  })

  it('close right after the turn cancels the pending sweep (no timer fires on a dead session)', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    await session.close()
    expect(session.timeline.get()).toEqual([])

    // The sweep timer was cancelled with the session — advancing past the grace
    // window must neither settle anything nor throw on the disposed session.
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    expect(session.timeline.get()).toEqual([])
    expect(session.toolCalls.get()).toEqual([])
    svc.dispose()
  })

  it('skips the sweep while a follow-up prompt is in flight', async () => {
    const client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await session.cancelTurn()
    await prompt

    // A new prompt lands 3s into the grace window and is still hanging when
    // the timer fires — its card is live work, not an orphan.
    await vi.advanceTimersByTimeAsync(3000)
    const followUp = session.sendPrompt('keep going')
    await vi.advanceTimersByTimeAsync(10)

    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()

    await session.cancelTurn()
    await followUp
    svc.dispose()
  })

  it('leaves a card alone while an elicitation request is pending', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.presentElicitation({
      request: {
        mode: 'form',
        message: 'Pick a language',
        requestedSchema: { type: 'object', properties: { lang: { type: 'string' } }, required: [] },
        sessionId: 'agent-1',
      },
      requestId: 'req-test',
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
    })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })

  it('keeps a completed parent card while sweeping its unsettled sub-agent card', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-parent',
        title: 'Run agent',
        kind: 'other',
        status: 'pending',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-child',
        title: 'Read file',
        kind: 'read',
        status: 'pending',
        _meta: { claudeCode: { parentToolUseId: 'tc-parent' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-parent',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
      },
    })

    const prompt = session.sendPrompt('do the thing')
    await vi.advanceTimersByTimeAsync(10)
    await prompt
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const slot = session.timeline
      .get()
      .find((it) => it.kind === 'toolCall' && it.id === 'tc-parent')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected the parent tool-call slot')
    expect(slot.call.status).toBe('completed')
    expect(slot.call.settleReason).toBeUndefined()

    const child = slot.call.children?.[0]
    expect(child?.kind).toBe('toolCall')
    if (child?.kind !== 'toolCall') throw new Error('expected the nested tool call')
    expect(child.call.status).toBe('cancelled')
    expect(child.call.settleReason).toBe(orphanToolCallNotice())
    svc.dispose()
  })

  it('drops settleReason when a real terminal update arrives after the sweep', async () => {
    const { svc, session, conn } = await turnEndedWithPendingTool(new FakeAcpClientService())
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    expect(session.toolCalls.get()[0]?.status).toBe('cancelled')

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
      },
    })

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('completed')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })

  it('keeps the cancelled notice when a meta-only restamp lands after the sweep', async () => {
    const { svc, session, conn } = await turnEndedWithPendingTool(new FakeAcpClientService())
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    expect(session.toolCalls.get()[0]?.status).toBe('cancelled')

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        _meta: { '_universe/subagentStats': { inputTokens: 123, outputTokens: 45 } },
      },
    })

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    expect(call?.subagentStats?.inputTokens).toBe(123)
    svc.dispose()
  })

  it('arms the sweep when a history replay ends with an unsettled card', async () => {
    const client = new FakeAcpClientService()
    const svc = makeService(client)
    const session = await svc.createSession()
    if (!(session instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    await session.whenConnected()
    const conn = client.connected[0]!
    session.beginHistoryReplay()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Write src/a.ts',
        kind: 'edit',
        status: 'pending',
      },
    })
    session.endHistoryReplay()

    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    svc.dispose()
  })

  it('retries the sweep while background tasks run, then settles once they finish', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.applyBackgroundActivity({ backgroundTasks: 1, autonomousTurn: false })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const pending = session.toolCalls.get()[0]
    expect(pending?.status).toBe('pending')
    expect(pending?.settleReason).toBeUndefined()

    session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: false })
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)

    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('cancelled')
    expect(call?.settleReason).toBe(orphanToolCallNotice())
    svc.dispose()
  })

  it('dispose cancels the pending sweep instead of settling on a dead session', async () => {
    const { svc, session } = await turnEndedWithPendingTool(new FakeAcpClientService())
    session.dispose()

    // Unlike close(), dispose keeps the arrays — a sweep that still fired
    // would flip the card, so only a genuinely cancelled timer stays pending.
    await vi.advanceTimersByTimeAsync(SWEEP_GRACE_MS + 100)
    const call = session.toolCalls.get()[0]
    expect(call?.status).toBe('pending')
    expect(call?.settleReason).toBeUndefined()
    svc.dispose()
  })
})

describe('Claude plan permission policy (agentSettings.claude.planPermissionPolicy)', () => {
  class RecordingTelemetryService implements ITelemetryService {
    declare readonly _serviceBrand: undefined
    readonly logged: { name: string; data: unknown }[] = []
    publicLog(name: string, data?: unknown): void {
      this.logged.push({ name, data })
    }
    publicLogMeasure(): void {}
    publicLogError(): void {}
    getTelemetryInfo(): Promise<{ sessionId: string; machineId: string }> {
      return Promise.resolve({ sessionId: 'test', machineId: 'test' })
    }
  }

  function modeConfig(currentValue: 'plan' | 'default'): readonly SessionConfigOption[] {
    return [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      } as unknown as SessionConfigOption,
    ]
  }

  /** fork 的常规顺序：一次性允许 → 作用域选项（持久）→ 拒绝。 */
  const scopedOptions: RequestPermissionRequest['options'] = [
    { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
    {
      optionId: 'allow-with-updates',
      name: 'Yes, and allow access to 05/ and 10/ commands',
      kind: 'allow_always',
    },
    { optionId: 'reject', name: 'No', kind: 'reject_once' },
  ]

  /** CLI 给不出可固化规则时的形状：只有 allow-once + reject。 */
  const oneShotOptions: RequestPermissionRequest['options'] = [
    { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
    { optionId: 'reject', name: 'No', kind: 'reject_once' },
  ]

  const services: AcpSessionService[] = []
  afterEach(() => {
    for (const service of services.splice(0)) service.dispose()
  })

  interface Harness {
    readonly svc: AcpSessionService
    readonly client: FakeAcpClientService
    readonly permission: StubPermissionHandler
    readonly config: ConfigurationService
    readonly history: AcpSessionHistoryService
    /** 内存版 `~/.claude/settings.json`，用来驱动认证三键的切换。 */
    readonly claude: StubClaudeConfigService
    /** 内存版 codex 配置文件（含 `<cwd>/.codex/config.local.toml` 分层）。 */
    readonly codex: StubCodexConfigService
    /** 再建一个同服务、同模式的会话（用于快照 / 多次握手断言）。 */
    connect(agentId?: string): Promise<IAcpSession>
  }

  async function makeHarness(
    options: {
      mode?: 'plan' | 'default'
      agentId?: string
      stubOptions?: StubAgentOptions
      telemetry?: ITelemetryService
      trusted?: boolean
      /** 在任何握手发生前改配置——策略快照就是从这里读的。 */
      setup?: (h: Harness) => void
    } = {},
  ): Promise<Harness> {
    const client = new FakeAcpClientService({
      stubOptions: {
        ...options.stubOptions,
        newSessionConfigOptions:
          options.stubOptions?.newSessionConfigOptions ?? modeConfig(options.mode ?? 'plan'),
      },
    })
    const notifications = new StubNotificationService()
    const permission = new StubPermissionHandler()
    const config = new ConfigurationService()
    const telemetry = options.telemetry ?? new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const claude = stubClaudeConfigService()
    const codex = stubCodexConfigService()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      claude,
      codex,
      options.trusted === undefined
        ? undefined
        : ({ isWorkspaceTrusted: () => options.trusted } as never),
    )
    services.push(svc)
    const agentId = options.agentId ?? 'claude-code'
    const connect = async (id = agentId): Promise<IAcpSession> => {
      const session = await svc.createSession(id)
      await session.whenConnected()
      return session
    }
    const harness: Harness = { svc, client, permission, config, history, claude, codex, connect }
    options.setup?.(harness)
    return harness
  }

  function request(
    session: IAcpSession,
    kind: RequestPermissionRequest['toolCall']['kind'] = 'execute',
    options: RequestPermissionRequest['options'] = scopedOptions,
    meta?: Record<string, unknown>,
  ): RequestPermissionRequest {
    return {
      sessionId: session.id,
      toolCall: {
        toolCallId: 'tc-shell',
        title: 'ls -la ~/.codex/sessions',
        kind,
        ...(meta ? { _meta: meta } : {}),
      },
      options,
    } as RequestPermissionRequest
  }

  /** 期望落到人工卡片：断言后取消，别让 pending promise 悬挂。 */
  async function expectCard(
    svc: AcpSessionService,
    session: IAcpSession,
    params: RequestPermissionRequest,
  ): Promise<AcpPendingPermission> {
    const promise = svc.onRequestPermission(params)
    await new Promise((r) => setTimeout(r, 0))
    const pending = session.pendingPermission.get()
    expect(pending).toBeDefined()
    pending!.cancel()
    await expect(promise).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    return pending!
  }

  async function expectSelected(
    svc: AcpSessionService,
    session: IAcpSession,
    params: RequestPermissionRequest,
    optionId: string,
  ): Promise<void> {
    const result = await svc.onRequestPermission(params)
    expect(result).toEqual({ outcome: { outcome: 'selected', optionId } })
    expect(session.pendingPermission.get()).toBeUndefined()
  }

  /** `_meta.claudeCode` of the first handshake request captured on a connection. */
  function claudeCodeMetaOf(requests: readonly { _meta?: unknown }[]): Record<string, unknown> {
    return ((requests[0]?._meta as Record<string, unknown> | undefined)?.['claudeCode'] ??
      {}) as Record<string, unknown>
  }

  /** `_meta.claudeCode.options.settings.useAutoModeDuringPlan` of the 1st request. */
  function classifierFlagOf(requests: readonly { _meta?: unknown }[]): unknown {
    const options = claudeCodeMetaOf(requests)['options'] as Record<string, unknown> | undefined
    const settings = options?.['settings'] as Record<string, unknown> | undefined
    return settings?.['useAutoModeDuringPlan']
  }

  /** `_meta` 分类器开关 captured by the `session/load` for a given durable id. */
  function loadClassifierFlagOf(h: Harness, sessionIdOnAgent: string): unknown {
    const call = h.client.connected
      .flatMap((c) => c.agent.loadSessionCalls)
      .find((c) => c.sessionId === sessionIdOnAgent)
    return classifierFlagOf(call ? [call] : [])
  }

  /** `_meta.claudeCode.options.settings` of the first handshake request. */
  function settingsOf(requests: readonly { _meta?: unknown }[]): Record<string, unknown> {
    const options = claudeCodeMetaOf(requests)['options'] as Record<string, unknown> | undefined
    return (options?.['settings'] ?? {}) as Record<string, unknown>
  }

  /** `_meta.claudeCode.options.settings.env` of the first handshake request. */
  function authEnvOf(requests: readonly { _meta?: unknown }[]): unknown {
    return settingsOf(requests)['env']
  }

  const setPolicy = (config: ConfigurationService, value: string): void => {
    config.update(PLAN_PERMISSION_POLICY_KEY, value, ConfigurationTarget.User)
  }

  describe('skip（默认）：只选一次性允许，不写规则', () => {
    it('默认即 skip：plan + execute + 作用域选项 → 选 allow-once，不选 allow-with-updates', async () => {
      const telemetry = new RecordingTelemetryService()
      const h = await makeHarness({ telemetry })
      const session = await h.connect()

      await expectSelected(h.svc, session, request(session), 'allow-once')

      expect(h.permission.persisted).toEqual([])
      expect(telemetry.logged).toContainEqual({
        name: 'acp.permission_plan_skip_approved',
        data: { optionId: 'allow-once', kind: 'execute' },
      })
    })

    it.each(['read', 'search', 'edit', 'delete', 'fetch', 'think', 'other'] as const)(
      'kind=%s 也静默放行一次（不再区分白名单 kind）',
      async (kind) => {
        const h = await makeHarness()
        const session = await h.connect()

        await expectSelected(h.svc, session, request(session, kind, oneShotOptions), 'allow-once')
      },
    )

    it('拒绝项置顶也照选 allow-once（不理会 defaultToNo 排序）', async () => {
      const h = await makeHarness()
      const session = await h.connect()
      const dangerFirst = [...oneShotOptions].reverse()

      await expectSelected(h.svc, session, request(session, 'execute', dangerFirst), 'allow-once')
    })

    it('CLI 的否定标记不再阻止：clientMayAutoApproveOnce=false 仍选 allow-once', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      await expectSelected(
        h.svc,
        session,
        request(session, 'execute', oneShotOptions, {
          claudeCode: { clientMayAutoApproveOnce: false },
        }),
        'allow-once',
      )
    })

    it('命中用户自己的 ask 规则也选 allow-once（问不问由 CLI 决定）', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      await expectSelected(
        h.svc,
        session,
        request(session, 'execute', oneShotOptions, {
          claudeCode: { clientMayAutoApproveOnce: false, matchedAskRule: true },
        }),
        'allow-once',
      )
    })

    it('子 agent 的询问同样只放行一次，不写永久规则', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      await expectSelected(
        h.svc,
        session,
        request(session, 'execute', scopedOptions, {
          claudeCode: { parentToolUseId: 'toolu_task', clientMayAutoApproveOnce: false },
        }),
        'allow-once',
      )
      expect(h.permission.persisted).toEqual([])
    })

    it('主 agent 的网页搜索（kind=fetch）同样只放行一次', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      await expectSelected(
        h.svc,
        session,
        request(session, 'fetch', scopedOptions, {
          claudeCode: { clientMayAutoApproveOnce: true },
        }),
        'allow-once',
      )
    })

    it('诊断只记 optionId/kind，不回显命令与选项文案', async () => {
      const debug = vi.spyOn(NullLogger.prototype, 'debug')
      try {
        const h = await makeHarness()
        const session = await h.connect()

        await expectSelected(h.svc, session, request(session), 'allow-once')

        const output = debug.mock.calls.flat().join('\n')
        expect(output).toContain('静默选中 allow-once')
        expect(output).not.toContain('05/ and 10/')
        expect(output).not.toContain('~/.codex')
      } finally {
        debug.mockRestore()
      }
    })

    it('没有一次性允许选项时回人工卡片，绝不退而选择永久授权', async () => {
      const warn = vi.spyOn(NullLogger.prototype, 'warn')
      try {
        const h = await makeHarness()
        const session = await h.connect()
        const persistentOnly = [
          { optionId: 'allow-with-updates', name: 'Always', kind: 'allow_always' },
          { optionId: 'reject', name: 'No', kind: 'reject_once' },
        ] as RequestPermissionRequest['options']

        const pending = await expectCard(
          h.svc,
          session,
          request(session, 'execute', persistentOnly),
        )

        expect(pending.options.map((o) => o.optionId)).toEqual(['allow-with-updates', 'reject'])
        expect(h.permission.persisted).toEqual([])
        expect(warn.mock.calls.flat().join('\n')).toContain('未提供一次性允许选项')
      } finally {
        warn.mockRestore()
      }
    })

    it('不接管 codex 风格的下划线 allow_once（按 optionId 精确匹配）', async () => {
      const h = await makeHarness()
      const session = await h.connect()
      const codexOptions = [
        { optionId: 'allow_once', name: 'Yes', kind: 'allow_once' },
        { optionId: 'reject', name: 'No', kind: 'reject_once' },
      ] as RequestPermissionRequest['options']

      await expectCard(h.svc, session, request(session, 'execute', codexOptions))
    })

    it('switch_mode（ExitPlanMode）不走 skip：保留 acp.plan.autoExecute 的倒计时', async () => {
      const h = await makeHarness()
      h.config.update('acp.plan.autoExecute', 'bypassPermissions', ConfigurationTarget.Memory)
      const session = await h.connect()
      const exitPlanOptions = [
        { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_once' },
        { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
        { optionId: 'reject', name: 'No', kind: 'reject_once' },
      ] as RequestPermissionRequest['options']

      const promise = h.svc.onRequestPermission(request(session, 'switch_mode', exitPlanOptions))
      await new Promise((r) => setTimeout(r, 0))
      const pending = session.pendingPermission.get()
      expect(pending?.autoResolve?.optionId).toBe('exit-plan-bypass')
      pending!.cancel()
      await promise
    })

    it('未知会话先拒绝', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      const result = await h.svc.onRequestPermission({
        ...request(session),
        sessionId: 'agent-404',
      })

      expect(result).toEqual({ outcome: { outcome: 'cancelled' } })
    })
  })

  describe('auto / manual：客户端不再自动批准', () => {
    it.each(['allow-with-updates', 'allow-skill-exact', 'allow-skill-prefix'])(
      '人工选择作用域选项 %s 不会记住整个工具类别',
      async (optionId) => {
        const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'manual') })
        const session = await h.connect()
        const options: RequestPermissionRequest['options'] = [
          ...oneShotOptions,
          { optionId, name: 'Allow scoped access', kind: 'allow_always' },
        ]
        const promise = h.svc.onRequestPermission(request(session, 'execute', options))
        await new Promise((r) => setTimeout(r, 0))
        const pending = session.pendingPermission.get()
        expect(pending).toBeDefined()
        pending!.resolve(optionId)

        await expect(promise).resolves.toEqual({ outcome: { outcome: 'selected', optionId } })
        expect(h.permission.persisted).toEqual([])
        expect(session.pendingPermission.get()).toBeUndefined()
      },
    )

    it('manual：Claude 计划会话内旧的通用 autoApprove 旁路也不生效', async () => {
      const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'manual') })
      const session = await h.connect()
      h.permission.autoApproveResult = {
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      }

      await expectCard(h.svc, session, request(session))
      expect(h.permission.persisted).toEqual([])
    })

    it('auto：客户端同样不批准（放行交给 CLI 分类器）', async () => {
      const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'auto') })
      const session = await h.connect()
      h.permission.autoApproveResult = {
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      }

      await expectCard(h.svc, session, request(session))
    })

    it('非 Claude 的 agent 不受策略影响：通用 autoApprove 仍然生效', async () => {
      const h = await makeHarness({
        agentId: 'fake',
        setup: (x) => setPolicy(x.config, 'manual'),
      })
      const session = await h.connect()
      h.permission.autoApproveResult = {
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      }

      await expectSelected(h.svc, session, request(session), 'allow-once')
    })

    it('Claude 但非 plan 模式不受策略影响：通用 autoApprove 仍然生效', async () => {
      const h = await makeHarness({
        mode: 'default',
        setup: (x) => setPolicy(x.config, 'manual'),
      })
      const session = await h.connect()
      h.permission.autoApproveResult = {
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      }

      await expectSelected(h.svc, session, request(session), 'allow-once')
    })
  })

  describe('配置隔离：只认个人层（User）', () => {
    it('Project / Memory 层的值一律忽略', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      for (const target of [ConfigurationTarget.Project, ConfigurationTarget.Memory]) {
        h.config.update(PLAN_PERMISSION_POLICY_KEY, 'manual', target)
        await expectSelected(h.svc, session, request(session), 'allow-once')
      }
    })

    it('User 层的无效值回落默认 skip', async () => {
      const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'yolo') })
      const session = await h.connect()

      await expectSelected(h.svc, session, request(session), 'allow-once')
    })
  })

  describe('会话快照：握手时固定，改配置不影响已建会话', () => {
    it('skip 建立的会话在配置改为 manual 后仍静默放行一次', async () => {
      const h = await makeHarness()
      const session = await h.connect()

      setPolicy(h.config, 'manual')

      await expectSelected(h.svc, session, request(session), 'allow-once')
    })

    it('manual 建立的会话在配置改回 skip 后仍弹卡', async () => {
      const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'manual') })
      const session = await h.connect()

      setPolicy(h.config, 'skip')

      await expectCard(h.svc, session, request(session))
    })

    it('同一服务内后建的会话用新值（快照按会话，不按服务）', async () => {
      const h = await makeHarness()
      const first = await h.connect()
      setPolicy(h.config, 'manual')
      const second = await h.connect()

      await expectSelected(h.svc, first, request(first), 'allow-once')
      await expectCard(h.svc, second, request(second))
    })
  })

  describe('原生分类器开关写入各生命周期 _meta', () => {
    it('session/new 按快照写 useAutoModeDuringPlan（skip → false）', async () => {
      const h = await makeHarness()
      await h.connect()

      expect(classifierFlagOf(h.client.connected[0]!.agent.newSessionCalls)).toBe(false)
    })

    it('auto 会话的 session/new 写 true', async () => {
      const h = await makeHarness({ setup: (x) => setPolicy(x.config, 'auto') })
      await h.connect()

      expect(classifierFlagOf(h.client.connected[0]!.agent.newSessionCalls)).toBe(true)
    })

    it('非 Claude 会话不写分类器开关，只保留 init 消息过滤', async () => {
      const h = await makeHarness({ agentId: 'fake' })
      await h.connect()

      const meta = claudeCodeMetaOf(h.client.connected[0]!.agent.newSessionCalls)
      expect(meta).toEqual({
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      })
    })

    it('session/load 沿用会话快照：恢复后改配置，重连仍是原值', async () => {
      const h = await makeHarness({ stubOptions: { loadSession: true } })
      h.history.add({
        agentId: 'claude-code',
        sessionIdOnAgent: 'agent-load-policy',
        title: 'resume me',
        hasMessages: true,
      })

      const session = await h.svc.resumeSession('agent-load-policy')
      expect(classifierFlagOf(h.client.connected[0]!.agent.loadSessionCalls)).toBe(false)

      // 快照已固定为 skip；此时改个人设置，并把进程「回收」后重连（dormant resume）。
      setPolicy(h.config, 'auto')
      h.client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(session.status.get()).toBe('closed')
      })

      await h.svc.resumeSession('agent-load-policy')
      await vi.waitFor(() => {
        expect(h.client.connected[1]!.agent.resumeSessionCalls.length).toBeGreaterThan(0)
      })
      expect(classifierFlagOf(h.client.connected[1]!.agent.resumeSessionCalls)).toBe(false)
    })

    it('session/fork 用源会话快照，其后的 session/load 与之一致', async () => {
      const h = await makeHarness({
        stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-forked' },
      })
      const source = await h.connect()
      await source.sendPrompt('first turn')
      const messageId = source.messages.get().find((m) => m.role === 'user')?.messageId

      setPolicy(h.config, 'auto')
      await h.svc.forkSession(source.id, messageId)

      const forkConn = h.client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(classifierFlagOf(forkConn.agent.forkCalls)).toBe(false)
      const loadConn = h.client.connected.find((c) => c.agent.loadSessionCalls.length > 0)!
      expect(loadConn.agent.loadSessionCalls[0]!.sessionId).toBe('agent-forked')
      expect(classifierFlagOf(loadConn.agent.loadSessionCalls)).toBe(false)
    })

    it('非驻留源会话的 fork 读当前值但不把快照钉在源 id 上（其后 resume 源用新值）', async () => {
      const h = await makeHarness({
        stubOptions: {
          forkCapable: true,
          loadSession: true,
          loadSessionConfigOptions: modeConfig('plan'),
          forkedSessionId: 'agent-forked-away',
        },
      })
      const source = await h.connect()
      await source.sendPrompt('first turn')
      const messageId = source.messages.get().find((m) => m.role === 'user')?.messageId
      // 用户关闭 = 真关闭：实例移出 store，只剩历史行 —— fork 落到「源不在内存」分支。
      await h.svc.closeSession(source.id)
      expect(h.svc.getById('agent-1')).toBeUndefined()

      setPolicy(h.config, 'auto')
      const fork = await h.svc.forkSession('agent-1', messageId)

      // fork 请求与它紧随的 load 都用 fork 当时读到的值。
      const forkConn = h.client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(classifierFlagOf(forkConn.agent.forkCalls)).toBe(true)
      expect(loadClassifierFlagOf(h, fork.id)).toBe(true)

      // 之后恢复源会话必须读新值：fork 若把 'auto' 钉在源 id 上，这里会沿用 true。
      setPolicy(h.config, 'skip')
      const resumed = await h.svc.resumeSession('agent-1')

      expect(resumed.id).toBe('agent-1')
      expect(loadClassifierFlagOf(h, 'agent-1')).toBe(false)
      await expectSelected(h.svc, resumed, request(resumed), 'allow-once')
    })
  })

  describe('codex config.local.toml 会话注入', () => {
    const LOCAL = { model: 'local-model', approval_policy: 'never' }

    function localConfigOf(requests: readonly { _meta?: unknown }[]): unknown {
      const meta = requests[0]?._meta as Record<string, unknown> | undefined
      const codex = meta?.['codex'] as Record<string, unknown> | undefined
      return codex?.['localConfig']
    }

    it('未受信工作区不读取也不注入 localConfig', async () => {
      const h = await makeHarness({ agentId: 'codex', trusted: false })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)
      const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
      await session.whenConnected()
      expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
      expect(h.codex.layerReads).toEqual([])
    })

    it('已受信工作区照常注入 localConfig', async () => {
      const h = await makeHarness({ agentId: 'codex', trusted: true })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)
      const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
      await session.whenConnected()
      expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual(LOCAL)
    })

    it('session/new 为 codex 注入 _meta.codex.localConfig 并保留其它 meta', async () => {
      const h = await makeHarness({ agentId: 'codex' })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)

      const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
      await session.whenConnected()

      const call = h.client.connected[0]!.agent.newSessionCalls[0]!
      expect(localConfigOf([call])).toEqual(LOCAL)
      expect((call._meta as Record<string, unknown>)['claudeCode']).toBeDefined()
      expect(h.codex.layerReads).toEqual([
        { target: { scope: 'local', cwd: '/repo/project' }, authority: undefined },
      ])
    })

    it('session/new 在空层、读取失败或非法层内容时缺省 localConfig', async () => {
      {
        const h = await makeHarness({ agentId: 'codex' })
        const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
        await session.whenConnected()
        expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
      }
      {
        const h = await makeHarness({ agentId: 'codex' })
        h.codex.failReads = true
        const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
        await session.whenConnected()
        expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
        expect(h.codex.layerReads).toHaveLength(1)
      }
      for (const bad of [null, [], 'not-object', 42, {}]) {
        const h = await makeHarness({ agentId: 'codex' })
        h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, bad)
        const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
        await session.whenConnected()
        expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
      }
    })

    it('非 codex 会话不读取也不注入 localConfig', async () => {
      const h = await makeHarness({ agentId: 'claude-code' })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)

      const session = await h.svc.createSession('claude-code', { cwd: '/repo/project' })
      await session.whenConnected()

      expect(h.client.connected[0]!.agent.newSessionCalls[0]!._meta).not.toHaveProperty(
        'codex.localConfig',
      )
      expect(h.codex.layerReads).toHaveLength(0)
    })

    it('相对 cwd 与非 POSIX 远端 cwd 不读取 local layer', async () => {
      const relative = await makeHarness({ agentId: 'codex' })
      const local = await relative.svc.createSession('codex', { cwd: 'repo/project' })
      await local.whenConnected()
      expect(relative.codex.layerReads).toHaveLength(0)
      expect(localConfigOf(relative.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()

      const remote = await makeHarness({ agentId: 'codex' })
      const badRemote = await remote.svc.createSession('codex', {
        cwd: 'X:\\workspace',
        authority: 'ssh-remote+box',
      })
      await badRemote.whenConnected()
      expect(remote.codex.layerReads).toHaveLength(0)
    })

    it('远端 codex 会话按 POSIX cwd + authority 读取 local layer', async () => {
      const h = await makeHarness({ agentId: 'codex' })
      h.codex.setLayer({ scope: 'local', cwd: '/srv/repo' }, LOCAL, 'ssh-remote+box')

      const session = await h.svc.createSession('codex', {
        cwd: '/srv/repo',
        authority: 'ssh-remote+box',
      })
      await session.whenConnected()

      expect(localConfigOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual(LOCAL)
      expect(h.codex.layerReads).toEqual([
        { target: { scope: 'local', cwd: '/srv/repo' }, authority: 'ssh-remote+box' },
      ])
    })

    it('session/load 为 codex 注入 localConfig，缺省时不写 key', async () => {
      const h = await makeHarness({
        agentId: 'codex',
        stubOptions: { loadSession: true },
      })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)
      h.history.add({
        agentId: 'codex',
        sessionIdOnAgent: 'agent-codex-resume',
        title: 'resume codex',
        cwd: '/repo/project',
        hasMessages: true,
      })

      await h.svc.resumeSession('agent-codex-resume')
      expect(localConfigOf(h.client.connected[0]!.agent.loadSessionCalls)).toEqual(LOCAL)

      const h2 = await makeHarness({
        agentId: 'codex',
        stubOptions: { loadSession: true },
      })
      h2.history.add({
        agentId: 'codex',
        sessionIdOnAgent: 'agent-codex-resume-empty',
        title: 'resume codex empty',
        cwd: '/repo/project',
        hasMessages: true,
      })
      await h2.svc.resumeSession('agent-codex-resume-empty')
      expect(localConfigOf(h2.client.connected[0]!.agent.loadSessionCalls)).toBeUndefined()
    })

    it('session/fork 及其后的 session/load 都注入 localConfig', async () => {
      const h = await makeHarness({
        agentId: 'codex',
        stubOptions: { forkCapable: true, loadSession: true, forkedSessionId: 'agent-forked' },
      })
      h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)

      const source = await h.svc.createSession('codex', { cwd: '/repo/project' })
      await source.whenConnected()
      await h.svc.forkSession(source.id)

      const forkConn = h.client.connected.find((c) => c.agent.forkCalls.length > 0)!
      expect(localConfigOf(forkConn.agent.forkCalls)).toEqual(LOCAL)
      const loadConn = h.client.connected.find((c) => c.agent.loadSessionCalls.length > 0)!
      expect(loadConn.agent.loadSessionCalls[0]!.sessionId).toBe('agent-forked')
      expect(localConfigOf(loadConn.agent.loadSessionCalls)).toEqual(LOCAL)
    })

    it('重连重建：空会话 session/new 带 localConfig，有历史会话 session/resume 带 localConfig', async () => {
      {
        const h = await makeHarness({
          agentId: 'codex',
          stubOptions: { loadSession: true },
        })
        h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)
        const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
        await session.whenConnected()

        h.client.connected[0]!.disposeLease()
        await vi.waitFor(() => {
          expect(session.status.get()).toBe('closed')
        })
        await h.svc.resumeSession(session.sessionIdOnAgent.get()!)
        await vi.waitFor(() => {
          expect(h.client.connected[1]?.agent.newSessionCalls.length).toBe(1)
        })
        expect(localConfigOf(h.client.connected[1]!.agent.newSessionCalls)).toEqual(LOCAL)
      }

      {
        const h = await makeHarness({
          agentId: 'codex',
          stubOptions: { loadSession: true },
        })
        h.codex.setLayer({ scope: 'local', cwd: '/repo/project' }, LOCAL)
        const session = await h.svc.createSession('codex', { cwd: '/repo/project' })
        await session.whenConnected()
        await session.sendPrompt('first turn')

        h.client.connected[0]!.disposeLease()
        await vi.waitFor(() => {
          expect(session.status.get()).toBe('closed')
        })
        await h.svc.resumeSession(session.sessionIdOnAgent.get()!)
        await vi.waitFor(() => {
          expect(h.client.connected[1]?.agent.resumeSessionCalls.length).toBe(1)
        })
        expect(localConfigOf(h.client.connected[1]!.agent.resumeSessionCalls)).toEqual(LOCAL)
      }
    })
  })

  describe('系统提示词 append 写入各生命周期 _meta', () => {
    const APPEND = 'STATIC SYSTEM CONTRACT'

    it('session/new 带顶层 systemPrompt，且不放进 claudeCode', async () => {
      const h = await makeHarness()
      const session = await h.svc.createSession('claude-code', {
        systemPromptAppend: APPEND,
      })
      await session.whenConnected()

      const meta = h.client.connected[0]!.agent.newSessionCalls[0]!._meta as Record<
        string,
        Record<string, unknown>
      >
      expect(meta['systemPrompt']).toEqual({ append: APPEND })
      expect(meta['claudeCode']).not.toHaveProperty('systemPrompt')
    })

    it('未提供 append 时不出现该键', async () => {
      const h = await makeHarness()
      await h.connect()

      expect(h.client.connected[0]!.agent.newSessionCalls[0]!._meta).not.toHaveProperty(
        'systemPrompt',
      )
    })

    it('空会话重连 rebuild 时 session/new 仍带同一 append', async () => {
      const h = await makeHarness()
      const session = await h.svc.createSession('claude-code', {
        systemPromptAppend: APPEND,
      })
      await session.whenConnected()

      h.client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(session.status.get()).toBe('closed')
      })
      await h.svc.resumeSession(session.sessionIdOnAgent.get()!)

      await vi.waitFor(() => {
        expect(h.client.connected[1]?.agent.newSessionCalls.length).toBe(1)
      })
      expect(h.client.connected[1]!.agent.newSessionCalls[0]!._meta).toMatchObject({
        systemPrompt: { append: APPEND },
      })
    })

    it('有 transcript 的会话重连 resume 时 session/resume 仍带同一 append', async () => {
      const h = await makeHarness({ stubOptions: { loadSession: true } })
      const session = await h.svc.createSession('claude-code', {
        systemPromptAppend: APPEND,
      })
      await session.whenConnected()
      await session.sendPrompt('first turn')

      h.client.connected[0]!.disposeLease()
      await vi.waitFor(() => {
        expect(session.status.get()).toBe('closed')
      })
      await h.svc.resumeSession(session.sessionIdOnAgent.get()!)

      await vi.waitFor(() => {
        expect(h.client.connected[1]?.agent.resumeSessionCalls.length).toBe(1)
      })
      expect(h.client.connected[1]!.agent.resumeSessionCalls[0]!._meta).toMatchObject({
        systemPrompt: { append: APPEND },
      })
    })
  })

  describe('认证 env 快照：切换供应商不影响已建会话', () => {
    const SETTINGS_A = {
      env: {
        ANTHROPIC_AUTH_TOKEN: 'tok-a',
        ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
      },
    }
    const SETTINGS_B = {
      env: {
        ANTHROPIC_AUTH_TOKEN: 'tok-b',
        ANTHROPIC_BASE_URL: 'https://gw-b.example.com',
      },
    }
    /** 快照三键恒存在：盘上没有的键写成空串，切换时不会「漏」进新值。 */
    const SNAPSHOT_A = {
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: 'tok-a',
      ANTHROPIC_BASE_URL: 'https://gw-a.example.com',
    }
    const SNAPSHOT_B = {
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: 'tok-b',
      ANTHROPIC_BASE_URL: 'https://gw-b.example.com',
    }
    /** 订阅态：有 OAuth 登录、没有网关凭据。 */
    const SETTINGS_SUBSCRIPTION = {}
    /** 订阅 → 网关：切空前没有可钉的值，运行中的会话只能沿用共享设置的裸 env。 */
    const SETTINGS_UNPINNED_A = {
      env: {
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: '',
        ANTHROPIC_BASE_URL: '',
      },
    }

    it('session/new 钉住盘上认证三键，与分类器开关共存', async () => {
      const h = await makeHarness({ setup: (x) => x.claude.setSettings(SETTINGS_A) })
      await h.connect()

      expect(settingsOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        useAutoModeDuringPlan: false,
        env: SNAPSHOT_A,
      })
    })

    it('切换供应商后已建会话不重连，新建会话用新值', async () => {
      const h = await makeHarness({ setup: (x) => x.claude.setSettings(SETTINGS_A) })
      const first = await h.connect()
      const connectionsBefore = h.client.connected.length

      await h.claude.patch({ env: SETTINGS_B.env })
      await new Promise((r) => setTimeout(r, 20))

      expect(h.client.connected).toHaveLength(connectionsBefore)
      expect(first.status.get()).not.toBe('closed')
      expect(h.client.connected[0]!.agent.newSessionCalls).toHaveLength(1)
      expect(h.client.connected[0]!.agent.resumeSessionCalls).toHaveLength(0)

      await h.connect()
      expect(authEnvOf(h.client.connected[1]!.agent.newSessionCalls)).toEqual(SNAPSHOT_B)
    })

    it('订阅态（盘上无凭据）不写 env 键', async () => {
      const h = await makeHarness()
      await h.connect()

      expect(settingsOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        useAutoModeDuringPlan: false,
      })
    })

    it('读设置失败 fail-open：握手照常完成，只是不钉 env', async () => {
      const h = await makeHarness({
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.failReads = true
        },
      })
      await h.connect()

      expect(settingsOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        useAutoModeDuringPlan: false,
      })
    })

    it('网关 → 订阅：会话继续钉住旧网关，空 provider 不会把 env 清空而触发 CLI 热重载', async () => {
      const h = await makeHarness({ setup: (x) => x.claude.setSettings(SETTINGS_A) })
      await h.connect()

      await h.claude.patch({
        env: {
          ANTHROPIC_API_KEY: null,
          ANTHROPIC_AUTH_TOKEN: null,
          ANTHROPIC_BASE_URL: null,
        },
      })
      await new Promise((r) => setTimeout(r, 20))

      // The live CLI keeps the explicit env it was handed, so its watcher sees
      // no change to react to. This is the case a bare-env pin could not cover.
      expect(h.client.connected[0]!.agent.newSessionCalls).toHaveLength(1)
      expect(h.client.connected[0]!.agent.resumeSessionCalls).toHaveLength(0)

      await h.connect()
      // A subscription session pins nothing, so a new one also carries no env.
      expect(authEnvOf(h.client.connected[1]!.agent.newSessionCalls)).toBeUndefined()
    })

    it('订阅 → 网关：没有可钉的值，已建会话不被本客户端重建（重连发什么不在本层保证）', async () => {
      const h = await makeHarness({ setup: (x) => x.claude.setSettings(SETTINGS_SUBSCRIPTION) })
      const session = await h.connect()

      await h.claude.patch({ env: SETTINGS_B.env })
      await new Promise((r) => setTimeout(r, 20))

      // Locally nothing changes; whether the CLI survives the switch depends on
      // its own config layer, which had nothing to pin. Documented limitation.
      expect(h.client.connected).toHaveLength(1)
      expect(h.client.connected[0]!.agent.newSessionCalls).toHaveLength(1)
      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
      expect(session.status.get()).not.toBe('closed')
    })

    it('显式空 env（订阅态写盘形态）不产生 pin，重启重连读切换后的值', async () => {
      // Every auth key blank is "no credential": nothing is pinned, so unlike
      // the gateway → subscription case the restart below has nothing to keep.
      const h = await makeHarness({
        stubOptions: { loadSession: true },
        setup: (x) => x.claude.setSettings(SETTINGS_UNPINNED_A),
      })
      const session = await h.connect()
      await session.sendPrompt('first turn')
      // Blanks are "no credential": no env on the wire.
      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()

      h.claude.setSettings(SETTINGS_B)
      session.requestProcessRestart()
      await vi.waitFor(() => {
        expect(h.client.connected[1]?.agent.resumeSessionCalls.length).toBe(1)
      })
      // Nothing was pinned, so the reconnect reads whatever is in effect then.
      expect(authEnvOf(h.client.connected[1]!.agent.resumeSessionCalls)).toEqual(SNAPSHOT_B)
    })

    it('重连（进程重启）沿用同一快照，改盘后仍是旧值', async () => {
      const h = await makeHarness({
        stubOptions: { loadSession: true },
        setup: (x) => x.claude.setSettings(SETTINGS_A),
      })
      const session = await h.connect()
      await session.sendPrompt('first turn')

      h.claude.setSettings(SETTINGS_B)
      session.requestProcessRestart()

      await vi.waitFor(() => {
        expect(h.client.connected[1]?.agent.resumeSessionCalls.length).toBe(1)
      })
      expect(authEnvOf(h.client.connected[1]!.agent.resumeSessionCalls)).toEqual(SNAPSHOT_A)
    })

    it('用户关闭后重开读新值（快照随关闭丢弃）', async () => {
      const h = await makeHarness({
        stubOptions: { loadSession: true },
        setup: (x) => x.claude.setSettings(SETTINGS_A),
      })
      const session = await h.connect()
      await session.sendPrompt('first turn')
      const durableId = session.sessionIdOnAgent.get()!

      await h.svc.closeSession(session.id)
      h.claude.setSettings(SETTINGS_B)
      await h.svc.resumeSession(durableId)

      const loadConn = h.client.connected.find((c) => c.agent.loadSessionCalls.length > 0)!
      expect(authEnvOf(loadConn.agent.loadSessionCalls)).toEqual(SNAPSHOT_B)
    })

    it('resume 失败丢弃快照：重试读取当时的设置', async () => {
      const h = await makeHarness({
        stubOptions: { loadSession: true, loadSessionFailures: 1 },
        setup: (x) => x.claude.setSettings(SETTINGS_A),
      })
      const session = await h.connect()
      await session.sendPrompt('first turn')
      const durableId = session.sessionIdOnAgent.get()!
      await h.svc.closeSession(session.id)

      // Not a "discard the row" failure: the row is kept and the user retries,
      // which must run on whatever the settings say at retry time. The failed
      // attempt's pin is dropped so it cannot leak into the retry.
      await expect(h.svc.resumeSession(durableId)).rejects.toThrow('load RPC exploded')

      h.claude.setSettings(SETTINGS_B)
      await h.svc.resumeSession(durableId)

      const loads = h.client.connected.flatMap((c) => c.agent.loadSessionCalls)
      expect(loads).toHaveLength(2)
      expect(authEnvOf([loads[0]!])).toEqual(SNAPSHOT_A)
      expect(authEnvOf([loads[1]!])).toEqual(SNAPSHOT_B)
    })

    it('非 Claude 会话不写认证 env，只保留 init 消息过滤', async () => {
      const h = await makeHarness({
        agentId: 'codex',
        setup: (x) => x.claude.setSettings(SETTINGS_A),
      })
      await h.connect()

      const meta = claudeCodeMetaOf(h.client.connected[0]!.agent.newSessionCalls)
      expect(meta).toEqual({
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      })
    })

    it('merges auth env key-by-key across user < project < local (blank shadows lower)', () => {
      const merged = mergeClaudeAuthEnvSettings(
        {
          env: {
            ANTHROPIC_API_KEY: 'user-key',
            ANTHROPIC_AUTH_TOKEN: 'user-token',
            ANTHROPIC_BASE_URL: 'https://user.example.com',
          },
        },
        { env: { ANTHROPIC_AUTH_TOKEN: 'project-token' } },
        { env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: 'https://local.example.com' } },
      )
      expect(merged.env).toEqual({
        ANTHROPIC_API_KEY: 'user-key',
        ANTHROPIC_AUTH_TOKEN: '',
        ANTHROPIC_BASE_URL: 'https://local.example.com',
      })
    })

    it('pins the effective local-layer credential over the user layer for the session cwd', async () => {
      const h = await makeHarness({
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.setLayer(
            { scope: 'local', cwd: '/repo' },
            {
              env: {
                ANTHROPIC_API_KEY: 'sk-local',
                ANTHROPIC_AUTH_TOKEN: '',
                ANTHROPIC_BASE_URL: '',
              },
            },
          )
        },
      })
      const session = await h.svc.createSession('claude-code', { cwd: '/repo' })
      await session.whenConnected()

      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        ANTHROPIC_API_KEY: 'sk-local',
        ANTHROPIC_AUTH_TOKEN: '',
        ANTHROPIC_BASE_URL: '',
      })
    })

    it('local empty-string shadows suppress a user-layer gateway pin', async () => {
      const h = await makeHarness({
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.setLayer(
            { scope: 'local', cwd: '/repo' },
            {
              env: {
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_AUTH_TOKEN: '',
                ANTHROPIC_BASE_URL: '',
              },
            },
          )
        },
      })
      const session = await h.svc.createSession('claude-code', { cwd: '/repo' })
      await session.whenConnected()

      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toBeUndefined()
      expect(settingsOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        useAutoModeDuringPlan: false,
      })
    })

    it('ignores project and local auth env when the workspace is untrusted', async () => {
      const h = await makeHarness({
        trusted: false,
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.setLayer(
            { scope: 'project', cwd: '/repo' },
            {
              env: {
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_AUTH_TOKEN: 'project-token',
                ANTHROPIC_BASE_URL: 'https://project.example.com',
              },
            },
          )
          x.claude.setLayer(
            { scope: 'local', cwd: '/repo' },
            {
              env: {
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_AUTH_TOKEN: 'local-token',
                ANTHROPIC_BASE_URL: 'https://local.example.com',
              },
            },
          )
        },
      })
      const session = await h.svc.createSession('claude-code', { cwd: '/repo' })
      await session.whenConnected()

      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual(SNAPSHOT_A)
    })

    it('resolves layers per session cwd', async () => {
      const h = await makeHarness({
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.setLayer(
            { scope: 'local', cwd: '/repo-a' },
            {
              env: {
                ANTHROPIC_AUTH_TOKEN: 'tok-local-a',
                ANTHROPIC_BASE_URL: 'https://gw-local-a.example.com',
                ANTHROPIC_API_KEY: '',
              },
            },
          )
        },
      })
      const a = await h.svc.createSession('claude-code', { cwd: '/repo-a' })
      await a.whenConnected()
      const b = await h.svc.createSession('claude-code', { cwd: '/repo-b' })
      await b.whenConnected()

      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual({
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: 'tok-local-a',
        ANTHROPIC_BASE_URL: 'https://gw-local-a.example.com',
      })
      expect(authEnvOf(h.client.connected[1]!.agent.newSessionCalls)).toEqual(SNAPSHOT_A)
    })

    it('falls back to the user-layer snapshot when layer reads fail', async () => {
      const h = await makeHarness({
        setup: (x) => {
          x.claude.setSettings(SETTINGS_A)
          x.claude.failLayerReads = true
        },
      })
      const session = await h.svc.createSession('claude-code', { cwd: '/repo' })
      await session.whenConnected()

      expect(authEnvOf(h.client.connected[0]!.agent.newSessionCalls)).toEqual(SNAPSHOT_A)
    })

    it('resume reads the session cwd layers rather than only user settings', async () => {
      const h = await makeHarness({
        stubOptions: { loadSession: true },
        setup: (x) => {
          x.claude.setLayer(
            { scope: 'local', cwd: '/repo-resume' },
            {
              env: {
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_AUTH_TOKEN: 'tok-local',
                ANTHROPIC_BASE_URL: 'https://gw-local.example.com',
              },
            },
          )
        },
      })
      const session = await h.svc.createSession('claude-code', { cwd: '/repo-resume' })
      await session.whenConnected()
      await session.sendPrompt('first turn')
      const durableId = session.sessionIdOnAgent.get()!
      await h.svc.closeSession(session.id)
      await h.svc.resumeSession(durableId)

      const loads = h.client.connected.flatMap((c) => c.agent.loadSessionCalls)
      expect(loads).toHaveLength(1)
      expect(authEnvOf([loads[0]!])).toEqual({
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_AUTH_TOKEN: 'tok-local',
        ANTHROPIC_BASE_URL: 'https://gw-local.example.com',
      })
    })
  })
})

describe('AcpSessionService — automated session permissions', () => {
  const RUN_DIR = '/userData/triggers/runs/run-1'
  const ORIGIN = {
    triggerId: 'swarm-triage',
    triggerName: 'Swarm 分诊',
    eventKey: 'swarm:42',
    runId: 'run-1',
  }

  function modeConfig(currentValue: 'plan' | 'default'): readonly SessionConfigOption[] {
    return [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      } as unknown as SessionConfigOption,
    ]
  }

  const options: RequestPermissionRequest['options'] = [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  const planOptions: RequestPermissionRequest['options'] = [
    { optionId: 'exit-plan-bypass', name: 'Yes, and bypass permissions', kind: 'allow_always' },
    { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
    { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
    { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
  ]

  const planSkipOptions: RequestPermissionRequest['options'] = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]

  const services: AcpSessionService[] = []
  afterEach(() => {
    for (const service of services.splice(0)) service.dispose()
  })

  function makeHarness(stubOptions: StubAgentOptions = {}) {
    const client = new FakeAcpClientService({ stubOptions })
    const notifications = new StubNotificationService()
    const permission = new StubPermissionHandler()
    const config = new ConfigurationService()
    const telemetry = new NoopTelemetryService()
    const history = makeHistory()
    const agentDefaults = makeAgentDefaults()
    const svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      permission,
      new StubLoggerService(),
      history,
      new FakeStorage(),
      agentDefaults,
      new StubConfigOptionsCache(),
      FAKE_URI_IDENTITY,
      new AcpAuthGuidanceService(notifications, { executeCommand: async () => undefined } as never),
      stubAcpCodexAutoReviewGuard(),
      new AcpSessionFactory(
        telemetry,
        history,
        agentDefaults,
        new StubSessionChangeTracker(),
        new StubSessionTitleService(),
        makeCompactionStats(),
      ),
      new StubFileService(),
      new StubExtensionMcpServersService(),
      new StubMcpServerEnablementService(),
      new StubAgentMcpConfigService(),
      stubWindowsService(),
      stubEnvSnapshotService(),
      stubAcpModelCandidateService(),
      stubSubProjectService(),
      stubLastSessionCwdServiceForTest(),
      stubClaudeConfigService(),
      stubCodexConfigService(),
    )
    services.push(svc)
    return { svc, client, permission, config }
  }

  async function connectAutomated(
    svc: AcpSessionService,
    decidePermission: AcpAutomationProfile['decidePermission'] = () => undefined,
    agentId = 'claude-code',
    planPolicy: AcpAutomationProfile['planPolicy'] = 'skip',
  ): Promise<IAcpSession> {
    const session = await svc.createSession(agentId, {
      automationProfile: {
        origin: { ...ORIGIN, runDir: RUN_DIR },
        suppressCompletionNotify: true,
        planPolicy,
        decidePermission,
      },
    })
    await session.whenConnected()
    return session
  }

  async function connectManual(svc: AcpSessionService): Promise<IAcpSession> {
    const session = await svc.createSession('claude-code')
    await session.whenConnected()
    return session
  }

  function permissionRequest(
    session: IAcpSession,
    kind: RequestPermissionRequest['toolCall']['kind'] = 'execute',
    locations: readonly { path: string }[] = [],
    requestOptions: RequestPermissionRequest['options'] = options,
  ): RequestPermissionRequest {
    return {
      sessionId: session.id,
      toolCall: {
        toolCallId: 'tc-1',
        title: 'Do something',
        kind,
        ...(locations.length > 0 ? { locations } : {}),
      },
      options: requestOptions,
    } as RequestPermissionRequest
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  /** Asserts the request produced a human card, then dismisses it. */
  async function expectCard(
    svc: AcpSessionService,
    session: IAcpSession,
    params: RequestPermissionRequest,
  ): Promise<AcpPendingPermission> {
    const promise = svc.onRequestPermission(params)
    await tick()
    const pending = session.pendingPermission.get()
    expect(pending).toBeDefined()
    pending!.cancel()
    await expect(promise).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    return pending!
  }

  it('does not auto-approve a configured kind and hides allow_always', async () => {
    const h = makeHarness()
    h.permission.autoApproveResult = {
      outcome: { outcome: 'selected', optionId: 'always' },
    }
    const session = await connectAutomated(h.svc)

    const pending = await expectCard(h.svc, session, permissionRequest(session))

    expect(pending.options.map((option) => option.optionId)).toEqual(['once', 'deny'])
    expect(h.permission.persisted).toEqual([])
  })

  it('auto-selects allow-once for a Claude plan automation session', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    // The personal policy must not matter for automated runs.
    h.config.update(PLAN_PERMISSION_POLICY_KEY, 'manual', ConfigurationTarget.User)
    const session = await connectAutomated(h.svc)

    await expect(
      h.svc.onRequestPermission(permissionRequest(session, 'execute', [], planSkipOptions)),
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    expect(session.pendingPermission.get()).toBeUndefined()
    expect(h.permission.persisted).toEqual([])
  })

  it.each(['execute', 'fetch', 'other'] as const)(
    'auto-selects allow-once for a %s request during Claude planning',
    async (kind) => {
      const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
      const session = await connectAutomated(h.svc)

      await expect(
        h.svc.onRequestPermission(permissionRequest(session, kind, [], planSkipOptions)),
      ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
      expect(session.pendingPermission.get()).toBeUndefined()
      expect(h.permission.persisted).toEqual([])
    },
  )

  it('falls back to the card when planning offers no exact allow-once option', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc)

    const pending = await expectCard(
      h.svc,
      session,
      permissionRequest(
        session,
        'execute',
        [],
        [
          { optionId: 'always', name: 'Always', kind: 'allow_always' },
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      ),
    )
    expect(pending.options.map((option) => option.optionId)).toEqual(['once', 'deny'])
    expect(h.permission.persisted).toEqual([])
  })

  it('keeps the card for a non-plan automation session even with allow-once', async () => {
    const h = makeHarness()
    const session = await connectAutomated(h.svc)

    await expectCard(h.svc, session, permissionRequest(session, 'execute', [], planSkipOptions))
  })

  it('keeps the card for a codex plan automation session even with allow-once', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc, () => undefined, 'codex')

    await expectCard(h.svc, session, permissionRequest(session, 'execute', [], planSkipOptions))
  })

  it('keeps the card when the automation profile pins manual planning', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc, () => undefined, 'claude-code', 'manual')

    await expectCard(h.svc, session, permissionRequest(session, 'execute', [], planSkipOptions))
  })

  it('leaves switch_mode to the fixed bypass exit when allow-once is offered', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc)
    vi.useFakeTimers()
    try {
      const promise = h.svc.onRequestPermission(
        permissionRequest(
          session,
          'switch_mode',
          [],
          [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, ...planOptions],
        ),
      )
      const pending = session.pendingPermission.get()!
      expect(pending.autoResolve?.optionId).toBe('exit-plan-bypass')
      await vi.advanceTimersByTimeAsync(PLAN_AUTO_EXECUTE_DELAY_MS)
      await expect(promise).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' },
      })
      expect(h.permission.persisted).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('arms the fixed bypass exit on a Claude plan-mode automated session', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    // The personal setting must not matter for automated runs.
    h.config.update('acp.plan.autoExecute', 'off', ConfigurationTarget.Memory)
    const session = await connectAutomated(h.svc)
    vi.useFakeTimers()
    try {
      const promise = h.svc.onRequestPermission(
        permissionRequest(session, 'switch_mode', [], planOptions),
      )
      const pending = session.pendingPermission.get()!
      expect(pending.autoResolve?.optionId).toBe('exit-plan-bypass')
      // allow_always stays hidden from the human-facing card.
      expect(pending.options.map((option) => option.optionId)).not.toContain('exit-plan-bypass')

      await vi.advanceTimersByTimeAsync(PLAN_AUTO_EXECUTE_DELAY_MS)
      await expect(promise).resolves.toEqual({
        outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' },
      })
      expect(h.permission.persisted).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to the human card when the agent offers no bypass exit option', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc)

    const pending = await expectCard(
      h.svc,
      session,
      permissionRequest(
        session,
        'switch_mode',
        [],
        [
          { optionId: 'exit-plan-auto', name: 'Yes, and use auto mode', kind: 'allow_always' },
          {
            optionId: 'exit-plan-default',
            name: 'Yes, manually approve edits',
            kind: 'allow_once',
          },
          { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
        ],
      ),
    )
    expect(pending.autoResolve).toBeUndefined()
  })

  it('does not arm the bypass exit for a non-Claude automated plan session', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    const session = await connectAutomated(h.svc, () => undefined, 'codex')

    const pending = await expectCard(
      h.svc,
      session,
      permissionRequest(session, 'switch_mode', [], planOptions),
    )
    expect(pending.autoResolve).toBeUndefined()
  })

  it('auto-selects the option chosen by the automation profile', async () => {
    const h = makeHarness()
    const decidePermission = vi.fn(() => 'once')
    const session = await connectAutomated(h.svc, decidePermission)

    const params = permissionRequest(session, 'edit', [
      { path: `${RUN_DIR}/result.json` },
      { path: `${RUN_DIR}/report.md` },
    ])
    const result = await h.svc.onRequestPermission(params)

    expect(result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(decidePermission).toHaveBeenCalledWith(params)
    expect(session.pendingPermission.get()).toBeUndefined()
    expect(h.permission.persisted).toEqual([])
  })

  it('shows a card when the automation profile declines the request', async () => {
    const h = makeHarness()
    const session = await connectAutomated(h.svc)

    await expectCard(
      h.svc,
      session,
      permissionRequest(session, 'edit', [
        { path: `${RUN_DIR}/result.json` },
        { path: '/repo/src/a.ts' },
      ]),
    )
    await expectCard(
      h.svc,
      session,
      permissionRequest(session, 'edit', [{ path: `${RUN_DIR}/sub/../result.json` }]),
    )
  })

  it('keeps manual sessions on the personal auto-approve / allow_always behavior', async () => {
    const h = makeHarness()
    h.permission.autoApproveResult = {
      outcome: { outcome: 'selected', optionId: 'once' },
    }
    const session = await connectManual(h.svc)

    await expect(h.svc.onRequestPermission(permissionRequest(session, 'execute'))).resolves.toEqual(
      { outcome: { outcome: 'selected', optionId: 'once' } },
    )
    expect(session.pendingPermission.get()).toBeUndefined()

    h.permission.autoApproveResult = undefined
    const promise = h.svc.onRequestPermission(permissionRequest(session, 'edit'))
    await tick()
    const pending = session.pendingPermission.get()!
    expect(pending.options.map((option) => option.optionId)).toEqual(['once', 'always', 'deny'])
    pending.resolve('always')
    await expect(promise).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'always' },
    })
    expect(h.permission.persisted).toEqual(['edit'])
  })

  it('keeps the plan auto-execute countdown on manual sessions', async () => {
    const h = makeHarness({ newSessionConfigOptions: modeConfig('plan') })
    h.config.update('acp.plan.autoExecute', 'auto', ConfigurationTarget.Memory)
    const session = await connectManual(h.svc)

    const promise = h.svc.onRequestPermission(
      permissionRequest(session, 'switch_mode', [], planOptions),
    )
    await tick()
    const pending = session.pendingPermission.get()!
    expect(pending.autoResolve?.optionId).toBe('exit-plan-auto')
    pending.cancel()
    await promise
  })
})
