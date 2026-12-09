/*---------------------------------------------------------------------------------------------
 *  rename 分类的行为测试：用模拟的 node:fs.watch 回调驱动真实事件处理路径，
 *  验证探测异步、按路径合并、并发有界，以及 watcher 撤销后迟到事件被丢弃。
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Emitter, URI, type IFileChangeEvent } from '@universe-editor/platform'
import type { WatcherProcessClient } from '@universe-editor/node-services'
import { mkTempDir, removeDirWithRetry } from '@universe-editor/temp-root'

type WatchListener = (event: 'rename' | 'change', filename: string | null) => void

const mocks = vi.hoisted(() => ({
  watchers: [] as Array<{
    listener: (event: 'rename' | 'change', filename: string | null) => void
    error: ((err: unknown) => void) | null
    closed: boolean
  }>,
  probes: [] as Array<{
    fsPath: string
    settled: boolean
    resolve: () => void
    reject: (err: unknown) => void
  }>,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    watch: vi.fn((_path: string, _options: unknown, listener: WatchListener) => {
      const entry: {
        listener: WatchListener
        error: ((err: unknown) => void) | null
        closed: boolean
      } = { listener, error: null, closed: false }
      mocks.watchers.push(entry)
      const watcher = {
        on: (event: string, handler: (err: unknown) => void) => {
          if (event === 'error') entry.error = handler
          return watcher
        },
        close: () => {
          entry.closed = true
        },
      }
      return watcher
    }),
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    access: vi.fn(
      (fsPath: string) =>
        new Promise<void>((resolve, reject) => {
          mocks.probes.push({ fsPath, settled: false, resolve, reject })
        }),
    ),
  }
})

import { FileWatcherMainService } from '../fileWatcherMainService.js'

describe('FileWatcherMainService rename 分类（fs.watch 行为）', () => {
  let hostEvents: Emitter<{ id: number; events: { path: string; type: 'update' }[] }>

  function createStubHost() {
    return {
      allocateId: () => 1,
      watch: vi.fn(async () => {}),
      unwatch: vi.fn(async () => {}),
      onFileEvents: hostEvents.event,
      onWatchError: new Emitter<never>().event,
      onDidRestart: new Emitter<void>().event,
    }
  }

  let svc: FileWatcherMainService
  let events: IFileChangeEvent[]
  let sub: { dispose(): void }
  let tempRoot: string

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.watchers.length = 0
    mocks.probes.length = 0
    hostEvents = new Emitter()
    svc = new FileWatcherMainService(createStubHost() as unknown as WatcherProcessClient)
    events = []
    sub = svc.onDidChangeFiles((batch) => events.push(...batch))
    tempRoot = mkTempDir('universe-editor-rename-')
  })

  afterEach(async () => {
    sub.dispose()
    svc.dispose()
    removeDirWithRetry(tempRoot)
  })

  async function armRootFilesWatcher() {
    await svc.watch(URI.file(tempRoot), {
      scopes: [URI.file(join(tempRoot, 'Client'))],
      includeRootFiles: true,
    })
    const watcher = mocks.watchers[0]
    expect(watcher).toBeDefined()
    return watcher!
  }

  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

  async function drainProbes(exists: boolean) {
    for (;;) {
      const probe = mocks.probes.find((p) => !p.settled)
      if (!probe) return
      probe.settled = true
      if (exists) probe.resolve()
      else probe.reject(new Error('ENOENT'))
      await tick()
    }
  }

  it('rename 回调不同步探测，异步分类为 added', async () => {
    const watcher = await armRootFilesWatcher()
    vi.mocked(existsSync).mockClear()

    watcher.listener('rename', 'new.txt')
    // 旧实现在这里同步 existsSync；新实现只排队异步探测。
    expect(vi.mocked(existsSync)).not.toHaveBeenCalled()
    expect(mocks.probes).toHaveLength(1)
    expect(mocks.probes[0]!.fsPath).toBe(join(tempRoot, 'new.txt'))

    await drainProbes(true)
    svc._flushForTests()
    expect(events).toEqual([{ resource: URI.file(join(tempRoot, 'new.txt')), type: 'added' }])
  })

  it('change 取消在途 rename，旧探测结果不覆盖', async () => {
    const watcher = await armRootFilesWatcher()

    watcher.listener('rename', 'a.txt')
    expect(mocks.probes).toHaveLength(1)
    watcher.listener('change', 'a.txt')

    await drainProbes(true)
    svc._flushForTests()
    expect(events).toEqual([{ resource: URI.file(join(tempRoot, 'a.txt')), type: 'modified' }])
  })

  it('另一来源报告同一文件时，旧探测不能用不同的路径拼写覆盖新状态', async () => {
    const watcher = await armRootFilesWatcher()
    const path = join(tempRoot, 'a.txt')
    const alternate = `${URI.file(tempRoot).fsPath}/./a.txt`
    watcher.listener('rename', 'a.txt')
    hostEvents.fire({ id: 1, events: [{ path: alternate, type: 'update' }] })

    svc._flushForTests()
    expect(events.map((ev) => ev.type)).toEqual(['modified'])
    await drainProbes(false)
    svc._flushForTests()
    expect(events).toHaveLength(1)
    expect(mocks.probes[0]!.fsPath).toBe(path)
  })

  it('慢探测不延迟无关 change', async () => {
    const watcher = await armRootFilesWatcher()

    watcher.listener('rename', 'slow.txt')
    watcher.listener('change', 'fast.txt')
    svc._flushForTests()
    expect(events).toEqual([{ resource: URI.file(join(tempRoot, 'fast.txt')), type: 'modified' }])

    await drainProbes(false)
  })

  it('重复 rename 合并为有界次数的探测', async () => {
    const watcher = await armRootFilesWatcher()

    watcher.listener('rename', 'a.txt')
    watcher.listener('rename', 'a.txt')
    watcher.listener('rename', 'a.txt')
    // 同一路径同时只有一个在途探测。
    expect(mocks.probes).toHaveLength(1)

    await drainProbes(true)
    svc._flushForTests()
    expect(events).toEqual([{ resource: URI.file(join(tempRoot, 'a.txt')), type: 'added' }])
  })

  it('并发有界：最多 8 个在途探测', async () => {
    const watcher = await armRootFilesWatcher()

    for (let i = 0; i < 50; i++) watcher.listener('rename', `f-${i}.txt`)
    expect(mocks.probes).toHaveLength(8)

    await drainProbes(true)
  })

  it('积压溢出时请求重扫而不是静默丢事件', async () => {
    const watcher = await armRootFilesWatcher()
    let restarts = 0
    const restartSub = svc.onDidRestart(() => restarts++)

    for (let i = 0; i < 1100; i++) watcher.listener('rename', `f-${i}.txt`)
    expect(mocks.probes).toHaveLength(8)
    // 溢出期间先不重扫：此时重扫覆盖不到之后继续丢弃的事件。
    expect(restarts).toBe(0)

    await drainProbes(true)
    // 排空后统一重扫一次，覆盖整轮溢出。
    expect(restarts).toBe(1)

    restartSub.dispose()
  })

  it('unwatch 后迟到的 fs.watch 回调不再发事件', async () => {
    const watcher = await armRootFilesWatcher()
    await svc.unwatch()

    vi.mocked(existsSync).mockClear()
    watcher.listener('rename', 'late.txt')
    expect(vi.mocked(existsSync)).not.toHaveBeenCalled()
    expect(mocks.probes).toHaveLength(0)
    svc._flushForTests()
    expect(events).toEqual([])
  })

  it('移除外部文件夹订阅后，旧探测与迟到回调都不发事件', async () => {
    const outRoot = mkTempDir('universe-editor-out-rename-')
    try {
      await svc.addOutOfWorkspaceFolder(URI.file(outRoot))
      const watcher = mocks.watchers[0]
      expect(watcher).toBeDefined()
      watcher!.listener('rename', 'a.txt')
      expect(mocks.probes).toHaveLength(1)

      await svc.removeOutOfWorkspaceFolder(URI.file(outRoot))
      // 在途探测被取消；迟到回调也因 watcher 代次失效被丢弃。
      await drainProbes(true)
      watcher!.listener('rename', 'late.txt')
      expect(mocks.probes).toHaveLength(1)
      watcher!.error?.(new Error('late error'))
      expect(mocks.watchers).toHaveLength(1)
      svc._flushForTests()
      expect(events).toEqual([])
    } finally {
      removeDirWithRetry(outRoot)
    }
  })
})
