/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Headless wheel-zoom / drag-pan controller shared by the image preview and
 *  Mermaid diagrams. The wheel listener is native and non-passive on purpose:
 *  React 19 registers `wheel` on the root as passive, so an onWheel
 *  preventDefault() would not stop page/pinch zoom.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { isInteractiveElement } from '../dom/domRealm.js'
import {
  anchoredZoom,
  clampZoom,
  DEFAULT_MAX_ZOOM,
  DEFAULT_MIN_ZOOM,
  DEFAULT_WHEEL_ZOOM_SENSITIVITY,
  IDENTITY_ZOOM,
  isIdentityZoom,
  ZOOM_IN_FACTOR,
  ZOOM_OUT_FACTOR,
  type ZoomTransform,
} from './zoomTransform.js'

export type WheelZoomMode = 'always' | 'modifier'

export interface UseZoomPanOptions {
  readonly viewportRef: RefObject<HTMLElement | null>
  /** Element carrying the transform; defaults to the viewport element. */
  readonly contentRef?: RefObject<HTMLElement | null> | undefined
  /** 'modifier' zooms only with Ctrl/Cmd/Alt held; 'always' zooms on every wheel. */
  readonly wheelZoom?: WheelZoomMode | undefined
  readonly minScale?: number | undefined
  readonly maxScale?: number | undefined
  readonly wheelSensitivity?: number | undefined
  /**
   * Transform to start from, read once on mount. Hosts whose surface is
   * remounted on tab switch (e.g. the image preview) pass their saved state so
   * zoom/pan survives the round trip; later changes are ignored.
   */
  readonly initialTransform?: ZoomTransform | undefined
  /**
   * Called synchronously from every user gesture once the transform is known.
   * Hosts that save state across unmount must not wait for a render effect: a
   * drag can be followed by a tab switch before the effect would run.
   */
  readonly onTransformChange?: ((transform: ZoomTransform) => void) | undefined
}

export interface UseZoomPanResult {
  readonly transform: ZoomTransform
  readonly scale: number
  readonly isZoomed: boolean
  readonly canZoomIn: boolean
  readonly canZoomOut: boolean
  readonly reset: () => void
  readonly zoomIn: () => void
  readonly zoomOut: () => void
  readonly zoomBy: (factor: number) => void
  /** Jump to an absolute scale (clamped), optionally recentering the content. */
  readonly zoomTo: (scale: number, options?: { readonly resetPan?: boolean | undefined }) => void
  readonly panBy: (dx: number, dy: number) => void
}

const PAN_THRESHOLD_PX = 3
const WHEEL_LINE_TO_PX = 16
const WHEEL_PAGE_TO_PX = 400

function normalizeWheelDelta(e: WheelEvent): number {
  if (e.deltaMode === 1) return e.deltaY * WHEEL_LINE_TO_PX
  if (e.deltaMode === 2) return e.deltaY * WHEEL_PAGE_TO_PX
  return e.deltaY
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return isInteractiveElement(target)
}

export function useZoomPan({
  viewportRef,
  contentRef,
  wheelZoom = 'modifier',
  minScale = DEFAULT_MIN_ZOOM,
  maxScale = DEFAULT_MAX_ZOOM,
  wheelSensitivity = DEFAULT_WHEEL_ZOOM_SENSITIVITY,
  initialTransform,
  onTransformChange,
}: UseZoomPanOptions): UseZoomPanResult {
  const [transform, setTransformState] = useState<ZoomTransform>(
    () => initialTransform ?? IDENTITY_ZOOM,
  )
  const transformRef = useRef(transform)
  const onTransformChangeRef = useRef(onTransformChange)
  onTransformChangeRef.current = onTransformChange

  const commitTransform = useCallback(
    (update: ZoomTransform | ((prev: ZoomTransform) => ZoomTransform)): void => {
      const prev = transformRef.current
      const next = typeof update === 'function' ? update(prev) : update
      if (next === prev) return
      transformRef.current = next
      setTransformState(next)
      onTransformChangeRef.current?.(next)
    },
    [],
  )

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const ownerDocument = viewport.ownerDocument

    // Anchor at a page-space point (cursor or viewport centre): q is measured
    // from the content box centre because the transform origin is 50% 50%.
    const zoomAtPoint = (factor: number, clientX: number, clientY: number): void => {
      const content = contentRef?.current ?? viewport
      const rect = content.getBoundingClientRect()
      const qx = clientX - (rect.left + rect.width / 2)
      const qy = clientY - (rect.top + rect.height / 2)
      commitTransform((prev) => {
        const nextScale = clampZoom(prev.scale * factor, minScale, maxScale)
        return anchoredZoom(prev, nextScale, qx, qy)
      })
    }

    const onWheel = (e: WheelEvent): void => {
      // Plain wheel stays a scroll gesture. Only claim the event when this
      // gesture actually zooms, otherwise the preview/chat scroller would stop.
      if (wheelZoom === 'modifier' && !e.ctrlKey && !e.metaKey && !e.altKey) return
      e.preventDefault()
      e.stopPropagation()
      zoomAtPoint(Math.exp(-normalizeWheelDelta(e) * wheelSensitivity), e.clientX, e.clientY)
    }

    let drag: {
      pointerId: number
      startX: number
      startY: number
      lastX: number
      lastY: number
      moved: boolean
    } | null = null

    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0 || isInteractiveTarget(e.target)) return
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        moved: false,
      }
    }

    const onPointerMove = (e: PointerEvent): void => {
      const active = drag
      if (active === null || active.pointerId !== e.pointerId) return
      if (!active.moved) {
        // Keep the initial sub-threshold motion so a click still reads as a
        // click (and a double-click still resets instead of panning).
        if (Math.hypot(e.clientX - active.startX, e.clientY - active.startY) < PAN_THRESHOLD_PX) {
          return
        }
        active.moved = true
      }
      const dx = e.clientX - active.lastX
      const dy = e.clientY - active.lastY
      active.lastX = e.clientX
      active.lastY = e.clientY
      e.preventDefault()
      commitTransform((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))
    }

    const onPointerEnd = (e: PointerEvent): void => {
      if (drag !== null && drag.pointerId === e.pointerId) drag = null
    }

    const onDoubleClick = (e: MouseEvent): void => {
      e.preventDefault()
      commitTransform(IDENTITY_ZOOM)
    }

    const onDragStart = (e: DragEvent): void => {
      e.preventDefault()
    }

    viewport.addEventListener('wheel', onWheel, { passive: false })
    viewport.addEventListener('pointerdown', onPointerDown)
    viewport.addEventListener('dblclick', onDoubleClick)
    viewport.addEventListener('dragstart', onDragStart)
    ownerDocument.addEventListener('pointermove', onPointerMove)
    ownerDocument.addEventListener('pointerup', onPointerEnd)
    ownerDocument.addEventListener('pointercancel', onPointerEnd)
    return () => {
      viewport.removeEventListener('wheel', onWheel)
      viewport.removeEventListener('pointerdown', onPointerDown)
      viewport.removeEventListener('dblclick', onDoubleClick)
      viewport.removeEventListener('dragstart', onDragStart)
      ownerDocument.removeEventListener('pointermove', onPointerMove)
      ownerDocument.removeEventListener('pointerup', onPointerEnd)
      ownerDocument.removeEventListener('pointercancel', onPointerEnd)
    }
  }, [commitTransform, contentRef, maxScale, minScale, viewportRef, wheelSensitivity, wheelZoom])

  const zoomBy = useCallback(
    (factor: number): void => {
      const viewport = viewportRef.current
      if (!viewport) return
      const content = contentRef?.current ?? viewport
      const viewportRect = viewport.getBoundingClientRect()
      const contentRect = content.getBoundingClientRect()
      const qx =
        viewportRect.left + viewportRect.width / 2 - (contentRect.left + contentRect.width / 2)
      const qy =
        viewportRect.top + viewportRect.height / 2 - (contentRect.top + contentRect.height / 2)
      commitTransform((prev) => {
        const nextScale = clampZoom(prev.scale * factor, minScale, maxScale)
        return anchoredZoom(prev, nextScale, qx, qy)
      })
    },
    [commitTransform, contentRef, maxScale, minScale, viewportRef],
  )

  const zoomTo = useCallback(
    (scale: number, options?: { readonly resetPan?: boolean | undefined }): void => {
      const viewport = viewportRef.current
      if (!viewport) return
      const content = contentRef?.current ?? viewport
      const viewportRect = viewport.getBoundingClientRect()
      const contentRect = content.getBoundingClientRect()
      // Anchor on the viewport centre so an absolute jump (e.g. image 100%)
      // does not drift with the current pan.
      const qx =
        viewportRect.left + viewportRect.width / 2 - (contentRect.left + contentRect.width / 2)
      const qy =
        viewportRect.top + viewportRect.height / 2 - (contentRect.top + contentRect.height / 2)
      commitTransform((prev) => {
        const nextScale = clampZoom(scale, minScale, maxScale)
        if (options?.resetPan === true) return { scale: nextScale, x: 0, y: 0 }
        return anchoredZoom(prev, nextScale, qx, qy)
      })
    },
    [commitTransform, contentRef, maxScale, minScale, viewportRef],
  )

  const reset = useCallback((): void => commitTransform(IDENTITY_ZOOM), [commitTransform])
  const zoomIn = useCallback((): void => zoomBy(ZOOM_IN_FACTOR), [zoomBy])
  const zoomOut = useCallback((): void => zoomBy(ZOOM_OUT_FACTOR), [zoomBy])
  const panBy = useCallback(
    (dx: number, dy: number): void => {
      commitTransform((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))
    },
    [commitTransform],
  )

  return {
    transform,
    scale: transform.scale,
    isZoomed: !isIdentityZoom(transform),
    canZoomIn: transform.scale < maxScale,
    canZoomOut: transform.scale > minScale,
    reset,
    zoomIn,
    zoomOut,
    zoomBy,
    zoomTo,
    panBy,
  }
}
