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
  type RefObject,
} from 'react'
import { localize } from '@universe-editor/platform'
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
}

export function useMermaidDocLinks({
  contentRef,
  svg,
  symbolLabels,
  linkClass,
  actions,
  onActivated,
}: UseMermaidDocLinksOptions): MermaidDocLinksHandlers {
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const onActivatedRef = useRef(onActivated)
  onActivatedRef.current = onActivated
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
      activate(event)
    },
    [activate],
  )
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Plain Enter is the native anchor activation; only the modifier+Enter
      // variants need explicit routing (they also suppress the native click).
      if (!isOpenTargetEnter(event)) return
      activate(event)
    },
    [activate],
  )
  return { onClick, onKeyDown }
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
