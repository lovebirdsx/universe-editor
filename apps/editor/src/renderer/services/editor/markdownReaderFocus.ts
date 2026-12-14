/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  focusMarkdownReaderInput — shared focus handoff for EditorInputs backed by a plain
 *  scrollable markdown reader (no Monaco instance). Routes to the controller registered
 *  by useMarkdownReaderNav, keyed by the surface's registry URI and owning group, so an
 *  auxiliary window never steals focus from the main window's same-resource reader.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '@universe-editor/platform'
import { MarkdownPreviewRegistry } from './MarkdownPreviewRegistry.js'

export function focusMarkdownReaderInput(resource: URI, groupId?: number): boolean {
  const controller = MarkdownPreviewRegistry.getForFocus(resource, groupId)
  if (!controller) return false
  controller.focus()
  return true
}
