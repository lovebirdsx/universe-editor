/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  EditorGroupsService — global DI entry and cross-part aggregation.
 *
 *  Owns the collection of editor parts (one per workbench window). Each part
 *  (`EditorPart`) keeps the single-grid algorithm, its local groups/active
 *  group/MRU and serialization. This service keeps the global group enumeration
 *  (Save All, dirty checks, extension enumeration), the global MRU and the
 *  active-part/active-group events.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  DisposableStore,
  EditorInput,
  Emitter,
  Event,
  GroupDirection,
  GroupOrientation,
  GroupsArrangement,
  GroupsOrder,
  type IDisposable,
  NullLogger,
  type Grid,
  type GridAxis,
  type IActivatePartOptions,
  type IEditorGroup,
  type IEditorGroupsService,
  type IEditorPart,
  type IFindGroupScope,
  type ILogger,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { EditorPart } from './EditorPart.js'
import { EditorViewStateCache } from './EditorViewStateCache.js'
import type { ISerializedEditorGroupsState } from './editorGroupsPersistence.js'

export { EditorGroup } from './EditorGroup.js'
export { EditorPart } from './EditorPart.js'
export type {
  ISerializedEditorGroupData,
  ISerializedEditorGroupsState,
  ISerializedEditorInputData,
} from './editorGroupsPersistence.js'

export class EditorGroupsService extends Disposable implements IEditorGroupsService {
  declare readonly _serviceBrand: undefined

  private readonly _mainPart: EditorPart
  private readonly _parts: EditorPart[] = []
  private _activePart: EditorPart
  private _openTargetPart: EditorPart
  private _keyboardOwnerPart: EditorPart
  private readonly _globalMru: IEditorGroup[] = []
  private readonly _partStores = new Map<EditorPart, DisposableStore>()
  /**
   * Activation baseline of the part when it last owned the keyboard and was the
   * active command target. Live activations update it, so merely returning to a
   * window after working in it preserves its current DOM focus; changes that
   * happened while the part was backgrounded are compared against this
   * baseline when ownership is confirmed.
   */
  private readonly _keyboardOwnerSnapshots = new WeakMap<
    IEditorPart,
    { group: IEditorGroup; activationId: number; groupActivationRevision: number }
  >()
  private readonly _groupActivationRevisions = new WeakMap<IEditorGroup, number>()
  /**
   * activationId observed at the latest explicit `activateGroup` call. Lets the
   * owner confirmation distinguish a trailing explicit group activation (read
   * the group's current focus intent) from a later auto activation
   * (openIntent=false, preserve focus).
   */
  private readonly _groupActivationActivationIds = new WeakMap<IEditorGroup, number>()
  private readonly _groupModelWatchers = new Map<IEditorGroup, IDisposable>()

  private readonly _onDidActiveGroupChange = this._register(new Emitter<IEditorGroup>())
  readonly onDidActiveGroupChange: Event<IEditorGroup> = this._onDidActiveGroupChange.event

  private readonly _onDidActivateOpenTargetGroup = this._register(new Emitter<IEditorGroup>())
  readonly onDidActivateOpenTargetGroup: Event<IEditorGroup> =
    this._onDidActivateOpenTargetGroup.event

  private readonly _onDidAddGroup = this._register(new Emitter<IEditorGroup>())
  readonly onDidAddGroup: Event<IEditorGroup> = this._onDidAddGroup.event

  private readonly _onDidRemoveGroup = this._register(new Emitter<IEditorGroup>())
  readonly onDidRemoveGroup: Event<IEditorGroup> = this._onDidRemoveGroup.event

  private readonly _onDidMoveGroup = this._register(new Emitter<IEditorGroup>())
  readonly onDidMoveGroup: Event<IEditorGroup> = this._onDidMoveGroup.event

  private readonly _onDidActivePartChange = this._register(new Emitter<IEditorPart>())
  readonly onDidActivePartChange: Event<IEditorPart> = this._onDidActivePartChange.event

  private readonly _onDidAddPart = this._register(new Emitter<IEditorPart>())
  readonly onDidAddPart: Event<IEditorPart> = this._onDidAddPart.event

  private readonly _onDidRemovePart = this._register(new Emitter<IEditorPart>())
  readonly onDidRemovePart: Event<IEditorPart> = this._onDidRemovePart.event

  private readonly _host = {
    activateGroup: (part: IEditorPart, group: IEditorGroup, previousGroup: IEditorGroup): void => {
      this._bumpGroupActivation(group)
      this._groupActivationActivationIds.set(group, group.activationId)
      this._maybeRefreshKeyboardOwnerSnapshot(part as EditorPart, group)
      this._setOpenTarget(part as EditorPart, group, true, previousGroup)
    },
    isPartActive: (part: IEditorPart): boolean => this._activePart === part,
  }

  constructor(private readonly _logger: ILogger = new NullLogger()) {
    super()
    // The parts own emitters/group watchers; registering them (and the per-part
    // subscription store below) under this service keeps the whole tree rooted
    // at the singleton DI service, so the renderer leak gate can resolve it.
    this._mainPart = this._register(
      new EditorPart(this._host, { isMain: true, logger: this._logger }),
    )
    this._parts.push(this._mainPart)
    this._activePart = this._mainPart
    this._openTargetPart = this._mainPart
    this._keyboardOwnerPart = this._mainPart
    this._trackPart(this._mainPart)
    this._rememberKeyboardOwnerSnapshot(this._mainPart)
    this._globalMru.push(this._mainPart.activeGroup)
  }

  get mainPart(): EditorPart {
    return this._mainPart
  }

  get activePart(): EditorPart {
    return this._activePart
  }

  get openTargetPart(): EditorPart {
    return this._openTargetPart
  }

  get parts(): readonly EditorPart[] {
    return this._parts
  }

  /** Compatibility handle: the main part's grid. Multi-window code uses `part.grid`. */
  get grid(): Grid<IEditorGroup> {
    return this._mainPart.grid
  }

  get orientation(): GroupOrientation {
    return this._mainPart.orientation
  }

  get activeGroup(): IEditorGroup {
    return this._activePart.activeGroup
  }

  get openTargetGroup(): IEditorGroup {
    return this._openTargetPart.activeGroup
  }

  get activeGroupForOpen(): IEditorGroup {
    return this._openTargetPart.activeGroupForOpen
  }

  get groups(): readonly IEditorGroup[] {
    const all: IEditorGroup[] = []
    for (const part of this._parts) all.push(...part.groups)
    // Group ids are globally monotonic, so sorting restores global creation
    // order even when a newer group was added to an older part.
    return all.sort((a, b) => a.id - b.id)
  }

  get count(): number {
    let count = 0
    for (const part of this._parts) count += part.count
    return count
  }

  getGroup(id: number): IEditorGroup | undefined {
    for (const part of this._parts) {
      const group = part.getGroup(id)
      if (group) return group
    }
    return undefined
  }

  getGroups(order: GroupsOrder = GroupsOrder.CreationTime): readonly IEditorGroup[] {
    if (order === GroupsOrder.MostRecentlyActive) {
      const present = new Set(this.groups)
      const result = this._globalMru.filter((g) => present.has(g))
      const seen = new Set(result)
      for (const g of this.groups) {
        if (!seen.has(g)) {
          seen.add(g)
          result.push(g)
        }
      }
      return result
    }
    if (order === GroupsOrder.GridAppearance) {
      return this._parts.flatMap((part) => part.getGroups(GroupsOrder.GridAppearance))
    }
    return this.groups
  }

  findGroup(
    scope: IFindGroupScope,
    source: IEditorGroup = this.activeGroup,
    wrap = false,
  ): IEditorGroup | undefined {
    const owner = this._partForGroup(source) ?? this._activePart
    return owner.findGroup(scope, source, wrap)
  }

  activateGroup(group: IEditorGroup | number): IEditorGroup {
    const target = this._resolveGroup(group)
    if (!target) return this.activeGroup
    return (target.part as EditorPart).activateGroup(target)
  }

  activatePart(part: IEditorPart | number, options?: IActivatePartOptions): IEditorPart {
    const target = this._resolvePart(part)
    if (!target) return this._activePart
    this._setActivePart(
      target,
      true,
      options?.preserveFocus === true,
      options?.updateOpenTarget === true,
      options?.silentOpenTarget !== true,
    )
    return target
  }

  setKeyboardOwnerPart(part: IEditorPart | number, options?: { updateOpenTarget?: boolean }): void {
    const target = this._resolvePart(part)
    if (!target) return
    const group = target.activeGroup
    const snapshot = this._keyboardOwnerSnapshots.get(target)
    const groupActivationRevision = this._groupActivationRevision(group)
    const activatedWhileAway =
      snapshot === undefined ||
      snapshot.group !== group ||
      snapshot.activationId !== group.activationId ||
      snapshot.groupActivationRevision !== groupActivationRevision
    let preserveFocus = true
    if (activatedWhileAway) {
      // An explicit group activation after the last editor activation decides
      // the intent by the group's current focus flag — reading the stale
      // `lastActivationWasOpenIntent` from an earlier auto activation would
      // overwrite an explicit reveal's `preserveFocusOnActivation(false)`.
      const groupActivatedLast =
        snapshot === undefined || snapshot.group === group
          ? this._groupActivationWasLatest(group)
          : false
      preserveFocus = groupActivatedLast
        ? group.lastActivationPreservedFocus
        : group.lastActivationWasOpenIntent === false || group.lastActivationPreservedFocus
    }
    this._rememberKeyboardOwnerSnapshot(target, group)
    this._keyboardOwnerPart = target
    // Merely reacquiring the keyboard must not move DOM focus inside the window
    // (returning to a window with Explorer focused must keep Explorer focused).
    // Only an explicit activation/open that happened while the window did not
    // own the keyboard may apply its focus intent; background auto-activation
    // (closing a watcher-deleted editor) must not steal focus on return either.
    this._setActivePart(
      target,
      true,
      preserveFocus,
      options?.updateOpenTarget === true,
      true,
      preserveFocus,
    )
  }

  getPart(id: number): IEditorPart | undefined {
    return this._parts.find((part) => part.id === id)
  }

  addGroup(location: IEditorGroup | number, direction: GroupDirection): IEditorGroup {
    const locationGroup =
      typeof location === 'number' ? this.getGroup(location) : this._resolveGroup(location)
    const owner = locationGroup ? (locationGroup.part as EditorPart) : this._activePart
    return owner.addGroup(location, direction)
  }

  removeGroup(group: IEditorGroup | number): void {
    const target = this._resolveGroup(group)
    if (!target) return
    ;(target.part as EditorPart).removeGroup(target)
  }

  resizeGroup(group: IEditorGroup, axis: GridAxis, deltaPx: number): boolean {
    const target = this._resolveGroup(group)
    if (!target) return false
    return (target.part as EditorPart).resizeGroup(target, axis, deltaPx)
  }

  moveGroup(group: IEditorGroup, location: IEditorGroup, direction: GroupDirection): IEditorGroup {
    const src = this._resolveGroup(group)
    const dst = this._resolveGroup(location)
    if (!src) return group
    if (!dst) return src
    if (src.part !== dst.part) {
      // Groups own their part's grid; re-homing a group across windows is a
      // separate migration flow (window service), not a layout operation.
      this._logger.warn(
        `moveGroup: refusing cross-part move id=${src.id} from=${src.part.id} to=${dst.part.id}`,
      )
      return src
    }
    return (src.part as EditorPart).moveGroup(src, dst, direction)
  }

  moveEditor(editor: EditorInput, target: IEditorGroup, source?: IEditorGroup): void {
    const dst = this._resolveGroup(target)
    if (!dst) return
    const src = source ? this._resolveGroup(source) : this._findGroupContaining(editor)
    if (!src) return
    if (src === dst) return
    const actual = src.findEditor(editor)
    if (!actual) return
    const sticky = src.isSticky(actual)
    const index = src.indexOf(actual)
    this._copyViewState(actual, src, dst)
    src.detachEditor(actual)
    try {
      // If the target already holds a same-id editor (e.g. a split clone),
      // `openEditor` migrates its state into that target instance and disposes
      // this one. Cross-part moves therefore keep model/dirty state alive.
      dst.openEditor(actual, { sticky })
    } catch (err) {
      // The detach already happened, so a throwing migration hook would leave
      // the input owned by nobody (and dirty state unreachable). Put it back in
      // the source before surfacing the failure — unless the target did adopt
      // it before a listener threw.
      try {
        if (!dst.contains(actual)) src.openEditor(actual, { index, sticky })
      } catch (restoreErr) {
        this._logger.error(
          `moveEditor rollback failed id=${actual.id} source=${src.id}: ${String(restoreErr)}`,
        )
      }
      throw err
    }
    this._logger.info(
      `moveEditor id=${actual.id} from=part:${src.part.id}/group:${src.id} to=part:${dst.part.id}/group:${dst.id}`,
    )
  }

  copyEditor(editor: EditorInput, target: IEditorGroup, options?: { sticky?: boolean }): void {
    // VSCode parity (issue #99035): a plain copy does NOT travel the sticky
    // flag — split/drag-drop paths that mean to preserve it pass
    // `options.sticky` explicitly (editorGroupView.ts copyForSplit precedent).
    const dst = this._resolveGroup(target)
    if (!dst) return
    dst.openEditor(editor, { sticky: options?.sticky ?? false })
    this._logger.info(`copyEditor id=${editor.id} to=part:${dst.part.id}/group:${dst.id}`)
  }

  setGroupOrientation(orientation: GroupOrientation): void {
    for (const part of this._parts) part.setGroupOrientation(orientation)
    this._logger.debug(`setGroupOrientation orientation=${orientation}`)
  }

  arrangeGroups(arrangement: GroupsArrangement, group?: IEditorGroup): void {
    // No-op for the simplified renderer; the grid layout reflows automatically.
    for (const part of this._parts) part.arrangeGroups(arrangement, group)
  }

  createAuxiliaryPart(options?: { activate?: boolean }): EditorPart {
    const part = this._register(new EditorPart(this._host, { isMain: false, logger: this._logger }))
    this._parts.push(part)
    this._trackPart(part)
    this._globalMru.push(part.activeGroup)
    this._onDidAddPart.fire(part)
    // The initial group is created by the part's constructor, which cannot
    // fire before listeners are attached; announce it now so group trackers
    // (Outline, focus restore, dirty checks) see the new part's group.
    this._onDidAddGroup.fire(part.activeGroup)
    if (options?.activate !== false) {
      this.activatePart(part, { updateOpenTarget: true })
    }
    this._logger.info(`createAuxiliaryPart id=${part.id} activate=${options?.activate !== false}`)
    return part
  }

  removePart(part: IEditorPart | number, options?: { force?: boolean }): boolean {
    const target = this._resolvePart(part)
    if (!target || target.isMain) return false
    if (!options?.force && !target.isEmpty) {
      this._logger.warn(`removePart: refusing non-empty part id=${target.id}`)
      return false
    }
    this._destroyPart(target, options?.force === true)
    return true
  }

  // Persistence --------------------------------------------------------------

  /** Serializes the main part; per-part state is available through `part.toJSON()`. */
  toJSON(): ISerializedEditorGroupsState {
    return this._mainPart.toJSON()
  }

  /**
   * Restore the main part from a workspace snapshot. Auxiliary parts belong to
   * the window layout (coordinated separately) and are torn down here.
   */
  restore(state: ISerializedEditorGroupsState, accessor?: ServicesAccessor): void {
    this._removeAuxiliaryParts()
    if (this._activePart !== this._mainPart) this._setActivePart(this._mainPart, true)
    if (this._openTargetPart !== this._mainPart) {
      this._setOpenTarget(this._mainPart, this._mainPart.activeGroup, false)
    }
    this._mainPart.restore(state, accessor)
    this._rebuildGlobalMru()
  }

  /**
   * Tear down all parts to the main part's single empty seed group. Used when
   * the active workspace changes and there's no persisted state for the new
   * workspace.
   */
  clearAll(): void {
    this._removeAuxiliaryParts()
    if (this._activePart !== this._mainPart) this._setActivePart(this._mainPart, true)
    if (this._openTargetPart !== this._mainPart) {
      this._setOpenTarget(this._mainPart, this._mainPart.activeGroup, false)
    }
    this._mainPart.clearAll()
    this._rebuildGlobalMru()
  }

  // Internals ----------------------------------------------------------------

  private _trackPart(part: EditorPart): void {
    // Registered under the service (not a bare store): on page unload the
    // service is a singleton root, while an unparented store reads as a leak.
    const store = this._register(new DisposableStore())
    const watchGroup = (group: IEditorGroup): void => {
      if (this._groupModelWatchers.has(group)) return
      const sub = group.onDidChangeModel((event) => {
        if (event.kind !== 'active') return
        this._maybeRefreshKeyboardOwnerSnapshot(part, group)
      })
      this._groupModelWatchers.set(group, sub)
      store.add(sub)
    }
    for (const group of part.groups) watchGroup(group)
    store.add(
      part.onDidAddGroup((group) => {
        watchGroup(group)
        this._globalMru.push(group)
        this._onDidAddGroup.fire(group)
      }),
    )
    store.add(
      part.onDidRemoveGroup((group) => {
        this._groupModelWatchers.get(group)?.dispose()
        this._groupModelWatchers.delete(group)
        const idx = this._globalMru.indexOf(group)
        if (idx !== -1) this._globalMru.splice(idx, 1)
        this._onDidRemoveGroup.fire(group)
      }),
    )
    store.add(part.onDidMoveGroup((group) => this._onDidMoveGroup.fire(group)))
    store.add(
      part.onDidActiveGroupChange((group) => {
        this._maybeRefreshKeyboardOwnerSnapshot(part)
        // A part only announces an active-group change after focusing itself,
        // so this is a global active-group change. Still guard: restore/clear
        // may drive a background part directly. The open target is handled by
        // `_host.activateGroup` and is deliberately not touched here.
        if (this._activePart !== part) return
        this._bumpGlobalMru(group)
        this._onDidActiveGroupChange.fire(group)
      }),
    )
    this._partStores.set(part, store)
  }

  private _groupActivationRevision(group: IEditorGroup): number {
    return this._groupActivationRevisions.get(group) ?? 0
  }

  private _bumpGroupActivation(group: IEditorGroup): void {
    this._groupActivationRevisions.set(group, this._groupActivationRevision(group) + 1)
  }

  private _groupActivationWasLatest(group: IEditorGroup): boolean {
    return this._groupActivationActivationIds.get(group) === group.activationId
  }

  private _rememberKeyboardOwnerSnapshot(part: EditorPart, group = part.activeGroup): void {
    this._keyboardOwnerSnapshots.set(part, {
      group,
      activationId: group.activationId,
      groupActivationRevision: this._groupActivationRevision(group),
    })
  }

  private _maybeRefreshKeyboardOwnerSnapshot(part: EditorPart, group?: IEditorGroup): void {
    if (this._keyboardOwnerPart !== part || this._activePart !== part) return
    const activeGroup = part.activeGroup
    if (group !== undefined && group !== activeGroup) return
    this._rememberKeyboardOwnerSnapshot(part, activeGroup)
  }

  private _setOpenTarget(
    part: EditorPart,
    group: IEditorGroup,
    announce: boolean,
    previousGroup?: IEditorGroup,
  ): void {
    const partChanged = this._openTargetPart !== part
    // `EditorPart.activateGroup` writes its own active group before calling us,
    // so the old group must be supplied by the part; reading it back here would
    // always compare the new value against itself.
    const groupChanged =
      previousGroup !== undefined ? previousGroup !== group : this.openTargetGroup !== group
    if (!partChanged && !groupChanged) return
    this._openTargetPart = part
    this._bumpGlobalMru(group)
    if (announce) this._onDidActivateOpenTargetGroup.fire(group)
    this._logger.debug(`openTarget part=${part.id} group=${group.id}`)
  }

  private _setActivePart(
    part: EditorPart,
    fireGroupChange: boolean,
    preserveFocus = false,
    updateOpenTarget = false,
    announceOpenTarget = true,
    writeFocusIntent = true,
  ): boolean {
    const changed = this._activePart !== part
    const group = part.activeGroup
    const openTargetChanged =
      updateOpenTarget && (this._openTargetPart !== part || this.openTargetGroup !== group)
    // Write the focus-preservation intent before announcing anything:
    // EditorGroupView reads it synchronously in the same task. An explicit open
    // routed into another window must not inherit a stale window-activation
    // intent, and vice versa. Keyboard-owner sync decides `writeFocusIntent`:
    // a plain window reacquire writes preserve=true, while an explicit reveal
    // made while the window was in the background keeps its own intent.
    const writesFocusIntent =
      writeFocusIntent && ((changed && fireGroupChange) || openTargetChanged)
    if (writesFocusIntent) {
      group.preserveFocusOnActivation?.(preserveFocus)
    }
    if (changed) {
      this._activePart = part
      this._onDidActivePartChange.fire(part)
    }
    // Must run even when `part` is already active: the probe and
    // `_activateEntry` activate the part before the window service reports it.
    if (updateOpenTarget) this._setOpenTarget(part, group, announceOpenTarget)
    if (changed && fireGroupChange) {
      this._bumpGlobalMru(group)
      this._onDidActiveGroupChange.fire(group)
    }
    if (changed || openTargetChanged) {
      this._logger.debug(
        `activatePart id=${part.id}${writesFocusIntent && preserveFocus ? ' preserveFocus' : ''}${updateOpenTarget ? ' openTarget' : ''}`,
      )
    }
    return changed
  }

  private _destroyPart(part: EditorPart, force: boolean): void {
    if (this._activePart === part) this._setActivePart(this._mainPart, true)
    if (this._openTargetPart === part) {
      // Silent fallback: closing a window must not fire an open-target event
      // that would pull another window forward.
      this._setOpenTarget(this._activePart, this._activePart.activeGroup, false)
    }
    const index = this._parts.indexOf(part)
    if (index === -1) return
    this._parts.splice(index, 1)
    const store = this._partStores.get(part)
    if (store) {
      store.dispose()
      this._partStores.delete(part)
    }
    const groups = [...part.groups]
    for (const group of groups) {
      this._groupModelWatchers.get(group)?.dispose()
      this._groupModelWatchers.delete(group)
      const mruIdx = this._globalMru.indexOf(group)
      if (mruIdx !== -1) this._globalMru.splice(mruIdx, 1)
      this._onDidRemoveGroup.fire(group)
    }
    this._onDidRemovePart.fire(part)
    part.dispose()
    this._logger.info(`removePart id=${part.id} force=${force}`)
  }

  private _removeAuxiliaryParts(): void {
    for (let i = this._parts.length - 1; i >= 0; i--) {
      const part = this._parts[i]!
      if (!part.isMain) this._destroyPart(part, true)
    }
  }

  private _rebuildGlobalMru(): void {
    this._globalMru.length = 0
    for (const part of this._parts) {
      for (const group of part.getGroups(GroupsOrder.MostRecentlyActive)) {
        this._globalMru.push(group)
      }
    }
  }

  private _bumpGlobalMru(group: IEditorGroup): void {
    let idx = this._globalMru.indexOf(group)
    while (idx !== -1) {
      this._globalMru.splice(idx, 1)
      idx = this._globalMru.indexOf(group)
    }
    this._globalMru.unshift(group)
  }

  private _resolvePart(part: IEditorPart | number): EditorPart | undefined {
    if (typeof part === 'number') return this._parts.find((p) => p.id === part)
    return this._parts.includes(part as EditorPart) ? (part as EditorPart) : undefined
  }

  private _resolveGroup(group: IEditorGroup | number): IEditorGroup | undefined {
    if (typeof group === 'number') return this.getGroup(group)
    const part = this._partForGroup(group)
    return part ? part.getGroup(group.id) : undefined
  }

  private _partForGroup(group: IEditorGroup): EditorPart | undefined {
    const candidate = group.part as EditorPart | undefined
    if (candidate && this._parts.includes(candidate)) return candidate
    for (const part of this._parts) {
      if (part.getGroup(group.id) === group) return part
    }
    return undefined
  }

  private _findGroupContaining(editor: EditorInput): IEditorGroup | undefined {
    for (const part of this._parts) {
      for (const group of part.groups) {
        if (group.contains(editor)) return group
      }
    }
    return undefined
  }

  /**
   * View states are keyed by group id, so a move between groups must carry them
   * or the target mounts at the top of the file. When the target already holds a
   * same-id editor, `openEditor` migrates into that instance — the target's own
   * cursor/scroll must win, so skip the copy.
   */
  private _copyViewState(editor: EditorInput, source: IEditorGroup, target: IEditorGroup): void {
    if (target.contains(editor)) return
    const uri = editor.resource?.toString()
    if (uri) EditorViewStateCache.copyGroupEntries(source.id, target.id, uri)
  }

  override dispose(): void {
    for (const store of this._partStores.values()) store.dispose()
    this._partStores.clear()
    for (const part of this._parts) part.dispose()
    this._parts.length = 0
    this._globalMru.length = 0
    super.dispose()
  }
}
