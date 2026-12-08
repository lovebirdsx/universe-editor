/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ensureSideGroup — the group an "open to the side" lands in: the nearest group
 *  to the right of `source`, created when the layout has none, and activated so
 *  the opened editor is what the user sees.
 *
 *  Activating is load-bearing, not cosmetic: IEditorResolverService and
 *  IEditorService both route a *new* editor through `activeGroupForOpen`, which
 *  follows the active group — so a call site that opens through the resolver
 *  lands in the side group only because this ran first. (A locked target is
 *  still routed away by `activeGroupForOpen`, which is the lock doing its job.)
 *
 *  Call this at the open site itself, never before an `await`: the fresh group
 *  is not reclaimed if the click ends up opening nothing (reclaim only fires on
 *  a group-model change, and an empty group that was only activated never
 *  changes one), so hoisting the call leaves orphan groups behind for every
 *  "file not found", "several matches" or "target is a directory" outcome.
 *--------------------------------------------------------------------------------------------*/

import {
  GroupDirection,
  type IEditorGroup,
  type IEditorGroupsService,
} from '@universe-editor/platform'

/** Resolve the group to the right without visiting its previously selected tab. */
export function getOrCreateSideGroup(
  groups: IEditorGroupsService,
  source: IEditorGroup = groups.openTargetGroup,
): IEditorGroup {
  const existing = groups.findGroup({ direction: GroupDirection.Right }, source)
  return existing && existing !== source ? existing : groups.addGroup(source, GroupDirection.Right)
}

export function ensureSideGroup(
  groups: IEditorGroupsService,
  source: IEditorGroup = groups.openTargetGroup,
): IEditorGroup {
  const target = getOrCreateSideGroup(groups, source)
  groups.activateGroup(target)
  return target
}
