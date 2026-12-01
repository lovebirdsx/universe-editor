/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  windowsFsWatch.ts 测试：单测用假 fs.watch + 假 stat 在 win32 路径上驱动状态机，
 *  可在 Linux CI 运行；真实 fs.watch 的集成用例仅在 Windows 上跑。
 *--------------------------------------------------------------------------------------------*/

import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getPathComparisonKey } from '@universe-editor/platform'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'
import {
  createWindowsWatcher,
  type FsWatchFactory,
  type FsWatchHandle,
  type StatPath,
  type WatcherBackendEvent,
  type WatcherBackendSubscription,
} from '../windowsFsWatch.js'

const IS_WINDOWS = process.platform === 'win32'

interface FakeHandle extends FsWatchHandle {
  readonly closed: boolean
  fireError(error: Error): void
}

interface FakeWatchCall {
  readonly dir: string
  readonly recursive: boolean
  readonly listener: (eventType: 'rename' | 'change', filename: string | Buffer | null) => void
  readonly handle: FakeHandle
}

function createFakeWatch(): {
  readonly factory: FsWatchFactory
  readonly calls: FakeWatchCall[]
  failSubsequent: boolean
} {
  const calls: FakeWatchCall[] = []
  const state = { failSubsequent: false }
  const factory: FsWatchFactory = (dir, options, listener) => {
    if (state.failSubsequent && calls.length > 0) {
      throw new Error('simulated rearm failure')
    }
    const errorListeners: ((error: Error) => void)[] = []
    let closed = false
    const handle: FakeHandle = {
      get closed() {
        return closed
      },
      on(_event, cb) {
        errorListeners.push(cb)
        return handle
      },
      close() {
        closed = true
      },
      fireError(error) {
        for (const cb of errorListeners) cb(error)
      },
    }
    calls.push({ dir, recursive: options.recursive, listener, handle })
    return handle
  }
  return {
    factory,
    calls,
    get failSubsequent() {
      return state.failSubsequent
    },
    set failSubsequent(value: boolean) {
      state.failSubsequent = value
    },
  }
}

function createFakeStat(): {
  readonly stat: StatPath
  readonly calls: string[]
  readonly inFlight: number
  readonly maxInFlight: number
  add(absPath: string, isDirectory?: boolean): void
  remove(absPath: string): void
  block(): void
  release(): void
} {
  const entries = new Map<string, boolean>()
  const calls: string[] = []
  const key = (p: string) => getPathComparisonKey(p, 'win32')
  let inFlight = 0
  let maxInFlight = 0
  let gate: Promise<void> | null = null
  let openGate: (() => void) | null = null
  return {
    calls,
    get inFlight() {
      return inFlight
    },
    get maxInFlight() {
      return maxInFlight
    },
    stat: async (p) => {
      calls.push(p)
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      try {
        if (gate) await gate
        if (!entries.has(key(p))) return null
        return { isDirectory: () => entries.get(key(p)) === true }
      } finally {
        inFlight--
      }
    },
    add(absPath, isDirectory = false) {
      entries.set(key(absPath), isDirectory)
    },
    remove(absPath) {
      entries.delete(key(absPath))
    },
    block() {
      gate = new Promise<void>((resolve) => {
        openGate = resolve
      })
    },
    release() {
      const resolve = openGate
      openGate = null
      gate = null
      resolve?.()
    },
  }
}

interface Harness {
  readonly events: WatcherBackendEvent[]
  readonly errors: Error[]
  readonly resyncs: number
  emit(eventType: 'rename' | 'change', filename: string | Buffer | null, callIndex?: number): void
  fireError(error: Error, callIndex?: number): void
  flush(ms?: number): Promise<void>
  readonly sub: WatcherBackendSubscription
  readonly watch: ReturnType<typeof createFakeWatch>
  readonly stat: ReturnType<typeof createFakeStat>
}

interface HarnessOptions {
  readonly root?: string
  readonly rootIsDirectory?: boolean
  readonly ignore?: readonly string[]
  readonly batchDelayMs?: number
  readonly maxPendingEvents?: number
  readonly maxRearms?: number
  readonly rearmBaseDelayMs?: number
  readonly rearmWindowMs?: number
  readonly rootExists?: boolean
}

const DEFAULT_ROOT = 'C:\\ws'

async function openHarness(options: HarnessOptions = {}): Promise<Harness> {
  const root = options.root ?? DEFAULT_ROOT
  const watch = createFakeWatch()
  const stat = createFakeStat()
  if (options.rootExists !== false) stat.add(root, options.rootIsDirectory !== false)
  const events: WatcherBackendEvent[] = []
  const errors: Error[] = []
  let resyncs = 0
  const backend = createWindowsWatcher({
    platform: 'win32',
    watch: watch.factory,
    stat: stat.stat,
    batchDelayMs: options.batchDelayMs ?? 0,
    ...(options.maxPendingEvents === undefined
      ? {}
      : { maxPendingEvents: options.maxPendingEvents }),
    ...(options.maxRearms === undefined ? {} : { maxRearms: options.maxRearms }),
    ...(options.rearmBaseDelayMs === undefined
      ? {}
      : { rearmBaseDelayMs: options.rearmBaseDelayMs }),
    ...(options.rearmWindowMs === undefined ? {} : { rearmWindowMs: options.rearmWindowMs }),
  }).subscribe(
    root,
    options.ignore ?? [],
    (batch) => events.push(...batch),
    (error) => errors.push(error),
    () => {
      resyncs++
    },
  )
  const sub = await backend
  // 订阅时的根校验不算事件分类的 stat。
  stat.calls.length = 0
  return {
    events,
    errors,
    get resyncs() {
      return resyncs
    },
    emit(eventType, filename, callIndex = watch.calls.length - 1) {
      watch.calls[callIndex]!.listener(eventType, filename)
    },
    fireError(error, callIndex = watch.calls.length - 1) {
      watch.calls[callIndex]!.handle.fireError(error)
    },
    flush: (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    sub,
    watch,
    stat,
  }
}

describe('windowsFsWatch (fake fs, win32 paths)', () => {
  describe('subscribe validation', () => {
    it('rejects when the root does not exist', async () => {
      await expect(openHarness({ rootExists: false })).rejects.toThrow(/does not exist/)
    })

    it('rejects when the root is not a directory', async () => {
      await expect(openHarness({ rootIsDirectory: false })).rejects.toThrow(/not a directory/)
    })

    it('watches recursively on the given root', async () => {
      const h = await openHarness()
      expect(h.watch.calls).toHaveLength(1)
      expect(h.watch.calls[0]!.dir).toBe(DEFAULT_ROOT)
      expect(h.watch.calls[0]!.recursive).toBe(true)
      await h.sub.unsubscribe()
    })
  })

  describe('event mapping', () => {
    it('maps change to update and rename by existence', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.stat.add('C:\\ws\\created.txt')
      h.emit('change', 'a.txt')
      h.emit('rename', 'created.txt')
      h.emit('rename', 'deleted.txt')
      await h.flush()
      expect(h.events).toEqual([
        { path: 'C:\\ws\\a.txt', type: 'update' },
        { path: 'C:\\ws\\created.txt', type: 'create' },
        { path: 'C:\\ws\\deleted.txt', type: 'delete' },
      ])
      await h.sub.unsubscribe()
    })

    it('reports nested paths with the real absolute path', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\sub\\new.txt')
      h.emit('rename', 'sub\\new.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\sub\\new.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('handles a directory rename as delete of the old and create of the new', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\newdir', true)
      h.emit('rename', 'olddir')
      h.emit('rename', 'newdir')
      await h.flush()
      expect(h.events).toEqual([
        { path: 'C:\\ws\\olddir', type: 'delete' },
        { path: 'C:\\ws\\newdir', type: 'create' },
      ])
      await h.sub.unsubscribe()
    })

    it('accepts Buffer filenames', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\b.txt')
      h.emit('change', Buffer.from('b.txt'))
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\b.txt', type: 'update' }])
      await h.sub.unsubscribe()
    })

    it('accepts an absolute filename and keeps it as reported', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\abs.txt')
      h.emit('rename', 'C:\\ws\\abs.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\abs.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('drops events outside the root', async () => {
      const h = await openHarness()
      h.stat.add('D:\\other\\x.txt')
      h.emit('rename', 'D:\\other\\x.txt')
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })

    it('keeps an appearance when a same-batch change follows it', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.emit('change', 'a.txt')
      h.emit('rename', 'a.txt')
      h.emit('change', 'a.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\a.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('lets delete win as the terminal state of a batch', async () => {
      const h = await openHarness()
      h.emit('change', 'a.txt')
      h.emit('rename', 'a.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\a.txt', type: 'delete' }])
      await h.sub.unsubscribe()
    })

    it('dedupes paths case-insensitively with the platform path key', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.emit('change', 'A.txt')
      h.emit('change', 'a.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\A.txt', type: 'update' }])
      expect(h.stat.calls).toEqual(['C:\\ws\\A.txt'])
      await h.sub.unsubscribe()
    })

    it('stats each unique path once per batch', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.emit('rename', 'a.txt')
      h.emit('rename', 'a.txt')
      h.emit('change', 'a.txt')
      h.emit('rename', 'A.txt')
      await h.flush()
      expect(h.stat.calls).toEqual(['C:\\ws\\a.txt'])
      expect(h.events).toEqual([{ path: 'C:\\ws\\a.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('does not fabricate updates for directories or missing paths', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\dir', true)
      h.emit('change', 'dir')
      h.emit('change', 'missing.txt')
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })

    it('bounds stat concurrency during a rename burst', async () => {
      const h = await openHarness({ maxPendingEvents: 1024 })
      h.stat.block()
      for (let i = 0; i < 100; i++) {
        h.stat.add(`C:\\ws\\f${i}.txt`)
        h.emit('rename', `f${i}.txt`)
      }
      await h.flush(30)
      expect(h.stat.maxInFlight).toBeLessThanOrEqual(16)
      expect(h.stat.maxInFlight).toBe(16)
      h.stat.release()
      await h.flush(100)
      expect(h.events).toHaveLength(100)
      await h.sub.unsubscribe()
    })
  })

  describe('excludes', () => {
    it('filters excluded folders and their descendants before stat', async () => {
      const h = await openHarness({ ignore: ['**/node_modules/**', '**/build'] })
      h.emit('change', 'node_modules\\pkg\\index.js')
      h.emit('change', 'build')
      h.emit('change', 'build\\deep\\out.js')
      await h.flush()
      expect(h.events).toEqual([])
      expect(h.stat.calls.filter((p) => p.includes('node_modules') || p.includes('build'))).toEqual(
        [],
      )
      await h.sub.unsubscribe()
    })

    it('treats a bare folder glob as excluding the whole subtree', async () => {
      const h = await openHarness({ ignore: ['generated'] })
      h.emit('change', 'generated')
      h.emit('change', 'generated\\a\\b.txt')
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })

    it('applies an updated ignore matcher in place and drops the stale queue', async () => {
      const h = await openHarness({ ignore: ['**/secret/**'] })
      h.stat.add('C:\\ws\\keep.txt')
      h.stat.add('C:\\ws\\other.txt')
      h.emit('change', 'keep.txt')
      h.sub.updateIgnore!(['**/keep.txt'])
      await h.flush()
      expect(h.events).toEqual([])

      h.emit('change', 'keep.txt')
      h.emit('change', 'other.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\other.txt', type: 'update' }])
      expect(h.watch.calls).toHaveLength(1)
      await h.sub.unsubscribe()
    })

    it('keeps pending events unaffected by an ignore update', async () => {
      const h = await openHarness({ ignore: ['**/secret/**'] })
      h.stat.add('C:\\ws\\keep.txt')
      h.emit('change', 'keep.txt')
      h.sub.updateIgnore!(['**/other/**'])
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\keep.txt', type: 'update' }])
      await h.sub.unsubscribe()
    })

    it('drops pending events newly excluded without leaking them', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\secret\\a.txt')
      h.emit('rename', 'secret\\a.txt')
      h.sub.updateIgnore!(['**/secret/**'])
      await h.flush()
      expect(h.events).toEqual([])
      expect(h.stat.calls).toEqual([])
      await h.sub.unsubscribe()
    })

    it('discards in-flight stat results taken under the old matcher', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\secret\\a.txt')
      h.stat.add('C:\\ws\\keep.txt')
      h.stat.block()
      h.emit('rename', 'secret\\a.txt')
      h.emit('rename', 'keep.txt')
      await h.flush(10)
      h.sub.updateIgnore!(['**/secret/**'])
      h.stat.release()
      await h.flush(50)
      expect(h.events).toEqual([{ path: 'C:\\ws\\keep.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })
  })

  describe('resync signals', () => {
    it('signals resync for a null filename', async () => {
      const h = await openHarness()
      h.emit('change', null)
      await h.flush()
      expect(h.events).toEqual([])
      expect(h.resyncs).toBe(1)
      await h.sub.unsubscribe()
    })

    it('signals resync for an empty filename', async () => {
      const h = await openHarness()
      h.emit('change', '')
      await h.flush()
      expect(h.resyncs).toBe(1)
      await h.sub.unsubscribe()
    })

    it('coalesces resync signals within one batch window', async () => {
      const h = await openHarness()
      h.emit('change', null)
      h.emit('change', '')
      await h.flush()
      expect(h.resyncs).toBe(1)
      await h.sub.unsubscribe()
    })

    it('preserves a pending resync across an in-flight ignore update', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.stat.block()
      h.emit('change', null)
      h.emit('rename', 'a.txt')
      await h.flush(10)
      h.sub.updateIgnore!(['**/ignored/**'])
      h.stat.release()
      await h.flush(20)
      expect(h.resyncs).toBe(1)
      expect(h.events).toEqual([{ path: 'C:\\ws\\a.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('signals resync instead of growing the queue past its capacity', async () => {
      const h = await openHarness({ maxPendingEvents: 4 })
      for (let i = 0; i < 10; i++) h.emit('change', `file${i}.txt`)
      await h.flush()
      expect(h.resyncs).toBe(1)
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })
  })

  describe('lifecycle', () => {
    it('drops late events and pending batches after unsubscribe', async () => {
      const h = await openHarness()
      h.emit('change', 'a.txt')
      await h.sub.unsubscribe()
      await h.flush()
      expect(h.events).toEqual([])
      h.emit('change', 'b.txt')
      await h.flush()
      expect(h.events).toEqual([])
      expect(h.watch.calls[0]!.handle.closed).toBe(true)
    })

    it('rearms after a handle error and resyncs the gap', async () => {
      const h = await openHarness({ rearmBaseDelayMs: 0 })
      h.fireError(new Error('io error'))
      await h.flush(20)
      expect(h.watch.calls).toHaveLength(2)
      expect(h.resyncs).toBe(1)

      h.stat.add('C:\\ws\\after.txt')
      h.emit('rename', 'after.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: 'C:\\ws\\after.txt', type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('ignores events from the dead handle after a rearm', async () => {
      const h = await openHarness({ rearmBaseDelayMs: 0 })
      h.fireError(new Error('io error'))
      await h.flush(20)
      h.emit('change', 'stale.txt', 0)
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })

    it('circuit-breaks a rearm storm even when events arrive between failures', async () => {
      const h = await openHarness({
        rearmBaseDelayMs: 0,
        rearmWindowMs: 60_000,
        maxRearms: 2,
      })
      h.stat.add('C:\\ws\\a.txt')

      h.fireError(new Error('io 1'))
      await h.flush(20)
      h.emit('change', 'a.txt')
      await h.flush()

      h.fireError(new Error('io 2'))
      await h.flush(20)
      h.emit('change', 'a.txt')
      await h.flush()

      h.fireError(new Error('io 3'))
      await h.flush(20)

      expect(h.watch.calls).toHaveLength(3)
      expect(h.errors).toHaveLength(1)
      expect(h.events.filter((e) => e.type === 'update')).toHaveLength(2)
      await h.sub.unsubscribe()
    })

    it('refills the rearm budget once the rolling window expires', async () => {
      const h = await openHarness({
        rearmBaseDelayMs: 0,
        rearmWindowMs: 40,
        maxRearms: 1,
      })
      h.fireError(new Error('io 1'))
      await h.flush(20)
      expect(h.watch.calls).toHaveLength(2)
      expect(h.errors).toEqual([])

      await h.flush(60)
      h.fireError(new Error('io 2'))
      await h.flush(20)
      expect(h.watch.calls).toHaveLength(3)
      expect(h.errors).toEqual([])
      await h.sub.unsubscribe()
    })

    it('drops in-flight classification after a handle error', async () => {
      const h = await openHarness({ rearmBaseDelayMs: 0 })
      h.stat.add('C:\\ws\\a.txt')
      h.stat.block()
      h.emit('rename', 'a.txt')
      await h.flush(10)
      h.fireError(new Error('io error'))
      h.stat.release()
      await h.flush(50)
      expect(h.events).toEqual([])
      expect(h.resyncs).toBe(1)
      expect(h.watch.calls).toHaveLength(2)
      await h.sub.unsubscribe()
    })

    it('drops in-flight classification after unsubscribe', async () => {
      const h = await openHarness()
      h.stat.add('C:\\ws\\a.txt')
      h.stat.block()
      h.emit('rename', 'a.txt')
      await h.flush(10)
      await h.sub.unsubscribe()
      h.stat.release()
      await h.flush(20)
      expect(h.events).toEqual([])
    })

    it('reports an error instead of rearming when the root disappeared', async () => {
      const h = await openHarness({ rearmBaseDelayMs: 0 })
      h.stat.remove(DEFAULT_ROOT)
      h.fireError(new Error('EPERM'))
      await h.flush(20)
      expect(h.watch.calls).toHaveLength(1)
      expect(h.errors).toHaveLength(1)
      expect(h.errors[0]!.message).toMatch(/no longer available|does not exist/)
      expect(h.resyncs).toBe(1)
      await h.sub.unsubscribe()
    })

    it('gives up after the bounded rearm budget and reports one error', async () => {
      const h = await openHarness({ rearmBaseDelayMs: 0, maxRearms: 2 })
      h.watch.failSubsequent = true
      h.fireError(new Error('io error'))
      await h.flush(30)
      expect(h.errors).toHaveLength(1)
      expect(h.watch.calls).toHaveLength(1)
      h.emit('change', 'never.txt')
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })
  })

  describe('root lifecycle', () => {
    it('reports root deletion, resyncs, and goes dead', async () => {
      const h = await openHarness()
      h.stat.remove(DEFAULT_ROOT)
      h.emit('rename', DEFAULT_ROOT)
      await h.flush(20)

      expect(h.events).toEqual([{ path: DEFAULT_ROOT, type: 'delete' }])
      expect(h.resyncs).toBe(1)
      expect(h.errors).toHaveLength(1)
      expect(h.errors[0]!.message).toMatch(/no longer available/)
      expect(h.watch.calls[0]!.handle.closed).toBe(true)

      h.emit('change', 'after.txt')
      await h.flush()
      expect(h.events).toHaveLength(1)
    })

    it('stops when the watched root is replaced by a file', async () => {
      const h = await openHarness()
      h.stat.add(DEFAULT_ROOT, false)
      h.emit('rename', DEFAULT_ROOT)
      await h.flush(20)
      expect(h.errors).toHaveLength(1)
      expect(h.resyncs).toBe(1)
      expect(h.watch.calls[0]!.handle.closed).toBe(true)
      await h.sub.unsubscribe()
    })

    it('only resyncs a root event while the root still exists', async () => {
      const h = await openHarness()
      h.emit('rename', DEFAULT_ROOT)
      await h.flush(20)
      expect(h.events).toEqual([])
      expect(h.resyncs).toBe(1)
      expect(h.errors).toEqual([])
      await h.sub.unsubscribe()
    })
  })

  describe('UNC paths', () => {
    const UNC_ROOT = '\\\\server\\share\\ws'

    it('joins UNC roots without collapsing the leading double slash', async () => {
      const h = await openHarness({ root: UNC_ROOT })
      h.stat.add(`${UNC_ROOT}\\dir\\a.txt`)
      h.emit('change', 'dir\\a.txt')
      await h.flush()
      expect(h.events).toEqual([{ path: `${UNC_ROOT}\\dir\\a.txt`, type: 'update' }])
      await h.sub.unsubscribe()
    })

    it('keeps absolute UNC event paths intact', async () => {
      const h = await openHarness({ root: UNC_ROOT })
      h.stat.add(`${UNC_ROOT}\\abs.txt`)
      h.emit('rename', `${UNC_ROOT}\\abs.txt`)
      await h.flush()
      expect(h.events).toEqual([{ path: `${UNC_ROOT}\\abs.txt`, type: 'create' }])
      await h.sub.unsubscribe()
    })

    it('matches excludes on UNC-relative paths', async () => {
      const h = await openHarness({ root: UNC_ROOT, ignore: ['**/skip/**'] })
      h.emit('change', 'skip\\a.txt')
      await h.flush()
      expect(h.events).toEqual([])
      await h.sub.unsubscribe()
    })
  })
})

// 真实 fs.watch 集成用例（仅 Windows；其余平台跳过）。

describe.skipIf(!IS_WINDOWS)(
  'windowsFsWatch (real fs.watch)',
  () => {
    let root: string | undefined
    let sub: WatcherBackendSubscription | undefined
    let events: WatcherBackendEvent[] = []
    let errors: Error[] = []

    const open = async (ignore: readonly string[] = []) => {
      root = mkTempDir('ue-watch-')
      events = []
      errors = []
      sub = await createWindowsWatcher().subscribe(
        root,
        ignore,
        (batch) => events.push(...batch),
        (error) => errors.push(error),
        () => {},
      )
      return root
    }

    const matches = (type: WatcherBackendEvent['type'], suffix: string) =>
      events.some((e) => e.type === type && getPathComparisonKey(e.path, 'win32').endsWith(suffix))

    const waitFor = async (predicate: () => boolean, timeoutMs = 8000): Promise<void> => {
      const start = Date.now()
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`timed out waiting for watcher event; saw ${JSON.stringify(events)}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }

    afterEach(async () => {
      await sub?.unsubscribe()
      sub = undefined
      if (root) removeDirWithRetry(root)
      root = undefined
    })

    it('reports nested create, update and delete', async () => {
      const dir = await open()
      await mkdir(path.join(dir, 'sub'), { recursive: true })
      await writeFile(path.join(dir, 'sub', 'a.txt'), 'one')
      await waitFor(() => matches('create', 'sub/a.txt'))

      await writeFile(path.join(dir, 'sub', 'a.txt'), 'two')
      await waitFor(() => matches('update', 'sub/a.txt'))

      await rm(path.join(dir, 'sub', 'a.txt'))
      await waitFor(() => matches('delete', 'sub/a.txt'))
      expect(errors).toEqual([])
    })

    it('reports file renames as delete + create', async () => {
      const dir = await open()
      await writeFile(path.join(dir, 'a.txt'), 'x')
      await waitFor(() => matches('create', 'a.txt'))

      await rename(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'))
      await waitFor(() => matches('delete', 'a.txt') && matches('create', 'b.txt'))
    })

    it('reports directory renames', async () => {
      const dir = await open()
      await mkdir(path.join(dir, 'd1'))
      await writeFile(path.join(dir, 'd1', 'x.txt'), 'x')
      await waitFor(() => matches('create', 'd1'))

      await rename(path.join(dir, 'd1'), path.join(dir, 'd2'))
      await waitFor(() => matches('delete', 'd1') && matches('create', 'd2'))
    })

    it('reports atomic saves (temp file renamed over the target)', async () => {
      const dir = await open()
      await writeFile(path.join(dir, 'doc.txt'), 'v1')
      await waitFor(() => matches('create', 'doc.txt'))

      await writeFile(path.join(dir, 'doc.tmp'), 'v2')
      await rename(path.join(dir, 'doc.tmp'), path.join(dir, 'doc.txt'))
      await waitFor(() => matches('create', 'doc.txt') || matches('update', 'doc.txt'))
    })

    it('hot-swaps excludes without rebuilding the handle', async () => {
      const dir = await open(['**/ignored/**'])
      await mkdir(path.join(dir, 'ignored'))
      await writeFile(path.join(dir, 'ignored', 'a.txt'), 'a')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(matches('create', 'ignored/a.txt')).toBe(false)

      sub!.updateIgnore!([])
      await writeFile(path.join(dir, 'ignored', 'b.txt'), 'b')
      await waitFor(() => matches('create', 'ignored/b.txt'))

      sub!.updateIgnore!(['**/ignored/**'])
      await writeFile(path.join(dir, 'ignored', 'c.txt'), 'c')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(matches('create', 'ignored/c.txt')).toBe(false)
    })

    it('survives rapid subscribe replacement while files change', async () => {
      const dir = await open()
      for (let i = 0; i < 5; i++) {
        await sub!.unsubscribe()
        sub = await createWindowsWatcher().subscribe(
          dir,
          [],
          (batch) => events.push(...batch),
          (error) => errors.push(error),
          () => {},
        )
        await writeFile(path.join(dir, `rapid-${i}.txt`), String(i))
      }
      await waitFor(() => matches('create', 'rapid-4.txt'))
      expect(errors).toEqual([])
    })

    it('tolerates quick create+delete of the same path', async () => {
      const dir = await open()
      await writeFile(path.join(dir, 'gone.txt'), 'x')
      await rm(path.join(dir, 'gone.txt'))
      await waitFor(() => matches('create', 'gone.txt') || matches('delete', 'gone.txt'))
      expect(errors).toEqual([])
    })
  },
  15_000,
)
