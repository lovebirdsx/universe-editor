/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Open a workspace-symbol location from any gesture (quick pick accept, preview
 *  click, …). Extracted from the '#' picker so the preview path and the picker
 *  cannot drift: both reuse an already-open tab, honor side/new-window targets,
 *  respect locked groups, and reveal the symbol's start position.
 *--------------------------------------------------------------------------------------------*/

import {
  IEditorGroupsService,
  IInstantiationService,
  IUriIdentityService,
  URI,
  type EditorInput,
} from '@universe-editor/platform'
import { FileEditorInput } from './FileEditorInput.js'
import { openInLockAwareGroup } from './openInLockAwareGroup.js'
import { revealSelectionInInput } from './revealEditorPosition.js'
import { canCloneEditorInputForSplit } from './cloneEditorInput.js'
import { ensureSideGroup } from './openToSide.js'
import type { IWindowFocusService } from '../windows/windowFocusService.js'
import type { IAuxiliaryEditorWindowService } from '../windows/auxiliaryEditorWindowService.js'
import type { OpenTarget } from './openTarget.js'

export interface OpenSymbolLocationServices {
  readonly groups: IEditorGroupsService
  readonly instantiation: IInstantiationService
  readonly uriIdentity: IUriIdentityService
  readonly windowFocus: IWindowFocusService
  readonly auxWindows: IAuxiliaryEditorWindowService
}

export interface SymbolLocation {
  readonly uri: URI
  readonly lineNumber: number
  readonly column: number
}

/** Open the symbol's file in an auxiliary editor window. Reuses the open tab's
 *  input as a copy when it can be cloned; otherwise opens a fresh input.
 *  Returns undefined when the window could not take the editor. */
async function openInNewWindow(
  services: OpenSymbolLocationServices,
  uri: URI,
): Promise<EditorInput | undefined> {
  for (const group of services.groups.groups) {
    for (const editor of group.editors) {
      if (editor instanceof FileEditorInput && services.uriIdentity.isEqual(editor.resource, uri)) {
        try {
          const result = await services.auxWindows.openEditorInNewWindow(editor, {
            mode: canCloneEditorInputForSplit(editor) ? 'copy' : 'move',
            source: group,
            preferOtherDisplayMaximized: true,
            reuseExisting: true,
          })
          if (result.ok) return result.editor
        } catch {
          // fall through to the caller's in-window fallback
        }
        return undefined
      }
    }
  }
  const input = services.instantiation.createInstance(FileEditorInput, uri)
  try {
    const result = await services.auxWindows.openEditorInNewWindow(input, {
      mode: 'open',
      pinned: true,
      preferOtherDisplayMaximized: true,
      reuseExisting: true,
    })
    if (result.ok) return result.editor
  } catch {
    // fall through to cleanup + caller fallback
  }
  if (!input.isDisposed) input.dispose()
  return undefined
}

export async function openSymbolLocation(
  services: OpenSymbolLocationServices,
  location: SymbolLocation,
  target: OpenTarget,
): Promise<void> {
  const uri = location.uri
  const revealSymbol = (input: EditorInput): void => {
    void revealSelectionInInput(input, {
      startLineNumber: location.lineNumber,
      startColumn: location.column,
    })
  }
  if (target === 'newWindow') {
    const opened = await openInNewWindow(services, uri)
    if (opened) {
      revealSymbol(opened)
      return
    }
    // Fall back to the in-window open when the auxiliary window failed.
  }
  if (target === 'side') {
    const side = ensureSideGroup(services.groups)
    const existing = side.editors.find(
      (editor): editor is FileEditorInput =>
        editor instanceof FileEditorInput && services.uriIdentity.isEqual(editor.resource, uri),
    )
    if (existing) {
      side.setActive(existing)
      services.windowFocus.focusGroup(side)
      revealSymbol(existing)
      return
    }
    const input = services.instantiation.createInstance(FileEditorInput, uri)
    // ensureSideGroup activated the side group; the lock-aware helper keeps a
    // locked group from swallowing the open. When routed elsewhere it may
    // dedupe to a tab that already owns this file and dispose `input`.
    const opened = openInLockAwareGroup(services.groups, input, {
      activate: true,
      pinned: true,
    })
    revealSymbol(opened)
    return
  }
  let input: FileEditorInput | undefined
  for (const group of services.groups.groups) {
    for (const editor of group.editors) {
      if (editor instanceof FileEditorInput && services.uriIdentity.isEqual(editor.resource, uri)) {
        services.groups.activateGroup(group)
        group.setActive(editor)
        services.windowFocus.focusGroup(group)
        input = editor
        break
      }
    }
    if (input) break
  }
  if (!input) {
    input = services.instantiation.createInstance(FileEditorInput, uri)
    openInLockAwareGroup(services.groups, input, { activate: true, pinned: true })
  }
  revealSymbol(input)
}
