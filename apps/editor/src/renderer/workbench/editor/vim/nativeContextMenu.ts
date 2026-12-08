/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Opens the Monaco-built context menu when a diff editor has no workbench
 *  menu adapter attached.
 *--------------------------------------------------------------------------------------------*/

import type { monaco } from '../monaco/MonacoLoader.js'

type NativeContextMenuEditor = Pick<monaco.editor.ICodeEditor, 'getOption' | 'trigger'>

/**
 * Returns false when the editor has Monaco's context menu disabled, so the Vim
 * controller can report `Unsupported` instead of swallowing the key silently.
 */
export function openNativeEditorContextMenu(
  editor: NativeContextMenuEditor,
  contextmenuOption: monaco.editor.EditorOption,
): boolean {
  if (editor.getOption(contextmenuOption) === false) return false
  editor.trigger('vim', 'editor.action.showContextMenu', null)
  return true
}
