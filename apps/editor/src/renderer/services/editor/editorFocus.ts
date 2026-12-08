import type { EditorInput, IContextKeyService, IDisposable } from '@universe-editor/platform'
import { autorun, PartId } from '@universe-editor/platform'
import {
  cancelOwnerFrame,
  isElementLike,
  isHTMLElementLike,
  requestOwnerFrame,
  type OwnerFrame,
} from '@universe-editor/workbench-ui'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { installDocumentFocusReconcile } from '../focus/documentFocusReconcile.js'
import { closestPartId } from '../focus/FocusStackService.js'
import { getActiveWorkbenchDocument, getWorkbenchDocuments } from '../windows/workbenchDocuments.js'
import { FileEditorRegistry } from './FileEditorRegistry.js'
import { DiffEditorRegistry } from './DiffEditorRegistry.js'

export function syncEditorFocusContext(contextKeyService: IContextKeyService): void {
  const active = getActiveWorkbenchDocument().activeElement
  const hasEditorFocus =
    isElementLike(active) && (active as HTMLElement).closest('.monaco-editor') !== null
  contextKeyService.set('editorFocus', hasEditorFocus)
  // `editorTextFocus` is set true by Monaco's onDidFocusEditorText and cleared by
  // onDidBlurEditorText — but that blur subscription is disposed before the editor
  // itself when a FileEditor unmounts (e.g. a markdown source replaced by its
  // preview), so the blur never fires and the key stays stuck true. A stuck
  // `editorTextFocus` makes the global keybinding handler treat the (non-Monaco)
  // preview as a text surface and swallow printable single-key bindings like `f`.
  // When no Monaco editor holds DOM focus at all, text focus is definitionally
  // false, so clear it here. We only clear (never set): the text-vs-widget
  // distinction while a Monaco editor is focused stays Monaco's job.
  if (!hasEditorFocus) contextKeyService.set('editorTextFocus', false)
}

/**
 * Keep `editorFocus` / `editorTextFocus` reconciled with the DOM's real focus.
 *
 * Both keys used to be book-kept per editor (FileEditor and LogOutputView each
 * bridge their own Monaco widget focus). A Monaco surface that registered no
 * bridge therefore left the key at whatever the last writer set. The ACP prompt
 * input is one: its editContext focus host sits inside `.monaco-editor`, so the
 * `input.focus()` branch of focusEditorInput wrote `editorFocus = true` — and
 * moving on to the Explorer left it there. A stale `true` then swallows every
 * `!editorFocus` keybinding, starting with the global Escape
 * (FocusActiveEditorGroupAction), so Escape could no longer bring focus back to
 * the session input. Reading the DOM on every focus event — the same "derive,
 * don't book-keep" rule terminalFocus follows — makes that impossible.
 *
 * Deliberately off the document's own focus events rather than
 * IFocusTrackerService: the tracker de-duplicates a focus move that lands back on
 * the element it left (`_settle` sees `prev === next`) and would never report it,
 * while for a DOM-derived key that transition matters — focus dropped to <body>
 * and came back is exactly when a stale `false` would stick.
 *
 * The explicit syncEditorFocusContext() calls stay: they are the same-task fast
 * path, for callers that just moved focus themselves. Missing one now costs a
 * macrotask instead of leaving the key wrong for good.
 *
 * The listener mechanics (sync on focusin, coalesced timeout on focusout) live in
 * installDocumentFocusReconcile, shared with the other DOM-derived focus keys.
 */
export function installEditorFocusDerivation(contextKeyService: IContextKeyService): IDisposable {
  const dispose = installDocumentFocusReconcile(() => syncEditorFocusContext(contextKeyService))
  syncEditorFocusContext(contextKeyService)
  return dispose
}

/**
 * Mirror Monaco widget focus onto the global `editorFocus` key, and reconcile the
 * key when the widget loses it. Without the focus half the key lags a macrotask
 * behind, and the global Escape binding (`!editorFocus`, FocusActiveEditorGroupAction)
 * would steal Escape from Monaco's own handling (close find widget, cancel
 * multi-cursor, dismiss IntelliSense), which only fires while the event is allowed
 * to bubble.
 *
 * Correctness is installEditorFocusDerivation's job now: the derivation sees the same
 * DOM focus move, so this is the same-task fast path for callers that read the key in
 * the task they moved focus in — plus the two things the DOM listeners cannot express,
 * `onBlur` (FileEditor reclaims focus from <body>) and the dispose recompute for an
 * editor removed while it held focus.
 *
 * Blur recomputes from the DOM instead of writing false, so focus moving from one
 * Monaco widget to another stays correct. `onBlur` runs from the same microtask,
 * for callers that need to reclaim focus once the DOM move has settled.
 * Dispose recomputes too, so a removed editor's focus does not linger.
 */
export function bridgeEditorFocus(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
  onBlur?: () => void,
): IDisposable {
  const focusSub = editor.onDidFocusEditorWidget(() => contextKeyService.set('editorFocus', true))
  const blurSub = editor.onDidBlurEditorWidget(() => {
    queueMicrotask(() => {
      syncEditorFocusContext(contextKeyService)
      onBlur?.()
    })
  })
  return {
    dispose: () => {
      focusSub.dispose()
      blurSub.dispose()
      syncEditorFocusContext(contextKeyService)
    },
  }
}

/** Minimal shape of Monaco's SuggestController exposed for visibility tracking. */
interface SuggestModelLike {
  /** 0 = Idle, 1 = Manual, 2 = Auto. Non-zero means a suggest session is running. */
  readonly state: number
  readonly onDidSuggest: monaco.IEvent<unknown>
  readonly onDidCancel: monaco.IEvent<unknown>
}
interface SuggestControllerLike {
  readonly model: SuggestModelLike
  dispose(): void
}

/**
 * Mirror Monaco's completion-widget visibility onto the global `suggestWidgetVisible`
 * context key. Monaco confines that key to its own scoped context-key service, so
 * the global keybinding handler can't see it — without this, an extension's smart
 * Enter/Tab (a higher-weight binding) would steal the keystroke that should accept
 * a completion. We track the SuggestModel's suggest/cancel events, which fire
 * before the widget shows/hides.
 */
export function bridgeSuggestWidgetVisible(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
): IDisposable {
  if (typeof editor.getContribution !== 'function') return { dispose: () => undefined }
  const controller = editor.getContribution<SuggestControllerLike>(
    'editor.contrib.suggestController',
  )
  if (!controller?.model) return { dispose: () => undefined }
  const show = controller.model.onDidSuggest(() =>
    contextKeyService.set('suggestWidgetVisible', true),
  )
  const hide = controller.model.onDidCancel(() =>
    contextKeyService.set('suggestWidgetVisible', false),
  )
  return {
    dispose: () => {
      show.dispose()
      hide.dispose()
      contextKeyService.set('suggestWidgetVisible', false)
    },
  }
}

/**
 * Whether this editor's completion widget is open (or its items are still being
 * resolved). Read the model per editor instead of the global
 * `suggestWidgetVisible` context key: that key is shared by every editor and
 * auxiliary window, so with two splits open the last writer answers for both.
 */
export function isSuggestWidgetVisible(editor: monaco.editor.IStandaloneCodeEditor): boolean {
  if (typeof editor.getContribution !== 'function') return false
  const controller = editor.getContribution<SuggestControllerLike>(
    'editor.contrib.suggestController',
  )
  return (controller?.model?.state ?? 0) !== 0
}

/** Minimal shape of Monaco's FindController/FindState exposed for visibility tracking. */
interface FindStateLike {
  readonly isRevealed: boolean
  readonly onFindReplaceStateChange: monaco.IEvent<unknown>
}
interface FindControllerLike {
  getState(): FindStateLike
  dispose(): void
}

/**
 * Mirror Monaco's find-widget visibility onto the global `findWidgetVisible`
 * context key. Monaco confines that key to the editor's own scoped context-key
 * service, so the global keybinding handler can't see it — without this, the
 * findWordAtCursor Alt+Down/Alt+Up bindings would fire while the find widget
 * is open but the editor text still holds focus.
 */
export function bridgeFindWidgetVisible(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
): IDisposable {
  if (typeof editor.getContribution !== 'function') return { dispose: () => undefined }
  const controller = editor.getContribution<FindControllerLike>('editor.contrib.findController')
  const state = controller?.getState()
  if (!state) return { dispose: () => undefined }
  const sync = () => contextKeyService.set('findWidgetVisible', state.isRevealed)
  sync()
  const sub = state.onFindReplaceStateChange(sync)
  return {
    dispose: () => {
      sub.dispose()
      contextKeyService.set('findWidgetVisible', false)
    },
  }
}

/** Minimal observable shape of Monaco's inline-completions model for visibility tracking. */
interface ObservableLike<T> {
  read(reader: unknown): T
  get(): T
}
interface GhostTextLike {
  isEmpty(): boolean
}
interface InlineStateLike {
  readonly primaryGhostText?: GhostTextLike
}
interface InlineEditStateLike {
  readonly cursorAtInlineEdit: ObservableLike<boolean>
}
interface InlineModelLike {
  readonly inlineCompletionState: ObservableLike<InlineStateLike | undefined>
  readonly inlineEditState: ObservableLike<InlineEditStateLike | undefined>
  readonly tabShouldJumpToInlineEdit: ObservableLike<boolean>
  readonly tabShouldAcceptInlineEdit: ObservableLike<boolean>
}
interface InlineControllerLike {
  readonly model: ObservableLike<InlineModelLike | undefined>
  dispose(): void
}

/**
 * Mirror Monaco's inline-suggestion (ghost text) visibility onto the global
 * `inlineSuggestionVisible` context key. Monaco keeps that key only on the
 * editor's own scoped context-key service, so the global keybinding handler
 * can't see it — and with `editContext: true` Monaco's internal Tab dispatch
 * can't be relied on to commit. Mirroring the key lets our Tab binding
 * (`ai.inlineCompletion.commit`) outrank the editor's indent and accept the
 * suggestion through the command we control. We follow the same observable the
 * controller itself binds the key to: a non-empty primary ghost text.
 */
export function bridgeInlineSuggestionVisible(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
): IDisposable {
  if (typeof editor.getContribution !== 'function') return { dispose: () => undefined }
  const controller = editor.getContribution<InlineControllerLike>(
    'editor.contrib.inlineCompletionsController',
  )
  if (!controller?.model) return { dispose: () => undefined }
  const sub = autorun((reader) => {
    const model = controller.model.read(reader)
    const ghost = model?.inlineCompletionState.read(reader)?.primaryGhostText
    contextKeyService.set('inlineSuggestionVisible', !!ghost && !ghost.isEmpty())
  })
  return {
    dispose: () => {
      sub.dispose()
      contextKeyService.set('inlineSuggestionVisible', false)
    },
  }
}

/**
 * Mirror Monaco's inline-edit (Next Edit Suggestion) state onto global context
 * keys, the same way the controller binds them on its own scoped service. The
 * global keybinding handler can't see Monaco's scoped keys, and with
 * `editContext: true` Monaco's internal Tab dispatch is unreliable — so we
 * mirror `inlineEditIsVisible` / `cursorAtInlineEdit` / `tabShouldJump…` /
 * `tabShouldAccept…` and drive Tab through our own high-weight jump/commit
 * commands (see inlineCompletionActions). Resets all four on dispose.
 */
export function bridgeInlineEditState(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
): IDisposable {
  if (typeof editor.getContribution !== 'function') return { dispose: () => undefined }
  const controller = editor.getContribution<InlineControllerLike>(
    'editor.contrib.inlineCompletionsController',
  )
  if (!controller?.model) return { dispose: () => undefined }
  const reset = () => {
    contextKeyService.set('inlineEditIsVisible', false)
    contextKeyService.set('cursorAtInlineEdit', false)
    contextKeyService.set('tabShouldJumpToInlineEdit', false)
    contextKeyService.set('tabShouldAcceptInlineEdit', false)
  }
  const sub = autorun((reader) => {
    const model = controller.model.read(reader)
    const editState = model?.inlineEditState.read(reader)
    contextKeyService.set('inlineEditIsVisible', editState !== undefined)
    contextKeyService.set('cursorAtInlineEdit', !!editState?.cursorAtInlineEdit.read(reader))
    contextKeyService.set(
      'tabShouldJumpToInlineEdit',
      !!model?.tabShouldJumpToInlineEdit.read(reader),
    )
    contextKeyService.set(
      'tabShouldAcceptInlineEdit',
      !!model?.tabShouldAcceptInlineEdit.read(reader),
    )
  })
  return {
    dispose: () => {
      sub.dispose()
      reset()
    },
  }
}

export function bridgeEditorColumnSelection(
  editor: monaco.editor.IStandaloneCodeEditor,
  monacoNs: typeof monaco,
  contextKeyService: IContextKeyService,
): IDisposable {
  const option = monacoNs.editor.EditorOption.columnSelection
  const sync = () => contextKeyService.set('editorColumnSelection', editor.getOption(option))
  sync()
  const sub = editor.onDidChangeConfiguration((event) => {
    if (event.hasChanged(option)) sync()
  })
  return {
    dispose: () => {
      sub.dispose()
      contextKeyService.set('editorColumnSelection', false)
    },
  }
}

export function focusEditorInput(
  input: EditorInput,
  contextKeyService: IContextKeyService,
  groupId?: number,
): boolean {
  const editor = FileEditorRegistry.get(input, groupId)
  if (editor) {
    focusStandaloneEditor(editor, contextKeyService)
    return true
  }
  // Diff editors live in their own registry; focus the modified side so keyboard
  // input lands in the editor after opening a diff (e.g. from the SCM view).
  const diff = DiffEditorRegistry.get(input, groupId)
  if (diff) {
    diff.focus()
    syncEditorFocusContext(contextKeyService)
    queueMicrotask(() => syncEditorFocusContext(contextKeyService))
    return true
  }
  // Non-Monaco editors (e.g. React-based) may implement focus() directly.
  // Sync the focus context keys afterwards: switching away to a Monaco editor
  // left `editorTextFocus` stuck true (its blur can lag), and without clearing
  // it here the global keybinding handler treats this non-Monaco surface as a
  // text input and swallows printable single-key bindings like `f` (see the
  // markdown preview / doc center link hints). queueMicrotask mirrors the Monaco
  // path so the DOM focus move settles first.
  if (input.focus?.(groupId)) {
    syncEditorFocusContext(contextKeyService)
    queueMicrotask(() => syncEditorFocusContext(contextKeyService))
    return true
  }
  // Otherwise pull DOM focus into the group's editor body so keyboard input
  // leaves wherever it was (often the terminal — which leaves terminalFocus
  // stuck true and blocks Ctrl+W). Covers every non-text editor that doesn't
  // manage its own focus (Git Graph, AI Models, Settings, Keybindings, …).
  return focusGroupBody(contextKeyService, groupId)
}

export function focusGroupBody(contextKeyService: IContextKeyService, groupId?: number): boolean {
  // renderer-node tests and early bootstrap can call this without a document.
  if (typeof document === 'undefined') return false
  const body = findGroupBody(groupId)
  if (!body) return false
  body.focus()
  syncEditorFocusContext(contextKeyService)
  return true
}

function findGroupBody(groupId?: number): HTMLElement | null {
  const selector =
    groupId !== undefined
      ? `[data-group-id="${groupId}"] [data-testid="editor-group-body"]`
      : '[data-testid="editor-group-body"]'
  // Groups can live in any workbench document; query the active one first.
  const activeDoc = getActiveWorkbenchDocument()
  const docs = [activeDoc, ...getWorkbenchDocuments().filter((doc) => doc !== activeDoc)]
  for (const doc of docs) {
    const found = doc.querySelector<HTMLElement>(selector)
    if (found) return found
  }
  return null
}

export function focusStandaloneEditor(
  editor: monaco.editor.IStandaloneCodeEditor,
  contextKeyService: IContextKeyService,
): void {
  editor.focus()
  syncEditorFocusContext(contextKeyService)
  queueMicrotask(() => syncEditorFocusContext(contextKeyService))
}

/**
 * Focus the editor on the next frame, unless keyboard focus moves out of the
 * editor area first. Editor opens defer focus to keep a large file's mount from
 * relaying out twice; by the time the frame lands, the user (or a command such
 * as Find in Files) may already be in another part — focusing then would yank
 * the caret back out of it.
 */
export function focusEditorNextFrame(host: HTMLElement | null, focus: () => void): OwnerFrame {
  // Before Monaco loads the editor container is not rendered yet (host is null),
  // but the frame is still scheduled; watch the main document so a focus move
  // that lands while the chunk loads can still cancel it.
  const doc = host?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document)
  let pending = true

  function stop(run: boolean): void {
    if (!pending) return
    pending = false
    doc?.removeEventListener('focusin', onFocusIn, true)
    cancelOwnerFrame(frame)
    if (run) focus()
  }
  function onFocusIn(e: FocusEvent): void {
    if (!isHTMLElementLike(e.target)) return
    // Anything outside the editor area is a deliberate move to another surface —
    // including elements outside every part (quick input, modal dialog), which
    // would otherwise still lose focus to the late frame.
    if (closestPartId(e.target) === PartId.EditorArea) return
    stop(false)
  }

  const frame = requestOwnerFrame(host, () => stop(true))
  doc?.addEventListener('focusin', onFocusIn, true)
  return { cancel: () => stop(false) }
}
