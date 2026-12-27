/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Vim list-surface adapter for Monaco's reference peek tree
 *  (definition / declaration / type definition / implementation / references).
 *  The tree is monaco-internal, so the workbench cannot hand it a React
 *  `useVimSurface`; this module registers the same surface imperatively and
 *  translates the standard `list.*` commands into tree operations.
 *
 *  Focus and selection stay separate inside Monaco's tree. The references
 *  navigator previews on *selection* while keyboard navigation moves *focus*,
 *  so every focus-changing action mirrors the new focus onto the selection with
 *  a keyboard event (which keeps focus on the tree).
 *--------------------------------------------------------------------------------------------*/

import {
  LIST_PAGE_STEP,
  findScrollableElement,
  isEditableElement,
  isHTMLElementLike,
  measureRowHeight,
  scrollViewportByRows,
  type IVimSurfaceActions,
  type IVimSurfaceRegistration,
} from '@universe-editor/workbench-ui'
import type {
  MonacoListService,
  MonacoListWidget,
  MonacoTreeInternals,
} from '../workbench/editor/monaco/MonacoLoader.js'

export const PEEK_TREE_SURFACE_KEY = 'list:peek-tree'

export type PeekTreeExecuteCommand = <T = unknown>(id: string, ...args: unknown[]) => Promise<T>

export interface PeekTreeVimHost {
  readonly doc: Document
  getListService(): MonacoListService | undefined
  getExecuteCommand(): PeekTreeExecuteCommand | undefined
}

interface PeekTreeTarget {
  readonly list: MonacoListWidget
  readonly tree: MonacoTreeInternals
  readonly root: HTMLElement
  readonly event: KeyboardEvent
}

/** The focused reference tree in `doc`, or undefined when focus belongs elsewhere. */
export function resolvePeekTree(
  doc: Document,
  list: MonacoListWidget | undefined,
):
  | {
      readonly list: MonacoListWidget
      readonly tree: MonacoTreeInternals
      readonly root: HTMLElement
    }
  | undefined {
  const active = doc.activeElement
  if (!isHTMLElementLike(active)) return undefined
  const root = active.closest<HTMLElement>('.ref-tree')
  if (root === null) return undefined
  if (isEditableElement(active)) return undefined
  if (list === undefined) return undefined
  if (!list.getHTMLElement().contains(active)) return undefined
  const tree = list.tree
  if (tree === undefined) return undefined
  return { list, tree, root }
}

function createKeyboardEvent(doc: Document): KeyboardEvent {
  const view = doc.defaultView
  if (view !== null) return new view.KeyboardEvent('keydown', { key: 'j' })
  return new KeyboardEvent('keydown', { key: 'j' })
}

function resolveTarget(host: PeekTreeVimHost): PeekTreeTarget | undefined {
  const list = host.getListService()?.lastFocusedList
  const resolved = resolvePeekTree(host.doc, list)
  if (resolved === undefined) return undefined
  return { ...resolved, event: createKeyboardEvent(host.doc) }
}

function revealAndSelect(list: MonacoListWidget, event: KeyboardEvent): void {
  const focus = list.getFocus()
  if (focus.length === 0) return
  // The references navigator treats a keyboard event as "preview, keep focus".
  list.setSelection(focus, event)
  const first = focus[0]
  if (first !== undefined) list.reveal(first)
}

function applyFocusMove(
  target: PeekTreeTarget,
  move: () => void,
  options: { readonly forceMirror?: boolean } = {},
): void {
  const before = target.list.getFocus()[0]
  move()
  if (!options.forceMirror && target.list.getFocus()[0] === before) return
  revealAndSelect(target.list, target.event)
}

function focusNthFromTop(target: PeekTreeTarget, index: number): void {
  const tree = target.tree
  if (tree.focusFirst === undefined) return
  tree.focusFirst(target.event)
  for (let step = 1; step < index; step++) {
    const before = target.list.getFocus()[0]
    tree.focusNext(1, false, target.event)
    if (target.list.getFocus()[0] === before) break
  }
}

function goToTop(target: PeekTreeTarget): void {
  target.tree.focusFirst?.(target.event)
}

function goToBottom(target: PeekTreeTarget): void {
  target.tree.focusLast?.(target.event)
}

function toggleFocusedNode(target: PeekTreeTarget): void {
  const list = target.list
  const element = list.getFocus()[0]
  if (element === undefined) return
  const node = list.getNode?.(element)
  if (node?.collapsible !== true) return
  if (node.collapsed === true) void list.expand?.(element)
  else list.collapse?.(element)
}

function expandFocusedNode(target: PeekTreeTarget): void {
  const list = target.list
  const element = list.getFocus()[0]
  if (element === undefined) return
  const node = list.getNode?.(element)
  if (node?.collapsible !== true || node.collapsed !== true) return
  void list.expand?.(element)
}

function collapseFocusedNode(target: PeekTreeTarget): void {
  applyFocusMove(target, () => target.tree.onLeftArrow?.(target.event))
}

function activateFocusedNode(
  target: PeekTreeTarget,
  host: PeekTreeVimHost,
  preview: boolean,
): void {
  const list = target.list
  const element = list.getFocus()[0]
  if (element === undefined) return
  const node = list.getNode?.(element)
  if (node?.collapsible === true) {
    toggleFocusedNode(target)
    return
  }
  if (preview) {
    // Selecting the already-focused reference refreshes the preview; focus stays.
    revealAndSelect(list, target.event)
    return
  }
  const exec = host.getExecuteCommand()
  if (exec === undefined) return
  void exec('openReference')
}

function createActions(host: PeekTreeVimHost): IVimSurfaceActions {
  return {
    move: (direction, count) => {
      const target = resolveTarget(host)
      if (target === undefined) return
      const steps = Math.max(1, count)
      if (direction === 'up' || direction === 'down') {
        applyFocusMove(target, () => {
          if (direction === 'down') target.tree.focusNext(steps, false, target.event)
          else target.tree.focusPrevious(steps, false, target.event)
        })
        return
      }
      applyFocusMove(target, () => {
        if (direction === 'left') target.tree.onLeftArrow?.(target.event)
        else target.tree.onRightArrow?.(target.event)
      })
    },
    first: (count) => {
      const target = resolveTarget(host)
      if (target === undefined) return
      applyFocusMove(target, () =>
        count >= 1 ? focusNthFromTop(target, Math.floor(count)) : goToTop(target),
      )
    },
    last: (count) => {
      const target = resolveTarget(host)
      if (target === undefined) return
      applyFocusMove(target, () =>
        count >= 1 ? focusNthFromTop(target, Math.floor(count)) : goToBottom(target),
      )
    },
    page: (direction, count) => {
      const target = resolveTarget(host)
      if (target === undefined) return
      const steps = LIST_PAGE_STEP * Math.max(1, count)
      applyFocusMove(target, () => {
        if (direction === 'down') target.tree.focusNext(steps, false, target.event)
        else target.tree.focusPrevious(steps, false, target.event)
      })
    },
    scrollViewport: (direction, count) => {
      const target = resolveTarget(host)
      if (target === undefined) return
      const root = target.list.getHTMLElement()
      const scroller =
        root.querySelector<HTMLElement>('.monaco-scrollable-element') ?? findScrollableElement(root)
      const row = root.querySelector<HTMLElement>('.monaco-list-row')
      scrollViewportByRows(scroller, measureRowHeight(row), direction, count)
    },
    expand: () => {
      const target = resolveTarget(host)
      if (target !== undefined) expandFocusedNode(target)
    },
    collapse: () => {
      const target = resolveTarget(host)
      if (target !== undefined) collapseFocusedNode(target)
    },
    toggle: () => {
      const target = resolveTarget(host)
      if (target !== undefined) toggleFocusedNode(target)
    },
    activate: (_count, preview) => {
      const target = resolveTarget(host)
      if (target !== undefined) activateFocusedNode(target, host, preview)
    },
    escape: () => {
      const target = resolveTarget(host)
      if (target === undefined) return false
      const exec = host.getExecuteCommand()
      if (exec === undefined) return false
      void exec('closeReferenceSearch')
      return true
    },
  }
}

export function createPeekTreeVimRegistration(host: PeekTreeVimHost): IVimSurfaceRegistration {
  return {
    id: PEEK_TREE_SURFACE_KEY,
    kind: 'list',
    getElement: () => {
      const list = host.getListService()?.lastFocusedList
      return resolvePeekTree(host.doc, list)?.root ?? null
    },
    focus: 'within',
    getSurfaceKey: () => PEEK_TREE_SURFACE_KEY,
    defaultMode: 'normal',
    actions: createActions(host),
  }
}
