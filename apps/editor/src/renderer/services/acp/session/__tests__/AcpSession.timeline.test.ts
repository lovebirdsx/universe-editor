/*---------------------------------------------------------------------------------------------
 *  Tests for the unified chat timeline maintained by AcpSession. Drives the
 *  facade with the same FakeAcpClientService + StubAgent harness used by
 *  AcpSessionService.test.ts so we exercise the real session/update routing
 *  path without touching the SDK wire.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import {
  AgentSideConnection,
  ClientSideConnection,
  PROTOCOL_VERSION,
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
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk'
import { AcpSession, stripSelectionReplayChunk, type IAcpSession } from '../acpSession.js'
import {
  DIFF_SIDE_CAP,
  MEDIA_DATA_CAP,
  MESSAGE_TEXT_CAP,
  MESSAGE_TEXT_REBUILD_AT,
  MESSAGE_TEXT_TRUNCATED_MARKER,
  RAW_INPUT_CAP,
  TERMINAL_OUTPUT_CAP,
  TERMINAL_OUTPUT_REBUILD_AT,
  TERMINAL_OUTPUT_TRUNCATED_MARKER,
  TOOL_TEXT_BLOCK_CAP,
} from '../acpContentLimits.js'
import { AcpSessionService } from '../acpSessionService.js'
import { AcpCompactionStatsService } from '../acpCompactionStats.js'
import { AcpSessionHistoryService } from '../acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../acpSideTaskIndex.js'
import { AcpAgentDefaultsService } from '../acpAgentDefaultsService.js'
import { AcpAuthGuidanceService } from '../acpAuthGuidanceService.js'
import { stubAcpCodexAutoReviewGuard } from './stubAcpCodexAutoReviewGuard.js'
import { AcpSessionFactory } from '../acpSessionFactory.js'
import type { IAcpMessageAttachmentStore } from '../acpMessageAttachmentStore.js'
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
import type { SelectionContext } from '../../promptContext.js'
import { createInMemoryAcpPair } from '../../testing/inMemoryAcpPair.js'
import { stubEnvSnapshotService } from './stubEnvSnapshotService.js'
import { stubAcpModelCandidateService } from './stubAcpModelCandidateService.js'
import { stubSubProjectService } from './stubSubProjectService.js'
import { stubLastSessionCwdServiceForTest } from './stubLastSessionCwdService.js'
import { stubClaudeConfigService } from './stubClaudeConfigService.js'
import { stubCodexConfigService } from './stubCodexConfigService.js'
import { stubWindowsService } from './stubWindowsService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

const FAKE_URI_IDENTITY = new UriIdentityService('linux')

class InMemoryMessageAttachments implements IAcpMessageAttachmentStore {
  declare readonly _serviceBrand: undefined
  private readonly selections = new Map<string, readonly SelectionContext[]>()
  initialize(): Promise<void> {
    return Promise.resolve()
  }
  saveSelections(
    sessionId: string,
    messageId: string,
    selections: readonly SelectionContext[],
  ): void {
    this.selections.set(
      `${sessionId}:${messageId}`,
      selections.map((selection) => ({ ...selection })),
    )
  }
  getSelections(sessionId: string, messageId: string): readonly SelectionContext[] {
    return this.selections.get(`${sessionId}:${messageId}`) ?? []
  }
  removeMessages(sessionId: string, messageIds: readonly string[]): void {
    for (const id of messageIds) this.selections.delete(`${sessionId}:${id}`)
  }
  copySession(): void {}
  removeSession(): void {}
  clear(): void {
    this.selections.clear()
  }
}

class FakeAgentRegistry implements IAcpAgentRegistry {
  declare readonly _serviceBrand: undefined
  list() {
    return [{ id: 'fake', name: 'Fake Agent', command: '/x', args: [] }]
  }
  allAgentIds(): readonly string[] {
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
  notify(_opts: { severity: unknown; message: string }): INotificationHandle {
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
  tryAutoApprove(_p: RequestPermissionRequest): RequestPermissionResponse | undefined {
    return undefined
  }
  persistAllow(_kind: string): void {}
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

function makeAgentDefaults(): AcpAgentDefaultsService {
  return new AcpAgentDefaultsService(
    new FakeStorage(),
    new FakeWorkspaceService(),
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
}

function nullProviderContext(): IAcpSessionProviderContext {
  return {
    _serviceBrand: undefined,
    onDidChangeContext: Event.None,
    getProviderContext: () => undefined,
    refresh: async () => {},
  }
}

function anthropicProviderContext(): IAcpSessionProviderContext {
  return {
    _serviceBrand: undefined,
    onDidChangeContext: Event.None,
    getProviderContext: () => ({
      providerId: 'anthropic',
      protocol: 'anthropic-messages',
      pricingSource: { id: 'catalog', options: { vendor: 'anthropic' } },
    }),
    refresh: async () => {},
  }
}

interface StubAgentOptions {
  promptHangs?: boolean
  agentCapabilities?: Record<string, unknown>
}

class StubAgent implements Agent {
  readonly promptCalls: PromptRequest[] = []
  constructor(
    private readonly _agentSessionId: string,
    private readonly _opts: StubAgentOptions = {},
  ) {}
  initialize(_p: InitializeRequest): Promise<InitializeResponse> {
    return Promise.resolve({
      protocolVersion: 1,
      agentCapabilities: this._opts.agentCapabilities ?? {
        loadSession: false,
        promptCapabilities: {},
      },
      authMethods: [],
    } as unknown as InitializeResponse)
  }
  newSession(_p: NewSessionRequest): Promise<NewSessionResponse> {
    return Promise.resolve({ sessionId: this._agentSessionId } as unknown as NewSessionResponse)
  }
  prompt(p: PromptRequest): Promise<PromptResponse> {
    this.promptCalls.push(p)
    const nextError = this._nextPromptError
    this._nextPromptError = undefined
    if (nextError !== undefined) return Promise.reject(nextError)
    if (this._opts.promptHangs) return new Promise<never>(() => {})
    return Promise.resolve({ stopReason: 'end_turn' } as unknown as PromptResponse)
  }
  /** Reject only the next prompt() call — used to land an `[error]` sentinel. */
  private _nextPromptError: Error | undefined
  rejectNextPrompt(err: Error): void {
    this._nextPromptError = err
  }
  cancel(_p: CancelNotification): Promise<void> {
    return Promise.resolve()
  }
  setSessionConfigOption(
    _p: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    return Promise.resolve({} as unknown as SetSessionConfigOptionResponse)
  }
  loadSession(_p: LoadSessionRequest): Promise<LoadSessionResponse> {
    return Promise.resolve({} as unknown as LoadSessionResponse)
  }
  authenticate(_p: AuthenticateRequest): Promise<AuthenticateResponse | void> {
    return Promise.resolve()
  }
}

interface ConnectedSession {
  readonly sink: IAcpClientNotificationSink
  readonly agent: StubAgent
}

class FakeAcpClientService implements IAcpClientService {
  declare readonly _serviceBrand: undefined
  readonly connected: ConnectedSession[] = []
  private _agentSeq = 0
  private _sink: IAcpClientNotificationSink | undefined
  constructor(private readonly _opts: { stubOptions?: StubAgentOptions } = {}) {}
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
    const agent = new StubAgent(agentSessionId, this._opts.stubOptions ?? {})
    const _agentConn = new AgentSideConnection(() => agent, pair.agentStream)
    void _agentConn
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
    this.connected.push({ sink, agent })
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

function makeService(
  client: FakeAcpClientService,
  config?: IConfigurationService,
  changeTracker: StubSessionChangeTracker = new StubSessionChangeTracker(),
  providerContext: IAcpSessionProviderContext = nullProviderContext(),
): AcpSessionService {
  const notification = new StubNotificationService()
  const telemetry = new NoopTelemetryService() as ITelemetryService
  const history = makeHistory()
  const agentDefaults = makeAgentDefaults()
  const messageAttachments = new InMemoryMessageAttachments()
  const sessionFactory = new AcpSessionFactory(
    telemetry,
    history,
    agentDefaults,
    changeTracker,
    new StubSessionTitleService(),
    new AcpCompactionStatsService(
      new FakeStorage(),
      new NoopTelemetryService(),
      new StubLoggerService(),
    ),
    messageAttachments,
    providerContext,
  )
  const service = new AcpSessionService(
    client,
    new FakeAgentRegistry(),
    new FakeWorkspaceService(),
    config ?? new ConfigurationService(),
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
    sessionFactory,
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
  attachmentStores.set(service, messageAttachments)
  return service
}

const attachmentStores = new WeakMap<AcpSessionService, InMemoryMessageAttachments>()

describe('stripSelectionReplayChunk', () => {
  const selection: SelectionContext = {
    uri: 'file:///w/src/a.ts',
    relPath: 'src/a.ts',
    text: 'const x = 1',
    startLine: 12,
    endLine: 12,
    languageId: 'typescript',
  }
  const update = (text: string): SessionUpdate => ({
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text },
  })

  it('drops exact embedded-resource replay text for both built-in agent shapes', () => {
    const link = '[@a.ts](file:///w/src/a.ts)'
    const context = '<context ref="file:///w/src/a.ts">\nconst x = 1\n</context>'
    expect(stripSelectionReplayChunk(update(link), [selection])).toBeUndefined()
    expect(stripSelectionReplayChunk(update(`\n${context}`), [selection])).toBeUndefined()
    expect(stripSelectionReplayChunk(update(`${link}\n${context}`), [selection])).toBeUndefined()
  })

  it('drops the exact fallback fence but preserves unrelated transcript text', () => {
    expect(
      stripSelectionReplayChunk(update('```typescript src/a.ts:12\nconst x = 1\n```'), [selection]),
    ).toBeUndefined()
    const unrelated = update('Please keep this user-authored context explanation.')
    expect(stripSelectionReplayChunk(unrelated, [selection])).toBe(unrelated)
  })
})

describe('AcpSession.timeline', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    client = new FakeAcpClientService()
    svc = makeService(client)
  })

  afterEach(() => {
    svc.dispose()
  })

  it('marks an AskUserQuestion tool call as requiring a user decision', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'ask',
        title: 'Asking for your input',
        kind: 'other',
        status: 'in_progress',
        _meta: { claudeCode: { toolName: 'AskUserQuestion' } },
      },
    })

    expect(s.toolCalls.get().find((t) => t.id === 'ask')?.requiresUserDecision).toBe(true)
  })

  it('interleaves message / tool_call slots in arrival order; plan stays off the timeline', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcA',
        title: 'A',
        kind: 'read',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello ' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcB',
        title: 'B',
        kind: 'edit',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'first plan', priority: 'high', status: 'pending' }],
      },
    })
    // Once tool tcB seals the 'hello ' message, a later agent_message_chunk no
    // longer merges back into it — it opens a fresh card appended at the end.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'world' },
      },
    })

    // Plan is rendered as a sticky bar, not a timeline slot.
    const kinds = s.timeline.get().map((it) => it.kind)
    expect(kinds).toEqual(['toolCall', 'message', 'toolCall', 'message'])
    expect(s.plan.get().map((e) => e.content)).toEqual(['first plan'])
    // The pre-tool message is sealed and keeps only its own chunk.
    const firstMessage = s.timeline.get()[1]!
    if (firstMessage.kind !== 'message') throw new Error('unreachable')
    expect(firstMessage.message.text).toBe('hello ')
    expect(firstMessage.message.streaming).toBe(false)
    // The post-tool chunk is its own trailing card, still streaming.
    const lastMessage = s.timeline.get()[3]!
    if (lastMessage.kind !== 'message') throw new Error('unreachable')
    expect(lastMessage.message.text).toBe('world')
    expect(lastMessage.message.streaming).toBe(true)
  })

  it('a thought after tool calls opens a fresh card at the end', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'first thought' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcA',
        title: 'A',
        kind: 'read',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcB',
        title: 'B',
        kind: 'edit',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'second thought' },
      },
    })

    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.kind)).toEqual(['message', 'toolCall', 'toolCall', 'message'])
    const thoughts = timeline
      .map((it) => (it.kind === 'message' ? it.message : null))
      .filter((m): m is NonNullable<typeof m> => m !== null)
    expect(thoughts.map((m) => m.role)).toEqual(['thought', 'thought'])
    expect(thoughts.map((m) => m.text)).toEqual(['first thought', 'second thought'])
  })

  it('tool_call_update keeps the slot at its original index', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcA',
        title: 'A',
        kind: 'read',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcB',
        title: 'B',
        kind: 'edit',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tcA',
        status: 'completed',
      },
    })

    const ids = s.timeline.get().map((it) => (it.kind === 'toolCall' ? it.id : it.kind))
    expect(ids).toEqual(['tcA', 'tcB'])
    const first = s.timeline.get()[0]!
    if (first.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(first.call.status).toBe('completed')
  })

  it('stores the Explore result back-link and carries it across updates', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'explore-result',
        title: 'Saved Explore result: a.md',
        kind: 'edit',
        status: 'completed',
        _meta: { '_universe/exploreResultOf': 'toolu_task' },
      },
    })
    const call = (): { exploreResultOf?: string } => {
      const item = s.timeline.get()[0]!
      if (item.kind !== 'toolCall') throw new Error('expected toolCall')
      return item.call
    }
    expect(call().exploreResultOf).toBe('toolu_task')

    // A later update that only changes status must not erase the back-link.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'explore-result', status: 'failed' },
    })
    expect(call().exploreResultOf).toBe('toolu_task')

    // A fresh value wins; a malformed one leaves the last good value alone.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'explore-result',
        _meta: { '_universe/exploreResultOf': 'toolu_task_2' },
      },
    })
    expect(call().exploreResultOf).toBe('toolu_task_2')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'explore-result',
        _meta: { '_universe/exploreResultOf': 42 },
      },
    })
    expect(call().exploreResultOf).toBe('toolu_task_2')
  })

  it('folds codex-acp out-of-band terminal output into the execute card text', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // The fork starts an execute tool call whose `content` carries only a
    // `terminal` placeholder — the real output streams via `_meta` deltas.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'term-1',
        title: 'ls -la',
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'term-1' }],
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-1',
        _meta: { terminal_output_delta: { data: 'line1\n', terminal_id: 'term-1' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-1',
        _meta: { terminal_output_delta: { data: 'line2\n', terminal_id: 'term-1' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-1',
        status: 'completed',
        _meta: { terminal_exit: { exit_code: 0, signal: null, terminal_id: 'term-1' } },
      },
    })

    const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'term-1')
    if (!slot || slot.kind !== 'toolCall') throw new Error('expected execute toolCall')
    // Deltas accumulate; the placeholder never leaks into the body.
    expect(slot.call.text).toBe('line1\nline2\n')
    expect(slot.call.text).not.toContain('[terminal:')
    expect(slot.call.status).toBe('completed')
  })

  it('inbound caps: terminal output, tool text blocks, and rawInput are bounded on ingest', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // Terminal accumulator: stream past the rebuild threshold in one delta.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'term-cap',
        title: 'spam',
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'term-cap' }],
      },
    })
    const tailMarker = 'END-OF-OUTPUT'
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-cap',
        _meta: {
          terminal_output_delta: {
            data: 'x'.repeat(TERMINAL_OUTPUT_REBUILD_AT + 1) + tailMarker,
            terminal_id: 'term-cap',
          },
        },
      },
    })

    const termSlot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'term-cap')
    if (!termSlot || termSlot.kind !== 'toolCall') throw new Error('expected execute toolCall')
    expect(termSlot.call.text.startsWith(TERMINAL_OUTPUT_TRUNCATED_MARKER)).toBe(true)
    expect(termSlot.call.text.length).toBe(
      TERMINAL_OUTPUT_TRUNCATED_MARKER.length + TERMINAL_OUTPUT_CAP,
    )
    expect(termSlot.call.text.endsWith(tailMarker)).toBe(true)

    // Hysteresis: a small follow-up delta appends without rebuilding again.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-cap',
        _meta: { terminal_output_delta: { data: 'more', terminal_id: 'term-cap' } },
      },
    })
    const termSlot2 = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'term-cap')
    if (!termSlot2 || termSlot2.kind !== 'toolCall') throw new Error('expected execute toolCall')
    expect(termSlot2.call.text.endsWith(`${tailMarker}more`)).toBe(true)

    // Tool-call content: an oversized text block is capped on ingest.
    const bigText = 'b'.repeat(TOOL_TEXT_BLOCK_CAP + 10)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-big',
        title: 'Read',
        kind: 'read',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: bigText } }],
      },
    })
    const bigSlot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'tc-big')
    if (!bigSlot || bigSlot.kind !== 'toolCall') throw new Error('expected toolCall')
    const block = bigSlot.call.blocks[0]
    if (block?.type !== 'text') throw new Error('expected text block')
    expect(block.text).toContain('chars truncated')
    expect(block.text.length).toBeLessThan(bigText.length)

    // rawInput: small inputs land; oversized ones are dropped (undefined).
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-small-raw',
        title: 'R1',
        kind: 'read',
        status: 'completed',
        rawInput: { command: 'ls' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-big-raw',
        title: 'R2',
        kind: 'read',
        status: 'completed',
        rawInput: { blob: 'x'.repeat(RAW_INPUT_CAP) },
      },
    })
    const find = (id: string) => {
      const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === id)
      if (!slot || slot.kind !== 'toolCall') throw new Error(`expected toolCall ${id}`)
      return slot.call
    }
    expect(find('tc-small-raw').rawInput).toEqual({ command: 'ls' })
    expect(find('tc-big-raw').rawInput).toBeUndefined()

    // A fresh oversized rawInput on an update clears the stored one outright —
    // it must not fall back to the previous value.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-small-raw',
        rawInput: { blob: 'x'.repeat(RAW_INPUT_CAP) },
      },
    })
    expect(find('tc-small-raw').rawInput).toBeUndefined()
  })

  it('inbound caps: streamed message text, media chunks, and diff sides are bounded on ingest', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // Message accumulator: stream one oversized chunk, then a follow-up chunk
    // that trips the hysteresis gate on merge.
    const bigChunk = 'a'.repeat(MESSAGE_TEXT_REBUILD_AT + 100)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: bigChunk },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'END' },
      },
    })
    const msg = s.messages.get()[0]
    if (!msg) throw new Error('expected an agent message')
    expect(msg.text.startsWith(MESSAGE_TEXT_TRUNCATED_MARKER)).toBe(true)
    expect(msg.text.endsWith('END')).toBe(true)
    expect(msg.text.length).toBe(MESSAGE_TEXT_TRUNCATED_MARKER.length + MESSAGE_TEXT_CAP)
    // The blocks and the derived text stay consistent (no double residency of
    // the dropped head).
    expect(msg.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')).toBe(msg.text)

    // Media chunk in the message stream: oversized base64 data is emptied but
    // the block survives with its mimeType.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'A'.repeat(MEDIA_DATA_CAP + 1), mimeType: 'image/png' },
      },
    })
    const msg2 = s.messages.get()[0]
    const imageBlock = msg2?.blocks.find((b) => b.type === 'image')
    if (imageBlock?.type !== 'image') throw new Error('expected an image block')
    expect(imageBlock.data).toBe('')
    expect(imageBlock.mimeType).toBe('image/png')

    // Diff sides: oversized old/new text are truncated on ingest.
    const bigSide = 'd'.repeat(DIFF_SIDE_CAP + 1)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-diff',
        title: 'Edit',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/a.ts', oldText: bigSide, newText: bigSide }],
      },
    })
    const diffSlot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'tc-diff')
    if (!diffSlot || diffSlot.kind !== 'toolCall') throw new Error('expected toolCall')
    const diff = diffSlot.call.diffs[0]
    if (!diff) throw new Error('expected a diff entry')
    expect(diff.oldText).toContain('chars truncated')
    expect(diff.newText).toContain('chars truncated')
    expect(diff.oldText.length).toBeLessThan(bigSide.length)
  })

  it('a full terminal_output snapshot replaces accumulated deltas', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'term-2',
        title: 'echo hi',
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'term-2' }],
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-2',
        _meta: { terminal_output_delta: { data: 'partial', terminal_id: 'term-2' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'term-2',
        status: 'completed',
        _meta: { terminal_output: { data: 'full output\n', terminal_id: 'term-2' } },
      },
    })

    const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'term-2')
    if (!slot || slot.kind !== 'toolCall') throw new Error('expected execute toolCall')
    expect(slot.call.text).toBe('full output\n')
  })

  it('plan updates land on the plan observable, not the timeline', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'v1', priority: 'medium', status: 'pending' }],
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcA',
        title: 'A',
        kind: 'read',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'v2-a', priority: 'high', status: 'pending' },
          { content: 'v2-b', priority: 'medium', status: 'pending' },
        ],
      },
    })

    // Only the tool call is on the timeline; plan replaced in place on its own observable.
    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.kind)).toEqual(['toolCall'])
    expect(s.plan.get().map((e) => e.content)).toEqual(['v2-a', 'v2-b'])
  })

  it('marks a streaming message as streaming:true mid-turn and false after the turn ends', async () => {
    // promptHangs keeps the turn open so chunks land while streaming is in flight.
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('hi')
    await new Promise((r) => setTimeout(r, 5))

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'part1 ' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'part2' },
      },
    })
    // The second chunk merges in place inside the 16ms batch window — wait for
    // the commit so `.get()` reflects the merged text.
    await new Promise((r) => setTimeout(r, 25))

    const midAgent = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? it.message : null))
      .find((m) => m?.role === 'agent')
    expect(midAgent).toBeDefined()
    expect(midAgent?.streaming).toBe(true)
    expect(midAgent?.text).toBe('part1 part2')

    await s.cancelTurn()
    await promptPromise

    const endAgent = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? it.message : null))
      .find((m) => m?.role === 'agent' && m.text === 'part1 part2')
    expect(endAgent).toBeDefined()
    expect(endAgent?.streaming).toBe(false)
  })

  it('dispatches attached images as leading image blocks and shows them on the user message', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('look', undefined, undefined, [
      { id: 'i1', mimeType: 'image/png', dataBase64: 'AAA', byteSize: 3 },
    ])
    await new Promise((r) => setTimeout(r, 10))

    expect(conn.agent.promptCalls).toHaveLength(1)
    const blocks = conn.agent.promptCalls[0]!.prompt
    // Image leads, then the text block.
    expect(blocks[0]).toEqual({ type: 'image', data: 'AAA', mimeType: 'image/png' })
    expect(blocks.some((b) => b.type === 'text' && b.text === 'look')).toBe(true)

    // The user message on the timeline carries the image block too.
    const userMsg = s.timeline
      .get()
      .flatMap((it) => (it.kind === 'message' ? [it.message] : []))
      .find((m) => m.role === 'user')
    expect(userMsg?.blocks.some((b) => b.type === 'image')).toBe(true)

    await s.cancelTurn()
    await promptPromise
  })

  it('dispatches file attachments as resource_link blocks after images', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt(
      '',
      undefined,
      undefined,
      [{ id: 'i1', mimeType: 'image/png', dataBase64: 'AAA', byteSize: 3, attachmentId: 'att-i' }],
      [
        {
          id: 'att-f',
          name: 'notes.txt',
          mimeType: 'text/plain',
          byteSize: 5,
          uri: 'file:///tmp/attachments/att-f/notes.txt',
        },
      ],
    )
    await new Promise((r) => setTimeout(r, 10))

    expect(conn.agent.promptCalls).toHaveLength(1)
    const blocks = conn.agent.promptCalls[0]!.prompt
    expect(blocks[0]).toMatchObject({ type: 'image', data: 'AAA', mimeType: 'image/png' })
    expect(blocks[1]).toMatchObject({
      type: 'resource_link',
      uri: 'file:///tmp/attachments/att-f/notes.txt',
      name: 'notes.txt',
      mimeType: 'text/plain',
      size: 5,
      _meta: {
        mobileAttachment: {
          id: 'att-f',
          kind: 'file',
          name: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        },
      },
    })
    expect(blocks.some((b) => b.type === 'text' && b.text === '')).toBe(false)

    const userMsg = s.timeline
      .get()
      .flatMap((it) => (it.kind === 'message' ? [it.message] : []))
      .find((m) => m.role === 'user')
    expect(userMsg?.blocks.some((b) => b.type === 'resource_link')).toBe(true)

    await s.cancelTurn()
    await promptPromise
  })

  it('keeps attached selection snapshots on the local user message', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()

    const selectionContexts = [
      {
        uri: 'file:///w/src/a.ts',
        relPath: 'src/a.ts',
        text: 'const x = 1',
        startLine: 12,
        endLine: 12,
        languageId: 'typescript',
      },
    ] as const
    const promptPromise = s.sendPrompt('explain', undefined, selectionContexts)
    await new Promise((r) => setTimeout(r, 10))

    const userMsg = s.timeline
      .get()
      .flatMap((it) => (it.kind === 'message' ? [it.message] : []))
      .find((m) => m.role === 'user')
    expect(userMsg?.selectionContexts).toEqual(selectionContexts)
    expect(userMsg?.blocks).toEqual([{ type: 'text', text: 'explain' }])

    await s.cancelTurn()
    await promptPromise
  })

  it('a cancel retracts the just-sent user message from the timeline', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()

    const promptPromise = s.sendPrompt('please cancel me')
    await new Promise((r) => setTimeout(r, 5))
    await s.cancelTurn()
    await promptPromise

    // No trace of the cancelled turn: no '[cancelled]' sentinel, and the sent
    // user message is retracted — the restore event carries the draft back to
    // the input box, so the timeline would otherwise duplicate it.
    const slots = s.timeline.get().filter((it) => it.kind === 'message')
    expect(slots).toHaveLength(0)
    expect(s.messages.get()).toHaveLength(0)
  })

  it('only the active streaming message carries streaming:true across role switches', async () => {
    svc.dispose()
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('go')
    await new Promise((r) => setTimeout(r, 5))

    const messages = () =>
      s.timeline
        .get()
        .filter((it) => it.kind === 'message')
        .map((it) => (it.kind === 'message' ? it.message : null))
        .filter((m): m is NonNullable<typeof m> => m !== null && m.role !== 'user')

    const expectAtMostOneStreaming = () => {
      const streamingCount = messages().filter((m) => m.streaming).length
      expect(streamingCount).toBeLessThanOrEqual(1)
    }

    // Step 1: thought chunk → thought streaming.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking...' },
      },
    })
    {
      const thought = messages().find((m) => m.role === 'thought')
      expect(thought?.streaming).toBe(true)
      expectAtMostOneStreaming()
    }

    // Step 2: agent chunk → thought collapses to streaming:false, agent takes over.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'answer part1' },
      },
    })
    {
      const ms = messages()
      const thought = ms.find((m) => m.role === 'thought')
      const agent = ms.find((m) => m.role === 'agent' && m.text === 'answer part1')
      expect(thought?.streaming).toBe(false)
      expect(agent?.streaming).toBe(true)
      expectAtMostOneStreaming()
    }

    // Step 3: second agent chunk merges into the same agent message.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'answer part2' },
      },
    })
    // In-place merge inside the batch window — wait for the commit before
    // reading the merged text.
    await new Promise((r) => setTimeout(r, 25))
    {
      const agent = messages().find(
        (m) => m.role === 'agent' && m.text === 'answer part1answer part2',
      )
      expect(agent?.streaming).toBe(true)
      expectAtMostOneStreaming()
    }

    // Step 4: switch back to thought → previous agent message collapses.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'more thinking' },
      },
    })
    {
      const ms = messages()
      const agent = ms.find((m) => m.role === 'agent' && m.text === 'answer part1answer part2')
      const latestThought = [...ms].reverse().find((m) => m.role === 'thought')
      expect(agent?.streaming).toBe(false)
      expect(latestThought?.streaming).toBe(true)
      expectAtMostOneStreaming()
    }

    // Turn cleanup: _flushStream tears down the remaining streaming message.
    await s.cancelTurn()
    await promptPromise
    for (const m of messages()) {
      expect(m.streaming).toBe(false)
    }
  })

  it('blank thought chunks never produce a message slot', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    for (const text of ['', '   ', '\n\t']) {
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
      })
    }

    const messages = s.timeline.get().filter((it) => it.kind === 'message')
    expect(messages).toHaveLength(0)
  })

  it('a blank thought followed by an agent message leaves only the agent card', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '   ' } },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } },
    })

    const messages = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? it.message : null))
      .filter((m): m is NonNullable<typeof m> => m !== null)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.role).toBe('agent')
    expect(messages[0]!.text).toBe('answer')
  })

  it('a blank chunk inside an active thought stream preserves inter-word spacing', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    for (const text of ['a', '', ' b']) {
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
      })
    }
    // Chunks merge in place inside the 16ms batch window — wait for the commit.
    await new Promise((r) => setTimeout(r, 25))

    const thoughts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? it.message : null))
      .filter((m): m is NonNullable<typeof m> => m !== null && m.role === 'thought')
    expect(thoughts).toHaveLength(1)
    expect(thoughts[0]!.text).toBe('a b')
  })

  it('a leading blank thought chunk is skipped but later content still opens a card', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'real' } },
    })

    const thoughts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? it.message : null))
      .filter((m): m is NonNullable<typeof m> => m !== null && m.role === 'thought')
    expect(thoughts).toHaveLength(1)
    expect(thoughts[0]!.text).toBe('real')
    expect(thoughts[0]!.streaming).toBe(true)
  })

  it('routes sub-agent updates into the parent tool call children', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcParent',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'sub thinking ' },
        _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'more' },
        _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcChild',
        title: 'Read',
        kind: 'read',
        status: 'completed',
        _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
      },
    })

    // Only the parent is on the top-level timeline; children fold inside it.
    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.kind)).toEqual(['toolCall'])
    const parent = timeline[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(parent.id).toBe('tcParent')
    const children = parent.call.children ?? []
    expect(children.map((c) => c.kind)).toEqual(['message', 'toolCall'])
    const childMsg = children[0]!
    if (childMsg.kind !== 'message') throw new Error('expected message')
    // Consecutive child chunks merge into one message.
    expect(childMsg.message.text).toBe('sub thinking more')
    const childTool = children[1]!
    if (childTool.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(childTool.id).toBe('tcChild')
    // The child tool call never leaks into the top-level toolCalls observable.
    expect(s.toolCalls.get().map((t) => t.id)).toEqual(['tcParent'])
  })

  it('breaks the child message merge when a child tool call interleaves', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const child = <T extends object>(u: T) => ({
      ...u,
      _meta: { claudeCode: { parentToolUseId: 'tcP' } },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcP',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } }),
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child({
        sessionUpdate: 'tool_call',
        toolCallId: 'tcInner',
        title: 'Read',
        kind: 'read',
        status: 'completed',
      }),
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } }),
    })

    const parent = s.timeline.get()[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    const children = parent.call.children ?? []
    // The tool call between the two chunks opens a fresh trailing message.
    expect(children.map((c) => c.kind)).toEqual(['message', 'toolCall', 'message'])
    const first = children[0]!
    const last = children[2]!
    if (first.kind !== 'message' || last.kind !== 'message') throw new Error('expected messages')
    expect(first.message.text).toBe('a')
    expect(last.message.text).toBe('b')
  })

  it('merges sub-agent children that arrive before their parent tool call', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // Child message arrives first (out-of-order); parent lands afterwards.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'early child' },
        _meta: { claudeCode: { parentToolUseId: 'tcLate' } },
      },
    })
    expect(s.timeline.get()).toHaveLength(0)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcLate',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })

    const parent = s.timeline.get()[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    const children = parent.call.children ?? []
    expect(children).toHaveLength(1)
    const c = children[0]!
    if (c.kind !== 'message') throw new Error('expected message')
    expect(c.message.text).toBe('early child')
  })

  it('keeps sub-agent children across a parent tool_call_update', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcP',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'child output' },
        _meta: { claudeCode: { parentToolUseId: 'tcP' } },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcP', status: 'completed' },
    })

    const parent = s.timeline.get()[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(parent.call.status).toBe('completed')
    const children = parent.call.children ?? []
    expect(children).toHaveLength(1)
    const c = children[0]!
    if (c.kind !== 'message') throw new Error('expected message')
    expect(c.message.text).toBe('child output')
  })

  it('re-attaches a child tool_call_update that drops parentToolUseId (PostToolUse hook)', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcParent',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })
    // Child tool call lands inside the parent, still pending.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcChild',
        title: 'Edit',
        kind: 'edit',
        status: 'pending',
        _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
      },
    })
    // PostToolUse hook completes it but omits parentToolUseId (the bug trigger).
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcChild', status: 'completed' },
    })

    // No orphan top-level slot — only the parent is on the timeline.
    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.id)).toEqual(['tcParent'])
    expect(s.toolCalls.get().map((t) => t.id)).toEqual(['tcParent'])

    const parent = timeline[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    const children = parent.call.children ?? []
    expect(children).toHaveLength(1)
    const childTool = children[0]!
    if (childTool.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(childTool.id).toBe('tcChild')
    // The hook update re-attached and flipped status; title/kind survive too.
    expect(childTool.call.status).toBe('completed')
    expect(childTool.call.kind).toBe('edit')
    expect(childTool.call.title).toBe('Edit')
  })

  it.each(['tool_call', 'tool_call_update'] as const)(
    'ignores a self-parent on %s and completes the top-level agent card',
    async (selfParentUpdate) => {
      const s = await svc.createSession()
      await s.whenConnected()
      const conn = client.connected[0]!
      const send = (update: SessionUpdate) =>
        conn.sink.onSessionUpdate({ sessionId: 'agent-1', update })

      send({
        sessionUpdate: 'tool_call',
        toolCallId: 'tcAgent',
        title: 'Task',
        kind: 'think',
        status: 'pending',
        ...(selfParentUpdate === 'tool_call'
          ? { _meta: { claudeCode: { parentToolUseId: 'tcAgent' } } }
          : {}),
      })
      send({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'child output' },
        _meta: { claudeCode: { parentToolUseId: 'tcAgent' } },
      })
      send({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tcAgent',
        status: 'in_progress',
        _meta: {
          claudeCode: {
            parentToolUseId: 'tcAgent',
            toolName: 'Agent',
            toolResponse: { elapsedTimeSeconds: 30 },
          },
        },
      })
      send({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tcAgent',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'task completed' } }],
      })

      expect(s.timeline.get().map((item) => item.id)).toEqual(['tcAgent'])
      expect(s.toolCalls.get().map((call) => call.id)).toEqual(['tcAgent'])
      const slot = s.timeline.get()[0]!
      if (slot.kind !== 'toolCall') throw new Error('expected toolCall')
      expect(slot.call.status).toBe('completed')
      expect(slot.call.title).toBe('Task')
      expect(slot.call.kind).toBe('think')
      expect(slot.call.blocks).toEqual([{ type: 'text', text: 'task completed' }])
      expect(slot.call.text).toBe('task completed')
      expect(slot.call.durationMs).toBeGreaterThanOrEqual(0)
      expect(s.toolCalls.get()[0]!.status).toBe('completed')
      expect(slot.call.children).toHaveLength(1)
      const child = slot.call.children![0]!
      if (child.kind !== 'message') throw new Error('expected message')
      expect(child.message.text).toBe('child output')
    },
  )

  it('preserves the real parent through a child self-parent heartbeat and completion', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const send = (update: SessionUpdate) =>
      conn.sink.onSessionUpdate({ sessionId: 'agent-1', update })

    send({
      sessionUpdate: 'tool_call',
      toolCallId: 'tcParent',
      title: 'Task',
      kind: 'think',
      status: 'in_progress',
    })
    send({
      sessionUpdate: 'tool_call',
      toolCallId: 'tcChild',
      title: 'Edit',
      kind: 'edit',
      status: 'pending',
      _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
    })
    send({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tcChild',
      status: 'in_progress',
      _meta: { claudeCode: { parentToolUseId: 'tcChild' } },
    })
    send({ sessionUpdate: 'tool_call_update', toolCallId: 'tcChild', status: 'completed' })

    expect(s.timeline.get().map((item) => item.id)).toEqual(['tcParent'])
    expect(s.toolCalls.get().map((call) => call.id)).toEqual(['tcParent'])
    const parent = s.timeline.get()[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(parent.call.status).toBe('in_progress')
    expect(parent.call.children).toHaveLength(1)
    const child = parent.call.children![0]!
    if (child.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(child.id).toBe('tcChild')
    expect(child.call.status).toBe('completed')
    expect(child.call.title).toBe('Edit')
    expect(child.call.children ?? []).toHaveLength(0)
  })

  it('records Codex Edit diff content as a session file change', async () => {
    svc.dispose()
    const tracker = new StubSessionChangeTracker()
    svc = makeService(client, undefined, tracker)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'codex-edit',
        title: 'Edit /work/new.ts',
        kind: 'edit',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: '/work/new.ts',
            oldText: null,
            newText: 'alpha\nbeta',
          },
        ],
      },
    })

    expect(tracker.records).toHaveLength(1)
    expect(tracker.records[0]).toMatchObject({
      sessionId: 'agent-1',
      path: '/work/new.ts',
      toolCallId: 'codex-edit',
      created: true,
    })
    expect(tracker.records[0]?.hunks).toEqual([
      {
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        lines: ['+alpha', '+beta'],
      },
    ])
  })

  it('suppressReplayToTimeline drops replay updates until endHistoryReplay resets it', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline()

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'baseline message' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcBaseline',
        title: 'Baseline',
        kind: 'read',
        status: 'completed',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'baseline plan', priority: 'high', status: 'pending' }],
      },
    })

    // Nothing replayed lands on the timeline / plan / toolCalls.
    expect(s.timeline.get()).toEqual([])
    expect(s.plan.get()).toEqual([])
    expect(s.toolCalls.get()).toEqual([])

    s.endHistoryReplay()

    // Post-replay traffic flows again.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'fresh message' },
      },
    })
    expect(s.timeline.get().map((it) => it.kind)).toEqual(['message'])
    const item = s.timeline.get()[0]!
    if (item.kind !== 'message') throw new Error('expected message')
    expect(item.message.text).toBe('fresh message')
  })

  it('seals the trailing replayed message when endHistoryReplay fires', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'replayed ' },
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'reply' },
      },
    })
    await new Promise((r) => setTimeout(r, 25))

    const before = s.timeline.get().find((it) => it.kind === 'message')
    if (before?.kind !== 'message') throw new Error('expected message')
    expect(before.message.text).toBe('replayed reply')
    expect(before.message.streaming).toBe(true)

    s.endHistoryReplay()

    const after = s.timeline.get().find((it) => it.kind === 'message')
    if (after?.kind !== 'message') throw new Error('expected message')
    expect(after.message.text).toBe('replayed reply')
    expect(after.message.streaming).toBe(false)
    expect(s.messages.get().every((m) => !m.streaming)).toBe(true)
  })

  it('keeps the forked baseline plan out of the bar when the fork re-sends taskState', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')
    // The replay rebuilds the fork's taskState from the inherited Task* results
    // and publishes a full snapshot per result — the parent's plan.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
      },
    })
    expect(s.plan.get()).toEqual([])

    s.endHistoryReplay()

    // The fork re-publishes the accumulated taskState at the top of every prompt
    // (vendor acp-agent.ts:3746) — after the gate is gone. The inherited entry
    // must not resurface; the side task's own entry must.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'parent task A', priority: 'medium', status: 'pending' },
          { content: 'side task own step', priority: 'medium', status: 'pending' },
        ],
      },
    })
    expect(s.plan.get().map((e) => e.content)).toEqual(['side task own step'])

    // A snapshot that is nothing but the baseline leaves the bar empty.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
      },
    })
    expect(s.plan.get()).toEqual([])
  })

  it('subtracts the baseline plan once the gate has lifted (the ledger outlives beginHistoryReplay)', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
      },
    })
    s.endHistoryReplay()

    // A later replay WITHOUT the gate — the fork re-publishes the accumulated
    // taskState at the top of every prompt, and a rewind's replay that reaches
    // past the anchor re-emits it too. The ledger therefore has to outlive both
    // the gate and beginHistoryReplay: cleared with the tool-call ids, the
    // parent plan would land back on the bar and into the history mirror.
    s.beginHistoryReplay()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [
          { content: 'parent task A', priority: 'medium', status: 'pending' },
          { content: 'side task own step', priority: 'medium', status: 'pending' },
        ],
      },
    })
    expect(s.plan.get().map((e) => e.content)).toEqual(['side task own step'])
    s.endHistoryReplay()
  })

  it('treats a baseline entry the side task itself mutated as the side task’s own', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'parent task A', priority: 'medium', status: 'pending' }],
      },
    })
    s.endHistoryReplay()

    // The signature is status + content, so the contract is "the parent's plan
    // never shows as-is" — not "its text is banned forever". An entry the side
    // task picks up (or that the fork re-labels through activeForm) is its own.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: 'parent task A', priority: 'medium', status: 'in_progress' }],
      },
    })
    expect(s.plan.get().map((e) => `${e.status}:${e.content}`)).toEqual([
      'in_progress:parent task A',
    ])
  })

  it('anchor lifts suppression at the boundary user chunk, keeping the side task’s own turns', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')

    // Baseline: a user message + agent reply + tool call, all before the anchor.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'baseline user' },
        messageId: 'baseline-msg',
      } as never,
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'baseline agent' },
      },
    })

    // Boundary: the side task's first own prompt — lifts the suppression.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'side-task first prompt' },
        messageId: 'anchor-msg',
      } as never,
    })
    // The side task's own turn after the anchor must land.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'side-task answer' },
      },
    })

    const texts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? `${it.message.role}:${it.message.text}` : ''))
    expect(texts).toEqual(['user:side-task first prompt', 'agent:side-task answer'])

    s.endHistoryReplay()
  })

  it('suppression also drops replayed compaction cards (side task baseline)', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    if (!(s instanceof AcpSession)) throw new Error('expected a concrete AcpSession')

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')

    // Replayed parent-session compaction events are dropped, not stacked. The
    // fork emits one orphan `success` per compact boundary it replays (that is
    // what stacked four cards on the side task), so cover that shape too.
    s.applyCompaction('c-boundary', 'success')
    s.applyCompaction('c-base', 'running')
    s.applyCompaction('c-base', 'success')
    expect(s.timeline.get()).toEqual([])

    // The boundary user chunk lifts the suppression.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'side-task first prompt' },
        messageId: 'anchor-msg',
      } as never,
    })

    // The side task's own compaction lands after the anchor message.
    s.applyCompaction('c-own', 'running')
    expect(s.timeline.get().map((it) => it.kind)).toEqual(['message', 'compaction'])

    s.endHistoryReplay()
  })

  it('absorbs claude’s synthetic compaction tool call and keeps its token facts', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    if (!(s instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    const conn = client.connected[0]!

    s.applyCompaction('cmp-1', 'running')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'uuid-1',
        title: 'Compact conversation',
        kind: 'think',
        status: 'in_progress',
        _meta: { claudeCode: { toolName: 'compact' } },
      },
    })

    // The extension notification settles first; the boundary report carrying
    // the token facts arrives afterwards, so the merge targets the settled slot.
    s.applyCompaction('cmp-1', 'success')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'uuid-1',
        status: 'completed',
        rawOutput: { preTokens: 168_000, postTokens: 21_000 },
        _meta: { claudeCode: { toolName: 'compact' } },
      },
    })

    const items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'toolCall')).toEqual([])
    expect(items.filter((it) => it.kind === 'compaction')).toMatchObject([
      {
        kind: 'compaction',
        compaction: { phase: 'success', preTokens: 168_000, postTokens: 21_000 },
      },
    ])
  })

  it('keeps token facts when the compaction boundary lands before the settle', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    if (!(s instanceof AcpSession)) throw new Error('expected a concrete AcpSession')
    const conn = client.connected[0]!

    s.applyCompaction('cmp-early', 'running')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'uuid-early',
        title: 'Compact conversation',
        kind: 'think',
        status: 'in_progress',
        _meta: { claudeCode: { toolName: 'compact' } },
      },
    })
    // The fork's scenarios also report the boundary between `compacting` and
    // `compact_result`, i.e. while the native slot is still running.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'uuid-early',
        status: 'completed',
        rawOutput: { preTokens: 120_000, postTokens: 18_000 },
        _meta: { claudeCode: { toolName: 'compact' } },
      },
    })
    s.applyCompaction('cmp-early', 'success')

    const items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'toolCall')).toEqual([])
    expect(items.filter((it) => it.kind === 'compaction')).toMatchObject([
      {
        kind: 'compaction',
        compaction: { phase: 'success', preTokens: 120_000, postTokens: 18_000 },
      },
    ])
  })

  it('keeps claude’s legacy card when no native compaction slot exists', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // A terminal-only compact report (no `compacting` frame) has no native
    // slot to absorb it; swallowing it would erase the compaction entirely.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'uuid-terminal-only',
        title: 'Compact conversation',
        kind: 'think',
        status: 'completed',
        rawOutput: { preTokens: 168_000, postTokens: 21_000 },
        _meta: { claudeCode: { toolName: 'compact' } },
      },
    })

    const items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'compaction')).toEqual([])
    expect(items.filter((it) => it.kind === 'toolCall')).toHaveLength(1)
  })

  it('drives the native card from codex’s compaction tool call', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // The bundled codex fork sends no `_meta` marker to plain (non-AIR)
    // clients; the hardcoded title + `think` kind is the only wire signal.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'codex-cmp',
        title: 'Compact conversation',
        kind: 'think',
        status: 'in_progress',
      },
    })
    let items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'toolCall')).toEqual([])
    expect(items.find((it) => it.kind === 'compaction')).toMatchObject({
      kind: 'compaction',
      compaction: { phase: 'running' },
    })

    // The terminal report carries no marker either; the remembered id keeps it
    // absorbed instead of materializing a raw tool card.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'codex-cmp',
        status: 'completed',
      },
    })
    items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'toolCall')).toEqual([])
    expect(items.filter((it) => it.kind === 'compaction')).toMatchObject([
      { kind: 'compaction', compaction: { phase: 'success', forkAnchor: 'codex-cmp' } },
    ])
  })

  it('merges a late compaction anchor without resetting the settled timing', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    if (!(s instanceof AcpSession)) throw new Error('expected a concrete AcpSession')

    s.applyCompaction('cmp-late', 'running')
    s.applyCompaction('cmp-late', 'success')
    const settled = s.timeline
      .get()
      .find((it) => it.kind === 'compaction' && it.id === 'compaction:cmp-late')
    if (settled?.kind !== 'compaction') throw new Error('expected compaction card')
    expect(settled.compaction.durationMs).toBeDefined()
    expect(settled.compaction.forkAnchor).toBeUndefined()

    s.applyCompaction('cmp-late', 'success', undefined, 'anchor-late')

    const updated = s.timeline
      .get()
      .find((it) => it.kind === 'compaction' && it.id === 'compaction:cmp-late')
    if (updated?.kind !== 'compaction') throw new Error('expected compaction card')
    expect(updated.compaction.forkAnchor).toBe('anchor-late')
    expect(updated.compaction.startedAt).toBe(settled.compaction.startedAt)
    expect(updated.compaction.durationMs).toBe(settled.compaction.durationMs)

    // A repeated success with the same anchor is a no-op.
    s.applyCompaction('cmp-late', 'success', undefined, 'anchor-late')
    expect(
      s.timeline.get().find((it) => it.kind === 'compaction' && it.id === 'compaction:cmp-late'),
    ).toEqual(updated)
  })

  it('does not carry a compaction anchor onto a failed card', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    if (!(s instanceof AcpSession)) throw new Error('expected a concrete AcpSession')

    s.applyCompaction('cmp-failed-anchor', 'failed', undefined, 'anchor-ignored')
    const failed = s.timeline
      .get()
      .find((it) => it.kind === 'compaction' && it.id === 'compaction:cmp-failed-anchor')
    if (failed?.kind !== 'compaction') throw new Error('expected compaction card')
    expect(failed.compaction.forkAnchor).toBeUndefined()
  })

  it('settles a failed codex compaction without leaving a tool card', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'codex-cmp-failed',
        title: 'Compact conversation',
        kind: 'think',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'codex-cmp-failed',
        status: 'failed',
      },
    })

    const items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'toolCall')).toEqual([])
    expect(items.filter((it) => it.kind === 'compaction')).toMatchObject([
      { kind: 'compaction', compaction: { phase: 'failed' } },
    ])
  })

  it('does not absorb a tool call that only reuses the compaction title', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'plain',
        title: 'Compact conversation',
        kind: 'other',
        status: 'completed',
      },
    })

    const items = s.timeline.get()
    expect(items.filter((it) => it.kind === 'compaction')).toEqual([])
    expect(items.find((it) => it.kind === 'toolCall')).toMatchObject({
      kind: 'toolCall',
      call: { id: 'plain', title: 'Compact conversation' },
    })
  })

  it('drops the fork’s backfilled tool results for suppressed baseline calls', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')

    // Baseline: the side task view must never show this call.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_base_1',
        title: 'Baseline read',
        kind: 'read',
        status: 'pending',
      },
    })
    // The anchor message lifts the suppression.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'side-task first prompt' },
        messageId: 'anchor-msg',
      } as never,
    })
    // Tail-end backfill re-emits the dropped call's result: no title, no kind —
    // only the agent's tool name rides along on the meta.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_base_1',
        status: 'completed',
        rawOutput: 'ok',
        _meta: { claudeCode: { toolName: 'Bash' } },
      },
    })
    // The side task's own call still lands.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_own_1',
        title: 'Own call',
        kind: 'execute',
        status: 'pending',
      },
    })
    s.endHistoryReplay()

    expect(s.toolCalls.get().map((c) => c.id)).toEqual(['call_own_1'])
    expect(s.timeline.get().map((it) => it.kind)).toEqual(['message', 'toolCall'])
  })

  it('drops a Task stats restamp that lands after the replay window closed', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_base_task',
        title: 'Baseline task',
        kind: 'other',
        status: 'pending',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'side-task first prompt' },
        messageId: 'anchor-msg',
      } as never,
    })
    s.endHistoryReplay()

    // The fork restamps replayed Task cards without awaiting, so this arrives
    // after `session/load` resolved — past the replay window.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_base_task',
        _meta: { '_universe/subagentStats': { inputTokens: 10, outputTokens: 2 } },
      } as never,
    })

    expect(s.toolCalls.get()).toEqual([])
    expect(s.timeline.get().map((it) => it.kind)).toEqual(['message'])
  })

  it('keeps suppressed baseline echoes out of the change tracker', async () => {
    svc.dispose()
    const tracker = new StubSessionChangeTracker()
    svc = makeService(client, undefined, tracker)
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline('anchor-msg')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_base_edit',
        title: 'Baseline edit',
        kind: 'edit',
        status: 'pending',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'side-task first prompt' },
        messageId: 'anchor-msg',
      } as never,
    })
    // The echo carries the baseline edit's diff. The guard has to sit ahead of
    // the tracker or the parent's file change is filed under the side task.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_base_edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/work/base.ts', oldText: null, newText: 'alpha\nbeta' }],
      },
    })
    s.endHistoryReplay()

    expect(tracker.records).toEqual([])
    expect(s.toolCalls.get()).toEqual([])
  })

  it('titles a titleless orphan tool_call_update from the agent tool name, not the raw id', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_orphan',
        status: 'completed',
        rawOutput: 'ok',
        _meta: { claudeCode: { toolName: 'Bash' } },
      },
    })

    const card = s.toolCalls.get().find((c) => c.id === 'call_orphan')
    expect(card?.title).toBe('Bash')
    expect(card?.title).not.toBe('call_orphan')
  })

  it('stamps a replayed user chunk matching the continuation sentinel as autoRetry', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '继续' },
        messageId: 'cont-1',
      } as never,
    })
    // An agent reply seals the user stream so the next user chunk opens a fresh
    // message instead of merging.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'reply' },
      },
    })
    s.endHistoryReplay()

    // The same text outside the replay window is a genuinely typed message.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '继续' },
        messageId: 'live-1',
      } as never,
    })

    const users = s.messages.get().filter((m) => m.role === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]).toMatchObject({ text: '继续', autoRetry: true })
    expect(users[1]!.autoRetry).toBeUndefined()
  })

  it('rehydrates selection chips by messageId and hides their exact transport chunks', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const selection: SelectionContext = {
      uri: 'file:///w/src/a.ts',
      relPath: 'src/a.ts',
      text: 'const x = 1',
      startLine: 12,
      endLine: 12,
      languageId: 'typescript',
    }
    const messageId = 'selection-mid'
    const sid = s.sessionIdOnAgent.get()!
    const attachments = attachmentStores.get(svc)!
    attachments.saveSelections(sid, messageId, [selection])

    s.beginHistoryReplay()
    for (const text of [
      '[@a.ts](file:///w/src/a.ts)',
      '\n<context ref="file:///w/src/a.ts">\nconst x = 1\n</context>',
      'Explain this selection',
    ]) {
      conn.sink.onSessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text },
          messageId,
        } as never,
      })
    }
    s.endHistoryReplay()

    const user = s.messages.get().find((message) => message.messageId === messageId)
    expect(user?.text).toBe('Explain this selection')
    expect(user?.selectionContexts).toEqual([selection])
  })

  it('drops replayed user chunks whose messageId was retracted, plus the trailing interruption marker', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.setRetractedMessageIds(['mid-1'])

    // The retracted prompt replays from the transcript — dropped.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'retracted prompt' },
        messageId: 'mid-1',
      } as never,
    })
    // The SDK's trailing interruption marker is a separate user message with its
    // own id — dropped via the one-shot flag armed by the retracted chunk.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '[Request interrupted by user]' },
        messageId: 'mid-2',
      } as never,
    })
    // The next genuine user message still lands.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'next prompt' },
        messageId: 'mid-3',
      } as never,
    })

    const texts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? `${it.message.role}:${it.message.text}` : ''))
    expect(texts).toEqual(['user:next prompt'])

    s.endHistoryReplay()
  })

  it('consumes the interruption-marker skip on the next user chunk even when it is not the marker', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.setRetractedMessageIds(['mid-1'])

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'retracted prompt' },
        messageId: 'mid-1',
      } as never,
    })
    // Agent had already produced output before the cancel, so the transcript's
    // next user message is a genuine reprompt, not the marker — it must land,
    // and the one-shot skip is spent (a later stray marker text then lands too).
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'reprompt' },
        messageId: 'mid-2',
      } as never,
    })

    const texts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? `${it.message.role}:${it.message.text}` : ''))
    expect(texts).toEqual(['user:reprompt'])

    s.endHistoryReplay()
  })

  it('keeps replayed adjacent user messages as separate cards when their anchors differ', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()

    // The interruption marker (anchorless) followed by the re-sent prompt
    // (anchored) must not fuse into one card.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '[Request interrupted by user]' },
      } as never,
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '继续' },
        messageId: 'mid-next',
      } as never,
    })
    // Two chunks of the SAME persisted message (multi-block prompt) still merge.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'part1 ' },
        messageId: 'mid-multi',
      } as never,
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'part2' },
        messageId: 'mid-multi',
      } as never,
    })
    // The two same-anchor chunks merge in place inside the 16ms batch window.
    await new Promise((r) => setTimeout(r, 25))

    const texts = s.timeline
      .get()
      .filter((it) => it.kind === 'message')
      .map((it) => (it.kind === 'message' ? `${it.message.role}:${it.message.text}` : ''))
    expect(texts).toEqual(['user:[Request interrupted by user]', 'user:继续', 'user:part1 part2'])

    s.endHistoryReplay()
  })

  it('renders a replayed user image block in the leading image row ahead of the text', async () => {
    // Codex resume replay: the fork restores pasted images (persisted as data:
    // URLs in the rollout) as real image blocks ahead of the text chunk. The
    // editor must keep that lead — an image merged into the text stream would
    // render after the user's words.
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'image', data: 'AAA', mimeType: 'image/png' },
        messageId: 'mid-img',
      } as never,
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'hi' },
        messageId: 'mid-img',
      } as never,
    })
    s.endHistoryReplay()

    const userMsg = s.timeline
      .get()
      .flatMap((it) => (it.kind === 'message' ? [it.message] : []))
      .find((m) => m.role === 'user')
    expect(userMsg?.blocks[0]).toEqual({ type: 'image', data: 'AAA', mimeType: 'image/png' })
    expect(userMsg?.blocks[1]).toMatchObject({ type: 'text', text: 'hi' })
  })

  it('config_option_update still applies while replay is suppressed', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    s.beginHistoryReplay()
    s.suppressReplayToTimeline()

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'plan',
            options: [
              { value: 'plan', name: 'Plan' },
              { value: 'default', name: 'Default' },
            ],
          },
        ],
      } as never,
    })

    const mode = s.configOptions.get().find((o) => o.id === 'mode')
    expect(mode?.currentValue).toBe('plan')

    s.endHistoryReplay()
  })
})

describe('AcpSession.timeline — batched/immediate atomicity', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    // Hanging prompt so the turn stays 'running' and a mid-stream sentinel
    // (`[error]`) can be appended while a chunk batch is still pending.
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client, undefined, new StubSessionChangeTracker(), anthropicProviderContext())
  })

  afterEach(() => {
    svc.dispose()
  })

  it('never exposes messages torn from timeline when a sentinel lands mid-stream', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // Observe both lanes together; record any frame where the trailing message
    // is present in one lane but not the other (the torn intermediate state the
    // 16ms batcher must prevent). Attached before any prompt so it also catches
    // the user-message append, which runs with no batch pending.
    let torn = 0
    const stop = autorun((r) => {
      const msgs = s.messages.read(r)
      const tl = s.timeline.read(r)
      const lastMsg = msgs[msgs.length - 1]
      if (lastMsg === undefined) return
      const inTimeline = tl.some((it) => it.kind === 'message' && it.id === lastMsg.id)
      if (!inTimeline) torn++
    })

    const promptPromise = s.sendPrompt('go')

    // Open a pending chunk batch, then append an `[error]` sentinel (the agent
    // fails the prompt) while that batch is still pending — the prior bug set
    // messages and timeline with separate immediate notifications, tearing them.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
    })
    conn.agent.rejectNextPrompt(new Error('agent crashed'))
    await promptPromise

    expect(torn).toBe(0)
    // Final state is consistent: the error sentinel is in both lanes. (The
    // agent-side rejection crosses the wire SDK-wrapped as 'Internal error'.)
    const msgs = s.messages.get()
    const last = msgs[msgs.length - 1]!
    expect(last.text).toMatch(/^\[error\] /)
    expect(s.timeline.get().some((it) => it.kind === 'message' && it.id === last.id)).toBe(true)
    stop.dispose()
  })

  it('appending a mid-stream sentinel does not throw the dev torn-state guard', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const promptPromise = s.sendPrompt('go')
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk' } },
    })
    // _appendMessage runs while the chunk batch is pending; it must commit the
    // batch rather than tripping the immediate-set guard.
    conn.agent.rejectNextPrompt(new Error('agent crashed'))
    await promptPromise
  })

  it('merges sub-agent stats onto the parent Task card and prices Claude token tallies', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // A Task tool call lands, then a bare `_meta`-only update carries the running
    // sub-agent tally (as the claude fork forwards it per sub-agent message).
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'Explore', kind: 'other' },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'task-1',
        _meta: {
          '_universe/subagentStats': {
            model: 'claude-sonnet-5',
            subagentType: 'general-purpose',
            inputTokens: 1_000_000,
            outputTokens: 1_000_000,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
          },
        },
      },
    })

    const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'task-1')
    if (!slot || slot.kind !== 'toolCall') throw new Error('expected task card')
    const stats = slot.call.subagentStats
    expect(stats?.model).toBe('claude-sonnet-5')
    expect(stats?.inputTokens).toBe(1_000_000)
    // 1M input @ $3 + 1M output @ $15 = $18 (sonnet pricing).
    expect(stats?.costUSD).toBeCloseTo(18, 5)
    // The bare _meta update must not clobber the card's title/kind.
    expect(slot.call.title).toBe('Explore')
  })

  it('carries the sub-agent tally forward across updates that omit it', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'T', kind: 'other' },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'task-1',
        _meta: {
          '_universe/subagentStats': {
            model: 'claude-opus-4-8',
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
          },
        },
      },
    })
    // A later status-only update (no _meta) must not drop the tally.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'task-1', status: 'completed' },
    })

    const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'task-1')
    if (!slot || slot.kind !== 'toolCall') throw new Error('expected task card')
    expect(slot.call.subagentStats?.model).toBe('claude-opus-4-8')
    expect(slot.call.status).toBe('completed')
    // A settled top-level card records a frozen duration.
    expect(slot.call.durationMs).toBeGreaterThanOrEqual(0)
  })
})

describe('AcpSession.timeline — in-place streaming merge inside the batch window', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
  })

  afterEach(() => {
    svc.dispose()
  })

  /** Let the 16ms chunk batch commit so `.get()` reflects the merged stream. */
  async function flushBatch(): Promise<void> {
    await new Promise((r) => setTimeout(r, 25))
  }

  it('N chunks in one window replace the _messages array once, at commit', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const promptPromise = s.sendPrompt('go')
    await flushBatch()

    // First chunk opens the message (one array replacement, current behavior);
    // every chunk after it must merge in place and leave the array reference
    // untouched until the batch commits.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } },
    })
    const opened = s.messages.get()

    let notifications = 0
    const stop = autorun((r) => {
      s.messages.read(r)
      notifications++
    })
    const initial = notifications

    for (const t of ['b', 'c', 'd', 'e']) {
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } },
      })
      expect(s.messages.get()).toBe(opened)
    }

    await flushBatch()
    stop.dispose()

    const committed = s.messages.get()
    expect(committed).not.toBe(opened)
    expect(committed.map((m) => m.text)).toEqual(['go', 'abcde'])
    // One observer notification for the whole window, not one per chunk.
    expect(notifications - initial).toBe(1)
    // The committed message's text is the flat merged string on the card.
    const last = committed[committed.length - 1]!
    expect(last.streaming).toBe(true)
    expect(last.blocks).toStrictEqual([{ type: 'text', text: 'abcde' }])

    await s.cancelTurn()
    await promptPromise
  })

  it('a cap-triggered push publishes immediately and the window continues', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    const big = 'a'.repeat(MESSAGE_TEXT_REBUILD_AT + 100)
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: big } },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'END' } },
    })
    // The hysteresis rebuild publishes synchronously — no batch wait needed.
    const msg = s.messages.get()[0]
    if (!msg) throw new Error('expected an agent message')
    expect(msg.text.startsWith(MESSAGE_TEXT_TRUNCATED_MARKER)).toBe(true)
    expect(msg.text.endsWith('END')).toBe(true)

    // A follow-up chunk below the threshold merges in place again.
    const opened = s.messages.get()
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '!' } },
    })
    expect(s.messages.get()).toBe(opened)
    await flushBatch()
    expect(s.messages.get()[0]?.text.endsWith('END!')).toBe(true)
  })

  it('child chunks merge in place inside the window and publish once', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tcParent',
        title: 'Task',
        kind: 'other',
        status: 'in_progress',
      },
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'sub ' },
        _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
      },
    })
    const opened = s.timeline.get()
    for (const t of ['a', 'b']) {
      conn.sink.onSessionUpdate({
        sessionId: 'agent-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: t },
          _meta: { claudeCode: { parentToolUseId: 'tcParent' } },
        },
      })
      expect(s.timeline.get()).toBe(opened)
    }
    await flushBatch()

    const parent = s.timeline.get()[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    const child = parent.call.children?.[0]
    if (child?.kind !== 'message') throw new Error('expected child message')
    expect(child.message.text).toBe('sub ab')
  })
})

describe('AcpSession.timeline — sub-agent streaming runs', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
  })

  afterEach(() => {
    svc.dispose()
  })

  /** Mirrors STREAM_HEAVY_CHARS in acpSession.ts (not exported). */
  const HEAVY_CHARS = 64 * 1024

  /** Let a chunk batch commit so `.get()` reflects the merged stream. */
  const flushBatch = (): Promise<void> => new Promise((r) => setTimeout(r, 25))

  const openParent: SessionUpdate = {
    sessionUpdate: 'tool_call',
    toolCallId: 'tcP',
    title: 'Task',
    kind: 'other',
    status: 'in_progress',
  }

  const childChunk = (text: string): SessionUpdate => ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    _meta: { claudeCode: { parentToolUseId: 'tcP' } },
  })

  const childThought = (text: string): SessionUpdate => ({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text },
    _meta: { claudeCode: { parentToolUseId: 'tcP' } },
  })

  const childToolCall = (toolCallId: string): SessionUpdate => ({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Read',
    kind: 'read',
    status: 'completed',
    _meta: { claudeCode: { parentToolUseId: 'tcP' } },
  })

  /** The child messages folded under the `tcP` card, in order. */
  function childMessages(s: IAcpSession) {
    const parent = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'tcP')
    const children = parent?.kind === 'toolCall' ? (parent.call.children ?? []) : []
    return children.flatMap((c) => (c.kind === 'message' ? [c.message] : []))
  }

  it('sizes a child batch against the trailing message, so a >64KB run commits on 64ms', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const send = (u: SessionUpdate): void =>
      conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: u })

    send(openParent)
    // The message-creation branch opens this first batch; the chunk after it is the
    // one that has to size its own batch against the trailing message's length.
    send(childChunk('a'.repeat(HEAVY_CHARS + 1)))
    await flushBatch()

    let notifications = 0
    const stop = autorun((r) => {
      s.timeline.read(r)
      notifications++
    })
    const initial = notifications

    send(childChunk('tail'))

    // The 16ms window would have committed by now.
    await flushBatch()
    expect(notifications - initial).toBe(0)

    // Waited for rather than slept through: a single 70ms sleep clears the 64ms
    // deadline by 6ms, which a contended runner's event loop can eat — the commit
    // lands, the timer that reads it does not, and the case goes red on nothing.
    await vi.waitFor(() => expect(notifications - initial).toBe(1), { timeout: 1000 })
    stop.dispose()
  })

  it('marks a new child message live, leaving the top-level streaming lane untouched', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()

    const children = childMessages(s)
    expect(children).toHaveLength(1)
    expect(children[0]!.live).toBe(true)
    // `live` is deliberately not `streaming`: the child never enters the top-level
    // caret / `_streamingIds` machinery.
    expect(children[0]!.streaming).toBe(false)
    expect(s.messages.get().some((m) => m.streaming)).toBe(false)
  })

  it('drops live from a child run when the turn ends', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const promptPromise = s.sendPrompt('go')
    await flushBatch()

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    await s.cancelTurn()
    await promptPromise

    expect(childMessages(s)[0]!.live).toBeUndefined()
  })

  it('drops live from a replayed child run when history replay ends', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    s.endHistoryReplay()

    expect(childMessages(s)[0]!.live).toBeUndefined()
  })

  it('drops live from a child run when the connection is lost mid-stream', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!
    const promptPromise = s.sendPrompt('go')
    await flushBatch()

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    // The watchdog's route into _handleConnectionLost. A crash reaches the same
    // teardown through the aborted prompt's `finally → _flushStream`, which is the
    // only thing that seals a child run — so a lost connection must not leave the
    // card advertising a tail that will never grow again.
    // `handleStall` lives on the concrete session, not the facade interface.
    const concrete = s as unknown as AcpSession
    concrete.handleStall()
    await promptPromise.catch(() => {})

    expect(childMessages(s)[0]!.live).toBeUndefined()
  })

  it('ends a child run on a role switch', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childThought('think ') })
    await flushBatch()

    const children = childMessages(s)
    expect(children).toHaveLength(2)
    expect(children[0]!.live).toBeUndefined()
    expect(children[1]!.live).toBe(true)
  })

  it('ends a child run when a child tool call is appended after it', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childToolCall('tcChild') })
    await flushBatch()

    // No later chunk can merge into a message that is no longer last.
    expect(childMessages(s)[0]!.live).toBeUndefined()
  })

  it('keeps the trailing child message live when an earlier child tool call updates in place', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childToolCall('tcChild') })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcChild', status: 'completed' },
    })
    await flushBatch()

    // The updated child is not the last one, so the trailing message still grows.
    expect(childMessages(s)[0]!.live).toBe(true)
  })

  it('keeps the child run live across a parent card update', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    // A PostToolUse hook rebuilds the parent card mid-run; sealing here would stop
    // the sub-agent's incremental rendering on every parent update.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcP', status: 'in_progress' },
    })
    await flushBatch()

    expect(childMessages(s)[0]!.live).toBe(true)
  })

  it('ends a child run when its parent card settles, without waiting for the turn', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('final report') })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBe(true)

    // The wire only completes a Task card once its sub-agent has stopped, so this is
    // the child run's end-of-life signal. The turn can then go on for minutes, and
    // holding `live` that long leaves the report's fences uncoloured for all of it.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcP', status: 'completed' },
    })
    await flushBatch()

    // Sealing drops the field rather than setting it false.
    expect(childMessages(s)[0]!.live).toBeUndefined()
  })

  it('puts a child run back on the streaming path when a chunk lands after its parent settled', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: openParent })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('sub ') })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tcP', status: 'completed' },
    })
    await flushBatch()
    expect(childMessages(s)[0]!.live).toBeUndefined()

    // An out-of-order completion must not strand the message on the static render
    // path: there it is a full re-parse per batch, which is the cost `live` exists to
    // avoid, and it would be silent. Growing again re-asserts the flag.
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: childChunk('more') })
    await flushBatch()

    expect(childMessages(s)[0]!.live).toBe(true)
    expect(childMessages(s)[0]!.text).toBe('sub more')
  })
})

describe('AcpSession.timeline — codex sub-agent trail', () => {
  let svc: AcpSessionService
  let client: FakeAcpClientService

  beforeEach(() => {
    client = new FakeAcpClientService({ stubOptions: { promptHangs: true } })
    svc = makeService(client)
  })

  afterEach(() => {
    svc.dispose()
  })

  /** The `subAgentActivity` card of the codex fork: an object marker, unlike claude's. */
  const activityCard = (toolCallId: string, activity: 'started' | 'completed'): SessionUpdate => ({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: activity === 'started' ? 'Start subagent weather' : 'Complete subagent weather',
    kind: 'other',
    status: activity === 'started' ? 'in_progress' : 'completed',
    _meta: { codex: { subagent: { threadId: 'child-thread', path: '/root/weather', activity } } },
  })

  const child = (update: SessionUpdate, parentId: string): SessionUpdate => ({
    ...update,
    _meta: { codex: { parentToolCallId: parentId } },
  })

  it('marks a codex activity card as a sub-agent and folds the work of its thread inside', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: activityCard('act-1', 'started') })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child(
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sunny ' } },
        'act-1',
      ),
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child(
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'in Paris' } },
        'act-1',
      ),
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'child-cmd',
          title: 'curl wttr.in',
          kind: 'execute',
          status: 'completed',
        },
        'act-1',
      ),
    })

    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.kind)).toEqual(['toolCall'])
    const parent = timeline[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(parent.id).toBe('act-1')
    expect(parent.call.subagent).toBe(true)
    const children = parent.call.children ?? []
    expect(children.map((c) => c.kind)).toEqual(['message', 'toolCall'])
    const childMsg = children[0]!
    if (childMsg.kind !== 'message') throw new Error('expected message')
    expect(childMsg.message.text).toBe('Sunny in Paris')
    expect(children[1]!.id).toBe('child-cmd')
    // The child never leaks into the top-level toolCalls observable.
    expect(s.toolCalls.get().map((t) => t.id)).toEqual(['act-1'])
  })

  it('adopts a codex child that arrives before the card of its activity', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    // Codex emits child output directly after the spawning collaboration item,
    // and the activity card may follow.
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: child(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'child-cmd',
          title: 'curl wttr.in',
          kind: 'execute',
          status: 'completed',
        },
        'act-1',
      ),
    })
    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: activityCard('act-1', 'started') })

    const timeline = s.timeline.get()
    expect(timeline.map((it) => it.kind)).toEqual(['toolCall'])
    const parent = timeline[0]!
    if (parent.kind !== 'toolCall') throw new Error('expected toolCall')
    expect(parent.id).toBe('act-1')
    expect((parent.call.children ?? []).map((c) => c.id)).toEqual(['child-cmd'])
  })

  /** The `spawnAgent` collaboration card: the parent a codex editor client actually sees. */
  const spawnCard = (toolCallId: string, timing?: Record<string, number>): SessionUpdate => ({
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'spawnAgent',
    kind: 'other',
    status: 'completed',
    rawInput: { prompt: 'Find the logging call sites', receiverThreadIds: ['child-thread'] },
    _meta: {
      codex: { subagent: { threadId: 'child-thread', activity: 'spawnAgent' } },
      ...(timing !== undefined ? { '_universe/subagentTiming': timing } : {}),
    },
  })

  const timingUpdate = (toolCallId: string, timing: Record<string, number>): SessionUpdate => ({
    sessionUpdate: 'tool_call_update',
    toolCallId,
    _meta: { '_universe/subagentTiming': timing },
  })

  it('anchors the run clock when the spawn card reports it, and does not freeze it on settle', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: spawnCard('spawn-1', { startedAtMs: 5_000 }),
    })

    const card = s.toolCalls.get()[0]!
    expect(card.subagentRunStartedAt).toBe(5_000)
    // The spawn card settles on the wire in milliseconds while the sub-agent runs on:
    // a local freeze here would strand the badge at `0s`.
    expect(card.durationMs).toBeUndefined()
  })

  it('freezes the run span the fork publishes when the child turn ends', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: spawnCard('spawn-1', { startedAtMs: 5_000 }),
    })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: timingUpdate('spawn-1', { startedAtMs: 5_000, durationMs: 65_000 }),
    })

    const card = s.toolCalls.get()[0]!
    expect(card.durationMs).toBe(65_000)
    expect(card.subagentRunStartedAt).toBe(5_000)
  })

  // A replayed card is settled and its run long over: the fork sends the duration it summed
  // from the child's turns as its own `_meta`-only update, with no anchor.
  it('takes a replayed run span that arrives as a bare duration update', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({ sessionId: 'agent-1', update: spawnCard('spawn-1') })
    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: timingUpdate('spawn-1', { durationMs: 4_600 }),
    })

    const card = s.toolCalls.get()[0]!
    expect(card.durationMs).toBe(4_600)
    expect(card.subagentRunStartedAt).toBeUndefined()
  })

  // Not a shape our forks send today (they split the two halves across updates), but the
  // reader accepts a full span on one card, so it must land whole.
  it('takes a whole span reported on the card itself', async () => {
    const s = await svc.createSession()
    await s.whenConnected()
    const conn = client.connected[0]!

    conn.sink.onSessionUpdate({
      sessionId: 'agent-1',
      update: spawnCard('spawn-1', { startedAtMs: 5_000, durationMs: 4_600 }),
    })

    const card = s.toolCalls.get()[0]!
    expect(card.durationMs).toBe(4_600)
    expect(card.subagentRunStartedAt).toBe(5_000)
  })
})

describe('AcpSession — universe capabilities from initialize _meta', () => {
  let svc: AcpSessionService | undefined

  afterEach(() => {
    svc?.dispose()
    svc = undefined
  })

  // The private file-rollback observable drives rewindTo's client-side restore
  // branch; read it directly rather than widening the public surface for a test.
  function filesRolledBackByAgent(s: object): boolean {
    return (s as { _filesRolledBackByAgent: IObservable<boolean> })._filesRolledBackByAgent.get()
  }

  // The initialize round-trip over the in-memory wire settles a tick after
  // whenConnected() (which resolves on newSession). Poll the derived observable
  // rather than racing that microtask.
  async function connectedSession(caps: Record<string, unknown>) {
    const client = new FakeAcpClientService({ stubOptions: { agentCapabilities: caps } })
    svc = makeService(client)
    const s = await svc.createSession()
    await s.whenConnected()
    await new Promise((r) => setTimeout(r, 50))
    return s
  }

  it('lights up rewindSupported when the fork advertises a rewind block', async () => {
    const s = await connectedSession({
      loadSession: false,
      promptCapabilities: {},
      _meta: { 'universe-editor/capabilities': { rewind: { filesRolledBackByAgent: true } } },
    })
    expect(s.rewindSupported.get()).toBe(true)
  })

  it('leaves rewindSupported off when no capability block is present', async () => {
    const s = await connectedSession({ loadSession: false, promptCapabilities: {} })
    expect(s.rewindSupported.get()).toBe(false)
  })

  it('treats a fork that rolls files back itself as agent-side (no client-side rollback)', async () => {
    const s = await connectedSession({
      loadSession: false,
      promptCapabilities: {},
      _meta: { 'universe-editor/capabilities': { rewind: { filesRolledBackByAgent: true } } },
    })
    // rewindTo skips the client-side file restore when the agent owns rollback.
    expect(s.rewindSupported.get()).toBe(true)
    expect(filesRolledBackByAgent(s)).toBe(true)
  })

  it('treats a fork that leaves files untouched as client-side rollback', async () => {
    const s = await connectedSession({
      loadSession: false,
      promptCapabilities: {},
      _meta: { 'universe-editor/capabilities': { rewind: { filesRolledBackByAgent: false } } },
    })
    expect(s.rewindSupported.get()).toBe(true)
    expect(filesRolledBackByAgent(s)).toBe(false)
  })
})
