/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure ViewContainerLocation <-> PartId mapping shared by layout, view actions
 *  and reveal paths. Kept here so the two directions cannot drift apart.
 *--------------------------------------------------------------------------------------------*/

import { PartId, ViewContainerLocation } from '@universe-editor/platform'

export function partIdForViewContainerLocation(location: ViewContainerLocation): PartId {
  switch (location) {
    case ViewContainerLocation.SideBar:
      return PartId.SideBar
    case ViewContainerLocation.SecondarySideBar:
      return PartId.SecondarySideBar
    case ViewContainerLocation.Panel:
      return PartId.Panel
  }
}

export function viewContainerLocationForPartId(partId: PartId): ViewContainerLocation | undefined {
  switch (partId) {
    case PartId.SideBar:
      return ViewContainerLocation.SideBar
    case PartId.SecondarySideBar:
      return ViewContainerLocation.SecondarySideBar
    case PartId.Panel:
      return ViewContainerLocation.Panel
    default:
      return undefined
  }
}
