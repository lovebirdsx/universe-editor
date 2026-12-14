/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  PromptMonacoEditor — a single-model Monaco editor wrapping the agent prompt
 *  input, exposing a small textarea-like imperative handle so <PromptInput> can
 *  keep driving its popover/submit/draft logic off plain (text, caret) state.
 *
 *  Why Monaco (not a textarea): `@`/`#` references render as by-range decoration
 *  "pills" and are tracked by character range (see promptRefTracker.ts), which a
 *  plain textarea cannot do. Monaco's decorations follow edits automatically and
 *  survive reference labels that contain spaces.
 *
 *  Mount model mirrors LogOutputView: create the editor once, self-own the model
 *  and dispose it on unmount, guard the async init with `disposed`. editContext
 *  is ON — required so CJK IME composition doesn't bold the active line
 *  (monaco 0.55, see docs/development/monaco-embedding.md).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import type { IConfigurationService, IContextKeyService } from '@universe-editor/platform'
import type { monaco } from '../editor/monaco/MonacoLoader.js'
import { MonacoLoader } from '../editor/monaco/MonacoLoader.js'
import { createWorkbenchEditor } from '../editor/monaco/workbenchEditorFactory.js'
import { attachVim, type VimAttachment } from '../editor/vim/attachVim.js'
import { syncEditorFocusContext } from '../../services/editor/editorFocus.js'
import { PromptRefTracker } from '../../services/acp/promptRefTracker.js'
import type { PlacedRef, PromptRef } from '../../services/acp/promptRef.js'
import type { IVimModeService } from '../../services/vim/vimModeService.js'
import {
  currentWorkbenchDocumentOrUndefined,
  isElementFocusedInActiveDocument,
} from '../../services/windows/workbenchDocuments.js'
import type { IVimInputMethodService } from '../../../shared/ipc/vimInputMethodService.js'
import { isAcpPromptInputFocused } from './acpPromptSurface.js'
import styles from './agents.module.css'

/** Global CSS class Monaco paints on the inline reference-pill decoration. */
const PILL_CLASS_NAME = 'acp-prompt-ref-pill'

// unicodeHighlight matching FileEditor: never flag CJK. Without this Monaco's
// default ambiguous-character highlight paints a yellow box around full-width
// punctuation (，。！…), which is wrong for a prose prompt input.
const PROMPT_UNICODE_HIGHLIGHT: NonNullable<monaco.editor.IEditorOptions['unicodeHighlight']> = {
  nonBasicASCII: false,
  allowedLocales: { _os: true, _vscode: true, 'zh-hans': true, 'zh-hant': true },
}

// Monotonic id so each prompt model gets a unique inmemory://prompt/<id> URI
// (createModel throws on a duplicate URI).
let nextPromptModelId = 1

// Minimal shape of Monaco's inline-completions controller, just enough to read
// whether ghost text is currently on screen at the cursor.
interface GhostTextLike {
  isEmpty(): boolean
}
interface InlineStateLike {
  readonly primaryGhostText?: GhostTextLike
}
interface ObservableLike<T> {
  get(): T
}
interface InlineModelLike {
  readonly inlineCompletionState: ObservableLike<InlineStateLike | undefined>
}
interface InlineControllerLike {
  readonly model: ObservableLike<InlineModelLike | undefined>
  dispose(): void
}

/**
 * Whether an inline suggestion (ghost text) is visible at the cursor. Read
 * synchronously off the controller so a Tab keydown can decide, in the same
 * tick, whether to accept it (like a normal editor) or fall through to indent.
 * Mirrors the observable bridgeInlineSuggestionVisible follows in editorFocus.ts.
 */
function isInlineSuggestionVisible(ed: monaco.editor.IStandaloneCodeEditor): boolean {
  if (typeof ed.getContribution !== 'function') return false
  const controller = ed.getContribution<InlineControllerLike>(
    'editor.contrib.inlineCompletionsController',
  )
  const ghost = controller?.model.get()?.inlineCompletionState.get()?.primaryGhostText
  return !!ghost && !ghost.isEmpty()
}

/**
 * Everything the prompt needs to become a Vim surface. Passed in by PromptInput
 * (rather than read via `useService`) so tests that render this component
 * without a workbench keep working as a plain editor.
 */
export interface PromptVimOptions {
  readonly surfaceKey: string
  readonly vimModeService: IVimModeService
  readonly inputMethodService: IVimInputMethodService
  readonly executeCommand: (id: string, args?: unknown) => unknown
}

/** Imperative surface <PromptInput> uses in place of a textarea DOM node. */
export interface PromptEditorHandle {
  focus(): boolean
  getText(): string
  /** Replace the whole buffer and place the caret (default: end). */
  setText(text: string, caret?: number): void
  /**
   * Replace the whole buffer as ONE undoable edit. Unlike `setText`, Monaco's
   * undo/redo stack survives: Ctrl+Z restores the previous text and Ctrl+Y
   * reapplies this one. Does NOT fire `onDidResetHistory` (image-undo versions
   * stay valid). No-op when the text is unchanged — Monaco would otherwise push
   * a dead undo element.
   */
  setTextUndoable(text: string, caret?: number): void
  /**
   * Drop Monaco's undo/redo history and every tracked pill, keeping the current
   * text. `setText` is a no-op when the text is unchanged, so callers that need
   * a guaranteed hard reset (submit) use this.
   */
  clearHistory(): void
  getCaret(): number
  setCaret(offset: number): void
  /** Textarea-compatible collapsed/selection caret set (start===end → caret). */
  setSelectionRange(start: number, end: number): void
  /** Replace `[start, end)` with `insert`, leaving the caret after the insert. */
  replaceRange(start: number, end: number, insert: string): void
  /** True when the caret sits on the first visual line (history ↑ gating). */
  isCaretOnFirstLine(): boolean
  /**
   * Replace `[start, end)` with `ref`'s display text, painted as a tracked pill,
   * then append a trailing space if `trailingSpace` and none follows. Leaves the
   * caret after the inserted text (past the space). No-op before the editor mounts.
   */
  insertRef(ref: PromptRef, start: number, end: number, trailingSpace?: boolean): void
  /**
   * Insert several refs at `at` as ONE undo step (a multi-file drop). Each pill
   * gets its own trailing space; the caret lands after the last one.
   */
  insertRefs(refs: readonly PromptRef[], at?: number): void
  /** Live placed refs (range-tracked), ordered by start offset. */
  listRefs(): PlacedRef[]
  /**
   * The ref whose tracked pill range contains the given viewport point
   * (context-menu hit test), or undefined when the point hits no pill.
   */
  refAtClientPoint(x: number, y: number): PromptRef | undefined
  /** Rebuild pills over already-present display text (draft restore). */
  restoreRefs(placed: readonly PlacedRef[]): void
  /** Drop all pills + tracking (after submit clears the buffer). */
  clearRefs(): void
  /** The live Monaco editor + monaco namespace, for the ref tracker (M2). Null pre-init. */
  peek(): { editor: monaco.editor.IStandaloneCodeEditor; ns: typeof monaco } | null
  /**
   * The model's alternative version id — a monotonic counter that only text
   * edits move (and `setValue` bumps too). Undo/redo walk it back and forth, so
   * it interleaves text history with the image-undo stack (see promptImageUndo).
   */
  getAlternativeVersionId(): number | undefined
}

/**
 * Origin of a content/caret change. `user` = a keystroke/IME/paste inside the
 * editor; `program` = an imperative `setText`/`replaceRange`/caret call from the
 * host; `undo`/`redo` = Monaco's own history. The old controlled textarea only
 * fired onChange for user input, so the host relies on this to keep programmatic
 * writes (history nav, accept-pick, draft restore) from being mistaken for
 * typing — and to keep undo/redo from re-triggering `@@`/`@#` pickers.
 */
export type PromptChangeSource = 'user' | 'program' | 'undo' | 'redo'

/**
 * Whether a change event carried a genuine text edit (`content`) or was only a
 * caret/selection move (`cursor`). Real Monaco fires a deferred cursor-position
 * event *after* a programmatic `setText` settles — outside the `runProgrammatic`
 * window, so it arrives as `source: 'user'` even though the user typed nothing.
 * The host must not run content-dependent side effects (history close, `@@`
 * picker, popover dismissal resets) for a bare cursor move, or that stray event
 * would close a just-opened history popover. Mirrors the old textarea, where
 * caret moves went through a separate handler that never touched those effects.
 */
export type PromptChangeKind = 'content' | 'cursor'

export interface PromptMonacoEditorProps {
  readonly handleRef: Ref<PromptEditorHandle>
  readonly configService: IConfigurationService
  readonly contextKeyService: IContextKeyService
  readonly placeholder: string
  readonly autoFocus?: boolean
  /** Seed text (restored draft), applied once on mount. */
  readonly initialText?: string
  /** Caret offset for the seed text (default: end). */
  readonly initialCaret?: number
  /** Fired on every content/cursor change with the full text, caret offset, origin, and kind. */
  readonly onChange: (
    text: string,
    caret: number,
    source: PromptChangeSource,
    kind: PromptChangeKind,
  ) => void
  /** Enter with no modifier and no open popover: submit. Returns true if consumed. */
  readonly onEnter: () => boolean
  /** ArrowUp on the first line with no popover: open history. Returns true if consumed. */
  readonly onArrowUp?: () => boolean
  /**
   * Fired after `setText` replaced the buffer via `model.setValue`, which clears
   * Monaco's undo/redo history outright. Hosts use it to reset non-text undo
   * stacks (images) whose versions refer to the discarded history.
   */
  readonly onDidResetHistory?: () => void
  /** IME composition start/end; the host defers remote draft applies while composing. */
  readonly onCompositionChange?: (composing: boolean) => void
  readonly onEditorReady?: (editor: monaco.editor.IStandaloneCodeEditor, ns: typeof monaco) => void
  /** Present when the workbench has Vim services; absent leaves the input a plain editor. */
  readonly vim?: PromptVimOptions | undefined
}

export function PromptMonacoEditor({
  handleRef,
  configService,
  contextKeyService,
  placeholder,
  autoFocus,
  initialText,
  initialCaret,
  onChange,
  onEnter,
  onArrowUp,
  onDidResetHistory,
  onCompositionChange,
  onEditorReady,
  vim,
}: PromptMonacoEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<monaco.editor.ITextModel | null>(null)
  const monacoRef = useRef<typeof monaco | null>(null)
  const trackerRef = useRef<PromptRefTracker | null>(null)

  // Keep callbacks in refs so the create-once effect reads the latest without
  // re-running (which would rebuild the editor).
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onEnterRef = useRef(onEnter)
  onEnterRef.current = onEnter
  const onArrowUpRef = useRef(onArrowUp)
  onArrowUpRef.current = onArrowUp
  const onDidResetHistoryRef = useRef(onDidResetHistory)
  onDidResetHistoryRef.current = onDidResetHistory
  const onCompositionChangeRef = useRef(onCompositionChange)
  onCompositionChangeRef.current = onCompositionChange
  const onEditorReadyRef = useRef(onEditorReady)
  onEditorReadyRef.current = onEditorReady
  const vimRef = useRef(vim)
  vimRef.current = vim

  const caretOffset = (): number => {
    const ed = editorRef.current
    const model = modelRef.current
    if (!ed || !model) return 0
    const pos = ed.getPosition()
    return pos ? model.getOffsetAt(pos) : 0
  }

  // Non-zero while an imperative method drives the model/cursor, so the change
  // and cursor listeners report `'program'` instead of `'user'`. A counter (not
  // a boolean) survives nested/synchronous edits.
  const programDepthRef = useRef(0)
  const runProgrammatic = (fn: () => void): void => {
    programDepthRef.current++
    try {
      fn()
    } finally {
      programDepthRef.current--
    }
  }

  const emitChange = (kind: PromptChangeKind, sourceOverride?: PromptChangeSource): void => {
    const model = modelRef.current
    if (!model) return
    const source: PromptChangeSource =
      sourceOverride ?? (programDepthRef.current > 0 ? 'program' : 'user')
    onChangeRef.current(model.getValue(), caretOffset(), source, kind)
  }

  useImperativeHandle(
    handleRef,
    (): PromptEditorHandle => ({
      focus: () => {
        const ed = editorRef.current
        if (!ed) return false
        ed.focus()
        return true
      },
      getText: () => modelRef.current?.getValue() ?? '',
      setText: (text, caret) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          if (!ed || !model) return
          if (model.getValue() !== text) {
            // setValue destroys every decoration and clears Monaco's undo/redo
            // stack, so any ref/image history keyed to the old text is dead.
            model.setValue(text)
            trackerRef.current?.clear()
            onDidResetHistoryRef.current?.()
          }
          const off = caret ?? text.length
          ed.setPosition(model.getPositionAt(off))
        }),
      setTextUndoable: (text, caret) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          if (!ed || !model) return
          if (model.getValue() !== text) {
            // Capture the cursor after the caller's reset placed it: undo then
            // returns to the pre-accept caret, not a mapped leftover position.
            const selections = ed.getSelections()
            model.pushStackElement()
            model.pushEditOperations(
              selections,
              [{ range: model.getFullModelRange(), text }],
              () => null,
            )
            model.pushStackElement()
            // History entries are plain text; pills tracked against the replaced
            // buffer are gone and must not survive as decorations.
            trackerRef.current?.clear()
          }
          const off = caret ?? text.length
          ed.setPosition(model.getPositionAt(off))
        }),
      clearHistory: () =>
        runProgrammatic(() => {
          const model = modelRef.current
          if (!model) return
          // setValue always flushes the command manager, even for the same text.
          model.setValue(model.getValue())
          trackerRef.current?.clear()
          onDidResetHistoryRef.current?.()
        }),
      getCaret: caretOffset,
      setCaret: (offset) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          if (!ed || !model) return
          ed.setPosition(model.getPositionAt(offset))
        }),
      setSelectionRange: (start, _end) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          if (!ed || !model) return
          ed.setPosition(model.getPositionAt(start))
        }),
      replaceRange: (start, end, insert) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          const m = monacoRef.current
          if (!ed || !model || !m) return
          const range = m.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end))
          model.applyEdits([{ range, text: insert, forceMoveMarkers: true }])
          ed.setPosition(model.getPositionAt(start + insert.length))
        }),
      isCaretOnFirstLine: () => {
        const ed = editorRef.current
        const pos = ed?.getPosition()
        if (!ed || !pos) return true
        // Compare the caret's visual top with the very first visual row. On a
        // soft-wrapped logical line 1, later visual rows sit lower, so ArrowUp
        // there should move up within the buffer — not open history.
        return ed.getTopForPosition(pos.lineNumber, pos.column) === ed.getTopForPosition(1, 1)
      },
      insertRef: (ref, start, end, trailingSpace = true) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          const tracker = trackerRef.current
          if (!ed || !model || !tracker) return
          // Fold the boundary space into the SAME edit: a second applyEdits
          // would sit outside the undo stack and split the pill from its space.
          const nextChar = model.getValue().slice(end, end + 1)
          const suffix = trailingSpace && (nextChar === '' || !/\s/.test(nextChar)) ? ' ' : ''
          const caret = tracker.insert(ref, start, end, {
            suffix,
            beforeCursorState: ed.getSelections(),
          })
          ed.setPosition(model.getPositionAt(caret))
        }),
      insertRefs: (refs, at) =>
        runProgrammatic(() => {
          const ed = editorRef.current
          const model = modelRef.current
          const tracker = trackerRef.current
          if (!ed || !model || !tracker || refs.length === 0) return
          let caret = at ?? caretOffset()
          tracker.beginUndoGroup()
          try {
            for (const ref of refs) {
              const nextChar = model.getValue().slice(caret, caret + 1)
              const suffix = nextChar === '' || !/\s/.test(nextChar) ? ' ' : ''
              caret = tracker.insert(ref, caret, caret, {
                suffix,
                beforeCursorState: ed.getSelections(),
              })
            }
          } finally {
            tracker.endUndoGroup()
          }
          ed.setPosition(model.getPositionAt(caret))
        }),
      listRefs: () => trackerRef.current?.list() ?? [],
      refAtClientPoint: (x, y) => {
        const ed = editorRef.current
        const model = modelRef.current
        if (!ed || !model) return undefined
        const position = ed.getTargetAtClientPoint(x, y)?.position
        if (!position) return undefined
        const offset = model.getOffsetAt(position)
        return trackerRef.current?.list().find((p) => p.start <= offset && offset < p.end)?.ref
      },
      restoreRefs: (placed) => runProgrammatic(() => trackerRef.current?.restore(placed)),
      clearRefs: () => runProgrammatic(() => trackerRef.current?.clear()),
      peek: () => {
        const editor = editorRef.current
        const ns = monacoRef.current
        return editor && ns ? { editor, ns } : null
      },
      getAlternativeVersionId: () => modelRef.current?.getAlternativeVersionId(),
    }),
    [],
  )

  useEffect(() => {
    let disposed = false
    let vimAttachment: VimAttachment | undefined
    let attachedVim: PromptVimOptions | undefined
    const disposables: monaco.IDisposable[] = []
    const mount = (m: typeof monaco): void => {
      if (disposed || !containerRef.current) return
      monacoRef.current = m
      // Give the prompt model a dedicated inmemory URI so IInlineCompletionService
      // can scope it ('session') apart from real file editors ('editor').
      const model = m.editor.createModel(
        initialText ?? '',
        'plaintext',
        m.Uri.parse(`inmemory://prompt/${nextPromptModelId++}`),
      )
      modelRef.current = model
      const fontSize = configService.get<number>('editor.fontSize') ?? 13
      const ed = createWorkbenchEditor(
        m,
        containerRef.current,
        {
          model,
          editContext: true,
          automaticLayout: true,
          fontSize,
          lineNumbers: 'off',
          glyphMargin: false,
          folding: false,
          minimap: { enabled: false },
          // A prose prompt input has no scopes to pin; sticky scroll here only
          // races model swaps/dispose and crashes in StickyScrollController
          // (modelPositionIsVisible → undefined line projection).
          stickyScroll: { enabled: false },
          lineDecorationsWidth: 0,
          lineNumbersMinChars: 0,
          overviewRulerLanes: 0,
          hideCursorInOverviewRuler: true,
          overviewRulerBorder: false,
          renderLineHighlight: 'none',
          scrollBeyondLastLine: false,
          wordWrap: 'on',
          wrappingStrategy: 'advanced',
          scrollbar: { vertical: 'auto', horizontal: 'hidden', useShadows: false },
          suggestOnTriggerCharacters: false,
          quickSuggestions: false,
          // The prompt owns its own target-specific menu (image / ref chips) and
          // has no general editor menu; Vim's `m` therefore reports Unsupported.
          contextmenu: false,
          occurrencesHighlight: 'off',
          selectionHighlight: false,
          matchBrackets: 'never',
          unicodeHighlight: PROMPT_UNICODE_HIGHLIGHT,
          // The host <div> owns resource drops (insert @-mention / attach image).
          // Leaving Monaco's own drop-into-editor on would let its default text
          // provider paste the raw `file:///…` uri-list into the buffer too, so a
          // dropped file lands twice. Turn both editor-level DnD behaviours off.
          dropIntoEditor: { enabled: false },
          dragAndDrop: false,
          padding: { top: 4, bottom: 4 },
          placeholder,
        },
        MonacoLoader.getOverrideServices(),
      )
      editorRef.current = ed
      disposables.push(MonacoLoader.trackEditorDispose(ed))
      const vimOptions = vimRef.current
      if (vimOptions !== undefined) {
        // Attach before the autoFocus below so the first focus already reports
        // the configured mode and the context keys settle synchronously.
        attachedVim = vimOptions
        vimAttachment = attachVim({
          editor: ed,
          surfaceKey: () => vimOptions.surfaceKey,
          configService,
          contextKeyService,
          vimModeService: vimOptions.vimModeService,
          inputMethodService: vimOptions.inputMethodService,
          executeCommand: vimOptions.executeCommand,
          // Read once per mount: the setting is the mode a newly opened prompt
          // starts in, and reopening a session input picks up later changes.
          defaultMode:
            configService.get<string>('vim.prompt.defaultMode') === 'insert' ? 'insert' : 'normal',
          // Idle Normal Escape leaves the input for the timeline, where j/k
          // continue browsing; `i` on the timeline comes back here.
          idleEscapeCommand: 'workbench.action.agent.focusTimeline',
          getLineHeight: () => ed.getOption(m.editor.EditorOption.lineHeight),
        })
      }
      const tracker = new PromptRefTracker(model, m, PILL_CLASS_NAME)
      trackerRef.current = tracker

      // On a genuine user edit, drop any pill the user broke (edited inside /
      // backspaced its edge). Skip while a programmatic write is in flight — the
      // tracker's own insert()/restore() must not be reconciled mid-operation.
      // Undo/redo reach the tracker via flags: undo must retire a collapsed pill
      // without deleting text (Monaco already applied the inverse edit), redo
      // must mount its decoration back when the change carries the pill text.
      disposables.push(
        ed.onDidChangeModelContent((e) => {
          const isUndoing = e.isUndoing === true
          const isRedoing = e.isRedoing === true
          if (programDepthRef.current === 0) {
            tracker.reconcile({
              isUndoing,
              isRedoing,
              isFlush: e.isFlush === true,
              changes: e.changes,
            })
          }
          emitChange('content', isUndoing ? 'undo' : isRedoing ? 'redo' : undefined)
        }),
      )
      disposables.push(ed.onDidChangeCursorPosition(() => emitChange('cursor')))
      disposables.push(ed.onDidCompositionStart(() => onCompositionChangeRef.current?.(true)))
      disposables.push(ed.onDidCompositionEnd(() => onCompositionChangeRef.current?.(false)))

      // Bridge Monaco text focus → the dedicated `acpPromptInputFocused` contextKey
      // (NOT `editorTextFocus`): commands gated on editorTextFocus (findWordAtCursor,
      // dirtyDiff, inline completion, …) all assume a real file editor is actionable,
      // so the prompt impersonating that key makes those bindings — including
      // VSCode-imported User-weight keys — steal keystrokes here while doing nothing.
      // With editContext: true the focus host is not a DOM-editable element, so the
      // global keybinding handler relies on this key to reserve native editing keys
      // (Delete/Backspace) for the prompt. The central derivation in
      // FocusContextKeyContribution also writes this key on every focus/active-window
      // change; these handlers are the fast path and must not clobber another
      // prompt (in this or another window) that still holds focus.
      const promptInputFocused = (): boolean =>
        isAcpPromptInputFocused(currentWorkbenchDocumentOrUndefined()?.activeElement ?? null)
      disposables.push(
        ed.onDidFocusEditorText(() => {
          if (isElementFocusedInActiveDocument(containerRef.current)) {
            contextKeyService.set('acpPromptInputFocused', true)
          }
        }),
      )
      disposables.push(
        ed.onDidBlurEditorText(() => {
          if (promptInputFocused()) return
          contextKeyService.set('acpPromptInputFocused', false)
        }),
      )

      // Deliberately no `editorFocus` bridge here, unlike FileEditor / LogOutputView:
      // that key is derived from the document's own focus events by
      // FocusContextKeyContribution, so it already covers this embedded editor. The
      // missing bridge used to leave `editorFocus` stuck true once the prompt held
      // focus, which swallowed the global Escape binding and broke "Escape returns to
      // the session input". Don't add one back — a per-editor write is what allowed
      // the stale value in the first place.

      // Auto-grow: size the container to the content between a 3-line floor and
      // a 16-line ceiling (past which Monaco's own scrollbar takes over). Mirrors
      // the old textarea's field-sizing min/max.
      const lineHeight = ed.getOption(m.editor.EditorOption.lineHeight)
      const minH = lineHeight * 3 + 8
      const maxH = lineHeight * 16 + 8
      const applyHeight = (): void => {
        const container = containerRef.current
        if (!container) return
        const h = Math.min(maxH, Math.max(minH, ed.getContentHeight() + 8))
        container.style.height = `${h}px`
      }
      disposables.push(ed.onDidContentSizeChange(() => applyHeight()))
      applyHeight()

      // ArrowUp on the first visual row opens prompt history. Registered as a
      // raw keydown listener (not addCommand) so it only fires from the top row
      // and lets Monaco move the cursor up within a soft-wrapped line elsewhere.
      //
      // Enter is handled here too, for the SAME scoping reason: a standalone
      // editor's `addCommand(KeyCode.Enter, …)` registers on Monaco's shared
      // StandaloneKeybindingService with no editor scope, so it fires for Enter
      // in EVERY Monaco editor — including file editors — and there it ran this
      // prompt's onEnter (submitting/swallowing), which is why pressing Enter in
      // a .ts file stopped inserting a newline once a session editor mounted.
      // A capture-phase keydown on THIS editor's own DOM node is naturally scoped.
      const dom = ed.getContainerDomNode()
      const keydownHandler = (e: KeyboardEvent): void => {
        // Enter (no modifier) submits unless a popover consumes it; Shift+Enter
        // (and other modifiers) fall through to Monaco as a newline. The popover
        // Accept command (gated on acpPromptPopupVisible) resolves first through
        // the global handler when a popover is open, so onEnter returns false
        // then and we let the key through.
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
          if (onEnterRef.current()) {
            e.preventDefault()
            e.stopPropagation()
          }
          return
        }
        // Tab accepts an inline completion when ghost text is showing, matching a
        // normal editor. With editContext: true Monaco's own Tab dispatch can't be
        // relied on to commit (see inlineCompletionActions.ts), so we drive the
        // commit command here. No ghost text → let Tab fall through to indent.
        if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
          if (isInlineSuggestionVisible(ed)) {
            // stopPropagation (not just preventDefault) is essential: this runs
            // in the capture phase, but Monaco's keybinding dispatch listens on
            // the same node in the bubble phase and ignores defaultPrevented, so
            // without stopping propagation Tab would also indent (a stray tab
            // after the accepted completion).
            e.preventDefault()
            e.stopPropagation()
            ed.trigger('keyboard', 'editor.action.inlineSuggest.commit', undefined)
          }
          return
        }
        if (e.key !== 'ArrowUp' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
        const pos = ed.getPosition()
        if (!pos) return
        if (ed.getTopForPosition(pos.lineNumber, pos.column) !== ed.getTopForPosition(1, 1)) return
        if (onArrowUpRef.current?.()) e.preventDefault()
      }
      dom.addEventListener('keydown', keydownHandler, true)
      disposables.push({ dispose: () => dom.removeEventListener('keydown', keydownHandler, true) })

      if (initialText) {
        const off = initialCaret ?? initialText.length
        ed.setPosition(model.getPositionAt(off))
      }
      if (autoFocus) ed.focus()
      onEditorReadyRef.current?.(ed, m)
      emitChange('content')
    }

    // Mount synchronously when Monaco is already loaded (reopening the panel,
    // and unit tests that preload it) so there's no empty-input flash; otherwise
    // wait for the lazy first load.
    const loaded = MonacoLoader.peek()
    if (loaded) mount(loaded)
    else void MonacoLoader.ensureInitialized().then(mount)

    // Capture the DOM node for the cleanup closure; this effect owns the editor
    // for the component's lifetime, so the ref cannot change underneath it.
    const ownContainer = containerRef.current
    return () => {
      disposed = true
      // The surface must stop routing strokes before its editor disappears;
      // then drop the mode memory so a fresh session input starts in Insert.
      vimAttachment?.dispose()
      if (attachedVim !== undefined) {
        attachedVim.vimModeService.forgetSurface(attachedVim.surfaceKey)
      }
      for (const d of disposables) d.dispose()
      trackerRef.current?.dispose()
      editorRef.current?.dispose()
      modelRef.current?.dispose()
      trackerRef.current = null
      editorRef.current = null
      modelRef.current = null
      monacoRef.current = null
      // onDidBlurEditorText may not fire before dispose, leaving
      // acpPromptInputFocused stuck true (see docs/development/commands-and-context-keys.md,
      // 「焦点类上下文键」). Clear it unless another prompt input in the active
      // document owns focus; also reconcile editorFocus against actual DOM focus
      // now that this prompt's Monaco editor is gone.
      const active = currentWorkbenchDocumentOrUndefined()?.activeElement ?? null
      const activeInOwnPrompt = ownContainer?.contains(active) ?? false
      if (!isAcpPromptInputFocused(active) || activeInOwnPrompt) {
        contextKeyService.set('acpPromptInputFocused', false)
      }
      queueMicrotask(() => syncEditorFocusContext(contextKeyService))
    }
    // Create once; theme/font live-updates handled by the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <div ref={containerRef} className={styles['promptEditorInner']} />
}
