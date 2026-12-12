/*---------------------------------------------------------------------------------------------
 *  Focus hand-off for graph row lists (Git Graph / Perforce Graph).
 *
 *  The listboxes only exist in the loaded state, but activation focus can ask
 *  for them while `Loading…` is up — or before the React tree has mounted at
 *  all (workspace / overlay focus restore). A one-shot flag in the view loses
 *  that request on the next full reload; a module-level callback cannot be
 *  claimed by a component that has not mounted yet. Requests therefore wait on
 *  the EditorInput instance itself: the component's `input` prop and the
 *  input's `focus()` method hold the same object, and a disposed input cannot
 *  leak its request into another tab or window.
 *--------------------------------------------------------------------------------------------*/

export type GraphRowsFocusCallback = () => boolean

export interface GraphRowsFocusTarget {
  focusRows: GraphRowsFocusCallback | null
  focusRowsByGroup: Map<number, GraphRowsFocusCallback>
}

const pendingByInput = new WeakMap<object, Set<number | undefined>>()

/**
 * Ask the mounted graph to focus its row list. Returns the callback's own
 * result — `false` makes `focusEditorInput` fall back to the editor-group body,
 * which keeps keyboard focus inside the editor area while the list is loading.
 * With a group id there is deliberately no fallback to the process-wide
 * callback: that callback may belong to the same editor in another window.
 */
export function requestGraphRowsFocus(
  input: object,
  target: GraphRowsFocusTarget,
  groupId?: number,
): boolean {
  const callback = groupId === undefined ? target.focusRows : target.focusRowsByGroup.get(groupId)
  if (callback) return callback()
  let pending = pendingByInput.get(input)
  if (!pending) {
    pending = new Set()
    pendingByInput.set(input, pending)
  }
  pending.add(groupId)
  return false
}

/** Consume the mounted component's pending request. Atomic: true exactly once. */
export function takeGraphRowsFocusRequest(input: object, groupId: number | undefined): boolean {
  const pending = pendingByInput.get(input)
  if (!pending?.delete(groupId)) return false
  if (pending.size === 0) pendingByInput.delete(input)
  return true
}
