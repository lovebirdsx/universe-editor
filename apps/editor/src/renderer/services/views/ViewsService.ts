/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  IViewsService implementation for the renderer process.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IStorageService,
  IViewDescriptorService,
  IWorkspaceService,
  StorageScope,
  autorun,
  observableValue,
} from '@universe-editor/platform'
import type { IViewsService } from '@universe-editor/platform'
import { ViewContainerLocation, ViewContainerRegistry } from '@universe-editor/platform'

const STORAGE_KEY = 'workbench.views'
const SAVE_DEBOUNCE_MS = 200
const INITIAL_LOAD_TIMEOUT_MS = 500

const ALL_LOCATIONS: readonly ViewContainerLocation[] = [
  ViewContainerLocation.SideBar,
  ViewContainerLocation.SecondarySideBar,
  ViewContainerLocation.Panel,
]

interface PersistedViews {
  activeContainerByLocation?: Partial<Record<number, string>>
}

export class ViewsService extends Disposable implements IViewsService {
  declare readonly _serviceBrand: undefined

  readonly activeContainerByLocation = observableValue<
    Readonly<Record<number, string | undefined>>
  >('ViewsService.activeContainerByLocation', {})

  private _suspendPersist = false
  private _saveTimer: ReturnType<typeof setTimeout> | undefined
  private _initialLoadDone = false
  // An extension host restart deregisters every contributed container before
  // re-registering it. Remember what was active so the part comes back to the
  // same container instead of falling back to the first one in the location.
  private readonly _activeBeforeDeregister = new Map<number, string>()
  /** Active containers currently filled by {@link _seedDefaults} (not user choices). */
  private readonly _seededDefaults = new Map<number, string>()

  constructor(
    @IStorageService private readonly _storage: IStorageService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IViewDescriptorService private readonly _viewDescriptors: IViewDescriptorService,
  ) {
    super()
    this._register(
      this._storage.onDidChangeWorkspaceScope(() => {
        // The first scope event on cold start is consumed by load()'s settle;
        // only genuine runtime workspace switches (after initial load) reload.
        if (!this._initialLoadDone) return
        void this._reload()
      }),
    )

    // Auto-select first container for a location whenever a new container
    // registers and the location has nothing active yet.
    this._register(
      ViewContainerRegistry.onDidRegisterViewContainer(() => {
        this._seedDefaults()
      }),
    )
    // A container moving between locations (drag) can leave its old location's
    // active pointer dangling; re-seed so every location keeps a valid active.
    this._register(
      ViewContainerRegistry.onDidDeregisterViewContainer(() => {
        this._reconcileActive()
      }),
    )
    this._register(
      autorun((r) => {
        this._viewDescriptors.version.read(r)
        this._reconcileActive()
      }),
    )
  }

  openViewContainer(containerId: string): void {
    const location = this._getLocation(containerId)
    this._activeBeforeDeregister.delete(location)
    this._seededDefaults.delete(location)
    const cur = this.activeContainerByLocation.get()
    if (cur[location] === containerId) return
    this.activeContainerByLocation.set({ ...cur, [location]: containerId }, undefined)
    this._schedulePersist()
  }

  openViewContainerForView(viewId: string): string | undefined {
    // Resolve through the runtime mapping: a view the user dragged into a
    // generated container no longer lives in its static home.
    const containerId = this._viewDescriptors.getViewContainerByViewId(viewId)?.id
    if (containerId === undefined) return undefined
    this.openViewContainer(containerId)
    return containerId
  }

  closeViewContainer(containerId: string): void {
    const location = this._getLocation(containerId)
    this._activeBeforeDeregister.delete(location)
    this._seededDefaults.delete(location)
    const cur = this.activeContainerByLocation.get()
    if (cur[location] !== containerId) return
    const next = { ...cur }
    delete next[location]
    this.activeContainerByLocation.set(next, undefined)
    this._schedulePersist()
  }

  getActiveViewContainerId(location: number): string | undefined {
    return this.activeContainerByLocation.get()[location]
  }

  async load(): Promise<void> {
    // A load (re)reads the persisted layout: memories from the previous scope
    // are stale and must not override it.
    this._activeBeforeDeregister.clear()
    this.loadDefaults()
    await this.reconcileFromStorage()
  }

  /**
   * Synchronous, WORKSPACE-storage-free default state so the workbench can mount
   * immediately without waiting for main-side workspace hydration. Seeds each
   * location's first registered container as active (already done in the
   * constructor's autorun; re-run here to be explicit and idempotent).
   */
  loadDefaults(): void {
    this._seedDefaults()
  }

  /**
   * Read the persisted active-container selection from WORKSPACE scope and apply
   * it. Waits for the cold-start workspace-scope event so the read hits the
   * hydrated backend; runs off the first-paint critical path (see main.tsx).
   */
  async reconcileFromStorage(): Promise<void> {
    // RendererWorkspaceService.current is null at construction and hydrated
    // asynchronously; the storage layer fires onDidChangeWorkspaceScope once
    // hydration lands. Wait for that first event (or a short timeout for the
    // genuine empty-window case) so the cold-start event is consumed here
    // instead of firing _reload and clobbering a runtime container selection.
    if (!this._workspace.current) {
      await new Promise<void>((resolve) => {
        let resolved = false
        const settle = () => {
          if (resolved) return
          resolved = true
          subscription.dispose()
          clearTimeout(timer)
          resolve()
        }
        const subscription = this._register(this._storage.onDidChangeWorkspaceScope(settle))
        const timer = setTimeout(settle, INITIAL_LOAD_TIMEOUT_MS)
      })
    }
    await this._loadFromStorage()
    this._initialLoadDone = true
  }

  private async _loadFromStorage(): Promise<void> {
    let data: PersistedViews | undefined
    try {
      data = await this._storage.get<PersistedViews>(STORAGE_KEY, StorageScope.WORKSPACE)
    } catch {
      this._seedDefaults()
      return
    }
    if (!data?.activeContainerByLocation) {
      this._seedDefaults()
      return
    }

    this._suspendPersist = true
    try {
      // Base on the current selection so a persisted scope that only records
      // some locations doesn't drop the runtime selection of the others.
      const merged: Record<number, string | undefined> = {
        ...this.activeContainerByLocation.get(),
      }
      for (const [k, v] of Object.entries(data.activeContainerByLocation)) {
        if (typeof v === 'string') {
          merged[Number(k)] = v
          this._seededDefaults.delete(Number(k))
        }
      }
      this.activeContainerByLocation.set(merged, undefined)
    } finally {
      this._suspendPersist = false
    }
    // The persisted selection may name a container that no longer registers
    // (renamed/removed since it was written). The `version` autorun that would
    // normally drop it has already fired — containers register during
    // BlockStartup, while this load runs after workspace hydration — so without
    // reconciling here a stale pointer survives and leaves the part blank.
    this._reconcileActive()
  }

  async save(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = undefined
    }
    const payload: PersistedViews = {
      activeContainerByLocation: this.activeContainerByLocation.get() as Record<number, string>,
    }
    try {
      await this._storage.set(STORAGE_KEY, payload, StorageScope.WORKSPACE)
    } catch {
      // swallow: persistence is best-effort
    }
  }

  /**
   * Re-load the active-container selection from the new WORKSPACE scope. Keeps
   * the current runtime selection as the base: switching to a workspace that
   * has no persisted views must not clobber the container the user has open
   * (VSCode keeps the current viewlet across workspace switches). Persisted
   * selections still override per location.
   */
  private async _reload(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = undefined
    }
    // Switching workspaces invalidates the previous workspace's deregister memory.
    this._activeBeforeDeregister.clear()
    await this._loadFromStorage()
  }

  private _schedulePersist(): void {
    if (this._suspendPersist) return
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = undefined
      void this.save()
    }, SAVE_DEBOUNCE_MS)
  }

  private _getLocation(id: string): number {
    const location = this._viewDescriptors.getViewContainerLocation(id)
    return location ?? ViewContainerLocation.SideBar
  }

  /**
   * Ensure every location that has at least one registered container also has
   * an active container. Persistence stays untouched (defaults are derived,
   * not user choices) so save/load remain idempotent for unselected locations.
   */
  private _seedDefaults(): void {
    const cur = this.activeContainerByLocation.get()
    const next: Record<number, string | undefined> = { ...cur }
    let changed = false
    for (const loc of ALL_LOCATIONS) {
      const remembered = this._activeBeforeDeregister.get(loc)
      if (remembered !== undefined) {
        const visible = this._viewDescriptors
          .getViewContainersByLocation(loc)
          .some((c) => c.id === remembered)
        if (visible) {
          this._activeBeforeDeregister.delete(loc)
          // A remembered container is a fallback only: never override a real
          // selection the user (or persisted layout) made in the meantime.
          const current = next[loc]
          const seeded = current !== undefined && this._seededDefaults.get(loc) === current
          if (current === undefined || current === remembered || seeded) {
            if (current !== remembered) {
              next[loc] = remembered
              changed = true
            }
            this._seededDefaults.delete(loc)
          }
          continue
        }
        if (ViewContainerRegistry.getViewContainer(remembered) !== undefined) {
          const rememberedLocation = this._viewDescriptors.getViewContainerLocation(remembered)
          if (rememberedLocation !== undefined && rememberedLocation !== loc) {
            // Still registered, but now lives in another location.
            this._activeBeforeDeregister.delete(loc)
          }
        }
      }
      if (next[loc]) continue
      const first = this._viewDescriptors.getViewContainersByLocation(loc)[0]
      if (!first) continue
      next[loc] = first.id
      this._seededDefaults.set(loc, first.id)
      changed = true
    }
    if (!changed) return
    this._suspendPersist = true
    try {
      this.activeContainerByLocation.set(next, undefined)
    } finally {
      this._suspendPersist = false
    }
  }

  /**
   * After a container moves between locations, is removed, or is emptied (its
   * last view dragged out / merged away), the active pointer for a location may
   * reference a container that no longer shows there. Drop stale pointers and
   * re-seed so each location resolves to a visible container.
   */
  private _reconcileActive(): void {
    const cur = this.activeContainerByLocation.get()
    const next: Record<number, string | undefined> = { ...cur }
    let changed = false
    for (const loc of ALL_LOCATIONS) {
      const activeId = next[loc]
      if (!activeId) continue
      const visible = this._viewDescriptors
        .getViewContainersByLocation(loc)
        .some((c) => c.id === activeId)
      if (!visible) {
        delete next[loc]
        this._seededDefaults.delete(loc)
        this._activeBeforeDeregister.set(loc, activeId)
        changed = true
      }
    }
    if (changed) {
      this._suspendPersist = true
      try {
        this.activeContainerByLocation.set(next, undefined)
      } finally {
        this._suspendPersist = false
      }
    }
    this._seedDefaults()
  }
}
