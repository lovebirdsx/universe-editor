/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Renderer-facing key-value storage service. Implementations bridge to host storage.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../base/event.js'
import { createDecorator } from '../di/instantiation.js'

/**
 * Scope under which a storage key is persisted.
 *  - GLOBAL: shared across all workspaces (default — backwards-compatible).
 *  - WORKSPACE: tied to the currently open workspace; reads/writes route to a
 *    per-workspace backend and reset when the workspace changes.
 */
export enum StorageScope {
  GLOBAL = 0,
  WORKSPACE = 1,
}

export interface StorageValueChange {
  readonly key: string
  readonly scope: StorageScope
}

export interface IStorageService {
  readonly _serviceBrand: undefined
  get<T = unknown>(key: string, scope?: StorageScope): Promise<T | undefined>
  set(key: string, value: unknown, scope?: StorageScope): Promise<void>
  remove(key: string, scope?: StorageScope): Promise<void>
  /**
   * Read a WORKSPACE-scope key from the bucket belonging to an arbitrary folder
   * (identified by its fs path), without switching the active workspace. Used to
   * read a session's true config from the worktree it belongs to, even when a
   * different folder is currently open. Returns the persisted (last-flushed)
   * value; in-memory writes from another live window may not yet be on disk.
   *
   * Optional capability: only the real cross-process backend implements it.
   * Callers must feature-detect and fall back to the current bucket if absent.
   */
  getForWorkspaceCwd?<T = unknown>(key: string, cwd: string): Promise<T | undefined>
  /**
   * Test-only: flush pending GLOBAL-scope writes and drop the backend's
   * in-memory cache so the next read re-loads from disk. The e2e shared-app
   * reset re-seeds the on-disk state between tests, but a window reload does
   * not rebuild the main-process backend — without this the new renderer keeps
   * reading the previous test's in-memory state.
   *
   * Optional capability: only the real cross-process backend implements it.
   */
  reloadFromDisk?(): Promise<void>
  /**
   * Fires when another window modifies a GLOBAL-scope key through the shared
   * host backend. The event carries only the key; subscribers re-read the
   * canonical value and merge it with their own pending edits.
   *
   * Optional capability: only the cross-window host backend implements it.
   */
  readonly onDidChangeValue?: Event<StorageValueChange>
  /**
   * Atomically merge an RFC 7396-style JSON patch into the GLOBAL-scope value
   * at `key` in the host backend, persist it, broadcast the change to other
   * windows and return the canonical merged value. A `null` patch removes the
   * key (returning `undefined`). Plain objects merge recursively, `null`
   * deletes a nested key, arrays and primitives replace.
   *
   * Optional capability: callers fall back to a plain `set` when absent.
   */
  mergeGlobal?(key: string, patch: unknown): Promise<unknown>
  /** Fires after the WORKSPACE-scope backend has switched (workspace open/close/change). */
  readonly onDidChangeWorkspaceScope: Event<void>
}

export const IStorageService = createDecorator<IStorageService>('storageService')
