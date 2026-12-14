/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Highlight the rendered block containing the source editor's current cursor line
 *  while a markdown preview sits next to its source. Side-by-side only: in toggle
 *  mode the source editor is detached, and another split's editor for the same URI
 *  must not drive this preview (same guard as the scroll sync).
 *--------------------------------------------------------------------------------------------*/

import { useEffect, type RefObject } from 'react'
import {
  IEditorGroupsService,
  IUriIdentityService,
  markAsSingleton,
  type IEditorGroup,
  type IDisposable,
  type URI,
} from '@universe-editor/platform'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { findMountedMarkdownSourceEditor } from './markdownSourceEditor.js'
import { MARKDOWN_SOURCE_BLOCK_SELECTOR, findBlockForSourceLine } from './previewScrollMap.js'
import { useService } from '../useService.js'

export const ACTIVE_SOURCE_BLOCK_ATTR = 'data-md-active-source-block'

export function useMarkdownSourceBlockHighlight(
  previewRootRef: RefObject<HTMLElement | null>,
  sourceUri: URI,
  enabled = true,
  previewGroup?: IEditorGroup | null,
): void {
  const groupsService = useService(IEditorGroupsService)
  const uriIdentity = useService(IUriIdentityService)

  useEffect(() => {
    if (!enabled) return
    const root = previewRootRef.current
    if (!root) return

    let disposed = false
    let currentEditor: ReturnType<typeof findMountedMarkdownSourceEditor>
    let cursorSub: IDisposable | undefined
    let blocks: HTMLElement[] | undefined
    let activeLine: number | undefined
    let marked: HTMLElement | undefined

    const clearMarked = (): void => {
      marked?.removeAttribute(ACTIVE_SOURCE_BLOCK_ATTR)
      marked = undefined
    }

    const apply = (): void => {
      if (disposed) return
      if (activeLine === undefined) {
        clearMarked()
        return
      }
      blocks ??= Array.from(root.querySelectorAll<HTMLElement>(MARKDOWN_SOURCE_BLOCK_SELECTOR))
      const next = findBlockForSourceLine(blocks, activeLine)
      if (next === marked) return
      clearMarked()
      if (next) {
        next.setAttribute(ACTIVE_SOURCE_BLOCK_ATTR, '')
        marked = next
      }
    }

    const setLine = (line: number | undefined): void => {
      activeLine = line
      apply()
    }

    const reattach = (): void => {
      if (disposed) return
      const next = findMountedMarkdownSourceEditor(
        groupsService,
        uriIdentity,
        sourceUri,
        previewGroup,
      )
      if (next === currentEditor) return
      cursorSub?.dispose()
      cursorSub = undefined
      currentEditor = next
      if (!next) {
        setLine(undefined)
        return
      }
      const syncCursor = (): void => setLine(next.getPosition()?.lineNumber)
      cursorSub = next.onDidChangeCursorSelection(syncCursor)
      syncCursor()
    }

    const Observer = root.ownerDocument.defaultView?.MutationObserver ?? MutationObserver
    const observer = new Observer((records) => {
      if (
        records.some(
          (record) =>
            record.type === 'attributes' ||
            record.type === 'characterData' ||
            record.addedNodes.length > 0 ||
            record.removedNodes.length > 0,
        )
      ) {
        blocks = undefined
        apply()
      }
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-line'],
    })
    const registrySub = markAsSingleton(FileEditorRegistry.onDidChange(reattach))
    reattach()

    return () => {
      disposed = true
      observer.disconnect()
      registrySub.dispose()
      cursorSub?.dispose()
      clearMarked()
    }
  }, [enabled, groupsService, previewGroup, previewRootRef, sourceUri, uriIdentity])
}
