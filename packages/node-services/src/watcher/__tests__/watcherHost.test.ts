/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  watcherHost.ts 测试：host 与传输层无关，用假后端即可。另有 Windows 后端选择用例，
 *  断言 Windows 路径不会导入 `@parcel/watcher`。
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WatcherHostRequest, WatcherHostResponse } from '@universe-editor/platform'
import {
  createDefaultWatcherBackend,
  WatcherHost,
  type WatcherHostOptions,
} from '../watcherHost.js'
import { createWindowsWatcher, type FsWatchFactory } from '../windowsFsWatch.js'
import type {
  WatcherBackend,
  WatcherBackendEvent,
  WatcherBackendSubscription,
} from '../windowsFsWatch.js'

vi.mock('@parcel/watcher', () => {
  throw new Error('@parcel/watcher must not be imported on Windows')
})

type EventsCallback = (events: readonly WatcherBackendEvent[]) => void
type ErrorCallback = (error: Error) => void
type ResyncCallback = () => void

class FakeSubscription implements WatcherBackendSubscription {
  readonly updateCalls: (readonly string[])[] = []
  unsubscribed = false

  constructor(
    readonly dir: string,
    readonly ignore: readonly string[],
    private readonly _onEvents: EventsCallback,
    private readonly _onError: ErrorCallback,
    private readonly _onResync: ResyncCallback,
    private readonly _onUnsubscribe?: (sub: FakeSubscription) => Promise<void> | void,
  ) {}

  updateIgnore(ignore: readonly string[]): void {
    this.updateCalls.push(ignore)
  }

  async unsubscribe(): Promise<void> {
    await this._onUnsubscribe?.(this)
    this.unsubscribed = true
  }

  emit(events: readonly WatcherBackendEvent[]): void {
    this._onEvents(events)
  }

  fireError(error: Error): void {
    this._onError(error)
  }

  fireResync(): void {
    this._onResync()
  }
}

class FakeBackend implements WatcherBackend {
  readonly kind = 'fake'
  readonly subscribeCalls: { dir: string; ignore: readonly string[] }[] = []
  readonly subscriptions: FakeSubscription[] = []
  failNext: Error | undefined
  deferNext = false
  unsubscribeHook: ((sub: FakeSubscription) => Promise<void> | void) | undefined
  private _deferred:
    | {
        dir: string
        ignore: readonly string[]
        onEvents: EventsCallback
        onError: ErrorCallback
        onResync: ResyncCallback
      }
    | undefined

  async subscribe(
    dir: string,
    ignore: readonly string[],
    onEvents: EventsCallback,
    onError: ErrorCallback,
    onResync: ResyncCallback,
  ): Promise<WatcherBackendSubscription> {
    this.subscribeCalls.push({ dir, ignore })
    if (this.failNext) {
      const error = this.failNext
      this.failNext = undefined
      throw error
    }
    if (this.deferNext) {
      this.deferNext = false
      this._deferred = { dir, ignore, onEvents, onError, onResync }
      return await new Promise<WatcherBackendSubscription>((resolve) => {
        this._resolveDeferred = () => {
          const d = this._deferred!
          this._deferred = undefined
          const sub = new FakeSubscription(
            d.dir,
            d.ignore,
            d.onEvents,
            d.onError,
            d.onResync,
            this.unsubscribeHook,
          )
          this.subscriptions.push(sub)
          resolve(sub)
        }
      })
    }
    const sub = new FakeSubscription(dir, ignore, onEvents, onError, onResync, this.unsubscribeHook)
    this.subscriptions.push(sub)
    return sub
  }

  private _resolveDeferred: (() => void) | undefined

  resolveDeferred(): void {
    this._resolveDeferred?.()
  }

  get last(): FakeSubscription {
    const sub = this.subscriptions.at(-1)
    if (!sub) throw new Error('no subscription')
    return sub
  }
}

interface Harness {
  readonly host: WatcherHost
  readonly backend: FakeBackend
  readonly posted: WatcherHostResponse[]
  handle(msg: WatcherHostRequest): Promise<void>
  acks(): Extract<WatcherHostResponse, { kind: 'ack' }>[]
  events(): Extract<WatcherHostResponse, { kind: 'events' }>[]
  resyncs(): Extract<WatcherHostResponse, { kind: 'resync' }>[]
}

let seq = 0

function createHarness(
  backend = new FakeBackend(),
  options: Partial<WatcherHostOptions> = {},
): Harness {
  const posted: WatcherHostResponse[] = []
  const host = new WatcherHost((msg) => posted.push(msg), {
    backendFactory: async () => backend,
    platform: 'win32',
    ...options,
  })
  return {
    host,
    backend,
    posted,
    handle: (msg) => host.handle(msg),
    acks: () => posted.filter((m) => m.kind === 'ack'),
    events: () => posted.filter((m) => m.kind === 'events'),
    resyncs: () => posted.filter((m) => m.kind === 'resync'),
  }
}

const subscribeMsg = (
  id: number,
  dir: string,
  ignore: readonly string[] = [],
): WatcherHostRequest => ({ kind: 'subscribe', seq: seq++, id, dir, ignore })

const unsubscribeMsg = (id: number): WatcherHostRequest => ({ kind: 'unsubscribe', seq: seq++, id })

async function wait(ms = 10): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('WatcherHost', () => {
  let harness: Harness | undefined

  afterEach(async () => {
    await harness?.host.dispose()
    harness = undefined
  })

  it('acks an identical subscribe without touching the backend', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['**/node_modules/**']))
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['**/node_modules/**']))

    expect(harness.backend.subscribeCalls).toHaveLength(1)
    expect(harness.acks()).toHaveLength(2)
  })

  it('treats ignore lists as sets when deduping', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['a', 'b']))
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['b', 'a']))

    expect(harness.backend.subscribeCalls).toHaveLength(1)
    expect(harness.backend.last.updateCalls).toHaveLength(0)
  })

  it('does not collapse duplicate patterns into a different set', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['a', 'b']))
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['a', 'a']))

    expect(harness.backend.subscribeCalls).toHaveLength(1)
    expect(harness.backend.last.updateCalls).toEqual([['a', 'a']])

    await harness.handle(subscribeMsg(1, 'C:\\ws', ['a']))
    expect(harness.backend.last.updateCalls).toHaveLength(1)
  })

  it('updates ignore in place for the same Windows directory', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', ['a']))
    await harness.handle(subscribeMsg(1, 'C:\\WS', ['b']))

    expect(harness.backend.subscribeCalls).toHaveLength(1)
    expect(harness.backend.last.updateCalls).toEqual([['b']])
    expect(harness.acks()).toHaveLength(2)
  })

  it('replaces the subscription when the directory changes and drops old callbacks', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    const old = harness.backend.last

    await harness.handle(subscribeMsg(1, 'C:\\ws\\sub', []))
    expect(old.unsubscribed).toBe(true)
    expect(harness.backend.subscribeCalls).toHaveLength(2)

    old.emit([{ path: 'C:\\ws\\stale.txt', type: 'update' }])
    harness.backend.last.emit([{ path: 'C:\\ws\\sub\\live.txt', type: 'create' }])
    expect(harness.events().map((e) => e.id)).toEqual([1])
    expect(harness.events()[0]!.events).toEqual([{ path: 'C:\\ws\\sub\\live.txt', type: 'create' }])
  })

  it('routes events by id', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\a', []))
    await harness.handle(subscribeMsg(2, 'C:\\b', []))
    expect(harness.backend.subscriptions).toHaveLength(2)

    harness.backend.subscriptions[0]!.emit([{ path: 'C:\\a\\x', type: 'update' }])
    harness.backend.subscriptions[1]!.emit([{ path: 'C:\\b\\y', type: 'delete' }])
    expect(harness.events().map((e) => e.id)).toEqual([1, 2])
  })

  it('unsubscribes, acks, and ignores late events', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    const sub = harness.backend.last
    await harness.handle(unsubscribeMsg(1))

    expect(sub.unsubscribed).toBe(true)
    expect(harness.acks()).toHaveLength(2)
    sub.emit([{ path: 'C:\\ws\\late.txt', type: 'update' }])
    expect(harness.events()).toEqual([])
  })

  it('reports a subscribe failure as an ack error', async () => {
    harness = createHarness()
    harness.backend.failNext = new Error('ENOENT: root missing')
    await harness.handle(subscribeMsg(1, 'C:\\missing', []))

    expect(harness.backend.subscriptions).toHaveLength(0)
    expect(harness.acks()).toHaveLength(1)
    expect(harness.acks()[0]!.error).toContain('ENOENT')
  })

  it('removes a permanently failed subscription so it is no longer deduped as live', async () => {
    harness = createHarness()
    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    const dead = harness.backend.last
    dead.fireError(new Error('buffer overflow'))

    expect(harness.posted.filter((m) => m.kind === 'watch-error')).toHaveLength(1)

    dead.emit([{ path: 'C:\\ws\\late.txt', type: 'update' }])
    expect(harness.events()).toEqual([])

    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    expect(harness.backend.subscribeCalls).toHaveLength(2)
    dead.emit([{ path: 'C:\\ws\\stale.txt', type: 'update' }])
    expect(harness.events()).toEqual([])
  })

  it('re-arms with the same parameters after a root-loss watch-error', async () => {
    const dirs = new Set(['c:\\ws'])
    interface FakeFsHandle {
      listener: (eventType: 'rename' | 'change', filename: string | Buffer | null) => void
      closed: boolean
      on(): FakeFsHandle
      close(): void
    }
    const handles: FakeFsHandle[] = []
    const watch: FsWatchFactory = (_dir, _options, listener) => {
      const handle: FakeFsHandle = {
        listener,
        closed: false,
        on() {
          return handle
        },
        close() {
          handle.closed = true
        },
      }
      handles.push(handle)
      return handle
    }
    const posted: WatcherHostResponse[] = []
    const host = new WatcherHost((msg) => posted.push(msg), {
      platform: 'win32',
      backendFactory: async () =>
        createWindowsWatcher({
          platform: 'win32',
          watch,
          stat: async (p) => (dirs.has(p.toLowerCase()) ? { isDirectory: () => true } : null),
          batchDelayMs: 0,
          rearmBaseDelayMs: 0,
        }),
    })

    try {
      await host.handle(subscribeMsg(1, 'C:\\ws'))
      expect(handles).toHaveLength(1)

      dirs.delete('c:\\ws')
      handles[0]!.listener('rename', 'C:\\ws')
      await wait(20)
      expect(posted.filter((m) => m.kind === 'watch-error')).toHaveLength(1)
      expect(handles[0]!.closed).toBe(true)

      dirs.add('c:\\ws')
      await host.handle(subscribeMsg(1, 'C:\\ws'))
      expect(handles).toHaveLength(2)
      expect(posted.filter((m) => m.kind === 'ack').at(-1)?.error).toBeUndefined()
    } finally {
      await host.dispose()
    }
  })

  it('throttles resync signals to one per window', async () => {
    harness = createHarness(undefined, { resyncThrottleMs: 50 })
    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    const sub = harness.backend.last

    sub.fireResync()
    sub.fireResync()
    expect(harness.resyncs()).toHaveLength(1)

    await wait(60)
    expect(harness.resyncs()).toHaveLength(2)
  })

  it('closes an in-flight subscribe during dispose and never revives it', async () => {
    const backend = new FakeBackend()
    backend.deferNext = true
    harness = createHarness(backend)

    const subscribing = harness.handle(subscribeMsg(1, 'C:\\ws', []))
    await wait(0)
    const disposing = harness.host.dispose()
    backend.resolveDeferred()
    await Promise.all([subscribing, disposing])

    expect(backend.subscriptions).toHaveLength(1)
    expect(backend.subscriptions[0]!.unsubscribed).toBe(true)
    expect(harness.events()).toEqual([])
  })

  it('disposes subscriptions serially in queue order', async () => {
    const backend = new FakeBackend()
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    backend.unsubscribeHook = async (sub) => {
      order.push(sub.dir)
      if (sub.dir === 'C:\\a') await gate
    }
    harness = createHarness(backend)
    await harness.handle(subscribeMsg(1, 'C:\\a'))
    await harness.handle(subscribeMsg(2, 'C:\\b'))
    await harness.handle(subscribeMsg(3, 'C:\\c'))

    const disposing = harness.host.dispose()
    await wait(0)
    expect(order).toEqual(['C:\\a'])

    release()
    await disposing
    expect(order).toEqual(['C:\\a', 'C:\\b', 'C:\\c'])
  })

  it('queues an error-triggered close without running it alongside disposal', async () => {
    const backend = new FakeBackend()
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    backend.unsubscribeHook = async (sub) => {
      order.push(sub.dir)
      if (sub.dir === 'C:\\a') await gate
    }
    harness = createHarness(backend)
    await harness.handle(subscribeMsg(1, 'C:\\a'))
    await harness.handle(subscribeMsg(2, 'C:\\b'))

    harness.backend.subscriptions[0]!.fireError(new Error('boom'))
    const disposing = harness.host.dispose()
    await wait(0)
    expect(order).toEqual(['C:\\a'])

    release()
    await disposing
    expect(order).toEqual(['C:\\a', 'C:\\b'])
  })

  it('rejects new work after dispose', async () => {
    harness = createHarness()
    await harness.host.dispose()
    await harness.handle(subscribeMsg(1, 'C:\\ws', []))
    expect(harness.backend.subscribeCalls).toHaveLength(0)
  })
})

describe('createDefaultWatcherBackend', () => {
  it('selects the Windows backend without importing @parcel/watcher', async () => {
    const backend = await createDefaultWatcherBackend('win32')
    expect(backend.kind).toBe('windows')
  })
})
