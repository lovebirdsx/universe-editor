/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ExplorerFocusRefreshContribution — VSCode's missing-watcher-event fallback: when the
 *  window regains focus, re-read the visible expanded tree so changes made while it was
 *  inactive (including explicitly watcher-excluded dirs) converge without a manual refresh.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, IWorkbenchContribution } from '@universe-editor/platform'
import {
  ExplorerTreeService,
  IExplorerTreeService,
} from '../services/explorer/ExplorerTreeService.js'

export class ExplorerFocusRefreshContribution extends Disposable implements IWorkbenchContribution {
  constructor(@IExplorerTreeService private readonly _tree: ExplorerTreeService) {
    super()
    const onFocus = (): void => this._tree.refreshAfterWindowFocus()
    window.addEventListener('focus', onFocus)
    this._register({ dispose: () => window.removeEventListener('focus', onFocus) })
  }
}
