/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Opt-in CodeMirror 6 session input. The document remains the raw Markdown
 *  string, so submit, drafts, @/# reference offsets and Vim line/column semantics
 *  keep working; live preview is painted as decorations over that text. This
 *  component is lazy-loaded by PromptInput and only mounted when
 *  `acp.prompt.richMarkdown.enabled` is on, leaving the Monaco path untouched.
 *--------------------------------------------------------------------------------------------*/

import { useContext, useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import type { IConfigurationService, IContextKeyService } from '@universe-editor/platform'
import { dragContainsResources } from '@universe-editor/workbench-ui'
import {
  defaultKeymap,
  history,
  isolateHistory,
  redo as cmRedo,
  undo as cmUndo,
  undoDepth,
} from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorSelection, EditorState, type Extension } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  keymap,
  placeholder as cmPlaceholder,
  type ViewUpdate,
} from '@codemirror/view'
import { attachVim, type VimAttachment } from '../../editor/vim/attachVim.js'
import { syncEditorFocusContext } from '../../../services/editor/editorFocus.js'
import {
  currentWorkbenchDocumentOrUndefined,
  isElementFocusedInActiveDocument,
} from '../../../services/windows/workbenchDocuments.js'
import { refDisplay, type PlacedRef } from '../../../services/acp/promptRef.js'
import { isAcpPromptInputFocused } from '../acpPromptSurface.js'
import { ServicesContext } from '../../useService.js'
import type {
  PromptChangeKind,
  PromptChangeSource,
  PromptEditorCommonProps,
  PromptEditorHandle,
} from '../promptEditorTypes.js'
import { promptExternalDecorations } from './promptDecorationBridge.js'
import {
  createPromptLivePreview,
  refreshPromptPreview,
  setPromptComposing,
} from './promptLivePreview.js'
import {
  addPromptRef,
  promptRefField,
  readPromptRefs,
  replacePromptRefs,
  type PromptRefEntry,
} from './promptRefField.js'
import { promptListKeybindings, promptListSelectionFilter } from './promptListEditing.js'
import { PromptVimAdapter, promptVimCursorExtension } from './promptVimAdapter.js'
import styles from './richPrompt.module.css'

export interface PromptRichEditorProps extends PromptEditorCommonProps {
  readonly handleRef: Ref<PromptEditorHandle>
  readonly configService: IConfigurationService
  readonly contextKeyService: IContextKeyService
}

interface VersionTracker {
  current: number
  next: number
  readonly byDepth: Map<number, number>
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function caretOnFirstVisualLine(view: EditorView): boolean {
  const head = view.state.selection.main.head
  const coords = view.coordsAtPos(head)
  if (coords === null) return head <= view.state.doc.line(1).to
  return Math.abs(coords.top - view.documentTop) < 1
}

export function PromptRichEditor({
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
}: PromptRichEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const services = useContext(ServicesContext)
  const servicesRef = useRef(services)
  servicesRef.current = services
  const viewRef = useRef<EditorView | null>(null)
  const adapterRef = useRef<PromptVimAdapter | null>(null)
  const extensionsRef = useRef<readonly Extension[] | null>(null)
  const disposedRef = useRef(false)
  const programDepthRef = useRef(0)
  const versionRef = useRef<VersionTracker>({ current: 0, next: 1, byDepth: new Map([[0, 0]]) })
  const notifyingUpdateRef = useRef(false)
  const scheduleHeightRef = useRef<() => void>(() => undefined)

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

  const fontSize = configService.get<number>('editor.fontSize') ?? 13
  const fontFamily = configService.get<string>('editor.fontFamily')
  const lineHeight = Math.ceil(fontSize * 1.5)
  const minHeight = lineHeight * 3 + 8
  const maxHeight = lineHeight * 16 + 8

  const emitChange = (kind: PromptChangeKind, source: PromptChangeSource): void => {
    const view = viewRef.current
    if (view === null) return
    onChangeRef.current(view.state.doc.toString(), view.state.selection.main.head, source, kind)
  }

  const runProgrammatic = (fn: () => void): void => {
    programDepthRef.current++
    try {
      fn()
    } finally {
      programDepthRef.current--
    }
  }

  // The host reacts to `onChange` (e.g. typing `@@` opens a picker and calls
  // setText). Firing that during CM6's update listener must not mutate the view
  // re-entrantly, so defer those calls to a microtask.
  const runHandleAction = (fn: () => void): void => {
    if (notifyingUpdateRef.current) {
      queueMicrotask(() => {
        if (disposedRef.current) return
        runProgrammatic(fn)
      })
      return
    }
    runProgrammatic(fn)
  }

  // `view.setState` (history reset) bypasses update listeners; give the new
  // state its own alternative version so image undo cannot match a stale one.
  const noteVersionReset = (): void => {
    const view = viewRef.current
    if (view === null) return
    const tracker = versionRef.current
    const depth = undoDepth(view.state)
    const version = tracker.next++
    for (const key of [...tracker.byDepth.keys()]) {
      if (key > depth) tracker.byDepth.delete(key)
    }
    tracker.byDepth.set(depth, version)
    tracker.current = version
  }

  useImperativeHandle(
    handleRef,
    (): PromptEditorHandle => ({
      focus: () => {
        const view = viewRef.current
        if (view === null) return false
        view.focus()
        return true
      },
      getText: () => viewRef.current?.state.doc.toString() ?? '',
      setText: (text, caret) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          const offset = clamp(caret ?? text.length, 0, text.length)
          if (view.state.doc.toString() !== text) {
            rebuildState(view, text, offset)
            noteVersionReset()
            onDidResetHistoryRef.current?.()
            adapterRef.current?.notifyContentChanged()
            scheduleHeightRef.current()
            emitChange('content', 'program')
          } else {
            view.dispatch({ selection: { anchor: offset } })
          }
        }),
      setTextUndoable: (text, caret) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          const offset = clamp(caret ?? text.length, 0, text.length)
          if (view.state.doc.toString() !== text) {
            view.dispatch({
              changes: { from: 0, to: view.state.doc.length, insert: text },
              selection: { anchor: offset },
              annotations: isolateHistory.of('full'),
              effects: replacePromptRefs.of(null),
            })
          } else {
            view.dispatch({ selection: { anchor: offset } })
          }
        }),
      clearHistory: () =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          rebuildState(view, view.state.doc.toString(), view.state.selection.main.head)
          noteVersionReset()
          onDidResetHistoryRef.current?.()
          adapterRef.current?.notifyContentChanged()
          scheduleHeightRef.current()
          emitChange('content', 'program')
        }),
      getCaret: () => viewRef.current?.state.selection.main.head ?? 0,
      setCaret: (offset) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          view.dispatch({ selection: { anchor: clamp(offset, 0, view.state.doc.length) } })
        }),
      setSelectionRange: (start) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          view.dispatch({ selection: { anchor: clamp(start, 0, view.state.doc.length) } })
        }),
      replaceRange: (start, end, insert) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          const length = view.state.doc.length
          const from = clamp(start, 0, length)
          const to = clamp(end, from, length)
          view.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length },
          })
        }),
      isCaretOnFirstLine: () => {
        const view = viewRef.current
        if (view === null) return true
        return caretOnFirstVisualLine(view)
      },
      insertRef: (ref, start, end, trailingSpace = true) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          const length = view.state.doc.length
          const from = clamp(start, 0, length)
          const to = clamp(end, from, length)
          const next = view.state.doc.sliceString(to, Math.min(length, to + 1))
          const suffix = trailingSpace && (next === '' || !/\s/.test(next)) ? ' ' : ''
          const display = refDisplay(ref)
          const insert = display + suffix
          view.dispatch({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length },
            annotations: isolateHistory.of('full'),
            effects: addPromptRef.of({ ref, from, to: from + display.length, snapshot: display }),
          })
        }),
      insertRefs: (refs, at) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null || refs.length === 0) return
          let caret = clamp(at ?? view.state.selection.main.head, 0, view.state.doc.length)
          view.dispatch({ annotations: isolateHistory.of('before') })
          for (const ref of refs) {
            const length = view.state.doc.length
            const next = view.state.doc.sliceString(caret, Math.min(length, caret + 1))
            const suffix = next === '' || !/\s/.test(next) ? ' ' : ''
            const display = refDisplay(ref)
            const insert = display + suffix
            view.dispatch({
              changes: { from: caret, to: caret, insert },
              selection: { anchor: caret + insert.length },
              effects: addPromptRef.of({
                ref,
                from: caret,
                to: caret + display.length,
                snapshot: display,
              }),
            })
            caret += insert.length
          }
          view.dispatch({ annotations: isolateHistory.of('after') })
        }),
      listRefs: () => {
        const view = viewRef.current
        if (view === null) return []
        return readPromptRefs(view.state).map(
          (entry): PlacedRef => ({ ref: entry.ref, start: entry.from, end: entry.to }),
        )
      },
      refAtClientPoint: (x, y) => {
        const view = viewRef.current
        if (view === null) return undefined
        const offset = view.posAtCoords({ x, y })
        if (offset === null) return undefined
        return readPromptRefs(view.state).find((entry) => entry.from <= offset && offset < entry.to)
          ?.ref
      },
      restoreRefs: (placed) =>
        runHandleAction(() => {
          const view = viewRef.current
          if (view === null) return
          const text = view.state.doc.toString()
          const candidates = [...placed]
            .filter((entry) => Number.isInteger(entry.start) && entry.start >= 0)
            .sort((a, b) => a.start - b.start)
          const entries: PromptRefEntry[] = []
          let lastEnd = -1
          for (const entry of candidates) {
            const snapshot = refDisplay(entry.ref)
            if (snapshot.length === 0) continue
            const end = entry.start + snapshot.length
            if (entry.start < lastEnd) continue
            if (end > text.length || text.slice(entry.start, end) !== snapshot) continue
            entries.push({ ref: entry.ref, from: entry.start, to: end, snapshot })
            lastEnd = end
          }
          view.dispatch({ effects: replacePromptRefs.of(entries) })
        }),
      clearRefs: () =>
        runHandleAction(() => {
          viewRef.current?.dispatch({ effects: replacePromptRefs.of(null) })
        }),
      getAlternativeVersionId: () => versionRef.current.current,
    }),
    // Handle methods read refs and stable helpers; the editor lives in the mount effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  function rebuildState(view: EditorView, text: string, caret: number): void {
    const extensions = extensionsRef.current
    if (extensions === null) return
    view.setState(
      EditorState.create({
        doc: text,
        selection: EditorSelection.single(clamp(caret, 0, text.length)),
        extensions,
      }),
    )
  }

  useEffect(() => {
    disposedRef.current = false
    programDepthRef.current = 0
    notifyingUpdateRef.current = false
    versionRef.current = { current: 0, next: 1, byDepth: new Map([[0, 0]]) }
    const host = hostRef.current
    if (host === null) return
    let disposed = false
    let vimAttachment: VimAttachment | undefined
    let attachedVim = vimRef.current
    let resizeObserver: ResizeObserver | null = null

    const applyHeight = (contentHeight: number): void => {
      const container = hostRef.current
      if (container === null) return
      const height = Math.min(maxHeight, Math.max(minHeight, contentHeight + 8))
      container.style.height = `${height}px`
    }

    // `view.setState` discards queued measure requests, so do not gate this on
    // a local pending flag — re-queueing the same request is deduplicated by CM6.
    const heightRequest = {
      read: (measuredView: EditorView): number => measuredView.contentHeight,
      write: (contentHeight: number): void => {
        if (!disposed) applyHeight(contentHeight)
      },
    }
    const scheduleHeight = (): void => {
      const view = viewRef.current
      if (view === null) return
      view.requestMeasure(heightRequest)
    }
    scheduleHeightRef.current = scheduleHeight

    const noteVersion = (update: ViewUpdate): void => {
      if (!update.docChanged) return
      const tracker = versionRef.current
      const depth = undoDepth(update.state)
      const isUndo = update.transactions.some((tr) => tr.isUserEvent('undo'))
      const isRedo = update.transactions.some((tr) => tr.isUserEvent('redo'))
      if (isUndo || isRedo) {
        const version = tracker.byDepth.get(depth) ?? tracker.current
        tracker.current = version
        tracker.byDepth.set(depth, version)
        return
      }
      const version = tracker.next++
      for (const key of [...tracker.byDepth.keys()]) {
        if (key > depth) tracker.byDepth.delete(key)
      }
      tracker.byDepth.set(depth, version)
      tracker.current = version
    }

    const handleUpdate = (update: ViewUpdate): void => {
      if (disposedRef.current) return
      noteVersion(update)
      if (update.docChanged || update.selectionSet) {
        const source: PromptChangeSource =
          programDepthRef.current > 0
            ? 'program'
            : update.transactions.some((tr) => tr.isUserEvent('undo'))
              ? 'undo'
              : update.transactions.some((tr) => tr.isUserEvent('redo'))
                ? 'redo'
                : 'user'
        notifyingUpdateRef.current = true
        try {
          onChangeRef.current(
            update.state.doc.toString(),
            update.state.selection.main.head,
            source,
            update.docChanged ? 'content' : 'cursor',
          )
        } finally {
          notifyingUpdateRef.current = false
        }
      }
      adapterRef.current?.handleUpdate(update)
      if (update.docChanged || update.geometryChanged) scheduleHeight()
    }

    const extensions: Extension[] = [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      promptVimCursorExtension,
      promptListSelectionFilter,
      EditorState.allowMultipleSelections.of(true),
      markdown({
        base: markdownLanguage,
        addKeymap: false,
        completeHTMLTags: false,
        pasteURLAsLink: false,
      }),
      promptRefField,
      ...promptExternalDecorations,
      createPromptLivePreview({ getServices: () => servicesRef.current }),
      cmPlaceholder(placeholder),
      keymap.of([
        ...promptListKeybindings,
        ...defaultKeymap,
        { key: 'Mod-z', run: cmUndo, preventDefault: true },
        { key: 'Mod-y', run: cmRedo, preventDefault: true },
        { key: 'Mod-Shift-z', run: cmRedo, preventDefault: true },
      ]),
      EditorView.updateListener.of(handleUpdate),
      // The host owns resource drops (attach image / insert @-mention). CM6's
      // built-in drop handler would read the file as text and insert it first;
      // returning true from a plugin handler stops it while still letting the
      // drop bubble to PromptInput's React handler.
      EditorView.domEventHandlers({
        drop: (event, _view) => {
          const transfer = event.dataTransfer
          return transfer !== null && dragContainsResources(transfer)
        },
      }),
      EditorView.contentAttributes.of({
        'aria-label': placeholder,
        spellcheck: 'false',
        autocorrect: 'off',
        autocapitalize: 'off',
      }),
    ]
    extensionsRef.current = extensions

    const seedText = initialText ?? ''
    const view = new EditorView({
      state: EditorState.create({
        doc: seedText,
        selection: EditorSelection.single(
          clamp(initialCaret ?? seedText.length, 0, seedText.length),
        ),
        extensions,
      }),
      parent: host,
    })
    viewRef.current = view
    const adapter = new PromptVimAdapter(view)
    adapterRef.current = adapter

    const promptInputFocused = (): boolean =>
      isAcpPromptInputFocused(currentWorkbenchDocumentOrUndefined()?.activeElement ?? null)
    const onFocus = (): void => {
      if (isElementFocusedInActiveDocument(host)) {
        contextKeyService.set('acpPromptInputFocused', true)
      }
    }
    const onBlur = (): void => {
      if (promptInputFocused()) return
      contextKeyService.set('acpPromptInputFocused', false)
    }
    const onCompositionStart = (): void => {
      onCompositionChangeRef.current?.(true)
      view.dispatch({ effects: setPromptComposing.of(true) })
    }
    const onCompositionEnd = (): void => {
      onCompositionChangeRef.current?.(false)
      queueMicrotask(() => {
        if (!disposed) {
          view.dispatch({
            effects: [setPromptComposing.of(false), refreshPromptPreview.of(null)],
          })
        }
      })
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        if (onEnterRef.current()) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (
        event.key !== 'ArrowUp' ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return
      }
      if (!caretOnFirstVisualLine(view)) return
      if (onArrowUpRef.current?.()) event.preventDefault()
    }

    view.contentDOM.addEventListener('focus', onFocus)
    view.contentDOM.addEventListener('blur', onBlur)
    view.contentDOM.addEventListener('compositionstart', onCompositionStart)
    view.contentDOM.addEventListener('compositionend', onCompositionEnd)
    view.dom.addEventListener('keydown', onKeyDown, true)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleHeight())
      resizeObserver.observe(view.contentDOM)
    }

    const vimOptions = vimRef.current
    if (vimOptions !== undefined) {
      attachedVim = vimOptions
      vimAttachment = attachVim({
        editor: adapter,
        surfaceKey: () => vimOptions.surfaceKey,
        configService,
        contextKeyService,
        vimModeService: vimOptions.vimModeService,
        inputMethodService: vimOptions.inputMethodService,
        executeCommand: vimOptions.executeCommand,
        defaultMode:
          configService.get<string>('vim.prompt.defaultMode') === 'insert' ? 'insert' : 'normal',
        idleEscapeCommand: 'workbench.action.agent.focusTimeline',
        getLineHeight: () => lineHeight,
      })
    }

    scheduleHeight()
    if (autoFocus) view.focus()
    // Report ready after the effect settles. In StrictMode the first mount is
    // immediately torn down; this lets the cancelled task skip consuming the
    // host's one-shot switch seed / pending remote draft on a dead view.
    queueMicrotask(() => {
      if (disposed) return
      onEditorReadyRef.current?.()
      emitChange('content', 'user')
    })

    return () => {
      disposed = true
      disposedRef.current = true
      scheduleHeightRef.current = () => undefined
      vimAttachment?.dispose()
      if (attachedVim !== undefined) {
        attachedVim.vimModeService.forgetSurface(attachedVim.surfaceKey)
      }
      resizeObserver?.disconnect()
      view.contentDOM.removeEventListener('focus', onFocus)
      view.contentDOM.removeEventListener('blur', onBlur)
      view.contentDOM.removeEventListener('compositionstart', onCompositionStart)
      view.contentDOM.removeEventListener('compositionend', onCompositionEnd)
      view.dom.removeEventListener('keydown', onKeyDown, true)
      adapter.dispose()
      adapterRef.current = null
      view.destroy()
      viewRef.current = null
      const active = currentWorkbenchDocumentOrUndefined()?.activeElement ?? null
      const activeInOwnPrompt = host.contains(active)
      if (!isAcpPromptInputFocused(active) || activeInOwnPrompt) {
        contextKeyService.set('acpPromptInputFocused', false)
      }
      queueMicrotask(() => syncEditorFocusContext(contextKeyService))
    }
    // Create once; the editor owns its state for the component's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const style = fontFamily === undefined ? { fontSize } : { fontSize, fontFamily }

  return (
    <div
      ref={hostRef}
      className={styles['richPromptEditor']}
      style={style}
      data-testid="acp-rich-prompt-editor"
    />
  )
}
