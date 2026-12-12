/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Editor command Action2 definitions: close / tab navigation / split / focus.
 *  Inspired by VSCode's `editorActions.ts` and `editorCommands.ts`.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  ConfigurationTarget,
  EditorRegistry,
  type EditorInput,
  GroupDirection,
  GroupLocation,
  GroupsOrder,
  IConfigurationService,
  IContextKeyService,
  IDialogService,
  IEditorGroupsService,
  type IEditorGroup,
  IFocusStackService,
  ILayoutService,
  ILoggerService,
  IQuickInputService,
  type IQuickPickItem,
  IViewDescriptorService,
  MenuId,
  localize,
  localize2,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { closeEditorWithConfirm } from '../services/editor/closeEditorWithConfirm.js'
import { cloneEditorInputForSplit } from '../services/editor/cloneEditorInput.js'
import { activateGroupAndFocus } from '../services/editor/activateGroupAndFocus.js'
import { focusEditorInput, focusGroupBody } from '../services/editor/editorFocus.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'
import { IClosedEditorsService } from '../services/editor/ClosedEditorsService.js'
import { HtmlPreviewInput } from '../services/editor/HtmlPreviewInput.js'
import { MarkdownPreviewInput } from '../services/editor/MarkdownPreviewInput.js'
import { openPreviewInGroup } from '../services/editor/openPreviewInGroup.js'
import {
  decodeEditorPickId,
  decodeViewPickId,
  encodeEditorPickId,
  encodeViewPickId,
  IRecentTargetsService,
} from '../services/editor/RecentTargetsService.js'
import { computeInitialSelectionIndex } from '../services/quickInput/quickNavigateSelection.js'
import { resourceIconId } from '../services/quickInput/quickPickResourceIcon.js'
import { createViewPickItem } from '../services/quickInput/viewQuickPick.js'
import { resolveTargetEditor } from './editorActionHelpers.js'

// ---------------------------------------------------------------------------
// Shared helper: activate a group, move window focus, transfer DOM focus
// ---------------------------------------------------------------------------

/** Accessor-bound adapter for the synchronous action paths in this file. */
function focusGroupAndEditor(
  accessor: ServicesAccessor,
  groups: IEditorGroupsService,
  group: IEditorGroup,
  editor?: EditorInput,
): void {
  activateGroupAndFocus(
    group,
    {
      groups,
      contextKeyService: accessor.get(IContextKeyService),
      windowFocus: accessor.get(IWindowFocusService),
      focusStack: accessor.get(IFocusStackService),
    },
    editor,
  )
}

// ---------------------------------------------------------------------------
// Close group
// ---------------------------------------------------------------------------

/**
 * Close a batch of editors from a single group, confirming with the user on
 * each dirty editor. Stops at the first cancel — matching VSCode behaviour
 * (already-closed editors are not reopened).
 */
async function closeEditorsWithConfirm(
  editors: readonly EditorInput[],
  group: IEditorGroup,
  dialogService: IDialogService,
): Promise<void> {
  for (const e of editors) {
    const ok = await closeEditorWithConfirm(e, group, dialogService)
    if (!ok) return
  }
}

export class CloseActiveEditorAction extends Action2 {
  static readonly ID = 'workbench.action.closeActiveEditor'
  constructor() {
    super({
      id: CloseActiveEditorAction.ID,
      icon: 'close',
      title: localize2('action.closeActiveEditor.title', 'Close Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+w', when: '!terminalFocus' },
      precondition: 'hasActiveEditor',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 10 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 10 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const { group, editor } = target
    // Keyboard / command-palette invocation skips a sticky tab instead of
    // closing it (VSCode `preventPinnedEditorClose: keyboardAndMouse`,
    // hardcoded): activate the next non-sticky editor instead. A menu click
    // (which carries an arg) still closes — that is the explicit escape hatch.
    if (arg === undefined && group.isSticky(editor)) {
      activateNextNonStickyEditor(accessor, group)
      return
    }
    await closeEditorWithConfirm(editor, group, accessor.get(IDialogService))
  }
}

/**
 * Ctrl+W on a sticky tab lands here: hand focus to the most-recently-used
 * non-sticky editor in this group, else in the most recently active group
 * that has one; do nothing when the whole workbench is sticky-only.
 */
function activateNextNonStickyEditor(accessor: ServicesAccessor, group: IEditorGroup): void {
  const inGroup = group.getNextNonStickyMruEditor()
  if (inGroup) {
    group.setActive(inGroup)
    return
  }
  const groups = accessor.get(IEditorGroupsService)
  for (const g of groups.getGroups(GroupsOrder.MostRecentlyActive)) {
    if (g === group) continue
    const candidate = g.getNextNonStickyMruEditor()
    if (candidate) {
      focusGroupAndEditor(accessor, groups, g, candidate)
      return
    }
  }
}

export class PinEditorAction extends Action2 {
  static readonly ID = 'workbench.action.pinEditor'
  constructor() {
    super({
      id: PinEditorAction.ID,
      icon: 'pin',
      title: localize2('action.pinEditor.title', 'Pin Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'shift+enter'], when: '!activeEditorIsPinned' },
      precondition: 'hasActiveEditor',
      menu: {
        id: MenuId.EditorTabContext,
        group: '3_preview',
        order: 10,
        when: '!activeEditorIsPinned',
      },
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    target.group.stickEditor(target.editor)
    accessor
      .get(ILoggerService)
      .createLogger({ id: 'editorPin', name: 'Editor Pin' })
      .debug(`pinEditor id=${target.editor.id} group=${target.group.id}`)
  }
}

export class UnpinEditorAction extends Action2 {
  static readonly ID = 'workbench.action.unpinEditor'
  constructor() {
    super({
      id: UnpinEditorAction.ID,
      icon: 'pin-off',
      title: localize2('action.unpinEditor.title', 'Unpin Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'shift+enter'], when: 'activeEditorIsPinned' },
      precondition: 'hasActiveEditor',
      menu: {
        id: MenuId.EditorTabContext,
        group: '3_preview',
        order: 10,
        when: 'activeEditorIsPinned',
      },
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    target.group.unstickEditor(target.editor)
    accessor
      .get(ILoggerService)
      .createLogger({ id: 'editorPin', name: 'Editor Pin' })
      .debug(`unpinEditor id=${target.editor.id} group=${target.group.id}`)
  }
}

/** Command-palette escape hatch (VSCode parity): close a sticky active editor. */
export class CloseActivePinnedEditorAction extends Action2 {
  static readonly ID = 'workbench.action.closeActivePinnedEditor'
  constructor() {
    super({
      id: CloseActivePinnedEditorAction.ID,
      title: localize2('action.closeActivePinnedEditor.title', 'Close Active Pinned Editor'),
      category: localize2('command.category.view', 'View'),
      precondition: 'hasActiveEditor && activeEditorIsPinned',
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const target = resolveTargetEditor(accessor, undefined)
    if (!target) return
    await closeEditorWithConfirm(target.editor, target.group, accessor.get(IDialogService))
  }
}

export class CloseOtherEditorsAction extends Action2 {
  static readonly ID = 'workbench.action.closeOtherEditors'
  constructor() {
    super({
      id: CloseOtherEditorsAction.ID,
      icon: 'close',
      title: localize2('action.closeOtherEditors.title', 'Close Other Editors'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'alt+w' },
      precondition: 'hasActiveEditor',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 20 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 20 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const { group, editor } = target
    const others = group.editors.filter((e) => e !== editor && !group.isSticky(e))
    await closeEditorsWithConfirm(others, group, accessor.get(IDialogService))
  }
}

export class CloseEditorsToTheRightAction extends Action2 {
  static readonly ID = 'workbench.action.closeEditorsToTheRight'
  constructor() {
    super({
      id: CloseEditorsToTheRightAction.ID,
      icon: 'close',
      title: localize2('action.closeEditorsToTheRight.title', 'Close Editors to the Right'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'alt+a' },
      precondition: 'hasActiveEditor && !activeEditorIsLastInGroup',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 30 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 30 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const { group, editor } = target
    const idx = group.indexOf(editor)
    if (idx === -1) return
    const toTheRight = group.editors.slice(idx + 1).filter((e) => !group.isSticky(e))
    await closeEditorsWithConfirm(toTheRight, group, accessor.get(IDialogService))
  }
}

export class CloseEditorsToTheLeftAction extends Action2 {
  static readonly ID = 'workbench.action.closeEditorsToTheLeft'
  constructor() {
    super({
      id: CloseEditorsToTheLeftAction.ID,
      icon: 'close',
      title: localize2('action.closeEditorsToTheLeft.title', 'Close Editors to the Left'),
      category: localize2('command.category.view', 'View'),
      precondition: 'hasActiveEditor && !activeEditorIsFirstInGroup',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 40 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 40 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const { group, editor } = target
    const idx = group.indexOf(editor)
    if (idx <= 0) return
    const toTheLeft = group.editors.slice(0, idx).filter((e) => !group.isSticky(e))
    await closeEditorsWithConfirm(toTheLeft, group, accessor.get(IDialogService))
  }
}

export class CloseUnmodifiedEditorsAction extends Action2 {
  static readonly ID = 'workbench.action.closeUnmodifiedEditors'
  constructor() {
    super({
      id: CloseUnmodifiedEditorsAction.ID,
      icon: 'close',
      title: localize2('action.closeUnmodifiedEditors.title', 'Close Saved Editors'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorIsOpen',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 50 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 50 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    const { group } = target
    const unmodified = group.editors.filter((e) => !e.isDirty && !group.isSticky(e))
    await closeEditorsWithConfirm(unmodified, group, accessor.get(IDialogService))
  }
}

export class CloseEditorsInGroupAction extends Action2 {
  static readonly ID = 'workbench.action.closeEditorsInGroup'
  constructor() {
    super({
      id: CloseEditorsInGroupAction.ID,
      icon: 'close',
      title: localize2('action.closeEditorsInGroup.title', 'Close All Editors in Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorIsOpen',
      menu: [
        { id: MenuId.EditorTitle, group: '1_close', order: 60 },
        { id: MenuId.EditorTabContext, group: '1_close', order: 60 },
      ],
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, arg?: unknown): Promise<void> {
    const target = resolveTargetEditor(accessor, arg)
    if (!target) return
    await closeEditorsWithConfirm(
      target.group.editors.filter((e) => !target.group.isSticky(e)),
      target.group,
      accessor.get(IDialogService),
    )
  }
}

export class CloseAllEditorsAction extends Action2 {
  static readonly ID = 'workbench.action.closeAllEditors'
  constructor() {
    super({
      id: CloseAllEditorsAction.ID,
      icon: 'close',
      title: localize2('action.closeAllEditors.title', 'Close All Editors'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorIsOpen',
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const groups = accessor.get(IEditorGroupsService)
    const dialogService = accessor.get(IDialogService)
    for (const g of groups.groups) {
      for (const e of [...g.editors]) {
        if (g.isSticky(e)) continue
        const ok = await closeEditorWithConfirm(e, g, dialogService)
        if (!ok) return
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tab navigation
// ---------------------------------------------------------------------------

export class NextEditorAction extends Action2 {
  static readonly ID = 'workbench.action.nextEditor'
  constructor() {
    super({
      id: NextEditorAction.ID,
      title: localize2('action.nextEditor.title', 'Open Next Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+pagedown' },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const group = accessor.get(IEditorGroupsService).activeGroup
    const active = group.activeEditor
    if (!active) return
    const idx = group.indexOf(active)
    const next = group.getEditorByIndex(idx + 1) ?? group.getEditorByIndex(0)
    if (next) group.setActive(next)
  }
}

export class PreviousEditorAction extends Action2 {
  static readonly ID = 'workbench.action.previousEditor'
  constructor() {
    super({
      id: PreviousEditorAction.ID,
      title: localize2('action.previousEditor.title', 'Open Previous Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+pageup' },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const group = accessor.get(IEditorGroupsService).activeGroup
    const active = group.activeEditor
    if (!active) return
    const idx = group.indexOf(active)
    const prev = group.getEditorByIndex(idx - 1) ?? group.getEditorByIndex(group.count - 1)
    if (prev) group.setActive(prev)
  }
}

function moveActiveEditorInGroup(accessor: ServicesAccessor, delta: -1 | 1): void {
  const group = accessor.get(IEditorGroupsService).activeGroup
  const active = group.activeEditor
  if (!active) return

  const index = group.indexOf(active)
  const target = index + delta
  if (index === -1 || target < 0 || target >= group.count) return

  group.moveEditor(active, target)
  // A preview editor must never end up inside the sticky region (crossing the
  // boundary by move would otherwise leave it occupying the preview slot while
  // sticky) — pin it on any keyboard move, same as VSCode.
  group.pinEditor(active)
}

export class MoveEditorLeftInGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorLeftInGroup'
  constructor() {
    super({
      id: MoveEditorLeftInGroupAction.ID,
      title: localize2('action.moveEditorLeftInGroup.title', 'Move Editor Left'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+shift+pageup' },
      precondition: 'hasActiveEditor && !activeEditorIsFirstInGroup',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveActiveEditorInGroup(accessor, -1)
  }
}

export class MoveEditorRightInGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorRightInGroup'
  constructor() {
    super({
      id: MoveEditorRightInGroupAction.ID,
      title: localize2('action.moveEditorRightInGroup.title', 'Move Editor Right'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+shift+pagedown' },
      precondition: 'hasActiveEditor && !activeEditorIsLastInGroup',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveActiveEditorInGroup(accessor, 1)
  }
}

// ---------------------------------------------------------------------------
// Quick-pick MRU switching (Ctrl+Tab / Ctrl+Shift+Tab)
//
// Lists editors and views in one recency-ordered picker. Views carry their
// container's label as description and opt out of the remove affordance —
// there is nothing to close.
// ---------------------------------------------------------------------------

export function buildRecentTargetPickItems(
  recentService: IRecentTargetsService,
  viewDescriptors: IViewDescriptorService,
): IQuickPickItem[] {
  const items: IQuickPickItem[] = []
  for (const target of recentService.getRecentTargets()) {
    if (target.kind === 'view') {
      items.push(createViewPickItem(target.descriptor, viewDescriptors))
      continue
    }
    // Closed-editor slots are not switch targets — Ctrl+Tab lists open tabs.
    if (target.kind !== 'editor') continue
    const { editor, group } = target
    const iconId =
      editor.getIconId?.() ?? (editor.resource ? resourceIconId(editor.resource) : undefined)
    items.push({
      id: encodeEditorPickId(group.id, editor.id),
      label: editor.label,
      description: localize('quickOpenRecentEditor.group', 'Group {id}', { id: group.id }),
      ...(iconId ? { iconId } : {}),
    })
  }
  return items
}

type ResolvedRecentPick =
  | { kind: 'editor'; group: IEditorGroup; editor: EditorInput }
  | { kind: 'view'; viewId: string }

function resolveRecentPick(
  groups: IEditorGroupsService,
  id: string,
): ResolvedRecentPick | undefined {
  const viewId = decodeViewPickId(id)
  if (viewId !== undefined) return { kind: 'view', viewId }
  const decoded = decodeEditorPickId(id)
  if (!decoded) return undefined
  const group = groups.getGroup(decoded.groupId)
  if (!group) return undefined
  const editor = group.editors.find((e) => e.id === decoded.editorId)
  if (!editor) return undefined
  return { kind: 'editor', group, editor }
}

export function removeRecentTargetItem(
  item: IQuickPickItem,
  groups: IEditorGroupsService,
  dialogService: IDialogService,
): boolean | Promise<boolean> {
  // Views have nothing to close; the panel already hides their ✕ via
  // `removable: false`, this guards programmatic callers.
  if (decodeViewPickId(item.id) !== undefined) return false
  const target = resolveRecentPick(groups, item.id)
  // A stale row is gone already: hiding it is an idempotent success.
  if (target?.kind !== 'editor') return true
  // Return the confirmation promise so the panel keeps the row visible while a
  // dirty editor's Save/Don't Save/Cancel dialog is open, and when the user
  // cancels the close.
  return closeEditorWithConfirm(target.editor, target.group, dialogService)
}

async function runQuickOpenRecentEditor(
  accessor: ServicesAccessor,
  reverse: boolean,
): Promise<void> {
  // Read every service synchronously — the accessor is invalidated after await.
  const groups = accessor.get(IEditorGroupsService)
  const recentService = accessor.get(IRecentTargetsService)
  const viewDescriptors = accessor.get(IViewDescriptorService)
  const layoutService = accessor.get(ILayoutService)
  const quickInput = accessor.get(IQuickInputService)
  const focusStack = accessor.get(IFocusStackService)
  const dialogService = accessor.get(IDialogService)
  const contextKeyService = accessor.get(IContextKeyService)
  const windowFocus = accessor.get(IWindowFocusService)

  const items = buildRecentTargetPickItems(recentService, viewDescriptors)
  if (items.length <= 1) return

  const focusedViewId = focusStack.getTop()?.viewId
  const activeEditor = groups.activeGroup.activeEditor
  const currentId = focusedViewId
    ? encodeViewPickId(focusedViewId)
    : activeEditor
      ? encodeEditorPickId(groups.activeGroup.id, activeEditor.id)
      : undefined

  const initialSelectionIndex = computeInitialSelectionIndex(items, currentId, reverse)
  const picked = await quickInput.pick(items, {
    placeholder: localize('quickOpenRecentEditor.placeholder', 'Recently Used Editors and Views'),
    quickNavigate: { modifier: 'ctrl', initialSelectionIndex },
    onItemRemove: (item) => removeRecentTargetItem(item, groups, dialogService),
  })
  if (!picked) return

  const target = resolveRecentPick(groups, picked.id)
  if (!target) return

  if (target.kind === 'view') {
    // focusView 负责完整揭示（容器、宿主 part、视图折叠状态），并为命令来源
    // 请求把主窗口带到前台，这里不要再补聚焦。
    await layoutService.focusView(target.viewId, { source: 'command' })
    return
  }

  activateGroupAndFocus(
    target.group,
    { groups, contextKeyService, windowFocus, focusStack },
    target.editor,
  )
}

export class QuickOpenRecentEditorAction extends Action2 {
  static readonly ID = 'workbench.action.quickOpenRecentEditor'
  constructor() {
    super({
      id: QuickOpenRecentEditorAction.ID,
      title: localize2('action.quickOpenRecentEditor.title', 'Open Recently Used Editor or View'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+tab', when: '!quickInputVisible' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): Promise<void> {
    return runQuickOpenRecentEditor(accessor, false)
  }
}

export class QuickOpenRecentEditorReverseAction extends Action2 {
  static readonly ID = 'workbench.action.quickOpenRecentEditorReverse'
  constructor() {
    super({
      id: QuickOpenRecentEditorReverseAction.ID,
      title: localize2(
        'action.quickOpenRecentEditorReverse.title',
        'Open Least Recently Used Editor or View',
      ),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+shift+tab', when: '!quickInputVisible' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): Promise<void> {
    return runQuickOpenRecentEditor(accessor, true)
  }
}

export class FirstEditorInGroupAction extends Action2 {
  static readonly ID = 'workbench.action.firstEditorInGroup'
  constructor() {
    super({
      id: FirstEditorInGroupAction.ID,
      title: localize2('action.firstEditorInGroup.title', 'Open First Editor in Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorIsOpen',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const group = accessor.get(IEditorGroupsService).activeGroup
    const first = group.getEditorByIndex(0)
    if (first) group.setActive(first)
  }
}

export class LastEditorInGroupAction extends Action2 {
  static readonly ID = 'workbench.action.lastEditorInGroup'
  constructor() {
    super({
      id: LastEditorInGroupAction.ID,
      title: localize2('action.lastEditorInGroup.title', 'Open Last Editor in Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorIsOpen',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const group = accessor.get(IEditorGroupsService).activeGroup
    const last = group.getEditorByIndex(group.count - 1)
    if (last) group.setActive(last)
  }
}

// ---------------------------------------------------------------------------
// Split
// ---------------------------------------------------------------------------

function splitInDirection(accessor: ServicesAccessor, direction: GroupDirection): void {
  const groups = accessor.get(IEditorGroupsService)
  const source = groups.activeGroup
  const active = source.activeEditor
  if (!active) return
  // Pre-check and clone before creating the target: an uncopyable input must
  // leave the layout untouched instead of producing an empty split or sharing
  // one input instance between two groups.
  const clone = cloneEditorInputForSplit(active, accessor)
  if (!clone) return
  const newGroup = groups.addGroup(source, direction)
  groups.copyEditor(clone, newGroup, {
    sticky: source.isSticky(active),
  })
  focusGroupAndEditor(accessor, groups, newGroup)
}

export class SplitEditorRightAction extends Action2 {
  static readonly ID = 'workbench.action.splitEditorRight'
  constructor() {
    super({
      id: SplitEditorRightAction.ID,
      title: localize2('action.splitEditorRight.title', 'Split Editor Right'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+\\' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    splitInDirection(accessor, GroupDirection.Right)
  }
}

export class SplitEditorDownAction extends Action2 {
  static readonly ID = 'workbench.action.splitEditorDown'
  constructor() {
    super({
      id: SplitEditorDownAction.ID,
      title: localize2('action.splitEditorDown.title', 'Split Editor Down'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    splitInDirection(accessor, GroupDirection.Down)
  }
}

export class SplitEditorLeftAction extends Action2 {
  static readonly ID = 'workbench.action.splitEditorLeft'
  constructor() {
    super({
      id: SplitEditorLeftAction.ID,
      title: localize2('action.splitEditorLeft.title', 'Split Editor Left'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    splitInDirection(accessor, GroupDirection.Left)
  }
}

export class SplitEditorUpAction extends Action2 {
  static readonly ID = 'workbench.action.splitEditorUp'
  constructor() {
    super({
      id: SplitEditorUpAction.ID,
      title: localize2('action.splitEditorUp.title', 'Split Editor Up'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    splitInDirection(accessor, GroupDirection.Up)
  }
}

// ---------------------------------------------------------------------------
// Group lock
// ---------------------------------------------------------------------------

/**
 * Resolve which group a lock command targets: the `{ groupId }` from a title/
 * context-menu argument, else the active group.
 */
function resolveTargetGroup(groups: IEditorGroupsService, arg: unknown): IEditorGroup | undefined {
  if (typeof arg === 'object' && arg !== null && 'groupId' in arg) {
    const groupId = (arg as { groupId?: unknown }).groupId
    if (typeof groupId === 'number') return groups.getGroup(groupId)
  }
  return groups.activeGroup
}

export class ToggleEditorGroupLockAction extends Action2 {
  static readonly ID = 'workbench.action.toggleEditorGroupLock'
  constructor() {
    super({
      id: ToggleEditorGroupLockAction.ID,
      title: localize2('action.toggleEditorGroupLock.title', 'Toggle Editor Group Lock'),
      category: localize2('command.category.view', 'View'),
      precondition: 'hasActiveEditor',
      menu: [
        {
          id: MenuId.EditorTitle,
          group: '9_lock',
          order: 10,
          when: '!activeEditorGroupLocked',
          title: localize2('action.lockEditorGroup.title', 'Lock Group'),
        },
        {
          id: MenuId.EditorTitle,
          group: '9_lock',
          order: 10,
          when: 'activeEditorGroupLocked',
          title: localize2('action.unlockEditorGroup.title', 'Unlock Group'),
        },
      ],
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor, arg?: unknown): void {
    const groups = accessor.get(IEditorGroupsService)
    const group = resolveTargetGroup(groups, arg)
    if (!group) return
    group.lock(!group.isLocked)
  }
}

export class FocusNextGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusNextGroup'
  constructor() {
    super({
      id: FocusNextGroupAction.ID,
      title: localize2('action.focusNextGroup.title', 'Focus Next Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorPartMultipleEditorGroups',
      keybinding: { primary: 'alt+0' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const next = groups.findGroup({ location: GroupLocation.Next }, undefined, true)
    if (next) focusGroupAndEditor(accessor, groups, next)
  }
}

export class FocusPreviousGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusPreviousGroup'
  constructor() {
    super({
      id: FocusPreviousGroupAction.ID,
      title: localize2('action.focusPreviousGroup.title', 'Focus Previous Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorPartMultipleEditorGroups',
      keybinding: { primary: 'alt+9' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const prev = groups.findGroup({ location: GroupLocation.Previous }, undefined, true)
    if (prev) focusGroupAndEditor(accessor, groups, prev)
  }
}

export class FocusFirstGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusFirstGroup'
  constructor() {
    super({
      id: FocusFirstGroupAction.ID,
      title: localize2('action.focusFirstGroup.title', 'Focus First Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const first = groups.findGroup({ location: GroupLocation.First })
    if (first) focusGroupAndEditor(accessor, groups, first)
  }
}

export class FocusLastGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusLastGroup'
  constructor() {
    super({
      id: FocusLastGroupAction.ID,
      title: localize2('action.focusLastGroup.title', 'Focus Last Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const last = groups.findGroup({ location: GroupLocation.Last })
    if (last) focusGroupAndEditor(accessor, groups, last)
  }
}

export class FocusActiveEditorGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusActiveEditorGroup'
  constructor() {
    super({
      id: FocusActiveEditorGroupAction.ID,
      title: localize2('action.focusActiveEditorGroup.title', 'Focus Active Editor Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: {
        primary: 'escape',
        // `!whenFocus`: the keybindings editor's inline when editor owns Escape
        // while it is open (dismiss suggestions, then cancel the edit).
        // Without an editor, only view surfaces need escaping (their Ctrl+K
        // alias swallows the chord); title-bar menus keep their own Escape.
        when: `(hasActiveEditor || focusedView != '') && !quickInputVisible && !editorFocus && !terminalFocus && !whenFocus`,
      },
      // No `hasActiveEditor` precondition: the command must stay available with
      // an empty editor area so Escape can leave view lists.
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const group = accessor.get(IEditorGroupsService).activeGroup
    const contextKeyService = accessor.get(IContextKeyService)
    // The active group may be the last-used auxiliary window while focus sits in
    // the main Explorer (Ctrl+Shift+E round trip): bring that window forward too.
    // This also switches the active workbench document before the body lookup.
    accessor.get(IWindowFocusService).focusGroup(group)
    // Focus is being moved here explicitly; a cross-window focusGroup otherwise
    // leaves preserveFocus=true and the next activation would skip its focus.
    group.preserveFocusOnActivation?.(false)
    const activeEditor = group.activeEditor
    if (activeEditor) {
      focusEditorInput(activeEditor, contextKeyService, group.id)
      return
    }
    // The editor-area Part root has no tabIndex, so focusPart() cannot move DOM
    // focus. Target the always-rendered group body (Welcome fallback) instead.
    focusGroupBody(contextKeyService, group.id)
  }
}

// ---------------------------------------------------------------------------
// Direction-based group focus (spatial grid navigation)
// ---------------------------------------------------------------------------

export class FocusLeftGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusLeftGroup'
  constructor() {
    super({
      id: FocusLeftGroupAction.ID,
      title: localize2('action.focusLeftGroup.title', 'Focus Left Editor Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+left'] },
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const target = groups.findGroup({ direction: GroupDirection.Left })
    if (target) focusGroupAndEditor(accessor, groups, target)
  }
}

export class FocusRightGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusRightGroup'
  constructor() {
    super({
      id: FocusRightGroupAction.ID,
      title: localize2('action.focusRightGroup.title', 'Focus Right Editor Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+right'] },
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const target = groups.findGroup({ direction: GroupDirection.Right })
    if (target) focusGroupAndEditor(accessor, groups, target)
  }
}

export class FocusAboveGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusAboveGroup'
  constructor() {
    super({
      id: FocusAboveGroupAction.ID,
      title: localize2('action.focusAboveGroup.title', 'Focus Above Editor Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+up'] },
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const target = groups.findGroup({ direction: GroupDirection.Up })
    if (target) focusGroupAndEditor(accessor, groups, target)
  }
}

export class FocusBelowGroupAction extends Action2 {
  static readonly ID = 'workbench.action.focusBelowGroup'
  constructor() {
    super({
      id: FocusBelowGroupAction.ID,
      title: localize2('action.focusBelowGroup.title', 'Focus Below Editor Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+down'] },
      precondition: 'editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const target = groups.findGroup({ direction: GroupDirection.Down })
    if (target) focusGroupAndEditor(accessor, groups, target)
  }
}

// ---------------------------------------------------------------------------
// Move editor to adjacent group
// ---------------------------------------------------------------------------

function moveEditorInDirection(accessor: ServicesAccessor, direction: GroupDirection): void {
  const groups = accessor.get(IEditorGroupsService)
  const source = groups.activeGroup
  const editor = source.activeEditor
  if (!editor) return
  let target = groups.findGroup({ direction }, source)
  if (!target) target = groups.addGroup(source, direction)
  groups.moveEditor(editor, target, source)
  focusGroupAndEditor(accessor, groups, target)
}

function moveEditorByLocation(
  accessor: ServicesAccessor,
  location: GroupLocation,
  wrap: boolean,
): void {
  const groups = accessor.get(IEditorGroupsService)
  const source = groups.activeGroup
  const editor = source.activeEditor
  if (!editor) return
  const target = groups.findGroup({ location }, source, wrap)
  if (!target || target === source) return
  groups.moveEditor(editor, target, source)
  focusGroupAndEditor(accessor, groups, target)
}

export class MoveEditorToLeftGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToLeftGroup'
  constructor() {
    super({
      id: MoveEditorToLeftGroupAction.ID,
      title: localize2('action.moveEditorToLeftGroup.title', 'Move Editor into Left Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+shift+left'] },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorInDirection(accessor, GroupDirection.Left)
  }
}

export class MoveEditorToRightGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToRightGroup'
  constructor() {
    super({
      id: MoveEditorToRightGroupAction.ID,
      title: localize2('action.moveEditorToRightGroup.title', 'Move Editor into Right Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+shift+right'] },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorInDirection(accessor, GroupDirection.Right)
  }
}

export class MoveEditorToAboveGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToAboveGroup'
  constructor() {
    super({
      id: MoveEditorToAboveGroupAction.ID,
      title: localize2('action.moveEditorToAboveGroup.title', 'Move Editor into Above Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+shift+up'] },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorInDirection(accessor, GroupDirection.Up)
  }
}

export class MoveEditorToBelowGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToBelowGroup'
  constructor() {
    super({
      id: MoveEditorToBelowGroupAction.ID,
      title: localize2('action.moveEditorToBelowGroup.title', 'Move Editor into Below Group'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: ['ctrl+k', 'ctrl+shift+down'] },
      precondition: 'hasActiveEditor',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorInDirection(accessor, GroupDirection.Down)
  }
}

export class MoveEditorToNextGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToNextGroup'
  constructor() {
    super({
      id: MoveEditorToNextGroupAction.ID,
      title: localize2('action.moveEditorToNextGroup.title', 'Move Editor into Next Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'hasActiveEditor && editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorByLocation(accessor, GroupLocation.Next, true)
  }
}

export class MoveEditorToPreviousGroupAction extends Action2 {
  static readonly ID = 'workbench.action.moveEditorToPreviousGroup'
  constructor() {
    super({
      id: MoveEditorToPreviousGroupAction.ID,
      title: localize2('action.moveEditorToPreviousGroup.title', 'Move Editor into Previous Group'),
      category: localize2('command.category.view', 'View'),
      precondition: 'hasActiveEditor && editorPartMultipleEditorGroups',
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    moveEditorByLocation(accessor, GroupLocation.Previous, true)
  }
}

export class ReopenClosedEditorAction extends Action2 {
  static readonly ID = 'workbench.action.reopenClosedEditor'
  constructor() {
    super({
      id: ReopenClosedEditorAction.ID,
      title: localize2('action.reopenClosedEditor.title', 'Reopen Closed Editor'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'ctrl+shift+t' },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const groups = accessor.get(IEditorGroupsService)
    const closedService = accessor.get(IClosedEditorsService)
    for (;;) {
      const entry = closedService.popMostRecent()
      if (!entry) return
      const input = EditorRegistry.deserialize(entry.typeId, entry.serializedData, accessor)
      // Consume entries that cannot be rebuilt (merge, webview panels, ...) and
      // try the next one instead of silently swallowing the whole shortcut press.
      if (!input) continue
      const group = groups.getGroup(entry.groupId) ?? groups.activeGroup
      if (input instanceof MarkdownPreviewInput || input instanceof HtmlPreviewInput) {
        // Reopen means "bring back exactly this tab", but a preview of the same
        // file open elsewhere wins — focus it instead of duplicating.
        // openPreviewInGroup activates the owning group itself (which may differ
        // from `group`), so don't re-activate here.
        openPreviewInGroup(groups, group, input, {
          pinned: true,
          windowFocus: accessor.get(IWindowFocusService),
        })
        return
      }
      group.openEditor(input, { activate: true, pinned: true })
      focusGroupAndEditor(accessor, groups, group, input)
      return
    }
  }
}

// ---------------------------------------------------------------------------
// Minimap
// ---------------------------------------------------------------------------

export class ToggleMinimapAction extends Action2 {
  static readonly ID = 'editor.action.toggleMinimap'
  constructor() {
    super({
      id: ToggleMinimapAction.ID,
      title: localize2('action.toggleMinimap.title', 'Toggle Minimap'),
      category: localize2('command.category.view', 'View'),
      menu: { id: MenuId.MenubarViewMenu, group: '3_editor', order: 1 },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const config = accessor.get(IConfigurationService)
    const current = config.get<boolean>('editor.minimap.enabled') ?? true
    config.update('editor.minimap.enabled', !current, ConfigurationTarget.User)
  }
}

// ---------------------------------------------------------------------------
// Word wrap
// ---------------------------------------------------------------------------

export class ToggleWordWrapAction extends Action2 {
  static readonly ID = 'editor.action.toggleWordWrap'
  constructor() {
    super({
      id: ToggleWordWrapAction.ID,
      title: localize2('action.toggleWordWrap.title', 'Toggle Word Wrap'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'alt+z' },
      menu: { id: MenuId.MenubarViewMenu, group: '3_editor', order: 2 },
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    const config = accessor.get(IConfigurationService)
    const current = config.get<string>('editor.wordWrap') ?? 'off'
    config.update('editor.wordWrap', current === 'off' ? 'on' : 'off', ConfigurationTarget.User)
  }
}
