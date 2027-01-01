import { describe, expect, it, vi } from 'vitest'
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
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'
import {
  AcpSessionThroughputStore,
  InMemoryAcpSessionThroughputStore,
} from '../acpSessionThroughputStore.js'
import type { AcpSessionThroughputSnapshot } from '../acpSessionModel.js'

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly buckets = new Map<StorageScope, Map<string, unknown>>([
    [StorageScope.GLOBAL, new Map()],
    [StorageScope.WORKSPACE, new Map()],
  ])
  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope = this._onDidChangeWorkspaceScope.event
  async get<T = unknown>(key: string, scope = StorageScope.GLOBAL): Promise<T | undefined> {
    return this.buckets.get(scope)?.get(key) as T | undefined
  }
  async set(key: string, value: unknown, scope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.set(key, value)
  }
  async remove(key: string, scope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.delete(key)
  }
}

class FakeWorkspace implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  readonly current: IWorkspace = { folder: URI.file('/work'), name: 'work' }
  readonly recent = []
  readonly onDidChangeRecent = Event.None
  readonly onDidChangeWorkspace = Event.None
  readonly whenReady = Promise.resolve()
  async openFolder(): Promise<void> {}
  async closeFolder(): Promise<void> {}
  async clearRecent(): Promise<void> {}
  async removeRecent(): Promise<void> {}
}

function makeStore(storage = new FakeStorage()): AcpSessionThroughputStore {
  return new AcpSessionThroughputStore(
    storage,
    new FakeWorkspace(),
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
}

const SNAPSHOT: AcpSessionThroughputSnapshot = {
  modelStats: [{ model: 'claude-opus-5', genMs: 1000, estimatedTokens: 20 }],
  messages: [
    {
      role: 'agent',
      wireMessageId: 'w1',
      userAnchor: 'u1',
      metrics: { ttftMs: 300, genMs: 1000, estimatedTokens: 20, tokensPerSecond: 20 },
    },
  ],
  subagents: [{ parentToolCallId: 'task1', genMs: 500, estimatedTokens: 10, userAnchor: 'u1' }],
}

describe('AcpSessionThroughputStore', () => {
  it('persists schema v1 in workspace scope and reloads snapshots', async () => {
    vi.useFakeTimers()
    const storage = new FakeStorage()
    const first = makeStore(storage)
    await first.initialize()
    first.replaceSnapshot('sid-1', SNAPSHOT)
    await vi.advanceTimersByTimeAsync(110)

    const stored = storage.buckets.get(StorageScope.WORKSPACE)!.get('acp.sessionThroughput')
    expect(stored).toEqual({
      schemaVersion: 1,
      entries: [expect.objectContaining({ sessionId: 'sid-1', ...SNAPSHOT })],
    })

    const second = makeStore(storage)
    await second.initialize()
    expect(second.getSnapshot('sid-1')).toEqual(SNAPSHOT)

    second.removeSession('sid-1')
    expect(second.getSnapshot('sid-1')).toBeUndefined()
    vi.useRealTimers()
  })

  it('returns defensive copies', () => {
    const store = new InMemoryAcpSessionThroughputStore()
    store.replaceSnapshot('s', SNAPSHOT)
    const loaded = store.getSnapshot('s')!
    ;(loaded.messages[0]!.metrics as { tokensPerSecond?: number }).tokensPerSecond = 999
    expect(store.getSnapshot('s')).toEqual(SNAPSHOT)
  })

  it('drops malformed records instead of failing the whole snapshot', () => {
    const store = new InMemoryAcpSessionThroughputStore()
    store.replaceSnapshot('s', {
      modelStats: [
        { model: 'ok', genMs: 100, estimatedTokens: 5 },
        { model: '', genMs: 100, estimatedTokens: 5 },
        { model: 'neg', genMs: -1, estimatedTokens: 5 },
        { model: 'nan', genMs: Number.NaN, estimatedTokens: 5 },
      ],
      messages: [
        {
          scopeParentToolCallId: 'task1',
          role: 'agent',
          wireMessageId: 'w-ok',
          metrics: { ttftMs: 0, genMs: 500, estimatedTokens: 4, tokensPerSecond: 8, partial: true },
        },
        { role: 'agent', wireMessageId: '', metrics: { genMs: 500, estimatedTokens: 4 } },
        {
          role: 'agent',
          wireMessageId: 'bad-metrics',
          metrics: { genMs: 500, tokensPerSecond: 8 },
        },
        { role: 'user', wireMessageId: 'bad-role', metrics: { genMs: 500, estimatedTokens: 4 } },
        {
          role: 'agent',
          wireMessageId: 'bad-ttft',
          metrics: { ttftMs: -5, genMs: 500, estimatedTokens: 4 },
        },
      ],
      subagents: [
        { parentToolCallId: 'task1', genMs: 1000, estimatedTokens: 20 },
        { parentToolCallId: '', genMs: 1000, estimatedTokens: 20 },
        { parentToolCallId: 'bad', genMs: 1000, estimatedTokens: -1 },
      ],
    } as unknown as AcpSessionThroughputSnapshot)

    expect(store.getSnapshot('s')).toEqual({
      modelStats: [{ model: 'ok', genMs: 100, estimatedTokens: 5 }],
      messages: [
        {
          scopeParentToolCallId: 'task1',
          role: 'agent',
          wireMessageId: 'w-ok',
          metrics: {
            ttftMs: 0,
            genMs: 500,
            estimatedTokens: 4,
            tokensPerSecond: 8,
            partial: true,
          },
        },
      ],
      subagents: [{ parentToolCallId: 'task1', genMs: 1000, estimatedTokens: 20 }],
    })
  })

  it('removes empty snapshots', () => {
    const store = new InMemoryAcpSessionThroughputStore()
    store.replaceSnapshot('s', SNAPSHOT)
    store.replaceSnapshot('s', { modelStats: [], messages: [], subagents: [] })
    expect(store.getSnapshot('s')).toBeUndefined()
  })

  it('caps message and subagent records per session to the newest entries', () => {
    const store = new InMemoryAcpSessionThroughputStore()
    const messages = Array.from({ length: 300 }, (_, i) => ({
      role: 'agent' as const,
      wireMessageId: `w${i}`,
      metrics: { genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 },
    }))
    const subagents = Array.from({ length: 80 }, (_, i) => ({
      parentToolCallId: `task${i}`,
      genMs: 500,
      estimatedTokens: 4,
    }))
    store.replaceSnapshot('s', { modelStats: [], messages, subagents })
    const loaded = store.getSnapshot('s')!
    expect(loaded.messages).toHaveLength(256)
    expect(loaded.messages[0]?.wireMessageId).toBe('w44')
    expect(loaded.messages[255]?.wireMessageId).toBe('w299')
    expect(loaded.subagents).toHaveLength(64)
    expect(loaded.subagents[0]?.parentToolCallId).toBe('task16')
  })

  it('prunes partitions missing from the history and clears all data', () => {
    const store = new InMemoryAcpSessionThroughputStore()
    store.replaceSnapshot('keep', SNAPSHOT)
    store.replaceSnapshot('drop', SNAPSHOT)
    store.pruneMissingSessions(new Set(['keep']))
    expect(store.getSnapshot('keep')).toEqual(SNAPSHOT)
    expect(store.getSnapshot('drop')).toBeUndefined()
    store.clear()
    expect(store.getSnapshot('keep')).toBeUndefined()
  })

  it('evicts oldest partitions over the partition count budget', async () => {
    vi.useFakeTimers()
    const store = makeStore()
    await store.initialize()
    for (let i = 0; i < 205; i++) {
      vi.setSystemTime(1000 + i)
      store.replaceSnapshot(`sid-${i}`, SNAPSHOT)
    }
    await vi.advanceTimersByTimeAsync(110)
    expect(store.getSnapshot('sid-0')).toBeUndefined()
    expect(store.getSnapshot('sid-4')).toBeUndefined()
    expect(store.getSnapshot('sid-5')).toEqual(SNAPSHOT)
    expect(store.getSnapshot('sid-204')).toEqual(SNAPSHOT)
    vi.useRealTimers()
  })
})
