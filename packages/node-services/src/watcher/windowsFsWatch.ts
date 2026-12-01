/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Windows 递归监听后端：基于 `node:fs.watch({ recursive: true })`。替换 win32 上的
 *  `@parcel/watcher`——其原生后端在 unsubscribe 时有已观测到的 use-after-free。
 *
 *  raw 事件先按路径有界聚合，再以固定并发 stat 分类，最后 micro-batch 上报；
 *  丢事件的条件（空 filename、溢出、句柄错误、根消失）一律转成 resync，由消费方
 *  自行回填。`watch`/`stat` 可注入，便于在非 Windows CI 上测试。
 *--------------------------------------------------------------------------------------------*/

import fs from 'node:fs'
import {
  getPathComparisonKey,
  isAbsolutePath,
  makeExcludeMatcher,
  normalizePlatform,
  relativePathUnder,
  type HostPlatform,
  type WatcherRawEvent,
  type WatcherRawEventType,
} from '@universe-editor/platform'

export type WatcherBackendEvent = WatcherRawEvent
export type WatcherBackendEventType = WatcherRawEventType

export type WatcherBackendEventsCallback = (events: readonly WatcherBackendEvent[]) => void
export type WatcherBackendErrorCallback = (error: Error) => void
export type WatcherBackendResyncCallback = () => void

/** Host 所需的最小后端接口；parcel 也适配到它。 */
export interface WatcherBackendSubscription {
  unsubscribe(): Promise<void>
  /** 原地更新 exclude（仅 Windows）；缺失则 host 会重建订阅。 */
  updateIgnore?(ignore: readonly string[]): void
}

export interface WatcherBackend {
  readonly kind: string
  subscribe(
    dir: string,
    ignore: readonly string[],
    onEvents: WatcherBackendEventsCallback,
    onError: WatcherBackendErrorCallback,
    onResync: WatcherBackendResyncCallback,
  ): Promise<WatcherBackendSubscription>
}

export type WatcherBackendFactory = () => Promise<WatcherBackend>

export type FsWatchListener = (
  eventType: 'rename' | 'change',
  filename: string | Buffer | null,
) => void

export interface FsWatchHandle {
  on(event: 'error', listener: (error: Error) => void): unknown
  close(): void
}

export type FsWatchFactory = (
  dir: string,
  options: { readonly recursive: true },
  listener: FsWatchListener,
) => FsWatchHandle

/** `null` 表示路径不存在（ENOENT/ENOTDIR）；其它错误抛出。 */
export type StatPath = (path: string) => Promise<{ isDirectory(): boolean } | null>

export interface WindowsWatchDeps {
  readonly platform?: HostPlatform
  readonly watch?: FsWatchFactory
  readonly stat?: StatPath
  /** raw 事件合并窗口。 */
  readonly batchDelayMs?: number
  /** 缓冲路径超过该数量时退化为 resync。 */
  readonly maxPendingEvents?: number
  /** 滚动窗口内允许的 rearm 次数。 */
  readonly maxRearms?: number
  /** rearm 退避基数。 */
  readonly rearmBaseDelayMs?: number
  /** rearm 计数的滚动窗口。 */
  readonly rearmWindowMs?: number
}

const DEFAULT_BATCH_DELAY_MS = 16
const DEFAULT_MAX_PENDING_EVENTS = 1024
const DEFAULT_MAX_REARMS = 3
const DEFAULT_REARM_BASE_DELAY_MS = 100
const DEFAULT_REARM_WINDOW_MS = 60_000
const STAT_CONCURRENCY = 16

const defaultWatch: FsWatchFactory = (dir, options, listener) => fs.watch(dir, options, listener)

const defaultStat: StatPath = async (path) => {
  try {
    return await fs.promises.stat(path)
  } catch (err) {
    if (isMissingPathError(err)) return null
    throw err
  }
}

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function buildExcludeMatcher(ignore: readonly string[]): ((relPath: string) => boolean) | null {
  const globs: Record<string, unknown> = {}
  let count = 0
  for (const pattern of ignore) {
    if (pattern.length === 0) continue
    globs[pattern] = true
    count++
  }
  return count === 0 ? null : makeExcludeMatcher(globs)
}

/** UNC 根开头的 `\\` 不能被 joinPath 折叠。 */
function joinUnderRoot(root: string, filename: string): string {
  const base = root.replace(/[\\/]+$/, '')
  if (root.includes('\\')) {
    return `${base}\\${filename.replace(/^[\\/]+/, '')}`
  }
  return `${base}/${filename.replace(/\\/g, '/').replace(/^\/+/, '')}`
}

interface RawEvent {
  readonly path: string
  readonly isRoot: boolean
  sawRename: boolean
  sawChange: boolean
}

type Classification =
  | { readonly kind: 'event'; readonly path: string; readonly type: WatcherBackendEventType }
  | { readonly kind: 'root-present' }
  | { readonly kind: 'root-lost'; readonly path: string }

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

class WindowsSubscription implements WatcherBackendSubscription {
  private _handle: FsWatchHandle | null = null
  private _closed = false
  private _dead = false
  private _excluded: ((relPath: string) => boolean) | null
  private readonly _pending = new Map<string, RawEvent>()
  private _flushTimer: NodeJS.Timeout | null = null
  private _flushRunning = false
  private _inFlightRaw: readonly RawEvent[] | null = null
  private _pendingResync = false
  private _overflowed = false
  private _rearmTimer: NodeJS.Timeout | null = null
  private _rearmTimes: number[] = []
  private _errorReported = false
  /** 作废 close/error/rearm/ignore 更新前发出的异步分类结果。 */
  private _generation = 0

  constructor(
    private readonly _root: string,
    ignore: readonly string[],
    private readonly _platform: HostPlatform,
    private readonly _watch: FsWatchFactory,
    private readonly _stat: StatPath,
    private readonly _batchDelayMs: number,
    private readonly _maxPendingEvents: number,
    private readonly _maxRearms: number,
    private readonly _rearmBaseDelayMs: number,
    private readonly _rearmWindowMs: number,
    private readonly _onEvents: WatcherBackendEventsCallback,
    private readonly _onError: WatcherBackendErrorCallback,
    private readonly _onResync: WatcherBackendResyncCallback,
  ) {
    this._excluded = buildExcludeMatcher(ignore)
  }

  start(): void {
    this._arm()
  }

  private _arm(): void {
    let handle: FsWatchHandle | null = null
    const listener: FsWatchListener = (eventType, filename) => {
      // 已关闭或被替换的句柄不得把事件送进新实例。
      if (handle === null || this._handle !== handle) return
      this._onRawEvent(eventType, filename)
    }
    handle = this._watch(this._root, { recursive: true }, listener)
    this._handle = handle
    const current = handle
    current.on('error', (error) => {
      if (this._handle !== current) return
      this._onHandleError(error)
    })
  }

  private _onRawEvent(eventType: string, filename: string | Buffer | null): void {
    if (this._closed || this._dead) return
    if (eventType !== 'change' && eventType !== 'rename') {
      this._signalResync()
      return
    }
    // libuv 在缓冲区放不下时会给出空 filename，事件已丢。
    if (filename === null || filename === undefined) {
      this._signalResync()
      return
    }
    const name = Buffer.isBuffer(filename) ? filename.toString() : filename
    if (name.trim().length === 0) {
      this._signalResync()
      return
    }

    const absPath = this._resolvePath(name)
    const rel = relativePathUnder(this._root, absPath, this._platform)
    if (rel === null) return
    if (rel === '') {
      this._enqueueRaw(absPath, true, eventType === 'change', true)
      return
    }
    if (this._excluded?.(rel)) return
    this._enqueueRaw(absPath, eventType === 'rename', eventType === 'change', false)
  }

  private _resolvePath(name: string): string {
    return isAbsolutePath(name, this._platform) ? name : joinUnderRoot(this._root, name)
  }

  private _enqueueRaw(
    absPath: string,
    sawRename: boolean,
    sawChange: boolean,
    isRoot: boolean,
  ): void {
    if (this._closed || this._dead) return
    const key = getPathComparisonKey(absPath, this._platform)
    const previous = this._pending.get(key)
    if (previous) {
      previous.sawRename ||= sawRename
      previous.sawChange ||= sawChange
    } else {
      this._pending.set(key, { path: absPath, isRoot, sawRename, sawChange })
    }
    if (this._pending.size > this._maxPendingEvents) {
      if (!this._overflowed) {
        console.debug(
          `[watcher] batch overflow root=${this._root} capacity=${this._maxPendingEvents}`,
        )
        this._overflowed = true
      }
      this._pending.clear()
      this._pendingResync = true
    }
    this._armFlush()
  }

  private _signalResync(): void {
    if (this._closed || this._dead) return
    this._pendingResync = true
    this._armFlush()
  }

  private _armFlush(): void {
    if (this._flushTimer !== null || this._flushRunning) return
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null
      void this._runFlush()
    }, this._batchDelayMs)
  }

  private _clearFlushTimer(): void {
    if (this._flushTimer === null) return
    clearTimeout(this._flushTimer)
    this._flushTimer = null
  }

  /** 同一时刻只有一个 flush 在跑，避免异步分类乱序覆盖。 */
  private async _runFlush(): Promise<void> {
    if (this._flushRunning) return
    this._flushRunning = true
    try {
      while (!this._closed && !this._dead) {
        const resync = this._pendingResync
        this._pendingResync = false
        const batch = Array.from(this._pending.values())
        this._pending.clear()

        if (batch.length === 0) {
          if (resync) this._onResync()
          break
        }

        const generation = this._generation
        this._inFlightRaw = batch
        const outcome = await this._classifyBatch(batch)
        if (this._inFlightRaw === batch) this._inFlightRaw = null

        if (this._closed || this._dead) break
        // ignore 更新会把在途 raw 重新入队，旧 matcher 的结果必须丢弃。
        if (generation !== this._generation) {
          this._pendingResync ||= resync
          continue
        }

        if (outcome.rootLostPath !== null) {
          this._onEvents([{ path: outcome.rootLostPath, type: 'delete' }])
          this._fail(new Error(`watch root no longer available: ${outcome.rootLostPath}`))
          break
        }
        if (resync || outcome.needResync) this._onResync()
        if (outcome.events.length > 0) this._onEvents(outcome.events)
        if (this._pending.size === 0 && !this._pendingResync) break
      }
    } finally {
      this._flushRunning = false
      this._inFlightRaw = null
      this._overflowed = false
      if (!this._closed && !this._dead && (this._pending.size > 0 || this._pendingResync)) {
        this._armFlush()
      }
    }
  }

  private async _classifyBatch(batch: readonly RawEvent[]): Promise<{
    readonly events: WatcherBackendEvent[]
    readonly needResync: boolean
    readonly rootLostPath: string | null
  }> {
    const results = await mapWithConcurrency(batch, STAT_CONCURRENCY, (raw) => this._classify(raw))
    const events: WatcherBackendEvent[] = []
    let needResync = false
    let rootLostPath: string | null = null
    for (const result of results) {
      if (result === null) continue
      if (result.kind === 'root-present') {
        needResync = true
      } else if (result.kind === 'root-lost') {
        rootLostPath = result.path
      } else {
        events.push({ path: result.path, type: result.type })
      }
    }
    return { events, needResync, rootLostPath }
  }

  private async _classify(raw: RawEvent): Promise<Classification | null> {
    let stat: { isDirectory(): boolean } | null
    let statFailed = false
    try {
      stat = await this._stat(raw.path)
    } catch {
      statFailed = true
      stat = null
    }

    if (stat === null && !statFailed) {
      if (raw.isRoot) return { kind: 'root-lost', path: raw.path }
      return raw.sawRename ? { kind: 'event', path: raw.path, type: 'delete' } : null
    }
    if (raw.isRoot) {
      return stat !== null && !stat.isDirectory()
        ? { kind: 'root-lost', path: raw.path }
        : { kind: 'root-present' }
    }
    if (!raw.sawRename) {
      // change 只对文件成立；目录和不存在的路径不伪造 update。
      if (stat?.isDirectory()) return null
      return { kind: 'event', path: raw.path, type: 'update' }
    }
    return { kind: 'event', path: raw.path, type: 'create' }
  }

  private _isExcludedPath(absPath: string): boolean {
    const rel = relativePathUnder(this._root, absPath, this._platform)
    if (rel === null) return true
    return rel !== '' && this._excluded?.(rel) === true
  }

  private _onHandleError(error: Error): void {
    if (this._closed || this._dead) return
    console.debug(`[watcher] handle error root=${this._root} reason=${error.message}`)
    this._generation++
    this._closeHandle()
    this._pending.clear()
    this._pendingResync = false
    this._clearFlushTimer()
    this._scheduleRearm(error)
  }

  private _scheduleRearm(cause: Error): void {
    if (this._closed || this._dead) return
    const now = Date.now()
    this._rearmTimes = this._rearmTimes.filter((at) => now - at < this._rearmWindowMs)
    if (this._rearmTimes.length >= this._maxRearms) {
      this._fail(cause)
      return
    }
    const attempt = this._rearmTimes.length
    this._rearmTimes.push(now)
    const delay = this._rearmBaseDelayMs * 2 ** attempt
    console.debug(
      `[watcher] rearming root=${this._root} attempt=${attempt + 1}/${this._maxRearms} delay=${delay}ms reason=${cause.message}`,
    )
    this._rearmTimer = setTimeout(() => {
      this._rearmTimer = null
      void this._attemptRearm()
    }, delay)
  }

  private async _attemptRearm(): Promise<void> {
    if (this._closed || this._dead) return
    let rootStat: Awaited<ReturnType<StatPath>>
    try {
      rootStat = await this._stat(this._root)
    } catch (err) {
      this._scheduleRearm(asError(err))
      return
    }
    if (this._closed || this._dead) return
    if (rootStat === null || !rootStat.isDirectory()) {
      this._fail(new Error(`watch root no longer available: ${this._root}`))
      return
    }
    try {
      this._arm()
    } catch (err) {
      this._scheduleRearm(asError(err))
      return
    }
    // 重新 arm 后的空档不可回放。
    this._signalResync()
  }

  private _fail(error: Error): void {
    if (this._closed || this._dead) return
    this._dead = true
    this._generation++
    this._closeHandle()
    this._clearFlushTimer()
    this._pending.clear()
    this._pendingResync = false
    if (this._rearmTimer !== null) {
      clearTimeout(this._rearmTimer)
      this._rearmTimer = null
    }
    if (this._errorReported) return
    this._errorReported = true
    console.debug(`[watcher] giving up root=${this._root} reason=${error.message}`)
    this._onResync()
    this._onError(error)
  }

  private _closeHandle(): void {
    const handle = this._handle
    this._handle = null
    if (handle === null) return
    try {
      handle.close()
    } catch {
      // 已关闭的句柄是正常情况
    }
  }

  updateIgnore(ignore: readonly string[]): void {
    if (this._closed || this._dead) return
    this._excluded = buildExcludeMatcher(ignore)
    this._generation++

    // 仍在途的 raw 事件按新 matcher 过滤后重新入队，不丢用户本该收到的事件。
    const inFlight = this._inFlightRaw
    this._inFlightRaw = null
    for (const [key, raw] of this._pending) {
      if (this._isExcludedPath(raw.path)) this._pending.delete(key)
    }
    if (inFlight) {
      for (const raw of inFlight) {
        if (this._isExcludedPath(raw.path)) continue
        this._enqueueRaw(raw.path, raw.sawRename, raw.sawChange, raw.isRoot)
      }
    }
    if (this._pending.size > 0 || this._pendingResync) this._armFlush()
  }

  async unsubscribe(): Promise<void> {
    if (this._closed) return
    this._closed = true
    this._generation++
    this._clearFlushTimer()
    this._pending.clear()
    this._pendingResync = false
    if (this._rearmTimer !== null) {
      clearTimeout(this._rearmTimer)
      this._rearmTimer = null
    }
    this._closeHandle()
  }
}

export function createWindowsWatcher(deps: WindowsWatchDeps = {}): WatcherBackend {
  const platform = deps.platform ?? normalizePlatform(process.platform)
  const watch = deps.watch ?? defaultWatch
  const stat = deps.stat ?? defaultStat
  const batchDelayMs = deps.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS
  const maxPendingEvents = deps.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS
  const maxRearms = deps.maxRearms ?? DEFAULT_MAX_REARMS
  const rearmBaseDelayMs = deps.rearmBaseDelayMs ?? DEFAULT_REARM_BASE_DELAY_MS
  const rearmWindowMs = deps.rearmWindowMs ?? DEFAULT_REARM_WINDOW_MS

  return {
    kind: 'windows',
    async subscribe(dir, ignore, onEvents, onError, onResync) {
      let rootStat: Awaited<ReturnType<StatPath>>
      try {
        rootStat = await stat(dir)
      } catch (err) {
        throw new Error(`cannot watch ${dir}: ${asError(err).message}`)
      }
      if (rootStat === null) {
        throw Object.assign(new Error(`watch root does not exist: ${dir}`), {
          code: 'ENOENT',
        })
      }
      if (!rootStat.isDirectory()) {
        throw Object.assign(new Error(`watch root is not a directory: ${dir}`), {
          code: 'ENOTDIR',
        })
      }
      const sub = new WindowsSubscription(
        dir,
        ignore,
        platform,
        watch,
        stat,
        batchDelayMs,
        maxPendingEvents,
        maxRearms,
        rearmBaseDelayMs,
        rearmWindowMs,
        onEvents,
        onError,
        onResync,
      )
      sub.start()
      return sub
    },
  }
}
