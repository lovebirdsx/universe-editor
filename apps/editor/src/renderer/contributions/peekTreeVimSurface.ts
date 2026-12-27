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
 *  the key stroke that drove it (which keeps focus on the tree). The dispatcher
 *  hands that real event to `beforeCommand`; a pending sequence that resolves on
 *  timeout has none, so the action falls back to a constructed event.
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
  /** Mirror a focus change that lands after the action returns (async trees). */
  armFocusSync(list: MonacoListWidget, event: KeyboardEvent): void
}

interface PeekTreeTarget {
  readonly list: MonacoListWidget
  readonly tree: MonacoTreeInternals
  readonly root: HTMLElement
  /** Modifier-free event for Monaco's own focus navigation. */
  readonly navigationEvent: KeyboardEvent
  /** The key stroke that drove the action, used to select for preview. */
  readonly selectionEvent: KeyboardEvent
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
  // `view` matters in auxiliary windows: Monaco recognises keyboard events by
  // their own realm's constructor, which it derives from the event's window.
  const init: KeyboardEventInit = { key: 'j', code: 'KeyJ', view }
  if (view !== null) return new view.KeyboardEvent('keydown', init)
  return new KeyboardEvent('keydown', init)
}

function resolveTarget(
  host: PeekTreeVimHost,
  selectionEvent: KeyboardEvent | undefined,
): PeekTreeTarget | undefined {
  const list = host.getListService()?.lastFocusedList
  const resolved = resolvePeekTree(host.doc, list)
  if (resolved === undefined) return undefined
  const navigationEvent = createKeyboardEvent(host.doc)
  return {
    ...resolved,
    navigationEvent,
    selectionEvent: selectionEvent ?? navigationEvent,
  }
}

function revealAndSelect(list: MonacoListWidget, event: KeyboardEvent): void {
  const focus = list.getFocus()
  if (focus.length === 0) return
  // The references navigator treats a keyboard event as "preview, keep focus".
  list.setSelection(focus, event)
  const first = focus[0]
  if (first !== undefined) list.reveal(first)
}

function applyFocusMove(host: PeekTreeVimHost, target: PeekTreeTarget, move: () => void): void {
  const before = target.list.getFocus()[0]
  move()
  if (target.list.getFocus()[0] !== before) {
    revealAndSelect(target.list, target.selectionEvent)
    return
  }
  host.armFocusSync(target.list, target.selectionEvent)
}

function focusNthFromTop(target: PeekTreeTarget, index: number): void {
  const tree = target.tree
  if (tree.focusFirst === undefined) return
  tree.focusFirst(target.navigationEvent)
  for (let step = 1; step < index; step++) {
    const before = target.list.getFocus()[0]
    tree.focusNext(1, false, target.navigationEvent)
    if (target.list.getFocus()[0] === before) break
  }
}

function goToTop(target: PeekTreeTarget): void {
  target.tree.focusFirst?.(target.navigationEvent)
}

function goToBottom(target: PeekTreeTarget): void {
  target.tree.focusLast?.(target.navigationEvent)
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

function collapseFocusedNode(host: PeekTreeVimHost, target: PeekTreeTarget): void {
  applyFocusMove(host, target, () => target.tree.onLeftArrow?.(target.navigationEvent))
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
    revealAndSelect(list, target.selectionEvent)
    return
  }
  const exec = host.getExecuteCommand()
  if (exec === undefined) return
  void exec('openReference')
}

function createActions(host: PeekTreeVimHost): IVimSurfaceActions {
  let commandEvent: KeyboardEvent | undefined
  const takeTarget = (): PeekTreeTarget | undefined => {
    const event = commandEvent
    commandEvent = undefined
    return resolveTarget(host, event)
  }

  return {
    beforeCommand: (_command, event) => {
      commandEvent = event
    },
    move: (direction, count) => {
      const target = takeTarget()
      if (target === undefined) return
      const steps = Math.max(1, count)
      if (direction === 'up' || direction === 'down') {
        applyFocusMove(host, target, () => {
          if (direction === 'down') target.tree.focusNext(steps, false, target.navigationEvent)
          else target.tree.focusPrevious(steps, false, target.navigationEvent)
        })
        return
      }
      applyFocusMove(host, target, () => {
        if (direction === 'left') target.tree.onLeftArrow?.(target.navigationEvent)
        else target.tree.onRightArrow?.(target.navigationEvent)
      })
    },
    first: (count) => {
      const target = takeTarget()
      if (target === undefined) return
      applyFocusMove(host, target, () =>
        count >= 1 ? focusNthFromTop(target, Math.floor(count)) : goToTop(target),
      )
    },
    last: (count) => {
      const target = takeTarget()
      if (target === undefined) return
      applyFocusMove(host, target, () =>
        count >= 1 ? focusNthFromTop(target, Math.floor(count)) : goToBottom(target),
      )
    },
    page: (direction, count) => {
      const target = takeTarget()
      if (target === undefined) return
      const steps = LIST_PAGE_STEP * Math.max(1, count)
      applyFocusMove(host, target, () => {
        if (direction === 'down') target.tree.focusNext(steps, false, target.navigationEvent)
        else target.tree.focusPrevious(steps, false, target.navigationEvent)
      })
    },
    scrollViewport: (direction, count) => {
      const target = takeTarget()
      if (target === undefined) return
      const root = target.list.getHTMLElement()
      const scroller =
        root.querySelector<HTMLElement>('.monaco-scrollable-element') ?? findScrollableElement(root)
      const row = root.querySelector<HTMLElement>('.monaco-list-row')
      scrollViewportByRows(scroller, measureRowHeight(row), direction, count)
    },
    expand: () => {
      const target = takeTarget()
      if (target !== undefined) expandFocusedNode(target)
    },
    collapse: () => {
      const target = takeTarget()
      if (target !== undefined) collapseFocusedNode(host, target)
    },
    toggle: () => {
      const target = takeTarget()
      if (target !== undefined) toggleFocusedNode(target)
    },
    activate: (_count, preview) => {
      const target = takeTarget()
      if (target !== undefined) activateFocusedNode(target, host, preview)
    },
    escape: () => {
      const target = takeTarget()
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
