/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Locate the mounted Monaco source editor backing a markdown preview. Shared by
 *  the scroll sync and source-cursor highlight so both bind to the same editor
 *  instance. Scoped to the preview's editor part and matched per group: the same
 *  file can be mounted in several splits/windows, and `FileEditorRegistry.get`
 *  without a group id would return whichever mount registered last.
 *--------------------------------------------------------------------------------------------*/

import type {
  IEditorGroup,
  IEditorGroupsService,
  IUriIdentityService,
  URI,
} from '@universe-editor/platform'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import type { monaco } from './monaco/MonacoLoader.js'

export function findMountedMarkdownSourceEditor(
  groupsService: IEditorGroupsService,
  uriIdentity: IUriIdentityService,
  sourceUri: URI,
  previewGroup?: IEditorGroup | null,
): monaco.editor.IStandaloneCodeEditor | undefined {
  const candidates = previewGroup?.part?.groups ?? groupsService.groups
  const previewGroupId = previewGroup?.id
  let fallback: monaco.editor.IStandaloneCodeEditor | undefined
  for (const group of candidates) {
    for (const editor of group.editors) {
      if (editor instanceof FileEditorInput && uriIdentity.isEqual(editor.resource, sourceUri)) {
        const instance = FileEditorRegistry.get(editor, group.id)
        if (!instance) continue
        // Prefer the split actually showing the source, not a background tab or
        // the preview's own group.
        if (group.id !== previewGroupId && group.activeEditor === editor) return instance
        fallback ??= instance
      }
    }
  }
  return fallback
}
