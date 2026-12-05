/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Maps an editor tab to the resource its right-click file commands (Copy Name /
 *  Path / Relative Path, Reveal in Explorer, Open Containing Folder) should act
 *  on. For most inputs that is the input's own `resource`; for a markdown/html
 *  preview the tab carries a virtual `<name>-preview:` URI, so we route those
 *  commands to the underlying source file instead — otherwise the
 *  `resourceScheme == file` when-clauses hide every file command on a preview
 *  tab and the commands would have no `file:` URI to run against. Diff/merge
 *  inputs keep their synthetic scheme on purpose: their path commands stay hidden.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '@universe-editor/platform'
import { previewSourceResource } from '../../services/editor/editorResourceAccessor.js'

export function tabContextMenuResource(input: unknown): URI | null {
  const previewSource = previewSourceResource(input)
  if (previewSource) return previewSource
  const resource = (input as { resource?: unknown }).resource
  return resource instanceof URI ? resource : null
}
