/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Focus decision for the Merge Editor's asynchronously-created Result pane.
 *--------------------------------------------------------------------------------------------*/

/**
 * Whether the Result pane may take activation focus once Monaco has finished
 * creating it. The group's activation focus pass has already run by then, so
 * focus normally sits on the group body (its fallback) on first open; anything
 * else means the user moved focus and must win. Only this group's body counts
 * as the fallback — the whole merge tree lives inside it, so descendants
 * (toolbar, search box) are deliberately rejected.
 */
export function canFocusResultEditor(resultRoot: HTMLElement, groupId: number): boolean {
  const doc = resultRoot.ownerDocument
  const active = doc.activeElement
  if (!active || active === doc.body || active === doc.documentElement) return true
  if (!active.isConnected) return true
  if (resultRoot.contains(active)) return true
  const body = active.closest('[data-testid="editor-group-body"]')
  if (!body || body !== active) return false
  return body.closest('[data-group-id]')?.getAttribute('data-group-id') === String(groupId)
}
