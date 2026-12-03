/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Main-side owner of remote server connections. Brings up (and keeps alive) one
 *  logical Management connection per remote authority over one of three
 *  transports: ssh (deploy → forward → handshake), wsl (wsl.exe orchestration,
 *  direct 127.0.0.1 connect, no forward) or direct (UNIVERSE_REMOTE_SERVER_CMD
 *  spawns the daemon in-place, dev/e2e).
 *
 *  Reconnects are transparent to the channel layer: on a socket drop the protocol
 *  re-attaches to a fresh socket and replays the unacknowledged queue, so the fs /
 *  search / watcher services never see a close. A dropped socket is not always a
 *  transient network blip though — the daemon may have been restarted (new pid,
 *  new ephemeral port, new connection token), which no cached endpoint can reach.
 *  After a short run of failed reconnects (or immediately when the handshake says
 *  the reconnection token is unknown) the state machine re-runs the transport's
 *  discovery (`check`/server.json for ssh and wsl), compares the daemon
 *  generation and, when it changed, fires the old connection's onDidClose (driving
 *  the service-level rebuild paths) and walks a fresh bring-up with a new
 *  reconnection token. A daemon that only lost the network keeps the old
 *  reconnection token and the transparent path. `userDisconnected` is never
 *  overridden; exhausted recovery attempts land in `failed` for a user Retry.
 *--------------------------------------------------------------------------------------------*/

import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  ChannelClient,
  createDecorator,
  createNamedLogger,
  Disposable,
  DisposableStore,
  Emitter,
  Event,
  PersistentProtocol,
  ProtocolConstants,
  ProxyChannel,
  REMOTE_PROTOCOL_VERSION,
  Relay,
  RemoteChannels,
  RemoteConnectionErrorCode,
  RemoteConnectionType,
  binaryCodec,
  isWslAuthority,
  normalizeRemoteAuthority,
  wslDistroFromAuthority,
  type CancellationToken,
  type IChannel,
  type IDisposable,
  type ILogger,
  type ISocket,
  ILoggerService,
  type IRemoteDaemonInfo,
  type IRemoteEnvironment,
  type IRemoteHandshakeService,
  type IRemoteConnectionRequest,
  type IRemoteExtensionHostStartArgs,
} from '@universe-editor/platform'
import {
  APP_OWNER,
  ManagedChildProcess,
  connectNodeSocket,
  type ManagedExit,
} from '@universe-editor/node-services'
import { processLifecycle } from '../process/processLifecycle.js'
import { buildChildEnv } from '../process/env.js'
import { decodeDiagnostic } from '../process/decode.js'
import {
  RemoteControlTimeoutError,
  RemoteDeployer,
  defaultRemoteSpawner,
  parseDaemonInfoLine,
  validateAuthority,
  waitForPort,
  type IRemoteServerOrchestrator,
  type RemoteCheckResult,
  type RemoteSpawner,
} from './remoteDeploy.js'
import { RemoteConnectionFailure, type RemoteFailureKind } from './remoteFailure.js'
import { RemoteConnectionIgnoreStore } from './remoteConnectionIgnoreStore.js'
import { WslDeployer } from './wslDeploy.js'
import { performClientHandshake, type RemoteHandshakeError } from './remoteHandshake.js'
import {
  RemoteExtensionHostTunnel,
  type IRemoteExtensionHostTunnel,
} from './remoteExtensionHostTunnel.js'

export interface IRemoteConnection {
  readonly authority: string
  readonly env: IRemoteEnvironment
  getChannel(name: string): IChannel
  readonly onDidClose: Event<void>
}

export type RemoteConnectionState =
  | 'idle'
  | 'deploying'
  | 'forwarding'
  | 'handshaking'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'disposed'

export type RemoteConnectionProgressStep =
  | 'stopping-old'
  | 'uploading'
  | 'installing'
  | 'installing-node'
  | 'starting-daemon'

export interface IRemoteConnectionProgress {
  readonly stepId: RemoteConnectionProgressStep
  readonly stepIndex: number
  readonly stepTotal: number
  readonly startedAt: number
}

export interface IRemoteConnectionStateChange {
  readonly authority: string
  readonly state: RemoteConnectionState
  readonly error?: string
  readonly progress?: IRemoteConnectionProgress
}

export interface IRemoteConnectionService {
  readonly _serviceBrand: undefined
  getConnection(authority: string): Promise<IRemoteConnection>
  connect(authority: string): Promise<IRemoteConnection>
  /**
   * Synchronous snapshot of the last known state. Never creates an entry and
   * never starts a bring-up, so background work can gate every remote I/O call
   * on `getState(authority) === 'connected'` without dialing SSH by accident.
   */
  getState(authority: string): RemoteConnectionState | undefined
  /**
   * Why the last terminal failure happened; `undefined` unless the entry is
   * `failed`. Background keep-alive uses it to stop retrying permanent
   * failures (credentials / platform / config / protocol).
   */
  getFailureKind(authority: string): RemoteFailureKind | undefined
  /**
   * Whether the user explicitly disconnected `authority` for this session or in
   * a previous one (persisted pause). Background keep-alive must never override
   * that intent (`connect()` / `retryConnection()` clear it; `getConnection`
   * rejects while it is set).
   */
  isUserDisconnected(authority: string): boolean
  /** Persisted pause state, independent of whether an entry exists. */
  isIgnored(authority: string): boolean
  getIgnoredAuthorities(): readonly string[]
  /** Resolves once the persisted pause list has been loaded; never rejects. */
  whenIgnoredReady(): Promise<void>
  /** Forgetting an ignored authority without connecting (manual-host removal). */
  clearIgnoredAuthority(authority: string): Promise<void>
  /** Full ignored-authority snapshot; fires only when the set changes. */
  readonly onDidChangeIgnored: Event<readonly string[]>
  /** Stable per-(authority, channel) service proxy. Calls always route to the
   *  current live connection (implicit bring-up); events survive stop/reconnect. */
  getServiceProxy<T extends object>(authority: string, channelName: string): T
  openExtensionHostConnection(
    authority: string,
    args?: IRemoteExtensionHostStartArgs,
  ): Promise<IRemoteExtensionHostTunnel>
  readonly onDidChangeState: Event<IRemoteConnectionStateChange>
  retryConnection(authority: string): Promise<void>
  stopServer(authority: string): Promise<void>
  closeConnection(authority: string): Promise<void>
  dropSocketForTesting(authority: string): void
  dropExtensionHostSocketForTesting(authority: string): void
  /**
   * E2E only: kill the daemon behind `authority` and walk the same fresh-
   * generation recovery a real daemon restart triggers. Lets a spec exercise
   * the replacement path (new token, ext-host restart) without ssh.
   */
  restartRemoteDaemonForTesting(authority: string): Promise<void>
  dispose(): void
}

export const IRemoteConnectionService =
  createDecorator<IRemoteConnectionService>('remoteConnectionService')

/** Spawner abstraction — injectable for tests so we don't launch real processes. */
export type { RemoteSpawner }

const HANDSHAKE_TIMEOUT_MS = 10_000
const DIRECT_INFO_TIMEOUT_MS = 10_000
const WSL_RELAY_TIMEOUT_MS = 10_000
const RECONNECT_BACKOFF_MS = [250, 500, 1000, 2000, 2000] as const
/** Failed reconnects before asking the remote host whether the daemon was replaced. */
const RECONNECT_DAEMON_PROBE_AFTER_FAILURES = 3
/** Probe on elapsed time too: several 10s handshake timeouts can look like few attempts. */
const RECONNECT_DAEMON_PROBE_AFTER_MS = 15_000
/** Re-probe cadence once a probe reported the same daemon (or could not tell). */
const RECONNECT_DAEMON_PROBE_INTERVAL_MS = 30_000
/** Fresh-connection recoveries allowed per outage before giving up. */
const MAX_DAEMON_GENERATION_RECOVERIES = 2
/**
 * Whole bring-up re-runs after a control-plane timeout. An idle tunnel was seen
 * stalling every new ssh session for 30–60s, so an immediate retry is useless.
 */
const MAX_BRING_UP_TIMEOUT_RETRIES = 2
const BRING_UP_TIMEOUT_RETRY_DELAY_MS = 5_000

const PERMANENT_RECONNECT_CODES: ReadonlySet<string> = new Set([
  RemoteConnectionErrorCode.InvalidToken,
  RemoteConnectionErrorCode.VersionMismatch,
  RemoteConnectionErrorCode.UnknownReconnectionToken,
  RemoteConnectionErrorCode.DuplicateReconnectionToken,
])

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    // Backstop only: never the last ref'd handle keeping the process alive on quit.
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function sanitizeAuthority(authority: string): string {
  return authority.replace(/[^A-Za-z0-9._-]/g, '_')
}

class RemoteConnection extends Disposable implements IRemoteConnection {
  private readonly _onDidClose = this._register(new Emitter<void>())
  readonly onDidClose: Event<void> = this._onDidClose.event
  private readonly _client: ChannelClient

  constructor(
    readonly authority: string,
    readonly env: IRemoteEnvironment,
    client: ChannelClient,
  ) {
    super()
    this._client = client
    this._register(client)
  }

  getChannel(name: string): IChannel {
    return this._client.getChannel(name)
  }

  fireClose(): void {
    this._onDidClose.fire()
  }
}

interface ConnectionForward {
  readonly localPort: number
  readonly process: ManagedChildProcess
  readonly exitSub: { dispose(): void }
  readonly stderrSub: { dispose(): void }
}

/**
 * How the daemon is reached. `direct` (UNIVERSE_REMOTE_SERVER_CMD, dev/e2e) is
 * global and beats everything; a `wsl+<distro>` authority selects wsl; anything
 * else is ssh. Only ssh needs a port forward — direct and wsl daemons listen on
 * a locally reachable 127.0.0.1 port.
 */
export type RemoteTransport = 'ssh' | 'direct' | 'wsl'

/**
 * One stable service proxy built by {@link RemoteConnectionMainService.getServiceProxy}.
 * The relay inputs are re-bound to the live connection on bring-up and severed on
 * teardown, so subscribers survive stop/reconnect without ever holding a dead channel.
 */
interface ProxyRecord {
  readonly channelName: string
  /** Raw forwarding channel — unreachable through the ProxyChannel wrapper, kept as a test seam. */
  channel: IChannel
  service: object
  readonly relays: Map<string, Relay<unknown>>
  boundTo: RemoteConnection | null
}

interface ConnectionEntry {
  authority: string
  state: RemoteConnectionState
  connection: RemoteConnection | null
  protocol: PersistentProtocol | null
  /** Current socket held by `protocol`. PersistentProtocol does NOT own socket
   *  disposal (server-side ManagementConnection disposes it explicitly) — we do. */
  socket: ISocket | null
  /** Subscriptions on `protocol` (socket close/timeout) — disposed with it. */
  protocolSubs: DisposableStore | null
  env: IRemoteEnvironment | null
  promise: Promise<IRemoteConnection> | null
  forward: ConnectionForward | null
  directProcess: ManagedChildProcess | null
  /** Subscriptions on `directProcess` (stderr/exit) — disposed with it. */
  directSubs: DisposableStore | null
  daemonPort: number
  /** Identity of the daemon behind {@link daemonPort}; a restart changes all three. */
  daemonPid: number
  daemonToken: string
  reconnectionToken: string
  transport: RemoteTransport
  reconnectTimer: NodeJS.Timeout | null
  reconnectSocket: ISocket | null
  /** Consecutive failed reconnect attempts in the current outage. */
  reconnectAttempt: number
  /** Kind of the last terminal bring-up failure; undefined while not `failed`. */
  lastFailureKind: RemoteFailureKind | undefined
  /** Consecutive terminal bring-up failures; drives log-level downgrade. */
  bringUpFailureCount: number
  /** When the current outage began (grace-time accounting + probe timing). */
  reconnectionStart: number
  /** Earliest time of the next daemon-generation probe (rate-limits discovery). */
  nextDaemonProbeAt: number
  /** Fresh-connection recoveries performed in the current outage. */
  daemonGenerationRecoveries: number
  closedByUser: boolean
  userDisconnected: boolean
  proxies: Map<string, ProxyRecord>
}

export interface RemoteConnectionMainServiceOptions {
  readonly spawner?: RemoteSpawner
  readonly remoteServerCmd?: string
  readonly deployer?: RemoteDeployer
  readonly wslDeployer?: WslDeployer
  /** Forwarded into the internally-built WslDeployer (packaged app injects bundleDir/serverVersion). */
  readonly deployerOptions?: { bundleDir?: string; serverVersion?: string }
  readonly getUserDataDir?: () => string
  /** Test seam; production builds it from {@link getUserDataDir}. */
  readonly ignoreStore?: RemoteConnectionIgnoreStore
  readonly skipDeployCheck?: boolean
  readonly bringUpTimeoutRetryDelayMs?: number
}

export class RemoteConnectionMainService extends Disposable implements IRemoteConnectionService {
  declare readonly _serviceBrand: undefined

  private readonly _logger: ILogger
  private readonly _spawn: RemoteSpawner
  private readonly _remoteServerCmd: string | undefined
  private readonly _deployer: RemoteDeployer
  private _wslDeployer: WslDeployer | undefined
  private readonly _deployerOptions: { bundleDir?: string; serverVersion?: string } | undefined
  private readonly _getUserDataDir: () => string
  private readonly _ignore: RemoteConnectionIgnoreStore
  private readonly _ownsIgnore: boolean
  private readonly _skipDeployCheck: boolean
  private readonly _bringUpTimeoutRetryDelayMs: number
  private readonly _entries = new Map<string, ConnectionEntry>()
  private readonly _onDidChangeState = this._register(new Emitter<IRemoteConnectionStateChange>())
  readonly onDidChangeState: Event<IRemoteConnectionStateChange> = this._onDidChangeState.event
  private readonly _extensionHostTunnels = new Map<RemoteExtensionHostTunnel, IDisposable>()
  private _disposed = false

  constructor(
    options: RemoteConnectionMainServiceOptions = {},
    @ILoggerService loggerService?: ILoggerService,
  ) {
    super()
    this._logger = createNamedLogger(loggerService, {
      id: 'remoteConnection',
      name: 'Remote Connection',
    })
    this._spawn = options.spawner ?? defaultRemoteSpawner
    this._remoteServerCmd = options.remoteServerCmd
    this._deployer =
      options.deployer ??
      new RemoteDeployer({
        logger: this._logger,
        spawner: this._spawn,
        ...options.deployerOptions,
      })
    this._wslDeployer = options.wslDeployer
    this._deployerOptions = options.deployerOptions
    this._getUserDataDir = options.getUserDataDir ?? (() => '')
    this._ignore =
      options.ignoreStore ??
      new RemoteConnectionIgnoreStore({
        getUserDataDir: this._getUserDataDir,
        logger: this._logger,
      })
    this._ownsIgnore = options.ignoreStore === undefined
    this._skipDeployCheck = options.skipDeployCheck ?? false
    this._bringUpTimeoutRetryDelayMs =
      options.bringUpTimeoutRetryDelayMs ?? BRING_UP_TIMEOUT_RETRY_DELAY_MS
  }

  /** Lazily built — constructing it is only meaningful on Windows with WSL. */
  private _getWslDeployer(): WslDeployer {
    if (!this._wslDeployer) {
      this._wslDeployer = new WslDeployer({
        logger: this._logger,
        spawner: this._spawn,
        ...this._deployerOptions,
      })
    }
    return this._wslDeployer
  }

  /** Test seam — builds/lazily returns the WSL deployer so tests can assert wiring. */
  get wslDeployerForTesting(): WslDeployer {
    return this._getWslDeployer()
  }

  private _validateAuthority(authority: string): void {
    if (isWslAuthority(authority)) {
      wslDistroFromAuthority(authority)
    } else {
      validateAuthority(authority)
    }
  }

  // ------------------------- public surface -------------------------

  async getConnection(authority: string): Promise<IRemoteConnection> {
    authority = normalizeRemoteAuthority(authority)
    try {
      this._validateAuthority(authority)
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err))
    }
    // The persisted pause list is read from disk asynchronously; never dial an
    // ignored authority just because the load has not finished yet.
    await this.whenIgnoredReady()
    const entry = this._entry(authority)
    if (entry.state === 'disposed') {
      throw new Error('remote connection service is disposed')
    }
    if (this.isUserDisconnected(authority)) {
      this._logger.info(
        `[remote:${authority}] implicit getConnection suppressed (user disconnected)`,
      )
      throw new Error(
        `remote connection to '${authority}' was disconnected by user; reconnect explicitly`,
      )
    }
    if (entry.connection) return entry.connection
    if (entry.promise) return entry.promise
    if (entry.state === 'failed') {
      // A subsequent getConnection after a permanent failure starts fresh.
      this._fireState(entry, 'idle')
    }
    return this._startBringUp(entry)
  }

  async connect(authority: string): Promise<IRemoteConnection> {
    authority = normalizeRemoteAuthority(authority)
    await this._ignore.remove(authority)
    const entry = this._entries.get(authority)
    if (entry) {
      entry.userDisconnected = false
      entry.lastFailureKind = undefined
      entry.bringUpFailureCount = 0
    }
    return this.getConnection(authority)
  }

  getState(authority: string): RemoteConnectionState | undefined {
    return this._entries.get(normalizeRemoteAuthority(authority))?.state
  }

  /**
   * Why the last bring-up failed. `undefined` unless the entry is `failed`;
   * cleared by `connect` / `retryConnection` / `closeConnection` so background
   * keep-alive can tell an explicit user retry from an implicit reconnect.
   */
  getFailureKind(authority: string): RemoteFailureKind | undefined {
    return this._entries.get(normalizeRemoteAuthority(authority))?.lastFailureKind
  }

  isUserDisconnected(authority: string): boolean {
    return this.isIgnored(authority)
  }

  isIgnored(authority: string): boolean {
    const normalized = normalizeRemoteAuthority(authority)
    return this._entries.get(normalized)?.userDisconnected === true || this._ignore.has(normalized)
  }

  getIgnoredAuthorities(): readonly string[] {
    return this._ignore.list()
  }

  whenIgnoredReady(): Promise<void> {
    return this._ignore.whenReady()
  }

  async clearIgnoredAuthority(authority: string): Promise<void> {
    await this._ignore.remove(authority)
  }

  get onDidChangeIgnored(): Event<readonly string[]> {
    return this._ignore.onDidChange
  }

  getServiceProxy<T extends object>(authority: string, channelName: string): T {
    authority = normalizeRemoteAuthority(authority)
    this._validateAuthority(authority)
    const entry = this._entry(authority)
    const existing = entry.proxies.get(channelName)
    if (existing) return existing.service as T

    const record: ProxyRecord = {
      channelName,
      channel: undefined as unknown as IChannel,
      service: undefined as unknown as T,
      relays: new Map(),
      boundTo: null,
    }
    const forwardingChannel: IChannel = {
      call: <R>(command: string, arg?: unknown, token?: CancellationToken): Promise<R> => {
        if (this._disposed) {
          return Promise.reject(new Error('remote connection service is disposed'))
        }
        return this.getConnection(entry.authority).then((conn) =>
          conn.getChannel(channelName).call<R>(command, arg, token),
        )
      },
      listen: <R>(event: string, arg?: unknown): Event<R> => {
        if (arg !== undefined) {
          throw new Error(
            `getServiceProxy('${entry.authority}', '${channelName}'): listen('${event}') does not support arguments`,
          )
        }
        let relay = record.relays.get(event)
        if (!relay) {
          relay = new Relay<unknown>()
          record.relays.set(event, relay)
          // A relay created after the record is already bound would otherwise
          // stay severed until the next reconnect rebinds the whole record.
          if (entry.connection && record.boundTo === entry.connection) {
            relay.input = entry.connection.getChannel(channelName).listen(event)
          }
        }
        if (entry.connection && record.boundTo !== entry.connection) {
          this._bindRecord(entry, record)
        }
        return relay.event as Event<R>
      },
    }
    record.channel = forwardingChannel
    record.service = ProxyChannel.toService<T>(forwardingChannel)
    entry.proxies.set(channelName, record)
    return record.service as T
  }

  async retryConnection(authority: string): Promise<void> {
    authority = normalizeRemoteAuthority(authority)
    try {
      await this._ignore.remove(authority)
      const entry = this._entries.get(authority)
      if (!entry) {
        await this.getConnection(authority).catch(() => undefined)
        return
      }
      entry.userDisconnected = false
      entry.lastFailureKind = undefined
      entry.bringUpFailureCount = 0
      this._teardownForRetry(entry)
      this._fireState(entry, 'idle')
      await this.getConnection(authority).catch(() => undefined)
      // After getConnection so a renderer host restart awaits the new bring-up.
      this._closeExtensionHostTunnels(authority)
    } catch {
      // invalid authority or disposed service — nothing to retry
    }
  }

  async openExtensionHostConnection(
    authority: string,
    args: IRemoteExtensionHostStartArgs = {},
  ): Promise<IRemoteExtensionHostTunnel> {
    authority = normalizeRemoteAuthority(authority)
    this._validateAuthority(authority)
    const entry = this._entry(authority)
    if (entry.state === 'disposed') {
      throw new Error('remote connection service is disposed')
    }
    // Management bring-up populates daemonPort/daemonToken and the ssh forward
    // the tunnel reuses. getConnection is idempotent, so an already-up tunnel
    // short-circuits.
    await this.getConnection(authority)

    const reconnectionToken = randomUUID()
    const tunnel = new RemoteExtensionHostTunnel({
      authority,
      connectSocket: async () => {
        if (entry.transport === 'ssh') await this._ensureForward(entry)
        const port = entry.transport === 'ssh' ? entry.forward!.localPort : entry.daemonPort
        return connectNodeSocket(port, '127.0.0.1')
      },
      buildRequest: (isReconnection) => ({
        token: entry.daemonToken,
        connectionType: RemoteConnectionType.ExtensionHost,
        authority: entry.authority,
        reconnectionToken,
        isReconnection,
        ...(isReconnection ? {} : Object.keys(args).length > 0 ? { args } : {}),
      }),
      logger: this._logger,
      label: `extHost:${authority}`,
    })
    const closeSub = tunnel.onDidClose(() => {
      this._extensionHostTunnels.delete(tunnel)
      closeSub.dispose()
    })
    this._extensionHostTunnels.set(tunnel, closeSub)
    try {
      await tunnel.open()
    } catch (err) {
      this._extensionHostTunnels.delete(tunnel)
      closeSub.dispose()
      tunnel.dispose()
      throw err
    }
    return tunnel
  }

  async stopServer(authority: string): Promise<void> {
    authority = normalizeRemoteAuthority(authority)
    await this._ignore.add(authority)
    const entry = this._entries.get(authority)
    if (!entry) return
    entry.userDisconnected = true
    await this._closeEntry(entry, true)
  }

  async closeConnection(authority: string): Promise<void> {
    authority = normalizeRemoteAuthority(authority)
    await this._ignore.add(authority)
    const entry = this._entries.get(authority)
    if (!entry) return
    entry.userDisconnected = true
    await this._closeEntry(entry, false)
  }

  dropSocketForTesting(authority: string): void {
    const entry = this._entries.get(normalizeRemoteAuthority(authority))
    if (!entry) return
    entry.protocol?.getSocket().dispose()
    this._onSocketDisconnected(entry)
  }

  dropExtensionHostSocketForTesting(authority: string): void {
    authority = normalizeRemoteAuthority(authority)
    for (const [tunnel] of this._extensionHostTunnels) {
      if (tunnel.authority === authority) tunnel.dropSocketForTesting()
    }
  }

  async restartRemoteDaemonForTesting(authority: string): Promise<void> {
    authority = normalizeRemoteAuthority(authority)
    await this._ignore.remove(authority)
    const entry = this._entries.get(authority)
    // Only a live connection has a daemon to replace; idle/failed entries are
    // brought up by getConnection/retry instead.
    if (!entry || entry.state !== 'connected') return
    // Leave 'connected' before touching the daemon: its socket close would
    // otherwise start the transparent reconnect loop against the dead endpoint.
    this._fireState(entry, 'reconnecting')
    if (entry.transport === 'direct') {
      const proc = entry.directProcess
      if (proc) {
        // Detach first: _onDirectExited would call _giveUp ('failed') while we
        // are about to spawn the replacement generation. Also free daemon.lock
        // by awaiting the exit before the new daemon starts.
        entry.directSubs?.dispose()
        entry.directSubs = null
        entry.directProcess = null
        proc.kill()
        await this._waitForExit(proc)
        proc.dispose()
      }
    } else {
      const orchestrator = entry.transport === 'wsl' ? this._getWslDeployer() : this._deployer
      const target = entry.transport === 'wsl' ? wslDistroFromAuthority(authority) : authority
      await orchestrator.stopRemoteDaemon(target)
    }
    entry.closedByUser = false
    entry.userDisconnected = false
    entry.daemonGenerationRecoveries = 0
    this._recoverDaemonGeneration(entry, 'the daemon was restarted by the E2E probe')
  }

  private async _waitForExit(proc: ManagedChildProcess): Promise<void> {
    if (proc.exited) return
    const exit = new Promise<void>((resolve) => {
      proc.onDidExit(() => resolve())
    })
    // A wedged kill must not hang the probe forever; the bring-up reports the
    // daemon.lock conflict if the old process really survived.
    await withTimeout(exit, 10_000, 'direct daemon did not exit after kill').catch(() => undefined)
  }

  // ------------------------- bring-up -------------------------

  private _startBringUp(entry: ConnectionEntry): Promise<IRemoteConnection> {
    if (entry.promise) return entry.promise
    entry.closedByUser = false
    entry.reconnectionToken = randomUUID()
    // After getConnection's idle event: keep-alive reads the old kind there to
    // tell an explicit user retry (kind already cleared) from an implicit one.
    entry.lastFailureKind = undefined
    const promise = this._bringUp(entry).finally(() => {
      if (entry.promise === promise) entry.promise = null
    })
    entry.promise = promise
    return promise
  }

  private async _bringUp(entry: ConnectionEntry): Promise<IRemoteConnection> {
    let repaired = false
    let timeoutRetries = 0
    for (;;) {
      try {
        const logMessage = `[remote:${entry.authority}] bring-up via ${entry.transport}`
        if (entry.bringUpFailureCount === 0) this._logger.info(logMessage)
        else this._logger.debug(logMessage)
        const connection =
          entry.transport === 'direct'
            ? await this._bringUpDirect(entry)
            : entry.transport === 'wsl'
              ? await this._bringUpViaWsl(entry)
              : await this._bringUpViaSsh(entry)
        entry.connection = connection
        this._bindProxyRecords(entry)
        entry.lastFailureKind = undefined
        entry.bringUpFailureCount = 0
        this._fireState(entry, 'connected')
        return connection
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const code = (err as Partial<RemoteHandshakeError>).code
        if (
          !repaired &&
          entry.transport !== 'direct' &&
          code === RemoteConnectionErrorCode.VersionMismatch
        ) {
          // The daemon rejected the TCP handshake: a live daemon from an older
          // editor version slipped past the pre-check. Stop it once and re-run
          // bring-up — the second _ensureDaemon sees a not-running/stale daemon
          // and walks the normal repair path.
          repaired = true
          this._logger.info(
            `[remote:${entry.authority}] handshake version mismatch; stopping the remote daemon and re-bringing-up once: ${message}`,
          )
          this._teardownConnection(entry)
          this._teardownDirect(entry)
          const orchestrator = entry.transport === 'wsl' ? this._getWslDeployer() : this._deployer
          const target =
            entry.transport === 'wsl' ? wslDistroFromAuthority(entry.authority) : entry.authority
          await orchestrator.stopRemoteDaemon(target).catch((stopErr: unknown) => {
            this._logger.warn(
              `[remote:${entry.authority}] recovery stop failed: ${
                stopErr instanceof Error ? stopErr.message : String(stopErr)
              }`,
            )
          })
          continue
        }
        if (
          err instanceof RemoteControlTimeoutError &&
          timeoutRetries < MAX_BRING_UP_TIMEOUT_RETRIES
        ) {
          timeoutRetries++
          this._logger.warn(
            `[remote:${entry.authority}] bring-up timed out (${message}); retrying in ` +
              `${this._bringUpTimeoutRetryDelayMs}ms (${timeoutRetries}/${MAX_BRING_UP_TIMEOUT_RETRIES})`,
          )
          this._teardownConnection(entry)
          this._teardownDirect(entry)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, this._bringUpTimeoutRetryDelayMs).unref?.()
          })
          // Closed or disposed while waiting: the entry already left bring-up.
          if (this._disposed || entry.state === 'idle' || entry.state === 'disposed') throw err
          continue
        }
        entry.lastFailureKind = this._failureKindOf(err)
        entry.bringUpFailureCount++
        const logMessage = `[remote:${entry.authority}] bring-up failed: ${message}`
        // First failure stays visible; the rest are a background loop already
        // reported once (and may run forever while the network is down).
        if (entry.bringUpFailureCount === 1) this._logger.error(logMessage)
        else this._logger.debug(`${logMessage} (attempt ${entry.bringUpFailureCount})`)
        this._teardownConnection(entry)
        this._teardownDirect(entry)
        this._fireState(entry, 'failed', message)
        throw err
      }
    }
  }

  private _isDirect(): boolean {
    const cmd = this._remoteServerCmd?.trim()
    return cmd !== undefined && cmd !== ''
  }

  /** direct (e2e/dev override) is global and wins even for `wsl+` authorities. */
  private _transportFor(authority: string): RemoteTransport {
    if (this._isDirect()) return 'direct'
    return isWslAuthority(authority) ? 'wsl' : 'ssh'
  }

  private async _bringUpViaSsh(entry: ConnectionEntry): Promise<RemoteConnection> {
    this._fireState(entry, 'deploying')
    const info = await this._ensureDaemon(entry, this._deployer, entry.authority)
    entry.daemonPort = info.port
    entry.daemonPid = info.pid
    entry.daemonToken = info.token
    this._fireState(entry, 'forwarding')
    await this._ensureForward(entry)
    this._fireState(entry, 'handshaking')
    return this._connectFresh(entry, entry.forward!.localPort)
  }

  private async _bringUpViaWsl(entry: ConnectionEntry): Promise<RemoteConnection> {
    const distro = wslDistroFromAuthority(entry.authority)
    this._fireState(entry, 'deploying')
    const info = await this._ensureDaemon(entry, this._getWslDeployer(), distro)
    entry.daemonPort = info.port
    entry.daemonPid = info.pid
    entry.daemonToken = info.token
    // No forward: the WSL daemon's 127.0.0.1 port is directly reachable from
    // Windows (WSL1 shares the stack, WSL2 forwards localhost). But WSL2 builds
    // the Windows-side relay asynchronously after the Linux socket starts
    // listening — an immediate connect races it into ECONNREFUSED, so poll
    // until the port is reachable before the real handshake connect.
    this._fireState(entry, 'handshaking')
    try {
      await waitForPort(info.port, '127.0.0.1', WSL_RELAY_TIMEOUT_MS)
    } catch {
      throw new Error(
        `WSL daemon port 127.0.0.1:${info.port} not reachable from Windows within ${WSL_RELAY_TIMEOUT_MS}ms (WSL2 localhost forwarding did not come up)`,
      )
    }
    return this._connectFresh(entry, info.port)
  }

  private async _bringUpDirect(entry: ConnectionEntry): Promise<RemoteConnection> {
    this._fireState(entry, 'deploying')
    const { command, args } = this._resolveDirectCommand()
    const dataDir = join(
      this._getUserDataDir(),
      'remote-direct',
      sanitizeAuthority(entry.authority),
    )
    const proc = new ManagedChildProcess(
      this._spawn(command, [...args, 'serve', '--data-dir', dataDir], {
        env: buildChildEnv(process.env),
      }),
      {
        logger: this._logger,
        label: `remote-direct:${entry.authority}`,
        lifecycle: { registry: processLifecycle, owner: APP_OWNER, role: 'remote-direct' },
      },
    )
    entry.directProcess = proc
    const directSubs = new DisposableStore()
    directSubs.add(
      proc.onStderr((chunk) => {
        this._logger.info(`[remote:${entry.authority}] ${decodeDiagnostic(chunk).trim()}`)
      }),
    )
    directSubs.add(proc.onDidExit((exit) => this._onDirectExited(entry, proc, exit)))
    entry.directSubs = directSubs
    const info = await this._waitForDirectInfo(entry, proc)
    entry.daemonPort = info.port
    entry.daemonPid = info.pid
    entry.daemonToken = info.token
    this._fireState(entry, 'handshaking')
    return this._connectFresh(entry, info.port)
  }

  private _resolveDirectCommand(): { command: string; args: readonly string[] } {
    const custom = this._remoteServerCmd!.trim()
    if (custom.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(custom)
      } catch (err) {
        throw new Error(`UNIVERSE_REMOTE_SERVER_CMD is not valid JSON: ${(err as Error).message}`)
      }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error(
          'UNIVERSE_REMOTE_SERVER_CMD JSON form must be a non-empty [command, ...args] array',
        )
      }
      const command = parsed[0]
      if (typeof command !== 'string') {
        throw new Error('UNIVERSE_REMOTE_SERVER_CMD JSON form command must be a string')
      }
      const args = parsed.slice(1).map((a) => {
        if (typeof a !== 'string') {
          throw new Error('UNIVERSE_REMOTE_SERVER_CMD JSON form args must be strings')
        }
        return a
      })
      return { command, args }
    }
    const parts = custom.split(/\s+/)
    return { command: parts[0]!, args: parts.slice(1) }
  }

  private async _ensureDaemon(
    entry: ConnectionEntry,
    orchestrator: IRemoteServerOrchestrator,
    target: string,
  ): Promise<IRemoteDaemonInfo> {
    const authority = entry.authority
    const localHash = this._skipDeployCheck ? undefined : orchestrator.localBundleHash()
    const shortHash = (h: string | undefined): string => (h ?? '').slice(0, 12) || '(none)'
    this._logger.info(`[remote:${authority}] checking remote server`)
    let check = await orchestrator.checkRemoteServer(target)
    if (check.state === 'node-missing') {
      this._logger.info(
        `[remote:${authority}] Node.js not found on remote host; installing a private runtime`,
      )
      this._fireProgress(entry, 'installing-node', 1, 1)
      try {
        await orchestrator.provisionNodeRuntime(target, this._logger)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new RemoteConnectionFailure(
          `Automatic Node.js installation failed (${reason}). Install Node.js 20 or later on the remote machine and reconnect. If Node.js is managed by nvm, make sure it is available in non-interactive SSH sessions (e.g. symlink it into /usr/local/bin or export PATH in ~/.bashrc before the interactivity check).`,
          err instanceof RemoteConnectionFailure ? err.kind : 'unknown',
        )
      }
      this._logger.info(`[remote:${authority}] re-checking after node runtime install`)
      check = await orchestrator.checkRemoteServer(target)
    }
    switch (check.state) {
      case 'running': {
        const protocolMismatch = check.info.protocolVersion !== REMOTE_PROTOCOL_VERSION
        const versionMismatch = check.info.serverVersion !== orchestrator.serverVersion
        const staleHash = localHash !== undefined && check.deployedBundleHash !== localHash
        if (protocolMismatch || versionMismatch || staleHash) {
          const reason = protocolMismatch
            ? `protocol ${check.info.protocolVersion} != local ${REMOTE_PROTOCOL_VERSION}`
            : versionMismatch
              ? `version ${check.info.serverVersion} != local ${orchestrator.serverVersion}`
              : `bundle hash ${shortHash(check.deployedBundleHash)} != local ${shortHash(localHash)}`
          this._logger.info(`[remote:${authority}] daemon ${reason}; redeploying`)
          this._fireProgress(entry, 'stopping-old', 1, 4)
          await orchestrator.stopRemoteDaemon(target)
          this._fireProgress(entry, 'uploading', 2, 4)
          await orchestrator.deployRemoteServer(target, this._logger, (phase) => {
            if (phase === 'installing') this._fireProgress(entry, 'installing', 3, 4)
          })
          this._fireProgress(entry, 'starting-daemon', 4, 4)
          return this._startDaemonWithRecovery(entry, orchestrator, target)
        }
        this._logger.info(`[remote:${authority}] remote server up-to-date (running)`)
        return check.info
      }
      case 'not-running': {
        const staleHash = localHash !== undefined && check.deployedBundleHash !== localHash
        if (staleHash) {
          this._logger.info(
            `[remote:${authority}] deployed bundle hash ${shortHash(check.deployedBundleHash)} != local ${shortHash(localHash)}; redeploying`,
          )
          this._fireProgress(entry, 'uploading', 1, 3)
          await orchestrator.deployRemoteServer(target, this._logger, (phase) => {
            if (phase === 'installing') this._fireProgress(entry, 'installing', 2, 3)
          })
          this._fireProgress(entry, 'starting-daemon', 3, 3)
          return this._startDaemonWithRecovery(entry, orchestrator, target)
        }
        this._fireProgress(entry, 'starting-daemon', 1, 1)
        return this._startDaemonWithRecovery(entry, orchestrator, target)
      }
      case 'stale': {
        const staleHash = localHash !== undefined && check.deployedBundleHash !== localHash
        this._logger.info(
          `[remote:${authority}] stale daemon detected (protocol/version mismatch); stopping it`,
        )
        this._fireProgress(entry, 'stopping-old', 1, staleHash ? 4 : 2)
        await orchestrator.stopRemoteDaemon(target)
        if (staleHash) {
          this._logger.info(
            `[remote:${authority}] deployed bundle hash ${shortHash(check.deployedBundleHash)} != local ${shortHash(localHash)}; redeploying`,
          )
          this._fireProgress(entry, 'uploading', 2, 4)
          await orchestrator.deployRemoteServer(target, this._logger, (phase) => {
            if (phase === 'installing') this._fireProgress(entry, 'installing', 3, 4)
          })
          this._fireProgress(entry, 'starting-daemon', 4, 4)
        } else {
          this._fireProgress(entry, 'starting-daemon', 2, 2)
        }
        return this._startDaemonWithRecovery(entry, orchestrator, target)
      }
      case 'not-deployed': {
        this._logger.info(`[remote:${authority}] not deployed (${check.reason}); deploying`)
        this._fireProgress(entry, 'uploading', 1, 3)
        await orchestrator.deployRemoteServer(target, this._logger, (phase) => {
          if (phase === 'installing') this._fireProgress(entry, 'installing', 2, 3)
        })
        this._fireProgress(entry, 'starting-daemon', 3, 3)
        return this._startDaemonWithRecovery(entry, orchestrator, target)
      }
      case 'node-missing': {
        this._logger.warn(
          `[remote:${authority}] Node.js still missing after private runtime install`,
        )
        throw new RemoteConnectionFailure(
          `Automatic Node.js installation failed: Node.js is still missing on the remote host '${authority}' after installing the private runtime. Install Node.js 20 or later on the remote machine and reconnect. If Node.js is managed by nvm, make sure it is available in non-interactive SSH sessions (e.g. symlink it into /usr/local/bin or export PATH in ~/.bashrc before the interactivity check).`,
          'platform',
        )
      }
      case 'error': {
        const message = `remote check failed for '${authority}': ${check.message}`
        throw check.timedOut
          ? new RemoteControlTimeoutError(message)
          : new RemoteConnectionFailure(message, check.failureKind ?? 'unknown')
      }
    }
  }

  /**
   * Start the daemon, recovering from a live stale daemon that still owns the
   * shared data-dir (daemon.lock + server.json): the server-side start refuses
   * it with a "stale daemon already running" / "already running" error, so stop
   * it once and retry. Non-occupancy failures propagate untouched.
   */
  private async _startDaemonWithRecovery(
    entry: ConnectionEntry,
    orchestrator: IRemoteServerOrchestrator,
    target: string,
  ): Promise<IRemoteDaemonInfo> {
    try {
      return await orchestrator.startRemoteDaemon(target)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!/stale|already running/i.test(message)) throw err
      this._logger.info(
        `[remote:${entry.authority}] start hit a stale/occupied daemon; stopping it and retrying once: ${message}`,
      )
      try {
        await orchestrator.stopRemoteDaemon(target)
      } catch (stopErr) {
        throw new Error(
          `daemon start failed ('${message}') and the recovery stop also failed: ${
            stopErr instanceof Error ? stopErr.message : String(stopErr)
          }`,
        )
      }
      return orchestrator.startRemoteDaemon(target)
    }
  }

  private async _ensureForward(entry: ConnectionEntry): Promise<void> {
    if (entry.forward && !entry.forward.process.exited) return
    const { localPort, process, stderrSub } = await this._deployer.createForward(
      entry.authority,
      entry.daemonPort,
      this._logger,
    )
    const exitSub = process.onDidExit(() => this._onForwardExited(entry, process))
    entry.forward = { localPort, process, exitSub, stderrSub }
  }

  private async _connectFresh(
    entry: ConnectionEntry,
    localPort: number,
  ): Promise<RemoteConnection> {
    const socket = await connectNodeSocket(localPort, '127.0.0.1')
    let residual: Uint8Array
    try {
      residual = (await performClientHandshake(socket, this._request(entry, false))).residual
    } catch (err) {
      socket.dispose()
      throw err
    }
    const protocol = new PersistentProtocol({ socket, initialChunk: residual })
    const client = new ChannelClient(protocol, true, binaryCodec)
    let info: IRemoteEnvironment
    try {
      const handshake = ProxyChannel.toService<IRemoteHandshakeService>(
        client.getChannel(RemoteChannels.Handshake),
      )
      info = await withTimeout(
        handshake.getInfo(),
        HANDSHAKE_TIMEOUT_MS,
        `remote '${entry.authority}' handshake getInfo timed out after ${HANDSHAKE_TIMEOUT_MS}ms`,
      )
      if (info.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
        throw new Error(
          `remote '${entry.authority}' protocol version mismatch: local=${REMOTE_PROTOCOL_VERSION} server=${info.protocolVersion}`,
        )
      }
    } catch (err) {
      client.dispose()
      protocol.dispose()
      socket.dispose()
      throw err
    }
    const protocolSubs = new DisposableStore()
    protocolSubs.add(protocol.onSocketClose(() => this._onSocketDisconnected(entry)))
    protocolSubs.add(protocol.onSocketTimeout(() => this._onSocketDisconnected(entry)))
    entry.protocolSubs = protocolSubs
    entry.protocol = protocol
    entry.socket = socket
    entry.env = info
    this._logger.info(
      `remote '${entry.authority}' connected os=${info.os} arch=${info.arch} node=${info.nodeVersion} serverVersion=${info.serverVersion} caseSensitive=${info.pathCaseSensitive}`,
    )
    return new RemoteConnection(entry.authority, info, client)
  }

  private _request(
    entry: ConnectionEntry,
    isReconnection: boolean,
  ): Omit<IRemoteConnectionRequest, 'type' | 'protocolVersion'> {
    return {
      token: entry.daemonToken,
      connectionType: RemoteConnectionType.Management,
      authority: entry.authority,
      reconnectionToken: entry.reconnectionToken,
      isReconnection,
    }
  }

  private _waitForDirectInfo(
    entry: ConnectionEntry,
    proc: ManagedChildProcess,
  ): Promise<IRemoteDaemonInfo> {
    return new Promise((resolve, reject) => {
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        stdoutSub.dispose()
        exitSub.dispose()
        reject(
          new Error(
            `remote '${entry.authority}' direct daemon did not print its info line within ${DIRECT_INFO_TIMEOUT_MS}ms`,
          ),
        )
      }, DIRECT_INFO_TIMEOUT_MS)
      const stdoutSub = proc.onStdout((chunk) => {
        if (settled) return
        buffer += decoder.write(chunk)
        const info = parseDaemonInfoLine(buffer)
        if (!info) return
        settled = true
        clearTimeout(timer)
        stdoutSub.dispose()
        exitSub.dispose()
        resolve(info)
      })
      const exitSub = proc.onDidExit((exit) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stdoutSub.dispose()
        exitSub.dispose()
        reject(
          new Error(
            `remote '${entry.authority}' direct daemon exited before info (code=${exit.code ?? 'unknown'})`,
          ),
        )
      })
    })
  }

  // ------------------------- reconnection -------------------------

  private _onSocketDisconnected(entry: ConnectionEntry): void {
    if (entry.state !== 'connected') return
    this._fireState(entry, 'reconnecting')
    entry.reconnectAttempt = 0
    entry.reconnectionStart = Date.now()
    entry.nextDaemonProbeAt = 0
    entry.daemonGenerationRecoveries = 0
    this._scheduleReconnect(entry)
  }

  private _scheduleReconnect(entry: ConnectionEntry): void {
    if (entry.reconnectTimer) return
    if (entry.closedByUser || this._disposed) return
    const backoff =
      RECONNECT_BACKOFF_MS[Math.min(entry.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)]!
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null
      if (entry.closedByUser || this._disposed || entry.state !== 'reconnecting') return
      if (Date.now() - entry.reconnectionStart >= ProtocolConstants.ReconnectionGraceTime) {
        this._giveUp(entry, 'reconnection grace time exceeded')
        return
      }
      void this._attemptReconnect(entry)
    }, backoff)
    entry.reconnectTimer.unref?.()
  }

  private async _attemptReconnect(entry: ConnectionEntry): Promise<void> {
    try {
      if (entry.transport === 'ssh') {
        await this._ensureForward(entry)
      }
      if (entry.closedByUser || this._disposed || this.isUserDisconnected(entry.authority)) return
      const localPort = entry.transport === 'ssh' ? entry.forward!.localPort : entry.daemonPort
      const socket = await connectNodeSocket(localPort, '127.0.0.1')
      if (entry.closedByUser || this._disposed || this.isUserDisconnected(entry.authority)) {
        socket.dispose()
        return
      }
      entry.reconnectSocket = socket
      let residual: Uint8Array
      try {
        residual = (await performClientHandshake(socket, this._request(entry, true))).residual
      } catch (err) {
        entry.reconnectSocket = null
        socket.dispose()
        throw err
      }
      if (entry.closedByUser || this._disposed || this.isUserDisconnected(entry.authority)) {
        entry.reconnectSocket = null
        socket.dispose()
        return
      }
      entry.reconnectSocket = null
      const protocol = entry.protocol!
      const oldSocket = entry.socket
      entry.socket = socket
      protocol.beginAcceptReconnection(socket, residual)
      protocol.endAcceptReconnection()
      oldSocket?.dispose()
      entry.reconnectAttempt = 0
      this._fireState(entry, 'connected')
      this._logger.info(`remote '${entry.authority}' reconnected`)
    } catch (err) {
      entry.reconnectSocket = null
      await this._handleReconnectFailure(entry, err)
    }
  }

  /**
   * A failed reconnect means different things depending on what the remote host
   * says. A token rejection is definitive (only another daemon process answers
   * that way), while a refused socket or a closed handshake is ambiguous — it is
   * either transient network loss or a daemon that now listens somewhere else.
   * For the ambiguous case we re-run transport discovery after a short run of
   * failures and compare the advertised daemon identity: same daemon → keep the
   * transparent path (old reconnection token, replay queue); different → rebuild.
   */
  private async _handleReconnectFailure(entry: ConnectionEntry, err: unknown): Promise<void> {
    if (entry.closedByUser || this._disposed || this.isUserDisconnected(entry.authority)) return
    const message = err instanceof Error ? err.message : String(err)
    entry.reconnectAttempt++
    if (this._isPermanentHandshakeError(err)) {
      if (entry.transport === 'direct') {
        // Direct mode owns its daemon process: a token rejection means that
        // process is not the one we spawned (or it already died), and spawning a
        // second one against the same data dir cannot help. Keep the historical
        // give-up semantics; the user can Retry.
        this._giveUp(entry, message, 'protocol')
        return
      }
      this._recoverDaemonGeneration(
        entry,
        `the daemon rejected the reconnection token (${message})`,
      )
      return
    }
    if (entry.transport !== 'direct' && this._shouldProbeDaemon(entry)) {
      entry.nextDaemonProbeAt = Date.now() + RECONNECT_DAEMON_PROBE_INTERVAL_MS
      const generation = await this._probeDaemonGeneration(entry)
      if (entry.closedByUser || this._disposed || this.isUserDisconnected(entry.authority)) return
      if (entry.state !== 'reconnecting') return
      if (generation === 'replaced') {
        this._recoverDaemonGeneration(entry, `the remote daemon was replaced (${message})`)
        return
      }
    }
    this._logger.info(
      `remote '${entry.authority}' reconnect attempt ${entry.reconnectAttempt} failed: ${message}`,
    )
    this._scheduleReconnect(entry)
  }

  private _shouldProbeDaemon(entry: ConnectionEntry): boolean {
    if (entry.state !== 'reconnecting') return false
    if (Date.now() < entry.nextDaemonProbeAt) return false
    return (
      entry.reconnectAttempt >= RECONNECT_DAEMON_PROBE_AFTER_FAILURES ||
      Date.now() - entry.reconnectionStart >= RECONNECT_DAEMON_PROBE_AFTER_MS
    )
  }

  /**
   * Ask the transport's discovery endpoint whether the daemon we cached is still
   * the one running. `error` is deliberately not treated as "replaced": ssh
   * unreachable / wsl wedged is exactly the transient case the transparent
   * reconnect loop exists for. A transport timeout is classified as `error` by
   * `classifyCheckResult`, so it lands here too instead of forcing a redeploy.
   */
  private async _probeDaemonGeneration(
    entry: ConnectionEntry,
  ): Promise<'same' | 'replaced' | 'unknown'> {
    const orchestrator = entry.transport === 'wsl' ? this._getWslDeployer() : this._deployer
    const target =
      entry.transport === 'wsl' ? wslDistroFromAuthority(entry.authority) : entry.authority
    let check: RemoteCheckResult
    try {
      check = await orchestrator.checkRemoteServer(target)
    } catch (err) {
      this._logger.info(
        `[remote:${entry.authority}] daemon probe failed (${
          err instanceof Error ? err.message : String(err)
        }); keeping the transparent reconnect`,
      )
      return 'unknown'
    }
    if (check.state === 'running') {
      const sameDaemon =
        check.info.port === entry.daemonPort &&
        check.info.token === entry.daemonToken &&
        check.info.pid === entry.daemonPid
      this._logger.info(
        sameDaemon
          ? `[remote:${entry.authority}] daemon probe: the cached daemon (pid ${check.info.pid}, port ${check.info.port}) is still the one advertised; keeping the transparent reconnect`
          : `[remote:${entry.authority}] daemon probe: a new daemon generation owns the data dir (pid ${entry.daemonPid}→${check.info.pid}, port ${entry.daemonPort}→${check.info.port})`,
      )
      return sameDaemon ? 'same' : 'replaced'
    }
    if (check.state === 'error') {
      this._logger.info(
        `[remote:${entry.authority}] daemon probe failed (${check.message}); keeping the transparent reconnect`,
      )
      return 'unknown'
    }
    this._logger.info(
      `[remote:${entry.authority}] daemon probe reports '${check.state}'; a fresh bring-up is required`,
    )
    return 'replaced'
  }

  /**
   * The daemon we were attached to is gone for good. Fire the old connection's
   * close (fs stream reads reject, watcher transports respawn and replay their
   * subscriptions, terminals get a synthetic exit), drop the stale protocol and
   * walk a full bring-up: rediscovery picks the new endpoint and
   * `_startBringUp` mints a new reconnection token.
   */
  private _recoverDaemonGeneration(entry: ConnectionEntry, reason: string): void {
    if (entry.closedByUser || this._disposed) return
    if (this.isUserDisconnected(entry.authority)) {
      // The user stopped the connection while a reconnect was in flight; never
      // resurrect it behind their back.
      this._logger.info(
        `[remote:${entry.authority}] daemon replacement detected (${reason}) but the connection was closed by the user; not recovering`,
      )
      return
    }
    if (entry.state !== 'reconnecting') {
      // A user Retry (or another path) already started a bring-up while the probe
      // was in flight; it owns the entry now.
      this._logger.info(
        `[remote:${entry.authority}] daemon replacement detected (${reason}) but the connection already left 'reconnecting' (state '${entry.state}'); not recovering again`,
      )
      return
    }
    if (entry.daemonGenerationRecoveries >= MAX_DAEMON_GENERATION_RECOVERIES) {
      this._giveUp(
        entry,
        `the daemon appears to have been replaced (${reason}) and ${MAX_DAEMON_GENERATION_RECOVERIES} fresh-connection attempts failed`,
      )
      return
    }
    entry.daemonGenerationRecoveries++
    this._logger.info(
      `[remote:${entry.authority}] re-establishing a fresh connection (attempt ${entry.daemonGenerationRecoveries}/${MAX_DAEMON_GENERATION_RECOVERIES}): ${reason}`,
    )
    this._rebuildDaemonGeneration(entry)
  }

  /**
   * Drop the old generation and bring up the new one. Consumers
   * (fs streams, watcher transports, terminals, ext-host tunnels) hold the OLD
   * connection object, so the close must fire before the teardown that disposes
   * it. Extension-host tunnels are closed explicitly (not just via their own
   * reconnect loop) because an old daemon can keep the socket hanging for the
   * 3h grace time; `_startBringUp` installs `entry.promise` synchronously, so a
   * renderer tunnel restart arriving after the close awaits the in-flight
   * bring-up instead of dialing the dead daemon.
   */
  private _rebuildDaemonGeneration(entry: ConnectionEntry): void {
    entry.connection?.fireClose()
    this._teardownConnection(entry)
    const bringUp = this._startBringUp(entry)
    this._closeExtensionHostTunnels(entry.authority)
    void bringUp.catch(() => {
      // _bringUp already reported the failure through onDidChangeState('failed').
    })
  }

  private _isPermanentHandshakeError(err: unknown): boolean {
    const code = (err as Partial<RemoteHandshakeError>).code
    return typeof code === 'string' && PERMANENT_RECONNECT_CODES.has(code)
  }

  private _failureKindOf(err: unknown): RemoteFailureKind {
    if (err instanceof RemoteControlTimeoutError) return 'timeout'
    if (err instanceof RemoteConnectionFailure) return err.kind
    return this._isPermanentHandshakeError(err) ? 'protocol' : 'unknown'
  }

  private _onForwardExited(entry: ConnectionEntry, process: ManagedChildProcess): void {
    if (entry.forward?.process !== process) return
    const forward = entry.forward
    entry.forward = null
    forward.exitSub.dispose()
    forward.stderrSub.dispose()
    forward.process.dispose()
    if (entry.closedByUser || this._disposed) return
    if (entry.state === 'connected') {
      this._logger.info(`[remote:${entry.authority}] ssh forward exited; reconnecting`)
      this._onSocketDisconnected(entry)
    }
  }

  private _onDirectExited(
    entry: ConnectionEntry,
    proc: ManagedChildProcess,
    exit: ManagedExit,
  ): void {
    if (entry.directProcess !== proc) return
    entry.directProcess = null
    entry.directSubs?.dispose()
    entry.directSubs = null
    proc.dispose()
    if (entry.closedByUser || this._disposed) return
    // During bring-up the in-flight connect path surfaces the failure itself.
    if (entry.state === 'deploying' || entry.state === 'handshaking') return
    this._logger.warn(
      `[remote:${entry.authority}] direct daemon exited code=${exit.code ?? 'unknown'}`,
    )
    this._giveUp(entry, `direct daemon exited (code=${exit.code ?? 'unknown'})`)
  }

  private _giveUp(
    entry: ConnectionEntry,
    reason: string,
    kind: RemoteFailureKind = 'unknown',
  ): void {
    if (entry.state === 'failed' || entry.state === 'disposed') return
    this._logger.error(`remote '${entry.authority}' giving up: ${reason}`)
    entry.connection?.fireClose()
    this._teardownConnection(entry)
    // Set before _fireState so state listeners read it synchronously.
    entry.lastFailureKind = kind
    // Ext-host tunnels stay open here: closing them would make the renderer
    // restart the host, whose getConnection silently reconnects a failed entry.
    // retryConnection closes them once the user asks for a new bring-up.
    this._fireState(entry, 'failed', reason)
  }

  // ------------------------- teardown -------------------------

  private _teardownForRetry(entry: ConnectionEntry): void {
    entry.closedByUser = true
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = null
    }
    entry.protocol?.sendDisconnect()
    entry.connection?.fireClose()
    this._teardownConnection(entry)
    this._teardownDirect(entry)
  }

  private async _closeEntry(entry: ConnectionEntry, stopDaemon: boolean): Promise<void> {
    if (entry.state === 'disposed') return
    // Extension-host tunnels keep their own reconnect loop; a user-visible close
    // must dispose them or they keep dialing the dead port for the grace time.
    this._disposeExtensionHostTunnels(entry.authority)
    this._teardownForRetry(entry)
    if (stopDaemon && entry.transport !== 'direct') {
      try {
        if (entry.transport === 'wsl') {
          await this._getWslDeployer().stopRemoteDaemon(wslDistroFromAuthority(entry.authority))
        } else {
          await this._deployer.stopRemoteDaemon(entry.authority)
        }
      } catch (err) {
        this._logger.warn(
          `[remote:${entry.authority}] stop daemon failed: ${(err as Error).message}`,
        )
      }
    }
    entry.closedByUser = false
    entry.lastFailureKind = undefined
    entry.bringUpFailureCount = 0
    this._fireState(entry, 'idle')
  }

  private _disposeExtensionHostTunnels(authority: string): void {
    for (const [tunnel, closeSub] of this._extensionHostTunnels) {
      if (tunnel.authority !== authority) continue
      this._extensionHostTunnels.delete(tunnel)
      closeSub.dispose()
      tunnel.dispose()
    }
  }

  /** Daemon lost: fire each tunnel's onDidClose so consumers rebuild, then dispose. */
  private _closeExtensionHostTunnels(authority: string): void {
    for (const [tunnel, closeSub] of this._extensionHostTunnels) {
      if (tunnel.authority !== authority) continue
      this._extensionHostTunnels.delete(tunnel)
      closeSub.dispose()
      tunnel.closeForConnectionLoss()
    }
  }

  private _teardownConnection(entry: ConnectionEntry): void {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer)
      entry.reconnectTimer = null
    }
    this._unbindProxyRecords(entry)
    entry.reconnectSocket?.dispose()
    entry.reconnectSocket = null
    const connection = entry.connection
    entry.connection = null
    connection?.dispose()
    const protocol = entry.protocol
    entry.protocol = null
    entry.protocolSubs?.dispose()
    entry.protocolSubs = null
    protocol?.dispose()
    entry.socket?.dispose()
    entry.socket = null
    entry.env = null
    this._teardownForward(entry)
  }

  private _teardownForward(entry: ConnectionEntry): void {
    const forward = entry.forward
    entry.forward = null
    if (forward) {
      forward.exitSub.dispose()
      forward.stderrSub.dispose()
      forward.process.dispose()
    }
  }

  private _teardownDirect(entry: ConnectionEntry): void {
    const proc = entry.directProcess
    entry.directProcess = null
    entry.directSubs?.dispose()
    entry.directSubs = null
    proc?.dispose()
  }

  // ------------------------- proxy relay binding -------------------------

  private _bindRecord(entry: ConnectionEntry, record: ProxyRecord): void {
    const connection = entry.connection
    if (!connection || record.boundTo === connection) return
    record.boundTo = connection
    for (const [event, relay] of record.relays) {
      relay.input = connection.getChannel(record.channelName).listen(event)
    }
  }

  private _bindProxyRecords(entry: ConnectionEntry): void {
    for (const record of entry.proxies.values()) {
      this._bindRecord(entry, record)
    }
  }

  private _unbindProxyRecords(entry: ConnectionEntry): void {
    for (const record of entry.proxies.values()) {
      record.boundTo = null
      for (const relay of record.relays.values()) {
        relay.input = Event.None
      }
    }
  }

  private _disposeProxyRelays(entry: ConnectionEntry): void {
    for (const record of entry.proxies.values()) {
      for (const relay of record.relays.values()) {
        relay.dispose()
      }
    }
    entry.proxies.clear()
  }

  // ------------------------- bookkeeping -------------------------

  private _entry(authority: string): ConnectionEntry {
    let entry = this._entries.get(authority)
    if (!entry) {
      entry = {
        authority,
        state: 'idle',
        connection: null,
        protocol: null,
        socket: null,
        protocolSubs: null,
        env: null,
        promise: null,
        forward: null,
        directProcess: null,
        directSubs: null,
        daemonPort: 0,
        daemonPid: 0,
        daemonToken: '',
        reconnectionToken: '',
        transport: this._transportFor(authority),
        reconnectTimer: null,
        reconnectSocket: null,
        reconnectAttempt: 0,
        lastFailureKind: undefined,
        bringUpFailureCount: 0,
        reconnectionStart: 0,
        nextDaemonProbeAt: 0,
        daemonGenerationRecoveries: 0,
        closedByUser: false,
        userDisconnected: false,
        proxies: new Map(),
      }
      this._entries.set(authority, entry)
    }
    return entry
  }

  private _fireState(entry: ConnectionEntry, state: RemoteConnectionState, error?: string): void {
    entry.state = state
    this._onDidChangeState.fire({
      authority: entry.authority,
      state,
      ...(error !== undefined ? { error } : {}),
    })
  }

  private _fireProgress(
    entry: ConnectionEntry,
    stepId: RemoteConnectionProgressStep,
    stepIndex: number,
    stepTotal: number,
  ): void {
    this._onDidChangeState.fire({
      authority: entry.authority,
      state: entry.state,
      progress: { stepId, stepIndex, stepTotal, startedAt: Date.now() },
    })
  }

  override dispose(): void {
    this._disposed = true
    for (const [tunnel, closeSub] of this._extensionHostTunnels) {
      closeSub.dispose()
      tunnel.dispose()
    }
    this._extensionHostTunnels.clear()
    for (const entry of this._entries.values()) {
      entry.closedByUser = true
      entry.state = 'disposed'
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer)
        entry.reconnectTimer = null
      }
      entry.protocol?.sendDisconnect()
      entry.connection?.fireClose()
      this._teardownConnection(entry)
      this._teardownDirect(entry)
      this._disposeProxyRelays(entry)
    }
    this._entries.clear()
    if (this._ownsIgnore) this._ignore.dispose()
    super.dispose()
  }
}
