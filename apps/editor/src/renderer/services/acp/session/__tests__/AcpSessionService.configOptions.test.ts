/*---------------------------------------------------------------------------------------------
 *  Tests for AcpSessionService — covers ConfigOption ingestion, the
 *  setConfigOption write path, and the in-flight echo-suppression guard. The
 *  fake ACP client wires an in-memory ACP stream pair to a stub Agent so each
 *  test can parameterize the `session/new` response shape and the
 *  setConfigOption behaviour.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  autorun,
  ConfigurationService,
  Emitter,
  Event,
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
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
} from '@agentclientprotocol/sdk'
import { AcpSessionService } from '../acpSessionService.js'
import { AcpCompactionStatsService } from '../acpCompactionStats.js'
import { AcpSessionHistoryService } from '../acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../acpSideTaskIndex.js'
import { AcpAgentDefaultsService } from '../acpAgentDefaultsService.js'
import { AcpAuthGuidanceService } from '../acpAuthGuidanceService.js'
import { stubAcpCodexAutoReviewGuard } from './stubAcpCodexAutoReviewGuard.js'
import { AcpSessionFactory } from '../acpSessionFactory.js'
import { NULL_ACP_MESSAGE_ATTACHMENT_STORE } from '../acpMessageAttachmentStore.js'
import type { IAcpSessionProviderContext } from '../acpSessionProviderContext.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'
import { StubConfigOptionsCache } from './stubConfigOptionsCache.js'
import { StubExtensionMcpServersService } from './stubExtensionMcpServers.js'
import { StubMcpServerEnablementService } from './stubMcpServerEnablement.js'
import { StubAgentMcpConfigService } from './stubAgentMcpConfig.js'
import { StubFileService } from './stubFileService.js'
import { StubSessionTitleService } from './stubSessionTitleService.js'
import {
  IAcpClientService,
  type IAcpClientConnection,
  type IAcpClientNotificationSink,
} from '../../acpClientService.js'
import type { IAcpAgentRegistry } from '../../acpAgentRegistry.js'
import type { IAcpPermissionHandler } from '../../acpPermissionHandler.js'
import { createInMemoryAcpPair } from '../../testing/inMemoryAcpPair.js'
import { stubEnvSnapshotService } from './stubEnvSnapshotService.js'
import { stubAcpModelCandidateService } from './stubAcpModelCandidateService.js'
import { stubSubProjectService } from './stubSubProjectService.js'
import { stubLastSessionCwdServiceForTest } from './stubLastSessionCwdService.js'
import { stubClaudeConfigService } from './stubClaudeConfigService.js'
import { stubCodexConfigService } from './stubCodexConfigService.js'
import { stubWindowsService } from './stubWindowsService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

class FakeAgentRegistry implements IAcpAgentRegistry {
  declare readonly _serviceBrand: undefined
  list() {
    return [{ id: 'fake', name: 'Fake Agent', command: '/x', args: [] }]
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
  readonly current: IWorkspace | null = null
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
  notify(): INotificationHandle {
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
  constructor(fireScopeOnStartup = true) {
    // Mirror production behaviour: MainStorageService fires onDidChangeWorkspaceScope
    // once on startup. Doing it on a microtask lets the history/defaults services
    // subscribe first (via Event.toPromise) and avoids the 500ms cold-start timeout
    // in _scheduleInitialLoad. The session service, however, treats this event as a
    // workspace swap that tears down live sessions; since createSession now publishes
    // its session synchronously and connects in the background, a deferred startup
    // swap would close the freshly-minted session mid-handshake. The service's own
    // storage therefore opts out — in production the startup swap lands before any
    // session exists, so suppressing it here matches reality.
    if (fireScopeOnStartup) {
      queueMicrotask(() => this._onDidChangeWorkspaceScope.fire())
    }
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
}

// ---------------------------------------------------------------------------
// Parameterized stub agent + fake AcpClient
// ---------------------------------------------------------------------------

interface FakeAcpClientOptions {
  /** Extra fields to merge into the `session/new` result. */
  newSessionResult?: {
    configOptions?: readonly SessionConfigOption[]
  }
  /** Result handed back for `session/set_config_option`. Defaults to `{ configOptions: [] }`. */
  setConfigOptionResult?: { configOptions: readonly SessionConfigOption[] }
  /** Error code/message to throw from `session/set_config_option`. */
  setConfigOptionError?: { code: number; message: string }
  /**
   * Optional promise the agent will await BEFORE returning from
   * `session/set_config_option` — used by the in-flight suppression test to
   * keep the call pending while we inject a rogue `config_option_update`.
   */
  setConfigOptionGate?: () => Promise<void>
  /**
   * Stateful mode mirroring the real Claude agent: the agent owns the bag and
   * each `set_config_option` mutates+returns it. Crucially, setting `model`
   * resets the dependent `effort` option back to `'default'` (a model switch
   * rebuilds effort levels), reproducing the model→effort coupling bug.
   */
  statefulBag?: SessionConfigOption[]
  /**
   * With `statefulBag`, makes `effort` surface only AFTER `model` is set (rather
   * than being present from `session/new`) — modelling the real Claude flow
   * where effort levels depend on async-loaded model info and arrive late.
   */
  statefulEffortAppearsOnModelSet?: boolean
}

class StubAgent implements Agent {
  readonly initializeCalls: InitializeRequest[] = []
  readonly newSessionCalls: NewSessionRequest[] = []
  readonly loadSessionCalls: LoadSessionRequest[] = []
  readonly promptCalls: PromptRequest[] = []
  readonly cancelCalls: CancelNotification[] = []
  readonly setConfigOptionCalls: SetSessionConfigOptionRequest[] = []

  constructor(
    private readonly _agentSessionId: string,
    private readonly _opts: FakeAcpClientOptions,
  ) {}

  initialize(params: InitializeRequest): Promise<InitializeResponse> {
    this.initializeCalls.push(params)
    return Promise.resolve({
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: {} },
      authMethods: [],
    } as unknown as InitializeResponse)
  }

  newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.newSessionCalls.push(params)
    if (this._opts.statefulBag) {
      return Promise.resolve({
        sessionId: this._agentSessionId,
        configOptions: this._opts.statefulBag.map((o) => ({ ...o })),
      } as unknown as NewSessionResponse)
    }
    return Promise.resolve({
      sessionId: this._agentSessionId,
      ...(this._opts.newSessionResult ?? {}),
    } as unknown as NewSessionResponse)
  }

  loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.loadSessionCalls.push(params)
    return Promise.resolve({} as unknown as LoadSessionResponse)
  }

  prompt(params: PromptRequest): Promise<PromptResponse> {
    this.promptCalls.push(params)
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
    const tail = (): SetSessionConfigOptionResponse => {
      if (this._opts.setConfigOptionError) {
        throw new RequestError(
          this._opts.setConfigOptionError.code,
          this._opts.setConfigOptionError.message,
        )
      }
      const bag = this._opts.statefulBag
      if (bag) {
        const value = params.value as string
        for (const o of bag) {
          if (o.id === params.configId && o.type === 'select') o.currentValue = value
        }
        if (params.configId === 'model') {
          // A model switch rebuilds dependent options. Either reset effort to
          // default (it was already present), or — modelling the real Claude
          // flow — *surface* effort for the first time at its server default.
          const existing = bag.find((o) => o.id === 'effort')
          if (existing && existing.type === 'select') {
            existing.currentValue = 'default'
          } else if (this._opts.statefulEffortAppearsOnModelSet) {
            bag.push({
              id: 'effort',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'default',
              options: [
                { value: 'default', name: 'Default' },
                { value: 'high', name: 'High' },
              ],
            })
          }
        }
        return { configOptions: bag.map((o) => ({ ...o })) } as SetSessionConfigOptionResponse
      }
      return (this._opts.setConfigOptionResult ?? {
        configOptions: [],
      }) as SetSessionConfigOptionResponse
    }
    const gate = this._opts.setConfigOptionGate
    if (gate) {
      return gate().then(tail)
    }
    return Promise.resolve(tail())
  }

  authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse | void> {
    return Promise.resolve()
  }
}

interface ConnectedSession {
  readonly sink: IAcpClientNotificationSink
  readonly agent: StubAgent
  readonly agentConn: AgentSideConnection
  readonly clientConn: ClientSideConnection
}

class FakeAcpClientService implements IAcpClientService {
  declare readonly _serviceBrand: undefined
  readonly connected: ConnectedSession[] = []
  private _agentSeq = 0
  private _sink: IAcpClientNotificationSink | undefined

  constructor(private readonly _opts: FakeAcpClientOptions = {}) {}

  setNotificationSink(sink: IAcpClientNotificationSink): void {
    this._sink = sink
  }

  drainAll(): void {}
  killConnectionFor(): void {}

  async connect(_agentId: string): Promise<IAcpClientConnection> {
    const sink = this._sink
    if (!sink) throw new Error('FakeAcpClientService.connect: sink not installed')
    const agentSessionId = `agent-${++this._agentSeq}`
    const pair = createInMemoryAcpPair()
    const agent = new StubAgent(agentSessionId, this._opts)
    const agentConn = new AgentSideConnection(() => agent, pair.agentStream)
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
    this.connected.push({ sink, agent, agentConn, clientConn })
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

function nullProviderContext(): IAcpSessionProviderContext {
  return {
    _serviceBrand: undefined,
    onDidChangeContext: Event.None,
    getProviderContext: () => undefined,
    refresh: async () => {},
  }
}

function deepseekProviderContext(): IAcpSessionProviderContext {
  return {
    _serviceBrand: undefined,
    onDidChangeContext: Event.None,
    getProviderContext: () => ({
      providerId: 'deepseek',
      protocol: 'anthropic-messages',
      pricingSource: { id: 'catalog', options: { vendor: 'deepseek' } },
    }),
    refresh: async () => {},
  }
}

/** A CNY-priced gateway table keyed by the bare name, plus a live exchange rate. */
function gatewayProviderContext(): IAcpSessionProviderContext {
  return {
    _serviceBrand: undefined,
    onDidChangeContext: Event.None,
    getProviderContext: () => ({
      providerId: 'acme',
      protocol: 'anthropic-messages',
      pricingSource: { id: 'http-json', options: {} },
      gatewayRates: {
        'acme-chat-pro': { currency: 'CNY', input: 9, output: 27, cacheRead: 0.2997 },
      },
      cnyPerUsd: 6.74,
    }),
    refresh: async () => {},
  }
}

function buildService(
  opts: FakeAcpClientOptions = {},
  providerContext: IAcpSessionProviderContext = nullProviderContext(),
): {
  svc: AcpSessionService
  client: FakeAcpClientService
  history: AcpSessionHistoryService
  agentDefaults: AcpAgentDefaultsService
  configOptionsCache: StubConfigOptionsCache
} {
  const client = new FakeAcpClientService(opts)
  const config: IConfigurationService = new ConfigurationService()
  const telemetry: ITelemetryService = new NoopTelemetryService()
  const history = new AcpSessionHistoryService(
    new FakeStorage(),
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
  const configOptionsCache = new StubConfigOptionsCache()
  const svc = new AcpSessionService(
    client,
    new FakeAgentRegistry(),
    new FakeWorkspaceService(),
    config,
    new StubNotificationService(),
    telemetry,
    new StubPermissionHandler(),
    new StubLoggerService(),
    history,
    new FakeStorage(false),
    agentDefaults,
    configOptionsCache,
    FAKE_URI_IDENTITY,
    new AcpAuthGuidanceService(new StubNotificationService(), {
      executeCommand: async () => undefined,
    } as never),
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
  return { svc, client, history, agentDefaults, configOptionsCache }
}

describe('AcpSessionService — init', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('seeds configOptions from session/new', async () => {
    const fixture: SessionConfigOption = {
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
    const built = buildService({ newSessionResult: { configOptions: [fixture] } })
    svc = built.svc
    const s = await svc.createSession()
    await s.whenConnected()
    const opts = s.configOptions.get()
    expect(opts).toHaveLength(1)
    expect(opts[0]).toEqual(fixture)
  })

  it('writes the session/new bag back into the per-agent cache', async () => {
    const fixture: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const built = buildService({ newSessionResult: { configOptions: [fixture] } })
    svc = built.svc
    const s = await svc.createSession()
    await s.whenConnected()
    expect(built.configOptionsCache.get('fake')).toEqual([fixture])
  })

  it('caches options that only arrive later via config_option_update', async () => {
    // Regression: `thought_level` shows up only after init, via a
    // `config_option_update` — not in the session/new bag. The cache must pick
    // it up so the NEXT new session can seed it onto the optimistic config bar.
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const thought: SessionConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    const built = buildService({ newSessionResult: { configOptions: [model] } })
    svc = built.svc
    const s = await svc.createSession()
    await s.whenConnected()
    // session/new only advertised `model`.
    expect(built.configOptionsCache.get('fake')).toEqual([model])
    // The agent later advertises the full bag including `thought_level`.
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'config_option_update', configOptions: [model, thought] },
    })
    expect(built.configOptionsCache.get('fake')).toEqual([model, thought])
  })
})

describe('AcpSessionService — optimistic config bar', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  const CACHED: SessionConfigOption = {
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

  it('renders cached options synchronously before the handshake completes', () => {
    const built = buildService({ newSessionResult: { configOptions: [CACHED] } })
    svc = built.svc
    built.configOptionsCache.set('fake', [CACHED])
    // Do NOT await whenConnected — assert the bar has options the moment the
    // session is created (the handshake is still in flight).
    const created = svc.activeSession.get()
    expect(created).toBeUndefined()
    void svc.createSession()
    const session = svc.activeSession.get()!
    expect(session.configOptions.get()).toHaveLength(1)
    expect(session.configOptions.get()[0]?.id).toBe('model')
  })

  it('overrides the cached currentValue with the saved per-agent default for the placeholder', async () => {
    const built = buildService({ newSessionResult: { configOptions: [CACHED] } })
    svc = built.svc
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.configOptionsCache.set('fake', [CACHED])
    const created = await svc.createSession()
    // Optimistic placeholder shows 'opus' (the user's saved default), not the
    // stale cached 'sonnet'.
    expect(created.configOptions.get()[0]?.currentValue).toBe('opus')
  })

  it('pushes an optimistic pick (made before connect) to the agent once attached', async () => {
    const acked: SessionConfigOption = { ...CACHED, currentValue: 'opus' }
    const built = buildService({
      newSessionResult: { configOptions: [CACHED] },
      setConfigOptionResult: { configOptions: [acked] },
    })
    svc = built.svc
    await built.agentDefaults.initialize()
    built.configOptionsCache.set('fake', [CACHED])
    const s = await svc.createSession()
    // User picks 'opus' on the optimistic bar while still connecting.
    await s.setConfigOption('model', 'opus')
    // Local value flips immediately even though no connection yet.
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
    // Now let the handshake complete; the push-back reads the saved default.
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toHaveLength(1)
    expect(agent.setConfigOptionCalls[0]).toMatchObject({ configId: 'model', value: 'opus' })
  })
})

describe('AcpSessionService — session/update fan-out', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    const built = buildService({}, deepseekProviderContext())
    svc = built.svc
    client = built.client
  })

  afterEach(() => {
    svc.dispose()
  })

  it('applies available_commands_update', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: '/help', description: 'show help' },
          { name: '/diff', description: 'show diff', input: { hint: 'path' } },
        ],
      },
    })
    const cmds = s.availableCommands.get()
    expect(cmds).toHaveLength(2)
    expect(cmds[1]).toEqual({
      name: '/diff',
      description: 'show diff',
      input: { hint: 'path' },
    })
  })

  it('applies usage_update into the usage observable', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    expect(s.usage.get()).toBeUndefined()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 1234,
        size: 200000,
        cost: { amount: 0.0123, currency: 'USD' },
      },
    })
    expect(s.usage.get()).toEqual({
      used: 1234,
      size: 200000,
      cost: { amount: 0.0123, currency: 'USD' },
    })
  })

  it('applies usage_update without cost', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'usage_update', used: 10, size: 100 },
    })
    expect(s.usage.get()).toEqual({ used: 10, size: 100 })
  })

  it('parses per-model cost breakdown from usage_update _meta', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 1800,
        size: 200000,
        cost: { amount: 0.45, currency: 'USD' },
        _meta: {
          '_universe/modelBreakdown': [
            {
              model: 'claude-opus-4-20250514',
              inputTokens: 1000,
              outputTokens: 500,
              cacheReadTokens: 200,
              cacheCreateTokens: 100,
              costUSD: 0.42,
            },
          ],
        },
      },
    } as never)
    expect(s.usage.get()?.models).toEqual([
      {
        model: 'claude-opus-4-20250514',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 200,
        cacheCreateTokens: 100,
        costUSD: 0.42,
      },
    ])
  })

  it('keeps cost / models when a mid-stream usage_update omits them', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    // Turn-final update carries cost + breakdown.
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 1800,
        size: 200000,
        cost: { amount: 0.45, currency: 'USD' },
        _meta: {
          '_universe/modelBreakdown': [
            {
              model: 'claude-opus-4-20250514',
              inputTokens: 1000,
              outputTokens: 500,
              cacheReadTokens: 0,
              cacheCreateTokens: 0,
              costUSD: 0.42,
            },
          ],
        },
      },
    } as never)
    // Next turn's mid-stream update has only used/size — cost must persist.
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'usage_update', used: 2100, size: 200000 },
    })
    const u = s.usage.get()
    expect(u?.used).toBe(2100)
    expect(u?.cost).toEqual({ amount: 0.45, currency: 'USD' })
    expect(u?.models).toHaveLength(1)
  })

  it('re-prices the reported cost when a breakdown row is a non-claude gateway model', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    // The Claude CLI prices unknown gateway models at its flagship tier — the
    // reported cost (9.99) is inflated and must not survive.
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 1800,
        size: 200000,
        cost: { amount: 9.99, currency: 'USD' },
        _meta: {
          '_universe/modelBreakdown': [
            {
              model: 'acme-chat-flash',
              inputTokens: 1_000_000,
              outputTokens: 100_000,
              cacheReadTokens: 500_000,
              cacheCreateTokens: 0,
              costUSD: 9.99,
            },
          ],
        },
      },
    } as never)
    // (1e6·¥1 + 5e5·¥0.2 + 1e5·¥2) / 7.2 / 1e6 — DeepSeek reports cache hits
    // separately from input_tokens, so input is NOT netted before pricing.
    const expected = 1.3 / 7.2
    const u = s.usage.get()
    expect(u?.costEstimated).toBe(true)
    expect(u?.cost?.amount).toBeCloseTo(expected, 10)
    expect(u?.models?.[0]?.costUSD).toBeCloseTo(expected, 10)
    // A mid-stream update without cost carries the estimate forward.
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'usage_update', used: 2100, size: 200000 },
    })
    const carried = s.usage.get()
    expect(carried?.used).toBe(2100)
    expect(carried?.cost?.amount).toBeCloseTo(expected, 10)
    expect(carried?.costEstimated).toBe(true)
  })

  it('keeps the authoritative cost for a pure-claude breakdown', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 1800,
        size: 200000,
        cost: { amount: 0.45, currency: 'USD' },
        _meta: {
          '_universe/modelBreakdown': [
            {
              model: 'claude-opus-4-20250514',
              inputTokens: 1000,
              outputTokens: 500,
              cacheReadTokens: 200,
              cacheCreateTokens: 100,
              costUSD: 0.42,
            },
          ],
        },
      },
    } as never)
    const u = s.usage.get()
    expect(u?.costEstimated).toBeUndefined()
    expect(u?.cost).toEqual({ amount: 0.45, currency: 'USD' })
    expect(u?.models?.[0]?.costUSD).toBe(0.42)
  })

  // End-to-end guard for the real-world miss: the agent reports usage under
  // `acme-chat-pro[1m]` (the `[1m]` comes from the model1m setting) while the
  // gateway prices the bare name. The exact-only lookup used to miss, leaving the
  // CLI's Anthropic-tier guess in place — over 4x the gateway's actual charge.
  it('re-prices a lane-suffixed gateway model against the bare rate table', async () => {
    const built = buildService({}, gatewayProviderContext())
    const gwSvc = built.svc
    try {
      const s = await gwSvc.createSession()
      await s.whenConnected()
      built.client.connected[0]!.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'usage_update',
          used: 1800,
          size: 1_000_000,
          cost: { amount: 9.99, currency: 'USD' },
          _meta: {
            '_universe/modelBreakdown': [
              {
                model: 'acme-chat-pro[1m]',
                inputTokens: 1_000_000,
                outputTokens: 100_000,
                cacheReadTokens: 500_000,
                cacheCreateTokens: 0,
                costUSD: 9.99,
              },
            ],
          },
        },
      } as never)
      // Priced in CNY, normalized with the live 6.74 rate the context carries.
      // acme-chat-pro is a DeepSeek catalog member, and DeepSeek reports cache
      // hits separately from input_tokens, so input is NOT netted
      // (1e6·9 + 5e5·0.2997 + 1e5·27).
      const expected = (1_000_000 * 9 + 500_000 * 0.2997 + 100_000 * 27) / 6.74 / 1e6
      const u = s.usage.get()
      expect(u?.costEstimated).toBe(true)
      expect(u?.cost?.amount).toBeCloseTo(expected, 10)
      expect(u?.models?.[0]?.costUSD).toBeCloseTo(expected, 10)
    } finally {
      gwSvc.dispose()
    }
  })

  it('applies config_option_update verbatim and replaces prior values', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    })
    const opts = s.configOptions.get()
    expect(opts).toHaveLength(1)
    expect(opts[0]?.currentValue).toBe('high')
    // A subsequent push replaces the array.
    client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'low',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    })
    expect(s.configOptions.get()[0]?.currentValue).toBe('low')
  })
})

describe('AcpSessionService — setConfigOption write path', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  afterEach(() => {
    svc?.dispose()
  })

  it('sends session/set_config_option and applies the returned configOptions', async () => {
    const initial: SessionConfigOption = {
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
    const updated: SessionConfigOption = { ...initial, currentValue: 'opus' }
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionResult: { configOptions: [updated] },
    })
    svc = built.svc
    client = built.client
    const s = await svc.createSession()
    await s.whenConnected()
    await s.setConfigOption('model', 'opus')
    const agent = client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toHaveLength(1)
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
    expect(agent.setConfigOptionCalls[0]).toMatchObject({
      sessionId: 'agent-1',
      configId: 'model',
      value: 'opus',
    })
  })

  it('propagates errors from session/set_config_option', async () => {
    const initial: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionError: { code: -32603, message: 'unsupported value' },
    })
    svc = built.svc
    const s = await svc.createSession()
    await s.whenConnected()
    await expect(s.setConfigOption('model', 'gpt-5')).rejects.toThrow(/unsupported value/)
    // State should be unchanged.
    expect(s.configOptions.get()[0]?.currentValue).toBe('sonnet')
  })
})

describe('AcpSessionService — setConfigOption persistence side-effects', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('writes both per-session history and per-agent default on a successful call', async () => {
    const initial: SessionConfigOption = {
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
    const updated: SessionConfigOption = { ...initial, currentValue: 'opus' }
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionResult: { configOptions: [updated] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    await s.setConfigOption('model', 'opus')
    const entry = built.history.list().find((e) => e.id === s.sessionIdOnAgent.get())
    expect(entry?.configOptions).toEqual({ model: 'opus' })
    expect(built.agentDefaults.getDefaults('fake')).toEqual({ model: 'opus' })
  })

  it('suppresses an in-flight `config_option_update` echo for the same configId (user wins)', async () => {
    const initial: SessionConfigOption = {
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
    const acked: SessionConfigOption = { ...initial, currentValue: 'opus' }
    let release!: () => void
    const gateP = new Promise<void>((r) => {
      release = r
    })
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionResult: { configOptions: [acked] },
      setConfigOptionGate: () => gateP,
    })
    svc = built.svc
    await built.history.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    const sink = built.client.connected[0]!.sink
    // Start a write but DON'T await — _pendingPushes now has 'model', and the
    // value is applied optimistically to 'opus' before the RPC resolves.
    const writeP = s.setConfigOption('model', 'opus')
    // Inject a rogue echo for the same configId. Must be filtered.
    sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [{ ...initial, currentValue: 'haiku' }],
      },
    })
    // Optimistic value holds; the rogue 'haiku' echo was filtered.
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
    release()
    await writeP
    // Agent's response confirms 'opus'; rogue echo was suppressed throughout.
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
  })

  it('lets `config_option_update` for OTHER ids through merged into current state while one is in-flight', async () => {
    // When the update contains both the in-flight id AND a different id, the
    // filter strips the in-flight id and the remaining ids merge into the
    // existing array (so OTHER ids see the new value, model is preserved).
    const model: SessionConfigOption = {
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
    const thoughtFresh: SessionConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    }
    let release!: () => void
    const gateP = new Promise<void>((r) => {
      release = r
    })
    const built = buildService({
      newSessionResult: { configOptions: [model] },
      setConfigOptionResult: { configOptions: [{ ...model, currentValue: 'opus' }] },
      setConfigOptionGate: () => gateP,
    })
    svc = built.svc
    await built.history.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    const sink = built.client.connected[0]!.sink
    const writeP = s.setConfigOption('model', 'opus')
    // Update contains BOTH the in-flight model (filtered) and thought_level (merged).
    sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [{ ...model, currentValue: 'haiku' }, thoughtFresh],
      },
    })
    const mid = s.configOptions.get()
    // model holds the optimistic 'opus' (rogue 'haiku' echo filtered).
    expect(mid.find((o) => o.id === 'model')?.currentValue).toBe('opus')
    // thought_level was merged into the existing array.
    expect(mid.find((o) => o.id === 'thought_level')?.currentValue).toBe('high')
    release()
    await writeP
  })

  it('clears the in-flight gate even when the agent throws', async () => {
    const initial: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionError: { code: -32603, message: 'boom' },
    })
    svc = built.svc
    await built.history.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    await expect(s.setConfigOption('model', 'opus')).rejects.toThrow(/boom/)
    // A subsequent legitimate update for the same id must NOT be filtered.
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [{ ...initial, currentValue: 'sonnet' }],
      },
    })
    // The update went through (still 'sonnet', but the array reference was
    // replaced — the assertion here is that `_pendingPushes` is empty so the
    // filter no longer rejects 'model').
    expect(s.configOptions.get()[0]?.currentValue).toBe('sonnet')
  })
})

describe('AcpSessionService — createSession push-back of agent defaults', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  it('pushes back saved agent defaults to a freshly minted session', async () => {
    const initial: SessionConfigOption = {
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
    const acked: SessionConfigOption = { ...initial, currentValue: 'opus' }
    const built = buildService({
      newSessionResult: { configOptions: [initial] },
      setConfigOptionResult: { configOptions: [acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    // Seed a default BEFORE creating the session.
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    const s = await svc.createSession()
    await s.whenConnected()
    // Push-back is scheduled via queueMicrotask. Yield a couple cycles.
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toHaveLength(1)
    expect(agent.setConfigOptionCalls[0]).toMatchObject({ configId: 'model', value: 'opus' })
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
  })

  it('skips push-back when the agent default already matches the server currentValue', async () => {
    const initial: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const built = buildService({ newSessionResult: { configOptions: [initial] } })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'sonnet')
    const s = await svc.createSession()
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toHaveLength(0)
  })

  it('skips push-back for configIds the agent did not advertise', async () => {
    const built = buildService({ newSessionResult: { configOptions: [] } })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'mystery', 'value')
    const s = await svc.createSession()
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    expect(built.client.connected[0]!.agent.setConfigOptionCalls).toHaveLength(0)
  })

  it('pushes back a saved default for an option that only appears post-init', async () => {
    // Regression: `thought_level` is not in session/new — it arrives later via a
    // `config_option_update` with the server default. The saved per-agent
    // default (`high`) must still be pushed back when the option surfaces; a
    // one-shot reconcile right after session/new would miss it entirely.
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const thought: SessionConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    const acked: SessionConfigOption = { ...thought, currentValue: 'high' }
    const built = buildService({
      newSessionResult: { configOptions: [model] },
      setConfigOptionResult: { configOptions: [model, acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'thought_level', 'high')
    const s = await svc.createSession()
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    // Nothing to push yet — thought_level hasn't been advertised.
    expect(agent.setConfigOptionCalls).toHaveLength(0)
    // The agent now advertises thought_level (server default).
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'config_option_update', configOptions: [model, thought] },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(agent.setConfigOptionCalls).toHaveLength(1)
    expect(agent.setConfigOptionCalls[0]).toMatchObject({
      configId: 'thought_level',
      value: 'high',
    })
    expect(s.configOptions.get().find((o) => o.id === 'thought_level')?.currentValue).toBe('high')
  })

  it('never lets the server default flash for an option whose saved value differs (no flicker)', async () => {
    // The crux of the flicker: session/new advertises thought_level=default,
    // but the user's saved per-agent default is high. The config bar must NEVER
    // observe `default` for this option — it should go straight to `high`. We
    // record every value the observable ever exposes for thought_level and
    // assert `default` is never among them.
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const thoughtDefault: SessionConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    const acked: SessionConfigOption = { ...thoughtDefault, currentValue: 'high' }
    const built = buildService({
      // session/new already carries thought_level at the server default.
      newSessionResult: { configOptions: [model, thoughtDefault] },
      setConfigOptionResult: { configOptions: [model, acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'thought_level', 'high')
    // Pre-seed the per-agent cache so the optimistic bar starts at high.
    built.configOptionsCache.set('fake', [model, { ...thoughtDefault, currentValue: 'high' }])

    const seen: string[] = []
    const s = await svc.createSession()
    const stop = autorun((r) => {
      const v = s.configOptions.read(r).find((o) => o.id === 'thought_level')?.currentValue
      if (v !== undefined) seen.push(String(v))
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 30))
    stop.dispose()

    expect(s.configOptions.get().find((o) => o.id === 'thought_level')?.currentValue).toBe('high')
    expect(seen).not.toContain('default')
  })

  it('no flicker AND a real RPC for an option that only appears post-init', async () => {
    // The user's real case: thought_level is NOT in session/new; it surfaces
    // later via config_option_update at the server default. The bar must jump
    // straight to the saved `high` (no `default` frame) AND the agent must be
    // told (a real setConfigOption RPC), so the value actually takes effect.
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
      options: [{ value: 'sonnet', name: 'Sonnet' }],
    }
    const thoughtDefault: SessionConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    const acked: SessionConfigOption = { ...thoughtDefault, currentValue: 'high' }
    const built = buildService({
      newSessionResult: { configOptions: [model] },
      setConfigOptionResult: { configOptions: [model, acked] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'thought_level', 'high')

    const seen: string[] = []
    const s = await svc.createSession()
    const stop = autorun((r) => {
      const v = s.configOptions.read(r).find((o) => o.id === 'thought_level')?.currentValue
      if (v !== undefined) seen.push(String(v))
    })
    await s.whenConnected()
    // thought_level surfaces post-init at the server default.
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'config_option_update', configOptions: [model, thoughtDefault] },
    })
    await new Promise((r) => setTimeout(r, 30))
    stop.dispose()

    // No flicker: `default` never reached the observable.
    expect(seen).not.toContain('default')
    expect(s.configOptions.get().find((o) => o.id === 'thought_level')?.currentValue).toBe('high')
    // Real RPC issued so the agent adopts the value.
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toEqual([
      { sessionId: 'agent-1', configId: 'thought_level', value: 'high' },
    ])
  })

  it('inherits effort when model is also restored (model switch must not reset effort)', async () => {
    // The real Claude bug: user had model=opus, effort=high. On a new session
    // both must be restored. But pushing `model` server-side rebuilds effort and
    // resets it to `default`. The push-back must order model BEFORE effort and
    // keep effort pinned, so the final state is high — not default.
    const model: SessionConfigOption = {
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
    const effort: SessionConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    const built = buildService({ statefulBag: [{ ...model }, { ...effort }] })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.agentDefaults.setDefault('fake', 'effort', 'high')

    const seenEffort: string[] = []
    const s = await svc.createSession()
    const stop = autorun((r) => {
      const v = s.configOptions.read(r).find((o) => o.id === 'effort')?.currentValue
      if (v !== undefined) seenEffort.push(String(v))
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 50))
    stop.dispose()

    // Both inherited.
    expect(s.configOptions.get().find((o) => o.id === 'model')?.currentValue).toBe('opus')
    expect(s.configOptions.get().find((o) => o.id === 'effort')?.currentValue).toBe('high')
    // The agent actually ended up at high (the source of truth).
    const agentEffort = built.client.connected[0]!.agent.setConfigOptionCalls
    expect(agentEffort).toContainEqual({ sessionId: 'agent-1', configId: 'model', value: 'opus' })
    expect(agentEffort).toContainEqual({ sessionId: 'agent-1', configId: 'effort', value: 'high' })
    // model push must precede effort push (so effort is the final writer).
    const modelIdx = agentEffort.findIndex((c) => c.configId === 'model')
    const effortIdx = agentEffort.findIndex((c) => c.configId === 'effort')
    expect(modelIdx).toBeLessThan(effortIdx)
    // No flicker to default on the way (last value must be high).
    expect(seenEffort[seenEffort.length - 1]).toBe('high')
  })

  it('inherits effort that only surfaces AFTER the model push (real Claude flow)', async () => {
    // The actual reported bug: effort is NOT in session/new — it appears only
    // after the model is set (effort levels depend on async-loaded model info).
    // The push-back drains until empty, so the late-surfaced effort still gets
    // reconciled to the saved value and pushed.
    const model: SessionConfigOption = {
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
    // Only model in the initial bag; effort surfaces on the model set.
    const built = buildService({
      statefulBag: [{ ...model }],
      statefulEffortAppearsOnModelSet: true,
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.agentDefaults.setDefault('fake', 'effort', 'high')

    const seenEffort: string[] = []
    const s = await svc.createSession()
    const stop = autorun((r) => {
      const v = s.configOptions.read(r).find((o) => o.id === 'effort')?.currentValue
      if (v !== undefined) seenEffort.push(String(v))
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 50))
    stop.dispose()

    expect(s.configOptions.get().find((o) => o.id === 'model')?.currentValue).toBe('opus')
    expect(s.configOptions.get().find((o) => o.id === 'effort')?.currentValue).toBe('high')
    const calls = built.client.connected[0]!.agent.setConfigOptionCalls
    expect(calls).toContainEqual({ sessionId: 'agent-1', configId: 'model', value: 'opus' })
    expect(calls).toContainEqual({ sessionId: 'agent-1', configId: 'effort', value: 'high' })
    // effort never flashes default on screen.
    expect(seenEffort).not.toContain('default')
    expect(seenEffort[seenEffort.length - 1]).toBe('high')
  })

  it('keeps a seeded model-dependent option visible across session/new (no disappear/reappear)', async () => {
    // The reported flicker "先消失再出现": effort was seeded from the cache (so
    // the bar shows it immediately at the saved `high`), but session/new only
    // returns model+mode (effort surfaces only after the model push). The
    // authoritative bag must NOT drop the seeded effort — it stays visible until
    // the agent re-advertises it, so the option never disappears then reappears.
    const model: SessionConfigOption = {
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
    const effort: SessionConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    }
    // The cache (from a previous session) knows about effort; session/new does
    // not, and effort surfaces only on the model push.
    const built = buildService({
      statefulBag: [{ ...model }],
      statefulEffortAppearsOnModelSet: true,
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    built.agentDefaults.setDefault('fake', 'effort', 'high')
    // Prime the per-agent cache so the optimistic seed includes effort.
    built.configOptionsCache.set('fake', [{ ...model }, { ...effort }])

    // Record the *presence* of effort over time: it must never go absent once seeded.
    const presence: boolean[] = []
    const seenEffort: string[] = []
    const s = await svc.createSession()
    const stop = autorun((r) => {
      const opt = s.configOptions.read(r).find((o) => o.id === 'effort')
      presence.push(opt !== undefined)
      if (opt?.type === 'select') seenEffort.push(String(opt.currentValue))
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 50))
    stop.dispose()

    // Seeded immediately, and never disappeared afterwards.
    expect(presence[0]).toBe(true)
    expect(presence).not.toContain(false)
    // No flash to default; ends at the inherited high.
    expect(seenEffort).not.toContain('default')
    expect(s.configOptions.get().find((o) => o.id === 'effort')?.currentValue).toBe('high')
    const calls = built.client.connected[0]!.agent.setConfigOptionCalls
    expect(calls).toContainEqual({ sessionId: 'agent-1', configId: 'effort', value: 'high' })
  })
})

describe('AcpSessionService — AI Fix sessions (configDesiredOverrides + suppressDefaults)', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  const MODEL: SessionConfigOption = {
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

  it('pushes configDesiredOverrides on attach and marks history aiFix — without touching agent defaults', async () => {
    const built = buildService({
      newSessionResult: { configOptions: [{ ...MODEL }] },
      setConfigOptionResult: { configOptions: [{ ...MODEL, currentValue: 'opus' }] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession('fake', {
      title: 'AI Fix: a.ts',
      aiFix: true,
      configDesiredOverrides: { model: 'opus' },
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toEqual([
      { sessionId: 'agent-1', configId: 'model', value: 'opus' },
    ])
    expect(s.configOptions.get()[0]?.currentValue).toBe('opus')
    // The history row is tagged so resume rebuilds the suppressDefaults channel.
    expect(built.history.get('agent-1')?.aiFix).toBe(true)
    // Pollution regression: the AI Fix override must NOT leak into the
    // per-agent defaults the user's chat sessions seed from.
    expect(built.agentDefaults.getDefaults('fake')).toEqual({})
  })

  it('overrides win over agent defaults when both seed the same configId', async () => {
    // Server says haiku; the user's per-agent default is opus; the AI Fix
    // setting says sonnet. The override must be the value pushed on attach.
    const built = buildService({
      newSessionResult: { configOptions: [{ ...MODEL, currentValue: 'haiku' }] },
      setConfigOptionResult: { configOptions: [{ ...MODEL, currentValue: 'sonnet' }] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    built.agentDefaults.setDefault('fake', 'model', 'opus')
    const s = await svc.createSession('fake', {
      aiFix: true,
      configDesiredOverrides: { model: 'sonnet' },
    })
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 20))
    const agent = built.client.connected[0]!.agent
    expect(agent.setConfigOptionCalls).toEqual([
      { sessionId: 'agent-1', configId: 'model', value: 'sonnet' },
    ])
    // And the user's default survived — only the session diverged.
    expect(built.agentDefaults.getDefaults('fake')).toEqual({ model: 'opus' })
  })

  it('a mid-session pick on an AI Fix session writes history but NOT agent defaults', async () => {
    const built = buildService({
      newSessionResult: { configOptions: [{ ...MODEL }] },
      setConfigOptionResult: { configOptions: [{ ...MODEL, currentValue: 'opus' }] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession('fake', { aiFix: true })
    await s.whenConnected()
    await s.setConfigOption('model', 'opus')
    const entry = built.history.list().find((e) => e.id === s.sessionIdOnAgent.get())
    expect(entry?.configOptions).toEqual({ model: 'opus' })
    expect(built.agentDefaults.getDefaults('fake')).toEqual({})
  })

  it('a plain session still records picks into agent defaults (suppress is opt-in)', async () => {
    const built = buildService({
      newSessionResult: { configOptions: [{ ...MODEL }] },
      setConfigOptionResult: { configOptions: [{ ...MODEL, currentValue: 'opus' }] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    await s.setConfigOption('model', 'opus')
    expect(built.agentDefaults.getDefaults('fake')).toEqual({ model: 'opus' })
    expect(built.history.get('agent-1')?.aiFix).toBeUndefined()
  })
})

describe('AcpSessionService — agent-initiated mode mirroring', () => {
  let svc: AcpSessionService

  afterEach(() => {
    svc?.dispose()
  })

  const MODE: SessionConfigOption & { type: 'select' } = {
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

  function modeUpdate(value: string) {
    return {
      sessionUpdate: 'config_option_update' as const,
      configOptions: [{ ...MODE, currentValue: value }],
    }
  }

  it('mirrors a live agent mode change into history and leaves defaults alone', async () => {
    const built = buildService({ newSessionResult: { configOptions: [{ ...MODE }] } })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    const sid = s.sessionIdOnAgent.get()!
    expect(built.history.get(sid)?.configOptions).toEqual({ mode: 'plan' })

    // Plan approved: the agent switches itself to bypass and broadcasts it.
    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: sid,
      update: modeUpdate('bypassPermissions'),
    })

    const entry = built.history.get(sid)
    expect(entry?.configOptions).toEqual({ mode: 'bypassPermissions' })
    expect(entry?.configLabels).toEqual({ mode: 'Bypass permissions' })
    // An agent drive is not a user choice — new sessions must keep inheriting plan.
    expect(built.agentDefaults.getDefaults('fake')).toEqual({})
  })

  it('does not persist a mode change while replaying history', async () => {
    const built = buildService({ newSessionResult: { configOptions: [{ ...MODE }] } })
    svc = built.svc
    await built.history.initialize()
    const s = await svc.createSession()
    await s.whenConnected()
    const sid = s.sessionIdOnAgent.get()!
    s.beginHistoryReplay()
    try {
      built.client.connected[0]!.sink.onSessionUpdate({
        sessionId: sid,
        update: modeUpdate('bypassPermissions'),
      })
    } finally {
      s.endHistoryReplay()
    }
    // Replayed traffic is not a live fact.
    expect(built.history.get(sid)?.configOptions).toEqual({ mode: 'plan' })
  })

  it('keeps the AI Fix mode pin when the agent reports a different mode', async () => {
    const built = buildService({
      newSessionResult: { configOptions: [{ ...MODE }] },
      setConfigOptionResult: { configOptions: [{ ...MODE }] },
    })
    svc = built.svc
    await built.history.initialize()
    await built.agentDefaults.initialize()
    const s = await svc.createSession('fake', { title: 'AI Fix: a.ts', aiFix: true })
    await s.whenConnected()
    const sid = s.sessionIdOnAgent.get()!

    built.client.connected[0]!.sink.onSessionUpdate({
      sessionId: sid,
      update: modeUpdate('bypassPermissions'),
    })

    // suppressDefaults isolates the pinned row from agent-driven changes.
    expect(built.history.get(sid)?.configOptions).toEqual({ mode: 'plan' })
    expect(built.agentDefaults.getDefaults('fake')).toEqual({})
  })
})
