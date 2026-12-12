/*---------------------------------------------------------------------------------------------
 *  useGraphRowsFocus — keep activation focus aimed at a graph's row listbox even
 *  though the listbox is unmounted while the graph loads.
 *
 *  The request is remembered across renders (not one-shot), survives a second
 *  full reload that unmounts the focused list, and is dropped when the user has
 *  moved focus somewhere that is not the graph or its group body. Components
 *  hand the list ref in; the returned `requestFocus` is what the view state
 *  registers for EditorInput.focus().
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { IEditorGroup, IEditorInput } from '@universe-editor/platform'
import {
  takeGraphRowsFocusRequest,
  type GraphRowsFocusTarget,
} from '../../services/editor/graphRowsFocus.js'
import { currentWorkbenchDocumentOrUndefined } from '../../services/windows/workbenchDocuments.js'

interface ArmedFocus {
  readonly groupId: number | undefined
  /** Focus owner when the request arrived; an unchanged owner has not interacted. */
  readonly baseline: Element | null
}

export interface GraphRowsFocusHandle {
  /** Focus the list now, or remember the request until it mounts. */
  requestFocus(): boolean
  /** Re-arm before a reload unmounts the list, but only if the list itself had focus. */
  retainBeforeReload(): void
}

export interface UseGraphRowsFocusOptions {
  readonly input: IEditorInput
  readonly group: IEditorGroup | null
  readonly target: GraphRowsFocusTarget
  readonly scrollRef: RefObject<HTMLDivElement | null>
}

export function useGraphRowsFocus({
  input,
  group,
  target,
  scrollRef,
}: UseGraphRowsFocusOptions): GraphRowsFocusHandle {
  const groupRef = useRef(group)
  groupRef.current = group
  const armedRef = useRef<ArmedFocus | null>(null)

  const arm = useCallback(() => {
    const list = scrollRef.current
    const doc = list?.ownerDocument ?? currentWorkbenchDocumentOrUndefined()
    if (!doc) return
    armedRef.current = { groupId: groupRef.current?.id, baseline: doc.activeElement }
  }, [scrollRef])

  const requestFocus = useCallback((): boolean => {
    const list = scrollRef.current
    if (!list) {
      arm()
      return false
    }
    // A newer explicit request supersedes an older deferred one.
    armedRef.current = null
    list.focus()
    return list.contains(list.ownerDocument.activeElement)
  }, [arm, scrollRef])

  const retainBeforeReload = useCallback(() => {
    const list = scrollRef.current
    if (!list?.contains(list.ownerDocument.activeElement)) return
    arm()
  }, [arm, scrollRef])

  // Layout effect on purpose: EditorGroupView's activation focus also runs in a
  // layout effect, and child layout effects run before the parent's — a passive
  // registration would miss the first focus request on open.
  useLayoutEffect(() => {
    const focusRows = () => requestFocus()
    target.focusRows = focusRows
    const groupId = group?.id
    if (group) target.focusRowsByGroup.set(group.id, focusRows)
    // A request made before this component mounted has no callback to call.
    if (
      takeGraphRowsFocusRequest(input, groupId) ||
      (groupId !== undefined && takeGraphRowsFocusRequest(input, undefined))
    ) {
      arm()
    }
    return () => {
      if (groupId !== undefined && target.focusRowsByGroup.get(groupId) === focusRows) {
        target.focusRowsByGroup.delete(groupId)
      }
      if (target.focusRows === focusRows) target.focusRows = null
      // Do NOT clear `armedRef` here: StrictMode runs this cleanup between its
      // two mount passes and the deferred request must survive it.
    }
  }, [input, group, target, requestFocus, arm])

  // Runs after every render, i.e. also in the commit that mounts the list.
  useLayoutEffect(() => {
    const armed = armedRef.current
    const list = scrollRef.current
    if (!armed || !list) return
    armedRef.current = null
    if (!canConsumeFocus(list, armed)) return
    list.focus()
  })

  return { requestFocus, retainBeforeReload }
}

function canConsumeFocus(list: HTMLDivElement, armed: ArmedFocus): boolean {
  if (!list.isConnected) return false
  const doc = list.ownerDocument
  const active = doc.activeElement
  if (!active || active === doc.body || active === doc.documentElement) return true
  if (!active.isConnected) return true
  if (list.contains(active)) return true
  // The baseline only counts when it was outside the graph. A search box or
  // toolbar button inside the group body means the user is already interacting
  // with the graph; do not yank focus away to the list when it finishes loading.
  if (active === armed.baseline && !isInsideEditorGroupBody(active, armed.groupId)) return true
  // Only the body element itself is the `focusEditorInput` fallback. The whole
  // graph tree (search box, repo picker, toolbar) is also inside that body, so
  // accepting descendants here would treat a focused search box as the fallback
  // and steal it once loading ends.
  return isEditorGroupBodyElement(active, armed.groupId)
}

function editorGroupBodyOf(node: Element): Element | null {
  return node.closest('[data-testid="editor-group-body"]')
}

function isEditorGroupBodyElement(active: Element, groupId: number | undefined): boolean {
  const body = editorGroupBodyOf(active)
  if (!body || body !== active) return false
  if (groupId === undefined) return true
  return body.closest('[data-group-id]')?.getAttribute('data-group-id') === String(groupId)
}

function isInsideEditorGroupBody(node: Element, groupId: number | undefined): boolean {
  const body = editorGroupBodyOf(node)
  if (!body) return false
  if (groupId === undefined) return true
  return body.closest('[data-group-id]')?.getAttribute('data-group-id') === String(groupId)
}
