/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Structural adapter from the Vim core's Monaco-shaped `VimEditor` contract to
 *  a CodeMirror 6 `EditorView`. Motions/operators/search/visual state stay in the
 *  shared core; this file only translates positions, edits, geometry, overlays
 *  and DOM events. Lines/columns stay 1-based like Monaco so every core algorithm
 *  (and its tests) works unchanged.
 *--------------------------------------------------------------------------------------------*/

import { isolateHistory, redo as cmRedo, undo as cmUndo } from '@codemirror/commands'
import {
  EditorSelection,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from '@codemirror/state'
import { EditorView, type ViewUpdate } from '@codemirror/view'
import type { monaco } from '../../editor/monaco/MonacoLoader.js'
import type {
  VimEdit,
  VimEditor,
  VimEditorSelection,
  VimMonacoPosition,
  VimRange,
  VimSelection,
  VimTextModel,
} from '../../editor/vim/vimTypes.js'
import { createPromptDecorationsCollection } from './promptDecorationBridge.js'

type Listener = () => void

const NOOP_DISPOSABLE = { dispose: (): void => undefined }

const setVimBlockCursor = StateEffect.define<boolean>()

const vimBlockCursorField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    let next = value
    for (const effect of tr.effects) {
      if (effect.is(setVimBlockCursor)) next = effect.value
    }
    return next
  },
  provide: (field) =>
    EditorView.editorAttributes.from(field, (block) =>
      block ? { class: 'acp-prompt-vim-cursor-block' } : {},
    ),
})

/** Must be in the view's extensions so cursor-style changes survive CM6 attr updates. */
export const promptVimCursorExtension: Extension = vimBlockCursorField

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function positionToOffset(doc: Text, lineNumber: number, column: number): number {
  const lineNo = clamp(lineNumber, 1, doc.lines)
  const line = doc.line(lineNo)
  return line.from + clamp(column, 1, line.length + 1) - 1
}

function offsetToPosition(doc: Text, offset: number): VimMonacoPosition {
  const pos = clamp(offset, 0, doc.length)
  const line = doc.lineAt(pos)
  return { lineNumber: line.number, column: pos - line.from + 1 }
}

function offsetToRange(doc: Text, from: number, to: number): VimRange {
  const start = offsetToPosition(doc, Math.min(from, to))
  const end = offsetToPosition(doc, Math.max(from, to))
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column,
  }
}

interface EditorScrollPayload {
  readonly to: 'up' | 'down'
  readonly by: 'wrappedLine' | 'line' | 'page' | 'halfPage'
  readonly value: number
  readonly revealCursor?: boolean
}

interface SimpleChange {
  from: number
  to: number
  insert: string
}

/** Sort edits and fold duplicate insertions at one offset into one change. */
function normalizeChanges(changes: readonly SimpleChange[]): SimpleChange[] {
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: SimpleChange[] = []
  for (const change of sorted) {
    const last = merged[merged.length - 1]
    if (
      last !== undefined &&
      last.from === last.to &&
      change.from === change.to &&
      last.from === change.from
    ) {
      last.insert += change.insert
      continue
    }
    if (last !== undefined && change.from < last.to) continue
    merged.push({ ...change })
  }
  return merged
}

function leadingIndent(lineText: string): string {
  return /^[ \t]*/.exec(lineText)?.[0] ?? ''
}

interface RevealLinePayload {
  readonly lineNumber: number
  readonly at: 'top' | 'center' | 'bottom'
}

export class PromptVimAdapter implements VimEditor, VimTextModel {
  private readonly focusListeners = new Set<Listener>()
  private readonly blurListeners = new Set<Listener>()
  private readonly contentListeners = new Set<Listener>()
  private readonly compositionStartListeners = new Set<Listener>()
  private readonly compositionEndListeners = new Set<Listener>()
  private readonly scrollListeners = new Set<Listener>()
  private readonly layoutListeners = new Set<Listener>()
  private readonly resizeObserver: ResizeObserver | null
  private overlayLayer: HTMLDivElement | null = null
  private blockCursor = false
  private disposed = false

  constructor(private readonly view: EditorView) {
    const dom = view.contentDOM
    dom.addEventListener('focus', this.onFocus)
    dom.addEventListener('blur', this.onBlur)
    dom.addEventListener('compositionstart', this.onCompositionStart)
    dom.addEventListener('compositionend', this.onCompositionEnd)
    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
    this.resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.onLayout())
    this.resizeObserver?.observe(view.dom)
  }

  // -- VimTextModel ---------------------------------------------------------

  getLineCount(): number {
    return this.view.state.doc.lines
  }

  getLineContent(lineNumber: number): string {
    const doc = this.view.state.doc
    if (lineNumber < 1 || lineNumber > doc.lines) return ''
    return doc.line(lineNumber).text
  }

  getValueInRange(range: VimRange): string {
    const doc = this.view.state.doc
    const from = positionToOffset(doc, range.startLineNumber, range.startColumn)
    const to = positionToOffset(doc, range.endLineNumber, range.endColumn)
    return doc.sliceString(Math.min(from, to), Math.max(from, to))
  }

  getEOL(): string {
    return '\n'
  }

  // -- VimEditor ------------------------------------------------------------

  getModel(): VimTextModel | null {
    return this
  }

  getSelections(): readonly VimEditorSelection[] | null {
    const doc = this.view.state.doc
    return this.view.state.selection.ranges.map((range) => {
      const anchor = offsetToPosition(doc, range.anchor)
      const head = offsetToPosition(doc, range.head)
      const bounds = offsetToRange(doc, range.anchor, range.head)
      return {
        ...bounds,
        selectionStartLineNumber: anchor.lineNumber,
        selectionStartColumn: anchor.column,
        positionLineNumber: head.lineNumber,
        positionColumn: head.column,
      }
    })
  }

  setPosition(position: VimMonacoPosition, _source?: string): void {
    const doc = this.view.state.doc
    const offset = positionToOffset(doc, position.lineNumber, position.column)
    this.view.dispatch({ selection: { anchor: offset } })
  }

  setSelections(selections: VimSelection[], _source?: string): void {
    if (selections.length === 0) return
    const doc = this.view.state.doc
    const ranges = selections.map((selection) =>
      EditorSelection.range(
        positionToOffset(doc, selection.selectionStartLineNumber, selection.selectionStartColumn),
        positionToOffset(doc, selection.positionLineNumber, selection.positionColumn),
      ),
    )
    this.view.dispatch({ selection: EditorSelection.create(ranges, 0) })
  }

  executeEdits(_source: string, edits: readonly VimEdit[]): boolean {
    const doc = this.view.state.doc
    const changes: SimpleChange[] = []
    for (const edit of edits) {
      const from = positionToOffset(doc, edit.range.startLineNumber, edit.range.startColumn)
      const to = positionToOffset(doc, edit.range.endLineNumber, edit.range.endColumn)
      changes.push({
        from: Math.min(from, to),
        to: Math.max(from, to),
        insert: edit.text ?? '',
      })
    }
    const normalized = normalizeChanges(changes)
    if (normalized.length === 0) return false
    this.view.dispatch({ changes: normalized, userEvent: 'input' })
    return true
  }

  pushUndoStop(): boolean {
    // CM6 groups adjacent transactions by time; an isolate annotation makes the
    // next change its own undo step, matching Monaco's pushStackElement.
    this.view.dispatch({ annotations: isolateHistory.of('before') })
    return true
  }

  trigger(_source: string, handlerId: string, payload: unknown): void {
    switch (handlerId) {
      case 'undo':
        cmUndo(this.view)
        return
      case 'redo':
        cmRedo(this.view)
        return
      case 'editorScroll': {
        const scroll = payload as EditorScrollPayload | null
        if (scroll === null) return
        const value = Math.max(1, scroll.value)
        const viewportHeight = this.view.scrollDOM.clientHeight || this.view.dom.clientHeight
        const unit = this.view.defaultLineHeight
        let amount: number
        if (scroll.by === 'page' || scroll.by === 'halfPage') {
          const page = viewportHeight > 0 ? viewportHeight : unit * 20
          amount = page * (scroll.by === 'halfPage' ? 0.5 : 1) * value
        } else {
          amount = value * unit
        }
        const current = this.view.scrollDOM.scrollTop
        this.setScrollTop(current + (scroll.to === 'down' ? amount : -amount))
        if (scroll.revealCursor) {
          const head = this.view.state.selection.main.head
          this.view.dispatch({ effects: EditorView.scrollIntoView(head, { y: 'nearest' }) })
        }
        return
      }
      case 'revealLine': {
        const reveal = payload as RevealLinePayload | null
        if (reveal === null) return
        const doc = this.view.state.doc
        const line = doc.line(clamp(reveal.lineNumber + 1, 1, doc.lines))
        this.view.dispatch({
          effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
        })
        return
      }
      case 'editor.action.insertLineAfter':
        this.insertLine(true)
        return
      case 'editor.action.insertLineBefore':
        this.insertLine(false)
        return
      case 'editor.action.indentLines':
        this.shiftSelectedLines('in')
        return
      case 'editor.action.outdentLines':
        this.shiftSelectedLines('out')
        return
      case 'deleteLeft':
      case 'deleteRight':
        this.deleteAtSelections(handlerId === 'deleteLeft' ? 'left' : 'right')
        return
      case 'type': {
        const text =
          typeof payload === 'object' && payload !== null && 'text' in payload
            ? (payload as { text?: unknown }).text
            : undefined
        if (typeof text === 'string') this.insertAtSelections(text)
        return
      }
      case 'tab':
        this.tabAtSelections()
        return
      default:
        // Editor actions (hover, symbol navigation, folds, inline suggest)
        // either do not exist in the prompt or have no CM6 counterpart yet.
        return
    }
  }

  revealPosition(position: VimMonacoPosition, _scrollType?: number): void {
    const doc = this.view.state.doc
    const offset = positionToOffset(doc, position.lineNumber, position.column)
    this.view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'nearest' }) })
  }

  revealPositionInCenterIfOutsideViewport(position: VimMonacoPosition, _scrollType?: number): void {
    const doc = this.view.state.doc
    const offset = positionToOffset(doc, position.lineNumber, position.column)
    const coords = this.view.coordsAtPos(offset)
    const rect = this.view.scrollDOM.getBoundingClientRect()
    if (coords !== null && coords.top >= rect.top && coords.bottom <= rect.bottom) return
    this.view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: 'center' }) })
  }

  getTopForLineNumber(lineNumber: number): number {
    const doc = this.view.state.doc
    return this.view.lineBlockAt(doc.line(clamp(lineNumber, 1, doc.lines)).from).top
  }

  getBottomForLineNumber(lineNumber: number): number {
    const doc = this.view.state.doc
    return this.view.lineBlockAt(doc.line(clamp(lineNumber, 1, doc.lines)).from).bottom
  }

  getTopForPosition(lineNumber: number, column: number): number {
    const doc = this.view.state.doc
    const offset = positionToOffset(doc, lineNumber, column)
    const coords = this.view.coordsAtPos(offset)
    if (coords !== null) return coords.top - this.view.documentTop
    return this.view.lineBlockAt(offset).top
  }

  getScrolledVisiblePosition(
    position: VimMonacoPosition,
  ): { readonly top: number; readonly left: number; readonly height: number } | null {
    const doc = this.view.state.doc
    const offset = positionToOffset(doc, position.lineNumber, position.column)
    const coords = this.view.coordsAtPos(offset)
    if (coords === null) return null
    const rect = this.view.dom.getBoundingClientRect()
    return {
      top: coords.top - rect.top,
      left: coords.left - rect.left,
      height: coords.bottom - coords.top,
    }
  }

  onDidScrollChange(listener: Listener): { dispose(): void } {
    return this.addListener(this.scrollListeners, listener)
  }

  onDidLayoutChange(listener: Listener): { dispose(): void } {
    return this.addListener(this.layoutListeners, listener)
  }

  setScrollTop(scrollTop: number, _scrollType?: number): void {
    this.view.scrollDOM.scrollTop = Math.max(0, scrollTop)
  }

  getLayoutInfo(): { height: number; wrappingColumn?: number } {
    return {
      height: this.view.scrollDOM.clientHeight || this.view.dom.clientHeight,
      wrappingColumn: 1,
    }
  }

  getContribution<T extends monaco.editor.IEditorContribution>(_id: string): T | null {
    return null
  }

  getVisibleRanges(): readonly VimRange[] {
    const doc = this.view.state.doc
    return this.view.visibleRanges.map((range) => offsetToRange(doc, range.from, range.to))
  }

  getContainerDomNode(): HTMLElement {
    return this.view.dom
  }

  updateOptions(options: monaco.editor.IEditorOptions): void {
    if (options.cursorStyle === undefined) return
    this.blockCursor = options.cursorStyle === 'block'
    this.syncBlockCursor()
  }

  private syncBlockCursor(): void {
    if (this.view.state.field(vimBlockCursorField, false) === undefined) {
      this.view.dom.classList.toggle('acp-prompt-vim-cursor-block', this.blockCursor)
      return
    }
    if (this.view.state.field(vimBlockCursorField) !== this.blockCursor) {
      this.view.dispatch({ effects: setVimBlockCursor.of(this.blockCursor) })
    }
  }

  onDidFocusEditorText(listener: Listener): { dispose(): void } {
    return this.addListener(this.focusListeners, listener)
  }

  onDidBlurEditorText(listener: Listener): { dispose(): void } {
    return this.addListener(this.blurListeners, listener)
  }

  onDidCompositionStart(listener: Listener): { dispose(): void } {
    return this.addListener(this.compositionStartListeners, listener)
  }

  onDidCompositionEnd(listener: Listener): { dispose(): void } {
    return this.addListener(this.compositionEndListeners, listener)
  }

  onDidChangeModel(_listener: Listener): { dispose(): void } {
    // One document per prompt editor; the model never changes.
    return NOOP_DISPOSABLE
  }

  onDidChangeModelContent(listener: Listener): { dispose(): void } {
    return this.addListener(this.contentListeners, listener)
  }

  focus(): void {
    this.view.focus()
  }

  addOverlayWidget(widget: monaco.editor.IOverlayWidget): void {
    const layer = this.ensureOverlayLayer()
    const node = widget.getDomNode()
    node.style.position = 'absolute'
    node.style.top = ''
    node.style.right = ''
    node.style.bottom = ''
    node.style.left = ''
    node.style.transform = ''
    const preference = widget.getPosition?.()?.preference ?? null
    if (typeof preference === 'number') {
      if (preference === 0) {
        node.style.top = '0'
        node.style.right = '0'
      } else if (preference === 1) {
        node.style.bottom = '0'
        node.style.right = '0'
      } else if (preference === 2) {
        node.style.top = '0'
        node.style.left = '50%'
        node.style.transform = 'translateX(-50%)'
      }
    } else if (typeof preference === 'object' && preference !== null) {
      node.style.top = `${preference.top}px`
      node.style.left = `${preference.left}px`
    }
    layer.appendChild(node)
  }

  removeOverlayWidget(widget: monaco.editor.IOverlayWidget): void {
    widget.getDomNode().remove()
  }

  createDecorationsCollection(
    decorations?: monaco.editor.IModelDeltaDecoration[],
  ): monaco.editor.IEditorDecorationsCollection {
    const collection = createPromptDecorationsCollection(this.view)
    if (decorations !== undefined && decorations.length > 0) collection.set(decorations)
    return collection
  }

  // -- Wiring from PromptRichEditor ----------------------------------------

  /**
   * Feed one CM6 update into the Vim controller's Monaco-shaped events. Content
   * listeners are deferred: the controller reacts by dispatching decorations or
   * selections, which CM6 forbids while an update is in flight.
   */
  handleUpdate(update: ViewUpdate): void {
    if (!update.docChanged) return
    queueMicrotask(() => {
      if (this.disposed) return
      for (const listener of [...this.contentListeners]) listener()
    })
  }

  /** `view.setState` does not run update listeners; history resets call this. */
  notifyContentChanged(): void {
    if (this.disposed) return
    this.syncBlockCursor()
    queueMicrotask(() => {
      if (this.disposed) return
      for (const listener of [...this.contentListeners]) listener()
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const dom = this.view.contentDOM
    dom.removeEventListener('focus', this.onFocus)
    dom.removeEventListener('blur', this.onBlur)
    dom.removeEventListener('compositionstart', this.onCompositionStart)
    dom.removeEventListener('compositionend', this.onCompositionEnd)
    this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
    this.resizeObserver?.disconnect()
    this.overlayLayer?.remove()
    this.overlayLayer = null
    this.focusListeners.clear()
    this.blurListeners.clear()
    this.contentListeners.clear()
    this.compositionStartListeners.clear()
    this.compositionEndListeners.clear()
    this.scrollListeners.clear()
    this.layoutListeners.clear()
  }

  // -- internals ------------------------------------------------------------

  private dispatchChanges(changes: readonly SimpleChange[], userEvent: string): boolean {
    const normalized = normalizeChanges(changes)
    if (normalized.length === 0) return false
    const state = this.view.state
    const changeSet = state.changes(normalized)
    const selection = EditorSelection.create(
      state.selection.ranges.map((range) =>
        EditorSelection.cursor(changeSet.mapPos(range.from, 1)),
      ),
    )
    this.view.dispatch({ changes: normalized, selection, userEvent })
    return true
  }

  private insertAtSelections(text: string): boolean {
    if (text.length === 0) return false
    return this.dispatchChanges(
      this.view.state.selection.ranges.map((range) => ({
        from: range.from,
        to: range.to,
        insert: text,
      })),
      'input.type',
    )
  }

  private deleteAtSelections(direction: 'left' | 'right'): boolean {
    const state = this.view.state
    const changes: SimpleChange[] = []
    for (const range of state.selection.ranges) {
      if (!range.empty) {
        changes.push({ from: range.from, to: range.to, insert: '' })
        continue
      }
      if (direction === 'left') {
        if (range.head === 0) continue
        let from = range.head - 1
        const code = state.doc.sliceString(from, range.head).charCodeAt(0)
        if (from > 0 && code >= 0xdc00 && code <= 0xdfff) from--
        changes.push({ from, to: range.head, insert: '' })
      } else {
        if (range.head >= state.doc.length) continue
        let to = range.head + 1
        const code = state.doc.sliceString(range.head, to).charCodeAt(0)
        if (to < state.doc.length && code >= 0xd800 && code <= 0xdbff) to++
        changes.push({ from: range.head, to, insert: '' })
      }
    }
    return this.dispatchChanges(changes, 'delete')
  }

  private insertLine(after: boolean): void {
    const state = this.view.state
    const line = state.doc.lineAt(state.selection.main.head)
    const indent = leadingIndent(line.text)
    if (after) {
      const pos = line.to
      const insert = `\n${indent}`
      this.view.dispatch({
        changes: { from: pos, to: pos, insert },
        selection: { anchor: pos + insert.length },
        userEvent: 'input',
        scrollIntoView: true,
      })
    } else {
      const pos = line.from
      const insert = `${indent}\n`
      this.view.dispatch({
        changes: { from: pos, to: pos, insert },
        selection: { anchor: pos + indent.length },
        userEvent: 'input',
        scrollIntoView: true,
      })
    }
  }

  private shiftSelectedLines(direction: 'in' | 'out'): boolean {
    const state = this.view.state
    const lines = new Map<number, ReturnType<typeof state.doc.line>>()
    for (const range of state.selection.ranges) {
      const last = state.doc.lineAt(range.to).number
      for (let number = state.doc.lineAt(range.from).number; number <= last; number++) {
        const line = state.doc.line(number)
        lines.set(line.from, line)
      }
    }
    const width = Math.max(1, state.tabSize)
    const indentUnit = ' '.repeat(width)
    const changes: SimpleChange[] = []
    for (const line of [...lines.values()].sort((a, b) => a.from - b.from)) {
      if (direction === 'in') {
        if (line.text.trim().length === 0) continue
        changes.push({ from: line.from, to: line.from, insert: indentUnit })
      } else {
        const match = /^[ \t]+/.exec(line.text)
        if (match === null) continue
        const remove = match[0][0] === '\t' ? 1 : Math.min(match[0].length, width)
        changes.push({ from: line.from, to: line.from + remove, insert: '' })
      }
    }
    if (changes.length === 0) return false
    this.view.dispatch({
      changes,
      userEvent: direction === 'in' ? 'input.indent' : 'delete.dedent',
    })
    return true
  }

  private tabAtSelections(): boolean {
    const state = this.view.state
    if (state.selection.ranges.some((range) => !range.empty)) return this.shiftSelectedLines('in')
    const width = Math.max(1, state.tabSize)
    return this.dispatchChanges(
      state.selection.ranges.map((range) => {
        const column = range.from - state.doc.lineAt(range.from).from
        const spaces = width - (column % width)
        return { from: range.from, to: range.from, insert: ' '.repeat(spaces) }
      }),
      'input.type',
    )
  }

  private addListener(set: Set<Listener>, listener: Listener): { dispose(): void } {
    set.add(listener)
    return {
      dispose: () => {
        set.delete(listener)
      },
    }
  }

  private ensureOverlayLayer(): HTMLDivElement {
    if (this.overlayLayer !== null) return this.overlayLayer
    const layer = this.view.dom.ownerDocument.createElement('div')
    layer.className = 'acp-prompt-overlay-layer'
    this.view.dom.appendChild(layer)
    this.overlayLayer = layer
    return layer
  }

  private readonly onFocus = (): void => {
    for (const listener of [...this.focusListeners]) listener()
  }

  private readonly onBlur = (): void => {
    for (const listener of [...this.blurListeners]) listener()
  }

  private readonly onCompositionStart = (): void => {
    for (const listener of [...this.compositionStartListeners]) listener()
  }

  private readonly onCompositionEnd = (): void => {
    for (const listener of [...this.compositionEndListeners]) listener()
  }

  private readonly onScroll = (): void => {
    for (const listener of [...this.scrollListeners]) listener()
  }

  private readonly onLayout = (): void => {
    if (this.disposed) return
    for (const listener of [...this.layoutListeners]) listener()
  }
}
