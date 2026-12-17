/*---------------------------------------------------------------------------------------------
 *  AuxiliaryEditorWindowService — lifecycle of auxiliary editor windows.
 *
 *  Each auxiliary window is a same-origin `about:blank` popup owned by this
 *  renderer. It gets its own `IEditorPart` (layout) but shares every DI service,
 *  editor input, Monaco model and the extension host with the main window. This
 *  service drives creation (through the parent-scoped main IPC channel), the
 *  close/migrate transaction, "restore to main window" and workspace restore.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  DisposableStore,
  Emitter,
  type Event,
  EditorInput,
  GroupDirection,
  GroupsOrder,
  IEditorGroupsService,
  IInstantiationService,
  ILoggerService,
  INotificationService,
  Severity,
  createDecorator,
  localize,
  setParentOfDisposable,
  type IEditorGroup,
  type IEditorPart,
  type ILogger,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { cloneEditorInputForSplit } from '../editor/cloneEditorInput.js'
import type { EditorPart } from '../editor/EditorPart.js'
import { EditorViewStateCache } from '../editor/EditorViewStateCache.js'
import type { ISerializedEditorGroupsState } from '../editor/editorGroupsPersistence.js'
import {
  type AuxiliaryWindowBounds,
  type AuxiliaryWindowGeometry,
  IAuxiliaryWindowsService,
} from '../../../shared/ipc/auxiliaryWindowService.js'
import { AUXILIARY_WINDOW_MARKER_KEY } from '../../../shared/ipc/auxiliaryWindowService.js'
import { ensureAuxiliaryRoot, mirrorDocumentChrome } from './mirrorDocumentChrome.js'
import { registerMonacoWindow } from './monacoWindowRegistration.js'
import { IWorkbenchWindowService, type IWorkbenchWindow } from './workbenchWindowService.js'
import { IWindowFocusService } from './windowFocusService.js'

/** Window pre-paint color: the theme's title bar background (main draws it too). */
function readTitleBarBackground(doc: Document): string | undefined {
  const view = doc.defaultView
  if (!view) return undefined
  const value = view
    .getComputedStyle(doc.documentElement)
    .getPropertyValue('--vscode-titleBar-activeBackground')
    .trim()
  return value.length > 0 ? value : undefined
}

export interface IAuxiliaryEditorWindow {
  readonly token: string
  readonly part: IEditorPart
  readonly window: IWorkbenchWindow
  readonly explicitEmpty: boolean
}

export interface CreateAuxiliaryEditorWindowOptions {
  /** Activate the new window immediately (default true). */
  readonly activate?: boolean
  /** Keep an empty window open until the user closes it. */
  readonly explicitEmpty?: boolean
  readonly geometry?: AuxiliaryWindowGeometry
  /** Initial placement (drag-out); clamped by the main process. */
  readonly bounds?: AuxiliaryWindowBounds
  /** Maximized on a different display when one exists (see the wire contract). */
  readonly preferOtherDisplayMaximized?: boolean
  readonly title?: string
  /** Pre-created part (workspace restore creates + hydrates it first). */
  readonly part?: EditorPart
}

export type OpenEditorInNewWindowMode = 'open' | 'move' | 'copy'

export type EditorWindowTransferMode = 'move' | 'copy'

export interface EditorWindowTransferOptions {
  /** Defaults to 'move'. */
  readonly mode?: EditorWindowTransferMode
}

export interface OpenEditorInNewWindowOptions {
  /** Defaults to 'open'. `move`/`copy` require `source`. */
  readonly mode?: OpenEditorInNewWindowMode
  /** The group currently holding `editor`; required for `move`/`copy`. */
  readonly source?: IEditorGroup
  /** Pin the opened editor (only used by `open`; default true). */
  readonly pinned?: boolean
  /** Initial placement (drag-out); clamped by the main process. */
  readonly bounds?: AuxiliaryWindowBounds
  readonly preferOtherDisplayMaximized?: boolean
  /** Activate/focus the new window (default true). */
  readonly activate?: boolean
  /**
   * Reuse a live auxiliary window instead of always creating one, for the
   * Alt+click / Alt+Enter gestures (default false: drag-out, restore and
   * explicit "new window" keep creating). When true: an editor already open in
   * an auxiliary window is focused there; otherwise the most recently focused
   * auxiliary window receives the editor as a new tab; only with none open is a
   * window created. `bounds`/`preferOtherDisplayMaximized` apply to creation.
   */
  readonly reuseExisting?: boolean
}

export type OpenEditorInNewWindowResult =
  | {
      readonly ok: true
      readonly window: IAuxiliaryEditorWindow
      /** The instance in the target group (the clone for `copy`). */
      readonly editor: EditorInput
      /** The group that received the editor (reuse may not target `activeGroup`). */
      readonly group?: IEditorGroup
    }
  | { readonly ok: false; readonly reason: 'uncopyable' | 'error' }

export interface AuxiliaryEditorWindowCreateResult {
  readonly window: IAuxiliaryEditorWindow | undefined
  readonly reason?: 'blocked' | 'uncopyable' | 'error'
  readonly uncopyable?: readonly string[]
}

export interface ISerializedAuxiliaryEditorWindow {
  readonly geometry?: AuxiliaryWindowGeometry
  readonly state: ISerializedEditorGroupsState
  readonly explicitEmpty?: boolean
}

export interface ISerializedAuxiliaryWindowsState {
  readonly windows: readonly ISerializedAuxiliaryEditorWindow[]
  /** Index of the window that was focused, if any. */
  readonly activeIndex?: number
}

export interface IAuxiliaryEditorWindowService {
  readonly _serviceBrand: undefined

  readonly windows: readonly IAuxiliaryEditorWindow[]
  /** Geometry/focus/add/remove changed — persists the window snapshot. */
  readonly onDidChangeWindows: Event<void>

  createEmptyWindow(
    options?: CreateAuxiliaryEditorWindowOptions,
  ): Promise<AuxiliaryEditorWindowCreateResult>
  /**
   * Open `editor` in a new auxiliary window, or move/copy an already-open editor
   * into it. Sharing one EditorInput instance across groups is unsafe, so `open`
   * refuses an input that is still open elsewhere; callers pick `move`/`copy` for
   * that case. The refusal is by instance, not by id: a fresh/clone input that
   * merely shares an open editor's id is exactly what `open` is for. On failure
   * an `open` input is left untouched (the caller may fall back and owns
   * disposal). With `reuseExisting: true` (Alt+click / Alt+Enter), a live
   * auxiliary window is reused instead: one already showing the editor is
   * focused, otherwise the most recently focused one gets a new tab.
   */
  openEditorInNewWindow(
    editor: EditorInput,
    options?: OpenEditorInNewWindowOptions,
  ): Promise<OpenEditorInNewWindowResult>
  moveEditorToNewWindow(
    editor: EditorInput,
    source: IEditorGroup,
    bounds?: AuxiliaryWindowBounds,
  ): Promise<boolean>
  copyEditorToNewWindow(
    editor: EditorInput,
    source: IEditorGroup,
    bounds?: AuxiliaryWindowBounds,
  ): Promise<boolean>
  moveGroupToNewWindow(group: IEditorGroup): Promise<boolean>
  copyGroupToNewWindow(group: IEditorGroup): Promise<boolean>
  /**
   * Move one editor from an auxiliary window back into the main part. Returns
   * whether the editor is now in the main part; a main-window source, a stale
   * source or a rejected move returns false without side effects.
   */
  moveEditorToMainWindow(editor: EditorInput, source: IEditorGroup): boolean
  /**
   * Move every editor of an auxiliary-window group into the main part's
   * migration target group. Returns whether the whole group moved.
   */
  moveGroupToMainWindow(group: IEditorGroup): boolean

  /**
   * Move/copy one editor into an already-open workbench window (`target` may be
   * the main window). Synchronous: no window is created, so there is no
   * mid-operation race. The destination is never closed on failure. Returns
   * whether the editor (the clone for copy) is now in the destination group.
   */
  openEditorInWindow(
    editor: EditorInput,
    source: IEditorGroup,
    target: IWorkbenchWindow,
    options?: EditorWindowTransferOptions,
  ): boolean

  /**
   * Move/copy every editor of `group` into an already-open workbench window.
   * Preserves order, sticky state and the active editor; copy is all-or-nothing
   * for editors that cannot be cloned.
   */
  openGroupInWindow(
    group: IEditorGroup,
    target: IWorkbenchWindow,
    options?: EditorWindowTransferOptions,
  ): boolean

  requestClose(window: IAuxiliaryEditorWindow): Promise<void>
  closeWindow(window: IAuxiliaryEditorWindow): Promise<boolean>
  zoomIn(window: IAuxiliaryEditorWindow): Promise<void>
  zoomOut(window: IAuxiliaryEditorWindow): Promise<void>
  resetZoom(window: IAuxiliaryEditorWindow): Promise<void>

  restoreAllToMainWindow(): void
  /** Drop every window without migrating editors (workspace scope swap). */
  discardAllWindows(): void

  serialize(): ISerializedAuxiliaryWindowsState
  /**
   * Recreate auxiliary windows from a snapshot. Returns the editor instances
   * materialized from the snapshot (also those salvaged after a failed window
   * creation) so the caller can tell them apart from user-opened editors.
   */
  restore(
    state: ISerializedAuxiliaryWindowsState | undefined,
    accessor: ServicesAccessor,
  ): Promise<readonly EditorInput[]>

  getWindowForToken(token: string): IAuxiliaryEditorWindow | undefined
}

export const IAuxiliaryEditorWindowService = createDecorator<IAuxiliaryEditorWindowService>(
  'auxiliaryEditorWindowService',
)

interface WindowEntry {
  readonly token: string
  readonly part: EditorPart
  readonly window: IWorkbenchWindow
  readonly document: Document
  readonly disposables: DisposableStore
  explicitEmpty: boolean
  closing: boolean
  geometry: AuxiliaryWindowGeometry | undefined
}

const EMPTY_STATE: ISerializedAuxiliaryWindowsState = { windows: [] }

function waitForAuxiliaryMarker(child: Window, timeoutMs = 5000): Promise<boolean> {
  const read = (): unknown =>
    (child as Window & { [AUXILIARY_WINDOW_MARKER_KEY]?: unknown })[AUXILIARY_WINDOW_MARKER_KEY]
  const isMarked = (): boolean => {
    const value = read()
    // The dedicated preload exposes an object ({ marker: true }) through
    // contextBridge; contextBridge may also collapse a bare `true` in future.
    return (
      value === true ||
      (typeof value === 'object' &&
        value !== null &&
        (value as { marker?: unknown }).marker === true)
    )
  }
  if (isMarked()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const poll = (): void => {
      if (isMarked()) {
        resolve(true)
        return
      }
      if (Date.now() >= deadline || child.closed) {
        resolve(false)
        return
      }
      setTimeout(poll, 10)
    }
    setTimeout(poll, 0)
  })
}

export class AuxiliaryEditorWindowService
  extends Disposable
  implements IAuxiliaryEditorWindowService
{
  declare readonly _serviceBrand: undefined

  private readonly _entries: WindowEntry[] = []
  private readonly _focusMru: WindowEntry[] = []
  private readonly _onDidChangeWindows = this._register(new Emitter<void>())
  readonly onDidChangeWindows: Event<void> = this._onDidChangeWindows.event
  private readonly _logger: ILogger
  private _restoring = false

  constructor(
    @IEditorGroupsService private readonly _groups: IEditorGroupsService,
    @IWorkbenchWindowService private readonly _workbenchWindows: IWorkbenchWindowService,
    @IAuxiliaryWindowsService private readonly _aux: IAuxiliaryWindowsService,
    @IWindowFocusService private readonly _windowFocus: IWindowFocusService,
    @IInstantiationService private readonly _instantiation: IInstantiationService,
    @INotificationService private readonly _notifications: INotificationService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    super()
    this._logger = loggerService.createLogger({
      id: 'auxiliaryEditorWindow',
      name: 'Auxiliary Editor Windows',
    })

    this._register(
      this._aux.onDidChangeWindowState((state) => {
        const entry = this.getEntry(state.token)
        if (!entry) return
        entry.geometry = state.geometry
        this._onDidChangeWindows.fire()
        // Native focus reported by main is authoritative ownership evidence even
        // when the renderer never receives a DOM focus event (offscreen/E2E
        // windows). Route it through the same keyboard-owner path as input.
        if (state.isFocused) this._workbenchWindows.noteKeyboardOwner(entry.window.document)
      }),
    )
    this._register(
      this._aux.onDidRequestClose(({ token }) => {
        const entry = this.getEntry(token)
        if (!entry) return
        void this.closeWindow(entry)
      }),
    )
    this._register(
      this._aux.onDidCloseWindow(({ token }) => {
        void this._handleExternalClose(token)
      }),
    )
    this._register(
      // Input in a window always retargets commands there, even when another
      // command had just activated a part in a different window without
      // receiving the keyboard.
      this._workbenchWindows.onDidAcquireKeyboard((window) => {
        const entry = this._entryForWindow(window)
        if (entry) this._rememberFocusedEntry(entry)
        this._groups.setKeyboardOwnerPart(window.part, {
          updateOpenTarget: !window.isMain,
        })
      }),
    )
    this._register(
      this._workbenchWindows.onDidChangeActiveWindow((window) => {
        // Window focus moves the command/context-key target (activePart) for
        // every window. The open target only follows editor surfaces: an
        // auxiliary window is entirely an editor surface, while the main window
        // also hosts the sidebar/panel — `EditorArea` retargets opens itself
        // (VSCode parity: main chrome keeps opens in the last-used editor
        // window).
        const entry = this._entryForWindow(window)
        if (entry) this._rememberFocusedEntry(entry)
        this._groups.setKeyboardOwnerPart(window.part, {
          updateOpenTarget: !window.isMain,
        })
      }),
    )
    this._register(
      this._workbenchWindows.onDidRemoveWindow((window) => {
        // A salvage close can keep the part alive after its window is gone; the
        // open target must never be a part without a window, and neither must
        // the command target. Fall back independently: only a removed command
        // target moves focus, and either fallback stays silent so closing a
        // background window never pulls another one forward.
        const partGone = this._groups.activePart === window.part
        const openTargetGone = this._groups.openTargetPart === window.part
        if (!partGone && !openTargetGone) return
        const fallback = partGone ? this._groups.mainPart : this._groups.activePart
        this._groups.activatePart(fallback, {
          preserveFocus: true,
          updateOpenTarget: openTargetGone,
          ...(openTargetGone ? { silentOpenTarget: true } : {}),
        })
      }),
    )
  }

  get windows(): readonly IAuxiliaryEditorWindow[] {
    return this._entries.map((entry) => this._toPublic(entry))
  }

  getWindowForToken(token: string): IAuxiliaryEditorWindow | undefined {
    const entry = this.getEntry(token)
    return entry ? this._toPublic(entry) : undefined
  }

  async createEmptyWindow(
    options: CreateAuxiliaryEditorWindowOptions = {},
  ): Promise<AuxiliaryEditorWindowCreateResult> {
    const entry = await this._createWindow(options)
    return entry ? { window: this._toPublic(entry) } : { window: undefined, reason: 'error' }
  }

  async openEditorInNewWindow(
    editor: EditorInput,
    options: OpenEditorInNewWindowOptions = {},
  ): Promise<OpenEditorInNewWindowResult> {
    const mode = options.mode ?? 'open'
    const source = options.source
    if (mode === 'open') {
      // Two groups must not share one input instance: closing one would dispose
      // the other's tab. Callers pick move/copy when the editor is already open.
      // Identity must be the instance itself — `contains`/`matches` compare ids,
      // and a fresh/clone instance that only shares an open editor's id (e.g. a
      // rebuilt FileEditorInput for a `path:line` link) is a legitimate `open`.
      if (this._findGroupContaining(editor)) {
        this._logger.warn(`open in new window refused: editor already open id=${editor.id}`)
        return { ok: false, reason: 'error' }
      }
    } else if (!source || !this._isMoveSourceValid(editor, source)) {
      return { ok: false, reason: 'error' }
    }

    if (options.reuseExisting === true) {
      const hit = this._findAuxiliaryWindowShowing(editor)
      if (hit) return this._focusAuxiliaryWindowShowing(hit, editor, options)
      const reusable = this._reusableEntry()
      if (reusable) return this._openInReusedEntry(reusable, editor, mode, source, options)
    }

    const sticky = mode === 'copy' && source ? source.isSticky(editor) : false
    let clone: EditorInput | undefined
    if (mode === 'copy') {
      clone = this._cloneForCopy(editor)
      if (!clone) {
        this._notifyUncopyable([editor.label])
        return { ok: false, reason: 'uncopyable' }
      }
    }

    const entry = await this._createWindow({
      activate: options.activate !== false,
      explicitEmpty: true,
      ...(options.bounds ? { bounds: options.bounds } : {}),
      ...(options.preferOtherDisplayMaximized === true
        ? { preferOtherDisplayMaximized: true }
        : {}),
    })
    if (!entry) {
      clone?.dispose()
      return { ok: false, reason: 'error' }
    }

    const target = entry.part.activeGroup
    try {
      if (mode === 'copy') {
        if (!source || !this._isMoveSourceValid(editor, source) || !this._isEntryOpen(entry)) {
          clone?.dispose()
          await this._discardFailedTarget(entry)
          return { ok: false, reason: 'error' }
        }
        this._copyViewState(editor, source, target)
        this._groups.copyEditor(clone!, target, { sticky })
        entry.explicitEmpty = false
        return { ok: true, window: this._toPublic(entry), editor: clone!, group: target }
      }
      if (mode === 'move') {
        if (!source || !this._isMoveSourceValid(editor, source) || !this._isEntryOpen(entry)) {
          await this._discardFailedTarget(entry)
          return { ok: false, reason: 'error' }
        }
        this._copyViewState(editor, source, target)
        this._moveEditorOrThrow(editor, target, source)
        entry.explicitEmpty = false
        return { ok: true, window: this._toPublic(entry), editor, group: target }
      }
      if (!this._isEntryOpen(entry) || editor.isDisposed) {
        await this._discardFailedTarget(entry)
        return { ok: false, reason: 'error' }
      }
      target.openEditor(editor, { activate: true, pinned: options.pinned !== false })
      entry.explicitEmpty = false
      return { ok: true, window: this._toPublic(entry), editor, group: target }
    } catch (err) {
      this._logger.warn(`${mode} editor in new window failed: ${String(err)}`)
      // A clone that never landed is owned by this call; a moved/opened input
      // stays reachable or belongs to the caller.
      if (clone && !this._groups.groups.some((group) => group.contains(clone))) clone.dispose()
      await this._discardFailedTarget(entry)
      return { ok: false, reason: 'error' }
    }
  }

  async moveEditorToNewWindow(
    editor: EditorInput,
    source: IEditorGroup,
    bounds?: AuxiliaryWindowBounds,
  ): Promise<boolean> {
    const result = await this.openEditorInNewWindow(editor, {
      mode: 'move',
      source,
      ...(bounds ? { bounds } : {}),
    })
    return result.ok
  }

  async copyEditorToNewWindow(
    editor: EditorInput,
    source: IEditorGroup,
    bounds?: AuxiliaryWindowBounds,
  ): Promise<boolean> {
    const result = await this.openEditorInNewWindow(editor, {
      mode: 'copy',
      source,
      ...(bounds ? { bounds } : {}),
    })
    return result.ok
  }

  async moveGroupToNewWindow(group: IEditorGroup): Promise<boolean> {
    const snapshot = this._snapshotGroup(group)
    const entry = await this._createWindow({ activate: true, explicitEmpty: true })
    if (!entry) return false
    if (!this._isGroupLive(group) || !this._isEntryOpen(entry)) {
      await this._discardFailedTarget(entry)
      return false
    }
    const target = entry.part.activeGroup
    try {
      for (const editor of snapshot.editors) {
        // The source group may have lost an editor while the window opened.
        if (editor.isDisposed || group.findEditor(editor) !== editor) continue
        this._copyViewState(editor, group, target)
        this._moveEditorOrThrow(editor, target, group)
        this._restoreSticky(target, editor, snapshot.sticky.has(editor))
      }
      if (snapshot.active && target.contains(snapshot.active)) target.setActive(snapshot.active)
      if (snapshot.locked && target.count > 0) target.lock(true)
      // The source group was the thing being moved; drop it once empty so the
      // main window does not keep a blank split (VSCode moves the group itself).
      if (group.count === 0 && group.part.groups.length > 1) {
        this._groups.removeGroup(group)
      }
      entry.explicitEmpty = false
      return true
    } catch (err) {
      this._logger.warn(`move group failed: ${String(err)}`)
      // Keep whatever landed; only an empty window is closed.
      await this._discardFailedTarget(entry)
      return false
    }
  }

  async copyGroupToNewWindow(group: IEditorGroup): Promise<boolean> {
    // Snapshot everything before the await: the live group may be mutated or
    // torn down while the native window is being created.
    const snapshot = this._snapshotGroup(group)
    const clones: EditorInput[] = []
    const uncopyable: string[] = []
    for (const editor of snapshot.editors) {
      const clone = this._instantiation.invokeFunction((accessor) =>
        cloneEditorInputForSplit(editor, accessor),
      )
      if (clone) clones.push(clone)
      else uncopyable.push(editor.label)
    }
    if (uncopyable.length > 0) {
      for (const clone of clones) clone.dispose()
      this._notifyUncopyable(uncopyable)
      return false
    }
    const entry = await this._createWindow({ activate: true, explicitEmpty: true })
    if (!entry) {
      for (const clone of clones) clone.dispose()
      return false
    }
    if (!this._isGroupLive(group) || !this._isEntryOpen(entry)) {
      for (const clone of clones) clone.dispose()
      await this._discardFailedTarget(entry)
      return false
    }
    const target = entry.part.activeGroup
    try {
      for (let i = 0; i < clones.length; i++) {
        const source = snapshot.editors[i]
        if (source) this._copyViewState(source, group, target)
        this._groups.copyEditor(clones[i]!, target, {
          sticky: source ? snapshot.sticky.has(source) : false,
        })
      }
      const activeIndex = snapshot.active ? snapshot.editors.indexOf(snapshot.active) : -1
      if (activeIndex >= 0 && clones[activeIndex]) target.setActive(clones[activeIndex]!)
      if (snapshot.locked && target.count > 0) target.lock(true)
      entry.explicitEmpty = false
      return true
    } catch (err) {
      this._logger.warn(`copy group failed: ${String(err)}`)
      // Any clone that never landed in a group is still owned by this call.
      for (const clone of clones) {
        if (!this._groups.groups.some((candidate) => candidate.contains(clone))) {
          clone.dispose()
        }
      }
      await this._discardFailedTarget(entry)
      return false
    }
  }

  moveEditorToMainWindow(editor: EditorInput, source: IEditorGroup): boolean {
    if (source.part.isMain || !this._isMoveSourceValid(editor, source)) return false
    const target = this._mainTargetGroup()
    try {
      this._copyViewState(editor, source, target)
      this._moveEditorOrThrow(editor, target, source)
    } catch (err) {
      this._logger.warn(`move editor to main window failed: ${String(err)}`)
      return false
    }
    this._activateMainWindowAfterMove(target)
    return true
  }

  moveGroupToMainWindow(group: IEditorGroup): boolean {
    if (group.part.isMain || !this._isGroupLive(group)) return false
    const snapshot = this._snapshotGroup(group)
    if (snapshot.editors.length === 0) return false
    const target = this._mainTargetGroup()
    try {
      for (const editor of snapshot.editors) {
        if (editor.isDisposed || group.findEditor(editor) !== editor) continue
        this._copyViewState(editor, group, target)
        this._moveEditorOrThrow(editor, target, group)
        this._restoreSticky(target, editor, snapshot.sticky.has(editor))
      }
      if (snapshot.active && target.contains(snapshot.active)) target.setActive(snapshot.active)
    } catch (err) {
      this._logger.warn(`move group to main window failed: ${String(err)}`)
      return false
    }
    // Drop the emptied split; the last group of a part stays for `_watchEmpty`
    // to close the window. The target group's lock state belongs to the main
    // window and is deliberately not inherited from the source group.
    if (group.count === 0 && group.part.groups.length > 1) {
      this._groups.removeGroup(group)
    }
    this._activateMainWindowAfterMove(target)
    return true
  }

  openEditorInWindow(
    editor: EditorInput,
    source: IEditorGroup,
    target: IWorkbenchWindow,
    options: EditorWindowTransferOptions = {},
  ): boolean {
    const mode = options.mode ?? 'move'
    if (target.part === source.part) return false
    if (!this._isMoveSourceValid(editor, source)) return false
    // Main-window move keeps its dedicated migration semantics (MRU target
    // group, main-window activation); copy to main is new and uses the generic
    // copy path below.
    if (mode === 'move' && target.isMain) return this.moveEditorToMainWindow(editor, source)

    const targetGroup = this._targetGroupForWindow(target)
    if (!targetGroup) return false

    if (mode === 'copy') {
      const sticky = source.isSticky(editor)
      const clone = this._cloneForCopy(editor)
      if (!clone) {
        this._notifyUncopyable([editor.label])
        return false
      }
      try {
        this._copyViewState(editor, source, targetGroup)
        this._groups.copyEditor(clone, targetGroup, { sticky })
      } catch (err) {
        this._logger.warn(`copy editor into window failed: ${String(err)}`)
        if (!this._groups.groups.some((group) => group.contains(clone))) clone.dispose()
        return false
      }
      this._activateWindowAfterMove(target, targetGroup, clone)
      return true
    }

    try {
      this._copyViewState(editor, source, targetGroup)
      this._moveEditorOrThrow(editor, targetGroup, source)
    } catch (err) {
      this._logger.warn(`move editor into window failed: ${String(err)}`)
      return false
    }
    this._activateWindowAfterMove(target, targetGroup, editor)
    return true
  }

  openGroupInWindow(
    group: IEditorGroup,
    target: IWorkbenchWindow,
    options: EditorWindowTransferOptions = {},
  ): boolean {
    const mode = options.mode ?? 'move'
    if (target.part === group.part) return false
    if (!this._isGroupLive(group)) return false
    const snapshot = this._snapshotGroup(group)
    if (snapshot.editors.length === 0) return false
    if (mode === 'move' && target.isMain) return this.moveGroupToMainWindow(group)

    const targetGroup = this._targetGroupForWindow(target)
    if (!targetGroup) return false

    if (mode === 'copy') {
      // Clone everything before touching the destination: a partially copied
      // group would be worse than no copy at all.
      const clones: EditorInput[] = []
      const uncopyable: string[] = []
      for (const editor of snapshot.editors) {
        const clone = this._cloneForCopy(editor)
        if (clone) clones.push(clone)
        else uncopyable.push(editor.label)
      }
      if (uncopyable.length > 0) {
        for (const clone of clones) clone.dispose()
        this._notifyUncopyable(uncopyable)
        return false
      }
      try {
        for (let i = 0; i < clones.length; i++) {
          const source = snapshot.editors[i]!
          this._copyViewState(source, group, targetGroup)
          this._groups.copyEditor(clones[i]!, targetGroup, {
            sticky: snapshot.sticky.has(source),
          })
        }
        const activeIndex = snapshot.active ? snapshot.editors.indexOf(snapshot.active) : -1
        const activeClone = activeIndex >= 0 ? clones[activeIndex] : undefined
        if (activeClone) targetGroup.setActive(activeClone)
      } catch (err) {
        this._logger.warn(`copy group into window failed: ${String(err)}`)
        for (const clone of clones) {
          if (!this._groups.groups.some((candidate) => candidate.contains(clone))) {
            clone.dispose()
          }
        }
        return false
      }
      this._activateWindowAfterMove(target, targetGroup)
      return true
    }

    try {
      for (const editor of snapshot.editors) {
        if (editor.isDisposed || group.findEditor(editor) !== editor) continue
        this._copyViewState(editor, group, targetGroup)
        this._moveEditorOrThrow(editor, targetGroup, group)
        this._restoreSticky(targetGroup, editor, snapshot.sticky.has(editor))
      }
      if (snapshot.active && targetGroup.contains(snapshot.active)) {
        targetGroup.setActive(snapshot.active)
      }
    } catch (err) {
      this._logger.warn(`move group into window failed: ${String(err)}`)
      return false
    }
    // Same cleanup as moveGroupToMainWindow: drop an emptied split, never the
    // last group (that one lets `_watchEmpty` close the window).
    if (group.count === 0 && group.part.groups.length > 1) {
      this._groups.removeGroup(group)
    }
    this._activateWindowAfterMove(target, targetGroup)
    return true
  }

  async requestClose(window: IAuxiliaryEditorWindow): Promise<void> {
    await this._aux.requestClose(window.token)
  }

  async zoomIn(window: IAuxiliaryEditorWindow): Promise<void> {
    await this._aux.zoomIn(window.token)
  }

  async zoomOut(window: IAuxiliaryEditorWindow): Promise<void> {
    await this._aux.zoomOut(window.token)
  }

  async resetZoom(window: IAuxiliaryEditorWindow): Promise<void> {
    await this._aux.resetZoom(window.token)
  }

  /**
   * Close an auxiliary window the way VSCode does: clean editors are closed,
   * protected (dirty / custom-confirm) editors are migrated to the main window.
   * Returns false when the preflight cannot place a protected editor (veto).
   */
  async closeWindow(window: IAuxiliaryEditorWindow): Promise<boolean> {
    const entry = this.getEntry(window.token)
    if (!entry || entry.closing) return false
    entry.closing = true
    try {
      const groups = entry.part.groups
      const protectedEditors: Array<{ editor: EditorInput; group: IEditorGroup }> = []
      for (const group of groups) {
        for (const editor of group.editors) {
          if (editor.isDirty || editor.confirmClose !== undefined) {
            protectedEditors.push({ editor, group })
          }
        }
      }

      const target = protectedEditors.length > 0 ? this._mainTargetGroup() : undefined
      if (protectedEditors.length > 0 && !target) {
        this._logger.warn(`close vetoed: no unlocked main group for part=${entry.part.id}`)
        entry.closing = false
        return false
      }

      for (const { editor, group } of protectedEditors) {
        // A no-op move here would let the loop below close a dirty tab as
        // "clean". Verify the editor actually left the auxiliary group and
        // landed in the main target (same-id migration still counts).
        this._copyViewState(editor, group, target!)
        this._moveEditorOrThrow(editor, target!, group)
      }
      // Everything left is clean (or was just migrated). Close without prompts.
      for (const group of groups) {
        for (const editor of [...group.editors]) {
          group.closeEditor(editor)
        }
      }

      this._teardownEntry(entry)
      await this._aux.finalizeClose(entry.token)
      this._logger.info(`closed part=${entry.part.id}`)
      return true
    } catch (err) {
      this._logger.warn(`close failed part=${entry.part.id}: ${String(err)}`)
      entry.closing = false
      return false
    }
  }

  discardAllWindows(): void {
    for (const entry of [...this._entries]) {
      this._teardownEntry(entry)
      void this._aux.finalizeClose(entry.token).catch(() => undefined)
    }
    this._discardOrphanParts()
  }

  /**
   * Product behavior (not VSCode's global merge): fold every editor from every
   * auxiliary part into the main part's active group, then close the auxiliary
   * windows. `IMainEditorPart.mergeAllGroups` in VSCode only merges the active
   * part's own groups, so this command deliberately spans parts while leaving
   * the main window's existing layout untouched.
   */
  restoreAllToMainWindow(): void {
    const target = this._groups.mainPart.activeGroup
    for (const entry of [...this._entries]) {
      const complete = this._salvagePart(entry.part, target)
      if (!complete) {
        // Keep the window (and its remaining editors) visible rather than
        // hiding a part that still owns documents.
        this._logger.error(
          `restore all: part ${entry.part.id} still holds editors; leaving token=${entry.token} open`,
        )
        continue
      }
      this._teardownEntry(entry)
      void this._aux.finalizeClose(entry.token)
    }
    // Parts whose window creation/teardown failed have no entry but can still
    // own editors (and are serialized as orphans). Retry them on every restore;
    // a still-failing part is kept, never force-destroyed.
    for (const part of this._auxPartsWithoutWindow()) {
      if (!this._salvagePart(part, target)) continue
      this._groups.removePart(part, { force: true })
    }
    this._groups.activatePart(this._groups.mainPart, {
      preserveFocus: true,
      updateOpenTarget: true,
    })
    this._windowFocus.focusMainWindow()
    // Restoring is an explicit reveal of the salvaged editors, not a mere
    // window activation: clear the intent so the active one receives focus
    // instead of waiting for an Esc (same invariant as `_activateWindowAfterMove`).
    target.preserveFocusOnActivation?.(false)
  }

  serialize(): ISerializedAuxiliaryWindowsState {
    const windows: ISerializedAuxiliaryEditorWindow[] = this._entries.map((entry) => ({
      ...(entry.geometry ? { geometry: entry.geometry } : {}),
      state: entry.part.toJSON(),
      ...(entry.explicitEmpty ? { explicitEmpty: true } : {}),
    }))
    // A part kept after a failed migration has no window entry; persist it too
    // or a reload loses the editors it was kept for.
    for (const part of this._auxPartsWithoutWindow()) {
      if (!part.isEmpty) windows.push({ state: part.toJSON() })
    }
    if (windows.length === 0) return EMPTY_STATE
    const activeIndex = this._entries.findIndex((entry) => entry.window === this._activeWindow())
    return {
      windows,
      ...(activeIndex >= 0 ? { activeIndex } : {}),
    }
  }

  async restore(
    state: ISerializedAuxiliaryWindowsState | undefined,
    accessor: ServicesAccessor,
  ): Promise<readonly EditorInput[]> {
    if (!state || state.windows.length === 0) return []
    const restoredEditors: EditorInput[] = []
    const collectEditors = (part: EditorPart): void => {
      for (const group of part.groups) restoredEditors.push(...group.editors)
    }
    this._restoring = true
    let activeEntry: WindowEntry | undefined
    try {
      for (let i = 0; i < state.windows.length; i++) {
        const saved = state.windows[i]!
        // Hydrate into a detached part first: if the native window cannot be
        // created, its editors can still be moved into the main window instead
        // of being lost with the failed window.
        const part = this._groups.createAuxiliaryPart({ activate: false }) as EditorPart
        try {
          part.restore(saved.state, accessor)
          collectEditors(part)
        } catch (err) {
          // Collect before salvaging: the instances move out of `part`.
          collectEditors(part)
          this._logger.warn(`restore: part state failed for window ${i}: ${String(err)}`)
          this._salvageFailedPart(part)
          continue
        }
        const entry = await this._createWindow({
          activate: false,
          explicitEmpty: saved.explicitEmpty === true,
          ...(saved.geometry ? { geometry: saved.geometry } : {}),
          part,
        })
        if (!entry) {
          this._logger.warn(`restore: window ${i} failed; salvaging editors to main`)
          this._salvageFailedPart(part)
          continue
        }
        if (i === state.activeIndex) activeEntry = entry
      }
      if (activeEntry) this._restoreActiveEntry(activeEntry)
    } finally {
      this._restoring = false
    }
    return restoredEditors
  }

  // Internals -----------------------------------------------------------------

  private _toPublic(entry: WindowEntry): IAuxiliaryEditorWindow {
    return {
      token: entry.token,
      part: entry.part,
      window: entry.window,
      explicitEmpty: entry.explicitEmpty,
    }
  }

  private getEntry(token: string): WindowEntry | undefined {
    return this._entries.find((entry) => entry.token === token)
  }

  private _entryForWindow(window: IWorkbenchWindow): WindowEntry | undefined {
    return window.token === undefined ? undefined : this.getEntry(window.token)
  }

  private _rememberFocusedEntry(entry: WindowEntry): void {
    const index = this._focusMru.indexOf(entry)
    if (index !== -1) this._focusMru.splice(index, 1)
    this._focusMru.unshift(entry)
  }

  private _forgetEntry(entry: WindowEntry): void {
    const index = this._focusMru.indexOf(entry)
    if (index !== -1) this._focusMru.splice(index, 1)
  }

  /**
   * Live auxiliary windows by focus recency. Focus history survives returning
   * to the main window (unlike `WorkbenchWindowService.activeWindow`); windows
   * with no recorded focus fall back to newest-created first.
   */
  private _entriesByFocusRecency(): WindowEntry[] {
    const ordered = this._focusMru.filter((entry) => this._isEntryOpen(entry))
    const seen = new Set(ordered)
    for (let i = this._entries.length - 1; i >= 0; i--) {
      const entry = this._entries[i]
      if (!entry || seen.has(entry) || !this._isEntryOpen(entry)) continue
      ordered.push(entry)
    }
    const active = this._workbenchWindows.activeWindow
    const activeEntry = active.token === undefined ? undefined : this.getEntry(active.token)
    const activeIndex = activeEntry ? ordered.indexOf(activeEntry) : -1
    if (activeEntry && activeIndex > 0) {
      ordered.splice(activeIndex, 1)
      ordered.unshift(activeEntry)
    }
    return ordered
  }

  private _reusableEntry(): WindowEntry | undefined {
    return this._entriesByFocusRecency()[0]
  }

  private _isPartLive(part: EditorPart): boolean {
    return this._groups.parts.includes(part)
  }

  /**
   * Auxiliary parts that currently have no window entry: restored/failed parts
   * kept for their editors (and parts whose window is still being created).
   */
  private _auxPartsWithoutWindow(): EditorPart[] {
    const owned = new Set<IEditorPart>(this._entries.map((entry) => entry.part))
    return this._groups.parts.filter(
      (part): part is EditorPart => part !== this._groups.mainPart && !owned.has(part),
    )
  }

  /**
   * Salvage a part whose window is gone. A part that still holds editors after
   * both attempts is kept (and therefore serialized); it is never force
   * destroyed, since that would drop its documents.
   */
  private _salvageFailedPart(part: EditorPart): void {
    // The workspace scope may have cleared the part while its window was being
    // prepared; its editors are outgoing and must not be pulled into the new
    // scope.
    if (!this._isPartLive(part)) return
    if (!this._salvagePart(part)) {
      this._logger.error(`part ${part.id} still holds editors; keeping it reachable`)
      return
    }
    this._groups.removePart(part, { force: true })
  }

  private _discardOrphanParts(): void {
    for (const part of this._auxPartsWithoutWindow()) {
      this._groups.removePart(part, { force: true })
    }
  }

  private _activeWindow(): IWorkbenchWindow | undefined {
    return this._workbenchWindows.activeWindow
  }

  /**
   * Preselect a freshly created window as the command/open target while its
   * native focus request is in flight. Ownership still changes only on native
   * confirmation; input delivered to another window reasserts that window's
   * part in the meantime.
   */
  private _activateEntry(entry: WindowEntry): void {
    this._rememberFocusedEntry(entry)
    this._groups.activatePart(entry.part, { preserveFocus: true, updateOpenTarget: true })
  }

  /**
   * Restored windows are created with `activate: false`, so the saved active
   * window is only preselected for focus MRU and asked for native focus. The
   * part/open target follow when the OS confirms ownership, never before.
   */
  private _restoreActiveEntry(entry: WindowEntry): void {
    this._rememberFocusedEntry(entry)
    this._windowFocus.focusWindow(entry.window)
  }

  private _cloneForCopy(editor: EditorInput): EditorInput | undefined {
    return this._instantiation.invokeFunction((accessor) =>
      cloneEditorInputForSplit(editor, accessor),
    )
  }

  private _notifyUncopyable(labels: readonly string[]): void {
    this._notifications.notify({
      severity: Severity.Warning,
      message: localize(
        'auxiliaryWindow.copyUnsupported',
        'This editor cannot be copied to another window: {label}',
        { label: labels.join(', ') },
      ),
    })
  }

  /**
   * A double move failure leaves the editor in a part that no window owns.
   * Tell the user where it is and how to retry; the part itself stays
   * serialized so a reload does not drop it.
   */
  private _notifyRestoreFailure(editor: EditorInput): void {
    this._notifications.notify({
      severity: Severity.Error,
      message: localize(
        'auxiliaryWindow.restoreFailed',
        'Could not move "{label}" back to the main window. The editor is kept in a reachable auxiliary window; use "Restore Editors to Main Window" to retry.',
        { label: editor.label },
      ),
      actions: [
        {
          label: localize('auxiliaryWindow.restoreFailed.action', 'Restore Editors to Main Window'),
          run: () => this.restoreAllToMainWindow(),
        },
      ],
    })
  }

  /** Main-window target for migrated editors: most-recent unlocked group. */
  private _mainTargetGroup(): IEditorGroup {
    const main = this._groups.mainPart
    for (const group of main.getGroups(GroupsOrder.MostRecentlyActive)) {
      if (!group.isLocked) return group
    }
    // Every group is locked: create a fresh unlocked one next to the active group.
    return main.activeGroupForOpen
  }

  /**
   * Bring the main window forward after an editor migration. Runs synchronously
   * before `_watchEmpty`'s microtask, so the window that is about to close can
   * never reclaim the active state. The move is an explicit reveal: the migrated
   * editor receives keyboard focus (see `_activateWindowAfterMove`).
   */
  private _activateMainWindowAfterMove(target: IEditorGroup): void {
    this._activateWindowAfterMove(this._workbenchWindows.mainWindow, target)
  }

  /**
   * Bring a workbench window forward after a transfer. Order cannot change:
   * `activatePart` reads the part's active group for the preserve-focus intent
   * and the open target.
   *
   * A transfer is an explicit reveal of the editor the user just moved/copied
   * into the chosen window, so the window-activation intent written by
   * `activatePart` — and by any activation listener it synchronously triggers —
   * must be cleared after all of them. Otherwise the late-mounted editor reads
   * `lastActivationPreservedFocus` and refuses DOM focus until the next
   * activation — the reported "moved editor needs an extra Esc" bug. The
   * `finally` keeps that guarantee even when a listener throws. The intent stays
   * reserved for paths that only bring a window forward (native window
   * activation, close-window salvage).
   */
  private _activateWindowAfterMove(
    target: IWorkbenchWindow,
    targetGroup: IEditorGroup,
    editor?: EditorInput,
  ): void {
    try {
      if (editor && targetGroup.contains(editor)) targetGroup.setActive(editor)
      this._groups.activateGroup(targetGroup)
      this._groups.activatePart(target.part, {
        preserveFocus: true,
        updateOpenTarget: true,
      })
      if (target.isMain) this._windowFocus.focusMainWindow()
      else this._windowFocus.focusWindow(target)
    } finally {
      targetGroup.preserveFocusOnActivation?.(false)
    }
  }

  /**
   * Destination group of an existing window. The main window follows the same
   * MRU/unlocked rule as every other migration; an auxiliary window uses its
   * lock-aware open target (creating a fresh group when all are locked).
   */
  private _targetGroupForWindow(target: IWorkbenchWindow): IEditorGroup | undefined {
    if (target.isMain) return this._mainTargetGroup()
    if (target.token === undefined) return undefined
    const entry = this.getEntry(target.token)
    if (!entry || !this._isEntryOpen(entry)) return undefined
    return entry.part.activeGroupForOpen
  }

  /**
   * Carry cursor/scroll across a group move: the target group id differs, so
   * the target mount can only restore what was copied under its own id.
   * When the destination already shows this editor, `openEditor` keeps its
   * instance via `migrateFrom`; the destination's own state must win.
   */
  private _copyViewState(editor: EditorInput, source: IEditorGroup, target: IEditorGroup): void {
    if (target.contains(editor)) return
    const uri = editor.resource?.toString()
    if (uri) EditorViewStateCache.copyGroupEntries(source.id, target.id, uri)
  }

  /**
   * Move every editor out of a part that is about to lose its window. Returns
   * whether the part is now empty. A failed move is retried once in a fresh
   * main group: that empty target cannot hit a same-id `migrateFrom` hook and
   * also cannot collide with an editor already in the preferred group. Callers
   * must only dispose the part when this returns true.
   */
  private _salvagePart(part: EditorPart, target = this._mainTargetGroup()): boolean {
    if (part.isEmpty) return true
    let fallback: IEditorGroup | undefined
    for (const group of [...part.groups]) {
      for (const editor of [...group.editors]) {
        try {
          this._copyViewState(editor, group, target)
          this._moveEditorOrThrow(editor, target, group)
          continue
        } catch (err) {
          this._logger.warn(
            `failed to salvage restored editor, retrying in a new group: ${String(err)}`,
          )
        }
        fallback ??= this._groups.addGroup(this._groups.mainPart.activeGroup, GroupDirection.Right)
        try {
          this._copyViewState(editor, group, fallback)
          this._moveEditorOrThrow(editor, fallback, group)
        } catch (err) {
          this._logger.error(
            `failed to salvage editor ${editor.id}; keeping part ${part.id} to preserve it: ${String(err)}`,
          )
          this._notifyRestoreFailure(editor)
        }
      }
    }
    return part.isEmpty
  }

  /** True when `editor` is still the same live instance inside a live group. */
  private _isMoveSourceValid(editor: EditorInput, source: IEditorGroup): boolean {
    if (editor.isDisposed) return false
    if (!this._isGroupLive(source)) return false
    return source.findEditor(editor) === editor
  }

  private _isGroupLive(group: IEditorGroup): boolean {
    return this._groups.getGroup(group.id) === group
  }

  /** The group holding this exact instance (not merely an input with the same id). */
  private _findGroupContaining(editor: EditorInput): IEditorGroup | undefined {
    for (const group of this._groups.groups) {
      if (group.editors.includes(editor)) return group
    }
    return undefined
  }

  private _isEntryOpen(entry: WindowEntry): boolean {
    return this._entries.includes(entry) && !entry.closing
  }

  /** An auxiliary window already showing this editor: exact instance first, then id. */
  private _findAuxiliaryWindowShowing(
    editor: EditorInput,
  ): { entry: WindowEntry; group: IEditorGroup; editor: EditorInput } | undefined {
    const entries = this._entriesByFocusRecency()
    for (const entry of entries) {
      for (const group of entry.part.getGroups(GroupsOrder.MostRecentlyActive)) {
        if (group.editors.includes(editor)) return { entry, group, editor }
      }
    }
    for (const entry of entries) {
      for (const group of entry.part.getGroups(GroupsOrder.MostRecentlyActive)) {
        const existing = group.findEditor(editor)
        if (existing) return { entry, group, editor: existing }
      }
    }
    return undefined
  }

  /** Focus the auxiliary window that already shows the editor; copy/move does not re-transfer it. */
  private _focusAuxiliaryWindowShowing(
    hit: { entry: WindowEntry; group: IEditorGroup; editor: EditorInput },
    editor: EditorInput,
    options: OpenEditorInNewWindowOptions,
  ): OpenEditorInNewWindowResult {
    const { entry, group } = hit
    if (!this._isEntryOpen(entry)) return { ok: false, reason: 'error' }
    let mounted = hit.editor
    // A fresh input only sharing an open editor's id upgrades the existing tab.
    if ((options.mode ?? 'open') === 'open' && hit.editor !== editor) {
      if (editor.isDisposed) return { ok: false, reason: 'error' }
      try {
        group.openEditor(editor, {
          activate: options.activate !== false,
          pinned: options.pinned !== false,
        })
      } catch (err) {
        this._logger.warn(`focus auxiliary window showing editor failed: ${String(err)}`)
        return { ok: false, reason: 'error' }
      }
      mounted = group.findEditor(editor) ?? hit.editor
    }
    entry.explicitEmpty = false
    if (options.activate !== false) this._activateReusedWindow(entry, group, mounted)
    return { ok: true, window: this._toPublic(entry), editor: mounted, group }
  }

  /**
   * Activation is fire-and-forget once the editor has landed: a throwing
   * listener must not turn a successful open into a failure, or the caller
   * falls back and opens a duplicate.
   */
  private _activateReusedWindow(
    entry: WindowEntry,
    group: IEditorGroup,
    editor?: EditorInput,
  ): void {
    try {
      this._activateWindowAfterMove(entry.window, group, editor)
    } catch (err) {
      this._logger.warn(`activate auxiliary window failed: ${String(err)}`)
    } finally {
      // Defensive: `_activateWindowAfterMove` already clears the intent after
      // the window activation, but a throwing listener can cut it short — a
      // reused-window open must never leave the intent latched on the group.
      group.preserveFocusOnActivation?.(false)
    }
  }

  /** Open into a live auxiliary window's lock-aware target group. Never closes it on failure. */
  private _openInReusedEntry(
    entry: WindowEntry,
    editor: EditorInput,
    mode: OpenEditorInNewWindowMode,
    source: IEditorGroup | undefined,
    options: OpenEditorInNewWindowOptions,
  ): OpenEditorInNewWindowResult {
    if (!this._isEntryOpen(entry)) return { ok: false, reason: 'error' }
    const activate = options.activate !== false
    let clone: EditorInput | undefined
    try {
      if (mode !== 'open' && (!source || !this._isMoveSourceValid(editor, source))) {
        return { ok: false, reason: 'error' }
      }
      if (mode === 'open' && editor.isDisposed) return { ok: false, reason: 'error' }
      if (mode === 'copy') {
        clone = this._cloneForCopy(editor)
        if (!clone) {
          this._notifyUncopyable([editor.label])
          return { ok: false, reason: 'uncopyable' }
        }
      }
      // Resolve the target only after validation: `activeGroupForOpen` creates a
      // split when every group is locked, which a failed open must not leave behind.
      const target = entry.part.activeGroupForOpen
      const sticky = mode === 'copy' && source ? source.isSticky(editor) : false
      if (mode === 'copy' && source) {
        this._copyViewState(editor, source, target)
        this._groups.copyEditor(clone!, target, { sticky })
        entry.explicitEmpty = false
        const mounted = target.findEditor(clone!) ?? clone!
        if (activate) this._activateReusedWindow(entry, target, mounted)
        return { ok: true, window: this._toPublic(entry), editor: mounted, group: target }
      }
      if (mode === 'move' && source) {
        this._copyViewState(editor, source, target)
        this._moveEditorOrThrow(editor, target, source)
        entry.explicitEmpty = false
        if (activate) this._activateReusedWindow(entry, target, editor)
        return { ok: true, window: this._toPublic(entry), editor, group: target }
      }
      // Keep existing tabs: never let the preview replacement rule take one.
      const pinned = options.pinned !== false || target.previewEditor !== undefined
      target.openEditor(editor, { activate, pinned })
      entry.explicitEmpty = false
      const mounted = target.findEditor(editor) ?? editor
      if (activate) this._activateReusedWindow(entry, target, mounted)
      return { ok: true, window: this._toPublic(entry), editor: mounted, group: target }
    } catch (err) {
      this._logger.warn(`reuse auxiliary window failed: ${String(err)}`)
      const pendingClone = clone
      if (pendingClone && !this._groups.groups.some((group) => group.contains(pendingClone))) {
        pendingClone.dispose()
      }
      return { ok: false, reason: 'error' }
    }
  }

  private _snapshotGroup(group: IEditorGroup): {
    editors: EditorInput[]
    sticky: Set<EditorInput>
    active: EditorInput | undefined
    locked: boolean
  } {
    const editors = [...group.editors]
    return {
      editors,
      sticky: new Set(editors.filter((editor) => group.isSticky(editor))),
      active: group.activeEditor,
      locked: group.isLocked,
    }
  }

  private _restoreSticky(target: IEditorGroup, editor: EditorInput, sticky: boolean): void {
    if (sticky && !target.isSticky(editor)) target.stickEditor(editor)
    else if (!sticky && target.isSticky(editor)) target.unstickEditor(editor)
  }

  /**
   * `moveEditor` is a silent no-op when the source/target cannot be resolved.
   * Treat that as a failure: windows are closed based on it, and a swallowed
   * no-op used to close protected/clean editors with their documents still in
   * the source.
   */
  private _moveEditorOrThrow(
    editor: EditorInput,
    target: IEditorGroup,
    source: IEditorGroup,
  ): void {
    this._groups.moveEditor(editor, target, source)
    if (source.contains(editor) || !target.contains(editor)) {
      throw new Error(
        `move did not land: editor=${editor.id} source=${source.id} target=${target.id}`,
      )
    }
  }

  /** Close a window created for a failed move/copy, but never one that has editors. */
  private async _discardFailedTarget(entry: WindowEntry): Promise<void> {
    if (!this._isEntryOpen(entry)) return
    if (!entry.part.isEmpty) {
      entry.explicitEmpty = false
      return
    }
    await this.closeWindow(this._toPublic(entry))
  }

  private async _createWindow(
    options: CreateAuxiliaryEditorWindowOptions,
  ): Promise<WindowEntry | undefined> {
    let token: string | undefined
    let child: Window | undefined
    let entry: WindowEntry | undefined
    let failed = true
    // Dynamic per-window lifetime, but rooted at the (singleton) service so an
    // open (or in-flight) auxiliary window never shows up as a teardown leak.
    const disposables = new DisposableStore()
    setParentOfDisposable(disposables, this)
    const ownedPart = options.part === undefined
    const part =
      options.part ?? (this._groups.createAuxiliaryPart({ activate: false }) as EditorPart)
    try {
      const initialGeometry = options.geometry ?? options.bounds
      const themeBackground = readTitleBarBackground(this._workbenchWindows.mainWindow.document)
      const prepared = await this._aux.prepareOpen({
        ...(initialGeometry ? { geometry: initialGeometry } : {}),
        ...(options.title ? { title: options.title } : {}),
        ...(themeBackground ? { backgroundColor: themeBackground } : {}),
        ...(options.preferOtherDisplayMaximized === true
          ? { preferOtherDisplayMaximized: true }
          : {}),
      })
      token = prepared.token
      // A workspace scope swap can clear every auxiliary part while the native
      // window is being prepared. Never create/register a window for a part
      // that no longer belongs to the grid.
      if (!this._isPartLive(part)) {
        this._logger.warn('auxiliary part removed while the window was being prepared')
        return undefined
      }
      const opened = window.open('about:blank', prepared.frameName)
      if (!opened) {
        this._logger.warn('window.open was blocked by the renderer')
        return undefined
      }
      child = opened
      // The minimal preload marks itself; a missing marker means the popup did
      // not get the auxiliary preload and must not be used as a workbench window.
      const marked = await waitForAuxiliaryMarker(child)
      if (!marked) {
        this._logger.warn('auxiliary window preload marker missing; closing popup')
        return undefined
      }
      if (!this._isPartLive(part)) {
        this._logger.warn('auxiliary part removed during window creation')
        return undefined
      }

      const document = child.document
      // 不复制主工作区标题，否则 Alt+Tab/任务栏出现多个同名窗口；workbench
      // 挂载后由标题栏同步活动编辑器名。
      document.title = options.title ?? localize('auxiliaryWindow.windowTitle', 'Editor Window')
      disposables.add(mirrorDocumentChrome(this._workbenchWindows.mainWindow.document, document))
      ensureAuxiliaryRoot(document)
      disposables.add(await registerMonacoWindow(child))
      // The window can be destroyed while `registerMonacoWindow` is resolving;
      // never publish an entry for an already-dead popup or a cleared part.
      if (child.closed) {
        this._logger.warn('auxiliary window closed during creation')
        return undefined
      }
      if (!this._isPartLive(part)) {
        this._logger.warn('auxiliary part removed during window creation')
        return undefined
      }

      const workbenchWindow = this._workbenchWindows.registerAuxiliaryWindow(part, child, token)
      entry = {
        token,
        part,
        window: workbenchWindow,
        document,
        disposables,
        explicitEmpty: options.explicitEmpty === true,
        closing: false,
        geometry: options.geometry,
      }
      this._entries.push(entry)
      this._onDidChangeWindows.fire()
      this._watchEmpty(entry)
      // about:blank fires ready-to-show almost immediately; focus explicitly so
      // activation is deterministic (E2E windows use showInactive). Restore
      // creates windows with `activate: false` and activates the saved window
      // once at the end — flipping the active document per window mid-restore
      // would leave overlays/dialogs momentarily pointing at the wrong one.
      if (options.activate !== false) this._windowFocus.focusWindow(workbenchWindow)
      // An external close (or a scope swap) may have torn the entry/part down
      // before callers observe the result; returning it would leave callers
      // acting on a dead window.
      if (this.getEntry(token) !== entry || !this._isPartLive(part)) {
        this._logger.warn('auxiliary window disappeared during creation')
        return undefined
      }
      if (options.activate !== false) this._activateEntry(entry)
      failed = false
      this._logger.info(
        `created token=${token} part=${part.id} activate=${options.activate !== false}`,
      )
      return entry
    } catch (err) {
      this._logger.warn(`create auxiliary window failed: ${String(err)}`)
      return undefined
    } finally {
      if (failed) {
        await this._cleanupFailedWindow({ token, child, part, ownedPart, entry, disposables })
      }
    }
  }

  /**
   * Single failure path for every exit of `_createWindow`. A part created here
   * is ours to discard; a caller-provided part (workspace restore) must survive
   * so its editors can be salvaged after the window failed. When the entry was
   * already published, remove it without force-destroying that caller part.
   */
  private async _cleanupFailedWindow(params: {
    token: string | undefined
    child: Window | undefined
    part: EditorPart
    ownedPart: boolean
    entry: WindowEntry | undefined
    disposables: DisposableStore
  }): Promise<void> {
    const { token, child, part, ownedPart, entry, disposables } = params
    if (entry && this._entries.includes(entry)) {
      const index = this._entries.indexOf(entry)
      this._entries.splice(index, 1)
      this._forgetEntry(entry)
      entry.closing = true
      entry.disposables.dispose()
      this._workbenchWindows.unregisterWindow(entry.window)
      this._onDidChangeWindows.fire()
    } else {
      disposables.dispose()
    }
    if (ownedPart) {
      this._salvageFailedPart(part)
    }
    if (child && !child.closed) child.close()
    if (token) {
      await this._aux.cancelPrepared(token).catch(() => undefined)
      await this._aux.finalizeClose(token).catch(() => undefined)
    }
  }

  private _watchEmpty(entry: WindowEntry): void {
    const check = (): void => {
      queueMicrotask(() => {
        if (entry.closing || !this._entries.includes(entry)) return
        if (!entry.part.isEmpty) {
          entry.explicitEmpty = false
          return
        }
        if (entry.explicitEmpty || this._restoring) return
        // An editor window with no editors closes itself (VSCode parity). A veto
        // or migration failure keeps it open.
        void this.requestClose(entry)
      })
    }
    const attach = (group: IEditorGroup): void => {
      entry.disposables.add(group.onDidChangeModel(check))
      entry.disposables.add(group.onDidActiveEditorChange(check))
      check()
    }
    for (const group of entry.part.groups) attach(group)
    entry.disposables.add(entry.part.onDidAddGroup(attach))
    entry.disposables.add(entry.part.onDidRemoveGroup(check))
  }

  /**
   * The window was destroyed outside our close transaction (parent close, crash,
   * or a finalize we initiated). Never drop its editors silently while the
   * renderer is alive: move whatever remains back to the main window.
   */
  private async _handleExternalClose(token: string): Promise<void> {
    const entry = this.getEntry(token)
    if (!entry) return
    // A closed transaction already moved protected editors and closed the rest;
    // otherwise salvage whatever remains. Only a fully emptied part may be
    // disposed — losing a document here is worse than retaining a part.
    const complete = entry.closing || this._salvagePart(entry.part)
    if (!complete) {
      this._logger.error(
        `external close: part ${entry.part.id} still holds editors; keeping them reachable`,
      )
    }
    this._teardownEntry(entry, { removePart: complete })
  }

  private _teardownEntry(entry: WindowEntry, options: { removePart?: boolean } = {}): void {
    const index = this._entries.indexOf(entry)
    if (index === -1) return
    this._entries.splice(index, 1)
    this._forgetEntry(entry)
    this._onDidChangeWindows.fire()
    entry.closing = true
    entry.disposables.dispose()
    this._workbenchWindows.unregisterWindow(entry.window)
    if (options.removePart !== false) {
      this._groups.removePart(entry.part, { force: true })
    }
    this._logger.info(`torn down part=${entry.part.id}`)
  }

  /** Persistable state of every auxiliary part, for debugging/E2E symmetry. */
  toJSON(): ISerializedAuxiliaryWindowsState {
    return this.serialize()
  }

  override dispose(): void {
    for (const entry of [...this._entries]) {
      this._teardownEntry(entry)
    }
    this._discardOrphanParts()
    super.dispose()
  }
}
