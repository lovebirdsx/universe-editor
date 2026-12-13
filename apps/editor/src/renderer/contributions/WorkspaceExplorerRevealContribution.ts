/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  WorkspaceExplorerRevealContribution — whenever a folder is opened (via the
 *  dialog action, the "Open Recent" submenu, or the E2E probe), make the part
 *  hosting the Explorer view visible and switch it to that view's container so
 *  the file tree is immediately visible to the user — UNLESS the user has
 *  already switched to a non-Explorer container (Search / SCM / Session
 *  Changes), in which case their selection is preserved. `onDidChangeWorkspace`
 *  is async, so an opened folder must not clobber a container the user
 *  activated in the same tick (e.g. clicking Search right after opening a
 *  folder).
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  ILayoutService,
  IViewDescriptorService,
  IViewsService,
  IWorkspaceService,
  ViewContainerLocation,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { partIdForViewContainerLocation } from '../services/layout/viewContainerLocation.js'

const EXPLORER_TREE_VIEW_ID = 'workbench.view.explorer.tree'
const EXPLORER_CONTAINER_ID = 'workbench.view.explorer'

export class WorkspaceExplorerRevealContribution
  extends Disposable
  implements IWorkbenchContribution
{
  constructor(
    @IWorkspaceService workspaceService: IWorkspaceService,
    @ILayoutService private readonly _layoutService: ILayoutService,
    @IViewsService private readonly _viewsService: IViewsService,
    @IViewDescriptorService private readonly _viewDescriptors: IViewDescriptorService,
  ) {
    super()
    this._register(
      workspaceService.onDidChangeWorkspace((workspace) => {
        if (!workspace) return
        this._revealExplorer()
      }),
    )
  }

  private _revealExplorer(): void {
    // Resolve the Explorer view's runtime host: the user may have dragged the
    // view (or its container) into another generated container / part.
    const container = this._viewDescriptors.getViewContainerByViewId(EXPLORER_TREE_VIEW_ID)
    const containerId = container?.id ?? EXPLORER_CONTAINER_ID
    const location =
      this._viewDescriptors.getViewContainerLocation(containerId) ?? ViewContainerLocation.SideBar
    // Only auto-reveal Explorer when the side bar shows nothing yet or is still
    // on Explorer. A user (or a command) that has already switched to another
    // container keeps that choice.
    const active = this._viewsService.getActiveViewContainerId(location)
    if (active !== undefined && active !== containerId) return
    this._layoutService.setVisible(partIdForViewContainerLocation(location), true)
    if (container) {
      this._viewsService.openViewContainerForView(EXPLORER_TREE_VIEW_ID)
    } else {
      this._viewsService.openViewContainer(EXPLORER_CONTAINER_ID)
    }
  }
}
