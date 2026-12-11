/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useTreeRowFocusMemory — keep a Tree view's row cursor across unmounts and
 *  restore it when the view regains focus.
 *
 *  `focusView` only guarantees the view container gets DOM focus. The tree's
 *  model (and with it the cursor) can be recreated while the user was away, so
 *  onFocus would otherwise seed the first row and lose the row the user came
 *  back for.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useRef } from 'react'
import {
  seedTreeFocusCursor,
  type ITreeFocusSource,
  type IVisibleNode,
  type TreeModel,
} from '@universe-editor/workbench-ui'
import { recallViewRow, rememberViewRow } from './viewFocusMemory.js'

export interface ITreeRowFocusMemoryOptions<T> {
  /** Partition key (view id / followed resource); undefined disables memory. */
  readonly memoryKey: string | undefined
  readonly model: TreeModel<T>
  /** Stable row identity; undefined for non-row entries (load-more, headers). */
  readonly getRowKey: (element: T) => string | undefined
  /** Landing row when neither a cursor nor a remembered row is available. */
  readonly getFallbackNode?: (visible: readonly IVisibleNode<T>[]) => IVisibleNode<T> | undefined
  /** Used to retry the landing when rows arrive after the container got focus. */
  readonly getContainer?: () => HTMLElement | null
}

export function useTreeRowFocusMemory<T>(
  options: ITreeRowFocusMemoryOptions<T>,
): (source: ITreeFocusSource) => void {
  const { model } = options
  // Read the latest callbacks through a ref so the event subscriptions only
  // depend on the model, not on freshly allocated closures.
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    const d = model.onDidChangeSelection(() => {
      const { memoryKey, getRowKey } = optionsRef.current
      if (memoryKey === undefined) return
      const focusedId = model.focused
      if (focusedId === null) return
      const node = model.getVisibleNodes().find((n) => n.id === focusedId)
      if (!node) return
      const rowKey = getRowKey(node.element)
      if (rowKey !== undefined) rememberViewRow(memoryKey, rowKey)
    })
    return () => d.dispose()
  }, [model])

  const restore = useCallback(
    (source: ITreeFocusSource): boolean => {
      const { memoryKey, getRowKey, getFallbackNode } = optionsRef.current
      const visible = model.getVisibleNodes()
      const focusedId = model.focused
      if (focusedId !== null && visible.some((n) => n.id === focusedId)) return true
      const remembered = memoryKey === undefined ? undefined : recallViewRow(memoryKey)
      const target =
        (remembered === undefined
          ? undefined
          : visible.find((n) => getRowKey(n.element) === remembered)) ??
        getFallbackNode?.(visible) ??
        visible[0]
      if (!target) return false
      seedTreeFocusCursor(model, target.id, source)
      return true
    },
    [model],
  )

  // Async providers can deliver rows after the container received focus. Retry
  // only while the tree still owns DOM focus, so a background refresh never
  // moves a selection the user did not make.
  useEffect(() => {
    const d = model.onDidChangeStructure(() => {
      if (model.focused !== null) return
      const container = optionsRef.current.getContainer?.()
      if (!container) return
      if (!container.contains(container.ownerDocument.activeElement)) return
      restore('keyboard')
    })
    return () => d.dispose()
  }, [model, restore])

  return useCallback(
    (source: ITreeFocusSource) => {
      restore(source)
    },
    [restore],
  )
}
