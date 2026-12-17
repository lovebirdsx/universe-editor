/*---------------------------------------------------------------------------------------------
 *  Shared "reveal this group" helper: make the group active, move OS focus to
 *  the window that owns it, then put DOM focus in its active editor.
 *
 *  Callers must pass every service captured synchronously — `ServicesAccessor`
 *  is invalid after the first await.
 *--------------------------------------------------------------------------------------------*/

import {
  PartId,
  type EditorInput,
  type IContextKeyService,
  type IEditorGroup,
  type IEditorGroupsService,
  type IFocusStackService,
} from '@universe-editor/platform'
import { focusEditorInput } from './editorFocus.js'
import type { IWindowFocusService } from '../windows/windowFocusService.js'

export interface ActivateGroupFocusContext {
  readonly groups: IEditorGroupsService
  readonly contextKeyService: IContextKeyService
  readonly windowFocus: IWindowFocusService
  readonly focusStack?: IFocusStackService | undefined
}

export function activateGroupAndFocus(
  group: IEditorGroup,
  ctx: ActivateGroupFocusContext,
  editor?: EditorInput,
): void {
  if (editor && group.activeEditor !== editor) group.setActive(editor)
  ctx.groups.activateGroup(group)
  ctx.focusStack?.push({ partId: PartId.EditorArea, groupId: group.id })
  // The native request and DOM focus are allowed to land in either order:
  // ownership follows the confirmed focus event, not this DOM focus.
  ctx.windowFocus.focusGroup(group)
  // An explicit reveal must not inherit a background window's preserve-focus
  // intent, or the late-mounted editor refuses the focus installed above.
  group.preserveFocusOnActivation?.(false)
  const active = group.activeEditor
  if (!active) return
  focusEditorInput(active, ctx.contextKeyService, group.id)
}
