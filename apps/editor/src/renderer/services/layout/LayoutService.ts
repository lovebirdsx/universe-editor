/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ILayoutService implementation for the renderer process.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  IContextKeyService,
  IEditorGroupsService,
  IFocusableRegistry,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  IWorkspaceService,
  StorageScope,
  ViewContainerLocation,
  ViewContainerRegistry,
  ViewRegistry,
  observableValue,
  toDisposable,
} from '@universe-editor/platform'
import type {
  IDisposable,
  IFocusPartOptions,
  ILayoutService,
  IPart,
  IViewDescriptor,
  LayoutSizes,
} from '@universe-editor/platform'
import { PartId } from '@universe-editor/platform'
import { IViewContainerMemoryService } from '../focus/ViewContainerMemoryService.js'
import { activateGroupAndFocus } from '../editor/activateGroupAndFocus.js'
import { focusEditorInput } from '../editor/editorFocus.js'
import { IWindowFocusService } from '../windows/windowFocusService.js'
import {
  partIdForViewContainerLocation,
  viewContainerLocationForPartId,
} from './viewContainerLocation.js'
import {
  applyMergePatch,
  cloneMergeValue,
  diffMergePatch,
} from '../../../shared/storage/mergePatch.js'

const STORAGE_KEY = 'workbench.layout'
const SIZES_STORAGE_KEY = 'workbench.layoutSizes'
const SAVE_DEBOUNCE_MS = 200
const INITIAL_LOAD_TIMEOUT_MS = 500
/** Budget for `focusView` to wait for the view's focusable element to register. */
const FOCUS_ELEMENT_TIMEOUT_MS = 2000

const INITIAL_VISIBLE: Readonly<Record<PartId, boolean>> = {
  [PartId.ActivityBar]: true,
  [PartId.SideBar]: true,
  [PartId.SecondarySideBar]: false,
  [PartId.EditorArea]: true,
  [PartId.Panel]: false,
  [PartId.StatusBar]: true,
}

const INITIAL_SIZES: Readonly<LayoutSizes> = {
  sidebar: 240,
  secondarySidebar: 300,
  panel: 200,
}

interface PersistedLayout {
  visible?: Partial<Record<PartId, boolean>>
  panelMaximized?: boolean
}

interface LayoutSizesSnapshot {
  sizes: LayoutSizes
}

function normalizeLayoutSizes(raw: unknown): LayoutSizesSnapshot {
  const data = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const rawSizes =
    typeof data['sizes'] === 'object' && data['sizes'] !== null
      ? (data['sizes'] as Record<string, unknown>)
      : {}
  const sizes: LayoutSizes = { ...INITIAL_SIZES }
  for (const key of ['sidebar', 'secondarySidebar', 'panel'] as const) {
    const value = rawSizes[key]
    if (typeof value === 'number' && Number.isFinite(value)) sizes[key] = value
  }
  return { sizes }
}

type PersistScope = 'workspace' | 'sizes'

export class LayoutService extends Disposable implements ILayoutService {
  declare readonly _serviceBrand: undefined

  readonly visible = observableValue<Readonly<Record<PartId, boolean>>>(
    'LayoutService.visible',
    INITIAL_VISIBLE,
  )
  readonly sizes = observableValue<Readonly<LayoutSizes>>('LayoutService.sizes', INITIAL_SIZES)
  readonly panelMaximized = observableValue<boolean>('LayoutService.panelMaximized', false)

  private _suspendPersist = false
  private readonly _pendingPersist = new Set<PersistScope>()
  private _saveTimer: ReturnType<typeof setTimeout> | undefined
  private _initialLoadDone = false
  private _sizesBase: LayoutSizesSnapshot = { sizes: { ...INITIAL_SIZES } }
  private _globalChain: Promise<void> = Promise.resolve()
  /** Bumped on every WORKSPACE-scope swap; lets an in-flight read detect it is stale. */
  private _scopeGeneration = 0
  /** Supersedes older WORKSPACE-layout reads; only the latest load may publish. */
  private _workspaceLoadSeq = 0
  private _loadedScopeGeneration = -1

  private readonly _parts = new Map<PartId, IPart>()
  private readonly _onDidRegisterPart = this._register(new Emitter<IPart>())
  readonly onDidRegisterPart = this._onDidRegisterPart.event

  constructor(
    @IStorageService private readonly _storage: IStorageService,
    @IViewsService private readonly _viewsService: IViewsService,
    @IFocusableRegistry private readonly _focusableRegistry: IFocusableRegistry,
    @IViewContainerMemoryService
    private readonly _viewContainerMemory: IViewContainerMemoryService,
    @IEditorGroupsService private readonly _editorGroups: IEditorGroupsService,
    @IContextKeyService private readonly _contextKeyService: IContextKeyService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IViewDescriptorService private readonly _viewDescriptors: IViewDescriptorService,
    @IWindowFocusService private readonly _windowFocus: IWindowFocusService,
  ) {
    super()
    // Reload from the new workspace's storage whenever the WORKSPACE scope swaps.
    // The cold-start event is consumed by reconcileFromStorage()'s settle; only
    // genuine runtime workspace switches (after initial load) reload here — same
    // discipline as ViewsService, so the first hydration doesn't clobber a
    // default layout that hasn't been reconciled yet.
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
          if (change.key !== SIZES_STORAGE_KEY) return
          void this._enqueueGlobal(() => this._syncSizesFromStorage())
        }),
      )
    }
  }

  getVisible(part: PartId): boolean {
    return this.visible.get()[part]
  }

  setVisible(part: PartId, visible: boolean): void {
    if (this.visible.get()[part] === visible) return
    // Pass focus back to the editor if we're hiding a part that currently owns it,
    // so subsequent keybindings see the right focus context (mirrors VSCode's
    // setPartHidden). Snapshot before the state flips since the DOM changes after.
    const hadFocus = !visible && (this._parts.get(part)?.isFocused() ?? false)
    this.visible.set({ ...this.visible.get(), [part]: visible }, undefined)
    // Hiding the Panel clears its maximized state so it doesn't reappear maximized.
    if (part === PartId.Panel && !visible && this.panelMaximized.get()) {
      this.panelMaximized.set(false, undefined)
    }
    this._schedulePersist('workspace')
    if (hadFocus) this._passFocusToEditor()
  }

  setPanelMaximized(maximized: boolean): void {
    if (this.panelMaximized.get() === maximized) return
    // Maximizing only makes sense when the Panel is visible; reveal it first.
    if (maximized && !this.getVisible(PartId.Panel)) {
      this.visible.set({ ...this.visible.get(), [PartId.Panel]: true }, undefined)
    }
    this.panelMaximized.set(maximized, undefined)
    this._schedulePersist('workspace')
  }

  togglePanelMaximized(): void {
    this.setPanelMaximized(!this.panelMaximized.get())
  }

  private _passFocusToEditor(): void {
    const group = this._editorGroups.activeGroup
    const active = group.activeEditor
    if (active) this._windowFocus.focusGroup(group)
    if (active && focusEditorInput(active, this._contextKeyService, group.id)) return
    void this.focusPart(PartId.EditorArea)
  }

  toggleVisible(part: PartId): void {
    this.setVisible(part, !this.getVisible(part))
  }

  setSize(key: keyof LayoutSizes, value: number): void {
    const current = this.sizes.get()
    if (current[key] === value) return
    this.sizes.set({ ...current, [key]: value }, undefined)
    this._schedulePersist('sizes')
  }

  async load(): Promise<void> {
    this.loadDefaults()
    await this.reconcileFromStorage()
  }

  /**
   * Synchronous default state (INITIAL_VISIBLE / INITIAL_SIZES are already the
   * observables' initial values) so the workbench mounts with a valid layout
   * without waiting for main-side hydration. Present for symmetry with the other
   * restore services and to document the two-phase contract.
   */
  loadDefaults(): void {
    // No-op: the observables are constructed with INITIAL_VISIBLE / INITIAL_SIZES.
  }

  /**
   * Read persisted layout and apply it via the observables. Pane sizes are
   * profile-wide (VSCode `workbench.sideBar.size` / `workbench.panel.size`
   * parity) and read immediately; part visibility and the maximized flag are
   * workspace-scoped (VSCode part-hidden / panel-was-last-maximized parity) and
   * wait for the cold-start workspace-scope event so the read hits the hydrated
   * backend. WorkbenchLayout's effects imperatively re-`resize()` the Allotment
   * when `sizes` changes after mount, so applying here — off the first-paint
   * critical path — restores pane sizes without a remount.
   */
  async reconcileFromStorage(): Promise<void> {
    // Drop the old workspace bucket before any startup wait so a mutation made
    // while hydration is pending survives the late storage read.
    this._resetWorkspaceLayout()
    await this._loadSizesFromStorage()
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
    await this._loadLayoutFromStorage()
    this._initialLoadDone = true
    // A workspace swap that raced the final read was swallowed by the
    // pre-initial-load guard in the constructor listener; catch up now.
    if (this._loadedScopeGeneration !== this._scopeGeneration) {
      await this._reload()
    }
  }

  private _loadSizesFromStorage(): Promise<void> {
    return this._enqueueGlobal(async () => {
      let data: unknown
      try {
        data = await this._storage.get<unknown>(SIZES_STORAGE_KEY, StorageScope.GLOBAL)
      } catch {
        return
      }
      const remote = normalizeLayoutSizes(data)
      const localPatch = diffMergePatch(this._sizesBase, this._serializeSizes())
      const snapshot =
        localPatch === undefined
          ? remote
          : normalizeLayoutSizes(applyMergePatch(remote, localPatch))
      this._sizesBase = cloneMergeValue(remote)
      // Replace from defaults so keys removed from storage do not linger, while
      // keeping a size edited before this read landed.
      this._applySizesSnapshot(snapshot)
      if (localPatch !== undefined) this._schedulePersist('sizes')
    })
  }

  private _serializeSizes(): LayoutSizesSnapshot {
    return { sizes: { ...this.sizes.get() } }
  }

  private _applySizesSnapshot(snapshot: LayoutSizesSnapshot): void {
    const current = this.sizes.get()
    const next = snapshot.sizes
    if (
      current.sidebar === next.sidebar &&
      current.secondarySidebar === next.secondarySidebar &&
      current.panel === next.panel
    ) {
      return
    }
    this._suspendPersist = true
    try {
      this.sizes.set({ ...next }, undefined)
    } finally {
      this._suspendPersist = false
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

  private async _syncSizesFromStorage(): Promise<void> {
    let raw: unknown
    try {
      raw = await this._storage.get<unknown>(SIZES_STORAGE_KEY, StorageScope.GLOBAL)
    } catch {
      return
    }
    const remote = normalizeLayoutSizes(raw)
    const local = this._serializeSizes()
    const localPatch = diffMergePatch(this._sizesBase, local)
    if (localPatch === undefined) {
      this._sizesBase = cloneMergeValue(remote)
      this._applySizesSnapshot(remote)
      return
    }
    const merged = normalizeLayoutSizes(applyMergePatch(remote, localPatch))
    this._sizesBase = cloneMergeValue(remote)
    this._applySizesSnapshot(merged)
    this._schedulePersist('sizes')
  }

  private _resetWorkspaceLayout(): void {
    this._suspendPersist = true
    try {
      this.visible.set(INITIAL_VISIBLE, undefined)
      this.panelMaximized.set(false, undefined)
    } finally {
      this._suspendPersist = false
    }
  }

  private async _loadLayoutFromStorage(): Promise<void> {
    const loadSeq = ++this._workspaceLoadSeq
    // Callers reset the previous bucket synchronously before awaiting; the
    // read layers stored fields on top, keeping mutations made in flight.
    for (;;) {
      const scopeGeneration = this._scopeGeneration
      let data: PersistedLayout | undefined
      try {
        data = await this._storage.get<PersistedLayout>(STORAGE_KEY, StorageScope.WORKSPACE)
      } catch {
        data = undefined
      }
      if (loadSeq !== this._workspaceLoadSeq) return
      // A workspace switch landed while the read was in flight; the result may
      // belong to the previous bucket — read again from the active one.
      if (scopeGeneration !== this._scopeGeneration) continue

      if (data) {
        this._suspendPersist = true
        try {
          if (data.visible) {
            const next = { ...this.visible.get() }
            for (const part of Object.keys(data.visible) as PartId[]) {
              const v = data.visible[part]
              if (typeof v === 'boolean') next[part] = v
            }
            this.visible.set(next, undefined)
          }
          if (typeof data.panelMaximized === 'boolean') {
            this.panelMaximized.set(data.panelMaximized, undefined)
          }
        } finally {
          this._suspendPersist = false
        }
      }
      this._loadedScopeGeneration = scopeGeneration
      return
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
      scopes.add('workspace')
      scopes.add('sizes')
    }
    await Promise.all([...scopes].map((scope) => this._saveScope(scope)))
  }

  private _saveScope(scope: PersistScope): Promise<void> {
    if (scope === 'sizes') return this._enqueueGlobal(() => this._flushSizes())
    return this._saveWorkspaceLayout()
  }

  private async _saveWorkspaceLayout(): Promise<void> {
    try {
      const payload: PersistedLayout = {
        visible: this.visible.get(),
        panelMaximized: this.panelMaximized.get(),
      }
      await this._storage.set(STORAGE_KEY, payload, StorageScope.WORKSPACE)
    } catch {
      // swallow: persistence is best-effort
    }
  }

  private async _flushSizes(): Promise<void> {
    try {
      const mergeGlobal = this._storage.mergeGlobal
      if (!mergeGlobal) {
        const snapshot = this._serializeSizes()
        await this._storage.set(SIZES_STORAGE_KEY, snapshot, StorageScope.GLOBAL)
        this._sizesBase = cloneMergeValue(snapshot)
        return
      }
      for (;;) {
        const current = this._serializeSizes()
        const patch = diffMergePatch(this._sizesBase, current)
        if (patch === undefined) return
        const raw = await mergeGlobal.call(this._storage, SIZES_STORAGE_KEY, patch)
        const canonical = normalizeLayoutSizes(raw)
        this._sizesBase = cloneMergeValue(canonical)
        const after = this._serializeSizes()
        const delta = diffMergePatch(current, after)
        const next =
          delta === undefined ? canonical : normalizeLayoutSizes(applyMergePatch(canonical, delta))
        this._applySizesSnapshot(next)
        if (delta === undefined) return
      }
    } catch {
      // swallow: persistence is best-effort
    }
  }

  /**
   * Reset workspace-scoped state and re-load it from the (now switched)
   * WORKSPACE scope. Sizes are global and stay put; a pending sizes write is
   * flushed before the debounce timer is dropped. Persistence stays suspended
   * across the reset so we don't write defaults back to the new workspace
   * before its own data is read.
   */
  private async _reload(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = undefined
    }
    const pending = new Set(this._pendingPersist)
    this._pendingPersist.clear()
    this._resetWorkspaceLayout()
    if (pending.has('sizes')) await this._saveScope('sizes')
    await this._loadLayoutFromStorage()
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

  // -- Part registry --------------------------------------------------------

  registerPart(part: IPart): IDisposable {
    const existing = this._parts.get(part.id)
    if (existing && existing !== part) {
      throw new Error(
        `[LayoutService] Part '${part.id}' is already registered; unregister the previous instance first.`,
      )
    }
    this._parts.set(part.id, part)
    this._onDidRegisterPart.fire(part)
    return toDisposable(() => {
      if (this._parts.get(part.id) === part) {
        this._parts.delete(part.id)
      }
    })
  }

  getPart<T extends IPart = IPart>(id: PartId): T | undefined {
    return this._parts.get(id) as T | undefined
  }

  getParts(): readonly IPart[] {
    return [...this._parts.values()]
  }

  // -- Focus routing --------------------------------------------------------

  async focusPart(id: PartId, opts: IFocusPartOptions = {}): Promise<boolean> {
    if (id === PartId.EditorArea && LayoutService._requestedFocus(opts)) {
      // The active editor group may live in an auxiliary window. Route through
      // the group (and its window) instead of the main EditorAreaPart, which
      // only exists in the main window.
      const group = this._editorGroups.activeGroup
      if (group.activeEditor) {
        activateGroupAndFocus(group, {
          groups: this._editorGroups,
          contextKeyService: this._contextKeyService,
          windowFocus: this._windowFocus,
        })
        return true
      }
    }
    // Views and the panel live in the main window; a command that came from an
    // auxiliary window must bring it to the front before focusing DOM there.
    if (id !== PartId.EditorArea && LayoutService._requestedFocus(opts)) {
      this._windowFocus.focusMainWindow()
    }
    return this._focusPart(id, opts, undefined)
  }

  private static _requestedFocus(opts: IFocusPartOptions): boolean {
    // `restore` (and no source) is startup layout restoration — never steal
    // native focus from whatever window the user is actually in.
    return opts.source === 'command' || opts.source === 'user'
  }

  /**
   * `skipViewId` is set when focusPart is reached from focusView: that caller
   * already owns the view-level focusing, so re-delegating to the part's
   * remembered view would recurse forever whenever the remembered view *is*
   * the one being focused (i.e. any view the user has focused before).
   *
   * A part that hosts views must hand focus to one of them; focusing only the
   * part root (`<aside tabIndex=-1>`) leaves the view without a focusin, so
   * `data-focused`, `focusedView` and the last-focused memory never update.
   */
  private async _focusPart(
    id: PartId,
    opts: IFocusPartOptions,
    skipViewId: string | undefined,
  ): Promise<boolean> {
    const part = this._parts.get(id)
    if (!part) return false
    if (!this.getVisible(id)) this.setVisible(id, true)

    if (skipViewId === undefined && (await this._focusPartView(id, opts))) {
      return true
    }

    try {
      await part.whenMounted(opts.timeoutMs)
    } catch {
      return false
    }
    part.focus()
    return true
  }

  /**
   * Delegate to a view inside the part's active container: the remembered one
   * first, then — on explicit command/user focus — its first expanded view.
   */
  private async _focusPartView(id: PartId, opts: IFocusPartOptions): Promise<boolean> {
    const views = this._delegableViews(id)
    if (views === undefined || views.length === 0) return false

    const lastViewId = this._lastFocusedViewForPart(id)
    if (lastViewId !== undefined && views.some((v) => v.id === lastViewId)) {
      return this.focusView(lastViewId, opts)
    }

    // Startup restore must not move focus or expand a view on the user's behalf.
    if (!LayoutService._requestedFocus(opts)) return false
    const candidate = views.find((v) => this._viewDescriptors.getViewState(v.id).collapsed !== true)
    return candidate !== undefined ? this.focusView(candidate.id, opts) : false
  }

  /**
   * Views focusView() can safely open, in display order and already `when`-filtered.
   *
   * Resolve through the runtime mapping rather than the static registries: a
   * view the user dragged into the active container still lives on screen
   * there, and focusView() opens the container it actually belongs to now.
   */
  private _delegableViews(id: PartId): readonly IViewDescriptor[] | undefined {
    const location = LayoutService._locationForPartId(id)
    if (location === undefined) return undefined
    const containerId = this._viewsService.getActiveViewContainerId(location)
    if (!containerId) return undefined
    if (this._viewDescriptors.getViewContainerLocation(containerId) !== location) {
      return undefined
    }
    return this._viewDescriptors.getViewsByContainer(containerId)
  }

  private _lastFocusedViewForPart(id: PartId): string | undefined {
    const location = LayoutService._locationForPartId(id)
    if (location === undefined) return undefined
    const containerId = this._viewsService.getActiveViewContainerId(location)
    if (!containerId) return undefined
    return this._viewContainerMemory.getLastFocusedView(containerId)
  }

  private static _locationForPartId(id: PartId): ViewContainerLocation | undefined {
    return viewContainerLocationForPartId(id)
  }

  async focusView(viewId: string, opts: IFocusPartOptions = {}): Promise<boolean> {
    if (!this._findViewDescriptor(viewId)) return false
    // Resolve through the runtime mapping: a view (or its container) the user
    // dragged somewhere else must open where it actually lives now, not at the
    // static home. Opening the latter leaves the moved container unreachable.
    const container = this._viewDescriptors.getViewContainerByViewId(viewId)
    if (!container) return false
    const location =
      this._viewDescriptors.getViewContainerLocation(container.id) ?? container.location

    // Make the container visible at its location, then bring its hosting part up.
    this._viewsService.openViewContainer(container.id)
    // A view can also be collapsed *within* an otherwise visible container.
    // Collapsed panes still render their children — into a display:none subtree —
    // so the registry hands back an element the browser then refuses to focus,
    // and the poll below spins to timeout while the caller is told it succeeded.
    // Expanding here is what four callers used to hand-roll before calling in.
    if (this._viewDescriptors.getViewState(viewId).collapsed === true) {
      this._viewDescriptors.setViewCollapsed(viewId, false)
    }
    const partId = LayoutService._partIdForLocation(location)
    if (LayoutService._requestedFocus(opts)) this._windowFocus.focusMainWindow()
    const ok = await this._focusPart(partId, opts, viewId)
    if (!ok) return false

    // The view's focusable element registers when its React subtree mounts,
    // which can lag the part focus (the view content may load asynchronously —
    // e.g. the Commit Changes view still fetching its payload). Poll per frame
    // within the focus budget instead of giving up after a single rAF.
    const deadline = Date.now() + (opts.timeoutMs ?? FOCUS_ELEMENT_TIMEOUT_MS)
    for (;;) {
      const el = this._focusableRegistry.get(viewId)?.()
      if (el) {
        ;(el as { focus?(): void } | null)?.focus?.()
        // The element existing is not the same as it accepting focus: a pane
        // expanded one line above is still display:none until React commits,
        // and browsers refuse focus to boxless elements. Keep polling until
        // focus actually lands, otherwise callers get a false success and the
        // 读元素自己的 document：辅助窗口里的视图只在它自己的文档报告焦点，
        // 用主文档判定会一直以为没聚焦、导致调用方重试。
        const ownerDoc = (el as { ownerDocument?: Document }).ownerDocument
        if (ownerDoc?.activeElement === el) return true
      }
      if (Date.now() >= deadline) break
      await new Promise<void>((r) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r())
        else setTimeout(r, 16)
      })
    }
    return false
  }

  private _findViewDescriptor(viewId: string): IViewDescriptor | undefined {
    for (const c of [
      ...ViewContainerRegistry.getViewContainers(ViewContainerLocation.SideBar),
      ...ViewContainerRegistry.getViewContainers(ViewContainerLocation.SecondarySideBar),
      ...ViewContainerRegistry.getViewContainers(ViewContainerLocation.Panel),
    ]) {
      const v = ViewRegistry.getViewsForContainer(c.id).find((d) => d.id === viewId)
      if (v) return v
    }
    return undefined
  }

  private static _partIdForLocation(loc: ViewContainerLocation): PartId {
    return partIdForViewContainerLocation(loc)
  }
}
