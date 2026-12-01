/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  WatcherHost：管理 watcher 后端，运行在 watcher 工具进程与 remote watcher 子进程里。
 *  Windows 走 Node/libuv 递归后端（windowsFsWatch.ts），避免 parcel win32 原生后端在
 *  unsubscribe 时的 use-after-free；`@parcel/watcher` 只在非 Windows 路径动态导入。
 *  传输层无关：生产接 `process.parentPort`，集成测试接内存端口。
 *--------------------------------------------------------------------------------------------*/

import {
  arePathsEqual,
  normalizePlatform,
  type HostPlatform,
  type WatcherHostRequest,
  type WatcherHostResponse,
} from '@universe-editor/platform'
import {
  createWindowsWatcher,
  type WatcherBackend,
  type WatcherBackendFactory,
  type WatcherBackendSubscription,
} from './windowsFsWatch.js'

/**
 * parcel 在 Windows 的 default 后端会先探测 watchman（每次订阅都可能触发子进程告警）。
 * 显式指定后端跳过探测；Windows 不会走到这里。
 */
type ParcelBackend = 'windows' | 'fs-events' | 'inotify'

function parcelBackendFor(hostPlatform: HostPlatform): ParcelBackend | undefined {
  switch (hostPlatform) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'fs-events'
    case 'linux':
      return 'inotify'
    default:
      return undefined
  }
}

async function createParcelBackend(hostPlatform: HostPlatform): Promise<WatcherBackend> {
  const { default: watcher } = await import('@parcel/watcher')
  const backend = parcelBackendFor(hostPlatform)
  return {
    kind: 'parcel',
    async subscribe(dir, ignore, onEvents, onError) {
      const sub = await watcher.subscribe(
        dir,
        (err, events) => {
          if (err) {
            onError(err)
            return
          }
          onEvents(events.map((event) => ({ path: event.path, type: event.type })))
        },
        backend ? { ignore: [...ignore], backend } : { ignore: [...ignore] },
      )
      return { unsubscribe: () => sub.unsubscribe() }
    },
  }
}

/**
 * 生产环境按 host 平台选择后端。导出以便测试固定 Windows 选择并断言不会导入
 * `@parcel/watcher`。
 */
export async function createDefaultWatcherBackend(
  hostPlatform: HostPlatform = normalizePlatform(process.platform),
): Promise<WatcherBackend> {
  if (hostPlatform === 'win32') return createWindowsWatcher({ platform: hostPlatform })
  return createParcelBackend(hostPlatform)
}

export interface WatcherHostOptions {
  /** 测试用平台覆盖；默认取 `process.platform`。 */
  readonly platform?: HostPlatform
  readonly backendFactory?: WatcherBackendFactory
  /** 每个窗口最多一条 resync，后续信号合并。 */
  readonly resyncThrottleMs?: number
}

const DEFAULT_RESYNC_THROTTLE_MS = 500

interface Incarnation {
  /** 可变守卫：replace/error/close 之后触发回调直接丢弃。 */
  readonly token: { active: boolean }
}

interface SubscriptionEntry {
  readonly dir: string
  readonly ignore: readonly string[]
  readonly sub: WatcherBackendSubscription
  readonly incarnation: Incarnation
}

function sameIgnore(a: readonly string[], b: readonly string[]): boolean {
  // 按去重后的集合比较：['a','b'] 与 ['a','a'] 是两个不同集合。
  const left = new Set(a)
  const right = new Set(b)
  if (left.size !== right.size) return false
  for (const pattern of left) if (!right.has(pattern)) return false
  return true
}

export class WatcherHost {
  private readonly _subs = new Map<number, SubscriptionEntry>()
  // 请求严格按到达顺序处理；dispose 也排进同一队列，保证在途 subscribe 先关闭。
  private _queue: Promise<void> = Promise.resolve()
  private readonly _platform: HostPlatform
  private readonly _backendFactory: WatcherBackendFactory
  private readonly _resyncThrottleMs: number
  private _backendPromise: Promise<WatcherBackend> | null = null
  private _disposed = false
  private _lastResyncAt = 0
  private _resyncCount = 0
  private _resyncTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly _post: (msg: WatcherHostResponse) => void,
    options: WatcherHostOptions = {},
  ) {
    this._platform = options.platform ?? normalizePlatform(process.platform)
    this._backendFactory =
      options.backendFactory ?? (() => createDefaultWatcherBackend(this._platform))
    this._resyncThrottleMs = options.resyncThrottleMs ?? DEFAULT_RESYNC_THROTTLE_MS
  }

  handle(msg: WatcherHostRequest): Promise<void> {
    this._queue = this._queue.then(() => this._process(msg))
    return this._queue
  }

  private async _process(msg: WatcherHostRequest): Promise<void> {
    if (this._disposed) {
      this._post({ kind: 'ack', seq: msg.seq, error: 'watcher host disposed' })
      return
    }
    try {
      switch (msg.kind) {
        case 'subscribe':
          await this._subscribe(msg)
          break
        case 'unsubscribe':
          await this._dropSubscription(msg.id)
          this._post({ kind: 'ack', seq: msg.seq })
          break
      }
    } catch (err) {
      this._post({
        kind: 'ack',
        seq: msg.seq,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      })
    }
  }

  private async _subscribe(msg: Extract<WatcherHostRequest, { kind: 'subscribe' }>): Promise<void> {
    const existing = this._subs.get(msg.id)
    if (existing?.incarnation.token.active) {
      const sameDir = arePathsEqual(existing.dir, msg.dir, this._platform)
      if (sameDir && sameIgnore(existing.ignore, msg.ignore)) {
        this._post({ kind: 'ack', seq: msg.seq })
        return
      }
      if (sameDir && existing.sub.updateIgnore) {
        // Windows 可原地换 exclude，无需重建原生句柄。
        existing.sub.updateIgnore(msg.ignore)
        this._subs.set(msg.id, { ...existing, ignore: [...msg.ignore] })
        this._post({ kind: 'ack', seq: msg.seq })
        return
      }
    }

    await this._dropSubscription(msg.id)
    if (this._disposed) {
      this._post({ kind: 'ack', seq: msg.seq, error: 'watcher host disposed' })
      return
    }

    const backend = await this._getBackend()
    if (this._disposed) {
      this._post({ kind: 'ack', seq: msg.seq, error: 'watcher host disposed' })
      return
    }

    const incarnation: Incarnation = { token: { active: true } }
    const sub = await backend.subscribe(
      msg.dir,
      [...msg.ignore],
      (events) => this._emitEvents(msg.id, incarnation, events),
      (error) => this._onBackendError(msg.id, incarnation, error),
      () => {
        if (incarnation.token.active && !this._disposed) this._signalResync()
      },
    )

    if (this._disposed) {
      incarnation.token.active = false
      await sub.unsubscribe().catch(() => {})
      return
    }
    if (!incarnation.token.active) {
      // 后端在订阅期间已失败；watch-error 已发出，但仍需给 ack 一个终态。
      await sub.unsubscribe().catch(() => {})
      this._post({ kind: 'ack', seq: msg.seq, error: 'watcher backend failed during subscribe' })
      return
    }

    this._subs.set(msg.id, {
      dir: msg.dir,
      ignore: [...msg.ignore],
      sub,
      incarnation,
    })
    this._post({ kind: 'ack', seq: msg.seq })
  }

  private async _getBackend(): Promise<WatcherBackend> {
    if (!this._backendPromise) {
      this._backendPromise = this._backendFactory().then((backend) => {
        console.debug(`[watcher-host] backend=${backend.kind} platform=${this._platform}`)
        return backend
      })
    }
    return this._backendPromise
  }

  private _emitEvents(
    id: number,
    incarnation: Incarnation,
    events: readonly { readonly path: string; readonly type: 'create' | 'update' | 'delete' }[],
  ): void {
    if (!incarnation.token.active || this._disposed) return
    if (this._subs.get(id)?.incarnation !== incarnation) return
    this._post({ kind: 'events', id, events })
  }

  private _onBackendError(id: number, incarnation: Incarnation, error: Error): void {
    if (!incarnation.token.active) return
    incarnation.token.active = false
    if (this._disposed) return
    const entry = this._subs.get(id)
    if (entry?.incarnation === incarnation) this._subs.delete(id)
    console.debug(`[watcher-host] backend failed id=${id} reason=${error.message}`)
    this._post({ kind: 'watch-error', id, error: error.message })
    const sub = entry?.sub
    if (sub) {
      // 关闭排进同一队列，避免与 dispose 无约束并发。
      this._queue = this._queue.then(async () => {
        try {
          await sub.unsubscribe()
        } catch {
          // 清理失败不能阻断后续订阅。
        }
      })
    }
  }

  private async _dropSubscription(id: number): Promise<void> {
    const entry = this._subs.get(id)
    if (!entry) return
    this._subs.delete(id)
    entry.incarnation.token.active = false
    try {
      await entry.sub.unsubscribe()
    } catch (err) {
      console.debug(
        `[watcher-host] unsubscribe failed id=${id} reason=${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * 合并后端 resync 信号：丢事件的风暴只应触发一次回填，尾沿保留。
   */
  private _signalResync(): void {
    if (this._disposed) return
    const now = Date.now()
    const readyAt = this._lastResyncAt + this._resyncThrottleMs
    if (now >= readyAt) {
      this._lastResyncAt = now
      this._emitResync()
      return
    }
    if (this._resyncTimer !== null) return
    this._resyncTimer = setTimeout(() => {
      this._resyncTimer = null
      if (this._disposed) return
      this._lastResyncAt = Date.now()
      this._emitResync()
    }, readyAt - now)
  }

  private _emitResync(): void {
    this._resyncCount++
    console.debug(`[watcher-host] resync count=${this._resyncCount}`)
    this._post({ kind: 'resync' })
  }

  async dispose(): Promise<void> {
    this._disposed = true
    this._queue = this._queue.then(() => this._disposeAll())
    await this._queue
  }

  private async _disposeAll(): Promise<void> {
    if (this._resyncTimer !== null) {
      clearTimeout(this._resyncTimer)
      this._resyncTimer = null
    }
    const entries = Array.from(this._subs.values())
    this._subs.clear()
    for (const entry of entries) entry.incarnation.token.active = false
    // 串行关闭（队列本身已保证顺序），避免原生句柄释放并发。
    for (const entry of entries) {
      try {
        await entry.sub.unsubscribe()
      } catch {
        // 尽力清理
      }
    }
  }
}
