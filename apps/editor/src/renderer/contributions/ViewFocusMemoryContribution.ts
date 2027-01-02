/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ViewFocusMemoryContribution — persists the last focused ordinary view (per
 *  workspace) whenever focus settles inside a view's `data-view-id` subtree.
 *  Focus on body, overlays, the editor area or part chrome is ignored; repeated
 *  focus in the same view is deduplicated so it does not spam workspace storage.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  IFocusTrackerService,
  IStorageService,
  type IFocusChangeEvent,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import {
  readPersistedViewFocus,
  resolveViewIdForFocus,
  writePersistedViewFocus,
} from '../services/focus/viewFocusMemory.js'

export class ViewFocusMemoryContribution extends Disposable implements IWorkbenchContribution {
  private _hydrated = false
  private _hydrateGeneration = 0
  private _lastPersistedViewId: string | undefined
  private _pendingViewId: string | undefined

  constructor(
    @IStorageService private readonly _storage: IStorageService,
    @IFocusTrackerService focusTracker: IFocusTrackerService,
  ) {
    super()
    this._register(focusTracker.onDidFocusChange((e) => this._onFocusChange(e)))
    // A runtime workspace switch swaps the WORKSPACE bucket under the same
    // service; re-read before trusting the dedupe cache for the new workspace.
    this._register(this._storage.onDidChangeWorkspaceScope(() => void this._hydrate()))
    void this._hydrate()
  }

  private _onFocusChange(e: IFocusChangeEvent): void {
    const viewId = resolveViewIdForFocus(e.current)
    if (viewId === undefined) return
    if (!this._hydrated) {
      this._pendingViewId = viewId
      return
    }
    void this._persist(viewId)
  }

  private _persist(viewId: string): Promise<void> {
    if (viewId === this._lastPersistedViewId) return Promise.resolve()
    const previous = this._lastPersistedViewId
    this._lastPersistedViewId = viewId
    return writePersistedViewFocus(this._storage, viewId).then((ok) => {
      if (!ok && this._lastPersistedViewId === viewId) this._lastPersistedViewId = previous
    })
  }

  private async _hydrate(): Promise<void> {
    const generation = ++this._hydrateGeneration
    this._hydrated = false
    this._pendingViewId = undefined
    const saved = await readPersistedViewFocus(this._storage)
    if (this._store.isDisposed || generation !== this._hydrateGeneration) return
    this._lastPersistedViewId = saved
    this._hydrated = true
    const pending = this._pendingViewId
    this._pendingViewId = undefined
    if (pending !== undefined) void this._persist(pending)
  }
}
