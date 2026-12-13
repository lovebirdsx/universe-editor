/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  `_workbench.showCommitChanges` — the internal bridge command extensions
 *  invoke to surface one commit's (or changelist's) changed files in the
 *  Commit Changes sidebar view inside the SCM container. Never declare this id
 *  in an extension manifest — it would shadow the renderer handler.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  ILayoutService,
  ILoggerService,
  IViewDescriptorService,
  IViewsService,
  localize2,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { isShowCommitChangesPayload } from '@universe-editor/extensions-common'
import { commitChangesViewState } from '../workbench/scm/commitChanges/viewState.js'

/** View id of the Commit Changes view; shared by the view registration
 *  (BuiltInViewsContribution) and the bridge action. Lives here rather than in
 *  the view component so neither side imports the other's React tree. */
export const COMMIT_CHANGES_VIEW_ID = 'workbench.view.scm.commitChanges'

/** View id of the Source Control (working changes) view; the graph's
 *  uncommitted/pending rows reveal it. */
export const SCM_MAIN_VIEW_ID = 'workbench.view.scm.main'

export class ShowCommitChangesAction extends Action2 {
  static readonly ID = '_workbench.showCommitChanges'

  constructor() {
    super({
      id: ShowCommitChangesAction.ID,
      title: localize2('action.commitChanges.show', 'Show Commit Changes'),
    })
  }

  override run(accessor: ServicesAccessor, payload?: unknown): void {
    // Snapshot every service synchronously — the accessor dies past the first await.
    const viewsService = accessor.get(IViewsService)
    const viewDescriptorService = accessor.get(IViewDescriptorService)
    const logger = accessor
      .get(ILoggerService)
      .createLogger({ id: 'commitChanges', name: 'Commit Changes' })

    if (!isShowCommitChangesPayload(payload)) {
      logger.warn(`showCommitChanges rejected a malformed payload: ${JSON.stringify(payload)}`)
      return
    }

    logger.debug(
      `showing commit changes provider=${payload.providerId} ref=${payload.commitRef} silent=${payload.silent === true}`,
    )
    commitChangesViewState.show(payload)
    // Silent updates (graph selection follow) refresh the content only — the
    // sidebar must not pop open or expand the view on the user's behalf.
    if (payload.silent === true) return
    // Resolve through the runtime mapping: the user may have dragged the view
    // into its own Activity Bar container. Opening the static SCM home would
    // switch the sidebar away from it and unmount the freshly-updated view.
    viewsService.openViewContainerForView(COMMIT_CHANGES_VIEW_ID)
    viewDescriptorService.setViewCollapsed(COMMIT_CHANGES_VIEW_ID, false)
  }
}

/**
 * Focus the Commit Changes view: reveal the SCM container, expand the view and
 * move DOM focus into its file tree. No default keybinding — VSCode assigns
 * none to secondary views either; the command palette (f1) finds it.
 */
export class FocusCommitChangesAction extends Action2 {
  static readonly ID = 'workbench.view.scm.commitChanges.focus'

  constructor() {
    super({
      id: FocusCommitChangesAction.ID,
      title: localize2('action.commitChanges.focus', 'Focus on Commit Changes View'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    // Snapshot every service synchronously — the accessor dies past the first await.
    const layoutService = accessor.get(ILayoutService)
    // focusView resolves the runtime container, expands the view and makes its
    // hosting part visible; pre-opening the static SCM home would only flash it.
    await layoutService.focusView(COMMIT_CHANGES_VIEW_ID, { source: 'command' })
  }
}
