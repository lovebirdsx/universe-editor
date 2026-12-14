/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Click a rendered markdown block to jump back to its source line. Plain clicks
 *  are reserved for reading gestures (text selection, link activation, task
 *  checkboxes), so navigation waits out a possible double-click and only fires
 *  for a collapsed selection after a stationary pointer. Any subsequent
 *  interaction cancels the pending jump so a click never fires after the user has
 *  moved on to another gesture.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, type RefObject } from 'react'
import { ICommandService, type IEditorGroup } from '@universe-editor/platform'
import { isElementLike, isInteractiveElement } from '@universe-editor/workbench-ui'
import { MARKDOWN_SHOW_SOURCE_COMMAND } from '../../services/editor/markdownCommands.js'
import type { MarkdownPreviewInput } from '../../services/editor/MarkdownPreviewInput.js'
import { MARKDOWN_SOURCE_BLOCK_SELECTOR, sourceLineForBlock } from './previewScrollMap.js'
import { useService } from '../useService.js'

// Matches the common system double-click interval so a slow double-click word
// selection still cancels the jump instead of switching to the source.
const CLICK_CONFIRM_MS = 500
const DRAG_TOLERANCE_PX = 4

const BLOCK_CLICK_IGNORE_SELECTOR = '[data-md-block-click-ignore]'

export function useMarkdownPreviewClickToSource(options: {
  readonly rootRef: RefObject<HTMLElement | null>
  readonly input: MarkdownPreviewInput
  readonly group: IEditorGroup | undefined
}): void {
  const { rootRef, input, group } = options
  const commandService = useService(ICommandService)

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const ownerDocument = root.ownerDocument
    const ownerWindow = ownerDocument.defaultView
    let pointerDown: { readonly x: number; readonly y: number } | undefined
    let pending: number | undefined

    const hasTextSelection = (): boolean => {
      const selection = ownerWindow?.getSelection()
      return selection !== null && selection !== undefined && !selection.isCollapsed
    }

    const cancelPending = (): void => {
      if (pending === undefined) return
      ownerWindow?.clearTimeout(pending)
      pending = undefined
    }

    const onDocumentPointerDown = (): void => {
      cancelPending()
      pointerDown = undefined
    }

    const onPointerDown = (event: MouseEvent): void => {
      pointerDown = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined
    }

    const onClick = (event: MouseEvent): void => {
      cancelPending()
      const down = pointerDown
      pointerDown = undefined
      if (event.detail > 1) return
      if (
        down === undefined ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }
      if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > DRAG_TOLERANCE_PX) return
      const target = isElementLike(event.target) ? event.target : undefined
      if (!target) return
      if (isInteractiveElement(target) || target.closest(BLOCK_CLICK_IGNORE_SELECTOR) !== null) {
        return
      }
      const block = target.closest<HTMLElement>(MARKDOWN_SOURCE_BLOCK_SELECTOR)
      if (!block || !root.contains(block)) return
      const line = sourceLineForBlock(block)
      if (line === undefined) return
      if (hasTextSelection()) return

      pending = ownerWindow?.setTimeout(() => {
        pending = undefined
        if (hasTextSelection()) return
        const arg = {
          ...(group?.id !== undefined ? { groupId: group.id } : {}),
          editorId: input.id,
          resource: input.resource.toJSON(),
          line,
        }
        void commandService.executeCommand(MARKDOWN_SHOW_SOURCE_COMMAND, arg)
      }, CLICK_CONFIRM_MS)
    }

    const onDoubleClick = (): void => cancelPending()

    // A jump queued by a click must not survive the next gesture. Document-level
    // capture catches clicks outside the preview (other tab/sidebar/window), while
    // key/wheel/scroll cover reading and Mermaid keyboard workflows.
    ownerDocument.addEventListener('pointerdown', onDocumentPointerDown, true)
    ownerDocument.addEventListener('keydown', cancelPending, true)
    ownerDocument.addEventListener('wheel', cancelPending, true)
    root.addEventListener('scroll', cancelPending, { passive: true })
    ownerWindow?.addEventListener('blur', cancelPending)
    root.addEventListener('pointerdown', onPointerDown as EventListener)
    root.addEventListener('click', onClick as EventListener)
    root.addEventListener('dblclick', onDoubleClick)
    return () => {
      cancelPending()
      ownerDocument.removeEventListener('pointerdown', onDocumentPointerDown, true)
      ownerDocument.removeEventListener('keydown', cancelPending, true)
      ownerDocument.removeEventListener('wheel', cancelPending, true)
      root.removeEventListener('scroll', cancelPending)
      ownerWindow?.removeEventListener('blur', cancelPending)
      root.removeEventListener('pointerdown', onPointerDown as EventListener)
      root.removeEventListener('click', onClick as EventListener)
      root.removeEventListener('dblclick', onDoubleClick)
    }
  }, [commandService, group, input, rootRef])
}
