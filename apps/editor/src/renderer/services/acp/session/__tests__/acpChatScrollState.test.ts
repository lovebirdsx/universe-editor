/*---------------------------------------------------------------------------------------------
 *  Tests for acpChatScrollState.ts — the WORKSPACE-scoped durable store behind
 *  AcpChatViewStateCache. Covers the shape round-trip, LRU bound, schema
 *  rejection, workspace-scope switching, and the hydrate-before-write gate that
 *  keeps a cold-start save from clobbering the persisted row.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import {
  Emitter,
  Event,
  NoopTelemetryService,
  StorageScope,
  URI,
  type IStorageService,
  type IWorkspace,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { AcpChatScrollStateService } from '../acpChatScrollState.js'
import { AcpChatViewStateCache } from '../acpChatViewStateCache.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly buckets = new Map<StorageScope, Map<string, unknown>>([
    [StorageScope.GLOBAL, new Map()],
    [StorageScope.WORKSPACE, new Map()],
  ])
  readonly setCalls: Array<{ key: string; value: unknown; scope: StorageScope }> = []
  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope = this._onDidChangeWorkspaceScope.event
  async get<T = unknown>(
    key: string,
    scope: StorageScope = StorageScope.GLOBAL,
  ): Promise<T | undefined> {
    return this.buckets.get(scope)?.get(key) as T | undefined
  }
  async set(key: string, value: unknown, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.set(key, value)
    this.setCalls.push({ key, value, scope })
  }
  async remove(key: string, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.delete(key)
  }
  fireWorkspaceScopeChange(): void {
    this._onDidChangeWorkspaceScope.fire()
  }
}

/** Storage whose first read stays pending until `release()` — models cold-start hydration. */
class DeferredStorage extends FakeStorage {
  private _release!: () => void
  private readonly _gate = new Promise<void>((resolve) => {
    this._release = resolve
  })
  release(): void {
    this._release()
  }
  override async get<T = unknown>(key: string, scope?: StorageScope): Promise<T | undefined> {
    await this._gate
    return super.get<T>(key, scope)
  }
}

class FakeWorkspaceService implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  current: IWorkspace | null = makeFakeWorkspace('/work')
  readonly recent = []
  readonly onDidChangeRecent = Event.None
  readonly onDidChangeWorkspace = Event.None
  readonly whenReady: Promise<void> = Promise.resolve()
  async openFolder(): Promise<void> {}
  async closeFolder(): Promise<void> {}
  async clearRecent(): Promise<void> {}
  async removeRecent(): Promise<void> {}
}

function makeFakeWorkspace(path: string): IWorkspace {
  return { folder: URI.file(path), name: path }
}

function makeService(
  storage: IStorageService,
  workspace: IWorkspaceService = new FakeWorkspaceService(),
): AcpChatScrollStateService {
  return new AcpChatScrollStateService(
    storage,
    workspace,
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
}

afterEach(() => {
  AcpChatViewStateCache._resetForTests()
})

describe('AcpChatScrollStateService', () => {
  it('round-trips scrollTop / stuck / anchor through storage', async () => {
    const storage = new FakeStorage()
    const first = makeService(storage)
    try {
      await first.initialize()
      first.save('durable-1', {
        scrollTop: 420,
        stuck: false,
        anchor: { key: 'm:12', offset: 18, wireId: 'wire-1', index: 3 },
      })
      await first.flush()
    } finally {
      first.dispose()
    }

    const second = makeService(storage)
    try {
      await second.initialize()
      expect(second.get('durable-1')).toEqual({
        scrollTop: 420,
        stuck: false,
        anchor: { key: 'm:12', offset: 18, wireId: 'wire-1', index: 3 },
      })
      expect(storage.setCalls.at(-1)?.scope).toBe(StorageScope.WORKSPACE)
    } finally {
      second.dispose()
    }
  })

  it('keeps at most 100 entries, dropping the oldest', async () => {
    const storage = new FakeStorage()
    const first = makeService(storage)
    try {
      await first.initialize()
      for (let i = 0; i < 105; i++) {
        first.save(`s${i}`, { scrollTop: i, stuck: false })
      }
      await first.flush()
      const payload = storage.setCalls.at(-1)?.value as { entries: unknown[] }
      expect(payload.entries).toHaveLength(100)
    } finally {
      first.dispose()
    }

    const second = makeService(storage)
    try {
      await second.initialize()
      expect(second.get('s0')).toBeUndefined()
      expect(second.get('s4')).toBeUndefined()
      expect(second.get('s5')?.scrollTop).toBe(5)
      expect(second.get('s104')?.scrollTop).toBe(104)
    } finally {
      second.dispose()
    }
  })

  it('ignores an unrecognized schema instead of loading garbage', async () => {
    const storage = new FakeStorage()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.chatScrollState', {
      schemaVersion: 99,
      entries: [['s1', { scrollTop: 10, stuck: false, updatedAt: 1 }]],
    })
    const svc = makeService(storage)
    try {
      await svc.initialize()
      expect(svc.get('s1')).toBeUndefined()
    } finally {
      svc.dispose()
    }
  })

  it('drops entries with a malformed anchor but keeps valid siblings', async () => {
    const storage = new FakeStorage()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.chatScrollState', {
      schemaVersion: 1,
      entries: [
        ['bad', { scrollTop: 10, stuck: false, anchor: { key: 7, offset: 1 }, updatedAt: 1 }],
        ['good', { scrollTop: 20, stuck: true, updatedAt: 2 }],
      ],
    })
    const svc = makeService(storage)
    try {
      await svc.initialize()
      expect(svc.get('bad')).toBeUndefined()
      expect(svc.get('good')).toEqual({ scrollTop: 20, stuck: true })
    } finally {
      svc.dispose()
    }
  })

  it('reloads from the new bucket after a workspace swap', async () => {
    const storage = new FakeStorage()
    const workspace = new FakeWorkspaceService()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.chatScrollState', {
      schemaVersion: 1,
      entries: [['s1', { scrollTop: 100, stuck: false, updatedAt: 1 }]],
    })
    const svc = makeService(storage, workspace)
    try {
      await svc.initialize()
      expect(svc.get('s1')?.scrollTop).toBe(100)

      storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.chatScrollState', {
        schemaVersion: 1,
        entries: [['s1', { scrollTop: 200, stuck: true, updatedAt: 2 }]],
      })
      storage.fireWorkspaceScopeChange()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(svc.get('s1')).toEqual({ scrollTop: 200, stuck: true })
    } finally {
      svc.dispose()
    }
  })

  it('does not write before hydration and lets the pre-ready save win the merge', async () => {
    const storage = new DeferredStorage()
    storage.buckets.get(StorageScope.WORKSPACE)!.set('acp.chatScrollState', {
      schemaVersion: 1,
      entries: [['s1', { scrollTop: 10, stuck: true, updatedAt: 1 }]],
    })
    const svc = makeService(storage)
    try {
      // The constructor already kicked hydration; this save lands mid-load.
      svc.save('s1', { scrollTop: 99, stuck: false })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(storage.setCalls).toHaveLength(0)

      storage.release()
      await svc.initialize()
      expect(svc.get('s1')).toEqual({ scrollTop: 99, stuck: false })

      await svc.flush()
      const payload = storage.setCalls.at(-1)?.value as {
        entries: Array<[string, { scrollTop: number }]>
      }
      expect(payload.entries).toEqual([['s1', expect.objectContaining({ scrollTop: 99 })]])
    } finally {
      svc.dispose()
    }
  })

  it('remove() drops one entry and persists the smaller set', async () => {
    const storage = new FakeStorage()
    const svc = makeService(storage)
    try {
      await svc.initialize()
      svc.save('a', { scrollTop: 1, stuck: false })
      svc.save('b', { scrollTop: 2, stuck: false })
      await svc.flush()
      svc.remove('a')
      await svc.flush()
      expect(svc.get('a')).toBeUndefined()
      expect(svc.get('b')?.scrollTop).toBe(2)
      const payload = storage.setCalls.at(-1)?.value as { entries: unknown[] }
      expect(payload.entries).toHaveLength(1)
    } finally {
      svc.dispose()
    }
  })
})
