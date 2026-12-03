/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/main/services/remote/remoteConnectionMainService.ts.
 *  Drives the TCP/PersistentProtocol connection state machine against a REAL
 *  in-process fake daemon (platform primitives + a raw net server) and a fake
 *  spawner (direct mode), so the handshake / getInfo / transparent-reconnect /
 *  give-up paths run end-to-end without ssh or a real server process.
 *--------------------------------------------------------------------------------------------*/

import { EventEmitter } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket as NetSocket } from 'node:net'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ChannelServer,
  Emitter,
  PersistentProtocol,
  ProxyChannel,
  REMOTE_PROTOCOL_VERSION,
  RemoteChannels,
  RemoteConnectionErrorCode,
  binaryCodec,
  createChannelFromObject,
  decodeControlJson,
  encodeControlJson,
  readFirstControlFrame,
  writeControlFrame,
  type Event,
  type IChannel,
  type IRemoteConnectionRequest,
  type IRemoteConnectionResponse,
  type IRemoteEnvironment,
} from '@universe-editor/platform'
import { NodeSocket } from '@universe-editor/node-services'
import { RemoteControlTimeoutError, findFreePort, type RemoteDeployPhase } from '../remoteDeploy.js'
import { RemoteConnectionFailure } from '../remoteFailure.js'
import {
  RemoteConnectionMainService,
  type IRemoteConnectionStateChange,
  type RemoteSpawner,
} from '../remoteConnectionMainService.js'
import type { WslDeployer } from '../wslDeploy.js'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'

const ENV: IRemoteEnvironment = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  serverVersion: '0.0.0',
  os: 'linux',
  arch: 'x64',
  nodeVersion: '20.0.0',
  pathCaseSensitive: true,
  homeDir: '/home/u',
  tmpDir: '/tmp',
}

function daemonInfo(port: number, token: string): string {
  return `UNIVERSE_REMOTE_DAEMON_INFO=${JSON.stringify({
    serverVersion: '0.0.0',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    port,
    token,
    pid: 1234,
  })}\n`
}

class FakeDaemon {
  private server: Server | null = null
  private protocol: PersistentProtocol | null = null
  private channelServer: ChannelServer | null = null
  private acceptedToken: string | null = null
  private readonly sockets: NodeSocket[] = []
  private proxyEventEmitter: Emitter<unknown> | null = null

  port = 0
  readonly token = 'test-token'
  readonly env = ENV
  handshakeResponse: ((req: IRemoteConnectionRequest) => IRemoteConnectionResponse) | null = null
  /** Accept a reconnection handshake but never answer it (simulates a wedged peer). */
  hangReconnection = false
  acceptedCount = 0
  closedCount = 0
  /** Reject the next N accepted sockets, as a network blip or a dead listener would. */
  rejectConnects = 0
  rejectedCount = 0
  /** Every decoded control frame, in arrival order. */
  readonly requests: IRemoteConnectionRequest[] = []
  /** Increments per fresh (non-reconnection) connection — distinguishes old vs new connections. */
  connectionGeneration = 0
  /** Set once the current connection's proxy event emitter gains its first listener. */
  proxyEventSubscribed = false

  async start(port = 0): Promise<void> {
    this.server = createServer((socket) => {
      void this._accept(socket)
    })
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve))
    this.port = (this.server!.address() as AddressInfo).port
  }

  private async _accept(raw: NetSocket): Promise<void> {
    if (this.rejectConnects > 0) {
      this.rejectConnects--
      this.rejectedCount++
      raw.destroy()
      return
    }
    const socket = new NodeSocket(raw)
    this.sockets.push(socket)
    this.acceptedCount++
    socket.onClose(() => {
      this.closedCount++
    })
    try {
      const { data, residual } = await readFirstControlFrame(socket, 10_000)
      const req = decodeControlJson<IRemoteConnectionRequest>(data)
      this.requests.push(req)
      const response = this.handshakeResponse?.(req) ?? { type: 'ok' }
      if (this.hangReconnection && req.isReconnection) {
        // Keep the socket open and never write the response — the client's
        // readFirstControlFrame then blocks until its own timeout.
        return
      }
      writeControlFrame(socket, encodeControlJson(response))
      if (response.type !== 'ok') {
        return
      }
      if (req.isReconnection) {
        if (this.protocol && req.reconnectionToken === this.acceptedToken) {
          this.protocol.beginAcceptReconnection(socket, residual)
          this.protocol.endAcceptReconnection()
        }
        return
      }
      // A fresh connection replaces whatever the previous generation left
      // behind; dispose it so its keep-alive timer cannot outlive the test.
      this.channelServer?.dispose()
      this.protocol?.dispose()
      this.acceptedToken = req.reconnectionToken
      this.protocol = new PersistentProtocol({ socket, initialChunk: residual })
      this.channelServer = new ChannelServer(this.protocol, true, binaryCodec)
      this.channelServer.registerChannel(
        RemoteChannels.Handshake,
        ProxyChannel.fromService({ getInfo: async () => this.env }),
      )
      this.channelServer.registerChannel(
        'test',
        createChannelFromObject({ ping: async () => 'pong' }),
      )
      this.connectionGeneration++
      const gen = this.connectionGeneration
      this.proxyEventSubscribed = false
      const proxyEmitter = new Emitter<unknown>({
        onDidAddFirstListener: () => {
          this.proxyEventSubscribed = true
        },
      })
      this.proxyEventEmitter = proxyEmitter
      this.channelServer.registerChannel(
        'proxy',
        ProxyChannel.fromService({
          ping: async () => `pong-${gen}`,
          onEvent: proxyEmitter.event,
        }),
      )
    } catch {
      socket.dispose()
    }
  }

  async close(): Promise<void> {
    this.channelServer?.dispose()
    this.channelServer = null
    this.protocol?.dispose()
    this.protocol = null
    for (const s of this.sockets) s.dispose()
    this.sockets.length = 0
    const server = this.server
    this.server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  fireProxyEvent(payload: unknown): void {
    this.proxyEventEmitter?.fire(payload)
  }
}

class FakeStream extends EventEmitter {
  setEncoding = (): void => undefined
}

class FakeStdin extends EventEmitter {
  destroyed = false
  writable = true
  write(_data: string, _enc: string, cb: (err?: Error | null) => void): boolean {
    cb(null)
    return true
  }
  end(): void {
    // no-op
  }
}

class FakeProc extends EventEmitter {
  readonly stdout = new FakeStream()
  readonly stderr = new FakeStream()
  readonly stdin = new FakeStdin()
  pid = 1234
  killCalls = 0
  kill(): boolean {
    this.killCalls++
    // Mirror a real signal: the child reaps asynchronously, emitting exit.
    queueMicrotask(() => this.emitExit(0))
    return true
  }
  emitStdout(data: string): void {
    this.stdout.emit('data', Buffer.from(data, 'utf8'))
  }
  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal)
  }
}

interface Made {
  svc: RemoteConnectionMainService
  procs: FakeProc[]
  states: IRemoteConnectionStateChange[]
}

function makeDirectService(daemon: FakeDaemon, userDataDir = mkTempDir('ue-remote-conn-')): Made {
  const procs: FakeProc[] = []
  const spawner: RemoteSpawner = (_command, _args, _options) => {
    const proc = new FakeProc()
    procs.push(proc)
    queueMicrotask(() => proc.emitStdout(daemonInfo(daemon.port, daemon.token)))
    return proc as unknown as ChildProcessWithoutNullStreams
  }
  const states: IRemoteConnectionStateChange[] = []
  const svc = new RemoteConnectionMainService(
    {
      spawner,
      remoteServerCmd: JSON.stringify(['node', '/fake/bootstrap.js']),
      getUserDataDir: () => userDataDir,
    },
    undefined,
  )
  svc.onDidChangeState((s) => states.push(s))
  return { svc, procs, states }
}

/** Test seam: the raw forwarding channel behind a built service proxy. */
function rawChannel(svc: RemoteConnectionMainService, authority: string, name: string): IChannel {
  const entry = (svc as unknown as { _entries: Map<string, unknown> })._entries.get(authority) as {
    proxies: Map<string, { channel: IChannel }>
  }
  return entry.proxies.get(name)!.channel
}

const daemons: FakeDaemon[] = []

async function startDaemon(): Promise<FakeDaemon> {
  const daemon = new FakeDaemon()
  await daemon.start()
  daemons.push(daemon)
  return daemon
}

afterEach(async () => {
  for (const d of daemons.splice(0)) {
    await d.close()
  }
})

describe('RemoteConnectionMainService direct mode', () => {
  let made: Made | undefined

  afterEach(() => {
    made?.svc.dispose()
    made = undefined
  })

  it('brings up over TCP, validates getInfo and serves a channel', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const conn = await made.svc.getConnection('host')
    expect(conn.authority).toBe('host')
    expect(conn.env.os).toBe('linux')
    expect(conn.env.pathCaseSensitive).toBe(true)
    expect(made.states.map((s) => s.state)).toEqual(['deploying', 'handshaking', 'connected'])

    const pong = await conn.getChannel('test').call<string>('ping')
    expect(pong).toBe('pong')
    await expect(made.svc.getConnection('host')).resolves.toBe(conn)
  })

  it('reports the last known state synchronously without creating an entry', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    // Unknown authority: no entry, no state event, no process / bring-up.
    expect(made.svc.getState('unknown-host')).toBeUndefined()
    expect(made.svc.isUserDisconnected('unknown-host')).toBe(false)
    expect(made.states).toEqual([])
    expect(made.procs).toHaveLength(0)

    await made.svc.getConnection('host')
    expect(made.svc.getState('host')).toBe('connected')
    expect(made.svc.isUserDisconnected('host')).toBe(false)
    expect(made.states.map((s) => s.state)).toEqual(['deploying', 'handshaking', 'connected'])

    made.svc.dropSocketForTesting('host')
    expect(made.svc.getState('host')).toBe('reconnecting')
  })

  it('fails with a handshake error and can be retried', async () => {
    const daemon = await startDaemon()
    daemon.handshakeResponse = () => ({
      type: 'error',
      code: RemoteConnectionErrorCode.InvalidToken,
      message: 'bad token',
    })
    made = makeDirectService(daemon)

    await expect(made.svc.getConnection('host')).rejects.toThrow(/bad token/)
    expect(made.states.at(-1)?.state).toBe('failed')
    expect(made.states.at(-1)?.error).toContain('bad token')

    daemon.handshakeResponse = null
    await made.svc.retryConnection('host')
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('connected'))
    expect(made.states.some((s) => s.state === 'idle')).toBe(true)
  })

  it('reconnects transparently and replays a call made during the outage', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const conn = await made.svc.getConnection('host')
    expect(made.states.at(-1)?.state).toBe('connected')

    made.svc.dropSocketForTesting('host')
    expect(made.states.at(-1)?.state).toBe('reconnecting')

    const ping = conn.getChannel('test').call<string>('ping')

    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('connected'), {
      timeout: 5000,
    })
    await expect(ping).resolves.toBe('pong')
  })

  it('gives up on unknownReconnectionToken, fires onDidClose and moves to failed', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const conn = await made.svc.getConnection('host')
    let closed = false
    conn.onDidClose(() => {
      closed = true
    })

    daemon.handshakeResponse = (req) =>
      req.isReconnection
        ? {
            type: 'error',
            code: RemoteConnectionErrorCode.UnknownReconnectionToken,
            message: 'nope',
          }
        : { type: 'ok' }

    made.svc.dropSocketForTesting('host')
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('failed'), { timeout: 5000 })
    expect(closed).toBe(true)
    expect(made.states.at(-1)?.error).toContain('nope')
    expect(made.svc.getFailureKind('host')).toBe('protocol')
  })

  it('destroying the service while a reconnect is hung closes the in-flight socket', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    expect(daemon.acceptedCount).toBe(1)

    // A wedged peer accepts the reconnection but never answers the handshake, so
    // the client's readFirstControlFrame blocks holding a live socket.
    daemon.hangReconnection = true
    made.svc.dropSocketForTesting('host')
    expect(made.states.at(-1)?.state).toBe('reconnecting')

    await vi.waitFor(() => expect(daemon.acceptedCount).toBe(2), { timeout: 5000 })

    made.svc.dispose()

    // Both the initial and the in-flight reconnect socket must be observed closed
    // by the daemon — before the fix, dispose() left the reconnect socket open and
    // its 10s handshake timer kept the process alive (blocking app quit).
    await vi.waitFor(() => expect(daemon.closedCount).toBe(2), { timeout: 5000 })
  })

  it('stopServer rejects implicit getConnection without respawning the daemon', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    expect(made.procs).toHaveLength(1)

    await made.svc.stopServer('host')
    expect(made.svc.isUserDisconnected('host')).toBe(true)

    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.procs).toHaveLength(1)
  })

  it('closeConnection rejects implicit getConnection', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    await made.svc.closeConnection('host')
    expect(made.svc.isUserDisconnected('host')).toBe(true)

    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.procs).toHaveLength(1)
  })

  it('closeConnection disposes the extension-host tunnel so it stops reconnecting', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    await made.svc.openExtensionHostConnection('host')
    expect(daemon.acceptedCount).toBe(2)

    await made.svc.closeConnection('host')

    // Both the management and the extension-host sockets must be released; the
    // tunnel's own reconnect loop otherwise outlives the closed connection.
    await vi.waitFor(() => expect(daemon.closedCount).toBe(2), { timeout: 5000 })
  })

  it('closeConnection closes the extension-host tunnel silently (no onDidClose)', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    const tunnel = await made.svc.openExtensionHostConnection('host')
    let closed = false
    tunnel.onDidClose(() => {
      closed = true
    })

    await made.svc.closeConnection('host')
    await vi.waitFor(() => expect(daemon.closedCount).toBe(2), { timeout: 5000 })

    // The user-initiated close must not look like a daemon loss to the renderer,
    // which would otherwise restart the host into a user-stopped connection.
    expect(closed).toBe(false)
  })

  it('restartRemoteDaemonForTesting kills the daemon and notifies the ext-host tunnel', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const conn = await made.svc.getConnection('host')
    let connClosed = false
    conn.onDidClose(() => {
      connClosed = true
    })
    const tunnel = await made.svc.openExtensionHostConnection('host')
    let tunnelClosed = false
    tunnel.onDidClose(() => {
      tunnelClosed = true
    })

    await made.svc.restartRemoteDaemonForTesting('host')

    expect(made.procs).toHaveLength(2)
    expect(connClosed).toBe(true)
    expect(tunnelClosed).toBe(true)
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('connected'), {
      timeout: 5000,
    })
  })

  it('connect clears the user-disconnect guard and brings up again', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    await made.svc.stopServer('host')
    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.svc.isUserDisconnected('host')).toBe(true)

    const conn = await made.svc.connect('host')
    expect(conn.authority).toBe('host')
    expect(made.svc.isUserDisconnected('host')).toBe(false)
    expect(made.procs).toHaveLength(2)

    await expect(made.svc.getConnection('host')).resolves.toBe(conn)
  })

  it('retryConnection clears the user-disconnect guard', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    await made.svc.getConnection('host')
    await made.svc.stopServer('host')
    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.svc.isUserDisconnected('host')).toBe(true)

    await made.svc.retryConnection('host')
    expect(made.svc.isUserDisconnected('host')).toBe(false)
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('connected'), {
      timeout: 5000,
    })
    await expect(made.svc.getConnection('host')).resolves.toBeTruthy()
  })

  it('gives up when the direct daemon process exits, and a retry spawns a new one', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const conn = await made.svc.getConnection('host')
    let closed = false
    conn.onDidClose(() => {
      closed = true
    })
    const tunnel = { authority: 'host', closeForConnectionLoss: vi.fn(), dispose: vi.fn() }
    const tunnels = (made.svc as unknown as { _extensionHostTunnels: Map<unknown, unknown> })
      ._extensionHostTunnels
    tunnels.set(tunnel, { dispose: vi.fn() })

    // Direct mode owns the daemon process; its exit is the documented terminal
    // state (no auto-respawn, unlike a replaced remote daemon over ssh/wsl).
    made.procs[0]!.emitExit(1)
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('failed'), { timeout: 5000 })
    expect(made.states.at(-1)?.error).toContain('direct daemon exited')
    expect(closed).toBe(true)
    // Closing the tunnel on give-up would let a host restart reconnect implicitly.
    expect(tunnel.closeForConnectionLoss).not.toHaveBeenCalled()

    await made.svc.retryConnection('host')
    expect(tunnel.closeForConnectionLoss).toHaveBeenCalledTimes(1)
    expect(tunnels.size).toBe(0)
    await vi.waitFor(() => expect(made!.states.at(-1)?.state).toBe('connected'), {
      timeout: 5000,
    })
    expect(made.procs).toHaveLength(2)
  })
})

interface FakeWsl {
  deployer: WslDeployer
  calls: string[]
}

interface FakeDeployerOptions {
  firstCheck?: 'running' | 'not-deployed' | 'not-running' | 'node-missing' | 'stale'
  secondCheck?: 'running' | 'not-deployed' | 'not-running' | 'node-missing' | 'stale'
  /** Reported for every check after the scripted ones are used up (default: running). */
  fallbackCheck?: 'running' | 'not-deployed' | 'not-running' | 'node-missing' | 'stale'
  /** Dynamic daemon identity — lets a test swap in a restarted daemon generation. */
  generation?: () => { port?: number; token?: string; pid?: number }
  localBundleHash?: string
  deployedBundleHash?: string
  provisionError?: string
  runningProtocolVersion?: number
  startError?: string
}

function makeFakeWslDeployer(daemon: FakeDaemon, opts: FakeDeployerOptions = {}): FakeWsl {
  const calls: string[] = []
  const checks = [
    ...(opts.firstCheck !== undefined ? [opts.firstCheck] : []),
    ...(opts.secondCheck !== undefined ? [opts.secondCheck] : []),
  ]
  let checkIndex = 0
  let startError = opts.startError
  const info = (): unknown => {
    const generation = opts.generation?.() ?? {}
    return {
      serverVersion: '0.0.0',
      protocolVersion: opts.runningProtocolVersion ?? REMOTE_PROTOCOL_VERSION,
      port: generation.port ?? daemon.port,
      token: generation.token ?? daemon.token,
      pid: generation.pid ?? 1,
    }
  }
  const hashField = (): { deployedBundleHash?: string } =>
    opts.deployedBundleHash !== undefined ? { deployedBundleHash: opts.deployedBundleHash } : {}
  const deployer = {
    serverVersion: '0.0.0',
    localBundleHash: () => opts.localBundleHash,
    checkRemoteServer: async (distro: string) => {
      calls.push(`check:${distro}`)
      const next = checkIndex < checks.length ? checks[checkIndex] : opts.fallbackCheck
      checkIndex++
      if (next === 'node-missing') return { state: 'node-missing' }
      if (next === 'not-deployed') return { state: 'not-deployed', reason: 'missing' }
      if (next === 'not-running') return { state: 'not-running', ...hashField() }
      if (next === 'stale') return { state: 'stale', ...hashField() }
      return { state: 'running', info: info(), ...hashField() }
    },
    startRemoteDaemon: async (distro: string) => {
      calls.push(`start:${distro}`)
      if (startError !== undefined) {
        const err = new Error(startError)
        startError = undefined
        throw err
      }
      return info()
    },
    stopRemoteDaemon: async (distro: string) => {
      calls.push(`stop:${distro}`)
    },
    deployRemoteServer: async (
      distro: string,
      _logger?: unknown,
      onPhase?: (phase: RemoteDeployPhase) => void,
    ) => {
      calls.push(`deploy:${distro}`)
      onPhase?.('uploading')
      onPhase?.('installing')
    },
    provisionNodeRuntime: async (distro: string, _logger?: unknown) => {
      calls.push(`provision:${distro}`)
      if (opts.provisionError !== undefined) {
        throw new Error(opts.provisionError)
      }
    },
  } as unknown as WslDeployer
  return { deployer, calls }
}

interface MadeWsl {
  svc: RemoteConnectionMainService
  calls: string[]
  states: IRemoteConnectionStateChange[]
}

function makeWslService(daemon: FakeDaemon, opts: FakeDeployerOptions = {}): MadeWsl {
  const { deployer, calls } = makeFakeWslDeployer(daemon, opts)
  const states: IRemoteConnectionStateChange[] = []
  const svc = new RemoteConnectionMainService(
    { wslDeployer: deployer, getUserDataDir: () => mkTempDir('ue-remote-conn-') },
    undefined,
  )
  svc.onDidChangeState((s) => states.push(s))
  return { svc, calls, states }
}

describe('RemoteConnectionMainService wsl mode', () => {
  let made: MadeWsl | Made | undefined

  afterEach(() => {
    made?.svc.dispose()
    made = undefined
  })

  it('brings up via the wsl deployer without a forwarding phase', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    const conn = await wsl.svc.getConnection('wsl+ubuntu')
    expect(conn.authority).toBe('wsl+ubuntu')
    expect(wsl.states.map((s) => s.state)).toEqual(['deploying', 'handshaking', 'connected'])
    // The orchestrator receives the bare distro, not the authority.
    expect(wsl.calls).toEqual(['check:ubuntu'])

    const pong = await conn.getChannel('test').call<string>('ping')
    expect(pong).toBe('pong')
  })

  it('folds wsl distro case so mixed-case and lowercase share one connection entry', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    const mixed = await wsl.svc.getConnection('wsl+Ubuntu-24.04')
    const lower = await wsl.svc.getConnection('wsl+ubuntu-24.04')

    // Both authorities resolve to the same canonical connection.
    expect(mixed.authority).toBe('wsl+ubuntu-24.04')
    expect(lower).toBe(mixed)
    expect(wsl.calls).toEqual(['check:ubuntu-24.04'])
    // Every state event carries the canonical authority.
    expect(wsl.states.map((s) => s.authority)).toEqual([
      'wsl+ubuntu-24.04',
      'wsl+ubuntu-24.04',
      'wsl+ubuntu-24.04',
    ])
  })

  it('waits out the WSL2 localhost relay: bring-up succeeds when the port opens late', async () => {
    // WSL2 materializes the Windows-side relay asynchronously after the daemon
    // starts listening in the distro — simulate it by reporting a port that only
    // begins to listen a beat after bring-up starts.
    const daemon = new FakeDaemon()
    daemons.push(daemon)
    daemon.port = await findFreePort()
    const wsl = (made = makeWslService(daemon))

    const pending = wsl.svc.getConnection('wsl+ubuntu')
    setTimeout(() => void daemon.start(daemon.port), 300)
    const conn = await pending
    expect(conn.authority).toBe('wsl+ubuntu')
    expect(wsl.states.map((s) => s.state)).toEqual(['deploying', 'handshaking', 'connected'])
  })

  it('deploys then starts when the check reports not-deployed', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, { firstCheck: 'not-deployed' }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
  })

  it('stop → deploy → start when the running daemon reports a stale bundle hash', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'ffffffffffffffff',
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
  })

  it('deploy → start (no stop) when not running with a stale bundle hash', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'ffffffffffffffff',
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
  })

  it('deploy → start when not running and the deployed hash is unknown (no bundle.hash)', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      localBundleHash: 'aaaabbbbccccdddd',
      // deployedBundleHash omitted → undefined, e.g. a partial install left no bundle.hash
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
  })

  it('stop → deploy → start when the running daemon reports an old protocol version', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      runningProtocolVersion: REMOTE_PROTOCOL_VERSION - 1,
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('stop → deploy → start when the check reports a stale daemon and a different hash', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'stale',
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'ffffffffffffffff',
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu', 'deploy:ubuntu', 'start:ubuntu'])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('stop → start (no redeploy) when the stale daemon sits on a current bundle', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'stale',
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'aaaabbbbccccdddd',
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu', 'start:ubuntu'])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('recovers with a stop → start retry when start hits an already-running daemon', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      startError: "failed to start WSL daemon in 'ubuntu': already running (pid 5)",
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'start:ubuntu', 'stop:ubuntu', 'start:ubuntu'])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('recovers with a stop → start retry when a fresh deploy start hits a stale daemon', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-deployed',
      startError:
        "failed to start WSL daemon in 'ubuntu': error: stale daemon already running (pid 5, protocol 5 != 6)",
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual([
      'check:ubuntu',
      'deploy:ubuntu',
      'start:ubuntu',
      'stop:ubuntu',
      'start:ubuntu',
    ])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('propagates a non-stale start failure without a recovery stop', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      startError: "failed to start WSL daemon in 'ubuntu': timed out waiting for server.json",
    }))

    await expect(wsl.svc.getConnection('wsl+ubuntu')).rejects.toThrow(/timed out waiting/)
    expect(wsl.calls).toEqual(['check:ubuntu', 'start:ubuntu'])
    expect(wsl.states.at(-1)?.state).toBe('failed')
  })

  it('self-heals once on a handshake versionMismatch by stopping and re-bringing-up', async () => {
    const daemon = await startDaemon()
    let handshakes = 0
    daemon.handshakeResponse = () => {
      handshakes++
      return handshakes === 1
        ? {
            type: 'error',
            code: RemoteConnectionErrorCode.VersionMismatch,
            message: `protocol version ${REMOTE_PROTOCOL_VERSION} != ${REMOTE_PROTOCOL_VERSION - 1}`,
          }
        : { type: 'ok' }
    }
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      secondCheck: 'not-running',
    }))

    const conn = await wsl.svc.getConnection('wsl+ubuntu')
    expect(conn.authority).toBe('wsl+ubuntu')
    expect(wsl.calls).toEqual([
      'check:ubuntu',
      'start:ubuntu',
      'stop:ubuntu',
      'check:ubuntu',
      'start:ubuntu',
    ])
    expect(wsl.states.at(-1)?.state).toBe('connected')
  })

  it('auto-installs a private node runtime then deploys and connects', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'node-missing',
      secondCheck: 'not-deployed',
    }))
    const conn = await wsl.svc.getConnection('wsl+ubuntu')
    expect(conn.authority).toBe('wsl+ubuntu')
    expect(wsl.calls).toEqual([
      'check:ubuntu',
      'provision:ubuntu',
      'check:ubuntu',
      'deploy:ubuntu',
      'start:ubuntu',
    ])
    expect(wsl.states.at(-1)?.state).toBe('connected')
    const progress = wsl.states.filter((s) => s.progress !== undefined)
    expect(progress.map((s) => s.progress!.stepId)).toEqual([
      'installing-node',
      'uploading',
      'installing',
      'starting-daemon',
    ])
  })

  it('surfaces manual-install guidance when node provisioning fails', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'node-missing',
      provisionError: 'unsupported remote platform',
    }))

    await expect(wsl.svc.getConnection('wsl+ubuntu')).rejects.toThrow(
      /Automatic Node.js installation failed/,
    )
    expect(wsl.states.at(-1)?.state).toBe('failed')
    expect(wsl.states.at(-1)?.error).toContain('Install Node.js 20 or later')
    expect(wsl.calls).toEqual(['check:ubuntu', 'provision:ubuntu'])
  })

  it('gives up without looping when node is still missing after provisioning', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'node-missing',
      secondCheck: 'node-missing',
    }))

    await expect(wsl.svc.getConnection('wsl+ubuntu')).rejects.toThrow(
      /Automatic Node.js installation failed/,
    )
    expect(wsl.states.at(-1)?.state).toBe('failed')
    expect(wsl.calls).toEqual(['check:ubuntu', 'provision:ubuntu', 'check:ubuntu'])
  })

  it('start (no deploy) when not running and the bundle hash matches', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'aaaabbbbccccdddd',
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'start:ubuntu'])
  })

  it('fires granular progress between coarse deploying and handshaking when not-deployed', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, { firstCheck: 'not-deployed' }))

    await wsl.svc.getConnection('wsl+Ubuntu')

    const states = wsl.states
    const progress = states.filter((s) => s.progress !== undefined)
    expect(progress.map((s) => s.progress!.stepId)).toEqual([
      'uploading',
      'installing',
      'starting-daemon',
    ])
    expect(progress.map((s) => [s.progress!.stepIndex, s.progress!.stepTotal])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ])
    expect(progress.every((s) => s.state === 'deploying')).toBe(true)

    const firstIdx = states.indexOf(progress[0]!)
    const lastIdx = states.indexOf(progress[progress.length - 1]!)
    expect(states[firstIdx - 1]!.state).toBe('deploying')
    expect(states[firstIdx - 1]!.progress).toBeUndefined()
    expect(states[lastIdx + 1]!.state).toBe('handshaking')
  })

  it('fires a single starting-daemon progress when not running with a fresh bundle', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      firstCheck: 'not-running',
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'aaaabbbbccccdddd',
    }))

    await wsl.svc.getConnection('wsl+Ubuntu')

    const progress = wsl.states.filter((s) => s.progress !== undefined)
    expect(progress).toHaveLength(1)
    expect(progress[0]!.progress).toMatchObject({
      stepId: 'starting-daemon',
      stepIndex: 1,
      stepTotal: 1,
    })
  })

  it('fires no progress events when the running daemon is up-to-date', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await wsl.svc.getConnection('wsl+Ubuntu')
    expect(wsl.states.filter((s) => s.progress !== undefined)).toHaveLength(0)
  })

  it('fires stopping-old → uploading → installing → starting-daemon when running with a stale bundle', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon, {
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'ffffffffffffffff',
    }))

    await wsl.svc.getConnection('wsl+Ubuntu')

    const progress = wsl.states.filter((s) => s.progress !== undefined)
    expect(progress.map((s) => s.progress!.stepId)).toEqual([
      'stopping-old',
      'uploading',
      'installing',
      'starting-daemon',
    ])
    expect(progress.map((s) => [s.progress!.stepIndex, s.progress!.stepTotal])).toEqual([
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ])
  })

  it('skipDeployCheck keeps the old behavior (no redeploy on a stale hash)', async () => {
    const daemon = await startDaemon()
    const { deployer, calls } = makeFakeWslDeployer(daemon, {
      localBundleHash: 'aaaabbbbccccdddd',
      deployedBundleHash: 'ffffffffffffffff',
    })
    const states: IRemoteConnectionStateChange[] = []
    const svc = new RemoteConnectionMainService(
      {
        wslDeployer: deployer,
        skipDeployCheck: true,
        getUserDataDir: () => mkTempDir('ue-remote-conn-'),
      },
      undefined,
    )
    svc.onDidChangeState((s) => states.push(s))
    made = { svc, calls, states }

    await svc.getConnection('wsl+ubuntu')
    expect(calls).toEqual(['check:ubuntu'])
  })

  it('stopServer stops the daemon in the distro', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await wsl.svc.getConnection('wsl+ubuntu')
    await wsl.svc.stopServer('wsl+ubuntu')
    expect(wsl.calls.at(-1)).toBe('stop:ubuntu')
  })

  it('stopServer blocks implicit getConnection from re-orchestrating the daemon', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await wsl.svc.getConnection('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu'])

    await wsl.svc.stopServer('wsl+ubuntu')
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu'])

    await expect(wsl.svc.getConnection('wsl+ubuntu')).rejects.toThrow(/disconnected by user/)
    expect(wsl.calls).toEqual(['check:ubuntu', 'stop:ubuntu'])
  })

  it('rejects malformed wsl authorities before any orchestration', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await expect(wsl.svc.getConnection('wsl+bad name')).rejects.toThrow(/invalid WSL authority/)
    expect(wsl.calls).toEqual([])
  })

  it('remoteServerCmd (direct/e2e override) wins even for wsl+ authorities', async () => {
    const daemon = await startDaemon()
    const wsl = makeFakeWslDeployer(daemon)
    const procs: FakeProc[] = []
    const spawner: RemoteSpawner = () => {
      const proc = new FakeProc()
      procs.push(proc)
      queueMicrotask(() => proc.emitStdout(daemonInfo(daemon.port, daemon.token)))
      return proc as unknown as ChildProcessWithoutNullStreams
    }
    const states: IRemoteConnectionStateChange[] = []
    const svc = new RemoteConnectionMainService(
      {
        spawner,
        remoteServerCmd: JSON.stringify(['node', '/fake/bootstrap.js']),
        wslDeployer: wsl.deployer,
        getUserDataDir: () => mkTempDir('ue-remote-conn-'),
      },
      undefined,
    )
    svc.onDidChangeState((s) => states.push(s))
    made = { svc, calls: wsl.calls, states }

    await svc.getConnection('wsl+ubuntu')
    expect(states.map((s) => s.state)).toEqual(['deploying', 'handshaking', 'connected'])
    expect(procs).toHaveLength(1)
    expect(wsl.calls).toEqual([])
  })

  it('reconnects transparently by dialing the daemon port directly', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    const conn = await wsl.svc.getConnection('wsl+ubuntu')
    wsl.svc.dropSocketForTesting('wsl+ubuntu')
    expect(wsl.states.at(-1)?.state).toBe('reconnecting')

    const ping = conn.getChannel('test').call<string>('ping')
    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('connected'), { timeout: 5000 })
    await expect(ping).resolves.toBe('pong')
  })

  describe('control-plane timeout retry', () => {
    function makeFlakyCheckService(
      daemon: FakeDaemon,
      failures: readonly Error[],
    ): MadeWsl & { checks: () => number } {
      const { deployer, calls } = makeFakeWslDeployer(daemon)
      const realCheck = deployer.checkRemoteServer.bind(deployer)
      let checks = 0
      deployer.checkRemoteServer = async (distro: string) => {
        const failure = failures[checks++]
        if (failure) throw failure
        return realCheck(distro)
      }
      const states: IRemoteConnectionStateChange[] = []
      const svc = new RemoteConnectionMainService(
        {
          wslDeployer: deployer,
          bringUpTimeoutRetryDelayMs: 0,
          getUserDataDir: () => mkTempDir('ue-remote-conn-'),
        },
        undefined,
      )
      svc.onDidChangeState((s) => states.push(s))
      return { svc, calls, states, checks: () => checks }
    }

    it('re-runs bring-up after control-plane timeouts without reporting failure', async () => {
      const daemon = await startDaemon()
      const timeout = new RemoteControlTimeoutError('ssh check timed out after 30000ms')
      const flaky = makeFlakyCheckService(daemon, [timeout, timeout])
      made = flaky

      await expect(flaky.svc.getConnection('wsl+ubuntu')).resolves.toBeDefined()
      expect(flaky.checks()).toBe(3)
      expect(flaky.states.map((s) => s.state)).not.toContain('failed')
      expect(flaky.states.at(-1)?.state).toBe('connected')
    })

    it('fails once the timeout retries are used up', async () => {
      const daemon = await startDaemon()
      const timeout = new RemoteControlTimeoutError('ssh check timed out after 30000ms')
      const flaky = makeFlakyCheckService(daemon, [timeout, timeout, timeout])
      made = flaky

      await expect(flaky.svc.getConnection('wsl+ubuntu')).rejects.toBe(timeout)
      expect(flaky.checks()).toBe(3)
      expect(flaky.states.at(-1)?.state).toBe('failed')
    })

    it('does not retry a definite (non-timeout) failure', async () => {
      const daemon = await startDaemon()
      const flaky = makeFlakyCheckService(daemon, [new Error('permission denied')])
      made = flaky

      await expect(flaky.svc.getConnection('wsl+ubuntu')).rejects.toThrow('permission denied')
      expect(flaky.checks()).toBe(1)
      expect(flaky.states.at(-1)?.state).toBe('failed')
    })

    it('exposes the failure kind until an explicit retry clears it', async () => {
      const daemon = await startDaemon()
      const auth = new RemoteConnectionFailure('permission denied', 'authentication')
      const flaky = makeFlakyCheckService(daemon, [auth])
      made = flaky

      await expect(flaky.svc.getConnection('wsl+ubuntu')).rejects.toBe(auth)
      expect(flaky.svc.getFailureKind('wsl+ubuntu')).toBe('authentication')

      await flaky.svc.retryConnection('wsl+ubuntu')
      expect(flaky.svc.getFailureKind('wsl+ubuntu')).toBeUndefined()
      await vi.waitFor(() => expect(flaky.states.at(-1)?.state).toBe('connected'), {
        timeout: 5000,
      })
    })

    it('clears the failure kind on close', async () => {
      const daemon = await startDaemon()
      const auth = new RemoteConnectionFailure('permission denied', 'authentication')
      const flaky = makeFlakyCheckService(daemon, [auth])
      made = flaky

      await expect(flaky.svc.getConnection('wsl+ubuntu')).rejects.toBe(auth)
      expect(flaky.svc.getFailureKind('wsl+ubuntu')).toBe('authentication')

      await flaky.svc.closeConnection('wsl+ubuntu')
      expect(flaky.svc.getFailureKind('wsl+ubuntu')).toBeUndefined()
    })
  })

  it('forwards deployerOptions to the internally-built WslDeployer', () => {
    const bundleDir = mkTempDir('ue-deployer-options-')
    try {
      writeFileSync(join(bundleDir, 'bootstrap.js'), '// fake', 'utf8')
      const svc = new RemoteConnectionMainService(
        {
          deployerOptions: { serverVersion: '9.9.9', bundleDir },
          getUserDataDir: () => mkTempDir('ue-remote-conn-'),
        },
        undefined,
      )
      try {
        const wsl = svc.wslDeployerForTesting
        expect(wsl.serverVersion).toBe('9.9.9')
        // bundleDir has no getter; localBundleHash() resolves against it — a
        // non-empty dir must yield a hash rather than fail-open undefined.
        expect(wsl.localBundleHash()).toMatch(/^[0-9a-f]{64}$/)
      } finally {
        svc.dispose()
      }
    } finally {
      removeDirWithRetry(bundleDir)
    }
  })
})

describe('RemoteConnectionMainService daemon generation recovery', () => {
  let made: MadeWsl | undefined

  afterEach(() => {
    made?.svc.dispose()
    made = undefined
  })

  it('closes the extension-host tunnel on a daemon generation change', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))
    await wsl.svc.getConnection('wsl+ubuntu')

    // Inject a tunnel directly: the fake daemon does not model the ExtensionHost
    // connection type, and the recovery path only needs to prove main drives the
    // abnormal-close API (not the silent dispose one).
    let closed = false
    const tunnel = {
      authority: 'wsl+ubuntu',
      closeForConnectionLoss: vi.fn(() => {
        closed = true
      }),
      dispose: vi.fn(),
    }
    const tunnels = (wsl.svc as unknown as { _extensionHostTunnels: Map<unknown, unknown> })
      ._extensionHostTunnels
    tunnels.set(tunnel, { dispose: vi.fn() })

    daemon.handshakeResponse = (req) =>
      req.isReconnection
        ? {
            type: 'error',
            code: RemoteConnectionErrorCode.UnknownReconnectionToken,
            message: 'unknown reconnection token',
          }
        : { type: 'ok' }

    wsl.svc.dropSocketForTesting('wsl+ubuntu')

    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 10_000 })
    // The tunnel is removed before closing, so its own onDidClose cleanup cannot
    // double-dispose; and it must not take the silent user-close path.
    expect(tunnel.dispose).not.toHaveBeenCalled()
    expect(tunnels.size).toBe(0)
    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('connected'), {
      timeout: 10_000,
    })
  }, 20_000)

  it('recovers to a restarted daemon on a new port and rebinds relay proxies', async () => {
    const first = await startDaemon()
    const restarted = await startDaemon()
    const generation = { port: first.port, token: first.token, pid: 11 }
    const wsl = (made = makeWslService(first, { generation: () => generation }))

    const conn = await wsl.svc.getConnection('wsl+ubuntu')
    const proxy = wsl.svc.getServiceProxy<{ ping(): Promise<string>; onEvent: Event<string> }>(
      'wsl+ubuntu',
      'proxy',
    )
    await expect(proxy.ping()).resolves.toBe('pong-1')
    let closed = false
    conn.onDidClose(() => {
      closed = true
    })
    const received: string[] = []
    proxy.onEvent((e) => received.push(e))
    await vi.waitFor(() => expect(first.proxyEventSubscribed).toBe(true), { timeout: 5000 })
    first.fireProxyEvent('before')
    await vi.waitFor(() => expect(received).toEqual(['before']), { timeout: 5000 })

    // The daemon dies; `bootstrap.js start` brings up a new one on a fresh
    // ephemeral port with a fresh token. server.json now advertises the new one.
    await first.close()
    generation.port = restarted.port
    generation.token = restarted.token
    generation.pid = 22

    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('reconnecting'), {
      timeout: 5000,
    })

    // Repeated connect failures trigger the discovery probe, which sees a new
    // generation and walks a full bring-up instead of dialing the dead port.
    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('connected'), {
      timeout: 15_000,
    })
    expect(closed).toBe(true)

    // Relay proxy calls route to the new connection (the restarted fake starts
    // its own generation counter at 1).
    await expect(proxy.ping()).resolves.toBe('pong-1')

    // Event relays were re-subscribed on the new connection.
    await vi.waitFor(() => expect(restarted.proxyEventSubscribed).toBe(true), { timeout: 5000 })
    restarted.fireProxyEvent('after')
    await vi.waitFor(() => expect(received).toEqual(['before', 'after']), { timeout: 5000 })

    expect(wsl.calls).toEqual(['check:ubuntu', 'check:ubuntu', 'check:ubuntu'])
    expect(restarted.requests.filter((r) => !r.isReconnection)).toHaveLength(1)
  }, 30_000)

  it('recovers with a fresh reconnection token when the daemon no longer knows ours', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await wsl.svc.getConnection('wsl+ubuntu')
    const proxy = wsl.svc.getServiceProxy<{ ping(): Promise<string> }>('wsl+ubuntu', 'proxy')
    await expect(proxy.ping()).resolves.toBe('pong-1')

    daemon.handshakeResponse = (req) =>
      req.isReconnection
        ? {
            type: 'error',
            code: RemoteConnectionErrorCode.UnknownReconnectionToken,
            message: 'unknown reconnection token',
          }
        : { type: 'ok' }

    wsl.svc.dropSocketForTesting('wsl+ubuntu')
    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('connected'), { timeout: 10_000 })

    await expect(proxy.ping()).resolves.toBe('pong-2')

    // A token rejection is definitive evidence of another daemon process, so the
    // fresh bring-up happens without waiting for the probe threshold. Exactly two
    // discovery checks: the original bring-up and the recovery bring-up.
    expect(wsl.calls).toEqual(['check:ubuntu', 'check:ubuntu'])

    const freshTokens = daemon.requests
      .filter((r) => !r.isReconnection)
      .map((r) => r.reconnectionToken)
    expect(freshTokens).toHaveLength(2)
    expect(freshTokens[0]).not.toBe(freshTokens[1])
    expect(
      daemon.requests.some((r) => r.isReconnection && r.reconnectionToken === freshTokens[0]),
    ).toBe(true)
  }, 20_000)

  it('never recovers after the user disconnected the connection', async () => {
    const first = await startDaemon()
    const restarted = await startDaemon()
    const generation = { port: first.port, token: first.token, pid: 11 }
    const wsl = (made = makeWslService(first, { generation: () => generation }))

    await wsl.svc.getConnection('wsl+ubuntu')
    await first.close()
    generation.port = restarted.port
    generation.token = restarted.token
    generation.pid = 22

    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('reconnecting'), {
      timeout: 5000,
    })

    await wsl.svc.stopServer('wsl+ubuntu')
    expect(wsl.states.at(-1)?.state).toBe('idle')
    const callsAfterStop = wsl.calls.length

    // No probe, no recovery bring-up, no connection state churn after the stop.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(wsl.states.at(-1)?.state).toBe('idle')
    expect(wsl.calls).toHaveLength(callsAfterStop)
    await expect(wsl.svc.getConnection('wsl+ubuntu')).rejects.toThrow(/disconnected by user/)
  }, 20_000)

  it('keeps the transparent reconnect (and its token) across a single refused attempt', async () => {
    const daemon = await startDaemon()
    const wsl = (made = makeWslService(daemon))

    await wsl.svc.getConnection('wsl+ubuntu')
    const proxy = wsl.svc.getServiceProxy<{ ping(): Promise<string> }>('wsl+ubuntu', 'proxy')
    await expect(proxy.ping()).resolves.toBe('pong-1')

    // One dropped attempt is a blip, not a daemon restart: no discovery probe and
    // the PersistentProtocol re-attaches with the original reconnection token.
    daemon.rejectConnects = 1
    const inFlight = proxy.ping()
    wsl.svc.dropSocketForTesting('wsl+ubuntu')
    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('connected'), { timeout: 10_000 })

    await expect(inFlight).resolves.toBe('pong-1')
    expect(daemon.rejectedCount).toBe(1)
    expect(daemon.connectionGeneration).toBe(1)
    expect(wsl.calls).toEqual(['check:ubuntu'])
    const reconnections = daemon.requests.filter((r) => r.isReconnection)
    expect(reconnections).toHaveLength(1)
    expect(reconnections[0]!.reconnectionToken).toBe(daemon.requests[0]!.reconnectionToken)
  }, 20_000)

  it('lands in failed (user-retryable) when the daemon is gone and cannot be restarted', async () => {
    const first = await startDaemon()
    const generation = { port: first.port, token: first.token, pid: 11 }
    const wsl = (made = makeWslService(first, {
      firstCheck: 'running',
      fallbackCheck: 'not-running',
      startError: "failed to start WSL daemon in 'ubuntu': timed out waiting for server.json",
      generation: () => generation,
    }))

    await wsl.svc.getConnection('wsl+ubuntu')
    await first.close()

    await vi.waitFor(() => expect(wsl.states.at(-1)?.state).toBe('failed'), { timeout: 15_000 })
    expect(wsl.states.at(-1)?.error).toContain('timed out waiting')
    // initial check → probe → recovery check → start (which fails)
    expect(wsl.calls).toEqual(['check:ubuntu', 'check:ubuntu', 'check:ubuntu', 'start:ubuntu'])
    // It reports the failure once and stops; Retry is the user's move.
    expect(wsl.states.filter((s) => s.state === 'failed')).toHaveLength(1)
  }, 30_000)
})

describe('RemoteConnectionMainService getServiceProxy', () => {
  let made: Made | undefined

  afterEach(() => {
    made?.svc.dispose()
    made = undefined
  })

  it('keeps one proxy alive across stopServer + reconnect and routes to the new connection', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const proxy = made.svc.getServiceProxy<{ ping(): Promise<string> }>('host', 'proxy')
    await made.svc.connect('host')
    await expect(proxy.ping()).resolves.toBe('pong-1')

    await made.svc.stopServer('host')
    await expect(proxy.ping()).rejects.toThrow(/disconnected by user/)

    await made.svc.connect('host')
    await expect(proxy.ping()).resolves.toBe('pong-2')
  })

  it('delivers events through the same subscription across stopServer + reconnect', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const proxy = made.svc.getServiceProxy<{ onEvent: Event<string> }>('host', 'proxy')
    const received: string[] = []
    proxy.onEvent((e) => received.push(e))

    await made.svc.connect('host')
    await vi.waitFor(() => expect(daemon.proxyEventSubscribed).toBe(true), { timeout: 5000 })
    daemon.fireProxyEvent('a')
    await vi.waitFor(() => expect(received).toEqual(['a']), { timeout: 5000 })

    await made.svc.stopServer('host')
    await made.svc.connect('host')
    await vi.waitFor(() => expect(daemon.proxyEventSubscribed).toBe(true), { timeout: 5000 })
    daemon.fireProxyEvent('b')
    await vi.waitFor(() => expect(received).toEqual(['a', 'b']), { timeout: 5000 })
  })

  it('self-heals after a permanent failure: the same proxy triggers a fresh bring-up', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    daemon.handshakeResponse = () => ({
      type: 'error',
      code: RemoteConnectionErrorCode.InvalidToken,
      message: 'bad token',
    })
    const proxy = made.svc.getServiceProxy<{ ping(): Promise<string> }>('host', 'proxy')
    await expect(proxy.ping()).rejects.toThrow(/bad token/)
    expect(made.states.at(-1)?.state).toBe('failed')

    daemon.handshakeResponse = null
    await expect(proxy.ping()).resolves.toBe('pong-1')
  })

  it('binds an event first subscribed after the record is already bound', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)

    const proxy = made.svc.getServiceProxy<{ ping(): Promise<string>; onEvent: Event<string> }>(
      'host',
      'proxy',
    )
    await made.svc.connect('host')
    await expect(proxy.ping()).resolves.toBe('pong-1')

    const received: string[] = []
    proxy.onEvent((e) => received.push(e))
    await vi.waitFor(() => expect(daemon.proxyEventSubscribed).toBe(true), { timeout: 5000 })
    daemon.fireProxyEvent('late')
    await vi.waitFor(() => expect(received).toEqual(['late']), { timeout: 5000 })
  })

  it('rejects listen with a non-undefined arg and rejects calls after dispose', async () => {
    const daemon = await startDaemon()
    made = makeDirectService(daemon)
    await made.svc.connect('host')

    const proxy = made.svc.getServiceProxy<{ ping(): Promise<string> }>('host', 'proxy')
    await expect(proxy.ping()).resolves.toBe('pong-1')

    const raw = rawChannel(made.svc, 'host', 'proxy')
    expect(() => raw.listen('onEvent', 'arg')).toThrow(/does not support arguments/)

    made.svc.dispose()
    await expect(proxy.ping()).rejects.toThrow(/disposed/)
  })
})

describe('RemoteConnectionMainService persisted pause', () => {
  let made: Made | undefined

  afterEach(() => {
    made?.svc.dispose()
    made = undefined
  })

  function ignoredFile(dir: string): string {
    return join(dir, 'remote', 'ignoredAuthorities.json')
  }

  function seedIgnored(dir: string, authorities: readonly string[]): void {
    mkdirSync(join(dir, 'remote'), { recursive: true })
    writeFileSync(ignoredFile(dir), JSON.stringify({ version: 1, authorities }), 'utf8')
  }

  function persistedAuthorities(dir: string): readonly string[] {
    return JSON.parse(readFileSync(ignoredFile(dir), 'utf8')).authorities
  }

  it('persists closeConnection across a restart and suppresses the next dial', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    made = makeDirectService(daemon, dir)

    await made.svc.getConnection('host')
    await made.svc.closeConnection('host')
    expect(persistedAuthorities(dir)).toEqual(['host'])

    made.svc.dispose()
    made = makeDirectService(daemon, dir)
    await made.svc.whenIgnoredReady()

    expect(made.svc.isIgnored('host')).toBe(true)
    expect(made.svc.isUserDisconnected('host')).toBe(true)
    expect(made.svc.getIgnoredAuthorities()).toEqual(['host'])
    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.procs).toHaveLength(0)
  })

  it('does not dial a persisted host before the pause list finishes loading', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    seedIgnored(dir, ['host'])
    made = makeDirectService(daemon, dir)

    // No explicit whenIgnoredReady(): getConnection itself must wait.
    await expect(made.svc.getConnection('host')).rejects.toThrow(/disconnected by user/)
    expect(made.procs).toHaveLength(0)
  })

  it('records closeConnection and stopServer even when no entry exists', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    made = makeDirectService(daemon, dir)

    await made.svc.closeConnection('closed-only')
    await made.svc.stopServer('stopped-only')

    expect(made.svc.getIgnoredAuthorities()).toEqual(['closed-only', 'stopped-only'])
    expect(persistedAuthorities(dir)).toEqual(['closed-only', 'stopped-only'])
    expect(made.procs).toHaveLength(0)
  })

  it('connect clears the persisted pause and dials', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    made = makeDirectService(daemon, dir)

    await made.svc.closeConnection('host')
    expect(made.svc.isIgnored('host')).toBe(true)

    await made.svc.connect('host')
    expect(made.svc.isIgnored('host')).toBe(false)
    expect(made.svc.getIgnoredAuthorities()).toEqual([])
    expect(persistedAuthorities(dir)).toEqual([])
    expect(made.procs).toHaveLength(1)
  })

  it('retryConnection clears the persisted pause even without an entry', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    seedIgnored(dir, ['host'])
    made = makeDirectService(daemon, dir)
    await made.svc.whenIgnoredReady()

    await made.svc.retryConnection('host')
    expect(made.svc.isIgnored('host')).toBe(false)
    expect(made.procs).toHaveLength(1)
  })

  it('a failed resume leaves the pause cleared so the row can be closed again', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    seedIgnored(dir, ['host'])
    daemon.handshakeResponse = () => ({
      type: 'error',
      code: RemoteConnectionErrorCode.InvalidToken,
      message: 'bad token',
    })
    made = makeDirectService(daemon, dir)
    await made.svc.whenIgnoredReady()

    await expect(made.svc.connect('host')).rejects.toThrow(/bad token/)
    expect(made.svc.isIgnored('host')).toBe(false)
  })

  it('restartRemoteDaemonForTesting clears the pause so E2E recovery can dial', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    made = makeDirectService(daemon, dir)

    await made.svc.closeConnection('host')
    await made.svc.restartRemoteDaemonForTesting('host')

    expect(made.svc.isIgnored('host')).toBe(false)
  })

  it('fires onDidChangeIgnored with the full snapshot only when the set changes', async () => {
    const daemon = await startDaemon()
    const dir = mkTempDir('ue-remote-ignore-')
    made = makeDirectService(daemon, dir)
    const events: (readonly string[])[] = []
    made.svc.onDidChangeIgnored((list) => events.push(list))

    await made.svc.closeConnection('a')
    await made.svc.closeConnection('b')
    await made.svc.closeConnection('a')
    await made.svc.clearIgnoredAuthority('a')

    expect(events).toEqual([['a'], ['a', 'b'], ['b']])
    expect(made.procs).toHaveLength(0)
  })
})
