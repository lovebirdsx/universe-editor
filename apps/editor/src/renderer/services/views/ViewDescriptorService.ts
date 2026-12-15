/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Renderer implementation of IViewDescriptorService — the runtime view↔container
 *  mapping layer. Mirrors VSCode's ViewDescriptorService: the static registries
 *  declare defaults, this service layers user customizations (move / reorder /
 *  collapse / size / generated containers).
 *
 *  Persistence follows VSCode's scope split:
 *   - GLOBAL: layout customizations (view/container locations, container and view
 *     orders, generated containers) — dragging a view into another container is
 *     shared across workspaces like VSCode's profile-scoped views.customizations.
 *   - WORKSPACE: per-view collapse/size — like VSCode's workspace view state.
 *--------------------------------------------------------------------------------------------*/

import {
  ContextKeyExpr,
  Disposable,
  IContextKeyService,
  ILoggerService,
  IStorageService,
  IWorkspaceService,
  StorageScope,
  ViewContainerLocation,
  ViewContainerRegistry,
  ViewRegistry,
  createNamedLogger,
  localize,
  observableValue,
  toDisposable,
} from '@universe-editor/platform'
import type {
  ContextKeyExpression,
  IContextKeyChangeEvent,
  ILogger,
  IViewContainerDescriptor,
  IViewDescriptor,
  IViewDescriptorService,
  IViewState,
} from '@universe-editor/platform'
import {
  applyMergePatch,
  cloneMergeValue,
  diffMergePatch,
  mergeValuesEqual,
} from '../../../shared/storage/mergePatch.js'

const CUSTOMIZATIONS_STORAGE_KEY = 'workbench.viewCustomizations'
const VIEW_STATES_STORAGE_KEY = 'workbench.viewStates'
const SAVE_DEBOUNCE_MS = 200
const INITIAL_LOAD_TIMEOUT_MS = 500
const GENERATED_PREFIX = 'workbench.view.generated.'

type PersistedViewState = Pick<IViewState, 'collapsed' | 'size'>

interface GeneratedContainerSnapshot {
  location: number
  order: number
}

interface CustomizationSnapshot {
  viewLocations: Record<string, string>
  containerLocations: Record<string, number>
  containerOrders: Record<string, number>
  viewOrders: Record<string, number>
  generatedContainers: Record<string, GeneratedContainerSnapshot>
}

interface PersistedViewStates {
  viewStates?: Record<string, PersistedViewState>
}

type PersistScope = 'global' | 'workspace'

function emptyCustomizationSnapshot(): CustomizationSnapshot {
  return {
    viewLocations: {},
    containerLocations: {},
    containerOrders: {},
    viewOrders: {},
    generatedContainers: {},
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(asRecord(value))) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

function numberMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, item] of Object.entries(asRecord(value))) {
    if (typeof item === 'number' && Number.isFinite(item)) out[key] = item
  }
  return out
}

function normalizeCustomizations(raw: unknown): CustomizationSnapshot {
  const data = asRecord(raw)
  const generatedContainers: Record<string, GeneratedContainerSnapshot> = {}
  const rawGenerated = data['generatedContainers']
  if (Array.isArray(rawGenerated)) {
    for (const item of rawGenerated) {
      const entry = asRecord(item)
      const id = entry['id']
      const location = entry['location']
      const order = entry['order']
      if (
        typeof id === 'string' &&
        typeof location === 'number' &&
        Number.isFinite(location) &&
        typeof order === 'number' &&
        Number.isFinite(order)
      ) {
        generatedContainers[id] = { location, order }
      }
    }
  } else {
    for (const [id, item] of Object.entries(asRecord(rawGenerated))) {
      const entry = asRecord(item)
      const location = entry['location']
      const order = entry['order']
      if (
        typeof location === 'number' &&
        Number.isFinite(location) &&
        typeof order === 'number' &&
        Number.isFinite(order)
      ) {
        generatedContainers[id] = { location, order }
      }
    }
  }
  const containerOrders = numberMap(data['containerOrders'])
  for (const [id, container] of Object.entries(generatedContainers)) {
    if (!(id in containerOrders)) containerOrders[id] = container.order
  }
  return {
    viewLocations: stringMap(data['viewLocations']),
    containerLocations: numberMap(data['containerLocations']),
    containerOrders,
    viewOrders: numberMap(data['viewOrders']),
    generatedContainers,
  }
}

const LOCATION_TAG: Record<number, string> = {
  [ViewContainerLocation.SideBar]: 'sidebar',
  [ViewContainerLocation.SecondarySideBar]: 'secondary',
  [ViewContainerLocation.Panel]: 'panel',
}

export class ViewDescriptorService extends Disposable implements IViewDescriptorService {
  declare readonly _serviceBrand: undefined

  readonly version = observableValue<number>('ViewDescriptorService.version', 0)

  /** viewId → custom home container (absent ⇒ default container). GLOBAL. */
  private readonly _viewLocations = new Map<string, string>()
  /** containerId → custom location (absent ⇒ default location). GLOBAL. */
  private readonly _containerLocations = new Map<string, number>()
  /** containerId → custom order within its location. GLOBAL. */
  private readonly _containerOrders = new Map<string, number>()
  /** viewId → custom order within its container. GLOBAL. */
  private readonly _viewOrders = new Map<string, number>()
  /** viewId → collapse / size state. WORKSPACE. */
  private readonly _viewStates = new Map<string, PersistedViewState>()
  /**
   * Sizes as persisted (or about to be persisted) on disk — the authoritative
   * restore target. Written only by workspace-state load and persist:true
   * setViewSizes; the live bookkeeping in _viewStates can be overwritten by
   * layout onChange noise at any time, so restore paths must read this map.
   */
  private readonly _persistedSizes = new Map<string, number>()
  /** Generated containers we own, so we can re-register them on load. GLOBAL. */
  private readonly _generated = new Map<string, { location: number; order: number }>()

  /**
   * when-expression cache keyed by the raw clause string (extension views tend
   * to repeat a handful of expressions). An undefined entry means the clause
   * failed to parse — treated as "no constraint" (VSCode parity).
   */
  private readonly _whenExprCache = new Map<string, ContextKeyExpression | undefined>()
  /** Union of context keys referenced by registered gated views; rebuilt lazily. */
  private _gatedContextKeys: Set<string> | undefined
  /** viewId → last computed visibility, so context flips only bump on real change. */
  private readonly _viewVisibility = new Map<string, boolean>()
  private readonly _logger: ILogger

  private _suspendPersist = false
  private readonly _pendingPersist = new Set<PersistScope>()
  private _saveTimer: ReturnType<typeof setTimeout> | undefined
  private _initialLoadDone = false
  // Per-session random base keeps generated container ids distinct across
  // concurrently running windows; persisted ids still advance the counter.
  private _genCounter = Math.floor(Math.random() * 2_000_000_000)
  private _globalBase: CustomizationSnapshot = emptyCustomizationSnapshot()
  private _globalChain: Promise<void> = Promise.resolve()
  private _pendingGlobalReset = false
  /** Bumped on every WORKSPACE-scope swap; lets an in-flight read detect it is stale. */
  private _scopeGeneration = 0
  /** Supersedes older WORKSPACE-state reads; only the latest load may publish. */
  private _workspaceLoadSeq = 0
  private _loadedScopeGeneration = -1

  constructor(
    @IStorageService private readonly _storage: IStorageService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IContextKeyService private readonly _contextKeys: IContextKeyService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    super()
    this._logger = createNamedLogger(loggerService, { id: 'views', name: 'Views' })

    // Re-query on any registry change (built-in/extension views appearing).
    this._register(
      ViewRegistry.onDidRegisterView(() => {
        this._gatedContextKeys = undefined
        this._bump()
      }),
    )
    this._register(
      ViewRegistry.onDidDeregisterView((v) => {
        this._gatedContextKeys = undefined
        this._viewVisibility.delete(v.id)
        this._bump()
      }),
    )
    this._register(ViewContainerRegistry.onDidRegisterViewContainer(() => this._bump()))
    this._register(ViewContainerRegistry.onDidDeregisterViewContainer(() => this._bump()))

    this._register(this._contextKeys.onDidChangeContext((e) => this._onDidChangeContext(e)))

    this._register(
      this._storage.onDidChangeWorkspaceScope(() => {
        this._scopeGeneration += 1
        if (!this._initialLoadDone) return
        void this._reload()
      }),
    )

    const onDidChangeValue = this._storage.onDidChangeValue
    if (onDidChangeValue) {
      this._register(
        onDidChangeValue((change) => {
          if (change.scope !== StorageScope.GLOBAL) return
          if (change.key !== CUSTOMIZATIONS_STORAGE_KEY) return
          void this._enqueueGlobal(() => this._syncGlobalFromStorage())
        }),
      )
    }
  }

  // -- container queries ----------------------------------------------------

  getViewContainerById(id: string): IViewContainerDescriptor | undefined {
    return ViewContainerRegistry.getViewContainer(id)
  }

  getViewContainerLocation(containerId: string): ViewContainerLocation | undefined {
    const custom = this._containerLocations.get(containerId)
    if (custom !== undefined) return custom
    return ViewContainerRegistry.getViewContainer(containerId)?.location
  }

  getViewContainersByLocation(
    location: ViewContainerLocation,
  ): readonly IViewContainerDescriptor[] {
    return ViewContainerRegistry.getAllViewContainers()
      .filter((c) => this.getViewContainerLocation(c.id) === location)
      .filter((c) => this.getViewsByContainer(c.id).length > 0)
      .sort((a, b) => this._containerSortKey(a) - this._containerSortKey(b))
  }

  private _containerSortKey(c: IViewContainerDescriptor): number {
    const custom = this._containerOrders.get(c.id)
    return custom !== undefined ? custom : c.order
  }

  // -- view queries ---------------------------------------------------------

  getDefaultContainerById(viewId: string): IViewContainerDescriptor | undefined {
    const view = ViewRegistry.getView(viewId)
    if (!view) return undefined
    return ViewContainerRegistry.getViewContainer(view.containerId)
  }

  getViewContainerByViewId(viewId: string): IViewContainerDescriptor | undefined {
    const customId = this._viewLocations.get(viewId)
    if (customId) {
      const container = ViewContainerRegistry.getViewContainer(customId)
      if (container) return container
    }
    return this.getDefaultContainerById(viewId)
  }

  getViewLocationById(viewId: string): ViewContainerLocation | undefined {
    const container = this.getViewContainerByViewId(viewId)
    return container ? this.getViewContainerLocation(container.id) : undefined
  }

  getViewsByContainer(containerId: string): readonly IViewDescriptor[] {
    return this._allViewsByContainer(containerId).filter((v) => this._isViewVisible(v))
  }

  /**
   * Container membership with when-gating ignored. Visibility is a query-level
   * concern; bookkeeping (order assignment, generated-container cleanup) must
   * see gated views too, or a view hidden away by context would skew orders
   * or let its generated container be reaped from underneath.
   */
  private _allViewsByContainer(containerId: string): readonly IViewDescriptor[] {
    return ViewRegistry.getAllViews()
      .filter((v) => this.getViewContainerByViewId(v.id)?.id === containerId)
      .sort((a, b) => this._viewSortKey(a) - this._viewSortKey(b))
  }

  private _viewSortKey(v: IViewDescriptor): number {
    const order = this._viewOrders.get(v.id)
    return order !== undefined ? order : v.order
  }

  // -- when-clause gating -----------------------------------------------------

  private _isViewVisible(view: IViewDescriptor): boolean {
    if (view.when === undefined) return true
    return this._contextKeys.contextMatchesRules(this._whenExpression(view.when))
  }

  private _whenExpression(when: string): ContextKeyExpression | undefined {
    if (!this._whenExprCache.has(when)) {
      this._whenExprCache.set(when, ContextKeyExpr.deserialize(when))
    }
    return this._whenExprCache.get(when)
  }

  private _gatedKeys(): ReadonlySet<string> {
    if (this._gatedContextKeys === undefined) {
      const keys = new Set<string>()
      for (const view of ViewRegistry.getAllViews()) {
        if (view.when === undefined) continue
        for (const key of this._whenExpression(view.when)?.keys() ?? []) keys.add(key)
      }
      this._gatedContextKeys = keys
    }
    return this._gatedContextKeys
  }

  private _onDidChangeContext(e: IContextKeyChangeEvent): void {
    let affected = false
    for (const key of this._gatedKeys()) {
      if (e.affectsContextKey(key)) {
        affected = true
        break
      }
    }
    if (!affected) return
    let changed = false
    for (const view of ViewRegistry.getAllViews()) {
      if (view.when === undefined || this._whenExpression(view.when) === undefined) continue
      const visible = this._isViewVisible(view)
      if (this._viewVisibility.get(view.id) === visible) continue
      this._viewVisibility.set(view.id, visible)
      changed = true
      this._logger.debug(`view ${view.id} visibility -> ${visible} (when: ${view.when})`)
    }
    if (changed) this._bump()
  }

  // -- mutations ------------------------------------------------------------

  moveViewsToContainer(viewIds: readonly string[], targetContainerId: string): void {
    const target = ViewContainerRegistry.getViewContainer(targetContainerId)
    if (!target || target.rejectAddedViews) return

    const movable = viewIds.filter((id) => {
      const view = ViewRegistry.getView(id)
      if (!view || view.canMoveView === false) return false
      return this.getViewContainerByViewId(id)?.id !== targetContainerId
    })
    if (movable.length === 0) return

    const sourceContainers = new Set(
      movable.map((id) => this.getViewContainerByViewId(id)?.id).filter((x): x is string => !!x),
    )

    // Append moved views after the target's current views.
    let nextOrder = this._allViewsByContainer(targetContainerId).reduce(
      (max, v) => Math.max(max, this._viewSortKey(v)),
      -1,
    )
    for (const id of movable) {
      const defaultId = this.getDefaultContainerById(id)?.id
      if (defaultId === targetContainerId) this._viewLocations.delete(id)
      else this._viewLocations.set(id, targetContainerId)
      nextOrder += 1
      this._viewOrders.set(id, nextOrder)
    }

    for (const sourceId of sourceContainers) this._cleanupGeneratedContainer(sourceId)
    this._bumpAndPersist('global')
  }

  moveViewToLocation(viewId: string, location: ViewContainerLocation): void {
    const view = ViewRegistry.getView(viewId)
    if (!view || view.canMoveView === false) return
    const container = this._registerGeneratedContainer(location)
    this.moveViewsToContainer([viewId], container.id)
  }

  moveViewContainerToLocation(containerId: string, location: ViewContainerLocation): void {
    const container = ViewContainerRegistry.getViewContainer(containerId)
    if (!container || container.canMoveView === false) return
    if (this.getViewContainerLocation(containerId) === location) return

    // Place at the end of the destination location.
    const maxOrder = this.getViewContainersByLocation(location).reduce(
      (max, c) => Math.max(max, this._containerSortKey(c)),
      -1,
    )
    if (container.location === location) this._containerLocations.delete(containerId)
    else this._containerLocations.set(containerId, location)
    this._containerOrders.set(containerId, maxOrder + 1)

    const gen = this._generated.get(containerId)
    if (gen) this._generated.set(containerId, { location, order: maxOrder + 1 })

    this._bumpAndPersist('global')
  }

  moveViewInContainer(containerId: string, viewId: string, targetViewId: string): void {
    if (viewId === targetViewId) return
    const ordered = this._allViewsByContainer(containerId).map((v) => v.id)
    const from = ordered.indexOf(viewId)
    const to = ordered.indexOf(targetViewId)
    if (from < 0 || to < 0) return
    ordered.splice(from, 1)
    ordered.splice(to, 0, viewId)
    ordered.forEach((id, index) => this._viewOrders.set(id, index))
    this._bumpAndPersist('global')
  }

  moveContainerInLocation(containerId: string, targetContainerId: string): void {
    if (containerId === targetContainerId) return
    const location = this.getViewContainerLocation(containerId)
    if (location === undefined) return
    const ordered = this.getViewContainersByLocation(location).map((c) => c.id)
    const from = ordered.indexOf(containerId)
    const to = ordered.indexOf(targetContainerId)
    if (from < 0 || to < 0) return
    ordered.splice(from, 1)
    ordered.splice(to, 0, containerId)
    ordered.forEach((id, index) => this._containerOrders.set(id, index))
    this._bumpAndPersist('global')
  }

  // -- per-view state -------------------------------------------------------

  getViewState(viewId: string): IViewState {
    const state = this._viewStates.get(viewId)
    const order = this._viewOrders.get(viewId)
    if (state === undefined) return order === undefined ? {} : { order }
    return order === undefined ? { ...state } : { ...state, order }
  }

  getPersistedViewSize(viewId: string): number | undefined {
    return this._persistedSizes.get(viewId)
  }

  setViewCollapsed(viewId: string, collapsed: boolean): void {
    if (this.getViewState(viewId).collapsed === collapsed) return
    const state = this._viewStates.get(viewId)
    this._viewStates.set(viewId, { ...(state ?? {}), collapsed })
    this._bumpAndPersist('workspace')
  }

  setViewSizes(
    sizes: ReadonlyArray<{ id: string; size: number }>,
    options?: { persist?: boolean },
  ): void {
    for (const { id, size } of sizes) {
      const state = this._viewStates.get(id)
      if (state?.size === size) continue
      this._viewStates.set(id, { ...(state ?? {}), size })
    }
    // Layout noise (first paint, container resizes, programmatic corrections)
    // flows through here too; persisting it would clobber the user's chosen
    // sizes on disk — notably the first-layout even split landing within the
    // debounce window of a reload would overwrite the dragged sizes before
    // reconcileFromStorage() can read them back. A persist request marks a
    // user action (sash drag-end, collapse bookkeeping) and always schedules
    // the flush, even when the in-memory value already matches (the disk may
    // still hold nothing or an older value).
    if (options?.persist && sizes.length > 0) {
      for (const { id, size } of sizes) {
        this._persistedSizes.set(id, size)
      }
      this._schedulePersist('workspace')
    }
  }

  reset(): void {
    for (const id of [...this._generated.keys()]) {
      ViewContainerRegistry.deregisterViewContainer(id)
    }
    this._viewLocations.clear()
    this._containerLocations.clear()
    this._containerOrders.clear()
    this._viewOrders.clear()
    this._viewStates.clear()
    this._persistedSizes.clear()
    this._generated.clear()
    this._pendingGlobalReset = true
    this._bumpAndPersist('global', 'workspace')
  }

  // -- generated containers -------------------------------------------------

  private _registerGeneratedContainer(
    location: ViewContainerLocation,
    existingId?: string,
    order?: number,
  ): IViewContainerDescriptor {
    const id = existingId ?? this._nextGeneratedId(location)
    const maxOrder =
      order ??
      this.getViewContainersByLocation(location).reduce(
        (max, c) => Math.max(max, this._containerSortKey(c)),
        -1,
      ) + 1
    const descriptor: IViewContainerDescriptor = {
      id,
      label: localize('viewContainer.generated', 'Custom Views'),
      icon: 'window',
      order: maxOrder,
      location,
      generated: true,
    }
    this._generated.set(id, { location, order: maxOrder })
    this._containerOrders.set(id, maxOrder)
    this._register(ViewContainerRegistry.registerViewContainer(descriptor))
    return descriptor
  }

  private _nextGeneratedId(location: ViewContainerLocation): string {
    const tag = LOCATION_TAG[location] ?? 'sidebar'
    let id: string
    do {
      this._genCounter += 1
      id = `${GENERATED_PREFIX}${tag}.${this._genCounter}`
    } while (ViewContainerRegistry.getViewContainer(id))
    return id
  }

  private _cleanupGeneratedContainer(containerId: string): void {
    if (!this._generated.has(containerId)) return
    const stillUsed =
      this._allViewsByContainer(containerId).length > 0 ||
      [...this._viewLocations.values()].includes(containerId)
    if (stillUsed) return
    this._generated.delete(containerId)
    this._containerLocations.delete(containerId)
    this._containerOrders.delete(containerId)
    ViewContainerRegistry.deregisterViewContainer(containerId)
  }

  // -- persistence ----------------------------------------------------------

  private _bump(): void {
    this.version.set(this.version.get() + 1, undefined)
  }

  private _bumpAndPersist(...scopes: PersistScope[]): void {
    this._bump()
    this._schedulePersist(...scopes)
  }

  async load(): Promise<void> {
    this.loadDefaults()
    await this.reconcileFromStorage()
  }

  /**
   * Synchronous default state (no storage read) so the workbench can mount
   * without waiting for main-side hydration. The static registries already
   * declare the default view↔container mapping; there are no user customizations
   * to apply until reconcileFromStorage() runs.
   */
  loadDefaults(): void {
    // No-op: the default mapping is served directly from the registries; the
    // customization maps start empty. Present for symmetry with the other
    // restore services and to document the two-phase contract.
  }

  /**
   * Apply persisted state after mount, off the first-paint critical path (see
   * main.tsx). Global layout customizations are read immediately; per-workspace
   * view states wait for the cold-start workspace-scope event so the read hits
   * the hydrated backend.
   */
  async reconcileFromStorage(): Promise<void> {
    // Drop the old workspace bucket before the hydration wait so a mutation
    // made while startup is still pending survives the late storage read.
    this._viewStates.clear()
    this._persistedSizes.clear()
    await this._loadCustomizationsFromStorage()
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
        this._register(
          toDisposable(() => {
            subscription.dispose()
            clearTimeout(timer)
            settle()
          }),
        )
      })
    }
    await this._loadViewStatesFromStorage()
    this._initialLoadDone = true
    // A workspace swap that raced the final read was swallowed by the
    // pre-initial-load guard in the constructor listener; catch up now.
    if (this._loadedScopeGeneration !== this._scopeGeneration) {
      await this._reload()
    }
  }

  private _loadCustomizationsFromStorage(): Promise<void> {
    return this._enqueueGlobal(async () => {
      let data: unknown
      try {
        data = await this._storage.get<unknown>(CUSTOMIZATIONS_STORAGE_KEY, StorageScope.GLOBAL)
      } catch {
        return
      }
      const remote = normalizeCustomizations(data)
      // Replace stale entries but re-apply local edits made before this read
      // landed, so startup/reconcile cannot drop a concurrent user change.
      const localPatch = diffMergePatch(this._globalBase, this._serializeCustomizations())
      const snapshot =
        localPatch === undefined
          ? remote
          : normalizeCustomizations(applyMergePatch(remote, localPatch))
      this._applyRemoteCustomizations(snapshot)
      this._globalBase = cloneMergeValue(remote)
      if (localPatch !== undefined) this._schedulePersist('global')
    })
  }

  private _applyCustomizationsSnapshot(snapshot: CustomizationSnapshot): void {
    for (const id of [...this._generated.keys()]) {
      if (!(id in snapshot.generatedContainers)) {
        ViewContainerRegistry.deregisterViewContainer(id)
        this._generated.delete(id)
      }
    }
    this._viewLocations.clear()
    this._containerLocations.clear()
    this._containerOrders.clear()
    this._viewOrders.clear()
    for (const [viewId, containerId] of Object.entries(snapshot.viewLocations)) {
      this._viewLocations.set(viewId, containerId)
    }
    for (const [containerId, location] of Object.entries(snapshot.containerLocations)) {
      this._containerLocations.set(containerId, location)
    }
    for (const [containerId, order] of Object.entries(snapshot.containerOrders)) {
      this._containerOrders.set(containerId, order)
    }
    for (const [viewId, order] of Object.entries(snapshot.viewOrders)) {
      this._viewOrders.set(viewId, order)
    }
    for (const [id, generated] of Object.entries(snapshot.generatedContainers)) {
      const n = this._parseGeneratedCounter(id)
      if (n !== undefined) this._genCounter = Math.max(this._genCounter, n)
      if (!this._generated.has(id) || !ViewContainerRegistry.getViewContainer(id)) {
        this._registerGeneratedContainer(generated.location, id, generated.order)
      } else {
        this._generated.set(id, { location: generated.location, order: generated.order })
      }
      if (!this._containerOrders.has(id)) this._containerOrders.set(id, generated.order)
    }
  }

  private _enqueueGlobal<T>(task: () => Promise<T>): Promise<T> {
    const next = this._globalChain.then(task, task)
    this._globalChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async _syncGlobalFromStorage(): Promise<void> {
    if (this._pendingGlobalReset) {
      this._schedulePersist('global')
      return
    }
    let raw: unknown
    try {
      raw = await this._storage.get<unknown>(CUSTOMIZATIONS_STORAGE_KEY, StorageScope.GLOBAL)
    } catch {
      return
    }
    const remote = normalizeCustomizations(raw)
    const local = this._serializeCustomizations()
    const localPatch = diffMergePatch(this._globalBase, local)
    if (localPatch === undefined) {
      this._globalBase = cloneMergeValue(remote)
      if (!mergeValuesEqual(local, remote)) {
        this._applyRemoteCustomizations(remote)
      }
      return
    }
    // Rebase this window's pending mutations onto the remote canonical value so
    // the subsequent merge carries both sides instead of overwriting one.
    const merged = normalizeCustomizations(applyMergePatch(remote, localPatch))
    this._globalBase = cloneMergeValue(remote)
    if (!mergeValuesEqual(local, merged)) {
      this._applyRemoteCustomizations(merged)
    }
    this._schedulePersist('global')
  }

  private _applyRemoteCustomizations(snapshot: CustomizationSnapshot): void {
    this._suspendPersist = true
    try {
      this._applyCustomizationsSnapshot(snapshot)
    } finally {
      this._suspendPersist = false
    }
    this._bump()
  }

  private async _loadViewStatesFromStorage(): Promise<void> {
    const loadSeq = ++this._workspaceLoadSeq
    // Callers reset the previous bucket synchronously before awaiting; the
    // read only layers stored entries on top, keeping mutations made while the
    // read is in flight.
    for (;;) {
      const scopeGeneration = this._scopeGeneration
      let data: PersistedViewStates | undefined
      try {
        data = await this._storage.get<PersistedViewStates>(
          VIEW_STATES_STORAGE_KEY,
          StorageScope.WORKSPACE,
        )
      } catch {
        data = undefined
      }
      if (loadSeq !== this._workspaceLoadSeq) return
      // A workspace switch landed while the read was in flight; the result may
      // belong to the previous bucket — read again from the active one.
      if (scopeGeneration !== this._scopeGeneration) continue

      for (const [viewId, state] of Object.entries(data?.viewStates ?? {})) {
        this._viewStates.set(viewId, {
          ...(state.collapsed !== undefined ? { collapsed: state.collapsed } : {}),
          ...(state.size !== undefined ? { size: state.size } : {}),
        })
        if (state.size !== undefined) this._persistedSizes.set(viewId, state.size)
      }
      this._loadedScopeGeneration = scopeGeneration
      this._bump()
      return
    }
  }

  private _parseGeneratedCounter(id: string): number | undefined {
    if (!id.startsWith(GENERATED_PREFIX)) return undefined
    const tail = id.slice(GENERATED_PREFIX.length).split('.').pop()
    const n = tail ? Number(tail) : NaN
    return Number.isFinite(n) ? n : undefined
  }

  private _serializeCustomizations(): CustomizationSnapshot {
    return {
      viewLocations: Object.fromEntries(this._viewLocations),
      containerLocations: Object.fromEntries(this._containerLocations),
      containerOrders: Object.fromEntries(this._containerOrders),
      viewOrders: Object.fromEntries(this._viewOrders),
      generatedContainers: Object.fromEntries(
        [...this._generated.entries()].map(([id, g]) => [
          id,
          { location: g.location, order: g.order },
        ]),
      ),
    }
  }

  private _serializeViewStates(): PersistedViewStates {
    const viewStates: Record<string, PersistedViewState> = {}
    for (const [id, state] of this._viewStates) {
      // The size field comes from the authoritative persisted map, never from
      // live layout bookkeeping — otherwise an unrelated persist (e.g. a
      // collapse) would serialize whatever layout noise last overwrote
      // _viewStates with (e.g. the greedy first-layout split).
      const size = this._persistedSizes.get(id)
      const entry: PersistedViewState = {
        ...(state.collapsed !== undefined ? { collapsed: state.collapsed } : {}),
        ...(size !== undefined ? { size } : {}),
      }
      if (entry.collapsed !== undefined || entry.size !== undefined) viewStates[id] = entry
    }
    return { viewStates }
  }

  private _saveScope(scope: PersistScope): Promise<void> {
    if (scope === 'global') return this._enqueueGlobal(() => this._flushGlobal())
    return this._saveWorkspaceStates()
  }

  private async _saveWorkspaceStates(): Promise<void> {
    try {
      await this._storage.set(
        VIEW_STATES_STORAGE_KEY,
        this._serializeViewStates(),
        StorageScope.WORKSPACE,
      )
    } catch {
      // best-effort
    }
  }

  private async _flushGlobal(): Promise<void> {
    try {
      const mergeGlobal = this._storage.mergeGlobal
      if (!mergeGlobal) {
        const snapshot = this._serializeCustomizations()
        await this._storage.set(CUSTOMIZATIONS_STORAGE_KEY, snapshot, StorageScope.GLOBAL)
        this._globalBase = cloneMergeValue(snapshot)
        this._pendingGlobalReset = false
        return
      }
      for (;;) {
        const pendingReset = this._pendingGlobalReset
        this._pendingGlobalReset = false
        const current = this._serializeCustomizations()
        const patch = pendingReset ? null : diffMergePatch(this._globalBase, current)
        if (patch === undefined) return
        const raw = await mergeGlobal.call(this._storage, CUSTOMIZATIONS_STORAGE_KEY, patch)
        const canonical = normalizeCustomizations(raw)
        this._globalBase = cloneMergeValue(canonical)
        const after = this._serializeCustomizations()
        const delta = pendingReset
          ? diffMergePatch(emptyCustomizationSnapshot(), after)
          : diffMergePatch(current, after)
        const next =
          delta === undefined
            ? canonical
            : normalizeCustomizations(applyMergePatch(canonical, delta))
        if (!mergeValuesEqual(after, next)) {
          this._applyRemoteCustomizations(next)
        }
        if (delta === undefined) return
      }
    } catch {
      // best-effort
    }
  }

  async save(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = undefined
    }
    const scopes = new Set<PersistScope>(this._pendingPersist)
    this._pendingPersist.clear()
    // Explicit save() is a full flush: when nothing is marked dirty, write both
    // scopes rather than silently no-oping — unless the initial reconcile has
    // not read storage yet, in which case defaults would overwrite it.
    if (scopes.size === 0) {
      if (!this._initialLoadDone) return
      scopes.add('global')
      scopes.add('workspace')
    }
    await Promise.all([...scopes].map((scope) => this._saveScope(scope)))
  }

  private async _reload(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = undefined
    }
    const pending = new Set(this._pendingPersist)
    this._pendingPersist.clear()
    this._viewStates.clear()
    this._persistedSizes.clear()
    // Global layout customizations are not tied to a workspace: flush a pending
    // debounced write before dropping the timer. Pending workspace state belongs
    // to the previous bucket and must not be written into the new workspace.
    if (pending.has('global')) await this._saveScope('global')
    await this._loadViewStatesFromStorage()
  }

  private _schedulePersist(...scopes: PersistScope[]): void {
    if (this._suspendPersist) return
    for (const scope of scopes) this._pendingPersist.add(scope)
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = undefined
      const pending = new Set(this._pendingPersist)
      this._pendingPersist.clear()
      for (const scope of pending) void this._saveScope(scope)
    }, SAVE_DEBOUNCE_MS)
  }
}
