/*---------------------------------------------------------------------------------------------
 *  Tests for the Monaco-native context-menu opener shared by diff and Output editors.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import type { monaco } from '../../monaco/MonacoLoader.js'
import { openNativeEditorContextMenu } from '../nativeContextMenu.js'

const CONTEXTMENU = 1 as monaco.editor.EditorOption

function fakeEditor(enabled: boolean) {
  const trigger = vi.fn()
  return {
    trigger,
    editor: { getOption: () => enabled, trigger } as unknown as Parameters<
      typeof openNativeEditorContextMenu
    >[0],
  }
}

describe('openNativeEditorContextMenu', () => {
  it('triggers Monaco’s own action when the editor keeps its native menu', () => {
    const { editor, trigger } = fakeEditor(true)

    expect(openNativeEditorContextMenu(editor, CONTEXTMENU)).toBe(true)
    expect(trigger).toHaveBeenCalledWith('vim', 'editor.action.showContextMenu', null)
  })

  it('reports failure without triggering when the native menu is disabled', () => {
    const { editor, trigger } = fakeEditor(false)

    expect(openNativeEditorContextMenu(editor, CONTEXTMENU)).toBe(false)
    expect(trigger).not.toHaveBeenCalled()
  })
})
