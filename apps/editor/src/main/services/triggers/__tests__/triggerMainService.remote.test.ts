/*---------------------------------------------------------------------------------------------
 *  Remote workspace triggers: connection-gated config discovery, the remote run
 *  pipeline (poll / run dir / deferred replay), and remote report reads.
 *--------------------------------------------------------------------------------------------*/

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkTempDir } from '@universe-editor/temp-root'
import {
  Emitter,
  Event,
  RemoteChannels,
  URI,
  type IFileService,
  type ILogger,
  type IOpenWindowInfo,
  type IRemoteEnvironment,
} from '@universe-editor/platform'
import type {
  TriggerPollRequest,
  TriggerPollResult,
  TriggerRunDirectoryOptions,
  TriggerRunReportReadOptions,
  TriggerRunReportReadResult,
} from '@universe-editor/node-services'
import type { ITriggerRunHost } from '../../../../shared/ipc/triggerService.js'
import {
  MAX_TRIGGER_REPORT_BYTES,
  type TriggerConfig,
  type TriggerRunRequest,
  type TriggerSummary,
  type TriggersConfig,
} from '../../../../shared/triggers/types.js'
import type {
  IRemoteConnection,
  IRemoteConnectionService,
  IRemoteConnectionStateChange,
  RemoteConnectionState,
} from '../../remote/remoteConnectionMainService.js'
import type { RemoteFailureKind } from '../../remote/remoteFailure.js'
import {
  TriggerMainService,
  type TriggerClock,
  type TriggerWindowProvider,
} from '../triggerMainService.js'
import { triggerKeyFor } from '../triggerIdentity.js'
import { workspaceTriggersConfigDirUri, workspaceTriggersConfigUri } from '../triggersConfigFile.js'

const AUTHORITY = 'dev'
const WORKSPACE = URI.from({
  scheme: 'remote-ssh',
  authority: AUTHORITY,
  path: '/home/testuser/proj',
})
const CONFIG_URI = workspaceTriggersConfigUri(WORKSPACE)
const DIR_URI = workspaceTriggersConfigDirUri(WORKSPACE)
const CLIENT_ID = 'client-test'
const RUN_ID = '123e4567-e89b-42d3-a456-426614174000'

const BUDGET = { maxCostUsd: 1, timeoutMin: 30, approvalTimeoutMin: 1440 }

function remoteRunDir(clientId: string, runId: string): URI {
  return URI.from({
    scheme: 'remote-ssh',
    authority: AUTHORITY,
    path: `/home/testuser/.universe-editor-server/triggers/runs/${clientId}/${runId}`,
  })
}

function pollSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'poll',
    intervalSec: 30,
    fetch: { type: 'command', command: 'gh pr list', timeoutSec: 1 },
    keyField: 'id',
    ...overrides,
  }
}

interface ConfigOverrides {
  readonly source?: unknown
  readonly session?: Record<string, unknown>
  readonly concurrency?: number
  readonly overflow?: 'queue' | 'drop'
}

function configText(id: string, overrides: ConfigOverrides = {}): string {
  const config: TriggersConfig = {
    version: 1,
    triggers: [
      {
        id,
        name: id,
        enabled: true,
        showSession: false,
        source: (overrides.source ?? { type: 'manual' }) as TriggerConfig['source'],
        session: { prompt: 'Do it', budget: BUDGET, ...(overrides.session ?? {}) },
        concurrency: overrides.concurrency ?? 1,
        overflow: overrides.overflow ?? 'queue',
      },
    ],
    invalid: [],
  }
  return JSON.stringify(config, null, 2)
}

function createLogger(): { logger: ILogger; lines: string[] } {
  const lines: string[] = []
  const logger = {
    level: 0,
    onDidChangeLogLevel: () => ({ dispose: () => undefined }),
    setLevel: () => undefined,
    trace: (message: string) => lines.push(`trace: ${message}`),
    debug: (message: string) => lines.push(`debug: ${message}`),
    info: (message: string) => lines.push(`info: ${message}`),
    warn: (message: string) => lines.push(`warn: ${message}`),
    error: (message: string) => lines.push(`error: ${message}`),
    flush: () => undefined,
  } as unknown as ILogger
  return { logger, lines }
}

class FakeFileService {
  readonly files = new Map<string, string>()
  readonly directories = new Set<string>()
  readonly reads: string[] = []
  /** When set, reads fail with this (a transport / IO failure, not ENOENT). */
  readError: Error | undefined
  writes = 0

  async readFileText(uri: URI): Promise<string> {
    this.reads.push(uri.toString())
    if (this.readError !== undefined) throw this.readError
    const text = this.files.get(uri.toString())
    if (text === undefined) throw Object.assign(new Error('not found'), { code: 'ENOENT' })
    return text
  }

  async exists(uri: URI): Promise<boolean> {
    return this.files.has(uri.toString()) || this.directories.has(uri.toString())
  }

  async writeFile(uri: URI, content: Uint8Array | string): Promise<void> {
    this.writes++
    this.files.set(uri.toString(), typeof content === 'string' ? content : String(content))
  }

  async createDirectory(uri: URI): Promise<void> {
    this.directories.add(uri.toString())
  }
}

class FakeConnections {
  state: RemoteConnectionState | undefined = 'connected'
  channelCalls = 0
  connectionCalls = 0
  userDisconnected = false
  failureKind: RemoteFailureKind | undefined = undefined
  /** Simulate a successful dial: flip to connected and fire the state event. */
  bringUpOnGetConnection = false
  readonly proxyChannels: string[] = []
  readonly poll = vi.fn(
    async (_request: TriggerPollRequest): Promise<TriggerPollResult> => ({ ok: true, items: [] }),
  )
  readonly createRunDir = vi.fn(
    async (clientId: string, runId: string, _options: TriggerRunDirectoryOptions) => ({
      runDir: remoteRunDir(clientId, runId),
    }),
  )
  readonly readReport = vi.fn(
    async (
      _clientId: string,
      _runId: string,
      _options?: TriggerRunReportReadOptions,
    ): Promise<TriggerRunReportReadResult> => ({ ok: false, reason: 'not_found' }),
  )

  private readonly _onDidChangeState = new Emitter<IRemoteConnectionStateChange>()
  readonly onDidChangeState = this._onDidChangeState.event

  private readonly _onDidChangeIgnored = new Emitter<readonly string[]>()
  readonly onDidChangeIgnored = this._onDidChangeIgnored.event
  readonly ignored = new Set<string>()

  isIgnored = (authority: string): boolean => this.ignored.has(authority)

  getIgnoredAuthorities = (): readonly string[] => [...this.ignored]

  whenIgnoredReady = async (): Promise<void> => undefined

  clearIgnoredAuthority = async (authority: string): Promise<void> => {
    this.setIgnored([...this.ignored].filter((entry) => entry !== authority))
  }

  setIgnored(authorities: readonly string[]): void {
    this.ignored.clear()
    for (const authority of authorities) this.ignored.add(authority)
    this._onDidChangeIgnored.fire([...this.ignored])
  }

  private readonly _connection: IRemoteConnection = {
    authority: AUTHORITY,
    env: {} as IRemoteEnvironment,
    getChannel: () => ({
      call: async <T>(_command: string): Promise<T> => {
        this.channelCalls++
        return undefined as T
      },
      listen: () => Event.None,
    }),
    onDidClose: Event.None,
  }

  private readonly _service = {
    poll: this.poll,
    createRunDir: this.createRunDir,
    readReport: this.readReport,
  }

  getState = (_authority: string): RemoteConnectionState | undefined => this.state

  isUserDisconnected = (authority: string): boolean =>
    this.userDisconnected || this.ignored.has(authority)

  getFailureKind = (_authority: string): RemoteFailureKind | undefined => this.failureKind

  getConnection = async (authority: string): Promise<IRemoteConnection> => {
    this.connectionCalls++
    if (this.bringUpOnGetConnection) {
      this.state = 'connected'
      this._onDidChangeState.fire({ authority, state: 'connected' })
    }
    return this._connection
  }

  getServiceProxy = <T extends object>(_authority: string, channelName: string): T => {
    this.proxyChannels.push(channelName)
    return this._service as unknown as T
  }

  setState(state: RemoteConnectionState, authority = AUTHORITY): void {
    this.state = state
    this._onDidChangeState.fire({ authority, state })
  }
}

class FakeClock implements TriggerClock {
  private _now: number
  private _seq = 0
  private readonly _timers = new Map<number, { at: number; callback: () => void }>()

  constructor(start = Date.now()) {
    this._now = start
  }

  now = (): number => this._now

  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = ++this._seq
    this._timers.set(id, { at: this._now + Math.max(0, ms), callback })
    return id
  }

  clearTimeout = (handle: unknown): void => {
    this._timers.delete(handle as number)
  }

  async advance(ms: number): Promise<void> {
    const target = this._now + ms
    for (;;) {
      const next = [...this._timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0]
      if (next === undefined) break
      this._timers.delete(next[0])
      this._now = Math.max(this._now, next[1].at)
      next[1].callback()
      await settle()
    }
    this._now = target
  }
}

interface HarnessOptions {
  readonly state?: RemoteConnectionState
  readonly config?: string | null
  readonly workspace?: URI
  readonly registerWindow?: boolean
  /** Register the host without exposing the window to the window provider. */
  readonly windowVisible?: boolean
  readonly clientId?: string
  /** Resolve the client id lazily (lets a test flip the connection mid-await). */
  readonly clientIdImpl?: () => Promise<string>
  readonly remotePollGraceMs?: number
  /** Override the remote poll RPC (default: an empty result). */
  readonly pollImpl?: () => Promise<TriggerPollResult>
  /** Renderer run-host acknowledgement (default: ack right after registering). */
  readonly hostReady?: boolean
  /** `triggers.remote.keepAlive` value read by main (default: off). */
  readonly remoteKeepAlive?: boolean
  /** Pre-write these into workspaces.json before startup (remote keep-alive). */
  readonly registeredWorkspaces?: readonly URI[]
  /** Make FakeConnections flip to connected when dialed. */
  readonly bringUpOnGetConnection?: boolean
  /** Start as if the user had explicitly disconnected this authority. */
  readonly userDisconnected?: boolean
  /** Seed the persisted pause set (independent of the session flag). */
  readonly ignored?: readonly string[]
  /** Make the keep-alive dial fail with this failure kind (permanent when set). */
  readonly failureKind?: RemoteFailureKind
}

interface Harness {
  readonly service: TriggerMainService
  readonly clock: FakeClock
  readonly dir: string
  readonly files: FakeFileService
  readonly connections: FakeConnections
  readonly loggerLines: string[]
  readonly startRun: ReturnType<typeof vi.fn>
  readonly requests: TriggerRunRequest[]
  readonly poll: FakeConnections['poll']
  readonly createRunDir: FakeConnections['createRunDir']
  readonly readReport: FakeConnections['readReport']
  readonly proxyChannels: string[]
  readonly openWindow: ReturnType<typeof vi.fn>
  pendingCount(): Promise<number>
  lastScheduledAt(triggerKey: string): Promise<number | undefined>
  showWindow(): void
}

const services: TriggerMainService[] = []
const dirs: string[] = []

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

interface RawStateFile {
  readonly pending: readonly { readonly runId: string }[]
  readonly triggers: Record<string, { readonly lastScheduledAt?: number }>
}

async function readStateFile(dir: string): Promise<RawStateFile> {
  return JSON.parse(await readFile(join(dir, 'triggers', 'state.json'), 'utf8')) as RawStateFile
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2000,
): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Workspace-defined triggers stay dormant until confirmed and resumed once on this machine. */
async function confirmAll(service: TriggerMainService): Promise<void> {
  for (const entry of await service.listTriggers()) {
    if (entry.status === 'invalid') continue
    await service.confirmActivation(entry.key, entry.fingerprint)
    // First-seen triggers start paused (the tests below are about scheduling).
    await service.setPaused(entry.key, false)
  }
}

async function discoverAndConfirm(harness: Harness): Promise<void> {
  await waitFor(async () => (await harness.service.listTriggers()).length === 1)
  await confirmAll(harness.service)
}

/**
 * `getConnection` is also how the config watcher grabs an existing connection,
 * so it cannot tell a keep-alive dial from a legitimate shared access. The
 * controller logs every attempt to bring an authority up.
 */
function keepAliveDials(harness: Harness): number {
  return harness.loggerLines.filter((line) => line.includes("keep-alive: connecting '")).length
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = mkTempDir('ue-triggers-remote-')
  dirs.push(dir)
  if (options.registeredWorkspaces !== undefined) {
    await mkdir(join(dir, 'triggers'), { recursive: true })
    await writeFile(
      join(dir, 'triggers', 'workspaces.json'),
      JSON.stringify({
        version: 2,
        workspaces: options.registeredWorkspaces.map((uri) => uri.toString()),
      }),
    )
  }
  const workspace = options.workspace ?? WORKSPACE
  const configUri = workspaceTriggersConfigUri(workspace)
  const dirUri = workspaceTriggersConfigDirUri(workspace)
  const files = new FakeFileService()
  if (options.config !== null && options.config !== undefined) {
    files.files.set(configUri.toString(), options.config)
    files.directories.add(dirUri.toString())
  }
  const connections = new FakeConnections()
  connections.state = options.state ?? 'connected'
  connections.bringUpOnGetConnection = options.bringUpOnGetConnection ?? false
  connections.userDisconnected = options.userDisconnected ?? false
  for (const authority of options.ignored ?? []) connections.ignored.add(authority)
  if (options.failureKind !== undefined) {
    connections.failureKind = options.failureKind
    connections.getConnection = async (_authority: string): Promise<IRemoteConnection> => {
      connections.connectionCalls++
      throw new Error('Permission denied')
    }
  }
  if (options.pollImpl !== undefined) connections.poll.mockImplementation(options.pollImpl)
  const { logger, lines } = createLogger()
  const requests: TriggerRunRequest[] = []
  const startRun = vi.fn(async (request: TriggerRunRequest) => {
    requests.push(request)
    return { sessionId: `session-${requests.length}` }
  })
  const host: ITriggerRunHost = {
    _serviceBrand: undefined,
    startRun,
    cancelRun: vi.fn(async () => undefined),
    isWorkspaceTrusted: vi.fn(async () => true),
  }
  const clock = new FakeClock()
  const service = new TriggerMainService({
    userDataDir: dir,
    logger,
    clock,
    startupGraceMs: 0,
    readMaxConcurrentRuns: async () => 2,
    readRemoteKeepAlive: async () => options.remoteKeepAlive ?? false,
    fileService: files as unknown as IFileService,
    remoteConnections: connections as unknown as IRemoteConnectionService,
    clientId: options.clientIdImpl ?? (async () => options.clientId ?? CLIENT_ID),
    ...(options.remotePollGraceMs === undefined
      ? {}
      : { remotePollGraceMs: options.remotePollGraceMs }),
  })
  services.push(service)
  const windows: IOpenWindowInfo[] = []
  const openWindow = vi.fn(async (_folder: URI) => undefined)
  const provider: TriggerWindowProvider = {
    getOpenWindowInfos: () => windows,
    openWindowForFolderInBackground: openWindow,
  }
  service.setWindowProvider(provider)
  const showWindow = (): void => {
    if (!windows.some((entry) => entry.id === 1)) {
      windows.push({ id: 1, folder: workspace.toJSON(), name: 'remote' })
    }
  }
  if (options.registerWindow !== false) {
    if (options.windowVisible !== false) showWindow()
    service.registerWindowHost(1, host, workspace)
    if (options.hostReady !== false) void service.markHostReady(workspace.toString())
  }
  await service.initialize()
  await settle()
  // Startup grace is 0: fire the gate timer so scheduling / deferred replay runs.
  await clock.advance(0)
  await settle()
  return {
    service,
    clock,
    dir,
    files,
    connections,
    loggerLines: lines,
    startRun,
    requests,
    poll: connections.poll,
    createRunDir: connections.createRunDir,
    readReport: connections.readReport,
    proxyChannels: connections.proxyChannels,
    openWindow,
    pendingCount: async () => {
      await service.listTriggers()
      const state = await readStateFile(dir)
      return state.pending.length
    },
    lastScheduledAt: async (triggerKey: string) => {
      await service.listTriggers()
      const state = await readStateFile(dir)
      return state.triggers[triggerKey]?.lastScheduledAt
    },
    showWindow: () => {
      showWindow()
      service.registerWindowHost(1, host, workspace)
      if (options.hostReady !== false) void service.markHostReady(workspace.toString())
    },
  }
}

afterEach(async () => {
  for (const service of services.splice(0)) service.dispose()
  await settle()
  for (const dir of dirs.splice(0)) await rm(join(dir), { recursive: true, force: true })
})

describe('TriggerMainService remote workspaces', () => {
  it('defers discovery while the connection is not connected (no remote I/O)', async () => {
    const harness = await createHarness({ state: 'reconnecting', config: configText('remote-a') })

    expect(await harness.service.listTriggers()).toEqual([])
    expect(harness.files.reads).toEqual([])
    expect(harness.connections.connectionCalls).toBe(0)
    expect(harness.loggerLines.some((line) => line.includes('deferred'))).toBe(true)
  })

  it('discovers and lists a remote workspace once connected', async () => {
    const harness = await createHarness({ config: configText('remote-a') })

    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    const [summary] = await harness.service.listTriggers()
    expect(summary?.id).toBe('remote-a')
    expect(summary?.workspace).toBe(WORKSPACE.toString())
    expect(summary?.offline).toBe(false)
    expect(summary?.key).toBe(triggerKeyFor(WORKSPACE.toString(), 'remote-a'))
    expect(harness.files.reads).toContain(CONFIG_URI.toString())

    const workspaces = await harness.service.listWorkspaces()
    expect(workspaces.map((entry) => entry.workspace)).toEqual([WORKSPACE.toString()])
    expect(workspaces[0]?.configPath).toBe(CONFIG_URI.toString())
  })

  it('keeps an offline snapshot on disconnect and prevents runs and further I/O', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    const readsAfterDisconnect = harness.files.reads.length
    const channelCalls = harness.connections.channelCalls
    const [summary] = await harness.service.listTriggers()
    expect(summary?.id).toBe('remote-a')
    expect(summary?.workspace).toBe(WORKSPACE.toString())
    await expect(harness.service.runNow(summary!.key)).rejects.toThrow(/not connected/)

    // Later transitional states must not restart the watcher or re-read the file.
    harness.connections.setState('deploying')
    harness.connections.setState('failed')
    await settle()
    expect(harness.files.reads.length).toBe(readsAfterDisconnect)
    expect(harness.connections.channelCalls).toBe(channelCalls)
    expect(harness.startRun).not.toHaveBeenCalled()
  })

  it('reloads the definitions when the connection returns', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    harness.files.files.set(CONFIG_URI.toString(), configText('remote-b'))
    harness.connections.setState('connected')
    await waitFor(async () => {
      const [summary] = await harness.service.listTriggers()
      return summary?.id === 'remote-b' && summary.offline === false
    })
  })

  it('detaches the remote store when the last window for the workspace closes', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    harness.service.unregisterWindowHost(1)
    await waitFor(async () => (await harness.service.listTriggers()).length === 0)
    expect((await harness.service.listWorkspaces()).map((entry) => entry.workspace)).toEqual([
      WORKSPACE.toString(),
    ])

    // Reconnecting without a window must not bring the remote workspace back.
    harness.connections.setState('reconnecting')
    harness.connections.setState('connected')
    await settle()
    expect(await harness.service.listTriggers()).toEqual([])
  })

  it('writes the example config remotely once and never overwrites it', async () => {
    const harness = await createHarness({ config: null })

    const created = await harness.service.ensureConfigFile(WORKSPACE.toString())

    expect(created).toBe(CONFIG_URI.toString())
    expect(harness.files.writes).toBe(1)
    const text = harness.files.files.get(CONFIG_URI.toString())
    expect(text).toContain('"version": 1')

    const again = await harness.service.ensureConfigFile(WORKSPACE.toString())
    expect(again).toBe(CONFIG_URI.toString())
    expect(harness.files.writes).toBe(1)
    expect(harness.files.files.get(CONFIG_URI.toString())).toBe(text)
    const listed = await harness.service.listTriggers()
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every((entry) => entry.enabled === false && entry.offline === false)).toBe(true)
  })

  it('refuses to create the config while the remote host is disconnected', async () => {
    const harness = await createHarness({
      config: null,
      state: 'reconnecting',
      registerWindow: false,
    })

    await expect(harness.service.ensureConfigFile(WORKSPACE.toString())).rejects.toThrow(
      /not connected/,
    )
    expect(harness.files.writes).toBe(0)
  })
})

describe('TriggerMainService remote poll', () => {
  it('runs the poll command through triggerPoll with the remote workspace URI', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)

    await waitFor(() => harness.poll.mock.calls.length > 0)
    const request = harness.poll.mock.calls[0]![0]
    expect(request.cwd.toString()).toBe(WORKSPACE.toString())
    expect(request.command).toBe('gh pr list')
    expect(request.keyField).toBe('id')
    expect(request.timeoutSec).toBe(1)
    expect(harness.proxyChannels).toEqual([RemoteChannels.TriggerPoll])
    expect(harness.startRun).not.toHaveBeenCalled()
  })

  it('seeds the remote baseline and accepts new items on later polls', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: async () => ({ ok: true, items: [{ key: 'A', payload: { id: 'A' } }] }),
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)
    await waitFor(() => harness.poll.mock.calls.length === 1)
    expect(harness.startRun).not.toHaveBeenCalled()

    harness.poll.mockResolvedValue({ ok: true, items: [{ key: 'B', payload: { id: 'B' } }] })
    await harness.clock.advance(30_000)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))
    expect(harness.requests[0]?.origin.eventKey).toBe('poll:B')
    expect(harness.requests[0]?.prompt).toContain('"id":"B"')
  })

  it('skips (without failing) when the remote host is offline', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)
    await waitFor(() => harness.poll.mock.calls.length === 1)

    harness.connections.setState('reconnecting')
    await settle()
    await harness.clock.advance(30_000)
    await settle()

    expect(harness.poll).toHaveBeenCalledTimes(1)
    const [summary] = await harness.service.listTriggers()
    expect(summary?.consecutiveFailures).toBe(0)
    expect(summary?.lastError).toBeUndefined()
  })

  it('abandons a poll RPC that never answers without recording a failure', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: () => new Promise<TriggerPollResult>(() => undefined),
      remotePollGraceMs: 100,
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)
    await waitFor(() => harness.poll.mock.calls.length === 1)

    await harness.clock.advance(1_000 + 100)
    await waitFor(() => harness.loggerLines.some((line) => line.includes('remote poll skipped')))

    const [summary] = await harness.service.listTriggers()
    expect(summary?.consecutiveFailures).toBe(0)
    expect(summary?.lastError).toBeUndefined()
  })

  it('records a failure when the remote poll answers ok:false', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: async () => ({ ok: false, error: 'gh is not installed on the remote host' }),
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)

    await waitFor(async () => {
      const [summary] = await harness.service.listTriggers()
      return summary?.consecutiveFailures === 1 && summary.nextRunAt !== undefined
    })
    const [summary] = await harness.service.listTriggers()
    expect(summary?.lastError).toContain('gh is not installed')
    // Deterministic failures back off: 1 minute from the failure.
    expect(summary?.nextRunAt).toBeGreaterThanOrEqual(harness.clock.now() + 60_000)
  })

  it('treats a rejected poll RPC as a transport skip, not a failure', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: async () => {
        throw new Error('channel closed')
      },
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)

    await waitFor(() => harness.loggerLines.some((line) => line.includes('remote poll skipped')))
    const [summary] = await harness.service.listTriggers()
    expect(summary?.consecutiveFailures).toBe(0)
    expect(summary?.lastError).toBeUndefined()
  })

  it('previews nothing while the remote host is offline', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
    })
    await discoverAndConfirm(harness)
    const key = triggerKeyFor(WORKSPACE.toString(), 'remote-poll')
    harness.connections.setState('reconnecting')
    await settle()

    await expect(harness.service.previewPollEvents(key)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'offline',
    })
    expect(harness.poll).not.toHaveBeenCalled()
  })

  it('reports a rejected preview poll as skipped without a failure', async () => {
    const harness = await createHarness({
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: async () => {
        throw new Error('channel closed')
      },
    })
    await discoverAndConfirm(harness)
    const key = triggerKeyFor(WORKSPACE.toString(), 'remote-poll')

    await expect(harness.service.previewPollEvents(key)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'poll-skipped',
      detail: expect.stringContaining('channel closed'),
    })
    const [summary] = await harness.service.listTriggers()
    expect(summary?.consecutiveFailures).toBe(0)
    expect(summary?.lastError).toBeUndefined()
  })
})

describe('TriggerMainService remote run pipeline', () => {
  it('creates the remote run directory with the machine client id and protected ids', async () => {
    const harness = await createHarness({
      config: configText('remote-a', { session: { cwd: 'sub' } }),
      clientId: 'client-abc',
    })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()

    await harness.service.runNow(summary!.key)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))

    const request = harness.requests[0]!
    const runId = request.origin.runId
    expect(harness.createRunDir).toHaveBeenCalledTimes(1)
    const [clientIdArg, runIdArg, options] = harness.createRunDir.mock.calls[0]!
    expect(clientIdArg).toBe('client-abc')
    expect(runIdArg).toBe(runId)
    expect(options.protectedRunIds).toContain(runId)
    expect(options.keep).toBe(200)

    expect(request.authority).toBe(AUTHORITY)
    expect(request.cwd).toBe('/home/testuser/proj/sub')
    expect(request.runDir).toBe(
      `/home/testuser/.universe-editor-server/triggers/runs/client-abc/${runId}`,
    )
    expect(request.prompt).toContain(request.runDir)
    expect(await harness.service.listTriggers()).toContainEqual(
      expect.objectContaining({ key: summary!.key, running: 1 }),
    )
  })

  it('defers an accepted run when no window holds the remote workspace and replays it later', async () => {
    const harness = await createHarness({
      config: configText('remote-a'),
      windowVisible: false,
    })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()

    await harness.service.runNow(summary!.key)
    await waitFor(() => harness.loggerLines.some((line) => line.includes('deferred')))

    expect(harness.startRun).not.toHaveBeenCalled()
    expect(harness.connections.proxyChannels).toEqual([])
    expect(harness.openWindow).not.toHaveBeenCalled()
    expect(harness.createRunDir).not.toHaveBeenCalled()
    const [deferred] = await harness.service.listTriggers()
    expect(deferred?.consecutiveFailures).toBe(0)
    expect(deferred?.lastError).toBeUndefined()
    expect(deferred?.running).toBe(0)
    expect(deferred?.queued).toBe(0)
    expect(await harness.pendingCount()).toBe(1)

    // The workspace window returns while the connection is still connected.
    harness.showWindow()
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))
    expect(harness.requests[0]?.origin.eventKey.startsWith('manual:')).toBe(true)
    expect(await harness.pendingCount()).toBe(0)
  })

  it('refuses a manual run while offline and leaves nothing pending', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)
    // A manual run is refused outright while offline, so stage the pending event
    // through the replay path instead: it must stay pending, not fail.
    await expect(harness.service.runNow(summary!.key)).rejects.toThrow(/not connected/)
    expect(await harness.pendingCount()).toBe(0)
    expect(harness.connections.createRunDir).not.toHaveBeenCalled()
  })
})

describe('TriggerMainService remote run reports', () => {
  it('returns unavailable without touching the channel while disconnected', async () => {
    const harness = await createHarness({
      config: configText('remote-a'),
      state: 'reconnecting',
      registerWindow: false,
    })

    expect(await harness.service.readRunReport(RUN_ID, AUTHORITY)).toEqual({
      kind: 'unavailable',
    })
    expect(harness.proxyChannels).toEqual([])
  })

  it('reads the remote report through triggerPoll and keeps the remote run dir URI', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    const runDir = remoteRunDir(CLIENT_ID, RUN_ID)
    harness.readReport.mockResolvedValue({
      ok: true,
      bytes: new TextEncoder().encode('# 远端报告\n'),
      runDir,
      modifiedAt: 123,
    })

    const result = await harness.service.readRunReport(RUN_ID, AUTHORITY)

    expect(harness.readReport).toHaveBeenCalledWith(CLIENT_ID, RUN_ID, {
      maxBytes: MAX_TRIGGER_REPORT_BYTES,
    })
    expect(result).toEqual({
      kind: 'ok',
      text: '# 远端报告\n',
      runDir: runDir.toString(),
      modifiedAt: 123,
    })
  })

  it('maps not_found / too_large / transport failures', async () => {
    const harness = await createHarness({ config: configText('remote-a') })

    harness.readReport.mockResolvedValueOnce({ ok: false, reason: 'not_found' })
    expect(await harness.service.readRunReport(RUN_ID, AUTHORITY)).toEqual({ kind: 'not-found' })

    harness.readReport.mockResolvedValueOnce({ ok: false, reason: 'too_large' })
    expect(await harness.service.readRunReport(RUN_ID, AUTHORITY)).toEqual({ kind: 'too-large' })

    harness.readReport.mockRejectedValueOnce(new Error('socket closed'))
    expect(await harness.service.readRunReport(RUN_ID, AUTHORITY)).toEqual({
      kind: 'unavailable',
    })
    expect(harness.loggerLines.some((line) => line.includes('socket closed'))).toBe(true)
  })

  it('rejects a malformed run id before calling the channel', async () => {
    const harness = await createHarness({ config: configText('remote-a') })

    expect(await harness.service.readRunReport('../escape', AUTHORITY)).toEqual({
      kind: 'not-found',
    })
    expect(harness.readReport).not.toHaveBeenCalled()
  })
})

describe('TriggerMainService remote run queue slots', () => {
  it('releases the slot when a queued run is deferred by a disconnect and replays it on reconnect', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()

    await harness.service.runNow(summary!.key)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))
    await harness.service.runNow(summary!.key)
    await waitFor(async () => (await harness.service.listTriggers())[0]?.queued === 1)

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    // Ending the active run drains the queue while the workspace is offline.
    await harness.service.reportRunEnd({
      runId: harness.requests[0]!.origin.runId,
      triggerId: 'remote-a',
      outcome: 'completed',
    })
    await settle()

    const [deferred] = await harness.service.listTriggers()
    expect(deferred?.running).toBe(0)
    expect(deferred?.queued).toBe(0)
    expect(deferred?.consecutiveFailures).toBe(0)
    expect(await harness.pendingCount()).toBe(1)

    harness.connections.setState('connected')
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(2))
    expect(await harness.pendingCount()).toBe(0)
  })
})

describe('TriggerMainService remote I/O gate', () => {
  it('stops creating the remote config when the connection drops between calls', async () => {
    const harness = await createHarness({ config: null })
    const exists = harness.files.exists.bind(harness.files)
    vi.spyOn(harness.files, 'exists').mockImplementationOnce(async (uri) => {
      harness.connections.setState('reconnecting')
      return exists(uri)
    })

    await expect(harness.service.ensureConfigFile(WORKSPACE.toString())).rejects.toThrow(
      /not connected/,
    )
    expect(harness.files.writes).toBe(0)
    expect(harness.files.directories.has(DIR_URI.toString())).toBe(false)
  })

  it('does not read the report when the connection drops while resolving the client id', async () => {
    const state: { connections?: FakeConnections } = {}
    const harness = await createHarness({
      config: configText('remote-a'),
      clientIdImpl: async () => {
        state.connections?.setState('reconnecting')
        return CLIENT_ID
      },
    })
    state.connections = harness.connections

    expect(await harness.service.readRunReport(RUN_ID, AUTHORITY)).toEqual({
      kind: 'unavailable',
    })
    expect(harness.readReport).not.toHaveBeenCalled()
  })

  it('defers the run instead of creating the run dir when the connection drops mid-start', async () => {
    const state: { connections?: FakeConnections } = {}
    const harness = await createHarness({
      config: configText('remote-a'),
      clientIdImpl: async () => {
        state.connections?.setState('reconnecting')
        return CLIENT_ID
      },
    })
    state.connections = harness.connections
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()

    await harness.service.runNow(summary!.key)
    await waitFor(() => harness.loggerLines.some((line) => line.includes('deferred')))

    expect(harness.createRunDir).not.toHaveBeenCalled()
    expect(await harness.pendingCount()).toBe(1)
    expect((await harness.service.listTriggers())[0]?.running).toBe(0)
  })
})

describe('TriggerMainService remote reload races', () => {
  it('does not attach a workspace whose window closed while the config was loading', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    const read = harness.files.readFileText.bind(harness.files)
    vi.spyOn(harness.files, 'readFileText').mockImplementationOnce(async (uri) => {
      harness.service.unregisterWindowHost(1)
      return read(uri)
    })

    harness.connections.setState('connected')
    await waitFor(() =>
      harness.loggerLines.some((line) => line.includes('window host unregistered')),
    )
    await settle()

    expect(await harness.service.listTriggers()).toEqual([])
    expect((await harness.service.listWorkspaces())[0]?.available).toBe(false)
  })

  it('keeps the offline snapshot when the connection drops again during a reload', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    const read = harness.files.readFileText.bind(harness.files)
    vi.spyOn(harness.files, 'readFileText').mockImplementationOnce(async (uri) => {
      harness.connections.setState('reconnecting')
      return read(uri)
    })

    harness.connections.setState('connected')
    await settle(20)

    const list = await harness.service.listTriggers()
    expect(list).toHaveLength(1)
    expect(list[0]?.id).toBe('remote-a')
    expect(list[0]?.offline).toBe(true)
  })

  it('clears the offline snapshot when the config is missing on reconnect', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    harness.files.files.delete(CONFIG_URI.toString())
    harness.connections.setState('connected')
    await waitFor(async () => (await harness.service.listTriggers()).length === 0)

    expect((await harness.service.listWorkspaces())[0]?.available).toBe(false)
  })

  it('keeps the offline snapshot when the config read fails and retries with backoff', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    // A transport / IO error is not "the file is gone": the definitions stay.
    harness.files.readError = new Error('tunnel reset')
    harness.connections.setState('connected')
    await waitFor(() =>
      harness.loggerLines.some((line) => line.includes('keeping the last snapshot')),
    )
    const kept = await harness.service.listTriggers()
    expect(kept).toHaveLength(1)
    expect(kept[0]?.id).toBe('remote-a')
    expect(kept[0]?.offline).toBe(true)

    // The scheduled retry re-reads once the failure clears.
    harness.files.readError = undefined
    await harness.clock.advance(60_000)
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === false)
  })

  it('revives an offline workspace when a rescan succeeds after a failed reload', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    harness.files.readError = new Error('tunnel reset')
    harness.connections.setState('connected')
    await waitFor(() =>
      harness.loggerLines.some((line) => line.includes('keeping the last snapshot')),
    )
    expect((await harness.service.listTriggers())[0]?.offline).toBe(true)

    // The manager's rescan passes no `previous`; the offline entry must still be
    // re-read instead of hitting the "already attached" early return.
    harness.files.readError = undefined
    await harness.service.rescanWorkspace(WORKSPACE.toString())
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === false)
  })
})

describe('TriggerMainService remote schedule catch-up', () => {
  async function stageMissedSlot(
    onMissed: 'skip' | 'catch-up-once',
  ): Promise<{ harness: Harness; triggerKey: string; lastScheduledAt: number }> {
    const harness = await createHarness({
      config: configText('remote-sched', {
        source: { type: 'schedule', everyMin: 5, onMissed },
      }),
    })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()
    await harness.clock.advance(5 * 60_000)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))
    await harness.service.reportRunEnd({
      runId: harness.requests[0]!.origin.runId,
      triggerId: 'remote-sched',
      outcome: 'completed',
    })
    const lastScheduledAt = await harness.lastScheduledAt(summary!.key)
    expect(lastScheduledAt).toBeDefined()

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)
    // 33 minutes is not a multiple of the interval: the latest missed occurrence
    // is 3 minutes stale, past the 2-minute grace.
    await harness.clock.advance(33 * 60_000)
    expect(await harness.lastScheduledAt(summary!.key)).toBe(lastScheduledAt)
    return { harness, triggerKey: summary!.key, lastScheduledAt: lastScheduledAt! }
  }

  it('skips the missed slots after reconnect without advancing lastScheduledAt offline', async () => {
    const { harness, triggerKey } = await stageMissedSlot('skip')
    harness.connections.setState('connected')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === false)
    await settle()

    expect(harness.startRun).toHaveBeenCalledTimes(1)
    expect(harness.loggerLines.some((line) => line.includes('skipped'))).toBe(true)
    expect(await harness.lastScheduledAt(triggerKey)).toBeDefined()
  })

  it('fires exactly one catch-up run after reconnect with onMissed=catch-up-once', async () => {
    const { harness } = await stageMissedSlot('catch-up-once')
    harness.connections.setState('connected')

    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(2))
    expect(harness.requests[1]?.origin.eventKey).toMatch(/^schedule:/)
  })
})

describe('TriggerMainService remote run id protection', () => {
  it('protects a pending run id after the workspace entry is detached', async () => {
    const harness = await createHarness({
      config: configText('remote-a'),
      windowVisible: false,
    })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()
    await harness.service.runNow(summary!.key)
    await waitFor(async () => (await harness.pendingCount()) === 1)
    const pendingRunId = (await readStateFile(harness.dir)).pending[0]!.runId

    harness.service.unregisterWindowHost(1)
    await settle()
    expect((await harness.service.listWorkspaces())[0]?.available).toBe(false)

    const protectedIds = (
      harness.service as unknown as {
        _protectedRunIdsForAuthority(authority: string): readonly string[]
      }
    )._protectedRunIdsForAuthority(AUTHORITY)
    expect(protectedIds).toContain(pendingRunId)
  })

  it('protects an active run id after the workspace is removed', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await discoverAndConfirm(harness)
    const [summary] = await harness.service.listTriggers()
    await harness.service.runNow(summary!.key)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))
    const runId = harness.requests[0]!.origin.runId

    await harness.service.removeWorkspace(WORKSPACE.toString())
    await settle()

    const protectedIds = (
      harness.service as unknown as {
        _protectedRunIdsForAuthority(authority: string): readonly string[]
      }
    )._protectedRunIdsForAuthority(AUTHORITY)
    expect(protectedIds).toContain(runId)
  })
})

describe('TriggerMainService remote workspace identity', () => {
  it('marks a WSL workspace offline when the disconnect reports the normalized authority', async () => {
    const workspace = URI.from({
      scheme: 'remote-ssh',
      authority: 'wsl+Ubuntu-24.04',
      path: '/home/testuser/proj',
    })
    const harness = await createHarness({ workspace, config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    expect((await harness.service.listTriggers())[0]?.offline).toBe(false)

    harness.connections.setState('reconnecting', 'wsl+ubuntu-24.04')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)
  })

  it('disambiguates the workspace name by authority', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    expect((await harness.service.listTriggers())[0]?.workspaceName).toBe('proj (dev)')
    expect((await harness.service.listWorkspaces())[0]?.name).toBe('proj (dev)')
  })
})

describe('TriggerMainService remote keep-alive', () => {
  it('does not dial or attach registered remote workspaces while the setting is off', async () => {
    const harness = await createHarness({
      remoteKeepAlive: false,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
    })

    expect(await harness.service.listTriggers()).toEqual([])
    expect(harness.connections.connectionCalls).toBe(0)
    expect(harness.files.reads).toEqual([])
  })

  it('attaches a registered workspace without a window while already connected', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    const [summary] = await harness.service.listTriggers()
    expect(summary?.workspace).toBe(WORKSPACE.toString())
    expect(summary?.offline).toBe(false)
    expect(keepAliveDials(harness)).toBe(0)
    expect(harness.files.reads).toContain(CONFIG_URI.toString())
  })

  it('dials an idle authority once and attaches after it connects', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
      state: 'idle',
      bringUpOnGetConnection: true,
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    expect(keepAliveDials(harness)).toBe(1)
    expect((await harness.service.listTriggers())[0]?.offline).toBe(false)
  })

  it('respects an explicit user disconnect at startup and recovers when connected again', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
      state: 'idle',
      userDisconnected: true,
    })
    await settle()

    expect(harness.connections.connectionCalls).toBe(0)
    expect(await harness.service.listTriggers()).toEqual([])
    expect(harness.loggerLines.some((line) => line.includes('disconnected by the user'))).toBe(true)

    // A user-initiated Connect clears the flag and fires the state event.
    harness.connections.userDisconnected = false
    harness.connections.setState('connected')
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
  })

  it('polls without a window and opens the remote workspace window when a run is due', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-poll', { source: pollSource() }),
      pollImpl: async () => ({ ok: true, items: [{ key: 'A', payload: { id: 'A' } }] }),
    })
    await discoverAndConfirm(harness)
    await harness.clock.advance(0)
    await waitFor(() => harness.poll.mock.calls.length === 1)

    harness.openWindow.mockImplementation(async () => harness.showWindow())
    harness.poll.mockResolvedValue({ ok: true, items: [{ key: 'B', payload: { id: 'B' } }] })
    await harness.clock.advance(30_000)
    await vi.waitFor(() => expect(harness.startRun).toHaveBeenCalledTimes(1))

    expect(harness.openWindow).toHaveBeenCalledTimes(1)
    expect(harness.openWindow.mock.calls[0]![0].toString()).toBe(WORKSPACE.toString())
    expect(harness.requests[0]?.authority).toBe(AUTHORITY)
    expect(harness.requests[0]?.cwd).toBe('/home/testuser/proj')
    expect(harness.requests[0]?.origin.eventKey).toBe('poll:B')
  })

  it('detaches windowless entries when the setting is turned off without closing the connection', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    await harness.service.setRemoteKeepAlive(false)
    expect(await harness.service.listTriggers()).toEqual([])
    expect(harness.connections.state).toBe('connected')
    expect(keepAliveDials(harness)).toBe(0)

    await harness.service.setRemoteKeepAlive(true)
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    expect(keepAliveDials(harness)).toBe(0)
  })

  it('stops dialing an authority that failed permanently', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
      state: 'idle',
      failureKind: 'authentication',
    })
    await settle()
    expect(keepAliveDials(harness)).toBe(1)

    await harness.clock.advance(60 * 60_000)
    await settle()
    expect(keepAliveDials(harness)).toBe(1)

    // A user retry/connect clears the kind and eventually reports connected.
    harness.connections.failureKind = undefined
    harness.connections.setState('connected')
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
  })

  it('keeps the offline snapshot on disconnect and reloads it without a window on reconnect', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)

    harness.connections.setState('reconnecting')
    await waitFor(async () => (await harness.service.listTriggers())[0]?.offline === true)

    harness.files.files.set(CONFIG_URI.toString(), configText('remote-b'))
    harness.connections.setState('connected')
    await waitFor(async () => {
      const [summary] = await harness.service.listTriggers()
      return summary?.id === 'remote-b' && summary.offline === false
    })
    expect(keepAliveDials(harness)).toBe(0)
  })
})

describe('TriggerMainService persisted host pause', () => {
  it('marks triggers on a paused host as paused (host ignored) without touching paused', async () => {
    const harness = await createHarness({
      config: configText('remote-a'),
      ignored: [AUTHORITY],
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    await confirmAll(harness.service)

    const [summary] = await harness.service.listTriggers()
    expect(summary?.hostIgnored).toBe(true)
    expect(summary?.status).toBe('paused')
    expect(summary?.paused).toBe(false)
    expect(summary?.offline).toBe(false)
    expect(summary?.nextRunAt).toBeUndefined()
  })

  it('does not dirty the persisted pause flag when the host pause is derived', async () => {
    const harness = await createHarness({
      config: configText('remote-a'),
      ignored: [AUTHORITY],
    })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    await confirmAll(harness.service)

    const [summary] = await harness.service.listTriggers()
    await harness.service.setPaused(summary!.key, false)
    const [after] = await harness.service.listTriggers()
    expect(after?.paused).toBe(false)
    expect(after?.hostIgnored).toBe(true)
    expect(after?.status).toBe('paused')
  })

  it('republishes summaries when the persisted pause set changes', async () => {
    const harness = await createHarness({ config: configText('remote-a') })
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    const baseline = (await harness.service.listTriggers())[0]
    const seen: (readonly TriggerSummary[])[] = []
    harness.service.onDidChangeTriggers((summaries) => seen.push(summaries))

    harness.connections.setIgnored([AUTHORITY])
    await settle()
    expect(seen.at(-1)?.[0]?.hostIgnored).toBe(true)
    expect(seen.at(-1)?.[0]?.status).toBe('paused')

    harness.connections.setIgnored([])
    await settle()
    expect(seen.at(-1)?.[0]?.hostIgnored).toBeUndefined()
    expect(seen.at(-1)?.[0]?.status).toBe(baseline?.status)
  })

  it('does not dial a persisted-ignored windowless host on startup', async () => {
    const harness = await createHarness({
      remoteKeepAlive: true,
      registeredWorkspaces: [WORKSPACE],
      registerWindow: false,
      config: configText('remote-a'),
      state: 'idle',
      ignored: [AUTHORITY],
    })
    await settle()
    expect(keepAliveDials(harness)).toBe(0)
    expect(harness.connections.connectionCalls).toBe(0)
    expect(await harness.service.listTriggers()).toEqual([])

    // Resume: the store clears the pause before connecting; the state event
    // then re-attaches the catalog with hostIgnored gone.
    harness.connections.setIgnored([])
    harness.connections.setState('connected')
    await waitFor(async () => (await harness.service.listTriggers()).length === 1)
    await confirmAll(harness.service)
    const [summary] = await harness.service.listTriggers()
    expect(summary?.hostIgnored).toBeUndefined()
    expect(summary?.status).not.toBe('paused')
  })
})
