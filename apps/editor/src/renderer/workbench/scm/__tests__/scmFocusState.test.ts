import { beforeEach, describe, expect, it } from 'vitest'
import { Event, StorageScope, type IStorageService } from '@universe-editor/platform'
import {
  _resetScmFocusStateForTests,
  forgetScmFocusState,
  getHandledScmRevealTick,
  getScmFocusRegion,
  getScmFocusedPath,
  hasScmFocusState,
  hydrateScmFocusState,
  markScmRevealHandled,
  persistScmFocusState,
  rememberScmFocusRegion,
  rememberScmFocusedPath,
} from '../scmFocusState.js'

const REPO = 'D:/repo'
const KEY = `scm/focusState/${REPO}`

function makeStorage() {
  const data = new Map<string, unknown>()
  const getCalls: Array<{ key: string; scope: StorageScope | undefined }> = []
  const setCalls: Array<{ key: string; value: unknown; scope: StorageScope | undefined }> = []
  let failSet = false
  const storage: IStorageService = {
    _serviceBrand: undefined,
    async get<T>(key: string, scope?: StorageScope): Promise<T | undefined> {
      getCalls.push({ key, scope })
      return data.get(key) as T | undefined
    },
    async set(key: string, value: unknown, scope?: StorageScope) {
      if (failSet) throw new Error('write failed')
      setCalls.push({ key, value, scope })
      data.set(key, value)
    },
    async remove(key: string) {
      data.delete(key)
    },
    onDidChangeWorkspaceScope: Event.None,
  }
  return {
    storage,
    data,
    getCalls,
    setCalls,
    setFail: (value: boolean) => {
      failSet = value
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => _resetScmFocusStateForTests())

describe('scmFocusState', () => {
  it('defaults a new repository to the commit input', () => {
    expect(getScmFocusRegion('D:/repo')).toBe('input')
    expect(getScmFocusedPath('D:/repo')).toBeUndefined()
  })

  it('remembers the region and the focused file independently', () => {
    rememberScmFocusRegion('D:/repo', 'tree')
    rememberScmFocusedPath('D:/repo', 'D:/repo/a.ts')

    expect(getScmFocusRegion('D:/repo')).toBe('tree')
    expect(getScmFocusedPath('D:/repo')).toBe('D:/repo/a.ts')

    // Returning to the input keeps the row memory for the next tree visit.
    rememberScmFocusRegion('D:/repo', 'input')
    expect(getScmFocusRegion('D:/repo')).toBe('input')
    expect(getScmFocusedPath('D:/repo')).toBe('D:/repo/a.ts')
  })

  it('keeps memory per repository', () => {
    rememberScmFocusRegion('D:/a', 'tree')
    rememberScmFocusedPath('D:/a', 'D:/a/x.ts')

    expect(getScmFocusRegion('D:/b')).toBe('input')
    expect(getScmFocusedPath('D:/b')).toBeUndefined()
    expect(getScmFocusedPath('D:/a')).toBe('D:/a/x.ts')
  })

  it('advances the handled reveal tick monotonically', () => {
    expect(getHandledScmRevealTick()).toBe(0)
    markScmRevealHandled(3)
    expect(getHandledScmRevealTick()).toBe(3)
    markScmRevealHandled(2)
    expect(getHandledScmRevealTick()).toBe(3)
  })

  it('reset clears memory and the tick', () => {
    rememberScmFocusRegion('D:/repo', 'tree')
    rememberScmFocusedPath('D:/repo', 'D:/repo/a.ts')
    markScmRevealHandled(7)

    _resetScmFocusStateForTests()

    expect(getScmFocusRegion('D:/repo')).toBe('input')
    expect(getScmFocusedPath('D:/repo')).toBeUndefined()
    expect(getHandledScmRevealTick()).toBe(0)
  })

  it('hydrates the persisted region and path from WORKSPACE storage', async () => {
    const { storage, data, getCalls, setCalls } = makeStorage()
    data.set(KEY, { region: 'tree', focusedPath: 'D:/repo/a.ts' })

    expect(hasScmFocusState(REPO)).toBe(false)
    await hydrateScmFocusState(storage, REPO)

    expect(hasScmFocusState(REPO)).toBe(true)
    expect(getScmFocusRegion(REPO)).toBe('tree')
    expect(getScmFocusedPath(REPO)).toBe('D:/repo/a.ts')
    expect(getCalls).toEqual([{ key: KEY, scope: StorageScope.WORKSPACE }])

    // Re-persisting the hydrated state is a no-op.
    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(0)
  })

  it('hydrate falls back to the defaults when storage has no or invalid records', async () => {
    const empty = makeStorage()
    await hydrateScmFocusState(empty.storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('input')
    expect(getScmFocusedPath(REPO)).toBeUndefined()

    _resetScmFocusStateForTests()
    const corrupt = makeStorage()
    corrupt.data.set(KEY, { region: 'bogus', focusedPath: 42 })
    await hydrateScmFocusState(corrupt.storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('input')
    expect(getScmFocusedPath(REPO)).toBeUndefined()
  })

  it('hydrate merges pre-hydration interactions over the persisted record', async () => {
    const { storage, data, getCalls } = makeStorage()
    data.set(KEY, { region: 'input', focusedPath: 'D:/repo/stored.ts' })
    rememberScmFocusRegion(REPO, 'tree')

    await hydrateScmFocusState(storage, REPO)

    expect(getCalls).toHaveLength(1)
    expect(getScmFocusRegion(REPO)).toBe('tree')
    expect(getScmFocusedPath(REPO)).toBe('D:/repo/stored.ts')
  })

  it('defers writes until hydration merges pending interactions', async () => {
    const { storage, data, setCalls } = makeStorage()
    data.set(KEY, { region: 'input', focusedPath: 'D:/repo/stored.ts' })
    rememberScmFocusRegion(REPO, 'tree')
    rememberScmFocusedPath(REPO, 'D:/repo/memory.ts')

    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(0)

    await hydrateScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(1)
    expect(data.get(KEY)).toEqual({ region: 'tree', focusedPath: 'D:/repo/memory.ts' })
  })

  it('persists region and path under the per-repo key and dedupes identical writes', async () => {
    const { storage, data, setCalls } = makeStorage()
    await hydrateScmFocusState(storage, REPO)
    rememberScmFocusRegion(REPO, 'tree')
    rememberScmFocusedPath(REPO, 'D:/repo/a.ts')

    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(1)
    expect(setCalls[0]).toEqual({
      key: KEY,
      value: { region: 'tree', focusedPath: 'D:/repo/a.ts' },
      scope: StorageScope.WORKSPACE,
    })
    expect(data.get(KEY)).toEqual({ region: 'tree', focusedPath: 'D:/repo/a.ts' })

    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(1)

    rememberScmFocusRegion(REPO, 'input')
    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(2)
    expect(data.get(KEY)).toEqual({ region: 'input', focusedPath: 'D:/repo/a.ts' })
  })

  it('ignores unhydrated or empty repos and swallows write failures', async () => {
    const { storage, setCalls, setFail } = makeStorage()
    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(0)

    await hydrateScmFocusState(storage, REPO)
    rememberScmFocusRegion(REPO, 'tree')
    setFail(true)
    expect(() => persistScmFocusState(storage, REPO)).not.toThrow()
    await flushMicrotasks()

    setFail(false)
    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(1)
  })

  it('reset clears hydrated state and write dedup caches', async () => {
    const { storage, data, setCalls } = makeStorage()
    data.set(KEY, { region: 'tree' })
    await hydrateScmFocusState(storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('tree')

    data.set(KEY, { region: 'input' })
    _resetScmFocusStateForTests()
    expect(hasScmFocusState(REPO)).toBe(false)
    await hydrateScmFocusState(storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('input')

    rememberScmFocusRegion(REPO, 'tree')
    persistScmFocusState(storage, REPO)
    expect(setCalls).toHaveLength(1)

    _resetScmFocusStateForTests()
    data.set(KEY, { region: 'input' })
    await hydrateScmFocusState(storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('input')
  })

  it('forgets cached state when the workspace bucket switches', async () => {
    const { storage, data } = makeStorage()
    data.set(KEY, { region: 'tree', focusedPath: 'D:/repo/a.ts' })
    await hydrateScmFocusState(storage, REPO)
    rememberScmFocusedPath(REPO, 'D:/repo/b.ts')

    forgetScmFocusState(REPO)
    expect(hasScmFocusState(REPO)).toBe(false)
    expect(getScmFocusRegion(REPO)).toBe('input')

    data.set(KEY, { region: 'input', focusedPath: 'D:/repo/c.ts' })
    await hydrateScmFocusState(storage, REPO)
    expect(getScmFocusRegion(REPO)).toBe('input')
    expect(getScmFocusedPath(REPO)).toBe('D:/repo/c.ts')
  })
})
