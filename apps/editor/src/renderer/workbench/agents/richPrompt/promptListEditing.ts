/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Smart list editing for the opt-in rich prompt: Shift+Enter continues the
 *  current list item (splitting text at the caret), Tab / Shift+Tab change the
 *  nesting level (Shift+Tab on a top-level item removes its marker), and
 *  Backspace at the line start or Shift+Enter on an empty item outdents / exits
 *  the list. Hidden list markers stay hidden, so a transaction filter also keeps
 *  the caret out of the marker prefix.
 *--------------------------------------------------------------------------------------------*/

import { indentLess, insertTab } from '@codemirror/commands'
import {
  EditorSelection,
  EditorState,
  type ChangeSpec,
  type Extension,
  type Text,
} from '@codemirror/state'
import { EditorView, type KeyBinding } from '@codemirror/view'
import {
  analyzePromptLists,
  analyzePromptListsFromDoc,
  promptListPrefixEndOffset,
  type PromptListAnalysis,
  type PromptListItem,
} from './promptLists.js'

function mapCollapsedSelectionOutOfListPrefix(
  doc: Text,
  selection: EditorSelection,
): EditorSelection | null {
  let analysis: PromptListAnalysis | null = null
  let changed = false

  const mapPosition = (pos: number): number => {
    const line = doc.lineAt(pos)
    const prefixEnd = promptListPrefixEndOffset(line.text)
    if (prefixEnd === null) return pos
    if (pos - line.from >= prefixEnd) return pos
    analysis ??= analyzePromptListsFromDoc(doc)
    const item = analysis.byLineFrom.get(line.from)
    if (item === undefined || pos >= item.contentFrom) return pos
    return item.contentFrom
  }

  const ranges = selection.ranges.map((range) => {
    if (!range.empty) return range
    const mapped = mapPosition(range.anchor)
    if (mapped === range.anchor) return range
    changed = true
    return EditorSelection.cursor(mapped)
  })

  if (!changed) return null
  return EditorSelection.create(ranges, selection.mainIndex)
}

export const promptListSelectionFilter: Extension = EditorState.transactionFilter.of((tr) => {
  const mapped = mapCollapsedSelectionOutOfListPrefix(tr.newDoc, tr.newSelection)
  if (mapped === null) return tr
  return [tr, { selection: mapped }]
})

function hasBlockingLineBetween(
  doc: Text,
  analysis: PromptListAnalysis,
  candidate: PromptListItem,
  item: PromptListItem,
): boolean {
  for (let number = candidate.lineNumber + 1; number < item.lineNumber; number++) {
    const line = doc.line(number)
    if (line.text.trim() !== '' && !analysis.byLineFrom.has(line.from)) return true
  }
  return false
}

function findIndentTarget(
  doc: Text,
  analysis: PromptListAnalysis,
  item: PromptListItem,
): string | null {
  const index = analysis.items.indexOf(item)
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const candidate = analysis.items[cursor]
    if (candidate === undefined) continue
    if (candidate.indentWidth > item.indentWidth) continue
    if (hasBlockingLineBetween(doc, analysis, candidate, item)) return null
    if (candidate.nestIndentColumn <= item.indentWidth) return null
    return ' '.repeat(candidate.nestIndentColumn)
  }
  return null
}

function findOutdentTarget(
  doc: Text,
  analysis: PromptListAnalysis,
  item: PromptListItem,
): string | null {
  const index = analysis.items.indexOf(item)
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const candidate = analysis.items[cursor]
    if (candidate === undefined) continue
    if (candidate.indentWidth >= item.indentWidth) continue
    if (hasBlockingLineBetween(doc, analysis, candidate, item)) return null
    return candidate.indent
  }
  return null
}

function outdentPromptListItem(
  view: EditorView,
  analysis: PromptListAnalysis,
  item: PromptListItem,
): boolean {
  const target = findOutdentTarget(view.state.doc, analysis, item)
  if (target === null) return false
  view.dispatch({
    changes: { from: item.lineFrom, to: item.markerFrom, insert: target },
    userEvent: 'input',
  })
  return true
}

function exitPromptListItem(view: EditorView, item: PromptListItem, keepContent: boolean): void {
  view.dispatch({
    changes: {
      from: item.lineFrom,
      to: keepContent ? item.contentFrom : item.lineTo,
      insert: '',
    },
    userEvent: 'input',
  })
}

function nextMarkerToken(item: PromptListItem): string {
  if (item.markerType === 'bullet') return item.bulletChar ?? '-'
  const number = Math.max(item.rawNumber ?? 0, item.ordinal) + 1
  return `${number}${item.delimiter ?? '.'}`
}

/** Shift+Enter inside a list item: continue the list or downgrade/exit an empty item. */
export function continuePromptList(view: EditorView): boolean {
  const { state } = view
  if (state.selection.ranges.length !== 1) return false
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  if (state.doc.lineAt(range.to).number !== line.number) return false
  const analysis = analyzePromptLists(state)
  const item = analysis.byLineFrom.get(line.from)
  if (item === undefined) return false

  if (item.empty) {
    if (outdentPromptListItem(view, analysis, item)) return true
    exitPromptListItem(view, item, false)
    return true
  }

  const from = Math.max(range.from, item.contentFrom)
  const to = Math.max(range.to, item.contentFrom)
  const prefix = `${item.indent}${nextMarkerToken(item)} ${item.task ? '[ ] ' : ''}`
  const insert = `\n${prefix}`
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

/** Backspace at a list line's visual start: outdent or leave the list. */
export function backspacePromptList(view: EditorView): boolean {
  const { state } = view
  if (state.selection.ranges.length !== 1) return false
  const range = state.selection.main
  if (!range.empty) return false
  const line = state.doc.lineAt(range.head)
  const analysis = analyzePromptLists(state)
  const item = analysis.byLineFrom.get(line.from)
  if (item === undefined) return false
  if (range.head > item.contentFrom) return false

  if (item.empty) {
    if (outdentPromptListItem(view, analysis, item)) return true
    exitPromptListItem(view, item, false)
    return true
  }
  if (outdentPromptListItem(view, analysis, item)) return true
  exitPromptListItem(view, item, true)
  return true
}

/** Tab / Shift+Tab inside list items: change nesting instead of inserting spaces. */
export function indentPromptList(view: EditorView, outdent: boolean): boolean {
  const { state } = view
  const analysis = analyzePromptLists(state)
  const touched = new Set<number>()
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number
    const end = state.doc.lineAt(range.to).number
    for (let number = start; number <= end; number++) {
      touched.add(state.doc.line(number).from)
    }
  }

  let handled = false
  const changes: ChangeSpec[] = []
  for (const lineFrom of touched) {
    const item = analysis.byLineFrom.get(lineFrom)
    if (item === undefined) continue
    handled = true
    const target = outdent
      ? findOutdentTarget(state.doc, analysis, item)
      : findIndentTarget(state.doc, analysis, item)
    if (target === null) {
      if (outdent) changes.push({ from: item.lineFrom, to: item.contentFrom, insert: '' })
      continue
    }
    if (target === item.indent) continue
    changes.push({ from: item.lineFrom, to: item.markerFrom, insert: target })
  }
  if (!handled) return false
  if (changes.length > 0) view.dispatch({ changes, userEvent: 'input' })
  return true
}

function handlePromptListTab(view: EditorView, outdent: boolean): boolean {
  if (indentPromptList(view, outdent)) return true
  return outdent ? indentLess(view) : insertTab(view)
}

export const promptListKeybindings: readonly KeyBinding[] = [
  { key: 'Shift-Enter', run: continuePromptList },
  {
    key: 'Tab',
    run: (view) => handlePromptListTab(view, false),
    shift: (view) => handlePromptListTab(view, true),
  },
  { key: 'Backspace', run: backspacePromptList },
]
