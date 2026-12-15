/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Resolves a ViewContainer's displayed title. Built-in containers keep their
 *  declared label; a runtime-generated container (a view dragged out into a
 *  container of its own) borrows its first view's name. "Custom Views" is only
 *  the fallback for an empty generated container, mirroring how
 *  `resolveContainerIconName` borrows the first view's icon.
 *--------------------------------------------------------------------------------------------*/

import type { IViewContainerDescriptor, IViewDescriptorService } from '@universe-editor/platform'

export function resolveContainerLabel(
  container: IViewContainerDescriptor,
  viewDescriptors: IViewDescriptorService,
): string {
  if (container.generated !== true) return container.label
  const first = viewDescriptors.getViewsByContainer(container.id)[0]
  return first?.name || container.label
}
