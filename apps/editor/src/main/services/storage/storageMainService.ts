/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Wire-facing storage service. Implements `IStorageService` directly (single-layer
 *  interface shared with the renderer via ProxyChannel).
 *
 *  Scope routing:
 *   - GLOBAL  → single application-wide backend (state.json).
 *   - WORKSPACE → per-workspace backend under workspaces/<id>.json, swapped via
 *     switchWorkspace() when the active folder changes. With no workspace open,
 *     workspace reads return undefined and writes are no-ops.
 *--------------------------------------------------------------------------------------------*/

import {
  Emitter,
  type Event,
  StorageScope,
  type IStorageService,
  type StorageValueChange,
  URI,
} from '@universe-editor/platform'
import {
  createStorage,
  getDefaultStorage,
  workspaceIdFromUri,
  workspaceStoragePath,
  type Storage,
} from '../../storage.js'
import { applyMergePatch } from '../../../shared/storage/mergePatch.js'

// Workspace-scope keys we know about — used to migrate (purge) legacy global
// entries that pre-date the scope split. Listed here to keep the migration
// closed-form; new workspace keys should be added when introduced.
const LEGACY_WORKSPACE_KEYS = [
  'workbench.workspaceState',
  'workbench.views',
  'workbench.viewStates',
  'workbench.layout',
  'workbench.recentFiles',
]

// The legacy purge mutates the shared GLOBAL backend, so it must run exactly once
// per backend — not once per window. Keyed by backend instance: production windows
// all share getDefaultStorage() (one purge), while each test builds a fresh backend
// (purge runs per test). Subsequent windows await the same promise via whenReady.
const purgePromises = new WeakMap<Storage, Promise<void>>()

// One MainStorageService per window shares the process-wide GLOBAL backend; keep
// the live instances so a GLOBAL write can be broadcast to the other windows.
const storagePeers = new WeakMap<Storage, Set<MainStorageService>>()
// Serialize GLOBAL merge read-modify-write cycles per backend (single flight
// across every window instance) so concurrent patches cannot drop each other.
const mergeQueues = new WeakMap<Storage, Promise<void>>()

function enqueueGlobalMerge<T>(storage: Storage, task: () => Promise<T>): Promise<T> {
  const previous = mergeQueues.get(storage) ?? Promise.resolve()
  const next = previous.then(task, task)
  mergeQueues.set(
    storage,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

export class MainStorageService implements IStorageService {
  declare readonly _serviceBrand: undefined

  private readonly _global: Storage
  private _workspaceId: string | null = null
  private _workspace: Storage | null = null

  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope: Event<void> = this._onDidChangeWorkspaceScope.event

  private readonly _onDidChangeValue = new Emitter<StorageValueChange>()
  readonly onDidChangeValue: Event<StorageValueChange> = this._onDidChangeValue.event

  /**
   * Resolves once the legacy-key purge started by the constructor completes.
   * Production code does not need to wait — purge is best-effort — but tests
   * use this to make assertions deterministic.
   */
  readonly whenReady: Promise<void>

  constructor(globalStorage: Storage = getDefaultStorage()) {
    this._global = globalStorage
    const peers = storagePeers.get(globalStorage)
    if (peers) peers.add(this)
    else storagePeers.set(globalStorage, new Set([this]))
    // Drop legacy workspace-scope keys from the global file the first time we
    // boot after this refactor. Fire-and-forget so startup isn't blocked.
    this.whenReady = this._purgeLegacyWorkspaceKeys()
  }

  /** The app-singleton GLOBAL backend (state.json). Main-only. */
  get globalStorage(): Storage {
    return this._global
  }

  /** Id of the workspace bucket currently bound, or null for an empty window. */
  get workspaceId(): string | null {
    return this._workspaceId
  }

  /**
   * Storage instance for the workspace bucket currently bound. It stays valid
   * after a switch (the instance is simply no longer the active writer), which
   * is what lets a first-open legacy import finish against the bucket it
   * started on instead of the newly active one.
   */
  get workspaceStorage(): Storage | null {
    return this._workspace
  }

  async get<T = unknown>(
    key: string,
    scope: StorageScope = StorageScope.GLOBAL,
  ): Promise<T | undefined> {
    if (scope === StorageScope.WORKSPACE) {
      if (!this._workspace) return undefined
      return this._workspace.get<T>(key)
    }
    return this._global.get<T>(key)
  }

  async set(key: string, value: unknown, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    if (scope === StorageScope.WORKSPACE) {
      if (!this._workspace) return
      return this._workspace.set(key, value)
    }
    await this._global.set(key, value)
    this._broadcastGlobalChange(key)
  }

  async remove(key: string, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    if (scope === StorageScope.WORKSPACE) {
      if (!this._workspace) return
      return this._workspace.remove(key)
    }
    await this._global.remove(key)
    this._broadcastGlobalChange(key)
  }

  async mergeGlobal(key: string, patch: unknown): Promise<unknown> {
    const merged = await enqueueGlobalMerge(this._global, async () => {
      const current = await this._global.get<unknown>(key)
      const next = applyMergePatch(current, patch)
      if (next === undefined) {
        await this._global.remove(key)
      } else {
        await this._global.set(key, next)
      }
      return next
    })
    this._broadcastGlobalChange(key)
    return merged
  }

  private _broadcastGlobalChange(key: string): void {
    const peers = storagePeers.get(this._global)
    if (!peers) return
    const change: StorageValueChange = { key, scope: StorageScope.GLOBAL }
    for (const peer of peers) {
      if (peer === this) continue
      peer._onDidChangeValue.fire(change)
    }
  }

  async getForWorkspaceCwd<T = unknown>(key: string, cwd: string): Promise<T | undefined> {
    const id = workspaceIdFromUri(URI.file(cwd).toString())
    // Hitting the active bucket: go through the live backend so we don't read a
    // stale on-disk copy that predates pending in-memory writes.
    if (id === this._workspaceId && this._workspace) return this._workspace.get<T>(key)
    // Otherwise open a throwaway read-only handle on the target bucket's file.
    return createStorage(workspaceStoragePath(id)).get<T>(key)
  }

  /**
   * Swap the active WORKSPACE-scope backend. Flushes the previous backend's
   * pending writes before releasing it so no data is lost. Pass `null` to
   * detach (no workspace open). Fires `onDidChangeWorkspaceScope` exactly
   * once after the swap completes; callers should treat all WORKSPACE-scope
   * data as invalid until the event resolves.
   *
   * Not part of `IStorageService` — main-only API used by `WorkspaceMainService`.
   */
  async switchWorkspace(workspaceId: string | null): Promise<void> {
    if (workspaceId === this._workspaceId) return
    if (this._workspace) {
      try {
        await this._workspace.flush()
      } catch {
        // best-effort flush; proceed with swap regardless
      }
    }
    this._workspaceId = workspaceId
    this._workspace = workspaceId === null ? null : createStorage(workspaceStoragePath(workspaceId))
    this._onDidChangeWorkspaceScope.fire()
  }

  async flush(): Promise<void> {
    await this._global.flush()
    if (this._workspace) await this._workspace.flush()
  }

  async reloadFromDisk(): Promise<void> {
    await this._global.reloadFromDisk?.()
  }

  private _purgeLegacyWorkspaceKeys(): Promise<void> {
    const existing = purgePromises.get(this._global)
    if (existing) return existing
    const promise = (async () => {
      try {
        for (const key of LEGACY_WORKSPACE_KEYS) {
          const existingValue = await this._global.get(key)
          if (existingValue !== undefined) {
            await this._global.remove(key)
          }
        }
      } catch {
        // never block startup on migration; stale keys are harmless
      }
    })()
    purgePromises.set(this._global, promise)
    return promise
  }

  dispose(): void {
    const peers = storagePeers.get(this._global)
    peers?.delete(this)
    if (peers && peers.size === 0) storagePeers.delete(this._global)
    this._onDidChangeWorkspaceScope.dispose()
    this._onDidChangeValue.dispose()
  }
}
