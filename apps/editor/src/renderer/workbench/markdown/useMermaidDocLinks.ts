/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  React wiring for Mermaid reference anchors: after each SVG commit, wrap file
 *  paths and symbol labels in real anchors, then route clicks / modifier+Enter
 *  through the same open-target and file-link pipelines as markdown links.
 *  The anchors have `href="#"`, so the existing link-hint (`f`) machinery
 *  collects and synthesizes clicks for them without any extra keyboard code.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { localize } from '@universe-editor/platform'
import type { MermaidSubgraphView } from '@universe-editor/mermaid-runtime'
import {
  isOpenTargetEnter,
  resolveOpenTarget,
  type OpenTarget,
} from '../../services/editor/openTarget.js'
import type { MarkdownFileLinkHandler } from './useMarkdownFileLink.js'
import {
  linkifyMermaidContent,
  resolveMermaidLinkTarget,
  type MermaidLinkTarget,
} from './mermaidLinks.js'
import {
  MERMAID_SUBGRAPH_TOGGLE_ATTR,
  MERMAID_SUBGRAPH_VIEW_ATTR,
  resolveMermaidSubgraphToggleTarget,
} from './mermaidSubgraphDom.js'

const DRAG_TOLERANCE_PX = 4

export interface MermaidLinkActions {
  readonly openFile: MarkdownFileLinkHandler
  /** Undefined keeps symbol labels inert (file paths still link). */
  readonly openSymbol?: (symbol: string, target: OpenTarget) => void
}

interface MermaidActivationEvent {
  readonly target: EventTarget | null
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  preventDefault(): void
  stopPropagation(): void
}

export interface MermaidDocLinksHandlers {
  readonly onClick: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
}

export interface UseMermaidDocLinksOptions {
  readonly contentRef: RefObject<HTMLElement | null>
  readonly svg: string
  readonly symbolLabels: ReadonlySet<string>
  readonly linkClass: string
  /** Undefined keeps the rendered SVG inert (host owns link resolution). */
  readonly actions: MermaidLinkActions | undefined
  /**
   * Called after a reference activates, with the gesture's open target. The
   * expanded overlay closes for in-place/side opens but stays open when the
   * target goes to another window.
   */
  readonly onActivated?: ((target: OpenTarget) => void) | undefined
  /** Toggles a marked collapsible subgraph target; undefined keeps it inert. */
  readonly onSubgraphToggle?: ((id: string, view: MermaidSubgraphView) => void) | undefined
}

export function useMermaidDocLinks({
  contentRef,
  svg,
  symbolLabels,
  linkClass,
  actions,
  onActivated,
  onSubgraphToggle,
}: UseMermaidDocLinksOptions): MermaidDocLinksHandlers {
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const onActivatedRef = useRef(onActivated)
  onActivatedRef.current = onActivated
  const onSubgraphToggleRef = useRef(onSubgraphToggle)
  onSubgraphToggleRef.current = onSubgraphToggle
  const pointerDownRef = useRef<{ readonly x: number; readonly y: number } | null>(null)
  const enabled = actions !== undefined
  const symbolsEnabled = actions?.openSymbol !== undefined

  useLayoutEffect(() => {
    const root = contentRef.current
    if (!enabled || root === null) return
    linkifyMermaidContent(root, {
      symbolsEnabled,
      symbolLabels,
      linkClass,
      symbolTitle: (symbol) =>
        localize('markdown.mermaid.symbolLink', 'Open symbol {symbol}', { symbol }),
    })
  }, [contentRef, enabled, linkClass, svg, symbolLabels, symbolsEnabled])

  const activate = useCallback((event: MermaidActivationEvent): boolean => {
    const target = resolveMermaidLinkTarget(event.target)
    if (target === null) return false
    event.preventDefault()
    event.stopPropagation()
    const openTarget = resolveOpenTarget(event)
    activateTarget(target, openTarget, actionsRef.current)
    onActivatedRef.current?.(openTarget)
    return true
  }, [])

  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (activate(event)) return
      const target = resolveMermaidSubgraphToggleTarget(event.target)
      if (target === null) return
      const down = pointerDownRef.current
      pointerDownRef.current = null
      if (
        down !== null &&
        event.detail > 0 &&
        Math.hypot(event.clientX - down.x, event.clientY - down.y) > DRAG_TOLERANCE_PX
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      toggleSubgraphTarget(target, onSubgraphToggleRef.current)
    },
    [activate],
  )
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Plain Enter is the native anchor activation; only the modifier+Enter
      // variants need explicit routing (they also suppress the native click).
      if (isOpenTargetEnter(event)) {
        activate(event)
        return
      }
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if (resolveMermaidLinkTarget(event.target) !== null) return
      const target = resolveMermaidSubgraphToggleTarget(event.target)
      if (target === null) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      toggleSubgraphTarget(target, onSubgraphToggleRef.current)
    },
    [activate],
  )
  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) {
      pointerDownRef.current = null
      return
    }
    pointerDownRef.current = { x: event.clientX, y: event.clientY }
  }, [])
  return { onClick, onKeyDown, onPointerDown }
}

function toggleSubgraphTarget(
  target: Element,
  onToggle: ((id: string, view: MermaidSubgraphView) => void) | undefined,
): void {
  const id = target.getAttribute(MERMAID_SUBGRAPH_TOGGLE_ATTR)
  if (id === null || id.length === 0) return
  const current = target.getAttribute(MERMAID_SUBGRAPH_VIEW_ATTR)
  const next: MermaidSubgraphView = current === 'collapsed' ? 'expanded' : 'collapsed'
  // Reflect the new state immediately (the SVG re-render is async): a second
  // click before it lands toggles back instead of repeating the same direction.
  target.setAttribute(MERMAID_SUBGRAPH_VIEW_ATTR, next)
  target.setAttribute('aria-expanded', next === 'collapsed' ? 'false' : 'true')
  onToggle?.(id, next)
}

function activateTarget(
  target: MermaidLinkTarget,
  openTarget: OpenTarget,
  actions: MermaidLinkActions | undefined,
): void {
  if (actions === undefined) return
  if (target.kind === 'file') {
    actions.openFile(target.path, target.line, target.col, target.endLine, { target: openTarget })
    return
  }
  actions.openSymbol?.(target.symbol, openTarget)
}
