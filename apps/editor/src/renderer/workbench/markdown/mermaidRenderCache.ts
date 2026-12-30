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

export interface MermaidRenderLeaseHold {
  /** Takes the exact artifact back if no replacement lease claimed it. */
  resume(): MermaidRenderLease | undefined
}

export interface MermaidRenderLease {
  readonly artifact: MermaidRenderArtifact
  release(): void
  /**
   * Detaches the lease for a same-commit replacement to take over. The artifact
   * only becomes idle in a microtask, after React has finished the commit that
   * removed its DOM (or StrictMode replayed the effect).
   */
  suspend(): MermaidRenderLeaseHold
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
export const MERMAID_RENDER_CACHE_DEFAULT_MAX_MB = 64
export const MERMAID_RENDER_CACHE_MAX_MAX_MB = 1024
export const MERMAID_RENDER_POOL_LIMITS: MermaidRenderPoolLimits = {
  maxIdleBytes: MERMAID_RENDER_CACHE_DEFAULT_MAX_MB * MIB,
  maxIdleEntries: 128,
  maxArtifactBytes: 1 * MIB,
}

export function resolveMermaidRenderCacheMaxSizeBytes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return MERMAID_RENDER_CACHE_DEFAULT_MAX_MB * MIB
  }
  return Math.floor(Math.min(raw, MERMAID_RENDER_CACHE_MAX_MAX_MB) * MIB)
}

// Bump when the prepared source or Mermaid render options change in a way that
// can produce different SVG for the same source and theme.
const RENDER_FORMAT_VERSION = 3

export function mermaidRenderKey(source: string, theme: MermaidTheme): string {
  return `${RENDER_FORMAT_VERSION}\0${theme}\0${source}`
}

function estimateBytes(artifact: Pick<MermaidRenderArtifact, 'svg' | 'source'>): number {
  // A rough budget is enough to bound this cache; JS string storage is not
  // represented exactly by code-unit count.
  return 2 * (artifact.svg.length + artifact.source.length)
}

const NOOP_HOLD: MermaidRenderLeaseHold = { resume: () => undefined }

interface PendingArtifact {
  readonly artifact: MermaidRenderArtifact
  readonly generation: number
  active: boolean
}

interface IdleCopy {
  readonly key: string
  readonly artifact: MermaidRenderArtifact
  readonly bytes: number
  active: boolean
}

export class MermaidRenderPool {
  private readonly _idle = new Map<string, IdleCopy[]>()
  // Return order across all copies; same-key copies are evicted one at a time.
  private readonly _idleOrder: IdleCopy[] = []
  private _idleArtifacts = new WeakSet<MermaidRenderArtifact>()
  private readonly _pending = new Map<string, PendingArtifact[]>()
  private _idleEntries = 0
  private _idleBytes = 0
  private _generation = 0
  private _limits: MermaidRenderPoolLimits
  private _hits = 0
  private _renders = 0

  constructor(limits: MermaidRenderPoolLimits = MERMAID_RENDER_POOL_LIMITS) {
    this._limits = limits
  }

  limits(): MermaidRenderPoolLimits {
    return { ...this._limits }
  }

  setMaxIdleBytes(maxIdleBytes: number): void {
    if (!Number.isFinite(maxIdleBytes) || maxIdleBytes < 0) {
      maxIdleBytes = MERMAID_RENDER_POOL_LIMITS.maxIdleBytes
    }
    if (maxIdleBytes === this._limits.maxIdleBytes) return
    this._limits = { ...this._limits, maxIdleBytes }
    this._trimIdle()
  }

  /** Atomically removes and leases the idle (or just-suspended) artifact for `key`. */
  acquireIdle(key: string): MermaidRenderLease | undefined {
    const copies = this._idle.get(key)
    if (copies !== undefined) {
      const copy = copies[0]
      if (copy !== undefined) {
        this._removeIdleCopy(copy)
        this._hits += 1
        return this._lease(copy.artifact)
      }
      this._idle.delete(key)
    }
    const pending = this._takePending(key)
    if (pending === undefined) return undefined
    this._hits += 1
    return this._lease(pending)
  }

  /** Leases a freshly rendered artifact that is not in the idle pool yet. */
  adopt(artifact: MermaidRenderArtifact): MermaidRenderLease {
    this._renders += 1
    return this._lease(artifact)
  }

  stats(): MermaidRenderCacheStats {
    return { hits: this._hits, renders: this._renders, idle: this._idleEntries }
  }

  clear(): void {
    this._generation += 1
    this._clearIdle()
    this._pending.clear()
    this._hits = 0
    this._renders = 0
  }

  _idleCount(): number {
    return this._idleEntries
  }

  _idleBytesForTests(): number {
    return this._idleBytes
  }

  private _canCache(artifact: MermaidRenderArtifact): boolean {
    const { maxIdleBytes, maxIdleEntries, maxArtifactBytes } = this._limits
    if (maxIdleBytes <= 0 || maxIdleEntries <= 0) return false
    const bytes = estimateBytes(artifact)
    return bytes <= maxArtifactBytes && bytes <= maxIdleBytes
  }

  private _takePending(key: string): MermaidRenderArtifact | undefined {
    const queue = this._pending.get(key)
    if (queue === undefined) return undefined
    while (queue.length > 0) {
      const entry = queue.shift()
      if (entry === undefined) break
      if (!entry.active || entry.generation !== this._generation) continue
      entry.active = false
      if (!this._canCache(entry.artifact)) continue
      if (queue.length === 0) this._pending.delete(key)
      return entry.artifact
    }
    if (queue.length === 0) this._pending.delete(key)
    return undefined
  }

  private _removePending(key: string, entry: PendingArtifact): void {
    const queue = this._pending.get(key)
    if (queue === undefined) return
    const index = queue.indexOf(entry)
    if (index !== -1) queue.splice(index, 1)
    if (queue.length === 0) this._pending.delete(key)
  }

  private _lease(artifact: MermaidRenderArtifact): MermaidRenderLease {
    const generation = this._generation
    let held = true
    return {
      artifact,
      release: () => {
        if (!held) return
        held = false
        if (generation !== this._generation) return
        this._returnToIdle(artifact)
      },
      suspend: () => {
        if (!held) return NOOP_HOLD
        held = false
        if (generation !== this._generation || !this._canCache(artifact)) return NOOP_HOLD
        const key = artifact.key
        const entry: PendingArtifact = { artifact, generation, active: true }
        const queue = this._pending.get(key)
        if (queue === undefined) this._pending.set(key, [entry])
        else queue.push(entry)
        queueMicrotask(() => {
          if (!entry.active || entry.generation !== this._generation) return
          entry.active = false
          this._removePending(key, entry)
          this._returnToIdle(artifact)
        })
        return {
          resume: () => {
            if (!entry.active || entry.generation !== this._generation) return undefined
            entry.active = false
            this._removePending(key, entry)
            return this._lease(artifact)
          },
        }
      },
    }
  }

  private _returnToIdle(artifact: MermaidRenderArtifact): void {
    if (!this._canCache(artifact)) return
    // Repeated releases are ignored, and one artifact must never be leased twice;
    // distinct renders of the same diagram have distinct SVG ids and may coexist.
    if (this._idleArtifacts.has(artifact)) return
    const bytes = estimateBytes(artifact)

    while (
      this._idleEntries >= this._limits.maxIdleEntries ||
      this._idleBytes + bytes > this._limits.maxIdleBytes
    ) {
      if (!this._evictOldest()) break
    }
    const copy: IdleCopy = { key: artifact.key, artifact, bytes, active: true }
    const copies = this._idle.get(artifact.key)
    if (copies === undefined) this._idle.set(artifact.key, [copy])
    else copies.push(copy)
    this._idleOrder.push(copy)
    this._idleArtifacts.add(artifact)
    this._idleEntries += 1
    this._idleBytes += bytes
  }

  private _removeIdleCopy(copy: IdleCopy): void {
    if (!copy.active) return
    copy.active = false
    const copies = this._idle.get(copy.key)
    if (copies !== undefined) {
      const index = copies.indexOf(copy)
      if (index !== -1) copies.splice(index, 1)
      if (copies.length === 0) this._idle.delete(copy.key)
    }
    const orderIndex = this._idleOrder.indexOf(copy)
    if (orderIndex !== -1) this._idleOrder.splice(orderIndex, 1)
    this._idleArtifacts.delete(copy.artifact)
    this._idleEntries -= 1
    this._idleBytes -= copy.bytes
  }

  private _evictOldest(): boolean {
    const oldest = this._idleOrder[0]
    if (oldest === undefined) return false
    this._removeIdleCopy(oldest)
    return true
  }

  private _clearIdle(): void {
    this._idle.clear()
    this._idleOrder.length = 0
    this._idleArtifacts = new WeakSet()
    this._idleEntries = 0
    this._idleBytes = 0
  }

  private _trimIdle(): void {
    const { maxIdleBytes, maxIdleEntries, maxArtifactBytes } = this._limits
    if (maxIdleBytes <= 0 || maxIdleEntries <= 0) {
      this._clearIdle()
      return
    }
    for (const copies of [...this._idle.values()]) {
      for (const copy of [...copies]) {
        if (copy.bytes > maxArtifactBytes || copy.bytes > maxIdleBytes) {
          this._removeIdleCopy(copy)
        }
      }
    }
    while (this._idleEntries > maxIdleEntries || this._idleBytes > maxIdleBytes) {
      if (!this._evictOldest()) break
    }
  }
}

export const MermaidRenderCache = new MermaidRenderPool()
