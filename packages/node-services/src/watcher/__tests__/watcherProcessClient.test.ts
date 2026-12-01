/*---------------------------------------------------------------------------------------------
 *  Tests for packages/node-services/src/watcher/watcherProcessClient.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DisposableTracker,
  Emitter,
  setDisposableTracker,
  type WatcherHostRequest,
  type WatcherHostResponse,
} from '@universe-editor/platform'
import { WatcherProcessClient, type IWatcherTransport } from '../watcherProcessClient.js'

class FakeTransport implements IWatcherTransport {
  readonly posted: WatcherHostRequest[] = []
  killed = false
  /** Auto-ack every request on a microtask unless a test flips this off. */
  autoAck = true
  private readonly _onMessage = new Emitter<WatcherHostResponse>()
  readonly onMessage = this._onMessage.event
  private readonly _onExit = new Emitter<number | undefined>()
  readonly onExit = this._onExit.event

  post(msg: WatcherHostRequest): void {
    this.posted.push(msg)
    if (this.autoAck) {
      queueMicrotask(() => this._onMessage.fire({ kind: 'ack', seq: msg.seq }))
    }
  }

  kill(): void {
    this.killed = true
  }

  emitMessage(msg: WatcherHostResponse): void {
    this._onMessage.fire(msg)
  }

  emitExit(code?: number): void {
    this._onExit.fire(code)
  }

  ack(seq: number, error?: string): void {
    this.emitMessage(error === undefined ? { kind: 'ack', seq } : { kind: 'ack', seq, error })
  }

  lastSeq(): number {
    const last = this.posted.at(-1)
    if (!last) throw new Error('no request posted')
    return last.seq
  }

  subscribeDirs(): string[] {
    return this.posted.flatMap((m) => (m.kind === 'subscribe' ? [m.dir] : []))
  }

  subscribeIds(): number[] {
    return this.posted.flatMap((m) => (m.kind === 'subscribe' ? [m.id] : []))
  }
}

describe('WatcherProcessClient', () => {
  let transports: FakeTransport[]
  let client: WatcherProcessClient

  const newClient = () =>
    new WatcherProcessClient(() => {
      const t = new FakeTransport()
      transports.push(t)
      return t
    })

  beforeEach(() => {
    vi.useFakeTimers()
    transports = []
    client = newClient()
  })

  afterEach(() => {
    client.dispose()
    vi.useRealTimers()
  })

  it('sends subscribe and resolves on ack', async () => {
    await client.watch(1, '/ws', ['**/node_modules'])
    expect(transports.length).toBe(1)
    expect(transports[0]!.posted).toEqual([
      { kind: 'subscribe', seq: 0, id: 1, dir: '/ws', ignore: ['**/node_modules'] },
    ])
  })

  it('delegates id allocation to an injected allocator while the default stays per-client', () => {
    let next = 10
    const shared = new WatcherProcessClient(() => new FakeTransport(), undefined, {
      allocateId: () => next++,
    })
    try {
      expect([shared.allocateId(), shared.allocateId()]).toEqual([10, 11])
      expect([client.allocateId(), client.allocateId()]).toEqual([1, 2])
    } finally {
      shared.dispose()
    }
  })

  it('rejects the watch when the host acks with an error', async () => {
    // First watch creates the transport, so autoAck can be flipped off for the next one.
    await client.watch(1, '/ok', [])
    transports[0]!.autoAck = false
    const p = client.watch(2, '/missing', [])
    const seq = (transports[0]!.posted.at(-1) as { seq: number }).seq
    transports[0]!.emitMessage({ kind: 'ack', seq, error: 'ENOENT' })
    await expect(p).rejects.toThrow('ENOENT')
  })

  it('routes events for desired ids and watch errors by id', async () => {
    await client.watch(1, '/ws', [])
    const events: number[] = []
    const errors: number[] = []
    client.onFileEvents((m) => events.push(m.id))
    client.onWatchError((m) => errors.push(m.id))
    transports[0]!.emitMessage({
      kind: 'events',
      id: 1,
      events: [{ path: '/ws/a', type: 'create' }],
    })
    transports[0]!.emitMessage({
      kind: 'events',
      id: 2,
      events: [{ path: '/ws/b', type: 'create' }],
    })
    transports[0]!.emitMessage({ kind: 'watch-error', id: 7, error: 'boom' })
    expect(events).toEqual([1])
    expect(errors).toEqual([7])
  })

  it('stops forwarding events for an id after it is unwatched', async () => {
    await client.watch(1, '/ws', [])
    const events: number[] = []
    client.onFileEvents((m) => events.push(m.id))
    await client.unwatch(1)
    transports[0]!.emitMessage({
      kind: 'events',
      id: 1,
      events: [{ path: '/ws/a', type: 'create' }],
    })
    expect(events).toEqual([])
  })

  it('treats a resync message as onDidRestart', async () => {
    await client.watch(1, '/ws', [])
    let restarted = 0
    client.onDidRestart(() => restarted++)
    transports[0]!.emitMessage({ kind: 'resync' })
    expect(restarted).toBe(1)
  })

  it('restarts after a crash and replays desired subscriptions', async () => {
    await client.watch(1, '/ws-a', ['x'])
    await client.watch(2, '/ws-b', [])
    let restarted = 0
    client.onDidRestart(() => restarted++)

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)

    expect(transports.length).toBe(2)
    const replayed = transports[1]!.posted.filter((m) => m.kind === 'subscribe')
    expect(replayed.map((m) => (m as { dir: string }).dir).sort()).toEqual(['/ws-a', '/ws-b'])
    expect(restarted).toBe(1)
  })

  it('replay uses the latest desired dir when a watch raced the restart delay', async () => {
    await client.watch(1, '/old', [])
    transports[0]!.emitExit(1)
    // 重启定时器触发前窗口切换了目录；等待现在跨越重启，
    // 所以要等重放跑完再 await。
    const raced = client.watch(1, '/new', [])
    await vi.advanceTimersByTimeAsync(400)
    await raced

    const subs = transports
      .slice(1)
      .flatMap((t) => t.posted)
      .filter((m) => m.kind === 'subscribe') as { dir: string }[]
    expect(subs.length).toBeGreaterThan(0)
    expect(subs.every((m) => m.dir === '/new')).toBe(true)
  })

  it('does not restart when nothing is desired anymore', async () => {
    await client.watch(1, '/ws', [])
    await client.unwatch(1)
    transports[0]!.emitExit(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(transports.length).toBe(1)
  })

  it('fuses after too many crashes inside the window and rejects further watches', async () => {
    await client.watch(1, '/ws', [])
    for (let i = 0; i < 4; i++) {
      transports[transports.length - 1]!.emitExit(1)
      await vi.advanceTimersByTimeAsync(400)
    }
    // 3 restarts allowed; the 4th exit trips the fuse without a new transport.
    expect(transports.length).toBe(4)
    await expect(client.watch(2, '/other', [])).rejects.toThrow(/broken/)
    expect(transports.length).toBe(4)
  })

  it('recovers restart budget once crashes fall outside the window', async () => {
    await client.watch(1, '/ws', [])
    for (let i = 0; i < 3; i++) {
      transports[transports.length - 1]!.emitExit(1)
      await vi.advanceTimersByTimeAsync(400)
    }
    expect(transports.length).toBe(4)
    // Advance past the rolling window: the next crash is the only one counted.
    await vi.advanceTimersByTimeAsync(61_000)
    transports[transports.length - 1]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(transports.length).toBe(5)
  })

  it('dispose kills the transport and suppresses restarts', async () => {
    await client.watch(1, '/ws', [])
    client.dispose()
    expect(transports[0]!.killed).toBe(true)
    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(transports.length).toBe(1)
  })

  it('ignores a stale exit from an already-replaced transport', async () => {
    await client.watch(1, '/ws', [])
    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(transports.length).toBe(2)
    // The dead transport fires exit again (e.g. duplicated close signals).
    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(transports.length).toBe(2)
  })
})

// 崩溃/恢复：host 异常退出的语义是「暂时中断」，进行中的订阅必须活过重启；
// 真实 ack 错误才是「永久失败」。这些用例用完全手动的 ack 保证时序可复现。
describe('WatcherProcessClient crash recovery', () => {
  let clients: WatcherProcessClient[]

  const manualClient = () => {
    const transports: FakeTransport[] = []
    const client = new WatcherProcessClient(() => {
      const t = new FakeTransport()
      t.autoAck = false
      transports.push(t)
      return t
    })
    clients.push(client)
    return { client, transports }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    clients = []
  })

  afterEach(() => {
    for (const c of clients) c.dispose()
    vi.useRealTimers()
  })

  it('keeps an in-flight subscribe pending across a crash and resolves it after the replay ack', async () => {
    const { client, transports } = manualClient()
    let outcome: 'pending' | 'resolved' | 'rejected' = 'pending'
    const p = client.watch(1, '/ws', []).then(
      () => {
        outcome = 'resolved'
      },
      () => {
        outcome = 'rejected'
      },
    )

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)

    expect(transports).toHaveLength(2)
    expect(transports[1]!.posted).toEqual([
      { kind: 'subscribe', seq: expect.any(Number), id: 1, dir: '/ws', ignore: [] },
    ])
    // 还没有重放 ack 前不得结束等待者——否则 main 会把它当成永久失败清掉 desired。
    expect(outcome).toBe('pending')

    transports[1]!.ack(transports[1]!.lastSeq())
    await p
    expect(outcome).toBe('resolved')
  })

  it('keeps every in-flight subscription across a crash', async () => {
    const { client, transports } = manualClient()
    const p1 = client.watch(1, '/a', [])
    const p2 = client.watch(2, '/b', [])

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)

    const replay = transports[1]!
    expect(replay.subscribeDirs().sort()).toEqual(['/a', '/b'])
    for (const msg of replay.posted) replay.ack(msg.seq)
    await Promise.all([p1, p2])
  })

  it('merges a watch issued during the restart delay and does not spawn early', async () => {
    const { client, transports } = manualClient()
    const p1 = client.watch(1, '/a', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await p1

    transports[0]!.emitExit(1)
    const p2 = client.watch(2, '/b', [])
    expect(transports).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(299)
    expect(transports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(transports).toHaveLength(2)

    const replay = transports[1]!
    expect(replay.subscribeDirs().sort()).toEqual(['/a', '/b'])
    for (const msg of replay.posted) replay.ack(msg.seq)
    await p2
  })

  it('unwatch during the restart delay cancels the restart and does not resurrect the id', async () => {
    const { client, transports } = manualClient()
    const p1 = client.watch(1, '/a', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await p1

    transports[0]!.emitExit(1)
    const pending = client.watch(1, '/a', [])
    await client.unwatch(1)
    await pending

    await vi.advanceTimersByTimeAsync(1000)
    expect(transports).toHaveLength(1)

    const p2 = client.watch(2, '/b', [])
    expect(transports).toHaveLength(2)
    expect(transports[1]!.subscribeIds()).toEqual([2])
    expect(transports[1]!.subscribeDirs()).toEqual(['/b'])
    transports[1]!.ack(transports[1]!.lastSeq())
    await p2
  })

  it('replacement during the restart delay resolves the old waiter as a no-op and only replays the latest', async () => {
    const { client, transports } = manualClient()
    const p1 = client.watch(1, '/old', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await p1

    transports[0]!.emitExit(1)
    const oldWaiter = client.watch(1, '/old', [])
    const newWaiter = client.watch(1, '/new', [])
    // 旧调用者按 no-op 结束，避免它的 catch 去 unwatch 已经被替换的新 id。
    await expect(oldWaiter).resolves.toBeUndefined()

    await vi.advanceTimersByTimeAsync(400)
    expect(transports[1]!.subscribeDirs()).toEqual(['/new'])
    transports[1]!.ack(transports[1]!.lastSeq())
    await newWaiter

    // 再次崩溃不会把被替换掉的旧目标复活。
    transports[1]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(transports[2]!.subscribeDirs()).toEqual(['/new'])
  })

  it('ignores a stale ack from a superseded version without touching the new intent', async () => {
    const { client, transports } = manualClient()
    const first = client.watch(1, '/a', [])
    const staleSeq = transports[0]!.lastSeq()
    let secondOutcome: 'pending' | 'resolved' | 'rejected' = 'pending'
    const second = client.watch(1, '/b', []).then(
      () => {
        secondOutcome = 'resolved'
      },
      () => {
        secondOutcome = 'rejected'
      },
    )
    const currentSeq = transports[0]!.lastSeq()

    transports[0]!.ack(staleSeq, 'stale failure')
    await Promise.resolve()
    expect(secondOutcome).toBe('pending')

    transports[0]!.ack(currentSeq)
    await second
    expect(secondOutcome).toBe('resolved')
    await first

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(transports[1]!.subscribeDirs()).toEqual(['/b'])
  })

  it('a real ack error rejects and drops the desired entry so it is not replayed', async () => {
    const { client, transports } = manualClient()
    const p = client.watch(1, '/missing', [])
    const rejection = expect(p).rejects.toThrow('ENOENT')

    transports[0]!.ack(transports[0]!.lastSeq(), 'ENOENT')
    await rejection

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(transports).toHaveLength(1)

    const p2 = client.watch(2, '/b', [])
    expect(transports[1]!.subscribeIds()).toEqual([2])
    transports[1]!.ack(transports[1]!.lastSeq())
    await p2
  })

  it('survives a second crash during replay and fires onDidRestart once', async () => {
    const { client, transports } = manualClient()
    let restarted = 0
    client.onDidRestart(() => restarted++)
    const p = client.watch(1, '/ws', [])

    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(300)
    expect(transports[1]!.subscribeDirs()).toEqual(['/ws'])

    transports[1]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(300)
    expect(transports[2]!.subscribeDirs()).toEqual(['/ws'])

    transports[2]!.ack(transports[2]!.lastSeq())
    await p
    expect(restarted).toBe(1)

    // 已废弃 transport 的陈旧 ack 不得影响当前状态。
    transports[1]!.ack(transports[1]!.lastSeq())
    expect(restarted).toBe(1)
  })

  it('settles a watch added while an already-confirmed subscription is replaying', async () => {
    const { client, transports } = manualClient()
    const first = client.watch(1, '/ws', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await first
    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(300)

    let settled = false
    const repeated = client.watch(1, '/ws', []).then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    transports[1]!.ack(transports[1]!.lastSeq())
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(true)
    await repeated
  })

  it('retries an identical watch after its backend reported a runtime error', async () => {
    const { client, transports } = manualClient()
    const first = client.watch(1, '/ws', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await first
    transports[0]!.emitMessage({ kind: 'watch-error', id: 1, error: 'handle closed' })
    const retry = client.watch(1, '/ws', [])
    expect(transports[0]!.subscribeIds()).toEqual([1, 1])
    transports[0]!.ack(transports[0]!.lastSeq())
    await retry
  })

  it('reports a failed replay even when the original watch was already acknowledged', async () => {
    const { client, transports } = manualClient()
    const first = client.watch(1, '/ws', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await first
    const errors: string[] = []
    client.onWatchError((msg) => errors.push(msg.error))
    transports[0]!.emitExit(1)
    await vi.advanceTimersByTimeAsync(300)
    transports[1]!.ack(transports[1]!.lastSeq(), 'ENOENT')
    expect(errors).toEqual(['ENOENT'])
  })

  it('rejects a failed spawn without leaving a subscription to replay', async () => {
    let fail = true
    const transport = new FakeTransport()
    const client = new WatcherProcessClient(() => {
      if (fail) throw new Error('spawn failed')
      return transport
    })
    clients.push(client)
    await expect(client.watch(1, '/failed', [])).rejects.toThrow('spawn failed')
    fail = false
    await client.watch(2, '/good', [])
    expect(transport.subscribeIds()).toEqual([2])
  })

  it('recovers from a synchronous post failure through the bounded restart path', async () => {
    let fail = true
    const transports: FakeTransport[] = []
    const client = new WatcherProcessClient(() => {
      const transport = new FakeTransport()
      if (fail)
        transport.post = () => {
          throw new Error('channel closed')
        }
      transports.push(transport)
      return transport
    })
    clients.push(client)
    let settled = false
    const pending = client.watch(1, '/ws', []).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    fail = false
    await vi.advanceTimersByTimeAsync(300)
    await pending
    expect(settled).toBe(true)
    expect(transports).toHaveLength(2)
    expect(transports[0]!.killed).toBe(true)
  })

  it('dispose terminates the pending waiter', async () => {
    const { client } = manualClient()
    const p = client.watch(1, '/ws', [])
    const rejection = expect(p).rejects.toThrow(/disposed/)
    client.dispose()
    await rejection
  })

  it('rejects pending waiters when the crash loop trips the fuse', async () => {
    const { client, transports } = manualClient()
    const p = client.watch(1, '/ws', [])
    const rejection = expect(p).rejects.toThrow(/broken/)

    for (let i = 0; i < 4; i++) {
      transports[transports.length - 1]!.emitExit(1)
      await vi.advanceTimersByTimeAsync(400)
    }
    await rejection
    expect(transports).toHaveLength(4)
  })

  it('resolves an in-flight unsubscribe when the host exits', async () => {
    const { client, transports } = manualClient()
    const p = client.watch(1, '/ws', [])
    transports[0]!.ack(transports[0]!.lastSeq())
    await p

    const unwatch = client.unwatch(1)
    transports[0]!.emitExit(1)
    await expect(unwatch).resolves.toBeUndefined()

    await vi.advanceTimersByTimeAsync(1000)
    expect(transports).toHaveLength(1)
  })
})

describe('WatcherProcessClient logger ownership', () => {
  it('disposes its fallback logger on dispose (no leak)', () => {
    const tracker = new DisposableTracker()
    setDisposableTracker(tracker)
    try {
      const c = new WatcherProcessClient(() => new FakeTransport())
      c.dispose()
    } finally {
      const report = tracker.computeLeakingDisposables()
      setDisposableTracker(null)
      expect(report).toBeUndefined()
    }
  })
})
