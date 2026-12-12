/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Reveal an already-open singleton editor, wherever it lives.
 *
 *  IEditorService.openEditor only dedupes within the *active* group, which is
 *  correct for files (the same file may legitimately be open in two split
 *  groups) but wrong for singleton editors like Git Graph or AI Settings: with
 *  one already open in another group, running its command opened a second copy
 *  in the active group. Call this first and only construct a fresh input when
 *  it returns false.
 *--------------------------------------------------------------------------------------------*/

import type { EditorInput, IEditorGroup, IEditorGroupsService } from '@universe-editor/platform'
import type { IWindowFocusService } from '../windows/windowFocusService.js'

export interface EditorInGroup {
  readonly group: IEditorGroup
  readonly editor: EditorInput
}

/**
 * Find the first editor matching `predicate` in the given order. With
 * `preferActiveEditor`, a group where the match is that group's active editor
 * wins over an earlier group that only has it in the background. Ordering
 * policy stays with the caller.
 */
export function findEditorInGroups(
  groups: readonly IEditorGroup[],
  predicate: (editor: EditorInput) => boolean,
  preferActiveEditor = false,
): EditorInGroup | undefined {
  let opened: EditorInGroup | undefined
  for (const group of groups) {
    const editor = group.editors.find(predicate)
    if (!editor) continue
    if (!preferActiveEditor || group.activeEditor === editor) return { group, editor }
    opened ??= { group, editor }
  }
  return opened
}

/**
 * Activate the first editor matching `predicate` across all groups, preferring
 * the active group so a duplicate elsewhere doesn't yank the user out of the
 * group they are working in. Returns false when no group holds a match.
 */
export function revealEditorInGroups(
  groups: IEditorGroupsService,
  predicate: (editor: EditorInput) => boolean,
  windowFocus?: IWindowFocusService,
): boolean {
  const active = groups.activeGroup
  const found = findEditorInGroups(
    [active, ...groups.groups.filter((g) => g !== active)],
    predicate,
  )
  if (!found) return false
  groups.activateGroup(found.group)
  found.group.setActive(found.editor)
  windowFocus?.focusGroup(found.group)
  // This is an explicit reveal, so the editor must take focus in its group.
  // focusGroup records a cross-window activation as "preserve focus", which
  // makes EditorGroupView skip the activation focus effect entirely; clearing
  // it here mirrors activateGroupAndFocus (see auxiliary-editor-windows.md).
  found.group.preserveFocusOnActivation?.(false)
  return true
}
