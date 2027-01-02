/*---------------------------------------------------------------------------------------------
 *  Stage 10 tests for AcpSessionService — resumeSession path. The fake ACP
 *  client wires an in-memory ACP stream pair to a stub Agent so each test can
 *  seed `initialize` and `session/load` behaviour and verify:
 *    - happy path (initialize advertises loadSession=true → session/load applies state)
 *    - capability gate (initialize does not advertise loadSession → reject)
 *    - unknown history id (no agent spawned)
 *    - existing live session reuse (no agent spawned)
 *    - session/load failure → full rollback (no leaked session, conn disposed)
 *    - history.touch on createSession success + on every sendPrompt
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConfigurationService,
  Emitter,
  NoopTelemetryService,
  observableValue,
  StorageScope,
  UriIdentityService,
} from '@universe-editor/platform'
import type {
  IConfigurationService,
  INotification,
  INotificationHandle,
  INotificationService,
  IObservable,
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
  RequestError,
  type Agent,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type Client,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk'
import { AcpForeignWorktreeError, AcpSessionService } from '../acpSessionService.js'
import { AcpCompactionStatsService } from '../acpCompactionStats.js'
import {
  IAcpClientService,
  type IAcpClientConnection,
  type IAcpClientNotificationSink,
} from '../../acpClientService.js'
import type { IAcpAgentRegistry } from '../../acpAgentRegistry.js'
import type { IAcpPermissionHandler } from '../../acpPermissionHandler.js'
import { AcpSessionHistoryService } from '../acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../acpSideTaskIndex.js'
import { AcpAgentDefaultsService } from '../acpAgentDefaultsService.js'
import { AcpAuthGuidanceService } from '../acpAuthGuidanceService.js'
import { stubAcpCodexAutoReviewGuard } from './stubAcpCodexAutoReviewGuard.js'
import { AcpSessionFactory } from '../acpSessionFactory.js'
import { NULL_ACP_MESSAGE_ATTACHMENT_STORE } from '../acpMessageAttachmentStore.js'
import { InMemoryAcpSessionThroughputStore } from '../acpSessionThroughputStore.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'
import { StubConfigOptionsCache } from './stubConfigOptionsCache.js'
import { StubExtensionMcpServersService } from './stubExtensionMcpServers.js'
import { StubMcpServerEnablementService } from './stubMcpServerEnablement.js'
import { StubAgentMcpConfigService } from './stubAgentMcpConfig.js'
import { StubFileService } from './stubFileService.js'
import { StubSessionTitleService } from './stubSessionTitleService.js'
import { createInMemoryAcpPair } from '../../testing/inMemoryAcpPair.js'
import { stubEnvSnapshotService } from './stubEnvSnapshotService.js'
import { stubAcpModelCandidateService } from './stubAcpModelCandidateService.js'
import { stubSubProjectService } from './stubSubProjectService.js'
import { stubLastSessionCwdServiceForTest } from './stubLastSessionCwdService.js'
import { stubClaudeConfigService } from './stubClaudeConfigService.js'
import { stubCodexConfigService } from './stubCodexConfigService.js'
import type { IAcpModelCandidateService } from '../../acpModelCandidateService.js'
import { stubWindowsService } from './stubWindowsService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

const TEST_SYSTEM_PROMPT_APPEND = '## Contract\nwrite result.json'

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

class FakeAgentRegistry implements IAcpAgentRegistry {
  declare readonly _serviceBrand: undefined
  list() {
    return [
      // The fake stands in for the bundled claude fork: automated-session resume
      // re-derives the system-prompt append from the descriptor.
      { id: 'fake', name: 'Fake Agent', command: '/x', args: [], nodeEntry: 'claude' as const },
    ]
  }
  allAgentIds(): readonly string[] {
    // Empty on purpose — these tests exercise createSession/resumeSession in
    // isolation; the protocol-hydrate sweep that consumes allAgentIds() runs
    // through its own dedicated tests with a real ACP pair.
    return []
  }
  get(agentId: string) {
    if (agentId === 'fake') return this.list()[0]!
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
  readonly current: IWorkspace | null
  constructor(folder?: string | IWorkspace['folder']) {
    this.current = folder
      ? ({
          folder:
            typeof folder === 'string' ? ({ fsPath: folder } as IWorkspace['folder']) : folder,
          name: 'ws',
        } as IWorkspace)
      : null
  }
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
  cancelProgress(): void {}
  clearAll(): void {}
  toggleCenter(): void {}
  markAllAsRead(): void {}
}

class StubPermissionHandler implements IAcpPermissionHandler {
  declare readonly _serviceBrand: undefined
  tryAutoApprove(_params: RequestPermissionRequest): RequestPermissionResponse | undefined {
    return undefined
  }
  persistAllow(): void {}
}

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly store = new Map<string, unknown>()
  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope = this._onDidChangeWorkspaceScope.event
  constructor() {
    // Mirror production behaviour: MainStorageService fires onDidChangeWorkspaceScope
    // once on startup. Doing it on a microtask lets the history/defaults services
    // subscribe first (via Event.toPromise) and avoids the 500ms cold-start timeout
    // in _scheduleInitialLoad.
    queueMicrotask(() => this._onDidChangeWorkspaceScope.fire())
  }
  async get<T = unknown>(key: string, _scope?: StorageScope): Promise<T | undefined> {
    return this.store.get(key) as T | undefined
  }
  async set(key: string, value: unknown): Promise<void> {
    this.store.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this.store.delete(key)
  }
  fireWorkspaceScopeChange(): void {
    this._onDidChangeWorkspaceScope.fire()
  }
}

// ---------------------------------------------------------------------------
// Parameterized stub agent + fake AcpClient
// ---------------------------------------------------------------------------

interface FakeAcpClientOptions {
  /** Replace the default initialize result. Default advertises loadSession=true. */
  initializeResult?: Partial<InitializeResponse>
  /** Extra fields merged into the session/new result (default: sessionId only). */
  newSessionResult?: Partial<NewSessionResponse>
  /** Per-call override for session/load result (default: empty object). */
  loadSessionResult?: Partial<LoadSessionResponse>
  /** Throw an RPC error from session/load instead of returning a result. */
  loadSessionError?: { code: number; message: string }
  /** Trigger session/update notifications BEFORE session/load resolves. */
  loadSessionUpdates?: readonly SessionNotification[]
  /** Awaited at the top of session/load — lets a test hold a replay open. */
  loadSessionGate?: () => Promise<void>
  /** Awaited at the top of initialize — lets a test hold a handshake open. */
  initializeGate?: () => Promise<void>
  /** Result for session/set_config_option. Default: `{ configOptions: [] }`. */
  setConfigOptionResult?: { configOptions: readonly SessionConfigOption[] }
}

class StubAgent implements Agent {
  readonly initializeCalls: InitializeRequest[] = []
  readonly newSessionCalls: NewSessionRequest[] = []
  readonly loadSessionCalls: LoadSessionRequest[] = []
  readonly resumeSessionCalls: ResumeSessionRequest[] = []
  readonly promptCalls: PromptRequest[] = []
  readonly cancelCalls: CancelNotification[] = []
  readonly setConfigOptionCalls: SetSessionConfigOptionRequest[] = []
  /** Set by the fake client right after construction so the agent can stream updates. */
  connection?: AgentSideConnection

  constructor(
    private readonly _agentSessionId: string,
    private readonly _opts: FakeAcpClientOptions,
  ) {}

  initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.initializeCalls.push(params)
    const gate = this._opts.initializeGate?.() ?? Promise.resolve()
    return gate.then(
      () =>
        ({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: {} },
          authMethods: [],
          ...(this._opts.initializeResult ?? {}),
        }) as unknown as InitializeResponse,
    )
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.newSessionCalls.push(params)
    return Promise.resolve({
      sessionId: this._agentSessionId,
      ...(this._opts.newSessionResult ?? {}),
    } as unknown as NewSessionResponse)
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.loadSessionCalls.push(params)
    await (this._opts.loadSessionGate?.() ?? Promise.resolve())
    // Stream any pre-load notifications first to verify the routing path.
    if (this.connection) {
      for (const upd of this._opts.loadSessionUpdates ?? []) {
        await this.connection.sessionUpdate(upd)
      }
    }
    if (this._opts.loadSessionError) {
      throw new RequestError(this._opts.loadSessionError.code, this._opts.loadSessionError.message)
    }
    return (this._opts.loadSessionResult ?? {}) as unknown as LoadSessionResponse
  }

  /**
   * The hot-reconnect path (waking a dormant session, recovering a crash) uses
   * `session/resume`, not `session/load`. Tracked separately so a test can tell
   * the two entry points apart. Deliberately streams no updates: replaying the
   * transcript onto an already-populated timeline is its own concern, and
   * conflating it here would just assert the fake's own behaviour.
   */
  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    this.resumeSessionCalls.push(params)
    return (this._opts.loadSessionResult ?? {}) as unknown as ResumeSessionResponse
  }

  prompt(params: PromptRequest): Promise<PromptResponse> {
    this.promptCalls.push(params)
    // Never resolves — exercises sendPrompt without us having to manage it.
    return new Promise<never>(() => {})
  }

  cancel(params: CancelNotification): Promise<void> {
    this.cancelCalls.push(params)
    return Promise.resolve()
  }

  setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    this.setConfigOptionCalls.push(params)
    return Promise.resolve(
      (this._opts.setConfigOptionResult ?? { configOptions: [] }) as SetSessionConfigOptionResponse,
    )
  }

  authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse | void> {
    return Promise.resolve()
  }
}

interface ConnectedSession {
  readonly sink: IAcpClientNotificationSink
  readonly agent: StubAgent
  readonly clientConn: ClientSideConnection
  readonly pair: ReturnType<typeof createInMemoryAcpPair>
}

class FakeAcpClientService implements IAcpClientService {
  declare readonly _serviceBrand: undefined
  readonly connected: ConnectedSession[] = []
  readonly connectArgs: {
    agentId: string
    cwd: string | undefined
    authority: string | undefined
  }[] = []
  /** When true, the next connect() rejects — simulates the pool's bounded
   *  initialize handshake timing out (or any spawn/handshake failure). */
  failConnect = false
  /** Error thrown by connect() when {@link failConnect} is set. Lets a test
   *  distinguish a generic stall from the agent's `resourceNotFound` verdict. */
  connectError: unknown
  private _agentSeq = 0
  private _sink: IAcpClientNotificationSink | undefined

  constructor(private readonly _opts: FakeAcpClientOptions = {}) {}

  setNotificationSink(sink: IAcpClientNotificationSink): void {
    this._sink = sink
  }

  drainAll(): void {}
  killConnectionFor(): void {}

  /**
   * Simulate "connection closed without going through session.close()" —
   * e.g. pool grace expiry, agent crash, drainAll. Closes both writable
   * sides of the in-memory pair so the SDK detects EOF and aborts the
   * ClientSideConnection's signal, which fires AcpSession's onClose listener.
   */
  async simulateConnectionAbort(idx: number): Promise<void> {
    const entry = this.connected[idx]
    if (!entry) throw new Error(`no connection at ${idx}`)
    await entry.pair.clientStream.writable.close().catch(() => {})
    await entry.pair.agentStream.writable.close().catch(() => {})
    // Let the SDK read loops see EOF and abort their signals.
    const deadline = Date.now() + 500
    while (!entry.clientConn.signal.aborted) {
      if (Date.now() > deadline) throw new Error('connection signal did not abort in time')
      await new Promise((r) => setTimeout(r, 5))
    }
  }

  async connect(
    agentId: string,
    options?: { cwd?: string; leaseFor?: string; authority?: string },
  ): Promise<IAcpClientConnection> {
    const sink = this._sink
    if (!sink) throw new Error('FakeAcpClientService.connect: sink not installed')
    this.connectArgs.push({ agentId, cwd: options?.cwd, authority: options?.authority })
    if (this.failConnect) {
      throw this.connectError ?? new Error('ACP initialize timed out after 1ms')
    }
    const agentSessionId = `agent-${++this._agentSeq}`
    const pair = createInMemoryAcpPair()
    const agent = new StubAgent(agentSessionId, this._opts)
    const agentConn = new AgentSideConnection(() => agent, pair.agentStream)
    agent.connection = agentConn
    const clientImpl: Client = {
      requestPermission: (params) => sink.onRequestPermission(params),
      sessionUpdate: async (params) => {
        sink.onSessionUpdate(params)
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
    this.connected.push({ sink, agent, clientConn, pair })
    return {
      conn: clientConn,
      initializeResult,
      attachSession: (): void => {},
      dispose: (): void => {
        void pair.clientStream.writable.close().catch(() => {})
        void pair.agentStream.writable.close().catch(() => {})
      },
    }
  }
}

// ---------------------------------------------------------------------------
// Helper: build a service with a freshly-instantiated history service.
// ---------------------------------------------------------------------------

function buildService(
  opts: FakeAcpClientOptions = {},
  workspaceFolder?: string | IWorkspace['folder'],
  candidates: IAcpModelCandidateService = stubAcpModelCandidateService(),
  throughputStore?: InMemoryAcpSessionThroughputStore,
): {
  svc: AcpSessionService
  client: FakeAcpClientService
  history: AcpSessionHistoryService
  agentDefaults: AcpAgentDefaultsService
  notifications: StubNotificationService
  storage: FakeStorage
  config: IConfigurationService
} {
  const client = new FakeAcpClientService(opts)
  const config: IConfigurationService = new ConfigurationService()
  const telemetry: ITelemetryService = new NoopTelemetryService()
  const notifications = new StubNotificationService()
  const storage = new FakeStorage()
  const history = new AcpSessionHistoryService(
    storage,
    new FakeWorkspaceService(),
    telemetry,
    new StubLoggerService(),
    FAKE_URI_IDENTITY,
    new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
  )
  const agentDefaults = new AcpAgentDefaultsService(
    new FakeStorage(),
    new FakeWorkspaceService(),
    telemetry,
    new StubLoggerService(),
  )
  const svc = new AcpSessionService(
    client,
    new FakeAgentRegistry(),
    new FakeWorkspaceService(workspaceFolder),
    config,
    notifications,
    telemetry,
    new StubPermissionHandler(),
    new StubLoggerService(),
    history,
    storage,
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
      new AcpCompactionStatsService(
        new FakeStorage(),
        new NoopTelemetryService(),
        new StubLoggerService(),
      ),
      NULL_ACP_MESSAGE_ATTACHMENT_STORE,
      undefined,
      throughputStore ?? new InMemoryAcpSessionThroughputStore(),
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
  return { svc, client, history, agentDefaults, notifications, storage, config }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AcpSessionService — historyId routing (editor restart)', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('uses sessionIdOnAgent as both AcpSession.id and the history entry id', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    const session = await svc.createSession()
    await session.whenConnected()
    const entryId = built.history.list()[0]?.id
    expect(entryId).toBeDefined()
    expect(session.sessionIdOnAgent.get()).toBe(entryId)
  })

  it('getById returns the live session by its sessionId', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    const a = await svc.createSession()
    await new Promise((r) => setTimeout(r, 5))
    const b = await svc.createSession()
    // Local-id routing works before the handshake, but drain it so the
    // background connect doesn't attach onto a disposed service in afterEach.
    await a.whenConnected()
    await b.whenConnected()
    expect(svc.getById(a.id)?.id).toBe(a.id)
    expect(svc.getById(b.id)?.id).toBe(b.id)
  })

  it('getById returns undefined when no live session matches', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    expect(svc.getById('nope')).toBeUndefined()
  })

  it('resumeSession yields a session whose id matches the resumed entry', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    built.history.setHistoryHasMessages(sessionId)
    await svc.closeSession(original.id)
    const resumed = await svc.resumeSession(sessionId)
    expect(resumed.id).toBe(sessionId)
    expect(svc.getById(sessionId)?.id).toBe(resumed.id)
  })

  it('restores the runDir permission scope of a resumed automated session', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const automation = {
      triggerId: 'swarm-triage',
      triggerName: 'Swarm 分诊',
      eventKey: 'swarm:42',
      runId: 'run-1',
    }
    const original = await svc.createSession('fake', {
      automationProfile: {
        origin: { ...automation, runDir: '/userData/triggers/runs/run-1' },
        suppressCompletionNotify: true,
        planPolicy: 'manual',
        decidePermission: () => undefined,
      },
    })
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    expect(built.history.get(sessionId)?.automation).toEqual({
      ...automation,
      runDir: '/userData/triggers/runs/run-1',
    })
    built.history.setHistoryHasMessages(sessionId)
    await svc.closeSession(original.id)
    const resumed = await svc.resumeSession(sessionId)
    expect(resumed.automation).toEqual({
      ...automation,
      runDir: '/userData/triggers/runs/run-1',
    })
    expect(resumed.automationRunDir).toBe('/userData/triggers/runs/run-1')
    expect(resumed.automationProfile?.planPolicy).toBe('skip')
  })

  it('re-adds the static output contract to an automated session resume', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const automation = {
      triggerId: 'swarm-triage',
      triggerName: 'Swarm 分诊',
      eventKey: 'swarm:42',
      runId: 'run-1',
    }
    const original = await svc.createSession('fake', {
      automationProfile: {
        origin: {
          ...automation,
          runDir: '/userData/triggers/runs/run-1',
          systemPromptAppend: TEST_SYSTEM_PROMPT_APPEND,
        },
        systemPromptAppend: TEST_SYSTEM_PROMPT_APPEND,
        suppressCompletionNotify: true,
        planPolicy: 'manual',
        decidePermission: () => undefined,
      },
    })
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    built.history.setHistoryHasMessages(sessionId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(sessionId)

    expect(resumed.systemPromptAppend).toBe(TEST_SYSTEM_PROMPT_APPEND)
    expect(built.client.connected[1]!.agent.loadSessionCalls[0]?._meta).toMatchObject({
      systemPrompt: { append: TEST_SYSTEM_PROMPT_APPEND },
    })
  })

  it('leaves systemPrompt off a non-automated session resume', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession('fake')
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    built.history.setHistoryHasMessages(sessionId)
    await svc.closeSession(original.id)

    await svc.resumeSession(sessionId)

    expect(built.client.connected[1]!.agent.loadSessionCalls[0]?._meta).not.toHaveProperty(
      'systemPrompt',
    )
  })

  it('refuses to resume a session whose cwd differs from the open workspace (split-brain guard)', async () => {
    // Open folder is /repo/main; the session belongs to a sibling worktree.
    const built = buildService({ loadSessionResult: {} }, '/repo/main')
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'foreign-1',
      title: 'from worktree',
      cwd: '/repo/wt1',
    })
    await expect(svc.resumeSession('foreign-1')).rejects.toBeInstanceOf(AcpForeignWorktreeError)
    // No agent process must be spawned for a foreign-worktree session.
    expect(built.client.connectArgs).toHaveLength(0)
  })

  it('resumes a session whose cwd matches the open workspace', async () => {
    const built = buildService({ loadSessionResult: {} }, '/repo/main')
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    // createSession recorded cwd = /repo/main (matches the open folder).
    expect(built.history.get(sessionId)?.cwd).toBe('/repo/main')
    built.history.setHistoryHasMessages(sessionId)
    await svc.closeSession(original.id)
    const resumed = await svc.resumeSession(sessionId)
    expect(resumed.id).toBe(sessionId)
  })

  it('resumes a remote legacy row (no authority) by inferring the current workspace authority', async () => {
    const remoteFolder = {
      fsPath: '/home/dev',
      scheme: 'remote-ssh',
      authority: 'wsl+ubuntu-24.04',
    } as unknown as IWorkspace['folder']
    const built = buildService({ loadSessionResult: {} }, remoteFolder)
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'remote-legacy',
      title: 'remote session',
      cwd: '/home/dev',
    })
    const resumed = await svc.resumeSession('remote-legacy')
    expect(resumed.id).toBe('remote-legacy')
    // The effective authority (not entry.authority, which is absent) must reach connect.
    expect(built.client.connectArgs.at(-1)?.authority).toBe('wsl+ubuntu-24.04')
  })

  it('resumeSessionReadOnly loads a foreign session without spawning split-brain', async () => {
    // Open folder is /repo/main; the foreign session belongs to /repo/wt1.
    const built = buildService({ loadSessionResult: {} }, '/repo/main')
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'foreign-ro',
      title: 'from worktree',
      cwd: '/repo/wt1',
    })
    // Live resume is refused (guard), but the read-only preview is allowed.
    await expect(svc.resumeSession('foreign-ro')).rejects.toBeInstanceOf(AcpForeignWorktreeError)
    const ro = await svc.resumeSessionReadOnly('foreign-ro')
    expect(ro.readOnly).toBe(true)
    expect(ro.id).toBe('foreign-ro')
    // Registered so getById hits, but NOT made the active session.
    expect(svc.getById('foreign-ro')?.id).toBe('foreign-ro')
    expect(svc.activeSession.get()).toBeUndefined()
    // It connected against the session's OWN cwd, not the open folder.
    expect(built.client.connectArgs.at(-1)?.cwd).toBe('/repo/wt1')
  })

  it('resumeSessionReadOnly: sendPrompt / setConfigOption are no-ops', async () => {
    const built = buildService({ loadSessionResult: {} }, '/repo/main')
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'foreign-ro2',
      title: 'from worktree',
      cwd: '/repo/wt1',
    })
    const ro = await svc.resumeSessionReadOnly('foreign-ro2')
    const before = ro.timeline.get().length
    await ro.sendPrompt('hello')
    // No user message appended — the prompt was suppressed.
    expect(ro.timeline.get().length).toBe(before)
  })
})

describe('AcpSessionService — history wiring', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('createSession records the new session in history with cwd', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    const session = await svc.createSession()
    await session.whenConnected()
    const entries = built.history.list()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.agentId).toBe('fake')
    expect(entries[0]?.sessionIdOnAgent).toBe('agent-1')
    expect(entries[0]?.title).toBe(session.title)
    // FakeWorkspaceService has no folder open, so cwd should be absent.
    expect('cwd' in (entries[0] ?? {})).toBe(false)
  })

  it('sendPrompt bumps the history entry to the head of the LRU', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    const a = await svc.createSession()
    await new Promise((r) => setTimeout(r, 5))
    const b = await svc.createSession()
    await a.whenConnected()
    await b.whenConnected()
    const aId = a.sessionIdOnAgent.get()!
    const bId = b.sessionIdOnAgent.get()!
    expect(built.history.list().map((e) => e.sessionIdOnAgent)).toEqual([bId, aId])
    await new Promise((r) => setTimeout(r, 5))
    // Bumping `a` via sendPrompt: history.touch() runs synchronously at the
    // start of sendPrompt's dispatch (the connection is ready). We cancel the
    // never-resolving prompt afterwards. Note: sendPrompt also derives the title
    // from the first prompt — so we assert by id (stable) rather than by title.
    void a.sendPrompt('hi')
    expect(built.history.list().map((e) => e.sessionIdOnAgent)).toEqual([aId, bId])
    await a.cancelTurn()
  })
})

describe('AcpSessionService.resumeSession — happy path', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('rejects on unknown historyId without spawning an agent', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    await expect(svc.resumeSession('bogus')).rejects.toThrow(/Unknown agent session id/)
    expect(built.client.connected).toHaveLength(0)
  })

  it('reuses an already-live session if its sessionIdOnAgent matches', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    expect(built.client.connected).toHaveLength(1)
    svc.setActive(original.id)
    const resumed = await svc.resumeSession(historyId)
    expect(resumed.id).toBe(original.id)
    expect(built.client.connected).toHaveLength(1)
    expect(svc.activeSession.get()?.id).toBe(original.id)
  })

  it('spawns a fresh agent and applies session/load state when capability=true', async () => {
    const configFixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'opus',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    }
    const built = buildService({
      loadSessionResult: { configOptions: [configFixture] },
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)
    expect(svc.sessions.get()).toHaveLength(0)

    const resumed = await svc.resumeSession(historyId)
    expect(resumed.agentId).toBe('fake')
    expect(svc.sessions.get()).toHaveLength(1)
    expect(svc.activeSession.get()?.id).toBe(resumed.id)
    const opts = resumed.configOptions.get()
    expect(opts.find((o) => o.id === 'model')?.currentValue).toBe('opus')
    // The resumed agent is the SECOND connection created by the fake client.
    expect(built.client.connected[1]?.agent.loadSessionCalls).toHaveLength(1)
  })

  it('tolerates an empty session/load result (no state to apply)', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)
    const resumed = await svc.resumeSession(historyId)
    expect(resumed.configOptions.get()).toEqual([])
  })

  it('does not mistake a pinned MCP selection for drift and reload on resume', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.config.update('acp.mcpServers', {
      fs: { command: 'node', args: [] },
      docs: { command: 'node', args: [] },
    })
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-pinned',
      title: 'pinned',
      hasMessages: true,
      mcpServerNames: ['fs'],
    })

    const resumed = await svc.resumeSession('agent-pinned', { activate: false })

    expect(resumed.status.get()).toBe('idle')
    expect(resumed.mcpServerSelection.get()).toEqual(['fs'])
    expect(
      built.client.connected[0]!.agent.loadSessionCalls[0]!.mcpServers.map((m) => m.name),
    ).toEqual(['fs'])
    // The drift autorun runs synchronously when wired. Recording the attach
    // snapshot after it made a pinned row look drifted and triggered a real
    // close+resume (toast + active-pointer steal) right after resume.
    expect(
      built.notifications.captured.filter((n) => n.message.includes('MCP servers changed')),
    ).toHaveLength(0)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(svc.activeSession.get()).toBeUndefined()
    expect(built.client.connected).toHaveLength(1)
  })

  it('defaults a resumed row without a recorded display mode to onlyMessage', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'legacy-no-mode', title: 'legacy' })

    const resumed = await svc.resumeSession('legacy-no-mode')

    expect(resumed.collapseMode.get()).toBe('onlyMessage')
    expect(built.history.get('legacy-no-mode')?.collapseMode).toBe('onlyMessage')
  })

  it('seeds the usage arc from the persisted snapshot on resume', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // Mirror a usage snapshot onto history as a live session would, then close.
    built.history.setHistoryUsage(historyId, {
      used: 4321,
      size: 100_000,
      cost: { amount: 0.5, currency: 'USD' },
    })
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // session/load replay emits no usage_update — the arc must come from the snapshot.
    expect(resumed.usage.get()).toEqual({
      used: 4321,
      size: 100_000,
      cost: { amount: 0.5, currency: 'USD' },
    })
  })

  it('a live usage_update overrides the seeded snapshot after resume', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-1',
          update: { sessionUpdate: 'usage_update', used: 9000, size: 100_000 },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryUsage(historyId, { used: 1, size: 100_000 })
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // The seed sets used:1 in the constructor; a live usage_update streamed
    // during replay must win (applyUpdate sets unconditionally).
    expect(resumed.usage.get()?.used).toBe(9000)
  })

  it('seeds the plan bar from the persisted snapshot on resume', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // Mirror a plan snapshot onto history as a live session would, then close.
    built.history.setHistoryPlan(historyId, [
      { content: 'step one', status: 'completed' },
      { content: 'step two', status: 'in_progress', priority: 'high' },
    ])
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // session/load replay emits no plan update (codex) — the bar must come
    // from the snapshot.
    expect(resumed.plan.get()).toEqual([
      { content: 'step one', status: 'completed' },
      { content: 'step two', status: 'in_progress', priority: 'high' },
    ])
  })

  it('a plan update streamed during replay overrides the seeded snapshot', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'replayed', priority: 'medium', status: 'pending' }],
          },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryPlan(historyId, [{ content: 'seeded', status: 'pending' }])
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // The seed lands in the constructor; a plan update streamed during replay
    // (claude's TodoWrite replay) must win — applyUpdate is last-wins.
    expect(resumed.plan.get().map((e) => e.content)).toEqual(['replayed'])
  })

  it('resumes with an empty plan when the history row has no snapshot', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    expect(resumed.plan.get()).toEqual([])
  })

  it('never shows or mirrors the forked baseline plan on a side-task resume', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          // The fork rebuilds its taskState from the inherited Task* results and
          // publishes a full snapshot per result while session/load replays the
          // baseline (vendor acp-agent.ts:12826).
          sessionId: 'agent-side-plan',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
          },
        },
        {
          // The side task's first own prompt — the anchor that ends the baseline.
          sessionId: 'agent-side-plan',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'explain this' },
            messageId: 'anchor-msg',
          } as never,
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-side-plan',
      title: 'side chat',
      sideTaskOf: 'agent-parent',
      sideTaskAnchorMessageId: 'anchor-msg',
    })

    const side = await svc.resumeSession('agent-side-plan')
    expect(side.plan.get()).toEqual([])
    expect(built.history.get('agent-side-plan')?.plan).toBeUndefined()

    // The fork re-publishes the accumulated taskState at the top of every prompt
    // (vendor acp-agent.ts:3746) — after endHistoryReplay, so the gate is gone.
    // The inherited entry must stay out of the bar AND out of the mirror (which
    // would otherwise reseed it through initState.plan on the next reopen).
    built.client.connected.at(-1)!.sink.onSessionUpdate({
      sessionId: 'agent-side-plan',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'parent task A', priority: 'medium', status: 'pending' },
          { content: 'side task own step', priority: 'medium', status: 'pending' },
        ],
      },
    })
    expect(side.plan.get().map((e) => e.content)).toEqual(['side task own step'])
    expect(built.history.get('agent-side-plan')?.plan?.map((e) => e.content)).toEqual([
      'side task own step',
    ])
  })

  it('drops a stale baseline plan mirrored on a side-task row before the ledger existed', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-side-stale',
          update: {
            sessionUpdate: 'plan',
            entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
          },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    // A row an older build mirrored the parent's plan onto: the snapshot is
    // seeded into the session before the gate drops the replay's own copy, and
    // nothing else would clear it until the next prompt.
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-side-stale',
      title: 'side chat',
      sideTaskOf: 'agent-parent',
    })
    built.history.setHistoryPlan('agent-side-stale', [
      { content: 'parent task A', status: 'pending' },
    ])

    const side = await svc.resumeSession('agent-side-stale')
    expect(side.plan.get()).toEqual([])
    expect(built.history.get('agent-side-stale')?.plan).toBeUndefined()
  })

  it('routes session/update notifications streamed DURING session/load to the resumed session', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          // The resumed session keeps its original sessionIdOnAgent ('agent-1'),
          // NOT the fake-client's internal _agentSeq counter — session/load is
          // explicitly designed to revive an existing id.
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replayed history' },
          },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)
    const resumed = await svc.resumeSession(historyId)
    const msgs = resumed.messages.get()
    expect(msgs.length).toBe(1)
    expect(msgs[0]?.text).toBe('replayed history')
  })

  it('flags isReplayingHistory only while session/load replays, clearing it afterwards', async () => {
    // The session is registered (getById hits → ChatBody renders) BEFORE the
    // history replays, so without this flag the UI flashes the empty-session hint
    // until the timeline fills. isReplayingHistory must be true during the replay
    // window and false once it settles, and never set for a fresh session.
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replayed history' },
          },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    // A freshly-created session never enters the replay state.
    expect(original.isReplayingHistory.get()).toBe(false)
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // After resume settles the flag is cleared; the timeline carries the replay.
    expect(resumed.isReplayingHistory.get()).toBe(false)
    expect(resumed.messages.get().map((m) => m.text)).toEqual(['replayed history'])
  })

  it('filters retracted user messages (and the trailing interruption marker) out of the resume replay', async () => {
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'cancelled prompt' },
            messageId: 'retracted-1',
          } as never,
        },
        {
          // The SDK writes the interruption marker as a separate user message
          // right after the interrupted one — dropped via the one-shot skip.
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '[Request interrupted by user]' },
            messageId: 'interrupted-marker',
          } as never,
        },
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'kept prompt' },
            messageId: 'kept-1',
          } as never,
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.addRetractedMessageId(historyId, 'retracted-1')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    expect(resumed.messages.get().map((m) => `${m.role}:${m.text}`)).toEqual(['user:kept prompt'])
  })
})

describe('AcpSessionService.resumeSession — replay serialization', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  /** Poll until `cond` holds; throws rather than hanging the whole suite. */
  async function until(cond: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 2000
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 2))
    }
  }

  /** Let every already-scheduled task run, without asserting on elapsed time. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
  }

  /** Seed `count` history rows by creating and closing that many sessions. */
  async function seedHistory(
    built: ReturnType<typeof buildService>,
    count: number,
  ): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const session = await built.svc.createSession()
      await session.whenConnected()
      ids.push(session.sessionIdOnAgent.get()!)
      built.history.setHistoryHasMessages(session.sessionIdOnAgent.get()!)
      await built.svc.closeSession(session.id)
    }
    return ids
  }

  it('holds the second replay until the first finishes', async () => {
    // A session/load streams a whole transcript into the view model in one
    // burst. On an editor restart with several session tabs open they would all
    // fire in the same frame, multiplying the peak resident bytes by the number
    // of tabs — the shape of the renderer OOM this guards.
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let loadsStarted = 0
    const built = buildService({
      loadSessionResult: {},
      loadSessionGate: async () => {
        loadsStarted++
        if (loadsStarted === 1) await firstHeld
      },
    })
    svc = built.svc
    await built.history.initialize()
    const [firstId, secondId] = await seedHistory(built, 2)

    const first = svc.resumeSession(firstId!)
    const second = svc.resumeSession(secondId!)

    await until(() => loadsStarted === 1, 'the first session/load to start')
    // Both resumes have their own connection by now, so the second is parked on
    // the replay queue rather than merely still spawning.
    await until(() => built.client.connected.length === 4, 'both resume connections')
    await settle()
    expect(loadsStarted).toBe(1)
    // The queued session is registered and already armed for its replay — a
    // notification arriving while it waits must meet a session that knows it is
    // replaying, not one still looking like a fresh empty chat.
    const queued = svc.getById(secondId!)
    expect(queued).toBeDefined()
    expect(queued!.isReplayingHistory.get()).toBe(true)

    releaseFirst()
    await Promise.all([first, second])
    expect(loadsStarted).toBe(2)
  })

  it('still overlaps the spawn/initialize handshakes', async () => {
    // Only the transcript burst is serialized. If the queue wrapped the whole
    // resume, restoring N tabs would cost N handshakes back to back — seconds
    // of dead time each, for work that carries no memory risk. Both handshakes
    // being in flight at once is exactly what that costs; if they were
    // serialized the second would never start and the wait below would throw.
    let armed = false
    let handshakesInFlight = 0
    let releaseHandshakes!: () => void
    const handshakesHeld = new Promise<void>((resolve) => {
      releaseHandshakes = resolve
    })
    const built = buildService({
      loadSessionResult: {},
      initializeGate: async () => {
        if (!armed) return
        handshakesInFlight++
        await handshakesHeld
      },
    })
    svc = built.svc
    await built.history.initialize()
    // Seed first: seeding needs handshakes of its own to complete.
    const [firstId, secondId] = await seedHistory(built, 2)

    armed = true
    const first = svc.resumeSession(firstId!)
    const second = svc.resumeSession(secondId!)
    await until(() => handshakesInFlight === 2, 'both handshakes to be in flight at once')

    releaseHandshakes()
    await Promise.all([first, second])
  })
})

describe('AcpSessionService.resumeSession — failure paths', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('rejects when the agent does not advertise loadSession capability', async () => {
    const built = buildService({
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: {} },
      } as Partial<InitializeResponse>,
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await expect(svc.resumeSession(historyId)).rejects.toThrow(/does not advertise.*loadSession/)
    expect(svc.sessions.get()).toHaveLength(0)
    expect(built.notifications.captured.length).toBe(1)
  })

  it('rolls back to no session when session/load fails (and the partial entry is disposed)', async () => {
    const built = buildService({
      loadSessionError: { code: -32603, message: 'agent went sideways' },
    })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await expect(svc.resumeSession(historyId)).rejects.toThrow(/agent went sideways/)
    expect(svc.sessions.get()).toHaveLength(0)
    expect(svc.activeSession.get()).toBeUndefined()
    expect(built.notifications.captured.length).toBe(1)
    expect(built.notifications.captured[0]?.message).toMatch(/Failed to resume/)
  })

  it('reuses and wakes a same-id session the idle reaper sealed, instead of building a second one', async () => {
    // The connection-pool grace timer, drainAll(), the idle reaper and agent
    // crashes all flip a live AcpSession to status='closed' WITHOUT removing it
    // from _sessions (the onClose listener in acpSession.ts is the only
    // handler). Such a session is DORMANT, not gone: its timeline, config and
    // resumable durable id are all intact.
    //
    // Building a replacement for it was the root cause of the "clicking a row
    // in the session list does nothing" bug: a resumed session's local id ===
    // its agent id, so `_sessionStore.replace` could not always purge the stale
    // instance, _sessions ended up with two entries for the same id, and
    // AcpSessionRegistry.find's insertion-order lookup routed every replayed
    // notification to the ghost. resumeSession must reuse the instance and wake
    // it through the ordinary recovery channel.
    const built = buildService({
      loadSessionUpdates: [
        {
          sessionId: 'agent-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'replayed' },
          },
        },
      ],
      loadSessionResult: {},
    })
    svc = built.svc
    await built.history.initialize()
    // Seed a durable history entry (agent id 'agent-1') via create+connect.
    const created = await svc.createSession()
    await created.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(created.id)
    // Resume it: original.id === historyId === 'agent-1' (connection #2).
    const original = await svc.resumeSession(historyId)
    expect(original.id).toBe(historyId)
    expect(svc.sessions.get()).toHaveLength(1)

    // Its connection dies without going through closeSession (connection #2) —
    // the idle seal: closed status, but revivable.
    await built.client.simulateConnectionAbort(1)
    expect(original.status.get()).toBe('closed')
    expect(original.isDormant.get()).toBe(true)
    expect(svc.sessions.get()).toHaveLength(1)

    const resumed = await svc.resumeSession(historyId)
    // Same instance, reused — no ghost for the registry to route to.
    expect(resumed).toBe(original)
    expect(svc.sessions.get()).toHaveLength(1)
    expect(svc.getById(historyId)).toBe(resumed)
    expect(svc.activeSession.get()).toBe(resumed)
    // The wake rides the recovery channel: it re-handshakes over session/resume
    // (not another session/load, which is what building a second instance would
    // have done) and lands the session back in a usable state on the SAME object.
    const deadline = Date.now() + 2000
    while (resumed.isDormant.get()) {
      if (Date.now() > deadline) throw new Error('session never woke')
      await new Promise((r) => setTimeout(r, 5))
    }
    await resumed.whenConnected()
    // 'idle', not merely 'not closed' — a wake whose reconnect exhausted its
    // budget lands on 'errored', which must not pass for a successful wake.
    expect(resumed.status.get()).toBe('idle')
    expect(resumed.recoveryState.get()).toBeUndefined()
    expect(built.client.connected.at(-1)?.agent.resumeSessionCalls).toHaveLength(1)
    // Only the first resume replayed onto the timeline; the wake did not
    // duplicate it, because there was no second instance to load into.
    expect(resumed.messages.get().map((m) => m.text)).toEqual(['replayed'])
  })

  it('surfaces a connect/initialize stall as an error and self-heals the dedup cache', async () => {
    // Repro for the "switch to the 2nd restored session → spins forever, never
    // errors, switching does nothing" bug. A connect()/initialize handshake that
    // never settles used to leave `_resumingBySessionId` poisoned: every later
    // resume returned the same dead promise (no spawn, no error). connect() now
    // rejects on a bounded handshake, and resumeSession's `finally` must clear
    // the in-flight entry so a retry genuinely retries.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession() // connect #1 — succeeds
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    built.client.failConnect = true
    await expect(svc.resumeSession(historyId)).rejects.toThrow(/timed out/)
    // A second attempt must re-run connect() (cache cleared), not dedupe onto the
    // already-rejected promise.
    await expect(svc.resumeSession(historyId)).rejects.toThrow(/timed out/)

    // create + two resume attempts = three connect() calls.
    expect(built.client.connectArgs.length).toBe(3)
    expect(svc.sessions.get()).toHaveLength(0)
    expect(
      built.notifications.captured.filter((n) => /Failed to resume/.test(n.message)).length,
    ).toBe(2)

    // Once the underlying stall clears, a fresh resume succeeds — proving the
    // cache never wedged the session permanently.
    built.client.failConnect = false
    const resumed = await svc.resumeSession(historyId)
    expect(resumed.id).toBe(historyId)
    expect(svc.getById(historyId)?.id).toBe(historyId)
  })

  it('discards an empty session silently when resume fails (no notification, history removed)', async () => {
    // Repro for bug2: a session created but never messaged (hasMessages=false)
    // cannot be resumed after a restart — the agent never persisted it. Instead
    // of surfacing an error, resumeSession must drop the history row and stay
    // silent so the editor tab can close itself with no "Failed to resume" toast.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    // Seed the transcriptless row directly: closeSession now drops an empty
    // row, but the row still reaches resume if it is added after load (and the
    // failure policy below must stay defensive).
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-empty',
      title: 'Agent',
      hasMessages: false,
    })
    const historyId = 'agent-empty'
    expect(built.history.get(historyId)).toBeDefined()

    // Simulate the post-restart agent that no longer knows this session.
    built.client.failConnect = true
    const closed: string[] = []
    svc.onDidCloseSession((id) => closed.push(id))

    await expect(svc.resumeSession(historyId)).rejects.toThrow()
    // No live session leaked.
    expect(svc.sessions.get()).toHaveLength(0)
    // The empty session was discarded from history (leaves the session list).
    expect(built.history.get(historyId)).toBeUndefined()
    // No error notification was shown to the user.
    expect(built.notifications.captured.filter((n) => /Failed to resume/.test(n.message))).toEqual(
      [],
    )
  })

  it('discards a session the agent reports as not found, even with hasMessages set', async () => {
    // The hydrate sweep imports rows via `session/list` → `bulkMergeFromAgent`,
    // which never writes `hasMessages` (the protocol reports no message count).
    // Such a row can still be an empty shell: the CLI wrote only sidecar
    // metadata (`last-prompt` / `ai-title`) because the turn produced nothing,
    // so the transcript holds zero user/assistant lines and resume can only
    // answer resourceNotFound. `hasMessages: true` here stands in for "the flag
    // says nothing useful" — it must NOT keep a dead row in the session list.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)
    expect(built.history.get(historyId)).toBeDefined()

    built.client.failConnect = true
    built.client.connectError = Object.assign(new Error(`Resource not found: ${historyId}`), {
      code: -32002,
    })

    await expect(svc.resumeSession(historyId)).rejects.toThrow(/Resource not found/)
    expect(svc.sessions.get()).toHaveLength(0)
    expect(built.history.get(historyId)).toBeUndefined()
    expect(built.notifications.captured.filter((n) => /Failed to resume/.test(n.message))).toEqual(
      [],
    )
  })

  it('keeps the row and surfaces the error when a real session fails for another reason', async () => {
    // Guard for the case above: only the agent's authoritative not-found may
    // discard a row. A crash / stall is recoverable, so the row must survive and
    // the user must see something to retry.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    built.client.failConnect = true

    await expect(svc.resumeSession(historyId)).rejects.toThrow(/timed out/)
    expect(built.history.get(historyId)).toBeDefined()
    expect(
      built.notifications.captured.filter((n) => /Failed to resume/.test(n.message)),
    ).not.toEqual([])
  })

  it('keeps an empty side-task row when the resume fails transiently', async () => {
    // An empty side task carries the same `hasMessages: false` as the silently
    // discarded empty session above, but the agent holds its forked baseline —
    // dropping the row would hide the task from the parent's side-task bar with
    // no way back, when a retry would have worked.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-side-empty',
      title: 'side chat',
      hasMessages: false,
      sideTaskOf: 'agent-parent',
    })

    built.client.failConnect = true

    await expect(svc.resumeSession('agent-side-empty')).rejects.toThrow(/timed out/)
    expect(svc.sessions.get()).toHaveLength(0)
    expect(built.history.get('agent-side-empty')?.sideTaskOf).toBe('agent-parent')
    expect(
      built.notifications.captured.filter((n) => /Failed to resume/.test(n.message)),
    ).not.toEqual([])
  })

  it('still discards an empty side-task row the agent reports as not found', async () => {
    // The not-found verdict is authoritative and outranks the side-task
    // carve-out: the forked baseline is gone on the agent side too, so the row
    // would only be a dead entry in the parent's side-task list.
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    built.history.add({
      agentId: 'fake',
      sessionIdOnAgent: 'agent-side-lost',
      title: 'side chat',
      hasMessages: false,
      sideTaskOf: 'agent-parent',
    })

    built.client.failConnect = true
    built.client.connectError = Object.assign(new Error('Resource not found: agent-side-lost'), {
      code: -32002,
    })

    await expect(svc.resumeSession('agent-side-lost')).rejects.toThrow(/Resource not found/)
    expect(built.history.get('agent-side-lost')).toBeUndefined()
    expect(built.notifications.captured.filter((n) => /Failed to resume/.test(n.message))).toEqual(
      [],
    )
  })
})

describe('AcpSessionService.resumeSession — editor-restart race', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  /**
   * Repro for the "tab shows GUID with Resuming agent session… stuck forever"
   * bug seen after editor restart. The renderer restores `AcpSessionEditorInput`
   * synchronously at BlockRestore, then React mounts and `AcpSessionEditor`'s
   * `useEffect` calls `service.resumeSession(sessionId)` BEFORE the
   * fire-and-forget `acpSessionHistoryService.initialize()` from main.tsx
   * resolves. `_resumeSessionInner` synchronously reads `history.get(sessionId)`
   * → undefined → throws "Unknown agent session id". The notification fires
   * once, then the spinner stays forever because `resumeAttempted` is set.
   *
   * resumeSession must wait for history hydration before treating a missing
   * entry as a real "unknown id".
   */
  it('awaits history hydration before treating a missing entry as unknown', async () => {
    // Round 1: prime storage with a session entry.
    const round1 = buildService({ loadSessionResult: {} })
    await round1.history.initialize()
    const original = await round1.svc.createSession()
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    // A transcriptless empty row is pruned on load; mark it as messaged so the
    // persisted row survives the restart this test simulates.
    round1.history.setHistoryHasMessages(sessionId)
    await flushHistoryWrite()
    round1.svc.dispose()

    // Round 2: simulate editor restart. Build a fresh history+service and
    // call resumeSession WITHOUT awaiting history.initialize() — this mirrors
    // the real bootstrap order where AcpSessionEditor fires resumeSession in
    // useEffect before main.tsx's `void historyService.initialize()` resolves.
    const storage = round1.storage
    const client = new FakeAcpClientService({ loadSessionResult: {} })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const notifications = new StubNotificationService()
    const history = new AcpSessionHistoryService(
      storage,
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
      FAKE_URI_IDENTITY,
      new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
    )
    const agentDefaults = new AcpAgentDefaultsService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
    )
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      storage,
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
        new AcpCompactionStatsService(
          new FakeStorage(),
          new NoopTelemetryService(),
          new StubLoggerService(),
        ),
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
    // Kick off history hydration but DO NOT await — race the resume call.
    void history.initialize()

    const resumed = await svc.resumeSession(sessionId)
    expect(resumed.id).toBe(sessionId)
    expect(svc.getById(sessionId)?.id).toBe(sessionId)
    expect(client.connected[0]?.agent.loadSessionCalls).toHaveLength(1)
    // No spurious "Failed to resume" notification should have fired.
    expect(notifications.captured.filter((n) => /Failed to resume/.test(n.message))).toEqual([])
  })

  it('still rejects for a genuinely unknown id after history finished loading', async () => {
    const built = buildService()
    svc = built.svc
    await built.history.initialize()
    await expect(svc.resumeSession('definitely-not-a-real-id')).rejects.toThrow(
      /Unknown agent session id/,
    )
    expect(built.client.connected).toHaveLength(0)
  })
})

const ACP_ACTIVE_SESSION_STORAGE_KEY = 'acp.activeSessionId'

/** Drain history-service's 100ms write debounce + the async set() microtask. */
async function flushHistoryWrite(): Promise<void> {
  await new Promise((r) => setTimeout(r, 130))
}

describe('AcpSessionService.tryRestoreActiveSession', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('persists the active session historyId to workspace storage on activation', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const session = await svc.createSession()
    await session.whenConnected()
    // The persistence autorun persists the durable agent-issued id once it
    // flips from undefined; FakeStorage.set is async — give it a microtask.
    await Promise.resolve()
    expect(built.storage.store.get(ACP_ACTIVE_SESSION_STORAGE_KEY)).toBe(
      session.sessionIdOnAgent.get(),
    )
  })

  it('clears workspace storage when the last session closes', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    const session = await svc.createSession()
    await session.whenConnected()
    await Promise.resolve()
    expect(built.storage.store.has(ACP_ACTIVE_SESSION_STORAGE_KEY)).toBe(true)
    await svc.closeSession(session.id)
    await Promise.resolve()
    expect(built.storage.store.has(ACP_ACTIVE_SESSION_STORAGE_KEY)).toBe(false)
  })

  it('resumes the persisted session on startup when none is active', async () => {
    // Round 1: create a session, capture sessionId + persisted entry.
    const round1 = buildService({ loadSessionResult: {} })
    await round1.history.initialize()
    const original = await round1.svc.createSession()
    await original.whenConnected()
    const sessionId = original.sessionIdOnAgent.get()!
    // Mark as having messages so the restore coordinator does not skip it.
    round1.history.setHistoryHasMessages(sessionId)
    await Promise.resolve()
    expect(round1.storage.store.get(ACP_ACTIVE_SESSION_STORAGE_KEY)).toBe(sessionId)
    await flushHistoryWrite()
    round1.svc.dispose()

    // Round 2: simulate editor restart by reusing the same FakeStorage instance
    // (history entry + pending-restore key carry over).
    const client = new FakeAcpClientService({ loadSessionResult: {} })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const notifications = new StubNotificationService()
    const history = new AcpSessionHistoryService(
      round1.storage,
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
      FAKE_URI_IDENTITY,
      new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
    )
    const agentDefaults = new AcpAgentDefaultsService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
    )
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      round1.storage,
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
        new AcpCompactionStatsService(
          new FakeStorage(),
          new NoopTelemetryService(),
          new StubLoggerService(),
        ),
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
    expect(svc.activeSession.get()).toBeUndefined()
    await svc.tryRestoreActiveSession()
    expect(svc.activeSession.get()).toBeDefined()
    expect(svc.activeSession.get()?.id).toBe(sessionId)
    expect(client.connected[0]?.agent.loadSessionCalls).toHaveLength(1)
  })

  it('is a noop when a session is already active and drops the pending restore', async () => {
    const round1 = buildService({ loadSessionResult: {} })
    await round1.history.initialize()
    const seed = await round1.svc.createSession()
    await seed.whenConnected()
    await Promise.resolve()
    const storage = round1.storage
    const persistedHistoryId = storage.store.get(ACP_ACTIVE_SESSION_STORAGE_KEY)
    expect(persistedHistoryId).toBeDefined()
    round1.svc.dispose()

    const client = new FakeAcpClientService({ loadSessionResult: {} })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = new AcpSessionHistoryService(
      storage,
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
      FAKE_URI_IDENTITY,
      new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
    )
    const notification = new StubNotificationService()
    const agentDefaults = new AcpAgentDefaultsService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
    )
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      storage,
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
        new AcpCompactionStatsService(
          new FakeStorage(),
          new NoopTelemetryService(),
          new StubLoggerService(),
        ),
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
    // Let _loadPendingRestore() resolve.
    await Promise.resolve()
    // Pre-empt the pending restore by creating a fresh session ourselves.
    // Wait for the background handshake: MCP server resolution awaits before
    // client.connect, so `connected` is still empty right after createSession
    // returns.
    const fresh = await svc.createSession()
    await fresh.whenConnected()
    const preCount = client.connected.length
    await svc.tryRestoreActiveSession()
    expect(client.connected.length).toBe(preCount)
  })

  it('silently no-ops when the persisted historyId is gone from history', async () => {
    const storage = new FakeStorage()
    void storage.set(ACP_ACTIVE_SESSION_STORAGE_KEY, 'nonexistent-history-id')
    const client = new FakeAcpClientService({ loadSessionResult: {} })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const notifications = new StubNotificationService()
    const history = new AcpSessionHistoryService(
      storage,
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
      FAKE_URI_IDENTITY,
      new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
    )
    const agentDefaults = new AcpAgentDefaultsService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
    )
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notifications,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      storage,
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
        new AcpCompactionStatsService(
          new FakeStorage(),
          new NoopTelemetryService(),
          new StubLoggerService(),
        ),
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
    await Promise.resolve()
    await svc.tryRestoreActiveSession()
    expect(svc.activeSession.get()).toBeUndefined()
    expect(client.connected.length).toBe(0)
  })

  it('claims pending exactly once across concurrent invocations', async () => {
    const round1 = buildService({ loadSessionResult: {} })
    await round1.history.initialize()
    const session = await round1.svc.createSession()
    await session.whenConnected()
    // Mark as having messages so the restore coordinator does not skip it.
    round1.history.setHistoryHasMessages(session.sessionIdOnAgent.get()!)
    await Promise.resolve()
    const storage = round1.storage
    await flushHistoryWrite()
    round1.svc.dispose()

    const client = new FakeAcpClientService({ loadSessionResult: {} })
    const config: IConfigurationService = new ConfigurationService()
    const telemetry: ITelemetryService = new NoopTelemetryService()
    const history = new AcpSessionHistoryService(
      storage,
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
      FAKE_URI_IDENTITY,
      new AcpSideTaskIndexService(new FakeStorage(), telemetry, new StubLoggerService()),
    )
    const notification = new StubNotificationService()
    const agentDefaults = new AcpAgentDefaultsService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      telemetry,
      new StubLoggerService(),
    )
    svc = new AcpSessionService(
      client,
      new FakeAgentRegistry(),
      new FakeWorkspaceService(),
      config,
      notification,
      telemetry,
      new StubPermissionHandler(),
      new StubLoggerService(),
      history,
      storage,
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
        new AcpCompactionStatsService(
          new FakeStorage(),
          new NoopTelemetryService(),
          new StubLoggerService(),
        ),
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
    await Promise.resolve()
    await Promise.all([svc.tryRestoreActiveSession(), svc.tryRestoreActiveSession()])
    expect(client.connected.length).toBe(1)
  })
})

describe('AcpSessionService.resumeSession — configOption push-back', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  /**
   * Sets up: per-session history caches `model=opus`; agent's `session/load`
   * advertises currentValue='sonnet' for the same id. On resume the service
   * should schedule a push-back that sends `setSessionConfigOption(model, opus)`
   * to the agent, and apply the agent's ACK back into the session.
   */
  it('pushes cached per-session configOptions back to the agent on resume', async () => {
    const loadFixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    }
    const acked: SessionConfigOption = { ...loadFixture, currentValue: 'opus' }
    const built = buildService({
      loadSessionResult: { configOptions: [loadFixture] },
      setConfigOptionResult: { configOptions: [acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // Cache the per-session preference directly on the history entry.
    built.history.setHistoryConfigOption(historyId, 'model', 'opus')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    const resumed = await svc.resumeSession(historyId)
    // The push-back is microtask-scheduled and itself awaits a wire RPC; give
    // it a couple cycles to settle.
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(1)
    expect(resumeAgent.setConfigOptionCalls[0]).toMatchObject({
      configId: 'model',
      value: 'opus',
    })
    expect(resumed.configOptions.get().find((o) => o.id === 'model')?.currentValue).toBe('opus')
  })

  it('per-session history overrides per-agent default when both are cached', async () => {
    const loadFixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
        { value: 'haiku', name: 'Haiku' },
      ],
    }
    const acked: SessionConfigOption = { ...loadFixture, currentValue: 'haiku' }
    const built = buildService({
      loadSessionResult: { configOptions: [loadFixture] },
      setConfigOptionResult: { configOptions: [acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // Per-agent default says 'opus'. Per-session history says 'haiku'.
    // The session-specific choice MUST win — a user who explicitly chose
    // 'haiku' for THIS session doesn't want the global default to override.
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.history.setHistoryConfigOption(historyId, 'model', 'haiku')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(1)
    expect(resumeAgent.setConfigOptionCalls[0]?.value).toBe('haiku')
  })

  it('falls back to per-agent default when per-session history has no cache for the id', async () => {
    const loadFixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    }
    const acked: SessionConfigOption = { ...loadFixture, currentValue: 'opus' }
    const built = buildService({
      loadSessionResult: { configOptions: [loadFixture] },
      setConfigOptionResult: { configOptions: [acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // No per-session override — only the global default.
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(1)
    expect(resumeAgent.setConfigOptionCalls[0]?.value).toBe('opus')
  })

  it('skips push-back when the cached value already matches the agent state', async () => {
    const loadFixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'opus',
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    }
    const built = buildService({ loadSessionResult: { configOptions: [loadFixture] } })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryConfigOption(historyId, 'model', 'opus')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(0)
  })

  it('restores the mirrored bypass mode and keeps the agent default on plan', async () => {
    const loadFixture: SessionConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'plan',
      options: [
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Bypass permissions' },
      ],
    }
    const built = buildService({
      loadSessionResult: { configOptions: [loadFixture] },
      setConfigOptionResult: {
        configOptions: [{ ...loadFixture, currentValue: 'bypassPermissions' }],
      },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // The user picked plan (per-agent default); approving the plan let the
    // agent switch to bypass, and the live mirror wrote bypass into this
    // session's history. The load result still advertises the recreated
    // session's plan seed.
    built.agentDefaults.setDefault('fake', 'mode', 'plan')
    built.history.setHistoryConfigOption(
      historyId,
      'mode',
      'bypassPermissions',
      'Bypass permissions',
    )
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(1)
    expect(resumeAgent.setConfigOptionCalls[0]).toMatchObject({
      configId: 'mode',
      value: 'bypassPermissions',
    })
    // Restoring this session's bypass must not become the agent-wide default.
    expect(built.agentDefaults.getDefaults('fake')).toEqual({ mode: 'plan' })
  })

  it('end-to-end: a live agent bypass mirror survives close/resume', async () => {
    const modeFixture: SessionConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'plan',
      options: [
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Bypass permissions' },
      ],
    }
    const built = buildService({
      newSessionResult: { configOptions: [modeFixture] },
      loadSessionResult: { configOptions: [modeFixture] },
      setConfigOptionResult: {
        configOptions: [{ ...modeFixture, currentValue: 'bypassPermissions' }],
      },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'mode', 'plan')

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = original.sessionIdOnAgent.get()!
    // Plan approved: the agent switches itself and broadcasts the new mode.
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: historyId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [{ ...modeFixture, currentValue: 'bypassPermissions' }],
      },
    })
    expect(built.history.get(historyId)?.configOptions).toEqual({ mode: 'bypassPermissions' })
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)
    await new Promise((r) => setTimeout(r, 30))

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.setConfigOptionCalls).toHaveLength(1)
    expect(resumeAgent.setConfigOptionCalls[0]).toMatchObject({
      configId: 'mode',
      value: 'bypassPermissions',
    })
    expect(built.agentDefaults.getDefaults('fake')).toEqual({ mode: 'plan' })
  })

  it('passes the history-remembered model to session/load via _meta.claudeCode.resumeModel', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    // The context-lane spelling must survive verbatim — dropping "[1m]" is the
    // bug this meta exists to prevent (resume would clamp the window to 200k).
    built.history.setHistoryConfigOption(historyId, 'model', 'claude-fable-5[1m]')
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.loadSessionCalls).toHaveLength(1)
    expect(resumeAgent.loadSessionCalls[0]?._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
        resumeModel: 'claude-fable-5[1m]',
      },
    })
  })

  it('omits resumeModel from session/load _meta when history has no model memory', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()

    const original = await svc.createSession()
    await original.whenConnected()
    const historyId = built.history.list()[0]!.id
    built.history.setHistoryHasMessages(historyId)
    await svc.closeSession(original.id)

    await svc.resumeSession(historyId)

    const resumeAgent = built.client.connected[1]!.agent
    expect(resumeAgent.loadSessionCalls).toHaveLength(1)
    expect(resumeAgent.loadSessionCalls[0]?._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      },
    })
  })
})

describe('AcpSessionService — extra model candidates on resume', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('stamps extraModels onto session/load _meta', async () => {
    const built = buildService(
      { loadSessionResult: {} },
      undefined,
      stubAcpModelCandidateService({ models: ['gw/resume-a', 'gw/resume-b'] }),
    )
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-1', title: 'gw' })
    await svc.resumeSession('gw-resume-1')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls).toHaveLength(1)
    expect(agent.loadSessionCalls[0]?._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      },
      extraModels: ['gw/resume-a', 'gw/resume-b'],
    })
  })

  it('omits extraModels from session/load _meta when there are no candidates', async () => {
    const built = buildService({ loadSessionResult: {} })
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-2', title: 'gw' })
    await svc.resumeSession('gw-resume-2')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls).toHaveLength(1)
    expect(agent.loadSessionCalls[0]?._meta).toEqual({
      claudeCode: {
        emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
        disableSessionTitles: true,
      },
    })
  })

  it('stamps the remembered model own context window onto session/load _meta', async () => {
    const built = buildService(
      { loadSessionResult: {} },
      undefined,
      stubAcpModelCandidateService({
        models: ['gw/resume-a', 'gw/resume-b'],
        contextWindows: { 'gw/resume-a': 128000, 'gw/resume-b': 64000 },
      }),
    )
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-3', title: 'gw' })
    // The remembered model wins over candidates[0] — a resumed session must be
    // managed at the window of the model it actually runs.
    built.history.setHistoryConfigOption('gw-resume-3', 'model', 'gw/resume-b')
    await svc.resumeSession('gw-resume-3')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls[0]?._meta).toMatchObject({ modelContextWindow: 64000 })
  })

  it('omits modelContextWindow from session/load _meta when no candidate declares one', async () => {
    const built = buildService(
      { loadSessionResult: {} },
      undefined,
      stubAcpModelCandidateService({ models: ['gw/resume-a'] }),
    )
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-4', title: 'gw' })
    await svc.resumeSession('gw-resume-4')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls[0]?._meta).not.toHaveProperty('modelContextWindow')
  })

  it('injects nothing when the remembered model is no longer a candidate', async () => {
    const built = buildService(
      { loadSessionResult: {} },
      undefined,
      stubAcpModelCandidateService({
        models: ['gw/resume-a'],
        contextWindows: { 'gw/resume-a': 128000 },
      }),
    )
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-5', title: 'gw' })
    // The session remembers a model from a provider the user has since switched
    // away from. Stamping the current pick's 128000 would manage a possibly-1M
    // model on 128K (or a 64K one on 128K) — codex's own fallback is safer.
    built.history.setHistoryConfigOption('gw-resume-5', 'model', 'gw/gone')
    await svc.resumeSession('gw-resume-5')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls[0]?._meta).not.toHaveProperty('modelContextWindow')
  })

  it('stamps a user-declared window for a remembered model that is not a candidate', async () => {
    const built = buildService(
      { loadSessionResult: {} },
      undefined,
      stubAcpModelCandidateService({
        models: ['gw/resume-a'],
        contextWindows: { 'gw/resume-a': 128000 },
        // A ChatGPT-login session has no provider candidates at all; the user's
        // `models` declaration is the only window source — and the one the
        // unknown-window warning points at.
        declaredWindows: { 'gw/gone': 922000 },
      }),
    )
    svc = built.svc
    await built.history.initialize()

    built.history.add({ agentId: 'fake', sessionIdOnAgent: 'gw-resume-6', title: 'gw' })
    built.history.setHistoryConfigOption('gw-resume-6', 'model', 'gw/gone')
    await svc.resumeSession('gw-resume-6')

    const agent = built.client.connected[0]!.agent
    expect(agent.loadSessionCalls[0]?._meta).toMatchObject({ modelContextWindow: 922000 })
  })
})

describe('AcpSessionService — throughput snapshot lifecycle', () => {
  it('restores persisted throughput and per-model stats from the store on resume', async () => {
    const store = new InMemoryAcpSessionThroughputStore()
    const built = buildService(
      {
        loadSessionUpdates: [
          {
            sessionId: 'agent-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'abc' },
              messageId: 'w1',
            } as never,
          },
          {
            sessionId: 'agent-1',
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'run' } as never,
          },
        ],
        loadSessionResult: {},
      },
      undefined,
      undefined,
      store,
    )
    try {
      await built.history.initialize()
      const original = await built.svc.createSession()
      await original.whenConnected()
      const historyId = built.history.list()[0]!.id
      built.history.setHistoryHasMessages(historyId)
      const snapshot = {
        modelStats: [{ model: 'claude-opus-5', genMs: 2000, estimatedTokens: 40 }],
        messages: [
          {
            role: 'agent' as const,
            wireMessageId: 'w1',
            userAnchor: 'u1',
            metrics: { ttftMs: 200, genMs: 2000, estimatedTokens: 40, tokensPerSecond: 20 },
          },
        ],
        subagents: [],
      }
      store.replaceSnapshot(historyId, snapshot)
      await built.svc.closeSession(original.id)

      const resumed = await built.svc.resumeSession(historyId)
      expect(resumed.generationStats?.get()).toEqual(snapshot.modelStats)
      expect(resumed.messages.get().find((m) => m.role === 'agent')?.metrics).toEqual(
        snapshot.messages[0]!.metrics,
      )
      expect(store.getSnapshot(historyId)).toEqual(snapshot)
    } finally {
      built.svc.dispose()
    }
  })

  it('keeps persisted throughput partitions when history hydration fails', async () => {
    const store = new InMemoryAcpSessionThroughputStore()
    store.replaceSnapshot('sid-keep', {
      modelStats: [{ model: 'claude-opus-5', genMs: 1000, estimatedTokens: 20 }],
      messages: [],
      subagents: [],
    })
    const built = buildService({ loadSessionResult: {} }, undefined, undefined, store)
    try {
      vi.spyOn(built.history, 'initialize').mockRejectedValueOnce(new Error('history boom'))
      await expect(built.svc.resumeSession('unknown')).rejects.toThrow(/Unknown agent session id/)
      expect(store.getSnapshot('sid-keep')).toBeDefined()
    } finally {
      built.svc.dispose()
    }
  })

  it('removes the throughput partition when an empty session is closed', async () => {
    const store = new InMemoryAcpSessionThroughputStore()
    const built = buildService({ loadSessionResult: {} }, undefined, undefined, store)
    try {
      await built.history.initialize()
      const session = await built.svc.createSession()
      await session.whenConnected()
      const historyId = built.history.list()[0]!.id
      store.replaceSnapshot(historyId, {
        modelStats: [{ model: 'claude-opus-5', genMs: 1000, estimatedTokens: 20 }],
        messages: [],
        subagents: [],
      })
      await built.svc.closeSession(session.id)
      expect(store.getSnapshot(historyId)).toBeUndefined()
    } finally {
      built.svc.dispose()
    }
  })
})
