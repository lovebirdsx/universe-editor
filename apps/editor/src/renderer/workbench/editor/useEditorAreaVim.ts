/*---------------------------------------------------------------------------------------------
 *  Universe Editor Authors. All rights reserved.
 *
 *  Vim adapter for an editor group with no active editor (the Welcome fallback).
 *  The group body carries DOM focus when the user clicks the blank page, so
 *  registering it as a surface lets the workbench-level Vim keys (leader,
 *  Ctrl+O/I) work there. Bare keys stay unbound on purpose: there is no list to
 *  navigate, and swallowing them is the Normal-mode contract.
 *--------------------------------------------------------------------------------------------*/

import type { IEditorGroup } from '@universe-editor/platform'
import {
  isInteractiveElement,
  useVimSurface,
  type IVimSurfaceActions,
} from '@universe-editor/workbench-ui'

const NO_ACTIONS: IVimSurfaceActions = {}

export function editorAreaSurfaceKey(groupId: number): string {
  return `editorArea:${groupId}`
}

export function useEditorAreaVim(options: {
  readonly group: IEditorGroup
  readonly getBody: () => HTMLElement | null
}): void {
  useVimSurface({
    id: editorAreaSurfaceKey(options.group.id),
    kind: 'editorArea',
    focus: 'within',
    getElement: () => options.getBody(),
    getSurfaceKey: () => editorAreaSurfaceKey(options.group.id),
    defaultMode: 'normal',
    // The same body hosts the active editor; only an empty group may claim it.
    // A focused button / link (the Welcome page) owns Space and Enter itself.
    get enabled() {
      if (options.group.activeEditor !== undefined) return false
      const body = options.getBody()
      return !isInteractiveElement(body?.ownerDocument.activeElement ?? null)
    },
    actions: NO_ACTIONS,
  })
}
