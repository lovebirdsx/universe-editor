/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/sessionChangeTracker.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DeferredPromise,
  Emitter,
  Event,
  LogLevel,
  NoopTelemetryService,
  StorageScope,
  URI,
  UriIdentityService,
  type HostPlatform,
  type IDirectoryEntry,
  type IFileService,
  type IFileStat,
  type ILogger,
  type ILoggerService,
  type IStorageService,
  type IWorkspace,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { SessionChangeTrackerService } from '../sessionChangeTracker.js'
import type { SessionFileChange } from '../sessionChangeTracker.js'
import type { DiffHunk } from '../sessionDiffReconstruct.js'
import {
  SESSION_CHANGES_BASELINE_CHUNK_CHARS,
  SESSION_CHANGES_MAX_ENTRIES_PER_CALL,
  type SessionChangesEntryRef,
  type SessionChangesEntryWrite,
  type SessionChangesIndexEntry,
} from '../../../../../shared/ipc/sessionChangesStoreService.js'
import { MemoryPressureService } from '../../../memory/memoryPressureService.js'
import { MemoryPressureLevel } from '../../../memory/memoryPressureLevels.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

class FakeStorage implements IStorageService {
  declare readonly _serviceBrand: undefined
  readonly buckets = new Map<StorageScope, Map<string, unknown>>([
    [StorageScope.GLOBAL, new Map()],
    [StorageScope.WORKSPACE, new Map()],
  ])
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
  }
  async remove(key: string, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.delete(key)
  }
  /** Simulate the renderer's workspace-scope event (the main process fires it
   *  after switching the active workspace backend). */
  fireWorkspaceScope(): void {
    this._onDidChangeWorkspaceScope.fire()
  }
}

class FakeWorkspaceService implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  readonly recent = []
  readonly onDidChangeRecent = Event.None
  readonly onDidChangeWorkspace = Event.None
  readonly whenReady: Promise<void> = Promise.resolve()
  constructor(private readonly _folder: URI = URI.file('/work')) {}
  get current(): IWorkspace | null {
    return { folder: this._folder, name: this._folder.fsPath }
  }
  async openFolder(): Promise<void> {}
  async closeFolder(): Promise<void> {}
  async clearRecent(): Promise<void> {}
  async removeRecent(): Promise<void> {}
}

interface StoredV1 {
  readonly kind: 'v1'
  readonly payload: unknown
}

interface StoredV2 {
  readonly kind: 'v2'
  index: SessionChangesIndexEntry[]
  files: Map<string, { readonly gen: string; readonly batches: readonly unknown[] }>
  baselines: Map<string, { readonly gen: string; readonly text: string }>
}

type StoredSession = StoredV1 | StoredV2

/**
 * In-memory stand-in for the main-process v2 session store. One `bucket` per
 * scope key (`w1`, `w2`, …), with a handle pinning the bucket it was opened on
 * so a workspace-switch test can prove a tail write stays on the old one.
 */
class FakeSessionChangesStore {
  declare readonly _serviceBrand: undefined
  scopeKey = 'w1'
  private handleCounter = 0
  readonly handles = new Map<string, string>()
  readonly buckets = new Map<
    string,
    {
      order: string[]
      sessions: Map<string, StoredSession>
      versions: Map<string, number>
    }
  >()
  /** `writeEntries` calls, in order. */
  readonly writes: {
    handle: string
    scopeKey: string
    sessionId: string
    entries: readonly SessionChangesEntryWrite[]
  }[] = []
  readonly baselineWrites: {
    handle: string
    scopeKey: string
    sessionId: string
    key: string
    text: string
  }[] = []
  readonly commits: {
    handle: string
    scopeKey: string
    sessionId: string
    files: readonly SessionChangesIndexEntry[]
  }[] = []
  readonly removals: { handle: string; scopeKey: string; sessionId: string }[] = []
  readonly closedHandles: string[] = []
  /** When set, every write behaves as a rejected IPC call. */
  failWrites = false
  /** When set, `read` throws for these sessions (corrupt shard simulation). */
  readonly throwOnRead = new Set<string>()
  /** When set, `openBucket` reuses the still-open handle for the same scope. */
  reuseHandles = false
  /** When set, `list` omits the manifest version (degraded `_scanShards`). */
  versionless = false
  /** Number of `read` (index/v1) calls, for the same-bucket reload assertions. */
  readCalls = 0
  /** When set, the next write op parks until release. */
  private _writeGate: DeferredPromise<void> | undefined
  private _writeEntered: DeferredPromise<void> | undefined
  /** When set, the next `list` call parks until release. */
  private _listGate: DeferredPromise<void> | undefined
  private _listEntered: DeferredPromise<void> | undefined
  private readonly _baselineAssemblies = new Map<string, string[]>()

  private _bucket(key: string): {
    order: string[]
    sessions: Map<string, StoredSession>
    versions: Map<string, number>
  } {
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { order: [], sessions: new Map(), versions: new Map() }
      this.buckets.set(key, bucket)
    }
    return bucket
  }

  seed(scopeKey: string, sessionId: string, payload: unknown): void {
    const bucket = this._bucket(scopeKey)
    bucket.sessions.set(sessionId, { kind: 'v1', payload })
    bucket.order.push(sessionId)
  }

  order(scopeKey = this.scopeKey): string[] {
    return [...this._bucket(scopeKey).order]
  }

  /** Materialize a session as `{ files: [{ path, batches }] }` for assertions. */
  shard(
    sessionId: string,
    scopeKey = this.scopeKey,
  ): { files: { path: string; batches: readonly unknown[] }[] } | undefined {
    const stored = this._bucket(scopeKey).sessions.get(sessionId)
    if (stored === undefined) return undefined
    if (stored.kind === 'v1') {
      const payload = stored.payload as { files?: { path: string; batches?: unknown[] }[] }
      return {
        files: (payload.files ?? []).map((file) => ({
          path: file.path,
          batches: file.batches ?? [],
        })),
      }
    }
    return {
      files: stored.index.map((entry) => ({
        path: entry.path,
        batches: stored.files.get(entry.key)?.batches ?? [],
      })),
    }
  }

  holdNextWrite(): { entered: Promise<void>; release: () => void } {
    const gate = new DeferredPromise<void>()
    const entered = new DeferredPromise<void>()
    this._writeGate = gate
    this._writeEntered = entered
    return {
      entered: entered.p,
      release: () => {
        gate.complete(undefined)
        if (this._writeGate === gate) this._writeGate = undefined
      },
    }
  }

  /** Park the next `list` call so a reload can be held mid-load. */
  holdNextList(): { entered: Promise<void>; release: () => void } {
    const gate = new DeferredPromise<void>()
    const entered = new DeferredPromise<void>()
    this._listGate = gate
    this._listEntered = entered
    return {
      entered: entered.p,
      release: () => {
        gate.complete(undefined)
        if (this._listGate === gate) this._listGate = undefined
      },
    }
  }

  private async _enterWrite(): Promise<boolean> {
    const gate = this._writeGate
    if (gate !== undefined) {
      this._writeGate = undefined
      this._writeEntered?.complete(undefined)
      await gate.p
    }
    return !this.failWrites
  }

  private _v2(scopeKey: string, sessionId: string): StoredV2 {
    const bucket = this._bucket(scopeKey)
    const existing = bucket.sessions.get(sessionId)
    if (existing?.kind === 'v2') return existing
    const next: StoredV2 = {
      kind: 'v2',
      index: [],
      files: new Map(),
      baselines: new Map(),
    }
    bucket.sessions.set(sessionId, next)
    if (!bucket.order.includes(sessionId)) bucket.order.push(sessionId)
    return next
  }

  async openBucket() {
    const key = this.scopeKey
    this._bucket(key)
    if (this.reuseHandles) {
      for (const [handle, scope] of this.handles) {
        if (scope === key) return { handle, scope: StorageScope.WORKSPACE, label: key }
      }
    }
    const handle = `h${++this.handleCounter}`
    this.handles.set(handle, key)
    return { handle, scope: StorageScope.WORKSPACE, label: key }
  }

  private _key(handle: string): string {
    const key = this.handles.get(handle)
    if (!key) throw new Error('unknown handle')
    return key
  }

  async list(handle: string) {
    const gate = this._listGate
    if (gate !== undefined) {
      this._listGate = undefined
      this._listEntered?.complete(undefined)
      await gate.p
    }
    const bucket = this._bucket(this._key(handle))
    return bucket.order.map((sessionId) => ({
      sessionId,
      bytes: JSON.stringify(bucket.sessions.get(sessionId))?.length ?? 0,
      ...(this.versionless ? {} : { version: bucket.versions.get(sessionId) ?? 0 }),
    }))
  }

  async read(handle: string, sessionId: string) {
    this.readCalls++
    if (this.throwOnRead.has(sessionId)) throw new Error('simulated read failure')
    const bucket = this._bucket(this._key(handle))
    const stored = bucket.sessions.get(sessionId)
    if (stored === undefined) return { status: 'missing' as const }
    if (stored.kind === 'v1') {
      return { status: 'ok' as const, format: 'v1' as const, payload: stored.payload }
    }
    return {
      status: 'ok' as const,
      format: 'v2' as const,
      schemaVersion: 2,
      files: stored.index,
    }
  }

  async readEntries(handle: string, sessionId: string, refs: readonly SessionChangesEntryRef[]) {
    const bucket = this._bucket(this._key(handle))
    const stored = bucket.sessions.get(sessionId)
    if (stored === undefined || stored.kind !== 'v2') {
      return { status: 'missing' as const }
    }
    const entries = []
    for (const ref of refs) {
      const body = stored.files.get(ref.key)
      if (body === undefined || body.gen !== ref.gen) {
        return { status: 'error' as const, error: `missing entry ${ref.key}` }
      }
      entries.push({ key: ref.key, batches: body.batches })
    }
    return { status: 'ok' as const, entries }
  }

  async readBaseline(
    handle: string,
    sessionId: string,
    key: string,
    gen: string,
    chunkIndex: number,
  ) {
    const bucket = this._bucket(this._key(handle))
    const stored = bucket.sessions.get(sessionId)
    if (stored === undefined || stored.kind !== 'v2') return { status: 'missing' as const }
    const storedBaseline = stored.baselines.get(key)
    if (storedBaseline === undefined || storedBaseline.gen !== gen) {
      return { status: 'missing' as const }
    }
    const text = storedBaseline.text
    const count = Math.max(1, Math.ceil(text.length / SESSION_CHANGES_BASELINE_CHUNK_CHARS))
    return {
      status: 'ok' as const,
      index: chunkIndex,
      count,
      text: text.slice(
        chunkIndex * SESSION_CHANGES_BASELINE_CHUNK_CHARS,
        (chunkIndex + 1) * SESSION_CHANGES_BASELINE_CHUNK_CHARS,
      ),
    }
  }

  async writeEntries(
    handle: string,
    sessionId: string,
    entries: readonly SessionChangesEntryWrite[],
  ) {
    const scopeKey = this._key(handle)
    this.writes.push({ handle, scopeKey, sessionId, entries })
    if (!(await this._enterWrite())) return { ok: false as const, error: 'ipc down' }
    const stored = this._v2(scopeKey, sessionId)
    for (const entry of entries) {
      stored.files.set(entry.key, { gen: entry.gen, batches: entry.batches })
    }
    return { ok: true as const }
  }

  async writeBaseline(
    handle: string,
    sessionId: string,
    key: string,
    gen: string,
    chunk: { index: number; count: number; text: string },
  ) {
    const scopeKey = this._key(handle)
    this.baselineWrites.push({ handle, scopeKey, sessionId, key, text: chunk.text })
    if (!(await this._enterWrite())) return { ok: false as const, error: 'ipc down' }
    const id = `${sessionId}/${key}/${gen}`
    const stored = this._v2(scopeKey, sessionId)
    if (chunk.index === 0) this._baselineAssemblies.set(id, [])
    const parts = this._baselineAssemblies.get(id)
    if (parts === undefined) return { ok: false as const, error: 'discarded' }
    parts[chunk.index] = chunk.text
    if (chunk.index === chunk.count - 1) {
      stored.baselines.set(key, { gen, text: parts.join('') })
      this._baselineAssemblies.delete(id)
    }
    return { ok: true as const }
  }

  async commitIndex(handle: string, sessionId: string, files: readonly SessionChangesIndexEntry[]) {
    const scopeKey = this._key(handle)
    this.commits.push({ handle, scopeKey, sessionId, files })
    if (!(await this._enterWrite())) return { ok: false as const, error: 'ipc down' }
    const bucket = this._bucket(scopeKey)
    const stored = this._v2(scopeKey, sessionId)
    stored.index = [...files]
    const referenced = new Set(files.map((file) => file.key))
    for (const key of [...stored.files.keys()]) {
      if (!referenced.has(key)) stored.files.delete(key)
    }
    const baselineKeys = new Set(
      files.filter((file) => file.baseline === 'text').map((file) => file.key),
    )
    for (const key of [...stored.baselines.keys()]) {
      if (!baselineKeys.has(key)) stored.baselines.delete(key)
    }
    bucket.versions.set(sessionId, (bucket.versions.get(sessionId) ?? 0) + 1)
    return { ok: true as const }
  }

  async remove(handle: string, sessionId: string) {
    const scopeKey = this._key(handle)
    this.removals.push({ handle, scopeKey, sessionId })
    const bucket = this._bucket(scopeKey)
    bucket.sessions.delete(sessionId)
    bucket.versions.delete(sessionId)
    bucket.order = bucket.order.filter((id) => id !== sessionId)
  }

  async flush(): Promise<void> {}

  async closeBucket(handle: string): Promise<void> {
    this.closedHandles.push(handle)
    this.handles.delete(handle)
  }
}

/** Minimal IFileService: only readFileText/stat are exercised by the tracker. */
class FakeFileService implements IFileService {
  declare readonly _serviceBrand: undefined
  readonly files = new Map<string, string>()
  /** Per-path mtime, bumped on every content write and on `bumpMtime`. A real
   *  mtime (never constant) is what lets a stat-stamp cache be told apart from a
   *  content cache — with a fixed 0 every "unchanged" assertion passes vacuously. */
  private readonly _mtimes = new Map<string, number>()
  private _clock = 0
  /** Optional per-path size override for stat() — fakes a huge file without
   *  materializing its content. */
  readonly sizes = new Map<string, number>()
  /** Paths stat() reports as directories. readFileText on one throws EISDIR,
   *  matching the real provider. */
  readonly directories = new Set<string>()
  /** Total readFileText calls — asserts the tracker doesn't fan out unboundedly. */
  reads = 0
  /** Currently in-flight reads and the peak, to bound open-handle pressure. */
  private _inFlight = 0
  peakInFlight = 0
  /** When set, readFileText resolves on the next microtask to expose concurrency. */
  deferReads = false
  /** When > 0, readFileText holds for that long — long enough to keep a whole
   *  recompute pass in flight across macrotasks, so requests can land mid-pass. */
  readDelayMs = 0
  /** One-shot gate: when set, the next readFileText parks after counting itself
   *  until `release()`. A sleep can always be outrun by a delayed timer; this
   *  holds a pass open across any number of macrotasks. */
  private _heldRead: { entered: DeferredPromise<void>; held: DeferredPromise<void> } | undefined
  /** When set, readFileText rejects although stat() still succeeds — a transient
   *  read failure (EACCES/EMFILE) on a file that is still there. */
  failReads = false
  /** Calls to readFileHead, which the binary probe uses. */
  headReads = 0
  /** Paths whose head sample contains a NUL byte, i.e. look binary. */
  readonly binaryPaths = new Set<string>()
  /** When set, readFileHead rejects — the "cannot tell" path. */
  headErrors = false
  /** Runs inside stat(), i.e. while a build pass is suspended in its first
   *  await — the only seam that can land a mutation between the pass reading a
   *  record's cache and computing the stamp it will cache it under. */
  onStat: (() => void) | undefined
  set(path: string, content: string): void {
    const fsPath = URI.file(path).fsPath
    this.files.set(fsPath, content)
    this._mtimes.set(fsPath, ++this._clock)
  }
  remove(path: string): void {
    this.files.delete(URI.file(path).fsPath)
  }
  addDirectory(path: string): void {
    this.directories.add(URI.file(path).fsPath)
  }
  /** Change a path's mtime without touching its content — the only way to tell a
   *  stat-stamp cache apart from a content cache. */
  bumpMtime(path: string): void {
    const fsPath = URI.file(path).fsPath
    this._mtimes.set(fsPath, ++this._clock)
  }
  /**
   * Park the next readFileText until the returned `release()` is called.
   * `entered` resolves once that read has counted itself and is parked, so a
   * test can wait for a pass to be provably suspended instead of sleeping.
   */
  holdNextRead(): { entered: Promise<void>; release: () => void } {
    const gate = { entered: new DeferredPromise<void>(), held: new DeferredPromise<void>() }
    this._heldRead = gate
    return {
      entered: gate.entered.p,
      release: () => {
        if (this._heldRead === gate) this._heldRead = undefined
        gate.held.complete(undefined)
      },
    }
  }
  async readFileText(resource: URI): Promise<string> {
    this.reads++
    this._inFlight++
    this.peakInFlight = Math.max(this.peakInFlight, this._inFlight)
    try {
      const gate = this._heldRead
      if (gate !== undefined) {
        this._heldRead = undefined
        gate.entered.complete(undefined)
        await gate.held.p
      }
      if (this.deferReads) await Promise.resolve()
      if (this.readDelayMs > 0) await new Promise((r) => setTimeout(r, this.readDelayMs))
      if (this.failReads) throw new Error('EACCES')
      if (this.directories.has(resource.fsPath)) throw new Error('EISDIR')
      const c = this.files.get(resource.fsPath)
      if (c === undefined) throw new Error('ENOENT')
      return c
    } finally {
      this._inFlight--
    }
  }
  async readFile(): Promise<Uint8Array> {
    throw new Error('not implemented')
  }
  async readFileHead(resource: URI): Promise<Uint8Array> {
    this.headReads++
    if (this.headErrors) throw new Error('EACCES')
    return this.binaryPaths.has(resource.fsPath) ? new Uint8Array([0x00]) : new Uint8Array()
  }
  async writeFile(resource: URI, content: Uint8Array | string): Promise<void> {
    this.files.set(resource.fsPath, typeof content === 'string' ? content : content.toString())
    this._mtimes.set(resource.fsPath, ++this._clock)
  }
  async exists(resource: URI): Promise<boolean> {
    return this.files.has(resource.fsPath)
  }
  async stat(resource: URI): Promise<IFileStat> {
    const fsPath = resource.fsPath
    this.onStat?.()
    const mtime = this._mtimes.get(fsPath) ?? 0
    if (this.directories.has(fsPath)) {
      return { resource, isFile: false, isDirectory: true, size: 4096, mtime }
    }
    const override = this.sizes.get(fsPath)
    if (override !== undefined) {
      return { resource, isFile: true, isDirectory: false, size: override, mtime }
    }
    const content = this.files.get(fsPath)
    if (content === undefined) throw new Error('ENOENT')
    return { resource, isFile: true, isDirectory: false, size: content.length, mtime }
  }
  async list(): Promise<IDirectoryEntry[]> {
    return []
  }
  async createDirectory(): Promise<void> {}
  async delete(): Promise<void> {}
  async rename(): Promise<void> {}
  async copy(): Promise<void> {}
  async listRecursive(): Promise<URI[]> {
    return []
  }
}

function makePressure(): MemoryPressureService {
  return new MemoryPressureService(new StubLoggerService(), new NoopTelemetryService())
}

function makeService(platform: HostPlatform = 'linux'): {
  svc: SessionChangeTrackerService
  files: FakeFileService
  store: FakeSessionChangesStore
} {
  const files = new FakeFileService()
  const store = new FakeSessionChangesStore()
  const svc = new SessionChangeTrackerService(
    new FakeStorage(),
    new FakeWorkspaceService(),
    new NoopTelemetryService(),
    new StubLoggerService(),
    files,
    new UriIdentityService(platform),
    makePressure(),
    store,
  )
  svc.recomputeThrottleMs = 0 // no throttle in tests — the 5ms flush settles it
  svc.yieldBetweenPersists = async () => {}
  return { svc, files, store }
}

/** Let the async _recompute (reads file off disk) settle. */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 5))
}

/**
 * White-box count of a session's cached rows that still carry both full texts.
 *
 * The build cache has to move in lockstep with what `_capLiveChanges` publishes;
 * when it doesn't, the observable looks identical and only the heap differs, so
 * there is no behavioural assertion that can catch it.
 */
function cachedRowsWithTexts(svc: SessionChangeTrackerService, sessionId: string): number {
  const state = (
    svc as unknown as {
      _state: Map<string, Map<string, { lastBuilt?: { row: SessionFileChange | null } }>>
    }
  )._state
  const files = state.get(sessionId)
  if (!files) return 0
  let count = 0
  for (const rec of files.values()) {
    if (rec.lastBuilt?.row?.hasTexts === true) count++
  }
  return count
}

/** White-box read of a session's live-byte account. */
function liveBytesOf(svc: SessionChangeTrackerService, sessionId: string): number | undefined {
  return (svc as unknown as { _liveChangeBytes: Map<string, number> })._liveChangeBytes.get(
    sessionId,
  )
}

/** White-box: a recompute request delivered to a pass that is still running. */
function hasPendingRecompute(svc: SessionChangeTrackerService, sessionId: string): boolean {
  return (svc as unknown as { _recomputeAgain: Set<string> })._recomputeAgain.has(sessionId)
}

const SID = 'sess-1'

/** A create hunk shaped like the real `diff` output (all-'+' lines). */
function createHunk(lines: readonly string[]): DiffHunk {
  return {
    oldStart: 1,
    oldLines: 0,
    newStart: 1,
    newLines: lines.length,
    lines: lines.map((l) => `+${l}`),
  }
}

describe('SessionChangeTrackerService — added (Write create)', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('surfaces a non-empty Write create as added with an empty baseline', async () => {
    files.set('/work/new.ts', 'alpha\nbeta')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/new.ts', 'tc-1', [createHunk(['alpha', 'beta'])], { created: true })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('added')
    expect(list[0]?.baseline).toBe('')
    expect(list[0]?.current).toBe('alpha\nbeta')
  })

  it('announces the touched resource without waiting for the diff rebuild', async () => {
    const touched: URI[] = []
    svc.onDidTouchFile((uri) => touched.push(uri))
    svc.record(SID, '/work/new.ts', 'tc-1', [createHunk(['alpha'])], { created: true })
    expect(touched.map((uri) => uri.fsPath)).toEqual(['/work/new.ts'])
  })

  it('surfaces an EMPTY-content Write create (zero hunks) as added — the core bug', async () => {
    files.set('/work/empty.ts', '')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/empty.ts', 'tc-empty', [], { created: true })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('added')
    expect(list[0]?.baseline).toBe('')
  })

  it('drops a non-create call with zero hunks (no spurious entry)', async () => {
    files.set('/work/x.ts', 'whatever')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/x.ts', 'tc-noop', [])
    await flush()
    expect(obs.get()).toHaveLength(0)
  })

  it('does not upgrade an agent-reported create baseline', async () => {
    // The agent's own Write-create pins null with source 'reported' — a later
    // report for the same file must not replace it with a string baseline.
    files.set('/work/c.ts', 'new content')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/c.ts', 'tc-1', [createHunk(['x'])], { created: true, baseline: null })
    svc.record(SID, '/work/c.ts', 'tc-2', [createHunk(['y'])], { baseline: '新建后内容' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('added')
    expect(list[0]?.baseline).toBe('')
  })
})

describe('SessionChangeTrackerService — modified', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('reconstructs the baseline and reports modified for an Edit', async () => {
    files.set('/work/m.ts', ['a', 'b', 'NEW', 'c'].join('\n'))
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/m.ts', 'tc-edit', [
      { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-OLD', '+NEW'] },
    ])
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('modified')
    expect(list[0]?.baseline).toBe(['a', 'b', 'OLD', 'c'].join('\n'))
  })
})

describe('SessionChangeTrackerService — restore (codex rewind file rollback)', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('un-applies only the named post-anchor batches and writes files back', async () => {
    // Two sequential edits to the same file: tc-1 (kept, pre-anchor) then tc-2
    // (post-anchor, to be rolled back). Current disk reflects both.
    files.set('/work/f.ts', ['a', 'TWO', 'c'].join('\n'))
    svc.record(SID, '/work/f.ts', 'tc-1', [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-A', '+a'] },
    ])
    svc.record(SID, '/work/f.ts', 'tc-2', [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-ONE', '+TWO'] },
    ])
    await flush()

    const impact = await svc.restore(SID, ['tc-2'])
    expect(impact.filesChanged).toEqual(['/work/f.ts'])
    expect(impact.insertions).toBe(1)
    expect(impact.deletions).toBe(1)
    // Only tc-2 rolled back: 'TWO' → 'ONE'; tc-1's 'a' stays.
    expect(files.files.get(URI.file('/work/f.ts').fsPath)).toBe(['a', 'ONE', 'c'].join('\n'))
  })

  it('previewRestore computes impact without touching disk', async () => {
    files.set('/work/f.ts', ['a', 'TWO'].join('\n'))
    svc.record(SID, '/work/f.ts', 'tc-2', [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-ONE', '+TWO'] },
    ])
    await flush()

    const impact = await svc.previewRestore(SID, ['tc-2'])
    expect(impact.filesChanged).toEqual(['/work/f.ts'])
    // Disk unchanged by a preview.
    expect(files.files.get(URI.file('/work/f.ts').fsPath)).toBe(['a', 'TWO'].join('\n'))
  })

  it('returns an empty impact when no batches match', async () => {
    files.set('/work/f.ts', 'x')
    svc.record(SID, '/work/f.ts', 'tc-1', [createHunk(['x'])], { created: true })
    await flush()
    const impact = await svc.restore(SID, ['tc-missing'])
    expect(impact.filesChanged).toEqual([])
  })
})

describe('SessionChangeTrackerService — size budgets (OOM guard)', () => {
  // A workspace bucket once accumulated ~150MB of hunks; loading it shuttled
  // 100MB+ payloads across IPC/log channels and aborted the main process.

  class CapturingLoggerService implements ILoggerService {
    declare readonly _serviceBrand: undefined
    readonly infos: string[] = []
    createLogger(): ILogger {
      const infos = this.infos
      return {
        info: (msg: string) => {
          infos.push(msg)
        },
        warn: (msg: string) => {
          infos.push(msg)
        },
      } as unknown as ILogger
    }
    setLevel(): void {}
    getLevel(): LogLevel {
      return LogLevel.Info
    }
  }

  function makeBudgeted(overrides: {
    maxTrackedSessions?: number
    maxSessionBytes?: number
    maxTotalBytes?: number
    storage?: FakeStorage
    store?: FakeSessionChangesStore
    loggerService?: ILoggerService
  }): {
    svc: SessionChangeTrackerService
    files: FakeFileService
    storage: FakeStorage
    store: FakeSessionChangesStore
  } {
    const storage = overrides.storage ?? new FakeStorage()
    const store = overrides.store ?? new FakeSessionChangesStore()
    const files = new FakeFileService()
    const svc = new SessionChangeTrackerService(
      storage,
      new FakeWorkspaceService(),
      new NoopTelemetryService(),
      overrides.loggerService ?? new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      makePressure(),
      store,
    )
    svc.recomputeThrottleMs = 0
    svc.yieldBetweenPersists = async () => {}
    if (overrides.maxTrackedSessions !== undefined) {
      svc.maxTrackedSessions = overrides.maxTrackedSessions
    }
    if (overrides.maxSessionBytes !== undefined) svc.maxSessionBytes = overrides.maxSessionBytes
    if (overrides.maxTotalBytes !== undefined) svc.maxTotalBytes = overrides.maxTotalBytes
    return { svc, files, storage, store }
  }

  function persistedSessionIds(store: FakeSessionChangesStore): string[] {
    return store.order()
  }

  /** ~100-byte batch, comfortably below the small budgets used here. */
  function smallEdit(toolCallId: string): { toolCallId: string; hunks: DiffHunk[] } {
    return {
      toolCallId,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
    }
  }

  function shard(
    sessionId: string,
    files: readonly unknown[],
    schemaVersion = 3,
  ): { schemaVersion: number; sessionId: string; files: readonly unknown[] } {
    return { schemaVersion, sessionId, files }
  }

  it('skips a single batch that alone exceeds the per-session budget', async () => {
    const { svc, files, store } = makeBudgeted({ maxSessionBytes: 64 })
    await svc.initialize()
    files.set('/work/big.ts', 'x'.repeat(500))
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/big.ts', 'tc-big', [createHunk(['x'.repeat(500)])], { created: true })
    await flush()
    expect(obs.get()).toHaveLength(0)
    await svc.flush()
    svc.dispose()
    expect(store.order()).toEqual([])
  })

  it('over-budget hunks drop rollback batches but keep the pinned-baseline diff', async () => {
    const { svc, files } = makeBudgeted({ maxSessionBytes: 200 })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    const obs = svc.changesFor(SID)
    const first = smallEdit('tc-1')
    svc.record(SID, '/work/a.ts', first.toolCallId, first.hunks, { baseline: 'a' })
    await flush()
    expect(obs.get()).toHaveLength(1)
    // A second batch tips the session over budget — batches are dropped (rewind
    // rollback degraded) but the baseline-vs-disk diff survives.
    const second = smallEdit('tc-2')
    svc.record(SID, '/work/a.ts', second.toolCallId, second.hunks)
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.baseline).toBe('a')
    expect(list[0]?.status).toBe('modified')
    const impact = await svc.restore(SID, ['tc-1', 'tc-2'])
    expect(impact.filesChanged).toEqual([])
    svc.dispose()
  })

  it('drops entries without a baseline once accumulated hunks exceed the budget', async () => {
    const { svc, files } = makeBudgeted({ maxSessionBytes: 150 })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    const obs = svc.changesFor(SID)
    const first = smallEdit('tc-1')
    svc.record(SID, '/work/a.ts', first.toolCallId, first.hunks)
    await flush()
    expect(obs.get()).toHaveLength(1)
    // No baseline was ever reported, so once the batches are dropped there is
    // nothing left to diff against — the entry disappears.
    const second = smallEdit('tc-2')
    svc.record(SID, '/work/a.ts', second.toolCallId, second.hunks)
    await flush()
    expect(obs.get()).toHaveLength(0)
    svc.dispose()
  })

  it('evicts the least-recently-recorded session beyond the count cap', async () => {
    const { svc, files, store } = makeBudgeted({ maxTrackedSessions: 3 })
    await svc.initialize()
    for (const s of ['s1', 's2', 's3', 's4']) {
      files.set(`/work/${s}.ts`, 'v')
      svc.record(s, `/work/${s}.ts`, 'tc-1', [createHunk(['v'])], { created: true })
    }
    await svc.flush()
    svc.dispose()
    expect(persistedSessionIds(store)).toEqual(['s2', 's3', 's4'])
  })

  it('prunes over-budget and malformed sessions on load, persisting the slimmed shards', async () => {
    const store = new FakeSessionChangesStore()
    store.seed(
      'w1',
      'huge',
      shard('huge', [{ path: '/work/h.ts', batches: [], baseline: 'x'.repeat(1000) }]),
    )
    store.seed(
      'w1',
      'small',
      shard('small', [{ path: '/work/s.ts', batches: [smallEdit('tc-1')] }]),
    )
    // Unreadable/unknown payload: kept on disk, never treated as an empty session.
    store.seed('w1', 'bogus', { schemaVersion: 3, sessionId: 'bogus', files: 'nope' })
    const { svc, files } = makeBudgeted({ maxSessionBytes: 512, store })
    await svc.initialize()
    files.set('/work/s.ts', 'b')
    const obs = svc.changesFor('small')
    await flush()
    expect(obs.get()).toHaveLength(1) // the healthy session survives pruning
    await svc.flush()
    svc.dispose()
    expect(persistedSessionIds(store)).toEqual(['small', 'bogus'])
  })

  it('clears batches but keeps the session when only the batches blow the budget on load', async () => {
    const store = new FakeSessionChangesStore()
    store.seed(
      'w1',
      'bulky',
      shard('bulky', [
        {
          path: '/work/h.ts',
          baseline: 'a',
          batches: [
            {
              toolCallId: 'tc-9',
              hunks: [
                {
                  oldStart: 1,
                  oldLines: 0,
                  newStart: 1,
                  newLines: 1,
                  lines: [`+${'x'.repeat(1000)}`],
                },
              ],
            },
          ],
        },
      ]),
    )
    const { svc, files } = makeBudgeted({ maxSessionBytes: 512, store })
    await svc.initialize()
    files.set('/work/h.ts', 'b')
    const obs = svc.changesFor('bulky')
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.baseline).toBe('a')
    await svc.flush()
    svc.dispose()
    expect(persistedSessionIds(store)).toEqual(['bulky'])
    // Pruning on load must reach disk: the slimmed shard is not just an
    // in-memory view, or a restart reloads the same over-budget batches.
    expect(store.writes.map((w) => w.sessionId)).toEqual(['bulky'])
    expect(store.shard('bulky', 'w1')?.files[0]?.batches).toEqual([])
  })

  it('keeps an unknown-schema shard untouched instead of deleting it', async () => {
    const store = new FakeSessionChangesStore()
    store.seed(
      'w1',
      'legacy',
      shard('legacy', [{ path: '/work/a.ts', batches: [smallEdit('tc-1')] }], 2),
    )
    const { svc, files } = makeBudgeted({ store })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    const obs = svc.changesFor('legacy')
    await flush()
    expect(obs.get()).toHaveLength(0)
    await svc.flush()
    svc.dispose()
    expect(store.order()).toEqual(['legacy'])
    expect(store.removals).toEqual([])
  })

  it('logs a bounded summary instead of the full state on load', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 's1', shard('s1', [{ path: '/work/a.ts', batches: [smallEdit('tc-1')] }]))
    const loggers = new CapturingLoggerService()
    const { svc } = makeBudgeted({ store, loggerService: loggers })
    await svc.initialize()
    const loadLine = loggers.infos.find((m) => m.includes('loaded from'))
    expect(loadLine).toBeDefined()
    expect(loadLine!.length).toBeLessThan(200)
    expect(loadLine).toContain('1 entries')
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — pinned baseline (agent-reported pre-edit content)', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  const edit = (toolCallId: string): { toolCallId: string; hunks: DiffHunk[] } => ({
    toolCallId,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  })

  it('pins the first reported baseline and ignores later reports (first-touch-wins)', async () => {
    files.set('/work/p.ts', 'current')
    const obs = svc.changesFor(SID)
    const e1 = edit('tc-1')
    svc.record(SID, '/work/p.ts', e1.toolCallId, e1.hunks, { baseline: 'first' })
    const e2 = edit('tc-2')
    svc.record(SID, '/work/p.ts', e2.toolCallId, e2.hunks, { baseline: 'second' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.baseline).toBe('first')
    expect(list[0]?.baselineSource).toBe('reported')
    expect(list[0]?.status).toBe('modified')
    expect(list[0]?.batchCount).toBe(2)
  })

  it('stays comparable when the user hand-edits on top of the agent edit', async () => {
    // The historic false-positive: hunk un-apply against a hand-edited file
    // either degraded or silently rebuilt a wrong baseline. With a pinned
    // baseline the diff is always pinned-vs-disk, whatever the disk holds.
    files.set('/work/p.ts', 'user tweaked this afterwards')
    const obs = svc.changesFor(SID)
    const e1 = edit('tc-1')
    svc.record(SID, '/work/p.ts', e1.toolCallId, e1.hunks, { baseline: 'agent saw this' })
    await flush()
    const list = obs.get()
    expect(list[0]?.status).toBe('modified')
    expect(list[0]?.baseline).toBe('agent saw this')
    expect(list[0]?.current).toBe('user tweaked this afterwards')
  })

  it('treats a null baseline as created even without the created flag', async () => {
    files.set('/work/n.ts', 'body')
    const obs = svc.changesFor(SID)
    const e1 = edit('tc-1')
    svc.record(SID, '/work/n.ts', e1.toolCallId, e1.hunks, { baseline: null })
    await flush()
    const list = obs.get()
    expect(list[0]?.status).toBe('added')
    expect(list[0]?.baseline).toBe('')
  })

  it('self-heals out of the list when disk returns to the pinned baseline', async () => {
    files.set('/work/s.ts', 'same')
    const obs = svc.changesFor(SID)
    const e1 = edit('tc-1')
    svc.record(SID, '/work/s.ts', e1.toolCallId, e1.hunks, { baseline: 'same' })
    await flush()
    expect(obs.get()).toHaveLength(0)
  })

  it('keeps the pinned baseline for a deleted file so the diff stays previewable', async () => {
    const obs = svc.changesFor(SID)
    const e1 = edit('tc-1')
    svc.record(SID, '/work/gone.ts', e1.toolCallId, e1.hunks, { baseline: 'was here' })
    await flush()
    const list = obs.get()
    expect(list[0]?.status).toBe('deleted')
    expect(list[0]?.baseline).toBe('was here')
  })

  it('drops a created-then-deleted file as net-zero', async () => {
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/tmp.ts', 'tc-1', [createHunk(['x'])], { created: true, baseline: null })
    await flush()
    expect(obs.get()).toHaveLength(0)
  })

  it('falls back to hunk reconstruction when the baseline exceeds the per-file cap', async () => {
    svc.maxBaselineBytes = 16
    files.set('/work/big.ts', ['a', 'b', 'NEW', 'c'].join('\n'))
    const obs = svc.changesFor(SID)
    svc.record(
      SID,
      '/work/big.ts',
      'tc-1',
      [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ['-OLD', '+NEW'] }],
      { baseline: 'x'.repeat(100) },
    )
    await flush()
    const list = obs.get()
    expect(list[0]?.baselineSource).toBe('reconstructed')
    expect(list[0]?.baseline).toBe(['a', 'b', 'OLD', 'c'].join('\n'))
  })
})

describe('SessionChangeTrackerService — watched changes (fs-watch fallback)', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('surfaces a watched change with a git baseline', async () => {
    files.set('/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/w.ts', { baseline: 'head' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('watched')
    expect(list[0]?.baselineSource).toBe('git')
    expect(list[0]?.status).toBe('modified')
    expect(list[0]?.baseline).toBe('head')
  })

  it('marks a watched file created when git reports it did not exist before', async () => {
    files.set('/work/new.ts', 'fresh')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/new.ts', { baseline: null })
    await flush()
    const list = obs.get()
    expect(list[0]?.status).toBe('added')
    expect(list[0]?.baseline).toBe('')
  })

  it('degrades a watched change with no obtainable baseline instead of claiming a diff', async () => {
    files.set('/work/u.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/u.ts')
    await flush()
    const list = obs.get()
    expect(list[0]?.status).toBe('degraded')
    expect(list[0]?.baselineSource).toBe('none')
    expect(list[0]?.baseline).toBe('now')
    // Degraded here means "the baseline is not comparable", NOT "there is no
    // content": both texts were read for real. Consumers that write these texts
    // somewhere (the open-diff sync) must be able to tell the two apart.
    expect(list[0]?.hasTexts).toBe(true)
  })

  it('keeps both texts on a row whose hunk could not be located', async () => {
    // Two batches that both describe the edit relative to the ORIGINAL baseline
    // (what an agent reports when it rewrites the same line twice): undoing the
    // newest already lands back on the baseline, so the older one no longer
    // matches anywhere and reconstruction reports `degraded`. The baseline it
    // recovered is still right, and `current` is a genuine disk read — the row
    // must stay usable.
    files.set('/work/t.ts', 'line one\nline two MODIFIED AGAIN')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/t.ts', 'tc-1', [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [' line one', '-line two', '+line two MODIFIED'],
      },
    ])
    svc.record(SID, '/work/t.ts', 'tc-2', [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [' line one', '-line two', '+line two MODIFIED AGAIN'],
      },
    ])
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('degraded')
    expect(list[0]?.hasTexts).toBe(true)
    expect(list[0]?.baseline).toBe('line one\nline two')
    expect(list[0]?.current).toBe('line one\nline two MODIFIED AGAIN')
  })

  it('never downgrades an agent-tracked file to watched', async () => {
    files.set('/work/a.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.record(
      SID,
      '/work/a.ts',
      'tc-1',
      [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
      { baseline: 'agent' },
    )
    svc.recordWatched(SID, '/work/a.ts', { baseline: 'git-head' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('agent')
    expect(list[0]?.baseline).toBe('agent')
  })

  it('dismissWatched hides the entry and blocks re-adds from the watcher', async () => {
    files.set('/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/w.ts', { baseline: 'head' })
    await flush()
    expect(obs.get()).toHaveLength(1)
    svc.dismissWatched(SID, '/work/w.ts')
    await flush()
    expect(obs.get()).toHaveLength(0)
    svc.recordWatched(SID, '/work/w.ts', { baseline: 'head' })
    await flush()
    expect(obs.get()).toHaveLength(0)
  })

  it('an agent report un-dismisses and upgrades a dismissed watched entry', async () => {
    files.set('/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/w.ts', { baseline: 'head' })
    svc.dismissWatched(SID, '/work/w.ts')
    svc.record(SID, '/work/w.ts', 'tc-1', [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] },
    ])
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('agent')
    // The watched entry's earlier git baseline stays pinned (first-touch-wins).
    expect(list[0]?.baseline).toBe('head')
    expect(list[0]?.baselineSource).toBe('git')
  })

  it('drops a watched no-baseline record when the file is gone', async () => {
    // Atomic-write tmp files (create→delete inside one tool call) only ever
    // reach the fs-watcher — no baseline obtainable and nothing on disk.
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/tmp.ts')
    files.remove('/work/tmp.ts')
    await flush()
    expect(obs.get()).toHaveLength(0)
  })

  it('upgrades a watched null baseline when the agent later reports one', async () => {
    files.set('/work/w.ts', 'current on disk')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/w.ts', { baseline: null })
    svc.record(
      SID,
      '/work/w.ts',
      'tc-1',
      [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
      { baseline: '真实旧全文' },
    )
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('modified')
    expect(list[0]?.baseline).toBe('真实旧全文')
    expect(list[0]?.baselineSource).toBe('reported')
  })
})

describe('SessionChangeTrackerService — current-size cap (OOM guard)', () => {
  // A workspace once swept a multi-GB `.vsidx` full-text index into tracking via
  // the fs-watch fallback; recompute then read it whole and OOM'd the renderer.
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    svc.maxCurrentBytes = 1024
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('surfaces a too-large tracked file as degraded without reading it', async () => {
    files.set('/work/big.ts', 'should never be read')
    files.sizes.set(URI.file('/work/big.ts').fsPath, 99 * 1024 * 1024)
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/big.ts', 'tc-1', [createHunk(['x'])], { baseline: 'old' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('degraded')
    expect(list[0]?.baselineSource).toBe('none')
    expect(list[0]?.current).toBe('')
    expect(files.reads).toBe(0)
  })

  it('surfaces a too-large fs-watch (no-baseline) change as degraded without reading it', async () => {
    files.set('/work/big.vsidx', 'should never be read')
    files.sizes.set(URI.file('/work/big.vsidx').fsPath, 99 * 1024 * 1024)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/big.vsidx', { baseline: 'head' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('watched')
    expect(list[0]?.status).toBe('degraded')
    expect(list[0]?.baselineSource).toBe('none')
    expect(files.reads).toBe(0)
  })

  it('restore skips a too-large file entirely', async () => {
    files.set('/work/big.ts', 'should never be read')
    files.sizes.set(URI.file('/work/big.ts').fsPath, 99 * 1024 * 1024)
    svc.record(SID, '/work/big.ts', 'tc-2', [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-ONE', '+TWO'] },
    ])
    await flush()
    const impact = await svc.restore(SID, ['tc-2'])
    expect(impact.filesChanged).toEqual([])
    expect(files.reads).toBe(0)
  })
})

describe('SessionChangeTrackerService — path identity (Windows drive-letter casing)', () => {
  // claude-code reports lowercase drive letters (d:/...) on Windows while the
  // fs-watch fallback reports the workspace folder's casing (D:/...). Both
  // ingresses must key the same record, or the session diff lists the file twice.
  function makeWin32(): { svc: SessionChangeTrackerService; files: FakeFileService } {
    return makeService('win32')
  }

  const editHunk: DiffHunk = {
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: ['-a', '+b'],
  }

  it('recordWatched after an agent record with a different drive-letter casing refreshes, not duplicates', async () => {
    const { svc, files } = makeWin32()
    await svc.initialize()
    files.set('d:/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.record(SID, 'd:/work/w.ts', 'tc-1', [editHunk], { baseline: 'agent' })
    svc.recordWatched(SID, 'D:/work/w.ts', { baseline: 'git-head' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('agent')
    expect(list[0]?.baseline).toBe('agent')
    svc.dispose()
  })

  it('an agent record after recordWatched with a different casing upgrades the same record', async () => {
    const { svc, files } = makeWin32()
    await svc.initialize()
    files.set('d:/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, 'D:/work/w.ts', { baseline: 'head' })
    svc.record(SID, 'd:/work/w.ts', 'tc-1', [editHunk])
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.origin).toBe('agent')
    // The watched entry's earlier git baseline stays pinned (first-touch-wins).
    expect(list[0]?.baseline).toBe('head')
    expect(list[0]?.baselineSource).toBe('git')
    svc.dispose()
  })

  it('dismissWatched matches across casings and keeps the entry dismissed', async () => {
    const { svc, files } = makeWin32()
    await svc.initialize()
    files.set('d:/work/w.ts', 'now')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, 'D:/work/w.ts', { baseline: 'head' })
    await flush()
    expect(obs.get()).toHaveLength(1)
    svc.dismissWatched(SID, 'd:/work/w.ts')
    await flush()
    expect(obs.get()).toHaveLength(0)
    svc.recordWatched(SID, 'D:/work/w.ts', { baseline: 'head' })
    await flush()
    expect(obs.get()).toHaveLength(0)
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — remote workspace (bare POSIX paths inherit authority)', () => {
  function makeRemote(): { svc: SessionChangeTrackerService; files: FakeFileService } {
    const files = new FakeFileService()
    const folder = URI.from({
      scheme: 'remote-ssh',
      authority: 'ssh-remote+host',
      path: '/home/u/project',
    })
    const svc = new SessionChangeTrackerService(
      new FakeStorage(),
      new FakeWorkspaceService(folder),
      new NoopTelemetryService(),
      new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      makePressure(),
      new FakeSessionChangesStore(),
    )
    svc.recomputeThrottleMs = 0
    return { svc, files }
  }

  const editHunk: DiffHunk = {
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: ['-a', '+b'],
  }

  it('resolves a bare POSIX path to the remote workspace scheme/authority', async () => {
    const { svc, files } = makeRemote()
    await svc.initialize()
    files.set('/home/u/project/a.ts', 'b')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/home/u/project/a.ts', 'tc-1', [editHunk], { baseline: 'a' })
    await flush()
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.uri.scheme).toBe('remote-ssh')
    expect(list[0]?.uri.authority).toBe('ssh-remote+host')
    expect(list[0]?.uri.path).toBe('/home/u/project/a.ts')
    expect(list[0]?.path).toBe('/home/u/project/a.ts')
    svc.dispose()
  })

  it('restore rolls a remote-tracked file back through its remote URI', async () => {
    const { svc, files } = makeRemote()
    await svc.initialize()
    files.set('/home/u/project/f.ts', ['a', 'TWO', 'c'].join('\n'))
    svc.record(SID, '/home/u/project/f.ts', 'tc-2', [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-ONE', '+TWO'] },
    ])
    await flush()

    const impact = await svc.restore(SID, ['tc-2'])
    expect(impact.filesChanged).toEqual(['/home/u/project/f.ts'])
    // The remote URI's fsPath is the POSIX host path, so the stub keys it identically.
    expect(files.files.get('/home/u/project/f.ts')).toBe(['a', 'ONE', 'c'].join('\n'))
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — edit-storm resilience (EMFILE guard)', () => {
  /** Build a service with a real throttle so a burst of records coalesces. */
  function makeThrottled(throttleMs: number): {
    svc: SessionChangeTrackerService
    files: FakeFileService
  } {
    const files = new FakeFileService()
    const svc = new SessionChangeTrackerService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      new NoopTelemetryService(),
      new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      makePressure(),
      new FakeSessionChangesStore(),
    )
    svc.recomputeThrottleMs = throttleMs
    return { svc, files }
  }

  it('coalesces a burst of records into a single recompute', async () => {
    const { svc, files } = makeThrottled(20)
    await svc.initialize()
    // 200 tracked files, each edited many times in a tight loop — the shape that
    // exhausted file handles in production.
    for (let f = 0; f < 200; f++) files.set(`/work/f${f}.ts`, `v${f}`)
    const obs = svc.changesFor(SID)
    for (let round = 0; round < 50; round++) {
      for (let f = 0; f < 200; f++) {
        svc.record(SID, `/work/f${f}.ts`, `tc-${f}-${round}`, [createHunk([`v${f}`])], {
          created: true,
        })
      }
    }
    // Before the throttle fires, no recompute reads have happened yet.
    expect(files.reads).toBe(0)
    await new Promise((r) => setTimeout(r, 40))
    // Exactly one recompute pass ran: one read per file, not per (file × edit).
    expect(files.reads).toBe(200)
    expect(obs.get()).toHaveLength(200)
    svc.dispose()
  })

  it('bounds concurrent reads within a recompute', async () => {
    const { svc, files } = makeThrottled(0)
    await svc.initialize()
    const obs = svc.changesFor(SID)
    files.deferReads = true
    for (let f = 0; f < 100; f++) {
      files.set(`/work/f${f}.ts`, `v${f}`)
      svc.record(SID, `/work/f${f}.ts`, `tc-${f}`, [createHunk([`v${f}`])], { created: true })
    }
    await new Promise((r) => setTimeout(r, 20))
    expect(files.reads).toBe(100)
    expect(obs.get()).toHaveLength(100)
    // Never open more than the concurrency cap at once, regardless of file count.
    expect(files.peakInFlight).toBeLessThanOrEqual(8)
    svc.dispose()
  })

  it('runs one pass at a time, merging the requests that land mid-pass', async () => {
    const { svc, files } = makeThrottled(0)
    await svc.initialize()
    const obs = svc.changesFor(SID)
    files.set('/work/a.ts', 'v1')
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(files.reads).toBe(1)

    // Park the next pass inside its read. On a loaded runner a 1ms sleep can be
    // delayed past a short read window, so scheduling the requests by sleep is a
    // bet; the gate holds the pass open until the test lets it go.
    files.peakInFlight = 0
    const gate = files.holdNextRead()
    files.bumpMtime('/work/a.ts')
    svc.recordWatched(SID, '/work/a.ts')
    await gate.entered
    expect(files.reads).toBe(2)

    // Both requests land while the pass is provably suspended. They coalesce in
    // the throttle window, and each bumped the mtime past what the suspended
    // pass already stat'ed, so its follow-up cannot answer from the cache.
    files.bumpMtime('/work/a.ts')
    svc.recordWatched(SID, '/work/a.ts')
    files.bumpMtime('/work/a.ts')
    svc.recordWatched(SID, '/work/a.ts')
    // Deliver the throttled request while the pass is still parked: its 0ms
    // deadline is earlier than this sleep's, so it runs first even if the loop
    // stalls. Still the same pass — no eager second one started.
    await flush()
    expect(files.reads).toBe(2)
    // Delivered to the running pass — not merely queued until after it ends,
    // which would still total three reads without ever exercising the merge.
    expect(hasPendingRecompute(svc, SID)).toBe(true)

    gate.release()
    await flush()

    // The throttle only coalesces *requests*; a pass outlives its window, so
    // without the single-flight guard those three would each start their own
    // overlapping pass over the same record.
    expect(files.peakInFlight).toBe(1)
    // ...and none of them is dropped: the running pass is followed by exactly
    // one more that absorbs all three.
    expect(files.reads).toBe(3)
    expect(obs.get()).toHaveLength(1)
    svc.dispose()
  })

  it('does not let a pass that outlived its session republish a cleared list', async () => {
    const { svc, files } = makeThrottled(0)
    await svc.initialize()
    const obs = svc.changesFor(SID)
    files.set('/work/a.ts', 'v1')
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(obs.get()).toHaveLength(1)

    // Hold the next pass inside its read, clear the session underneath it, then let
    // the read finish: the rows it built describe a session that no longer exists.
    files.readDelayMs = 20
    files.bumpMtime('/work/a.ts')
    svc.recordWatched(SID, '/work/a.ts')
    for (let i = 0; i < 200 && files.reads < 2; i++) await new Promise((r) => setTimeout(r, 1))
    expect(files.reads).toBe(2)
    svc.clear(SID)
    await new Promise((r) => setTimeout(r, 40))

    // `changesFor` never recomputes an observable that already exists, so a row
    // republished here would stay on screen — and hold both its texts — forever.
    expect(obs.get()).toEqual([])
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — build cache (size + mtime)', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('reads an unchanged file once, however often it is recomputed', async () => {
    files.set('/work/a.ts', 'v1')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(files.reads).toBe(1)

    // Two more triggers that change nothing on disk — a churning build process
    // next to a tracked file used to re-read it on every pass.
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    expect(files.reads).toBe(1)
    expect(obs.get()).toHaveLength(1)
  })

  it('re-reads only the file whose content moved', async () => {
    files.set('/work/a.ts', 'a1')
    files.set('/work/b.ts', 'b1')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    svc.recordWatched(SID, '/work/b.ts')
    await flush()
    expect(files.reads).toBe(2)

    files.set('/work/a.ts', 'a2')
    svc.recordWatched(SID, '/work/a.ts')
    svc.recordWatched(SID, '/work/b.ts')
    await flush()

    expect(files.reads).toBe(3)
    const a = obs.get().find((c) => c.path.endsWith('a.ts'))
    expect(a?.current).toBe('a2')
  })

  it('re-reads when the record changed although the file did not', async () => {
    files.set('/work/a.ts', 'v1')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(files.reads).toBe(1)
    expect(obs.get()[0]?.baselineSource).toBe('none')

    // An agent report pins a real baseline for the same on-disk content, so the
    // row has to be rebuilt even though (size, mtime) are untouched.
    svc.record(SID, '/work/a.ts', 'tc-1', [createHunk(['v1'])], { baseline: '' })
    await flush()

    expect(files.reads).toBe(2)
    expect(obs.get()[0]?.baselineSource).toBe('reported')
    expect(obs.get()[0]?.status).toBe('added')
  })

  it('does not install a row the pass built before the record was rewritten', async () => {
    files.set('/work/a.ts', 'v1')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(obs.get()[0]?.baselineSource).toBe('none')

    // An agent report for the same path lands while the next pass is suspended
    // in stat(): the pass read the record's cache before that report existed, so
    // the row it is holding describes the pre-report record. Publishing it is
    // survivable (the pass re-runs), but caching it under the record's NEW
    // revision is not — every later pass would serve it as current, and the
    // file's own size/mtime never move to break the tie.
    files.onStat = () => {
      files.onStat = undefined
      svc.record(SID, '/work/a.ts', 'tc-1', [createHunk(['v1'])], { baseline: '' })
    }
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    expect(obs.get()[0]?.baselineSource).toBe('reported')
    expect(obs.get()[0]?.status).toBe('added')
  })

  it('caches the row the budget published, not the one it released', async () => {
    // Two rows that fit individually but not together, so the per-session cap
    // has to release one of them. Agent-reported rows carry a pinned baseline, so
    // the read is not skipped by "the cap would degrade this anyway" — the budget
    // releasing a row it already paid to read is what this test is about.
    svc.maxLiveChangeBytes = 1000
    const a = 'a'.repeat(400)
    const b = 'b'.repeat(400)
    files.set('/work/a.ts', a)
    files.set('/work/b.ts', b)
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/a.ts', 'tc-a', [createHunk([a])], { baseline: '' })
    svc.record(SID, '/work/b.ts', 'tc-b', [createHunk([b])], { baseline: '' })
    await flush()
    expect(files.reads).toBe(2)
    expect(obs.get().filter((c) => !c.hasTexts)).toHaveLength(1)

    // Pressure gone, nothing on disk changed. A cache holding the pre-cap rows
    // would hand the released texts straight back — and keep a second copy of
    // them alive in the meantime, unaccounted for by `_liveChangeBytes`.
    svc.maxLiveChangeBytes = 1_000_000
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    expect(files.reads).toBe(2)
    expect(obs.get().filter((c) => !c.hasTexts)).toHaveLength(1)
  })

  it('does not cache a verdict built from a failed read', async () => {
    files.set('/work/a.ts', 'v1')
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/a.ts', 'tc-1', [createHunk(['v1'])], { baseline: 'v0' })
    await flush()
    expect(obs.get()[0]?.status).toBe('modified')

    // Move the stamp so the cache can't answer, then fail the read: the file is
    // still there, we just can't see it, so the row reports deleted (as it
    // always has). That verdict must not be frozen under this stamp, or a
    // transient EACCES/EMFILE would outlive itself.
    files.bumpMtime('/work/a.ts')
    files.failReads = true
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(obs.get()[0]?.status).toBe('deleted')

    // Nothing on disk changed in the meantime; the read simply works again.
    files.failReads = false
    svc.recordWatched(SID, '/work/a.ts')
    await flush()
    expect(obs.get()[0]?.status).toBe('modified')
    expect(obs.get()[0]?.current).toBe('v1')
  })
})

describe('SessionChangeTrackerService — binary files never enter tracking', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('drops a binary watched change without ever reading it whole', async () => {
    files.set('/work/out.obj', 'content the tracker must not read')
    files.binaryPaths.add(URI.file('/work/out.obj').fsPath)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/out.obj')
    await flush()

    expect(files.reads).toBe(0)
    expect(obs.get()).toHaveLength(0)
  })

  it('probes a binary once, not on every recompute', async () => {
    files.set('/work/out.obj', 'x')
    files.binaryPaths.add(URI.file('/work/out.obj').fsPath)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/out.obj')
    await flush()
    expect(files.headReads).toBe(1)

    svc.recordWatched(SID, '/work/out.obj')
    await flush()
    svc.recordWatched(SID, '/work/out.obj')
    await flush()

    expect(files.headReads).toBe(1)
    expect(obs.get()).toHaveLength(0)
  })

  it('leaves a text sibling of a binary file tracked', async () => {
    files.set('/work/src/a.ts', 'const a = 1')
    files.set('/work/out.obj', '\u0000\u0001')
    files.binaryPaths.add(URI.file('/work/out.obj').fsPath)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/src/a.ts')
    svc.recordWatched(SID, '/work/out.obj')
    await flush()

    expect(obs.get()).toHaveLength(1)
    expect(obs.get()[0]?.path.endsWith('a.ts')).toBe(true)
  })

  it('drops a binary file the agent reported too', async () => {
    files.set('/work/out.obj', 'x')
    files.binaryPaths.add(URI.file('/work/out.obj').fsPath)
    const obs = svc.changesFor(SID)
    svc.record(SID, '/work/out.obj', 'tc-1', [createHunk(['x'])], { baseline: '' })
    await flush()

    expect(files.reads).toBe(0)
    expect(obs.get()).toHaveLength(0)
  })

  it('keeps a file whose probe failed', async () => {
    files.set('/work/a.ts', 'v1')
    files.headErrors = true
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    expect(obs.get()).toHaveLength(1)
    expect(files.reads).toBe(1)
  })

  it('never reads a file the live budget would degrade anyway', async () => {
    svc.maxLiveChangeBytes = 1000
    files.set('/work/big.log', 'x'.repeat(5000))
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/big.log')
    await flush()

    expect(files.reads).toBe(0)
    expect(obs.get()).toHaveLength(1)
    expect(obs.get()[0]?.status).toBe('degraded')
    expect(obs.get()[0]?.hasTexts).toBe(false)
  })

  it('still reads a file that fits the live budget', async () => {
    svc.maxLiveChangeBytes = 1000
    files.set('/work/small.log', 'x'.repeat(100))
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/small.log')
    await flush()

    expect(files.reads).toBe(1)
    expect(obs.get()[0]?.hasTexts).toBe(true)
  })
})

describe('SessionChangeTrackerService — non-regular paths', () => {
  let svc: SessionChangeTrackerService
  let files: FakeFileService
  beforeEach(async () => {
    const made = makeService()
    svc = made.svc
    files = made.files
    await svc.initialize()
  })
  afterEach(() => svc.dispose())

  it('never reads a tracked directory, on any recompute', async () => {
    // The regression: stat() succeeds on a directory and reports a small size,
    // so the size check passed and every recompute issued a read that could
    // only ever fail with EISDIR — a permanent loop that also flooded the log.
    files.addDirectory('/work/conf/Final')
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/conf/Final')
    await flush()
    svc.recordWatched(SID, '/work/conf/Final')
    await flush()

    expect(files.reads).toBe(0)
    const list = obs.get()
    expect(list).toHaveLength(1)
    expect(list[0]?.status).toBe('degraded')
    expect(list[0]?.hasTexts).toBe(false)
  })

  it('skips a directory during restore instead of throwing', async () => {
    files.addDirectory('/work/conf/Final')
    svc.record(SID, '/work/conf/Final', 'tc-1', [createHunk(['a'])], { baseline: '' })
    await flush()

    const impact = await svc.restore(SID, ['tc-1'])
    expect(impact.filesChanged).toHaveLength(0)
    expect(files.reads).toBe(0)
  })
})

describe('SessionChangeTrackerService — live change budget', () => {
  it('degrades the heaviest rows so live diff bytes stay under the cap', async () => {
    // Each row holds baseline AND current in full. Nothing measured or released
    // that array before, which is how a renderer climbed past 5GB and was
    // OOM-killed while every persisted-state budget still looked healthy.
    const { svc, files } = makeService()
    await svc.initialize()
    svc.maxLiveChangeBytes = 4096

    const obs = svc.changesFor(SID)
    const big = 'x'.repeat(2000)
    const small = 'y'.repeat(10)
    files.set('/work/big1.ts', big)
    files.set('/work/big2.ts', big)
    files.set('/work/small.ts', small)
    for (const [path, content] of [
      ['/work/big1.ts', big],
      ['/work/big2.ts', big],
      ['/work/small.ts', small],
    ] as const) {
      svc.record(SID, path, `tc-${path}`, [createHunk([content])], { baseline: '' })
    }
    await flush()

    const list = obs.get()
    expect(list).toHaveLength(3)
    const liveBytes = list.reduce((sum, c) => sum + (c.baseline.length + c.current.length) * 2, 0)
    expect(liveBytes).toBeLessThanOrEqual(4096)
    // The small row keeps its texts; the heavy ones are the ones that gave way.
    expect(list.find((c) => c.path.endsWith('small.ts'))?.current).toBe(small)
    expect(list.filter((c) => c.status === 'degraded').length).toBeGreaterThan(0)
    svc.dispose()
  })

  it('leaves rows intact when they fit the budget', async () => {
    const { svc, files } = makeService()
    await svc.initialize()
    const obs = svc.changesFor(SID)
    files.set('/work/a.ts', 'current')
    svc.record(SID, '/work/a.ts', 'tc-1', [createHunk(['a'])], { baseline: 'a' })
    await flush()
    expect(obs.get()[0]?.status).toBe('modified')
    expect(obs.get()[0]?.current).toBe('current')
    svc.dispose()
  })

  it('charges a row whose baseline mirrors its text once, not twice', async () => {
    // A watched file with no obtainable pre-change content carries `baseline = current`
    // — one string held by reference, not two copies. Charging for two would degrade
    // such rows at half the budget they really cost, and would over-report them in the
    // release log that exists to say where the heap went.
    const { svc, files } = makeService()
    await svc.initialize()
    const obs = svc.changesFor(SID)
    files.set('/work/a.ts', 'z'.repeat(100))
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    expect(obs.get()[0]?.baselineSource).toBe('none')
    expect(obs.get()[0]?.baseline).toBe(obs.get()[0]?.current)
    expect(liveBytesOf(svc, SID)).toBe(200)
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — global live change budget', () => {
  it('releases another session rows once the total is over the ceiling', async () => {
    const { svc, files } = makeService()
    await svc.initialize()
    svc.maxLiveChangeTotalBytes = 4096

    const cold = 'sess-cold'
    const hot = 'sess-hot'
    const coldObs = svc.changesFor(cold)
    const hotObs = svc.changesFor(hot)
    const big = 'x'.repeat(2000)
    files.set('/work/cold.ts', big)
    files.set('/work/hot.ts', big)

    svc.record(cold, '/work/cold.ts', 'tc-cold', [createHunk([big])], { baseline: '' })
    await flush()
    expect(coldObs.get()[0]?.current).toBe(big)

    // The hot session's own rows fit its per-session cap, but together the two
    // sessions blow the global ceiling — the colder one is what gives way.
    svc.record(hot, '/work/hot.ts', 'tc-hot', [createHunk([big])], { baseline: '' })
    await flush()

    expect(hotObs.get()[0]?.current).toBe(big)
    expect(coldObs.get()[0]?.status).toBe('degraded')
    expect(coldObs.get()[0]?.current).toBe('')
    // The released texts must not survive in the cold session's build cache: it
    // is cold precisely because nothing will recompute it, so a copy parked
    // there would never be reclaimed, while its bytes are already reported gone.
    expect(cachedRowsWithTexts(svc, cold)).toBe(0)
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — memory pressure releaser', () => {
  function makeWithPressure(): {
    svc: SessionChangeTrackerService
    files: FakeFileService
    pressure: MemoryPressureService
  } {
    const files = new FakeFileService()
    const pressure = makePressure()
    const svc = new SessionChangeTrackerService(
      new FakeStorage(),
      new FakeWorkspaceService(),
      new NoopTelemetryService(),
      new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      pressure,
      new FakeSessionChangesStore(),
    )
    svc.recomputeThrottleMs = 0
    return { svc, files, pressure }
  }

  it('registers itself so the heap watermark can name it', () => {
    const { svc, pressure } = makeWithPressure()
    expect(pressure.releaserIds()).toContain('sessionChanges.liveTexts')
    svc.dispose()
  })

  // Regression (OOM): the live rows — two full copies of every changed file, per
  // session — were the memory the renderer died with, and they had no releaser at
  // all, so the holdership report could not account for them and nothing could ask
  // them to give the heap back.
  it('hands back every live text at critical, keeping the rows', async () => {
    const { svc, files, pressure } = makeWithPressure()
    await svc.initialize()
    const big = 'x'.repeat(5000)
    files.set('/work/a.ts', big)
    files.set('/work/b.ts', big)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    svc.recordWatched(SID, '/work/b.ts')
    await flush()
    expect(obs.get()).toHaveLength(2)
    expect(obs.get()[0]?.hasTexts).toBe(true)

    const reports = pressure.release(MemoryPressureLevel.Critical)
    // Two row texts at 2 bytes per UTF-16 unit. These are watched rows with no
    // obtained baseline, so each row holds one text (`baseline` mirrors `current`)
    // — the count has to match what the rows really hold, or the release log the
    // incident report is read from would be inventing bytes.
    expect(reports).toEqual([{ id: 'sessionChanges.liveTexts', freed: 2 * big.length * 2 }])

    // The rows survive as "changed but not comparable" — the list still shows what
    // the agent touched, which is the part the user acts on.
    expect(obs.get()).toHaveLength(2)
    for (const row of obs.get()) {
      expect(row.status).toBe('degraded')
      expect(row.current).toBe('')
      expect(row.baseline).toBe('')
    }
    // And the cached copies go with them, or the release would be accounting only.
    expect(cachedRowsWithTexts(svc, SID)).toBe(0)
    svc.dispose()
  })

  it('leaves the live texts alone at elevated', async () => {
    const { svc, files, pressure } = makeWithPressure()
    await svc.initialize()
    const big = 'x'.repeat(5000)
    files.set('/work/a.ts', big)
    const obs = svc.changesFor(SID)
    svc.recordWatched(SID, '/work/a.ts')
    await flush()

    // The whole live-text budget is a rounding error next to the elevated line, so
    // giving up the inline diff there costs the user something and frees nothing.
    expect(pressure.release(MemoryPressureLevel.Elevated)).toEqual([])
    expect(obs.get()[0]?.hasTexts).toBe(true)
    svc.dispose()
  })

  it('reports nothing when there are no live texts to give back', () => {
    const { svc, pressure } = makeWithPressure()
    expect(pressure.release(MemoryPressureLevel.Critical)).toEqual([])
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — sharded persistence', () => {
  function shardOf(
    sessionId: string,
    files: readonly unknown[],
    schemaVersion = 3,
  ): { schemaVersion: number; sessionId: string; files: readonly unknown[] } {
    return { schemaVersion, sessionId, files }
  }

  function persistedFile(path: string, baseline: string): unknown {
    return { path, batches: [], batchCount: 0, origin: 'agent', baseline }
  }

  function shardIn(
    store: FakeSessionChangesStore,
    sessionId: string,
    scopeKey = store.scopeKey,
  ): { files: { path: string; batches: readonly unknown[] }[] } | undefined {
    return store.shard(sessionId, scopeKey)
  }

  function makeTracker(overrides: {
    store?: FakeSessionChangesStore
    storage?: FakeStorage
    maxTrackedSessions?: number
  }): {
    svc: SessionChangeTrackerService
    files: FakeFileService
    storage: FakeStorage
    store: FakeSessionChangesStore
  } {
    const storage = overrides.storage ?? new FakeStorage()
    const store = overrides.store ?? new FakeSessionChangesStore()
    const files = new FakeFileService()
    const svc = new SessionChangeTrackerService(
      storage,
      new FakeWorkspaceService(),
      new NoopTelemetryService(),
      new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      makePressure(),
      store,
    )
    svc.recomputeThrottleMs = 0
    svc.yieldBetweenPersists = async () => {}
    if (overrides.maxTrackedSessions !== undefined) {
      svc.maxTrackedSessions = overrides.maxTrackedSessions
    }
    return { svc, files, storage, store }
  }

  it('sends only the dirty session, never the other sessions bodies', async () => {
    const store = new FakeSessionChangesStore()
    store.seed(
      'w1',
      'cold',
      shardOf('cold', [persistedFile('/work/cold.ts', 'cold-only-baseline')]),
    )
    store.seed('w1', 'hot', shardOf('hot', []))
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    // The seeded v1 shards are rewritten as v2 on first flush; start from a
    // clean slate so the assertion is about the steady-state incremental write.
    await svc.flush()
    store.writes.length = 0
    store.commits.length = 0

    files.set('/work/hot.ts', 'b')
    svc.record('hot', '/work/hot.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    expect(store.writes).toHaveLength(1)
    const write = store.writes[0]!
    expect(write.sessionId).toBe('hot')
    expect(JSON.stringify(write.entries)).not.toContain('cold-only-baseline')
    expect(JSON.stringify(write.entries)).toContain('/work/hot.ts')
    // Only the edited file and the index are sent — never the cold session.
    expect(store.commits).toHaveLength(1)
    expect(store.commits[0]!.sessionId).toBe('hot')
    svc.dispose()
  })

  it('keeps a mutation made while its write is in flight', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    files.set('/work/a.ts', 'b')

    const gate = store.holdNextWrite()
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    const firstFlush = svc.flush()
    await gate.entered
    svc.record('s1', '/work/a.ts', 'tc-2', [createHunk(['c'])])
    gate.release()
    await firstFlush

    await svc.flush()
    expect(store.writes).toHaveLength(2)
    expect(shardIn(store, 's1')?.files[0]?.batches).toHaveLength(2)
    svc.dispose()
  })

  it('retains a failed write and retries it on the next mutation', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    files.set('/work/a.ts', 'b')

    store.failWrites = true
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()
    expect(store.writes).toHaveLength(1)
    expect(shardIn(store, 's1')).toBeUndefined()

    store.failWrites = false
    svc.record('s1', '/work/a.ts', 'tc-2', [createHunk(['c'])])
    await svc.flush()

    expect(store.writes).toHaveLength(2)
    expect(shardIn(store, 's1')?.files[0]?.batches).toHaveLength(2)
    svc.dispose()
  })

  it('removes the shard when a session is cleared', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    svc.clear('s1')
    await svc.flush()

    expect(store.removals.map((r) => r.sessionId)).toEqual(['s1'])
    expect(store.order()).not.toContain('s1')
    svc.dispose()
  })

  it('persists the post-rewind batches instead of the rolled-back ones', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    files.set('/work/f.ts', ['a', 'TWO', 'c'].join('\n'))
    svc.record('s1', '/work/f.ts', 'tc-1', [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-A', '+a'] },
    ])
    svc.record('s1', '/work/f.ts', 'tc-2', [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-ONE', '+TWO'] },
    ])
    await svc.flush()

    await svc.restore('s1', ['tc-2'])
    await svc.flush()

    const batches = shardIn(store, 's1')?.files[0]?.batches as { toolCallId: string }[] | undefined
    expect(batches?.map((b) => b.toolCallId)).toEqual(['tc-1'])
    svc.dispose()
  })

  it('drops load-pruned sessions from the store, not just memory', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'old', shardOf('old', [persistedFile('/work/old.ts', 'o')]))
    store.seed('w1', 'new', shardOf('new', [persistedFile('/work/new.ts', 'n')]))
    const { svc } = makeTracker({ store, maxTrackedSessions: 1 })
    await svc.initialize()
    await svc.flush()

    expect(svc.hasEntry('old', '/work/old.ts')).toBe(false)
    expect(svc.hasEntry('new', '/work/new.ts')).toBe(true)
    expect(store.removals.map((r) => r.sessionId)).toEqual(['old'])
    expect(store.order()).toEqual(['new'])
    svc.dispose()
  })

  it('skips an unreadable shard without deleting or treating it as empty', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'good', shardOf('good', [persistedFile('/work/g.ts', 'g')]))
    store.seed('w1', 'unknown', shardOf('unknown', [], 99))
    const { svc } = makeTracker({ store })
    await svc.initialize()
    await svc.flush()

    expect(svc.hasEntry('good', '/work/g.ts')).toBe(true)
    expect(svc.hasEntry('unknown', '/work/u.ts')).toBe(false)
    expect(store.removals).toEqual([])
    expect(store.order()).toContain('unknown')
    svc.dispose()
  })

  it('merges edits made before initialize finished into the loaded shard', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'old', shardOf('old', []))
    const { svc, files } = makeTracker({ store })
    files.set('/work/a.ts', 'b')
    svc.record('old', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })

    await svc.initialize()
    await svc.flush()

    const filesOnDisk = shardIn(store, 'old')?.files
    expect(filesOnDisk).toHaveLength(1)
    expect(filesOnDisk?.[0]?.path).toBe('/work/a.ts')
    expect(filesOnDisk?.[0]?.batches).toHaveLength(1)
    svc.dispose()
  })

  it('keeps a tail write on the outgoing bucket after a workspace switch', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'old', shardOf('old', []))
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()
    files.set('/work/a.ts', 'b')

    const gate = store.holdNextWrite()
    svc.record('old', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    const firstFlush = svc.flush()
    await gate.entered
    svc.record('old', '/work/a.ts', 'tc-2', [createHunk(['c'])])

    store.scopeKey = 'w2'
    storage.fireWorkspaceScope()
    gate.release()
    await firstFlush

    await expect
      .poll(() => [...store.handles.values()].includes('w2'), { timeout: 1000 })
      .toBe(true)
    await svc.flush()

    expect(store.writes.every((w) => w.scopeKey === 'w1')).toBe(true)
    expect(store.buckets.get('w2')?.sessions.size ?? 0).toBe(0)
    expect(svc.hasEntry('old', '/work/a.ts')).toBe(false)
    svc.dispose()
  })

  it('retries a failed outgoing-bucket drain through its own handle after the swap', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'old', shardOf('old', []))
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()
    files.set('/work/a.ts', 'b')

    store.failWrites = true
    svc.record('old', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()
    expect(shardIn(store, 'old', 'w1')?.files).toHaveLength(0)

    const gate = store.holdNextWrite()
    store.scopeKey = 'w2'
    storage.fireWorkspaceScope()
    await gate.entered
    gate.release()
    await expect
      .poll(() => [...store.handles.values()].includes('w2'), { timeout: 1000 })
      .toBe(true)

    store.failWrites = false
    await svc.flush()
    expect(shardIn(store, 'old', 'w1')?.files[0]?.batches).toHaveLength(1)
    expect(store.writes.filter((w) => w.scopeKey === 'w2')).toHaveLength(0)
    expect(svc.hasEntry('old', '/work/a.ts')).toBe(false)
    svc.dispose()
  })
})

describe('SessionChangeTrackerService — incremental v2 persistence', () => {
  function makeTracker(overrides: { store?: FakeSessionChangesStore; storage?: FakeStorage }): {
    svc: SessionChangeTrackerService
    files: FakeFileService
    storage: FakeStorage
    store: FakeSessionChangesStore
  } {
    const storage = overrides.storage ?? new FakeStorage()
    const store = overrides.store ?? new FakeSessionChangesStore()
    const files = new FakeFileService()
    const svc = new SessionChangeTrackerService(
      storage,
      new FakeWorkspaceService(),
      new NoopTelemetryService(),
      new StubLoggerService(),
      files,
      new UriIdentityService('linux'),
      makePressure(),
      store,
    )
    svc.recomputeThrottleMs = 0
    svc.yieldBetweenPersists = async () => {}
    return { svc, files, storage, store }
  }

  function shardOf(sessionId: string, files: readonly unknown[]): unknown {
    return { schemaVersion: 3, sessionId, files }
  }

  function persistedFile(path: string, baseline: string): unknown {
    return { path, batches: [], batchCount: 0, origin: 'agent', baseline }
  }

  it('sends only the changed entry and the index after a baseline is pinned', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()

    const baseline = 'x'.repeat(1_500_000)
    for (let f = 0; f < 3; f++) files.set(`/work/f${f}.ts`, `content-${f}`)
    for (let f = 0; f < 3; f++) {
      svc.record('s1', `/work/f${f}.ts`, `tc-pin-${f}`, [createHunk(['x'])], { baseline })
      for (let i = 0; i < 100; i++) {
        svc.record('s1', `/work/f${f}.ts`, `tc-${f}-${i}`, [createHunk([`edit${i}`])])
      }
    }
    await svc.flush()
    expect(store.baselineWrites.length).toBeGreaterThan(0)

    store.writes.length = 0
    store.baselineWrites.length = 0
    store.commits.length = 0

    const start = performance.now()
    svc.record('s1', '/work/f0.ts', 'tc-final', [createHunk(['final edit'])])
    await svc.flush()
    const elapsed = performance.now() - start

    expect(store.baselineWrites).toHaveLength(0)
    expect(store.writes).toHaveLength(1)
    expect(store.writes[0]!.entries.map((entry) => entry.key)).toEqual(['/work/f0.ts'])
    expect(store.commits).toHaveLength(1)

    // P1-b: every frame of this steady-state write stays far below the 1MiB line.
    const payloads = [
      ...store.writes.map((write) => JSON.stringify(write.entries)),
      ...store.baselineWrites.map((write) => JSON.stringify(write)),
      ...store.commits.map((commit) => JSON.stringify(commit.files)),
    ]
    const largest = Math.max(...payloads.map((payload) => payload.length))
    const total = payloads.reduce((sum, payload) => sum + payload.length, 0)
    const entry = store.writes[0]!.entries[0]!
    const stringifyStart = performance.now()
    JSON.stringify(entry)
    const stringifyMs = performance.now() - stringifyStart
    console.log(
      `[sessionChanges v2] frames=${payloads.length} largest=${largest}B total=${total}B ` +
        `flush=${elapsed.toFixed(2)}ms stringify=${stringifyMs.toFixed(3)}ms`,
    )
    expect(largest).toBeLessThan(1024 * 1024)
    svc.dispose()
  })

  it('chunks a large baseline so no single frame exceeds 1MiB', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()

    // ~4MiB of JSON-escaped baseline (each \n doubles), just under the pin cap.
    const baseline = '\n'.repeat(2_000_000)
    files.set('/work/big.ts', 'current')
    svc.record('s1', '/work/big.ts', 'tc-1', [createHunk(['current'])], { baseline })
    await svc.flush()

    expect(store.baselineWrites.length).toBeGreaterThan(1)
    for (const write of store.baselineWrites) {
      expect(JSON.stringify(write).length).toBeLessThan(1024 * 1024)
    }
    expect(store.baselineWrites.map((write) => write.text).join('')).toBe(baseline)
    svc.dispose()
  })

  it('resends the baseline after a failed write instead of trusting the cache', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    await svc.initialize()
    files.set('/work/a.ts', 'b')

    store.failWrites = true
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()
    expect(store.shard('s1')).toBeUndefined()

    store.failWrites = false
    store.writes.length = 0
    store.baselineWrites.length = 0
    await svc.flush()

    expect(store.writes.map((write) => write.sessionId)).toEqual(['s1'])
    expect(store.baselineWrites.map((write) => write.text).join('')).toBe('a')
    expect(store.shard('s1')?.files[0]?.batches).toHaveLength(1)
    svc.dispose()
  })

  it('reuses a same-bucket reload without re-reading shards, then writes incrementally', async () => {
    const store = new FakeSessionChangesStore()
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    // Our own write bumped the manifest, so the first reload re-reads once.
    storage.fireWorkspaceScope()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    expect(store.readCalls).toBe(1)

    // A second reload with no intervening write reuses the loaded state.
    const readsBefore = store.readCalls
    storage.fireWorkspaceScope()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    expect(store.readCalls).toBe(readsBefore)
    expect(svc.hasEntry('s1', '/work/a.ts')).toBe(true)

    store.writes.length = 0
    store.baselineWrites.length = 0
    store.commits.length = 0
    svc.record('s1', '/work/a.ts', 'tc-2', [createHunk(['c'])])
    await svc.flush()

    expect(store.writes).toHaveLength(1)
    expect(store.writes[0]!.entries.map((entry) => entry.key)).toEqual(['/work/a.ts'])
    expect(store.baselineWrites).toHaveLength(0)
    expect(store.commits).toHaveLength(1)
    svc.dispose()
  })

  it('migrates a v1 shard to v2 on the first write', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 's1', shardOf('s1', [persistedFile('/work/a.ts', 'old')]))
    const { svc } = makeTracker({ store })
    await svc.initialize()
    await svc.flush()

    expect(store.buckets.get('w1')?.sessions.get('s1')?.kind).toBe('v2')
    expect(store.shard('s1')?.files[0]?.path).toBe('/work/a.ts')
    expect(store.commits).toHaveLength(1)
    svc.dispose()
  })

  it('writes a session slimmed on load back as v2', async () => {
    const store = new FakeSessionChangesStore()
    store.seed(
      'w1',
      'bulky',
      shardOf('bulky', [
        {
          path: '/work/h.ts',
          baseline: 'a',
          batches: [
            {
              toolCallId: 'tc-9',
              hunks: [
                {
                  oldStart: 1,
                  oldLines: 0,
                  newStart: 1,
                  newLines: 1,
                  lines: [`+${'x'.repeat(1000)}`],
                },
              ],
            },
          ],
        },
      ]),
    )
    const { svc } = makeTracker({ store })
    svc.maxSessionBytes = 512
    await svc.initialize()
    await svc.flush()

    expect(store.buckets.get('w1')?.sessions.get('bulky')?.kind).toBe('v2')
    expect(store.shard('bulky')?.files[0]?.batches).toEqual([])
    svc.dispose()
  })

  it('resends a file whose revision collided with a pre-load edit', async () => {
    const store = new FakeSessionChangesStore()
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()
    files.set('/work/a.ts', 'b')
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()
    expect(store.commits).toHaveLength(1)

    store.writes.length = 0
    store.commits.length = 0
    // The reload re-reads (our write bumped the manifest version); hold it so a
    // record lands while the load is in flight.
    const gate = store.holdNextList()
    storage.fireWorkspaceScope()
    await gate.entered
    svc.record('s1', '/work/a.ts', 'tc-2', [createHunk(['c'])])
    gate.release()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    await svc.flush()

    expect(store.writes).toHaveLength(1)
    expect(store.writes[0]!.entries.map((entry) => entry.key)).toEqual(['/work/a.ts'])
    expect(store.commits).toHaveLength(1)
    expect(store.shard('s1')?.files[0]?.batches).toHaveLength(2)
    svc.dispose()
  })

  it('rewrites a v2 session slimmed on a same-bucket reload', async () => {
    const store = new FakeSessionChangesStore()
    const seedHandle = (await store.openBucket()).handle
    await store.writeEntries(seedHandle, 'bulky', [{ key: '/work/h.ts', gen: 'b1', batches: [] }])
    await store.commitIndex(seedHandle, 'bulky', [
      { key: '/work/h.ts', path: '/work/h.ts', batchCount: 0, origin: 'agent', gen: 'b1' },
    ])
    const storage = new FakeStorage()
    const { svc } = makeTracker({ store, storage })
    svc.maxSessionBytes = 512
    await svc.initialize()

    // Another window records a large batch, so the reloaded session exceeds the
    // per-session budget and is slimmed.
    await store.writeEntries(seedHandle, 'bulky', [
      {
        key: '/work/h.ts',
        gen: 'b2',
        batches: [
          {
            toolCallId: 'tc-9',
            hunks: [
              {
                oldStart: 1,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                lines: [`+${'x'.repeat(1000)}`],
              },
            ],
          },
        ],
      },
    ])
    await store.commitIndex(seedHandle, 'bulky', [
      { key: '/work/h.ts', path: '/work/h.ts', batchCount: 1, origin: 'agent', gen: 'b2' },
    ])
    store.writes.length = 0
    store.commits.length = 0
    storage.fireWorkspaceScope()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    await svc.flush()

    expect(store.writes).toHaveLength(1)
    expect(store.commits).toHaveLength(1)
    expect(store.shard('bulky')?.files[0]?.batches).toEqual([])
    svc.dispose()
  })

  it('rebuilds the per-session byte account when a same-bucket reload reuses state', async () => {
    const store = new FakeSessionChangesStore()
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()

    files.set('/work/a.ts', 'b')
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    const chain = svc as unknown as { _loadChain: Promise<void> }
    // Our own write bumped the manifest, so this reload is a full re-read.
    storage.fireWorkspaceScope()
    await chain._loadChain
    const before = svc.retainedBytes()
    expect(before.bytes).toBeGreaterThan(0)

    // The swap resets the state to empty first; the reuse branch must restore the
    // byte account or budgets/LRU/retainedBytes() stay zeroed for good.
    storage.fireWorkspaceScope()
    await chain._loadChain
    expect(svc.retainedBytes()).toEqual(before)
    expect(svc.hasEntry('s1', '/work/a.ts')).toBe(true)
    svc.dispose()
  })

  it('re-reads a session skipped by a transient failure on a same-bucket reload', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 's1', shardOf('s1', [persistedFile('/work/a.ts', 'a')]))
    const storage = new FakeStorage()
    const { svc } = makeTracker({ store, storage })
    store.throwOnRead.add('s1')
    await svc.initialize()
    expect(svc.hasEntry('s1', '/work/a.ts')).toBe(false)

    store.throwOnRead.delete('s1')
    const reads = store.readCalls
    // The fingerprint is unchanged, but the previous load had errors: reuse would
    // freeze the skipped session out until some window happens to write.
    storage.fireWorkspaceScope()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    expect(store.readCalls).toBe(reads + 1)
    expect(svc.hasEntry('s1', '/work/a.ts')).toBe(true)
    svc.dispose()
  })

  it('recomputes the session byte account after trimming the index', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    svc.maxIndexEntries = 2
    await svc.initialize()
    const obs = svc.changesFor('s1')

    for (let i = 0; i < 3; i++) {
      const path = `/work/f${i}.ts`
      files.set(path, 'y')
      svc.record(
        's1',
        path,
        `tc-${i}`,
        [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', '+y'] }],
        { baseline: 'x' },
      )
    }
    await svc.flush()

    const state = (
      svc as unknown as {
        _state: Map<string, Map<string, { baseline?: string | null; batches: readonly unknown[] }>>
      }
    )._state
    const remaining = state.get('s1')!
    const byteAccount = (svc as unknown as { _sessionBytes: Map<string, number> })._sessionBytes
    let expected = 0
    for (const rec of remaining.values()) {
      expected += rec.baseline != null ? JSON.stringify(rec.baseline).length : 0
      for (const batch of rec.batches) expected += JSON.stringify(batch).length
    }
    expect(remaining.size).toBe(2)
    expect(byteAccount.get('s1')).toBe(expected)
    // The dropped rows must leave the published list too.
    await flush()
    expect(obs.get()).toHaveLength(2)
    svc.dispose()
  })

  it('splits entry writes by count as well as bytes', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    // Make the byte limit unreachable so only the count cap can split.
    svc.maxEntryGroupBytes = Number.MAX_SAFE_INTEGER
    await svc.initialize()

    const count = SESSION_CHANGES_MAX_ENTRIES_PER_CALL + 10
    for (let i = 0; i < count; i++) {
      const path = `/work/f${i}.ts`
      files.set(path, 'x')
      svc.record('s1', path, `tc-${i}`, [createHunk([''])])
    }
    await svc.flush()

    expect(store.writes).toHaveLength(2)
    expect(store.writes[0]!.entries).toHaveLength(SESSION_CHANGES_MAX_ENTRIES_PER_CALL)
    expect(store.writes[1]!.entries).toHaveLength(count - SESSION_CHANGES_MAX_ENTRIES_PER_CALL)
    expect(store.commits).toHaveLength(1)
    expect(store.commits[0]!.files).toHaveLength(count)
    svc.dispose()
  })

  it('caps the index at maxIndexEntries instead of failing the write', async () => {
    const store = new FakeSessionChangesStore()
    const { svc, files } = makeTracker({ store })
    svc.maxIndexEntries = 2
    await svc.initialize()

    for (let i = 0; i < 3; i++) {
      const path = `/work/f${i}.ts`
      files.set(path, 'x')
      svc.record('s1', path, `tc-${i}`, [createHunk([''])])
    }
    await svc.flush()

    expect(store.commits).toHaveLength(1)
    expect(store.commits[0]!.files.map((file) => file.key)).toEqual(['/work/f1.ts', '/work/f2.ts'])
    expect(store.writes.flatMap((write) => write.entries)).toHaveLength(2)
    svc.dispose()
  })

  it('merges a second retirement of the same bucket by revision', async () => {
    const store = new FakeSessionChangesStore()
    store.reuseHandles = true
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()

    files.set('/work/a.ts', 'b')
    store.failWrites = true
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    const chain = svc as unknown as { _loadChain: Promise<void> }
    store.scopeKey = 'w2'
    storage.fireWorkspaceScope()
    await chain._loadChain
    store.scopeKey = 'w1'
    storage.fireWorkspaceScope()
    await chain._loadChain

    files.set('/work/c.ts', 'd')
    svc.record('s1', '/work/c.ts', 'tc-2', [createHunk(['d'])])

    // Leave w1 again without draining: the second retirement must merge with the
    // snapshot the first one left behind.
    store.scopeKey = 'w2'
    storage.fireWorkspaceScope()
    await chain._loadChain

    store.failWrites = false
    store.writes.length = 0
    await svc.flush()

    const w1Keys = store.writes
      .filter((write) => write.scopeKey === 'w1')
      .flatMap((write) => write.entries.map((entry) => entry.key))
      .sort()
    expect(w1Keys).toEqual(['/work/a.ts', '/work/c.ts'])
    svc.dispose()
  })

  it('drains a retired bucket that is also the current handle without closing it', async () => {
    const store = new FakeSessionChangesStore()
    store.reuseHandles = true
    const storage = new FakeStorage()
    const { svc, files } = makeTracker({ store, storage })
    await svc.initialize()
    const w1Handle = [...store.handles.entries()].find(([, scope]) => scope === 'w1')![0]

    files.set('/work/a.ts', 'b')
    store.failWrites = true
    svc.record('s1', '/work/a.ts', 'tc-1', [createHunk(['b'])], { baseline: 'a' })
    await svc.flush()

    const chain = svc as unknown as { _loadChain: Promise<void> }
    store.scopeKey = 'w2'
    storage.fireWorkspaceScope()
    await chain._loadChain
    store.scopeKey = 'w1'
    storage.fireWorkspaceScope()
    await chain._loadChain
    expect(store.handles.get(w1Handle)).toBe('w1')

    store.failWrites = false
    store.writes.length = 0
    await svc.flush()

    expect(store.closedHandles).not.toContain(w1Handle)
    expect(store.handles.has(w1Handle)).toBe(true)
    expect(
      store.writes.some(
        (write) => write.scopeKey === 'w1' && write.entries.some((e) => e.key === '/work/a.ts'),
      ),
    ).toBe(true)
    svc.dispose()
  })

  it('does not reuse a same-bucket load when the manifest has no versions', async () => {
    const store = new FakeSessionChangesStore()
    store.versionless = true
    store.seed('w1', 's1', shardOf('s1', [persistedFile('/work/a.ts', 'a')]))
    const storage = new FakeStorage()
    const { svc } = makeTracker({ store, storage })
    await svc.initialize()

    const reads = store.readCalls
    storage.fireWorkspaceScope()
    await (svc as unknown as { _loadChain: Promise<void> })._loadChain
    expect(store.readCalls).toBe(reads + 1)
    svc.dispose()
  })

  it('skips a malformed file entry instead of failing the bucket load', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 's1', {
      schemaVersion: 3,
      sessionId: 's1',
      files: [
        { path: 42, batches: [], batchCount: 0, origin: 'agent' },
        { path: '/work/good.ts', batches: [], batchCount: 0, origin: 'agent', baseline: null },
      ],
    })
    const { svc } = makeTracker({ store })
    await svc.initialize()

    expect(svc.hasEntry('s1', '/work/good.ts')).toBe(true)
    svc.dispose()
  })

  it('skips a session whose shard read throws', async () => {
    const store = new FakeSessionChangesStore()
    store.seed('w1', 'good', shardOf('good', [persistedFile('/work/g.ts', 'g')]))
    store.seed('w1', 'bad', shardOf('bad', []))
    store.throwOnRead.add('bad')
    const { svc } = makeTracker({ store })
    await svc.initialize()

    expect(svc.hasEntry('good', '/work/g.ts')).toBe(true)
    svc.dispose()
  })
})
