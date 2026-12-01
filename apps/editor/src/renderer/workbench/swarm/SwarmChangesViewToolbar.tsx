/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SwarmChangesViewToolbar — title-bar actions of the Swarm Changes view: a
 *  leading Review Changes button (opens the multi-file review tab for the
 *  focused review's latest version) plus collapse/expand-all (tree mode only)
 *  and the `…` overflow carrying the View as List / View as Tree toggle, both
 *  from the shared changesTree toolbar pieces. The toolbar renders in the
 *  SideBar header (a separate React subtree from the view body), so state
 *  travels through swarmChangesViewState.
 *--------------------------------------------------------------------------------------------*/

import { IEditorService, localize } from '@universe-editor/platform'
import { useObservable, useService } from '../useService.js'
import { ActionButton } from '../scm/scmShared.js'
import {
  ChangesTreeCollapseExpandButtons,
  ChangesTreeViewModeOverflow,
} from '../changesTree/toolbar.js'
import { openChangesReview } from '../changesReview/openChangesReview.js'
import { swarmChangesViewState } from './swarmChangesViewState.js'

export function SwarmChangesViewToolbar() {
  const editorService = useService(IEditorService)
  const viewMode = useObservable(swarmChangesViewState.viewMode)
  const reviewId = useObservable(swarmChangesViewState.selectedReviewId)

  if (reviewId === null) return null

  return (
    <>
      <ActionButton
        action={{
          id: 'swarmChanges.review',
          title: localize('changesReview.openSwarm', 'Review Changes'),
          command: 'swarmChanges.review',
          icon: 'compare-changes',
        }}
        onRun={() =>
          openChangesReview({ kind: 'swarm', reviewId, comparison: null }, { editorService })
        }
      />
      <ChangesTreeCollapseExpandButtons
        viewMode={viewMode}
        commandPrefix="swarmChanges"
        onCollapseAll={() => swarmChangesViewState.requestCollapseAll()}
        onExpandAll={() => swarmChangesViewState.requestExpandAll()}
      />
      <ChangesTreeViewModeOverflow
        viewMode={viewMode}
        onSetViewMode={(mode) => swarmChangesViewState.setViewMode(mode)}
      />
    </>
  )
}
