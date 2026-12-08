/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Keyboard controls shared by zoomable previews. The target owns the keyboard
 *  while focused (the expanded Mermaid panel, or the image preview root); this
 *  hook resolves Vim-style keys and applies them to a `useZoomPan` controller.
 *  Works with Vim mode on or off — the image preview deliberately stays out of
 *  the Vim surface registry, so the dispatcher yields when no surface owns focus.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useRef, type RefObject } from 'react'
import { isEditableElement } from '../dom/domRealm.js'
import { INITIAL_ZOOM_VIEW_STATE, reduceZoomViewKey, type ZoomViewCommand } from './zoomViewKeys.js'
import type { UseZoomPanResult } from './useZoomPan.js'

export interface UseZoomViewKeyboardOptions {
  /** Element that receives the keydown listener and owns the keyboard. */
  readonly targetRef: RefObject<HTMLElement | null>
  /** Used for half-viewport panning; falls back to the target's height. */
  readonly viewportRef?: RefObject<HTMLElement | null> | undefined
  readonly zoom: UseZoomPanResult
  readonly onClose?: (() => void) | undefined
  readonly onActualSize?: (() => void) | undefined
  readonly enableClose?: boolean | undefined
  readonly enableActualSize?: boolean | undefined
  readonly panStep?: number | undefined
  /** Defaults to true. */
  readonly enabled?: boolean | undefined
}

export function useZoomViewKeyboard({
  targetRef,
  viewportRef,
  zoom,
  onClose,
  onActualSize,
  enableClose,
  enableActualSize,
  panStep,
  enabled = true,
}: UseZoomViewKeyboardOptions): void {
  // Keep the latest callbacks without re-subscribing on every render.
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onActualSizeRef = useRef(onActualSize)
  onActualSizeRef.current = onActualSize

  useEffect(() => {
    if (!enabled) return
    const target = targetRef.current
    if (!target) return
    let state = INITIAL_ZOOM_VIEW_STATE

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (isEditableElement(e.target)) return
      const result = reduceZoomViewKey(state, e.key, {
        enableClose: enableClose === true && onCloseRef.current !== undefined,
        enableActualSize: enableActualSize === true && onActualSizeRef.current !== undefined,
        panStep,
      })
      state = result.state
      if (!result.handled) return
      e.preventDefault()
      e.stopPropagation()
      const command = result.command
      if (command === undefined) return
      if (command.type === 'close') {
        if (!e.repeat) onCloseRef.current?.()
        return
      }
      if (command.type === 'actualSize') {
        onActualSizeRef.current?.()
        return
      }
      applyCommand(command, zoomRef.current, viewportRef?.current ?? target)
    }

    target.addEventListener('keydown', onKeyDown)
    return () => target.removeEventListener('keydown', onKeyDown)
  }, [enableActualSize, enableClose, enabled, panStep, targetRef, viewportRef])
}

function applyCommand(
  command: Exclude<ZoomViewCommand, { type: 'close' } | { type: 'actualSize' }>,
  zoom: UseZoomPanResult,
  viewport: HTMLElement,
): void {
  switch (command.type) {
    case 'zoomIn':
      for (let i = 0; i < command.count; i++) zoom.zoomIn()
      return
    case 'zoomOut':
      for (let i = 0; i < command.count; i++) zoom.zoomOut()
      return
    case 'reset':
      zoom.reset()
      return
    case 'pan':
      zoom.panBy(command.dx, command.dy)
      return
    case 'panHalfViewport': {
      const half = viewport.clientHeight / 2 || 200
      zoom.panBy(0, command.dir * half * command.count)
      return
    }
  }
}
