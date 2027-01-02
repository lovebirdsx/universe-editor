/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  scmFocusState — per-repository memory of which sub-target the SCM view last
 *  focused (commit box vs. changes tree) and of the last focused file row.
 *
 *  ScmProviderView unmounts on a container / repository switch, taking its
 *  TreeModel (and treeModel.focused) with it. This module outlives those
 *  remounts, and mirrors the memory into WORKSPACE storage so a window reload
 *  restores the same context instead of always grabbing the commit box.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, StorageScope } from '@universe-editor/platform'

export type ScmFocusRegion = 'input' | 'tree'

interface ScmFocusMemoryEntry {
  region: ScmFocusRegion
  /** Host path (resourceUri) of the last focused file row. */
  focusedPath?: string
}

interface ScmFocusPersistedState {
  readonly region: ScmFocusRegion
  readonly focusedPath?: string
}

const STORAGE_KEY_PREFIX = 'scm/focusState/'

const memory = new Map<string, ScmFocusMemoryEntry>()
const hydrated = new Set<string>()
const hydrating = new Map<string, Promise<void>>()
const pendingUpdates = new Map<string, Partial<ScmFocusMemoryEntry>>()
const lastPersisted = new Map<string, string>()
const scopeEpoch = new Map<string, number>()
// Global rather than per-repo: only one provider is mounted at a time, and a
// request already consumed by one instance must not replay after a remount.
let handledRevealTick = 0

function storageKey(repoKey: string): string {
  return `${STORAGE_KEY_PREFIX}${repoKey}`
}

function parsePersistedState(value: unknown): ScmFocusMemoryEntry {
  if (value !== null && typeof value === 'object') {
    const raw = value as { region?: unknown; focusedPath?: unknown }
    const region = raw.region === 'tree' || raw.region === 'input' ? raw.region : 'input'
    const focusedPath =
      typeof raw.focusedPath === 'string' && raw.focusedPath !== '' ? raw.focusedPath : undefined
    return focusedPath !== undefined ? { region, focusedPath } : { region }
  }
  return { region: 'input' }
}

function toPersistedState(entry: ScmFocusMemoryEntry): ScmFocusPersistedState {
  return entry.focusedPath !== undefined
    ? { region: entry.region, focusedPath: entry.focusedPath }
    : { region: entry.region }
}

/** True once memory has a record for `repoKey` or hydration has settled. */
export function hasScmFocusState(repoKey: string): boolean {
  return memory.has(repoKey) || hydrated.has(repoKey)
}

export function hydrateScmFocusState(storage: IStorageService, repoKey: string): Promise<void> {
  if (hydrated.has(repoKey)) return Promise.resolve()
  const inFlight = hydrating.get(repoKey)
  if (inFlight !== undefined) return inFlight
  const epoch = scopeEpoch.get(repoKey) ?? 0
  const task = (async () => {
    let stored: unknown
    try {
      stored = await storage.get<ScmFocusPersistedState>(
        storageKey(repoKey),
        StorageScope.WORKSPACE,
      )
    } catch {
      stored = undefined
    }
    if ((scopeEpoch.get(repoKey) ?? 0) !== epoch) return
    const persisted = parsePersistedState(stored)
    // Interactions that landed while storage was being read are recorded as
    // pending updates; merge them over the persisted record instead of letting
    // the partial in-memory entry overwrite the stored focused row or region.
    const pending = pendingUpdates.get(repoKey)
    pendingUpdates.delete(repoKey)
    const region = pending?.region ?? persisted.region
    const focusedPath = pending?.focusedPath ?? persisted.focusedPath
    const merged: ScmFocusMemoryEntry =
      focusedPath !== undefined ? { region, focusedPath } : { region }
    memory.set(repoKey, merged)
    hydrated.add(repoKey)
    const persistedSerialized = JSON.stringify(toPersistedState(persisted))
    const mergedSerialized = JSON.stringify(toPersistedState(merged))
    if (mergedSerialized === persistedSerialized) {
      lastPersisted.set(repoKey, mergedSerialized)
    } else {
      lastPersisted.delete(repoKey)
      persistScmFocusState(storage, repoKey)
    }
  })()
  hydrating.set(repoKey, task)
  void task.finally(() => {
    if (hydrating.get(repoKey) === task) hydrating.delete(repoKey)
  })
  return task
}

export function persistScmFocusState(storage: IStorageService, repoKey: string): void {
  // Pre-hydration writes are deferred; hydrate merges pending updates and
  // persists the merged record once.
  if (!hydrated.has(repoKey)) return
  const entry = memory.get(repoKey)
  if (!entry) return
  const payload = toPersistedState(entry)
  const serialized = JSON.stringify(payload)
  if (lastPersisted.get(repoKey) === serialized) return
  lastPersisted.set(repoKey, serialized)
  const onError = (): void => {
    if (lastPersisted.get(repoKey) === serialized) lastPersisted.delete(repoKey)
  }
  try {
    void Promise.resolve(storage.set(storageKey(repoKey), payload, StorageScope.WORKSPACE)).catch(
      onError,
    )
  } catch {
    onError()
  }
}

export function getScmFocusRegion(repoKey: string): ScmFocusRegion {
  return memory.get(repoKey)?.region ?? 'input'
}

export function rememberScmFocusRegion(repoKey: string, region: ScmFocusRegion): void {
  const entry = memory.get(repoKey)
  if (entry?.region === region) return
  memory.set(repoKey, {
    region,
    ...(entry?.focusedPath !== undefined ? { focusedPath: entry.focusedPath } : {}),
  })
  if (!hydrated.has(repoKey)) {
    pendingUpdates.set(repoKey, { ...pendingUpdates.get(repoKey), region })
  }
}

export function getScmFocusedPath(repoKey: string): string | undefined {
  return memory.get(repoKey)?.focusedPath
}

export function rememberScmFocusedPath(repoKey: string, focusedPath: string): void {
  const entry = memory.get(repoKey)
  if (entry?.focusedPath === focusedPath) return
  memory.set(repoKey, { region: entry?.region ?? 'input', focusedPath })
  if (!hydrated.has(repoKey)) {
    pendingUpdates.set(repoKey, { ...pendingUpdates.get(repoKey), focusedPath })
  }
}

export function getHandledScmRevealTick(): number {
  return handledRevealTick
}

export function markScmRevealHandled(tick: number): void {
  if (tick > handledRevealTick) handledRevealTick = tick
}

/** Drop cached state for a repo when the active WORKSPACE bucket switches. */
export function forgetScmFocusState(repoKey: string): void {
  memory.delete(repoKey)
  hydrated.delete(repoKey)
  hydrating.delete(repoKey)
  pendingUpdates.delete(repoKey)
  lastPersisted.delete(repoKey)
  scopeEpoch.set(repoKey, (scopeEpoch.get(repoKey) ?? 0) + 1)
}

export function _resetScmFocusStateForTests(): void {
  memory.clear()
  hydrated.clear()
  hydrating.clear()
  pendingUpdates.clear()
  lastPersisted.clear()
  scopeEpoch.clear()
  handledRevealTick = 0
}
