/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import type { editor } from 'monaco-editor'
import { getActiveDocument, getWindowsCount } from 'monaco-editor/esm/vs/base/browser/dom.js'
import { StandaloneCodeEditorService } from 'monaco-editor/esm/vs/editor/standalone/browser/standaloneCodeEditorService.js'
import { SyncDescriptor } from 'monaco-editor/esm/vs/platform/instantiation/common/descriptors.js'
import { CancelledCodeEditorOpen } from './monacoErrorRouting.js'

class WorkbenchCodeEditorService extends StandaloneCodeEditorService {
  override async openCodeEditor(
    ...args: Parameters<StandaloneCodeEditorService['openCodeEditor']>
  ) {
    try {
      return await super.openCodeEditor(...args)
    } catch (error) {
      if (error instanceof CancelledCodeEditorOpen) return null
      throw error
    }
  }

  override getFocusedCodeEditor(): editor.ICodeEditor | null {
    if (getWindowsCount() === 1) return super.getFocusedCodeEditor()

    // Electron can leave both documents' editors reporting text focus. Apply
    // Monaco's text-before-widget priority within the window receiving input.
    const activeDocument = getActiveDocument()
    let widgetWithFocus: editor.ICodeEditor | null = null
    for (const editor of this.listCodeEditors()) {
      if (editor.getDomNode()?.ownerDocument !== activeDocument) continue
      if (editor.hasTextFocus()) return editor
      if (editor.hasWidgetFocus()) widgetWithFocus = editor
    }
    return widgetWithFocus
  }
}

export const workbenchCodeEditorService = new SyncDescriptor(WorkbenchCodeEditorService)
