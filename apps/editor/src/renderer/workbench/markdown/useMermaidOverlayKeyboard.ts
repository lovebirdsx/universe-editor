/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Keyboard controls for the expanded Mermaid viewer. The viewer is a
 *  `data-renderer-dialog` modal, so global keybindings and the Vim dispatcher
 *  deliberately bow out; this hook owns the panel's keys instead. Works with
 *  Vim mode on or off.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useRef, type RefObject } from 'react'
import type { UseZoomPanResult } from '@universe-editor/workbench-ui'
import {
  INITIAL_MERMAID_VIEW_STATE,
  reduceMermaidViewKey,
  type MermaidViewCommand,
} from './mermaidViewKeys.js'

export interface MermaidOverlayKeyboardOptions {
  readonly panelRef: RefObject<HTMLElement | null>
  readonly stageRef: RefObject<HTMLElement | null>
  readonly zoom: UseZoomPanResult
  readonly onClose: () => void
}

export function useMermaidOverlayKeyboard({
  panelRef,
  stageRef,
  zoom,
  onClose,
}: MermaidOverlayKeyboardOptions): void {
  // Keep the latest callbacks without re-subscribing on every render.
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    let state = INITIAL_MERMAID_VIEW_STATE

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const result = reduceMermaidViewKey(state, e.key)
      state = result.state
      if (!result.handled) return
      e.preventDefault()
      e.stopPropagation()
      const command = result.command
      if (command === undefined) return
      if (command.type === 'close') {
        if (!e.repeat) onCloseRef.current()
        return
      }
      applyCommand(command, zoomRef.current, stageRef.current)
    }

    panel.addEventListener('keydown', onKeyDown)
    return () => panel.removeEventListener('keydown', onKeyDown)
  }, [panelRef, stageRef])
}

function applyCommand(
  command: Exclude<MermaidViewCommand, { type: 'close' }>,
  zoom: UseZoomPanResult,
  stage: HTMLElement | null,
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
      const half = (stage?.clientHeight ?? 0) / 2 || 200
      zoom.panBy(0, command.dir * half * command.count)
      return
    }
  }
}
