/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inspired by VSCode's IViewsService (workbench/services/views/common/viewsService.ts).
 *--------------------------------------------------------------------------------------------*/

import type { IObservable } from '../base/observable/index.js'
import { createDecorator } from '../di/instantiation.js'

export interface IViewsService {
  readonly _serviceBrand: undefined

  /** Make a view container visible in the SideBar / Panel. */
  openViewContainer(containerId: string): void
  /**
   * Open the container that currently hosts `viewId`, resolving the runtime
   * view→container mapping (the user may have dragged the view out of its
   * static home). Returns the opened container id, or undefined when the view
   * is unknown. Does not focus, expand or change part visibility.
   */
  openViewContainerForView(viewId: string): string | undefined
  closeViewContainer(containerId: string): void
  getActiveViewContainerId(location: number): string | undefined

  readonly activeContainerByLocation: IObservable<Readonly<Record<number, string | undefined>>>
}

export const IViewsService = createDecorator<IViewsService>('viewsService')
