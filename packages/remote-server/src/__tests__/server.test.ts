/*---------------------------------------------------------------------------------------------
 *  Tests for packages/remote-server/src/server.ts
 *
 *  Drive a full server over an in-memory protocol pair: one ChannelPair hosts the
 *  server (createRemoteServer), the other is the client (ProxyChannel.toService).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ChannelPair,
  Emitter,
  InMemoryMessagePassingProtocol,
  ProxyChannel,
  REMOTE_PROTOCOL_VERSION,
  RemoteChannels,
  URI,
  type IFileSearchService,
  type IFileService,
  type IRemoteHandshakeService,
  type IRemoteWatcherTunnel,
  type ITextSearchMainService,
  type WatcherHostRequest,
  type WatcherHostResponse,
} from '@universe-editor/platform'
import { createRemoteServer } from '../server.js'
import type {
  IRemoteAgentBinaryService,
  IRemoteExtensionManagementService,
  IWatcherTransport,
  WatcherTransportFactory,
} from '@universe-editor/node-services'
import { mkTempDir } from '@universe-editor/temp-root'

const tempRoots: string[] = []

async function makeTempRoot(): Promise<string> {
  const root = mkTempDir('ue-remote-server-')
  tempRoots.push(root)
  return root
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  )
})

function connect(options?: {
  agentBinaryDir?: string
  dataDir?: string
  watcherTransportFactory?: WatcherTransportFactory
}): {
  getClient: <T extends object>(name: string) => T
  dispose: () => void
} {
  const [a, b] = InMemoryMessagePassingProtocol.createPair()
  const serverPair = new ChannelPair(a)
  const clientPair = new ChannelPair(b)
  const serverDisposable = createRemoteServer(serverPair.server, undefined, {
    ...(options?.agentBinaryDir !== undefined ? { agentBinaryDir: options.agentBinaryDir } : {}),
    ...(options?.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(options?.watcherTransportFactory !== undefined
      ? { watcherTransportFactory: options.watcherTransportFactory }
      : {}),
  })
  return {
    getClient: <T extends object>(name: string) =>
      ProxyChannel.toService<T>(clientPair.client.getChannel(name)),
    dispose: () => {
      serverDisposable.dispose()
      serverPair.dispose()
      clientPair.dispose()
      a.disconnect()
      b.disconnect()
    },
  }
}

/**
 * 可控的服务端 watcher transport：在微任务里 ack（或按配置回错误），
 * 测试可随时触发一次子进程退出。
 */
class ControllableTransport implements IWatcherTransport {
  readonly posted: WatcherHostRequest[] = []
  ackError: string | undefined
  private readonly _onMessage = new Emitter<WatcherHostResponse>()
  readonly onMessage = this._onMessage.event
  private readonly _onExit = new Emitter<number | undefined>()
  readonly onExit = this._onExit.event

  post(msg: WatcherHostRequest): void {
    this.posted.push(msg)
    queueMicrotask(() => {
      this._onMessage.fire(
        this.ackError === undefined
          ? { kind: 'ack', seq: msg.seq }
          : { kind: 'ack', seq: msg.seq, error: this.ackError },
      )
    })
  }

  kill(): void {}

  emitExit(code = 1): void {
    this._onExit.fire(code)
  }

  subscribeDirs(): string[] {
    return this.posted.flatMap((m) => (m.kind === 'subscribe' ? [m.dir] : []))
  }
}

function nextAck(tunnel: IRemoteWatcherTunnel, seq: number, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ack for seq ${seq}`)), timeoutMs)
    const sub = tunnel.onMessage((msg: WatcherHostResponse) => {
      if (msg.kind === 'ack' && msg.seq === seq) {
        clearTimeout(timer)
        sub.dispose()
        resolve()
      }
    })
  })
}

function nextAckMessage(
  tunnel: IRemoteWatcherTunnel,
  seq: number,
  timeoutMs = 8000,
): Promise<Extract<WatcherHostResponse, { kind: 'ack' }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ack for seq ${seq}`)), timeoutMs)
    const sub = tunnel.onMessage((msg: WatcherHostResponse) => {
      if (msg.kind === 'ack' && msg.seq === seq) {
        clearTimeout(timer)
        sub.dispose()
        resolve(msg)
      }
    })
  })
}

function nextResync(tunnel: IRemoteWatcherTunnel, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no resync')), timeoutMs)
    const sub = tunnel.onMessage((msg: WatcherHostResponse) => {
      if (msg.kind === 'resync') {
        clearTimeout(timer)
        sub.dispose()
        resolve()
      }
    })
  })
}

describe('createRemoteServer', () => {
  it('handshake returns the protocol version and host platform info', async () => {
    const { getClient, dispose } = connect()
    try {
      const handshake = getClient<IRemoteHandshakeService>(RemoteChannels.Handshake)
      const info = await handshake.getInfo()
      expect(info.protocolVersion).toBe(REMOTE_PROTOCOL_VERSION)
      expect(info.os).toBe(process.platform)
      expect(info.arch).toBe(process.arch)
      expect(info.pathCaseSensitive).toBe(process.platform === 'linux')
    } finally {
      dispose()
    }
  })

  it('registers the agentBinary channel (codex resolve fails fast without download)', async () => {
    const agentBinaryDir = await makeTempRoot()
    const { getClient, dispose } = connect({ agentBinaryDir })
    try {
      const svc = getClient<IRemoteAgentBinaryService>(RemoteChannels.AgentBinary)
      // A download-mode cache miss with allowDownload:false must fail fast — this
      // proves the channel is wired through to a real store without any network.
      await expect(
        svc.resolve('codex', { allowDownload: false, policy: 'pinned' }),
      ).rejects.toThrow(/not downloaded yet/)
      // syncBundled crosses the wire too: nothing was ever downloaded here, so it
      // only records the pin and reports "nothing to do" — no registry round-trip.
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      await expect(svc.syncBundled('codex')).resolves.toEqual({ version: null })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('registers the extensionManagement channel and lists an empty install over the wire', async () => {
    const dataDir = await makeTempRoot()
    const { getClient, dispose } = connect({ dataDir })
    try {
      const svc = getClient<IRemoteExtensionManagementService>(RemoteChannels.ExtensionManagement)
      expect(await svc.listInstalled()).toEqual([])
      expect(await svc.getDisabledIds()).toEqual([])
    } finally {
      dispose()
    }
  })

  it('round-trips write/read/stat/list/listRecursive/delete over fileSystem', async () => {
    const root = await makeTempRoot()
    const { getClient, dispose } = connect()
    const fileService = getClient<IFileService>(RemoteChannels.FileSystem)
    try {
      const dir = URI.file(path.join(root, 'sub'))
      await fileService.createDirectory(dir)

      const file = URI.file(path.join(root, 'sub', 'a.txt'))
      await fileService.writeFile(file, 'hello remote')
      expect(await fileService.readFileText(file)).toBe('hello remote')

      const stat = await fileService.stat(file)
      expect(stat.isFile).toBe(true)
      expect(stat.size).toBe('hello remote'.length)

      const listing = await fileService.list(dir)
      expect(listing.map((e) => e.name).sort()).toEqual(['a.txt'])

      const recursive = await fileService.listRecursive(URI.file(root))
      expect(recursive.length).toBe(1)
      // URIs survive the wire as real instances with the file: scheme.
      expect(recursive[0]!.scheme).toBe('file')
      expect(path.normalize(recursive[0]!.fsPath)).toBe(path.normalize(file.fsPath))

      await fileService.delete(file)
      expect(await fileService.exists(file)).toBe(false)
    } finally {
      dispose()
    }
  })

  it('delete with useTrash throws UNKNOWN (remote host has no trash hook)', async () => {
    const root = await makeTempRoot()
    const filePath = path.join(root, 'x.txt')
    await writeFile(filePath, 'x')

    const { getClient, dispose } = connect()
    const fileService = getClient<IFileService>(RemoteChannels.FileSystem)
    try {
      const err = await fileService.delete(URI.file(filePath), { useTrash: true }).catch((e) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as { code?: string }).code).toBe('UNKNOWN')
      expect(await fileService.exists(URI.file(filePath))).toBe(true)
    } finally {
      dispose()
    }
  })

  it('reports supportsTrash false over the wire so the client can degrade first', async () => {
    const root = await makeTempRoot()
    const filePath = path.join(root, 'x.txt')
    await writeFile(filePath, 'x')

    const { getClient, dispose } = connect()
    const fileService = getClient<IFileService>(RemoteChannels.FileSystem)
    try {
      // This is what lets the Explorer say "permanently delete" instead of
      // promising a recycle bin and then failing the delete outright.
      const caps = await fileService.getCapabilities!(URI.file(filePath))
      expect(caps.supportsTrash).toBe(false)
    } finally {
      dispose()
    }
  })

  it('fileWatcher tunnel acks subscribe and unsubscribe', async () => {
    const root = await makeTempRoot()
    const { getClient, dispose } = connect()
    const tunnel = getClient<IRemoteWatcherTunnel>(RemoteChannels.FileWatcher)
    try {
      const ack0 = nextAck(tunnel, 0)
      await tunnel.post({ kind: 'subscribe', seq: 0, id: 1, dir: root, ignore: [] })
      await ack0

      const ack1 = nextAck(tunnel, 1)
      await tunnel.post({ kind: 'unsubscribe', seq: 1, id: 1 })
      await ack1
    } finally {
      dispose()
    }
  }, 15000)

  it('forwards a server watcher child restart as an explicit resync', async () => {
    const transports: ControllableTransport[] = []
    const watcherTransportFactory: WatcherTransportFactory = () => {
      const t = new ControllableTransport()
      transports.push(t)
      return t
    }
    const { getClient, dispose } = connect({ watcherTransportFactory })
    const tunnel = getClient<IRemoteWatcherTunnel>(RemoteChannels.FileWatcher)
    try {
      const ack0 = nextAck(tunnel, 0)
      await tunnel.post({ kind: 'subscribe', seq: 0, id: 1, dir: '/ws', ignore: [] })
      await ack0
      expect(transports).toHaveLength(1)

      // 子进程崩溃：服务端 client 会在新的子进程上重新武装订阅，
      // 必须通知远端编辑器重扫。
      const resync = nextResync(tunnel)
      transports[0]!.emitExit(1)
      await resync
      expect(transports).toHaveLength(2)
      expect(transports[1]!.subscribeDirs()).toEqual(['/ws'])
    } finally {
      dispose()
    }
  }, 15000)

  it('forwards a genuine subscribe error as an ack, not a resync', async () => {
    const transport = new ControllableTransport()
    transport.ackError = 'ENOENT: missing directory'
    const { getClient, dispose } = connect({ watcherTransportFactory: () => transport })
    const tunnel = getClient<IRemoteWatcherTunnel>(RemoteChannels.FileWatcher)
    try {
      const ack = nextAckMessage(tunnel, 0)
      await tunnel.post({ kind: 'subscribe', seq: 0, id: 1, dir: '/missing', ignore: [] })
      const msg = await ack
      expect(msg.error).toContain('ENOENT')
      // 没有发生退出，真实失败不能被伪装成 resync。
      expect(transport.subscribeDirs()).toEqual(['/missing'])
    } finally {
      dispose()
    }
  }, 15000)

  it('textSearch and fileSearch find real ripgrep hits over the wire', async () => {
    const root = await makeTempRoot()
    await writeFile(path.join(root, 'alpha.ts'), 'const needleToken = 1\n')
    await writeFile(path.join(root, 'beta.txt'), 'needleToken appears here too\n')

    const { getClient, dispose } = connect()
    try {
      const textSearch = getClient<ITextSearchMainService>(RemoteChannels.TextSearch)
      const complete = await textSearch.search({
        sessionId: 'remote-test',
        root: URI.file(root).toJSON(),
        pattern: 'needleToken',
        isRegex: false,
        matchCase: true,
        matchWholeWord: false,
        includes: [],
        excludes: [],
        configurationExcludes: [],
      })
      expect(complete.results.length).toBe(2)
      expect(complete.results.map((r) => URI.revive(r.resource)!.scheme)).toEqual(['file', 'file'])

      const fileSearch = getClient<IFileSearchService>(RemoteChannels.FileSearch)
      const fileResult = await fileSearch.search({ root: URI.file(root), pattern: 'alpha' })
      if (!('results' in fileResult)) throw new Error('expected a scored result')
      expect(fileResult.results.length).toBe(1)
      expect(fileResult.results[0]!.basename).toBe('alpha.ts')

      // 清单形态也过同一条 wire：只回相对路径（远端 server 与 main 共享 node-services）。
      const listing = await fileSearch.search({ root: URI.file(root), pattern: '', matchAll: true })
      if (!('relPaths' in listing)) throw new Error('expected a listing result')
      expect([...listing.relPaths].sort()).toEqual(['alpha.ts', 'beta.txt'])
    } finally {
      dispose()
    }
  }, 20000)
})
