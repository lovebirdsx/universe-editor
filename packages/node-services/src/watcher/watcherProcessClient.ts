/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  WatcherProcessClient — app-singleton owner of the watcher utility process.
 *  Per-window FileWatcherMainService instances register their desired
 *  subscription here (one id each); this client lazily spawns the process,
 *  matches request acks, fans events back out by id, and — the whole point —
 *  restarts the process and replays every desired subscription when the native
 *  watcher crashes, so a watcher.node fault never takes the main process down.
 *
 *  host 异常退出只是暂时中断，不是订阅失败：等待者跨越 300ms 重启保持 pending，
 *  直到重放 ack 才结算；真实 ack 错误（ENOENT 等）才是永久失败，会移除对应
 *  desired，避免崩溃重放把它当成幽灵订阅复活。
 *
 *  Restart storms are fused: more than MAX_RESTARTS exits within
 *  RESTART_WINDOW_MS marks the client broken; watching then degrades to the
 *  existing "watch failed → no auto-refresh" behaviour instead of looping.
 *
 *  Electron-free by design (the utilityProcess transport is injected) so node
 *  unit tests can drive it with an in-memory transport.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  createNamedLogger,
  DeferredPromise,
  Emitter,
  ILoggerService,
  type Event,
  type IDisposable,
  type ILogger,
  type WatcherErrorResponse,
  type WatcherEventsResponse,
  type WatcherHostRequest,
  type WatcherHostResponse,
} from '@universe-editor/platform'

/** Transport to one live watcher host process. Recreated on every (re)start. */
export interface IWatcherTransport {
  post(msg: WatcherHostRequest): void
  readonly onMessage: Event<WatcherHostResponse>
  /** Fires once when the host process exits, crashed or not. */
  readonly onExit: Event<number | undefined>
  kill(): void
}

export type WatcherTransportFactory = () => IWatcherTransport

export interface WatcherProcessClientOptions {
  /**
   * Where `allocateId()` draws from. Clients that share one server-side watcher
   * (every remote client on a connection tunnels into the same host) must use
   * the same process-wide sequence; their private counters would both start at
   * 1, so the second subscriber would silently replace the first.
   */
  readonly allocateId?: () => number
}

const RESTART_DELAY_MS = 300
const RESTART_WINDOW_MS = 60_000
const MAX_RESTARTS = 3
const BROKEN_MESSAGE = 'watcher host is broken (crash loop); watching disabled'

/** 一个窗口想要的订阅；`version` 区分同一 id 的替换。 */
interface DesiredSubscription {
  readonly dir: string
  readonly ignore: readonly string[]
  readonly version: number
  /** 该版本的 watch() 调用者；ack 后置 null。 */
  waiter: DeferredPromise<void> | null
}

interface PendingRequest {
  readonly kind: 'subscribe' | 'unsubscribe'
  readonly id: number
  /** subscribe 携带的 desired 版本；unsubscribe 为 0。 */
  readonly version: number
  /** 请求发出时的 transport 化身。 */
  readonly generation: number
  /** 调用者可见的 promise（subscribe 即 desired 条目的 waiter）。 */
  readonly waiter: DeferredPromise<void> | null
  /** 供重启重放循环等待 ack 的内部完成信号。 */
  readonly settled: DeferredPromise<void>
}

export const IWatcherProcessService = createDecorator<WatcherProcessClient>('watcherProcess')

export class WatcherProcessClient implements IDisposable {
  declare readonly _serviceBrand: undefined

  private readonly _logger: ILogger
  private readonly _ownsLogger: boolean

  private readonly _onFileEvents = new Emitter<WatcherEventsResponse>()
  readonly onFileEvents: Event<WatcherEventsResponse> = this._onFileEvents.event

  private readonly _onWatchError = new Emitter<WatcherErrorResponse>()
  readonly onWatchError: Event<WatcherErrorResponse> = this._onWatchError.event

  /** 崩溃重启重放完成、或 host 发出 resync 时触发。 */
  private readonly _onDidRestart = new Emitter<void>()
  readonly onDidRestart: Event<void> = this._onDidRestart.event

  private readonly _desired = new Map<number, DesiredSubscription>()
  private readonly _pending = new Map<number, PendingRequest>()
  /** 当前 transport 化身各 id 已发出的最高 subscribe 版本。 */
  private readonly _sent = new Map<number, number>()
  private _transport: IWatcherTransport | null = null
  private _transportDisposables: IDisposable[] = []
  private _restartTimer: NodeJS.Timeout | null = null
  private _restartTimes: number[] = []
  private _seq = 0
  private _version = 0
  /** 每次 host 退出自增，用于丢弃死 transport 的迟到 ack/消息。 */
  private _generation = 0
  private _idCounter = 1
  private readonly _allocateId: (() => number) | undefined
  private _broken = false
  private _disposed = false

  constructor(
    private readonly _createTransport: WatcherTransportFactory,
    @ILoggerService loggerService?: ILoggerService,
    options?: WatcherProcessClientOptions,
  ) {
    this._allocateId = options?.allocateId
    // Only the no-service fallback (NullLogger) is owned by this client; a
    // logger from ILoggerService is cached/owned by the service.
    this._ownsLogger = loggerService === undefined
    this._logger = createNamedLogger(loggerService, { id: 'fileWatcher', name: 'File Watcher' })
  }

  /** One stable id per FileWatcherMainService instance. */
  allocateId(): number {
    return this._allocateId ? this._allocateId() : this._idCounter++
  }

  async watch(id: number, dir: string, ignore: readonly string[]): Promise<void> {
    if (this._disposed) throw new Error('watcher client disposed')
    if (this._broken) throw new Error(BROKEN_MESSAGE)

    const existing = this._desired.get(id)
    if (existing && existing.dir === dir && sameIgnore(existing.ignore, ignore)) {
      if (this._transport !== null && this._sent.get(id) === existing.version) {
        return existing.waiter ? existing.waiter.p : undefined
      }
      // 意图没变但 subscribe 尚未落到当前 host（重启间隙/首个请求）：复用条目，
      // 由协调循环在重放 ack 时结算这个等待者。
      const waiter = (existing.waiter ??= new DeferredPromise<void>())
      this._reconcile()
      return waiter.p
    }

    // 同一 id 的新意图：旧调用者按 no-op 结束，避免它的 catch 去 unwatch 承载
    // 新订阅的那个 id。
    existing?.waiter?.complete()
    const waiter = new DeferredPromise<void>()
    const entry: DesiredSubscription = {
      dir,
      ignore: [...ignore],
      version: ++this._version,
      waiter,
    }
    this._desired.set(id, entry)
    this._reconcile()
    return waiter.p
  }

  async unwatch(id: number): Promise<void> {
    const entry = this._desired.get(id)
    this._desired.delete(id)
    this._sent.delete(id)
    entry?.waiter?.complete()
    if (this._desired.size === 0) this._cancelRestart()
    if (this._disposed || this._broken) return
    if (this._transport === null) return
    return this._requestUnsubscribe(id)
  }

  private _nextSeq(): number {
    return this._seq++
  }

  /**
   * 唯一的协调循环：把当前 transport 收敛到 `_desired`。调用方只改意图并重跑
   * 它；重放、重启期间的新 watch、替换、崩溃后重新武装都走这条路。
   */
  private _reconcile(): void {
    if (this._disposed || this._broken) return
    if (this._transport === null) {
      // 待重启由定时器负责下一次 spawn；新 watch 必须等它，不能抢跑出第二个
      // transport（否则其流量会被重放立刻覆盖）。
      if (this._restartTimer !== null || this._desired.size === 0) return
      try {
        this._ensureTransport()
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        this._logger.error('watcher host failed to start', error)
        for (const id of this._desired.keys()) {
          this._onWatchError.fire({ kind: 'watch-error', id, error: error.message })
        }
        this._rejectDesiredWaiters(error)
        this._desired.clear()
        this._sent.clear()
        return
      }
    }
    const transport = this._transport
    const generation = this._generation
    if (transport === null) return
    for (const [id, entry] of [...this._desired]) {
      if (this._transport !== transport || generation !== this._generation) break
      if (this._desired.get(id) !== entry || this._sent.get(id) === entry.version) continue
      this._postSubscribe(id, entry, transport)
    }
  }

  private _postSubscribe(
    id: number,
    entry: DesiredSubscription,
    transport: IWatcherTransport,
  ): void {
    const seq = this._nextSeq()
    this._sent.set(id, entry.version)
    const waiter = (entry.waiter ??= new DeferredPromise<void>())
    // 重放可能没有外部等待者，内部也须消费失败；原 promise 仍向调用方拒绝。
    void waiter.p.catch(() => {})
    this._pending.set(seq, {
      kind: 'subscribe',
      id,
      version: entry.version,
      generation: this._generation,
      waiter,
      settled: new DeferredPromise<void>(),
    })
    this._post(transport, { kind: 'subscribe', seq, id, dir: entry.dir, ignore: entry.ignore })
  }

  private _requestUnsubscribe(id: number): Promise<void> {
    const transport = this._transport
    if (transport === null) return Promise.resolve()
    const seq = this._nextSeq()
    const waiter = new DeferredPromise<void>()
    this._pending.set(seq, {
      kind: 'unsubscribe',
      id,
      version: 0,
      generation: this._generation,
      waiter,
      settled: new DeferredPromise<void>(),
    })
    this._post(transport, { kind: 'unsubscribe', seq, id })
    return waiter.p
  }

  private _post(transport: IWatcherTransport, msg: WatcherHostRequest): void {
    const generation = this._generation
    try {
      transport.post(msg)
    } catch (err) {
      this._logger.warn('watcher host transport failed', err)
      this._onHostExit(transport, generation, undefined)
      transport.kill()
    }
  }

  private _ensureTransport(): IWatcherTransport {
    if (this._transport) return this._transport
    const transport = this._createTransport()
    this._transport = transport
    const generation = this._generation
    this._transportDisposables.push(
      transport.onMessage((msg) => this._onHostMessage(transport, generation, msg)),
      transport.onExit((code) => this._onHostExit(transport, generation, code)),
    )
    return transport
  }

  private _onHostMessage(
    transport: IWatcherTransport,
    generation: number,
    msg: WatcherHostResponse,
  ): void {
    if (this._disposed || this._transport !== transport || this._generation !== generation) return
    switch (msg.kind) {
      case 'ack':
        this._onAck(msg.seq, msg.error)
        break
      case 'events':
        // 已被本窗口放弃的 id 不再投递事件。
        if (this._desired.has(msg.id)) this._onFileEvents.fire(msg)
        break
      case 'watch-error':
        this._sent.delete(msg.id)
        this._onWatchError.fire(msg)
        break
      case 'resync':
        // 后端重新武装/内核缓冲溢出：现有消费者本就把 onDidRestart 当作
        // 「事件可能缺失，请重扫」。
        this._onDidRestart.fire()
        break
    }
  }

  private _onAck(seq: number, error: string | undefined): void {
    const rec = this._pending.get(seq)
    if (!rec) return
    this._pending.delete(seq)
    if (rec.generation !== this._generation) return
    rec.settled.complete()

    if (rec.kind === 'unsubscribe') {
      if (error !== undefined) rec.waiter?.error(new Error(error))
      else rec.waiter?.complete()
      return
    }

    const entry = this._desired.get(rec.id)
    if (!entry || entry.version !== rec.version) {
      // 已被替换/移除版本的 ack：不触碰当前意图。
      return
    }
    if (error !== undefined) {
      // 真实订阅失败（如 ENOENT/ENOTDIR）：结算调用者并移除该版本，
      // 崩溃重放就不会把它当幽灵订阅复活。
      this._desired.delete(rec.id)
      this._sent.delete(rec.id)
      this._logger.warn(`watch failed ${entry.dir}`, error)
      this._onWatchError.fire({ kind: 'watch-error', id: rec.id, error })
      rec.waiter?.error(new Error(error))
      return
    }
    rec.waiter?.complete()
    if (entry.waiter === rec.waiter) entry.waiter = null
  }

  private _onHostExit(
    transport: IWatcherTransport,
    generation: number,
    code: number | undefined,
  ): void {
    // 已被替换的 transport 的迟到退出不能拆掉现行的那个
    // （重启期间 kill() 可能和新 spawn 竞争）。
    if (this._transport !== transport || this._generation !== generation) return
    this._generation++
    this._dropTransport()
    this._sent.clear()

    // 结束死化身发出过的所有请求。当前 desired 版本的 subscribe 等待者继续
    // pending——重放 ack 会结算它们。
    const pending = [...this._pending.values()]
    this._pending.clear()
    for (const rec of pending) {
      rec.settled.complete()
      if (rec.kind === 'unsubscribe') {
        rec.waiter?.complete()
        continue
      }
      const entry = this._desired.get(rec.id)
      if (!entry || entry.version !== rec.version || entry.waiter !== rec.waiter) {
        rec.waiter?.complete()
      }
    }

    if (this._disposed) {
      this._rejectDesiredWaiters(new Error('watcher client disposed'))
      this._desired.clear()
      return
    }
    if (this._desired.size === 0) return

    const now = Date.now()
    this._restartTimes = this._restartTimes.filter((t) => now - t < RESTART_WINDOW_MS)
    this._restartTimes.push(now)
    if (this._restartTimes.length > MAX_RESTARTS) {
      this._broken = true
      this._logger.error(
        `watcher host crashed ${this._restartTimes.length} times within ${RESTART_WINDOW_MS}ms; giving up (watching disabled until app restart)`,
      )
      this._rejectDesiredWaiters(new Error(BROKEN_MESSAGE))
      this._desired.clear()
      return
    }

    this._logger.warn(
      `watcher host exited (code=${code ?? 'unknown'}); restarting and replaying ${this._desired.size} subscription(s)`,
    )
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null
      void this._replay()
    }, RESTART_DELAY_MS)
  }

  private async _replay(): Promise<void> {
    if (this._disposed || this._broken) return
    const generation = this._generation
    // 持续迭代到没有在途请求：重放结算期间发起的新 watch 也必须等完，
    // 才宣告 onDidRestart。
    for (;;) {
      this._reconcile()
      const pending = [...this._pending.values()].filter((r) => r.kind === 'subscribe')
      if (pending.length === 0) break
      await Promise.all(pending.map((r) => r.settled.p))
      if (this._disposed || this._broken || generation !== this._generation) return
    }
    if (
      !this._disposed &&
      !this._broken &&
      generation === this._generation &&
      this._transport !== null
    ) {
      this._onDidRestart.fire()
    }
  }

  private _rejectDesiredWaiters(err: Error): void {
    for (const entry of this._desired.values()) entry.waiter?.error(err)
    for (const rec of this._pending.values()) {
      rec.settled.complete()
      rec.waiter?.error(err)
    }
    this._pending.clear()
  }

  private _cancelRestart(): void {
    if (this._restartTimer === null) return
    clearTimeout(this._restartTimer)
    this._restartTimer = null
  }

  private _dropTransport(): void {
    for (const d of this._transportDisposables) d.dispose()
    this._transportDisposables = []
    this._transport = null
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._cancelRestart()
    const transport = this._transport
    this._dropTransport()
    transport?.kill()
    this._rejectDesiredWaiters(new Error('watcher client disposed'))
    this._desired.clear()
    this._sent.clear()
    this._onFileEvents.dispose()
    this._onWatchError.dispose()
    this._onDidRestart.dispose()
    if (this._ownsLogger) this._logger.dispose()
  }
}

function sameIgnore(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
