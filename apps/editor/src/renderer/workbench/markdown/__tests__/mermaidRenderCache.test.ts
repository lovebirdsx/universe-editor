import { describe, expect, it } from 'vitest'
import type { MermaidSubgraphInfo } from '@universe-editor/mermaid-runtime'
import {
  MERMAID_RENDER_CACHE_DEFAULT_MAX_MB,
  MERMAID_RENDER_POOL_LIMITS,
  MermaidRenderPool,
  mermaidRenderKey,
  resolveMermaidRenderCacheMaxSizeBytes,
  type MermaidRenderArtifact,
} from '../mermaidRenderCache.js'

const NO_SUBGRAPHS: readonly MermaidSubgraphInfo[] = []

function artifact(
  source: string,
  svg: string,
  theme: 'default' | 'dark' = 'default',
): MermaidRenderArtifact {
  return {
    key: mermaidRenderKey(source, theme),
    source,
    theme,
    svg,
    subgraphs: NO_SUBGRAPHS,
  }
}

describe('MermaidRenderPool', () => {
  it('leases an idle artifact exclusively and takes it back after release', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('graph TD; A-->B', '<svg id="one"/>')

    pool.adopt(rendered).release()

    const first = pool.acquireIdle(rendered.key)
    expect(first?.artifact).toBe(rendered)
    expect(pool.acquireIdle(rendered.key)).toBeUndefined()

    first?.release()
    expect(pool.acquireIdle(rendered.key)?.artifact).toBe(rendered)
  })

  it('keeps same-key idle copies from separate renders and ignores repeated releases', () => {
    const pool = new MermaidRenderPool()
    const first = artifact('same', '<svg id="one"/>')
    const second = artifact('same', '<svg id="two"/>')
    const lease = pool.adopt(first)

    lease.release()
    lease.release()
    pool.adopt(second).release()

    expect(pool._idleCount()).toBe(2)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(first)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(second)
    expect(pool.acquireIdle(first.key)).toBeUndefined()
    expect(pool._idleBytesForTests()).toBe(0)
  })

  it('keeps source and theme apart', () => {
    const pool = new MermaidRenderPool()
    const light = artifact('graph TD; A-->B', '<svg/>')
    const dark = artifact('graph TD; A-->B', '<svg/>', 'dark')
    const otherSource = artifact('graph TD; A-->C', '<svg/>')

    pool.adopt(light).release()
    pool.adopt(dark).release()
    pool.adopt(otherSource).release()

    expect(pool._idleCount()).toBe(3)
    expect(pool.acquireIdle(light.key)?.artifact).toBe(light)
    expect(pool.acquireIdle(dark.key)?.artifact).toBe(dark)
    expect(pool.acquireIdle(otherSource.key)?.artifact).toBe(otherSource)
  })

  it('evicts the least recently returned idle artifact when full', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 1000,
      maxIdleEntries: 2,
      maxArtifactBytes: 1000,
    })
    const a = artifact('a', '<svg/>')
    const b = artifact('b', '<svg/>')
    const c = artifact('c', '<svg/>')

    pool.adopt(a).release()
    pool.adopt(b).release()
    pool.acquireIdle(a.key)?.release()
    pool.adopt(c).release()

    expect(pool.acquireIdle(b.key)).toBeUndefined()
    expect(pool.acquireIdle(a.key)?.artifact).toBe(a)
    expect(pool.acquireIdle(c.key)?.artifact).toBe(c)
  })

  it('does not evict existing entries for an oversized artifact', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 20,
      maxIdleEntries: 2,
      maxArtifactBytes: 20,
    })
    const small = artifact('a', '<svg/>')
    const large = artifact('large', '<svg>' + 'x'.repeat(20) + '</svg>')

    pool.adopt(small).release()
    pool.adopt(large).release()

    expect(pool._idleCount()).toBe(1)
    expect(pool.acquireIdle(small.key)?.artifact).toBe(small)
    expect(pool.acquireIdle(large.key)).toBeUndefined()
  })

  it('enforces the byte budget using source and SVG size', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 40,
      maxIdleEntries: 10,
      maxArtifactBytes: 40,
    })
    const a = artifact('a', '<svg>12345</svg>')
    const b = artifact('b', '<svg>67890</svg>')

    pool.adopt(a).release()
    pool.adopt(b).release()

    expect(pool._idleCount()).toBe(1)
    expect(pool._idleBytesForTests()).toBeLessThanOrEqual(40)
    expect(pool.acquireIdle(a.key)).toBeUndefined()
    expect(pool.acquireIdle(b.key)?.artifact).toBe(b)
  })

  it('tracks hits and renders and ignores releases from before a clear', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    const lease = pool.adopt(rendered)

    expect(pool.stats()).toEqual({ hits: 0, renders: 1, idle: 0 })
    lease.release()
    const reacquired = pool.acquireIdle(rendered.key)
    expect(reacquired?.artifact).toBe(rendered)
    expect(pool.stats()).toEqual({ hits: 1, renders: 1, idle: 0 })

    pool.clear()
    reacquired?.release()
    expect(pool.stats()).toEqual({ hits: 0, renders: 0, idle: 0 })
    expect(pool.acquireIdle(rendered.key)).toBeUndefined()
  })

  it('lets a same-commit takeover lease a suspended artifact before it reaches idle', async () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('same', '<svg id="one"/>')
    const lease = pool.adopt(rendered)

    lease.suspend()
    expect(pool._idleCount()).toBe(0)

    const takeover = pool.acquireIdle(rendered.key)
    expect(takeover?.artifact).toBe(rendered)
    expect(pool.stats()).toEqual({ hits: 1, renders: 1, idle: 0 })

    await Promise.resolve()
    expect(pool._idleCount()).toBe(0)
    takeover?.release()
    expect(pool.acquireIdle(rendered.key)?.artifact).toBe(rendered)
  })

  it('returns an unclaimed suspended artifact to idle in a microtask', async () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    pool.adopt(rendered).suspend()

    expect(pool._idleCount()).toBe(0)
    await Promise.resolve()
    expect(pool._idleCount()).toBe(1)
    expect(pool.stats().hits).toBe(0)
  })

  it('resumes the exact suspended artifact and ignores a repeat suspend', async () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    const lease = pool.adopt(rendered)
    const hold = lease.suspend()

    lease.release()
    const resumed = hold.resume()
    expect(resumed?.artifact).toBe(rendered)
    expect(pool.acquireIdle(rendered.key)).toBeUndefined()
    expect(hold.resume()).toBeUndefined()

    resumed?.release()
    expect(pool.acquireIdle(rendered.key)?.artifact).toBe(rendered)
    await Promise.resolve()
  })

  it('does not resume an artifact another mount already took', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    const hold = pool.adopt(rendered).suspend()
    const taken = pool.acquireIdle(rendered.key)

    expect(taken?.artifact).toBe(rendered)
    expect(hold.resume()).toBeUndefined()
  })

  it('hands multiple suspended artifacts with the same key out separately', () => {
    const pool = new MermaidRenderPool()
    const first = artifact('same', '<svg id="one"/>')
    const second = artifact('same', '<svg id="two"/>')
    pool.adopt(first).suspend()
    pool.adopt(second).suspend()

    const a = pool.acquireIdle(first.key)
    const b = pool.acquireIdle(first.key)
    expect(a?.artifact).toBe(first)
    expect(b?.artifact).toBe(second)
    expect(pool.acquireIdle(first.key)).toBeUndefined()
  })

  it('keeps same-key artifacts separate after suspended leases settle to idle', async () => {
    const pool = new MermaidRenderPool()
    const first = artifact('same', '<svg id="one"/>')
    const second = artifact('same', '<svg id="two"/>')
    pool.adopt(first).suspend()
    pool.adopt(second).suspend()
    await Promise.resolve()

    expect(pool._idleCount()).toBe(2)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(first)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(second)
    expect(pool.acquireIdle(first.key)).toBeUndefined()
    expect(pool.stats()).toEqual({ hits: 2, renders: 2, idle: 0 })
  })

  it('evicts same-key idle copies individually against the shared entry budget', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 1000,
      maxIdleEntries: 1,
      maxArtifactBytes: 1000,
    })
    const first = artifact('same', '<svg id="one"/>')
    const second = artifact('same', '<svg id="two"/>')

    pool.adopt(first).release()
    pool.adopt(second).release()

    expect(pool._idleCount()).toBe(1)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(second)
    expect(pool._idleBytesForTests()).toBe(0)
  })

  it('drops suspended artifacts on clear', async () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    const hold = pool.adopt(rendered).suspend()

    pool.clear()
    expect(pool.acquireIdle(rendered.key)).toBeUndefined()
    expect(hold.resume()).toBeUndefined()
    await Promise.resolve()
    expect(pool._idleCount()).toBe(0)
  })

  it('does not suspend artifacts the pool would not cache', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 0,
      maxIdleEntries: 10,
      maxArtifactBytes: 10,
    })
    const rendered = artifact('a', '<svg/>')
    const hold = pool.adopt(rendered).suspend()

    expect(pool.acquireIdle(rendered.key)).toBeUndefined()
    expect(hold.resume()).toBeUndefined()
    expect(pool._idleCount()).toBe(0)
  })

  it('defaults the idle budget to 64 MiB', () => {
    expect(MERMAID_RENDER_CACHE_DEFAULT_MAX_MB).toBe(64)
    expect(MERMAID_RENDER_POOL_LIMITS.maxIdleBytes).toBe(64 * 1024 * 1024)
    expect(new MermaidRenderPool().limits().maxIdleBytes).toBe(64 * 1024 * 1024)
  })

  it('shrinks the idle pool FIFO when the byte budget is lowered', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 1000,
      maxIdleEntries: 10,
      maxArtifactBytes: 1000,
    })
    const a = artifact('a', '<svg/>')
    const b = artifact('b', '<svg/>')
    const c = artifact('c', '<svg/>')

    pool.adopt(a).release()
    pool.adopt(b).release()
    pool.adopt(c).release()
    pool.setMaxIdleBytes(28)

    expect(pool._idleCount()).toBe(2)
    expect(pool._idleBytesForTests()).toBe(28)
    expect(pool.acquireIdle(a.key)).toBeUndefined()
    expect(pool.acquireIdle(b.key)?.artifact).toBe(b)
    expect(pool.acquireIdle(c.key)?.artifact).toBe(c)
  })

  it('drops idle artifacts larger than the new budget', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 1000,
      maxIdleEntries: 10,
      maxArtifactBytes: 1000,
    })
    const small = artifact('a', '<svg/>')
    const large = artifact('large', '<svg>12345</svg>')

    pool.adopt(small).release()
    pool.adopt(large).release()
    pool.setMaxIdleBytes(30)

    expect(pool._idleCount()).toBe(1)
    expect(pool.acquireIdle(large.key)).toBeUndefined()
    expect(pool.acquireIdle(small.key)?.artifact).toBe(small)

    pool.adopt(large).release()
    expect(pool._idleCount()).toBe(0)
  })

  it('treats a zero budget as disabled, including zero-byte artifacts', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('a', '<svg/>')
    const empty = artifact('', '')

    pool.adopt(rendered).release()
    pool.setMaxIdleBytes(0)
    expect(pool._idleCount()).toBe(0)
    expect(pool._idleBytesForTests()).toBe(0)

    pool.adopt(rendered).release()
    pool.adopt(empty).release()
    expect(pool._idleCount()).toBe(0)
  })

  it('keeps stats and live leases intact when the budget shrinks, and does not restore evicted artifacts when it grows', () => {
    const pool = new MermaidRenderPool({
      maxIdleBytes: 1000,
      maxIdleEntries: 10,
      maxArtifactBytes: 1000,
    })
    const a = artifact('a', '<svg/>')
    const b = artifact('b', '<svg/>')
    const lease = pool.adopt(a)

    pool.setMaxIdleBytes(0)
    lease.release()
    expect(pool._idleCount()).toBe(0)
    expect(pool.stats()).toEqual({ hits: 0, renders: 1, idle: 0 })

    pool.adopt(b).release()
    pool.setMaxIdleBytes(1)
    expect(pool.stats()).toEqual({ hits: 0, renders: 2, idle: 0 })

    pool.setMaxIdleBytes(1000)
    expect(pool.acquireIdle(b.key)).toBeUndefined()
    pool.adopt(b).release()
    expect(pool.acquireIdle(b.key)?.artifact).toBe(b)
  })
})

describe('resolveMermaidRenderCacheMaxSizeBytes', () => {
  const DEFAULT_BYTES = MERMAID_RENDER_CACHE_DEFAULT_MAX_MB * 1024 * 1024

  it('accepts finite non-negative MB values, including zero', () => {
    expect(resolveMermaidRenderCacheMaxSizeBytes(0)).toBe(0)
    expect(resolveMermaidRenderCacheMaxSizeBytes(8)).toBe(8 * 1024 * 1024)
    expect(resolveMermaidRenderCacheMaxSizeBytes(0.5)).toBe(512 * 1024)
  })

  it('clamps to the maximum cache size', () => {
    expect(resolveMermaidRenderCacheMaxSizeBytes(999999)).toBe(1024 * 1024 * 1024)
  })

  it('falls back to the default for invalid values', () => {
    expect(resolveMermaidRenderCacheMaxSizeBytes(undefined)).toBe(DEFAULT_BYTES)
    expect(resolveMermaidRenderCacheMaxSizeBytes(null)).toBe(DEFAULT_BYTES)
    expect(resolveMermaidRenderCacheMaxSizeBytes('8')).toBe(DEFAULT_BYTES)
    expect(resolveMermaidRenderCacheMaxSizeBytes(Number.NaN)).toBe(DEFAULT_BYTES)
    expect(resolveMermaidRenderCacheMaxSizeBytes(Number.POSITIVE_INFINITY)).toBe(DEFAULT_BYTES)
    expect(resolveMermaidRenderCacheMaxSizeBytes(-1)).toBe(DEFAULT_BYTES)
  })
})
