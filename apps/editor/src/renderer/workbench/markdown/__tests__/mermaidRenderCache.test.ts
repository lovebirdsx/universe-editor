import { describe, expect, it } from 'vitest'
import type { MermaidSubgraphInfo } from '@universe-editor/mermaid-runtime'
import {
  MermaidRenderPool,
  mermaidRenderKey,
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

  it('keeps only one idle copy per key and ignores repeated releases', () => {
    const pool = new MermaidRenderPool()
    const first = artifact('same', '<svg id="one"/>')
    const second = artifact('same', '<svg id="two"/>')
    const lease = pool.adopt(first)

    lease.release()
    lease.release()
    pool.adopt(second).release()

    expect(pool._idleCount()).toBe(1)
    expect(pool.acquireIdle(first.key)?.artifact).toBe(first)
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
})
