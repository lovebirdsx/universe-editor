/*---------------------------------------------------------------------------------------------
 *  openChangesReview — the single entry point for opening a multi-file review
 *  tab. Both the Session Changes toolbar and the SCM "Changes" group row call it,
 *  so tab identity and pinning stay consistent.
 *--------------------------------------------------------------------------------------------*/

import type { IEditorService } from '@universe-editor/platform'
import {
  ChangesReviewEditorInput,
  type ChangesReviewTarget,
} from '../../services/editor/ChangesReviewEditorInput.js'

export function openChangesReview(
  target: ChangesReviewTarget,
  deps: { readonly editorService: IEditorService },
): void {
  void deps.editorService.openEditor(new ChangesReviewEditorInput(target), { pinned: true })
}
