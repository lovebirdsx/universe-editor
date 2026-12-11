/*---------------------------------------------------------------------------------------------
 *  TrustedViewShutdownParticipant — lets dirty trusted-view tabs veto window
 *  shutdown (quit / close window / reload). The extension decides asynchronously
 *  (save / discard / cancel) while the tab is still mounted; only an explicit
 *  allow lets the shutdown continue.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IDialogService,
  IEditorGroupsService,
  ILifecycleService,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { TrustedViewEditorInput } from '../services/editor/TrustedViewEditorInput.js'

export class TrustedViewShutdownParticipant extends Disposable implements IWorkbenchContribution {
  constructor(
    @ILifecycleService lifecycle: ILifecycleService,
    @IEditorGroupsService private readonly _groups: IEditorGroupsService,
    @IDialogService private readonly _dialog: IDialogService,
  ) {
    super()
    this._register(
      lifecycle.onBeforeShutdown((e) => e.veto(this._maybeVeto(), 'trustedViews.dirtyDocuments')),
    )
  }

  /** @returns true to veto (cancel shutdown), false to proceed. */
  private async _maybeVeto(): Promise<boolean> {
    const dirty = this._dirtyTrustedViews()
    if (dirty.length === 0) return false

    for (const input of dirty) {
      if (!(await input.confirmClose(this._dialog, 'shutdown'))) return true
    }
    // Every dirty document allowed the close; the tab teardown that follows is
    // reported as a shutdown, not as a user close.
    for (const input of dirty) input.markDisposeReason('shutdown')
    return false
  }

  private _dirtyTrustedViews(): TrustedViewEditorInput[] {
    const result: TrustedViewEditorInput[] = []
    for (const group of this._groups.groups) {
      for (const editor of group.editors) {
        if (editor instanceof TrustedViewEditorInput && editor.isDirty) result.push(editor)
      }
    }
    return result
  }
}
