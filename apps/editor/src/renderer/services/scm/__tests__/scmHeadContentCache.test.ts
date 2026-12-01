import { describe, expect, it, vi } from 'vitest'
import { ScmHeadContentCache } from '../scmHeadContentCache.js'

describe('ScmHeadContentCache', () => {
  it('fetches a given (provider, path, HEAD) once', async () => {
    const fetch = vi.fn(async () => 'head content')
    const cache = new ScmHeadContentCache(fetch, { concurrency: 4 })

    expect(await cache.get('git', 'a', 'rev1', 'X:/a.ts')).toBe('head content')
    expect(await cache.get('git', 'a', 'rev1', 'X:/a.ts')).toBe('head content')
    expect(fetch).toHaveBeenCalledTimes(1)

    await cache.get('git', 'a', 'rev2', 'X:/a.ts')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('shares one in-flight request', async () => {
    let resolveFetch: ((value: string) => void) | undefined
    const fetch = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const cache = new ScmHeadContentCache(fetch, { concurrency: 4 })

    const first = cache.get('git', 'a', 'rev1', 'X:/a.ts')
    const second = cache.get('git', 'a', 'rev1', 'X:/a.ts')
    resolveFetch?.('content')
    expect(await first).toBe('content')
    expect(await second).toBe('content')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('caches a null baseline but never caches an unavailable command', async () => {
    const fetch = vi.fn(async () => null as string | null | undefined)
    const cache = new ScmHeadContentCache(fetch)
    await cache.get('git', 'a', 'rev1', 'X:/a.ts')
    await cache.get('git', 'a', 'rev1', 'X:/a.ts')
    expect(fetch).toHaveBeenCalledTimes(1)

    const missing = vi.fn(async () => undefined as string | null | undefined)
    const healing = new ScmHeadContentCache(missing)
    await healing.get('git', 'b', 'rev1', 'X:/b.ts')
    await healing.get('git', 'b', 'rev1', 'X:/b.ts')
    expect(missing).toHaveBeenCalledTimes(2)
  })

  it('does not let an in-flight fetch repopulate the cache after clear', async () => {
    const pending: Array<(value: string) => void> = []
    const fetch = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          pending.push(resolve)
        }),
    )
    const cache = new ScmHeadContentCache(fetch, { concurrency: 4 })

    const stale = cache.get('perforce', 'a', undefined, 'X:/a.ts')
    cache.clear()
    const fresh = cache.get('perforce', 'a', undefined, 'X:/a.ts')
    expect(fetch).toHaveBeenCalledTimes(2)

    pending[1]?.('fresh')
    expect(await fresh).toBe('fresh')
    pending[0]?.('stale')
    expect(await stale).toBe('stale')
    // The old fetch finished last but must not overwrite the fresh entry.
    expect(await cache.get('perforce', 'a', undefined, 'X:/a.ts')).toBe('fresh')
  })

  it('evicts oldest entries past the byte budget', async () => {
    const cache = new ScmHeadContentCache(async (_provider, path) => path.repeat(4), {
      maxBytes: 10,
    })
    await cache.get('git', 'a', 'rev1', 'aa')
    await cache.get('git', 'b', 'rev1', 'bb')
    await cache.get('git', 'c', 'rev1', 'cc')
    expect(cache.retainedBytes).toBeLessThanOrEqual(10)
    cache.clear()
    expect(cache.retainedBytes).toBe(0)
  })
})
