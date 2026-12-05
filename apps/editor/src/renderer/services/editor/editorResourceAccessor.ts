/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  EditorInput → the file it is about.
 *  getOriginalResource — VSCode `EditorResourceAccessor.getOriginalUri(editor,
 *  { supportSideBySide: PRIMARY })` counterpart: the single place that maps an
 *  active EditorInput to the on-disk file it "is about". Views that follow the
 *  active editor (Timeline, …) use it so opening a diff/merge of a file keeps
 *  the follow target on that file instead of dropping to undefined.
 *  getEditorFileResource — file-command semantics (Reveal in Explorer, tab
 *  context menu): previews map to the source file they render; everything else
 *  uses its own resource.
 *--------------------------------------------------------------------------------------------*/

import { URI, type EditorInput, type IEditorInput } from '@universe-editor/platform'
import { DiffEditorInput } from './DiffEditorInput.js'
import { FileEditorInput } from './FileEditorInput.js'
import { HtmlPreviewInput } from './HtmlPreviewInput.js'
import { MarkdownPreviewInput } from './MarkdownPreviewInput.js'
import { MergeEditorInput } from './MergeEditorInput.js'
import { WebviewDiffInput } from './WebviewDiffInput.js'

/**
 * The file an editor input is about, or undefined when it has no single backing
 * file (virtual editors). A diff resolves to its modified (right-hand) side —
 * for a same-file diff that falls back to the original side's file URI — and a
 * merge editor to the conflicted file, so the Timeline keeps showing the file's
 * history while its diff/merge is active.
 */
export function getOriginalResource(editor: IEditorInput | undefined | null): URI | undefined {
  if (editor instanceof FileEditorInput) return editor.resource
  if (editor instanceof DiffEditorInput) return editor.modifiedUri
  if (editor instanceof WebviewDiffInput) return editor.rightUri
  if (editor instanceof MergeEditorInput) return editor.fileUri
  return undefined
}

/**
 * The source file a preview tab renders. A preview's own `resource` is a virtual
 * `<name>-preview:` identity, so file commands must resolve `sourceUri` instead.
 */
export function previewSourceResource(input: unknown): URI | undefined {
  if (input instanceof MarkdownPreviewInput) return input.sourceUri
  if (input instanceof HtmlPreviewInput) return input.sourceUri
  return undefined
}

/**
 * The resource an editor tab's file commands should act on: previews map to
 * their source file, everything else (file editor, image, custom editor, …)
 * uses its own resource. Callers that need an on-disk file must still filter
 * with `isFileSystemUri` — virtual inputs (settings, docs, untitled) keep their
 * virtual scheme here.
 */
export function getEditorFileResource(editor: EditorInput | undefined | null): URI | undefined {
  if (!editor) return undefined
  return previewSourceResource(editor) ?? editor.resource
}
