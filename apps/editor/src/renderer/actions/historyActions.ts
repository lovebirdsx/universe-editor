/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  History navigation actions: GoBack (Alt+Left), GoForward (Alt+Right), ClearHistory.
 *
 *  GoBack / GoForward consult IHistoryService for the previous / next entry,
 *  open the editor for that resource (reusing an existing tab if possible),
 *  and restore the cursor position in the file editor or the Diff's modified side.
 *  A view entry (Vim mode) focuses that view instead.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  DisposableStore,
  EditorInput,
  EditorRegistry,
  IContextKeyService,
  IEditorGroupsService,
  IHistoryService,
  IInstantiationService,
  ILayoutService,
  IViewDescriptorService,
  localize2,
  type IEditorGroup,
  type IHistoryEntry,
  type IHistoryNavigateOptions,
  type IHistoryStackEntry,
  type ITextEditorSelection,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { activateGroupAndFocus } from '../services/editor/activateGroupAndFocus.js'
import { DiffEditorInput } from '../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../services/editor/DiffEditorRegistry.js'
import { DocEditorInput } from '../services/editor/DocEditorInput.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { MarkdownPreviewInput } from '../services/editor/MarkdownPreviewInput.js'
import { openDocInGroup } from '../services/editor/openDoc.js'
import { openInLockAwareGroup } from '../services/editor/openInLockAwareGroup.js'
import { openPreviewInGroup } from '../services/editor/openPreviewInGroup.js'
import {
  revealSelectionInInput,
  whenEditorRegistered,
} from '../services/editor/revealEditorPosition.js'
import { isViewAvailable } from '../services/history/historyLocation.js'
import { IWindowFocusService } from '../services/windows/windowFocusService.js'

async function navigateTo(accessor: ServicesAccessor, entry: IHistoryStackEntry): Promise<void> {
  if (entry.kind === 'view') {
    await accessor.get(ILayoutService).focusView(entry.viewId, { source: 'command' })
    return
  }
  const groups = accessor.get(IEditorGroupsService)
  const inst = accessor.get(IInstantiationService)
  const history = accessor.get(IHistoryService)
  const contextKeyService = accessor.get(IContextKeyService)
  const windowFocus = accessor.get(IWindowFocusService)
  const target = entry.resource.toString()
  const matches = (editor: EditorInput): boolean =>
    entry.editorId !== undefined
      ? editor.id === entry.editorId
      : editor.resource?.toString() === target
  const preferred = entry.groupId === undefined ? undefined : groups.getGroup(entry.groupId)

  let opened: EditorInput | undefined
  let openedGroup: IEditorGroup | undefined
  // A recorded group pins the position to the window it was taken in. Entries
  // without one (open placeholders) land in the group the user is working in,
  // so a duplicate of the same URI in another window cannot yank them there —
  // `groups.groups` is creation-ordered and would otherwise hit the main part.
  const searchGroups: IEditorGroup[] = []
  const seen = new Set<IEditorGroup>()
  for (const group of [preferred, groups.activeGroup, ...groups.groups]) {
    if (!group || seen.has(group)) continue
    seen.add(group)
    searchGroups.push(group)
  }
  for (const group of searchGroups) {
    const editor = group.editors.find(matches)
    if (!editor) continue
    if (!opened || (editor instanceof DiffEditorInput && editor.modifiedEditable)) {
      opened = editor
      openedGroup = group
    }
    if (
      entry.editorId === undefined ||
      (editor instanceof DiffEditorInput && editor.modifiedEditable)
    )
      break
  }
  if (opened && openedGroup) {
    activateGroupAndFocus(openedGroup, { groups, contextKeyService, windowFocus }, opened)
  } else {
    // History navigation to an editor no longer in any group opens into the
    // preview slot — matches VSCode and prevents leaving a stale duplicate
    // alongside whatever previously replaced this entry. Non-text editors
    // (Settings, Welcome, ...) rebuild via the registered EditorProvider.
    // A registered virtual editor that cannot rebuild must NOT degrade into a
    // FileEditorInput over its virtual scheme (`swarm-diff:`, `merge:`, ...):
    // the file service has no provider for those, and the failed read is
    // swallowed into an empty editor. Such entries are filtered as stale before
    // navigation whenever possible; this guard covers corrupt/missing payloads.
    let input: EditorInput
    if (entry.typeId) {
      const provider = EditorRegistry.getProvider(entry.typeId)
      const recreated = EditorRegistry.deserialize(entry.typeId, entry.serialized, accessor)
      if (recreated) {
        input = recreated
      } else if (entry.typeId === FileEditorInput.TYPE_ID || !provider) {
        // Plain-file entries (or forward-compatible unknown types) keep the
        // old fallback: FileEditorInput still names a real-or-virtual resource.
        input = inst.createInstance(FileEditorInput, entry.resource)
      } else {
        return
      }
    } else {
      input = inst.createInstance(FileEditorInput, entry.resource)
    }
    if (input instanceof MarkdownPreviewInput) {
      // A preview no longer open: re-create it in the preview slot (pinned:false,
      // like the plain-file branch below) so Alt+←/→ walks the trail in a single
      // tab. History entries are built from a URI — no held source — so the slot
      // occupant may be replaced safely (a dirty occupant is pinned instead of
      // evicted — see the dirty guard in EditorGroupModel.openEditor).
      openPreviewInGroup(groups, groups.activeGroupForOpen, input, {
        pinned: false,
        windowFocus,
      })
    } else if (input instanceof DocEditorInput) {
      // Same for the built-in guide: reuse the current doc tab so H/L (and
      // Alt+←/→) walk the trail in place instead of opening a new tab.
      openDocInGroup(groups.openTargetGroup, input, false)
    } else {
      input = openInLockAwareGroup(groups, input, { activate: true, pinned: false }, preferred)
    }
    opened = input
    // The preview/doc/lock-aware helpers may have routed the tab to a group in
    // another window; find the host group so the window follows.
    openedGroup = groups.groups.find((group) => group.editors.includes(input))
    if (openedGroup) {
      activateGroupAndFocus(openedGroup, { groups, contextKeyService, windowFocus }, opened)
    }
  }

  const selection = entry.selection
  if (!selection) return
  const range = {
    startLineNumber: selection.startLine,
    startColumn: selection.startColumn,
    endLineNumber: selection.endLine,
    endColumn: selection.endColumn,
  }
  if (
    entry.editorId !== undefined &&
    opened instanceof DiffEditorInput &&
    opened.modifiedEditable &&
    openedGroup
  ) {
    revealDiffHistorySelection(opened, openedGroup, range, groups, history, entry)
    return
  }
  if (!(opened instanceof FileEditorInput)) return

  // Monaco may not be mounted yet (first open) — the shared helper waits for
  // the registry to report the editor, however long the model takes to build.
  // Fire-and-forget: the command completes on navigation; the cursor restore
  // is a continuation of editor mount, not of the command. The settle then
  // extends the target's suppression until after the restore's trailing
  // cursor flush — a slow editor mount must not let that flush escape the
  // suppression window and clear the forward stack.
  void revealSelectionInInput(
    opened,
    range,
    undefined,
    openedGroup && { groupId: openedGroup.id },
  ).then(() => history.settleNavigation(entry.resource))
}

function revealDiffHistorySelection(
  input: DiffEditorInput,
  group: IEditorGroup,
  selection: ITextEditorSelection,
  groups: IEditorGroupsService,
  history: IHistoryService,
  entry: IHistoryEntry,
): void {
  if (group.activeEditor !== input || groups.activeGroup !== group || input.isDisposed) return
  const request = new DisposableStore()
  request.add(history.onWillNavigate(() => request.dispose()))
  request.add(
    history.onDidChange(() => {
      if (history.getBackStack().at(-1) !== entry) request.dispose()
    }),
  )
  request.add(
    group.onDidActiveEditorChange(() => {
      if (group.activeEditor !== input) request.dispose()
    }),
  )
  request.add(
    groups.onDidActiveGroupChange((active) => {
      if (active !== group) request.dispose()
    }),
  )
  request.add(
    groups.onDidRemoveGroup((removed) => {
      if (removed === group) request.dispose()
    }),
  )
  request.add(input.onWillDispose(() => request.dispose()))
  request.add(
    input.onDidChangeContent(() => {
      if (!input.modifiedEditable) request.dispose()
    }),
  )

  whenEditorRegistered(
    input,
    DiffEditorRegistry.onDidChange,
    () => DiffEditorRegistry.getModifiedSelectionRevealer(input, group.id),
    (reveal) => {
      if (reveal) reveal(selection, request)
      else request.dispose()
    },
    request,
  )
}

/**
 * Editor entries whose provider is registered but has no `deserialize` hook can
 * never be rebuilt (merge, schema viewer, extension webview panels, ...). Treat
 * them as stale so Alt+←/→ skips them instead of consuming a step and landing on
 * an empty fallback tab. Pure registry metadata — no accessor, no await — so it
 * is safe inside goBack/goForward's synchronous `isStale` callback.
 */
function isUnrestorableEditorEntry(entry: IHistoryStackEntry): boolean {
  if (entry.kind === 'view') return false
  if (!entry.typeId || entry.typeId === FileEditorInput.TYPE_ID) return false
  const provider = EditorRegistry.getProvider(entry.typeId)
  return provider !== undefined && provider.deserialize === undefined
}

/**
 * Vim's `3<C-o>` count, plus skipping views / editors that cannot be restored.
 * `isStale` runs synchronously inside goBack/goForward, before the first await,
 * and resolves the view registry only once a view entry shows up.
 */
function navigateOptions(accessor: ServicesAccessor, args: unknown): IHistoryNavigateOptions {
  const raw = (args as { count?: unknown } | undefined)?.count
  const count = typeof raw === 'number' && raw > 1 ? Math.floor(raw) : 1
  let views: IViewDescriptorService | undefined
  return {
    count,
    isStale: (entry) => {
      if (isUnrestorableEditorEntry(entry)) return true
      if (entry.kind !== 'view') return false
      views ??= accessor.get(IViewDescriptorService)
      return !isViewAvailable(views, entry.viewId)
    },
  }
}

export class GoBackAction extends Action2 {
  static readonly ID = 'workbench.action.goBack'
  constructor() {
    super({
      id: GoBackAction.ID,
      title: localize2('action.goBack.title', 'Go Back'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'alt+left' },
      precondition: 'canGoBack',
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, args?: unknown): Promise<void> {
    const history = accessor.get(IHistoryService)
    const entry = history.goBack(navigateOptions(accessor, args))
    if (!entry) return
    await navigateTo(accessor, entry)
  }
}

export class GoForwardAction extends Action2 {
  static readonly ID = 'workbench.action.goForward'
  constructor() {
    super({
      id: GoForwardAction.ID,
      title: localize2('action.goForward.title', 'Go Forward'),
      category: localize2('command.category.view', 'View'),
      keybinding: { primary: 'alt+right' },
      precondition: 'canGoForward',
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, args?: unknown): Promise<void> {
    const history = accessor.get(IHistoryService)
    const entry = history.goForward(navigateOptions(accessor, args))
    if (!entry) return
    await navigateTo(accessor, entry)
  }
}

export class ClearHistoryAction extends Action2 {
  static readonly ID = 'workbench.action.clearHistory'
  constructor() {
    super({
      id: ClearHistoryAction.ID,
      title: localize2('action.clearHistory.title', 'Clear Navigation History'),
      category: localize2('command.category.view', 'View'),
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    accessor.get(IHistoryService).clear()
  }
}
