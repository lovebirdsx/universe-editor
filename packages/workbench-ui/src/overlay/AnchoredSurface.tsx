/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AnchoredSurface — the single positioning primitive for coordinate-anchored popups
 *  (context menus, overflow menus, quick-settings, tooltips, …). Given a viewport
 *  point `{x, y}` it positions floating content with Floating UI so it never spills
 *  off-screen: `shift` slides it back into view along both axes (so a menu
 *  anchored below the cursor moves up rather than flipping to a cramped side),
 *  and `size` caps the height to the viewport. Rendered in a `FloatingPortal`,
 *  with optional click-outside + Escape dismissal wired through `onClose`.
 *
 *  This replaces the hand-written `style={{ top, left }}` + document listeners that
 *  each popup used to duplicate (and which had no off-screen handling).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, type ReactNode } from 'react'
import {
  useFloating,
  autoUpdate,
  offset,
  shift,
  size,
  useDismiss,
  useInteractions,
  FloatingPortal,
  type Placement,
} from '@floating-ui/react'
import { AnchoredSurfacePositionedContext } from './anchoredSurfaceContext.js'
import { useOwnerDocument } from './ownerDocumentContext.js'

type SurfaceAnchor =
  | { readonly x: number; readonly y: number; readonly anchor?: never }
  | { readonly anchor: HTMLElement; readonly x?: never; readonly y?: never }

export type AnchoredSurfaceProps = SurfaceAnchor & {
  /** Preferred side/alignment; Floating UI flips it when there isn't room. */
  readonly placement?: Placement
  /** Gap in px between the anchor point and the surface. */
  readonly offset?: number
  /** Keep-away margin from the viewport edges. */
  readonly padding?: number
  /** Called on click-outside or Escape. Omit to disable auto-dismissal. */
  readonly onClose?: () => void
  readonly outsidePressEvent?: 'mousedown' | 'pointerdown'
  /** Use the visual viewport (e.g. when a phone keyboard is open). */
  readonly fitVisualViewport?: boolean
  /**
   * Lets the content consume Escape first — return `true` when it handled the
   * key (e.g. a menu closing its innermost submenu) to keep the surface open.
   */
  readonly onEscape?: () => boolean
  /** Extra props merged onto the floating element (className, role, style, …). */
  readonly surfaceProps?: React.HTMLAttributes<HTMLDivElement>
  /**
   * Document the surface belongs to (an auxiliary workbench window). Defaults to
   * the nearest `OwnerDocumentProvider`, then the main document; portalling and
   * keyboard capture follow it.
   */
  readonly targetDocument?: Document | undefined
  readonly children: ReactNode
}

export function AnchoredSurface({
  x,
  y,
  anchor,
  placement = 'bottom-start',
  offset: offsetPx = 0,
  padding = 8,
  onClose,
  onEscape,
  outsidePressEvent = 'mousedown',
  fitVisualViewport = false,
  surfaceProps,
  targetDocument,
  children,
}: AnchoredSurfaceProps) {
  const doc = useOwnerDocument(targetDocument)
  const view = doc ? doc.defaultView : typeof window !== 'undefined' ? window : undefined
  const { refs, floatingStyles, context, isPositioned } = useFloating({
    open: true,
    onOpenChange: (open) => {
      if (!open) onClose?.()
    },
    placement,
    strategy: 'fixed',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(offsetPx),
      // Cap the height to the whole viewport (not to the anchor→edge distance):
      // combined with cross-axis `shift` below, a menu that fits the viewport is
      // shown in full, and a scrollbar only appears when the menu is taller than
      // the viewport itself.
      size({
        padding,
        apply({ availableHeight, elements }) {
          const viewportHeight =
            (fitVisualViewport
              ? elements.floating.ownerDocument.defaultView?.visualViewport?.height
              : undefined) ?? elements.floating.ownerDocument.documentElement.clientHeight
          const cap = viewportHeight > 0 ? viewportHeight - 2 * padding : availableHeight
          Object.assign(elements.floating.style, {
            maxHeight: `${Math.max(0, cap)}px`,
          })
        },
      }),
      // No `flip`: instead of jumping to the opposite side (which can clip when
      // that side is also small), slide the whole surface along both axes to keep
      // it fully in view. `crossAxis: true` lets a menu anchored below the cursor
      // move up so it stays inside the viewport, using the full vertical space.
      shift({ mainAxis: true, crossAxis: true, padding }),
    ],
  })

  // Anchor to a zero-size virtual point at (x, y) in viewport coordinates.
  useEffect(() => {
    if (anchor !== undefined) {
      refs.setReference(anchor)
      return () => refs.setReference(null)
    }
    refs.setPositionReference({
      getBoundingClientRect: () => ({
        x: x ?? 0,
        y: y ?? 0,
        width: 0,
        height: 0,
        top: y ?? 0,
        left: x ?? 0,
        right: x ?? 0,
        bottom: y ?? 0,
      }),
    })
  }, [refs, anchor, x, y])

  const dismiss = useDismiss(context, {
    enabled: onClose !== undefined,
    outsidePressEvent,
    referencePress: false,
  })

  // Escape dismissal on WINDOW capture. Floating UI's own escape handling waits
  // for the event to bubble back to the target, which never happens here: the
  // workbench's keybinding dispatcher (document capture) stopPropagation()s any
  // key it resolves — e.g. the bare-Escape focus-editor binding fires whenever a
  // non-editor element holds focus — so the event dies mid-capture and the
  // surface stayed open. Intercepting at window capture runs ahead of the
  // dispatcher and keeps the Escape fully owned by the topmost surface.
  useEffect(() => {
    if (onClose === undefined || !view) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      // The content gets first refusal so a nested level can peel off one at a
      // time instead of the whole surface going down with it.
      if (onEscape?.() === true) return
      onClose()
    }
    view.addEventListener('keydown', onKeyDown, true)
    return () => view.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, onEscape, view])
  const { getFloatingProps } = useInteractions([dismiss])

  const { style: extraStyle, ...restSurfaceProps } = surfaceProps ?? {}

  return (
    <FloatingPortal {...(doc ? { root: doc.body } : {})}>
      <div
        ref={refs.setFloating}
        style={{
          zIndex: 'var(--z-menu)',
          display: 'flex',
          flexDirection: 'column',
          ...floatingStyles,
          ...extraStyle,
        }}
        {...getFloatingProps(restSurfaceProps)}
      >
        {/*
          Floating UI positions asynchronously: this element sits at
          `translate(0, 0)` on the first commit. `fixed` descendants that place
          themselves against real viewport coordinates must not measure until
          the transform has landed, or they bake in the anchor offset — see
          `AnchoredSurfacePositionedContext`.
        */}
        <AnchoredSurfacePositionedContext value={isPositioned}>
          {children}
        </AnchoredSurfacePositionedContext>
      </div>
    </FloatingPortal>
  )
}
