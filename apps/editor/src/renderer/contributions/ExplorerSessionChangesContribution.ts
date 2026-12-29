/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ExplorerSessionChangesContribution — feeds paths the agent session already knows it
 *  touched into the Explorer, so agent-created files do not depend on a best-effort
 *  filesystem watcher event (excluded directories, focused subscriptions, atomic writes).
 *--------------------------------------------------------------------------------------------*/

import { Disposable, IWorkbenchContribution, URI } from '@universe-editor/platform'
import { ISessionChangeTrackerService } from '../services/acp/session/sessionChangeTracker.js'
import {
  ExplorerTreeService,
  IExplorerTreeService,
} from '../services/explorer/ExplorerTreeService.js'

const BATCH_MS = 100

export class ExplorerSessionChangesContribution
  extends Disposable
  implements IWorkbenchContribution
{
  private readonly _pending = new Map<string, URI>()
  private _timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    @ISessionChangeTrackerService tracker: ISessionChangeTrackerService,
    @IExplorerTreeService private readonly _tree: ExplorerTreeService,
  ) {
    super()
    this._register(
      tracker.onDidTouchFile((resource) => {
        this._pending.set(resource.toString(), resource)
        this._timer ??= setTimeout(() => this._flush(), BATCH_MS)
      }),
    )
  }

  override dispose(): void {
    if (this._timer !== undefined) clearTimeout(this._timer)
    this._timer = undefined
    this._pending.clear()
    super.dispose()
  }

  private _flush(): void {
    this._timer = undefined
    const resources = [...this._pending.values()]
    this._pending.clear()
    this._tree.notifyPathsChanged(resources)
  }
}
