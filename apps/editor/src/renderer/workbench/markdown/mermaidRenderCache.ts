/*---------------------------------------------------------------------------------------------
 *  Idle pool of rendered Mermaid diagrams. The editor unmounts inactive tabs and
 *  virtualized rows, so a diagram revisiting the DOM would otherwise ask Mermaid
 *  to parse and measure it again. A cached SVG carries render-scoped ids in its
 *  markers and defs, so it can only be leased to one live block at a time: the
 *  pool keeps idle artifacts, an active mount takes one out, and only returns it
 *  after its DOM is gone. Live artifacts are never evicted — they already exist
 *  in the component and DOM.
 *--------------------------------------------------------------------------------------------*/

import type { MermaidSubgraphInfo, MermaidTheme } from '@universe-editor/mermaid-runtime'

export interface MermaidRenderArtifact {
  readonly key: string
  readonly source: string
  readonly theme: MermaidTheme
  readonly svg: string
  readonly subgraphs: readonly MermaidSubgraphInfo[]
}

export interface MermaidRenderLease {
  readonly artifact: MermaidRenderArtifact
  release(): void
}

export interface MermaidRenderPoolLimits {
  readonly maxIdleBytes: number
  readonly maxIdleEntries: number
  readonly maxArtifactBytes: number
}

export interface MermaidRenderCacheStats {
  readonly hits: number
  readonly renders: number
  readonly idle: number
}

const MIB = 1024 * 1024
export const MERMAID_RENDER_POOL_LIMITS: MermaidRenderPoolLimits = {
  maxIdleBytes: 16 * MIB,
  maxIdleEntries: 128,
  maxArtifactBytes: 1 * MIB,
}

// Bump when the prepared source or Mermaid render options change in a way that
// can produce different SVG for the same source and theme.
const RENDER_FORMAT_VERSION = 1

export function mermaidRenderKey(source: string, theme: MermaidTheme): string {
  return `${RENDER_FORMAT_VERSION}\0${theme}\0${source}`
}

function estimateBytes(artifact: Pick<MermaidRenderArtifact, 'svg' | 'source'>): number {
  // A rough budget is enough to bound this cache; JS string storage is not
  // represented exactly by code-unit count.
  return 2 * (artifact.svg.length + artifact.source.length)
}

export class MermaidRenderPool {
  private readonly _idle = new Map<string, MermaidRenderArtifact>()
  private _idleBytes = 0
  private _generation = 0
  private _hits = 0
  private _renders = 0

  constructor(private readonly _limits: MermaidRenderPoolLimits = MERMAID_RENDER_POOL_LIMITS) {}

  /** Atomically removes and leases the idle artifact for `key`, if one exists. */
  acquireIdle(key: string): MermaidRenderLease | undefined {
    const artifact = this._idle.get(key)
    if (artifact === undefined) return undefined
    this._idle.delete(key)
    this._idleBytes -= estimateBytes(artifact)
    this._hits += 1
    return this._lease(artifact)
  }

  /** Leases a freshly rendered artifact that is not in the idle pool yet. */
  adopt(artifact: MermaidRenderArtifact): MermaidRenderLease {
    this._renders += 1
    return this._lease(artifact)
  }

  stats(): MermaidRenderCacheStats {
    return { hits: this._hits, renders: this._renders, idle: this._idle.size }
  }

  clear(): void {
    this._generation += 1
    this._idle.clear()
    this._idleBytes = 0
    this._hits = 0
    this._renders = 0
  }

  _idleCount(): number {
    return this._idle.size
  }

  _idleBytesForTests(): number {
    return this._idleBytes
  }

  private _lease(artifact: MermaidRenderArtifact): MermaidRenderLease {
    const generation = this._generation
    let released = false
    return {
      artifact,
      release: () => {
        if (released) return
        released = true
        if (generation !== this._generation) return
        this._returnToIdle(artifact)
      },
    }
  }

  private _returnToIdle(artifact: MermaidRenderArtifact): void {
    const bytes = estimateBytes(artifact)
    if (bytes > this._limits.maxArtifactBytes || bytes > this._limits.maxIdleBytes) return
    // One idle copy per diagram is enough. The active copy may still be mounted;
    // the idle one is for whichever mount comes next.
    if (this._idle.has(artifact.key)) return

    while (
      this._idle.size >= this._limits.maxIdleEntries ||
      this._idleBytes + bytes > this._limits.maxIdleBytes
    ) {
      const oldest = this._idle.keys().next()
      if (oldest.done) break
      const evicted = this._idle.get(oldest.value)
      this._idle.delete(oldest.value)
      if (evicted !== undefined) this._idleBytes -= estimateBytes(evicted)
    }
    this._idle.set(artifact.key, artifact)
    this._idleBytes += bytes
  }
}

export const MermaidRenderCache = new MermaidRenderPool()
