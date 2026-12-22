/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  HistoryContribution — wires IHistoryService into the renderer:
 *    1. Per-file Monaco cursor listeners (250ms debounce, significance
 *       threshold: file changed OR line delta > 10) that call
 *       historyService.record on meaningful navigation.
 *    2. A Monaco code-editor open handler (registered as a pure observer) that
 *       records jump origins and targets for every programmatic navigation
 *       carrying a target selection (F12 family, peek jumps, marker
 *       navigation, ...) — those move only the cursor, so the cursor listener
 *       alone would swallow short jumps under the significance threshold.
 *    3. A synchronous flush of the active editor's *pending* debounce on
 *       onWillNavigate, so a significant move made moments before Alt+Left is
 *       popped as the "current" entry rather than lost entirely.
 *    4. Two ContextKeys (canGoBack / canGoForward) driven by onDidChange so
 *       GoBackAction / GoForwardAction precondition expressions resolve.
 *    5. Vim mode only: focus moving into a view (Explorer, Search, a panel
 *       view, ...) records a view entry, so Ctrl+O from a view returns to
 *       where the editor lost focus and Ctrl+I goes back to the view. Turning
 *       Vim off drops every view entry.
 *
 *  Cursor listeners attach once per Monaco editor instance via
 *  FileEditorRegistry.onDidChange and detach via the editor's own
 *  onDidDispose.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  EditorInput,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  IEditorService,
  IFocusTrackerService,
  IHistoryService,
  ILayoutService,
  ILoggerService,
  IStorageService,
  IUriIdentityService,
  IWorkbenchContribution,
  URI,
  autorun,
  toDisposable,
  type IDisposable,
  type IHistorySelection,
  type ILogger,
} from '@universe-editor/platform'
import { GoBackAction, GoForwardAction } from '../actions/historyActions.js'
import {
  captureDiffJumpSource,
  toHistorySelection,
} from '../services/history/diffNavigationHistory.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { installPerWorkbenchDocument } from '../services/windows/workbenchDocumentEvents.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { findExistingFileEditor } from '../services/editor/revealEditorPosition.js'
import {
  resolveHistoryLocation,
  type HistoryLocation,
} from '../services/history/historyLocation.js'
import { currentWorkbenchDocumentOrUndefined } from '../services/windows/workbenchDocuments.js'
import {
  MonacoLoader,
  type ICodeEditorOpenInput,
  type monaco,
} from '../workbench/editor/monaco/MonacoLoader.js'

const SIGNIFICANT_LINE_DELTA = 10
const DEBOUNCE_MS = 250

type MonacoLikeEditor = NonNullable<ReturnType<typeof FileEditorRegistry.get>>

interface AttachedListener {
  editor: MonacoLikeEditor
  // Canonical resource of the backing FileEditorInput. Monaco normalizes
  // Windows drive letters to lowercase on its model URI, so using the input's
  // resource keeps history keys byte-equal to EditorInput.resource — without
  // which GoBack's `===` lookup would miss the existing tab.
  resource: URI
  cursorSub: IDisposable
  disposeSub: IDisposable
  timer: ReturnType<typeof setTimeout> | undefined
  lastResource: string | undefined
  lastLine: number
}

export class HistoryContribution extends Disposable implements IWorkbenchContribution {
  private readonly _listeners = new Map<MonacoLikeEditor, AttachedListener>()
  private readonly _logger: ILogger
  // View entries are a Vim jump-list feature; off, history stays editor-only.
  private _viewTracking = false
  // Last focus that resolved to the editor area or a view. Transit points
  // (activity bar, title bar, Quick Input, menus) resolve to nothing and keep it.
  private _lastLocation: HistoryLocation | undefined

  constructor(
    @IHistoryService private readonly _historyService: IHistoryService,
    @IContextKeyService contextKeyService: IContextKeyService,
    @IEditorService private readonly _editorService: IEditorService,
    @IEditorGroupsService private readonly _groupsService: IEditorGroupsService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IStorageService storageService: IStorageService,
    @ICommandService commandService: ICommandService,
    @IFocusTrackerService private readonly _focusTracker: IFocusTrackerService,
    @IConfigurationService private readonly _configurationService: IConfigurationService,
    @ILayoutService private readonly _layoutService: ILayoutService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    super()
    this._logger = loggerService.createLogger({ id: 'history', name: 'Navigation History' })

    this._registerMouseNavigation(commandService)

    // Same-model jumps reach this observer before Monaco applies the selection.
    // The opener records Diff-to-file transitions at the actual destination.
    void MonacoLoader.registerCodeEditorOpenHandler((input, source, sideBySide) =>
      this._onCodeEditorOpen(input, source, sideBySide),
    ).then((disposable) => {
      if (this._store.isDisposed) disposable.dispose()
      else this._register(disposable)
    })

    const canGoBack = contextKeyService.createKey<boolean>(
      'canGoBack',
      this._historyService.canGoBack(),
    )
    const canGoForward = contextKeyService.createKey<boolean>(
      'canGoForward',
      this._historyService.canGoForward(),
    )
    this._register(
      this._historyService.onDidChange(() => {
        canGoBack.set(this._historyService.canGoBack())
        canGoForward.set(this._historyService.canGoForward())
      }),
    )

    // Record an entry whenever the active editor changes so that simply
    // opening file a then file b (or Settings then file a, etc.) is enough
    // for GoBack to work. Covers every EditorInput subclass — file, Settings,
    // Welcome, Agent session, ... — by capturing typeId + serialized so the action
    // can rebuild the input via EditorRegistry.deserialize when it is no
    // longer open in any group. The cursor listener below upgrades file
    // entries in-place once Monaco mounts and the user moves the caret.
    let lastRecordedResource: string | undefined
    let lastActiveInput: EditorInput | undefined
    let lastActiveGroupId: number | undefined
    this._register(
      autorun((reader) => {
        const active = this._editorService.activeEditor.read(reader)
        if (!(active instanceof EditorInput)) return
        const resource = active.resource
        if (!resource) return
        const groupId = this._groupsService.activeGroup.id
        if (active === lastActiveInput) {
          // Same instance re-published (re-activated in a split): only refresh
          // the group the eventual leaving capture must read its mount from.
          lastActiveGroupId = groupId
          return
        }
        const uri = resource.toString()
        if (uri === lastRecordedResource) {
          // The same file in another window is a clone, not a navigation. Drop
          // the outgoing mount's pending debounce so it cannot push a stop for
          // the old window, then follow the new mount.
          this._cancelPendingFlush(lastActiveInput, lastActiveGroupId)
          lastActiveInput = active
          lastActiveGroupId = groupId
          return
        }
        // Before leaving the previous editor, fold its current caret into its
        // existing stack entry. A small intra-file move (1→2) never crosses the
        // cursor listener's significance threshold, so without this GoBack would
        // return to the stale entry position rather than where the user left off
        // (matches vscode, which snapshots the outgoing editor's view state).
        this._captureLeaving(lastActiveInput, lastActiveGroupId)
        lastActiveInput = active
        lastActiveGroupId = groupId
        lastRecordedResource = uri
        // No groupId: an open placeholder carries no caret position, so it must
        // land wherever the user is when they navigate back to it.
        this._historyService.record({
          resource,
          typeId: active.typeId,
          serialized: active.serialize?.(),
        })
      }),
    )

    // History is workspace-bound (matches vscode): when the workspace storage
    // scope swaps (folder open/close/change) the prior workspace's entries are
    // meaningless and GoBack must not cross into them. Reset the dedup closure
    // too so re-opening a same-named file in the new workspace records afresh.
    this._register(
      storageService.onDidChangeWorkspaceScope(() => {
        lastRecordedResource = undefined
        lastActiveInput = undefined
        lastActiveGroupId = undefined
        this._lastLocation = undefined
        this._historyService.clear()
      }),
    )

    this._register(this._historyService.onWillNavigate(() => this._onWillNavigate()))

    this._register(this._focusTracker.onDidFocusChange((e) => this._onFocusChange(e.current)))
    this._register(
      this._configurationService.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('vim.enabled')) this._updateViewTracking()
      }),
    )
    this._updateViewTracking()

    this._register(
      FileEditorRegistry.onDidChange((input) => {
        if (!(input instanceof FileEditorInput)) return
        const editor = FileEditorRegistry.get(input)
        if (editor) this._attach(editor, input.resource)
      }),
    )

    this._register(
      toDisposable(() => {
        for (const listener of this._listeners.values()) this._detach(listener)
        this._listeners.clear()
      }),
    )
  }

  private _registerMouseNavigation(commandService: ICommandService): void {
    // Mouse buttons 4/5 (MouseEvent.button 3/4) navigate back/forward, matching
    // VSCode and the browser/OS convention. Fire on mousedown for a snappier feel
    // and preventDefault on both down and up so Chromium's default history
    // navigation never also runs.
    const onMouseDownOrUp = (e: MouseEvent, isMouseDown: boolean): void => {
      switch (e.button) {
        case 3:
          e.preventDefault()
          if (isMouseDown) void commandService.executeCommand(GoBackAction.ID)
          break
        case 4:
          e.preventDefault()
          if (isMouseDown) void commandService.executeCommand(GoForwardAction.ID)
          break
      }
    }
    const onMouseDown = (e: MouseEvent): void => onMouseDownOrUp(e, true)
    const onMouseUp = (e: MouseEvent): void => onMouseDownOrUp(e, false)
    // Auxiliary windows own their documents; the main window's listeners never
    // see their mouse events.
    this._register(
      installPerWorkbenchDocument((doc) => {
        const view = doc.defaultView
        if (!view) return toDisposable(() => {})
        view.addEventListener('mousedown', onMouseDown)
        view.addEventListener('mouseup', onMouseUp)
        return toDisposable(() => {
          view.removeEventListener('mousedown', onMouseDown)
          view.removeEventListener('mouseup', onMouseUp)
        })
      }),
    )
  }

  private _updateViewTracking(): void {
    const enabled = this._configurationService.get<boolean>('vim.enabled') === true
    if (enabled === this._viewTracking) return
    this._viewTracking = enabled
    this._lastLocation = undefined
    if (enabled) {
      // Keep the invariant "focus in a view ⇒ that view is the current entry"
      // from the moment Vim turns on, not from the next focus move.
      this._onFocusChange(this._focusTracker.current)
    } else {
      this._historyService.removeViewEntries()
    }
  }

  private _resolveLocation(element: unknown): HistoryLocation | undefined {
    return resolveHistoryLocation(element, (partId) => this._layoutService.getVisible(partId))
  }

  private _onFocusChange(current: unknown): void {
    if (!this._viewTracking) return
    const next = this._resolveLocation(current)
    if (!next) return
    const previous = this._lastLocation
    this._lastLocation = next
    if (next.kind === 'view') {
      // Land the caret the editor is losing focus with — and cancel its pending
      // debounce, which would otherwise record it above the view.
      if (previous?.kind !== 'view') this._flushActiveEditor()
      this._historyService.recordView(next.viewId)
      return
    }
    if (previous?.kind === 'view') this._recordActiveEditorAtTop()
  }

  private _onWillNavigate(): void {
    // A goBack/goForward pops the stack before the reveal: flush the active
    // editor's *pending* debounced move first, or a significant move made
    // moments ago would be popped off as the stale "current" entry and the
    // real current position would exist in neither stack. Without a pending
    // timer there is nothing to settle — and flushing a freshly remounted
    // editor would fabricate a stop that clears the forward stack.
    this._flushActiveEditor()
    if (!this._viewTracking) return
    // The focus tracker reports a move one task late; settle it now so Esc
    // followed at once by Ctrl+O behaves as if the move had been reported.
    // A title-bar button holding DOM focus resolves to nothing and keeps the
    // last location.
    this._onFocusChange(currentWorkbenchDocumentOrUndefined()?.activeElement ?? null)
    // Navigating from a view: that view must be the current entry. A preview
    // opened from it (focus stays in the view) recorded the editor above it,
    // and popping that editor would just land on the view the user is in.
    const location = this._lastLocation
    if (location?.kind === 'view') this._historyService.recordView(location.viewId)
  }

  /**
   * Focus came back to the editor from a view: record the editor's position on
   * top of the view entry so Ctrl+O returns to the view. Inside a Go Back /
   * Go Forward landing the record is swallowed by the target's suppression
   * window, keeping the forward stack.
   */
  private _recordActiveEditorAtTop(): void {
    const active = this._editorService.activeEditor.get()
    if (!(active instanceof EditorInput)) return
    const resource = active.resource
    if (!resource) return
    let selection: IHistorySelection | null = null
    let groupId: number | undefined
    if (active instanceof FileEditorInput) {
      const group = this._groupsService.activeGroup
      const editor = FileEditorRegistry.get(active, group.id) ?? FileEditorRegistry.get(active)
      if (editor) {
        groupId = FileEditorRegistry.groupOf(editor) ?? group.id
        const state = this._listeners.get(editor)
        if (state?.timer) {
          clearTimeout(state.timer)
          state.timer = undefined
        }
        selection = this._readSelection(editor)
        const pos = editor.getPosition()
        if (state && pos) {
          state.lastResource = state.resource.toString()
          state.lastLine = pos.lineNumber
        }
      }
    }
    this._historyService.record({
      resource,
      ...(selection && { selection }),
      ...(groupId !== undefined && { groupId }),
      typeId: active.typeId,
      serialized: active.serialize?.(),
    })
  }

  private _captureLeaving(input: EditorInput | undefined, groupId?: number): void {
    if (!(input instanceof FileEditorInput)) return
    // Prefer the mount in the group the input was active in: a split or
    // auxiliary-window duplicate must not hand us the other window's caret.
    const editor =
      (groupId !== undefined ? FileEditorRegistry.get(input, groupId) : undefined) ??
      FileEditorRegistry.get(input)
    if (!editor) return
    // Cancel a pending debounced flush for this editor: it would otherwise fire
    // after the new editor was recorded and push a stale, out-of-order entry.
    const state = this._listeners.get(editor)
    if (state?.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    const pos = editor.getPosition()
    const selection = this._readSelection(editor)
    if (!pos || !selection) return
    if (state) {
      state.lastResource = input.resource.toString()
      state.lastLine = pos.lineNumber
    }
    this._historyService.updateCurrent(
      input.resource,
      selection,
      FileEditorRegistry.groupOf(editor) ?? groupId,
    )
  }

  /** Drop a pending debounced flush without recording it. */
  private _cancelPendingFlush(input: EditorInput | undefined, groupId?: number): void {
    if (!(input instanceof FileEditorInput)) return
    const editor =
      (groupId !== undefined ? FileEditorRegistry.get(input, groupId) : undefined) ??
      FileEditorRegistry.get(input)
    if (!editor) return
    const state = this._listeners.get(editor)
    if (state?.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  private _attach(editor: MonacoLikeEditor, resource: URI): void {
    const existing = this._listeners.get(editor)
    if (existing) {
      // Preview-replace reuses the same Monaco instance and swaps its model
      // (a → b in the preview slot). The instance is re-registered under the new
      // input, so refresh the bound resource — otherwise b's cursor moves would
      // be recorded against the stale a, wedging a bogus entry into history.
      if (existing.resource.toString() !== resource.toString()) {
        existing.resource = resource
        existing.lastResource = undefined
        existing.lastLine = -1
      }
      return
    }
    const state: AttachedListener = {
      editor,
      resource,
      cursorSub: undefined as unknown as IDisposable,
      disposeSub: undefined as unknown as IDisposable,
      timer: undefined,
      lastResource: undefined,
      lastLine: -1,
    }
    state.cursorSub = editor.onDidChangeCursorPosition(() => {
      if (state.timer) clearTimeout(state.timer)
      state.timer = setTimeout(() => this._flush(state), DEBOUNCE_MS)
    })
    state.disposeSub = editor.onDidDispose(() => {
      this._detach(state)
      this._listeners.delete(editor)
    })
    this._listeners.set(editor, state)
  }

  private _detach(state: AttachedListener): void {
    state.cursorSub.dispose()
    state.disposeSub.dispose()
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  private _flush(state: AttachedListener): void {
    state.timer = undefined
    const model = state.editor.getModel()
    if (!model) return
    // Significance is measured at the caret (the selection's active end), not
    // at the selection range: getSelection is directionless, so an upward drag
    // select (30 → 5) keeps endLine at 30 and would read as a zero-length move.
    const pos = state.editor.getPosition()
    const selection = this._readSelection(state.editor)
    if (!pos || !selection) return
    const uri = state.resource.toString()
    const fileChanged = uri !== state.lastResource
    const lineDelta = Math.abs(pos.lineNumber - state.lastLine)
    const groupId = FileEditorRegistry.groupOf(state.editor)
    if (!fileChanged && lineDelta <= SIGNIFICANT_LINE_DELTA) {
      // Sub-threshold intra-file move: don't grow the stack, but slide the top
      // entry to the new selection so a subsequent far jump (go-to-definition)
      // puts this exact spot on the back stack. Without this, GoBack would skip
      // past the real jump origin to wherever the caret last crossed the
      // threshold (matches vscode, which replaces the current entry on small
      // moves).
      this._historyService.updateCurrent(state.resource, selection, groupId)
      state.lastLine = pos.lineNumber
      return
    }

    state.lastResource = uri
    state.lastLine = pos.lineNumber

    this._historyService.record({
      resource: state.resource,
      selection,
      ...(groupId !== undefined && { groupId }),
    })
  }

  /**
   * Read the editor's current selection as an IHistorySelection. Records the
   * full range (not just the caret) so GoBack can restore what the user had
   * selected; a collapsed selection is the caret. Falls back to the caret
   * position when there is no selection, and to null when there is neither.
   */
  private _readSelection(editor: monaco.editor.ICodeEditor): IHistorySelection | null {
    const selection = editor.getSelection() ?? editor.getPosition()
    return selection ? toHistorySelection(selection) : null
  }

  /** Flush the active editor's pending debounced move, if any, synchronously. */
  private _flushActiveEditor(): void {
    const active = this._editorService.activeEditor.get()
    if (!(active instanceof FileEditorInput)) return
    // Split views mount several Monaco instances for one input; prefer the
    // instance in the active group so the flush reads the editor the user is
    // looking at.
    const group = this._groupsService.activeGroup
    const editor = FileEditorRegistry.get(active, group.id) ?? FileEditorRegistry.get(active)
    if (!editor) return
    const state = this._listeners.get(editor)
    if (!state) return
    // Only a debounced move is pending state. A freshly remounted editor
    // (e.g. coming back from a session tab) starts with lastResource undefined;
    // flushing it unconditionally would record its first frame as a file
    // change, clearing the forward stack. A settled/no-move caret is already
    // captured by _captureLeaving / updateCurrent.
    if (!state.timer) return
    clearTimeout(state.timer)
    state.timer = undefined
    this._flush(state)
  }

  /**
   * Pure observer of programmatic editor opens. Runs before monaco applies the
   * target selection, so the source's current selection is the jump origin —
   * record origin and target as consecutive entries so GoBack lands back on
   * the exact spot the jump began. Always returns null: the open itself must
   * proceed through the other registered handlers / monaco defaults untouched.
   */
  private async _onCodeEditorOpen(
    input: ICodeEditorOpenInput,
    source: monaco.editor.ICodeEditor | null,
    sideBySide = false,
  ): Promise<null> {
    const selection = input.options?.selection
    if (!source || !selection) return null
    const targetSelection = toHistorySelection(selection)
    const state = this._listeners.get(source as MonacoLikeEditor)
    if (!state) {
      if (
        !sideBySide &&
        !input.options?.openTarget &&
        source.getModel()?.uri.toString() === input.resource.toString()
      ) {
        const origin = captureDiffJumpSource(source)?.origin
        if (origin) {
          this._historyService.recordJump(origin, { ...origin, selection: targetSelection })
          this._logger.debug(
            `Diff jump in group ${origin.groupId} to line ${targetSelection.startLine}`,
          )
        }
      }
      return null
    }
    // Cancel a pending debounced flush: it would otherwise fire after the
    // target record and misorder the stack.
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    // The caret is the significance anchor (see _flush); the selection — full
    // range when the user had one — is the recorded payload.
    const originPos = source.getPosition()
    const originSelection = this._readSelection(source)
    if (!originPos || !originSelection) return null
    // state.resource is the canonical EditorInput resource — monaco normalizes
    // Windows drive letters to lowercase on model URIs, which would split the
    // history identity of the same file.
    const originResource = state.resource
    state.lastResource = originResource.toString()
    state.lastLine = originPos.lineNumber
    const originGroupId = FileEditorRegistry.groupOf(state.editor)
    // Same-file same-line origins fold into the existing top entry (record's
    // own collapse rule) — a no-op in the common F12-from-rest case.
    this._historyService.record({
      resource: originResource,
      selection: originSelection,
      ...(originGroupId !== undefined && { groupId: originGroupId }),
    })

    const targetUri = URI.parse(input.resource.toString())
    // Normalize to the already-open input's resource when the target is an
    // open tab, so the record key matches EditorInput.resource byte-for-byte.
    const targetResource =
      findExistingFileEditor(this._groupsService, this._uriIdentity, targetUri)?.editor.resource ??
      targetUri
    // A same-file jump happened in the source editor; a cross-file target's
    // destination group is not known here yet (the open runs after this
    // observer), so leave it for the active-group fallback at navigation time.
    const targetGroupId =
      targetResource.toString() === originResource.toString() ? originGroupId : undefined
    this._historyService.record({
      resource: targetResource,
      selection: targetSelection,
      ...(targetGroupId !== undefined && { groupId: targetGroupId }),
    })
    return null
  }
}
