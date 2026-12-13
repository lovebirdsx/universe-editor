/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Open / OpenWithDefaultApp / ClearRecent / Refresh / GoToFile actions.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IDialogService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  IFileDialogService,
  IFileService,
  IHistoryService,
  IHostService,
  IInstantiationService,
  ILayoutService,
  ILoggerService,
  INotificationService,
  IViewDescriptorService,
  IViewsService,
  IWorkspaceService,
  MenuId,
  REMOTE_SCHEME,
  Severity,
  URI,
  ViewContainerLocation,
  localize,
  localize2,
  localRevealFsPath,
  normalizeRemoteAuthority,
  type IEditorInput,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { IRecentFilesService } from '../services/recentFiles/recentFilesService.js'
import { IQuickAccessController } from '../services/quickInput/QuickAccessController.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { getOriginalResource } from '../services/editor/editorResourceAccessor.js'
import { currentRemoteAuthority } from '../services/remote/windowRemoteAuthority.js'
import { ITimelineService } from '../services/timeline/TimelineService.js'
import { openInLockAwareGroup } from '../services/editor/openInLockAwareGroup.js'
import { confirmOpenFile } from '../services/editor/largeFileGuard.js'
import { IExplorerTreeService } from '../services/explorer/ExplorerTreeService.js'
import { parentOf } from '../services/explorer/explorerTreeUtils.js'
import { partIdForViewContainerLocation } from '../services/layout/viewContainerLocation.js'
import { reviveUri, type ITargetArg } from './fileActionsCommon.js'

const TIMELINE_VIEW_ID = 'workbench.view.timeline.main'

export class OpenFileAction extends Action2 {
  static readonly ID = 'workbench.action.files.openFile'
  constructor() {
    super({
      id: OpenFileAction.ID,
      title: localize2('action.openFile.title', 'Open File…'),
      category: localize2('command.category.file', 'File'),
      keybinding: { primary: 'ctrl+o' },
      menu: { id: MenuId.MenubarFileMenu, group: '2_open', order: 0 },
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor): Promise<void> {
    const workspace = accessor.get(IWorkspaceService)
    const groups = accessor.get(IEditorGroupsService)
    const inst = accessor.get(IInstantiationService)
    const fileService = accessor.get(IFileService)
    const dialog = accessor.get(IDialogService)
    const resolver = accessor.get(IEditorResolverService)
    const fileDialog = accessor.get(IFileDialogService)
    const history = accessor.get(IHistoryService)

    const defaultUri = resolveOpenFileDefaultUri(
      workspace,
      history,
      groups.activeGroup.activeEditor,
    )
    const picked = await fileDialog.showOpenDialog({
      title: localize('fileDialog.openFile.title', 'Open File'),
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      openLabel: localize('fileDialog.open', 'Open'),
      ...(defaultUri !== undefined ? { defaultUri } : {}),
    })
    if (!picked || picked.length === 0) return
    for (const uri of picked) {
      if (!(await confirmOpenFile(uri, fileService, dialog, resolver))) continue
      const chosen = resolver.resolveEditors(uri)[0]
      const input = chosen ? chosen.factory(uri) : inst.createInstance(FileEditorInput, uri)
      openInLockAwareGroup(groups, input, { activate: true })
    }
  }
}

/**
 * Starting folder for the Open File dialog, mirroring VSCode's
 * `AbstractFileDialogService.defaultFilePath()`: the active file's directory,
 * else the most recent file in editor history, else the workspace folder. The
 * dialog falls back to home (simple dialog) or the OS default (native dialog)
 * when this returns undefined.
 */
export function resolveOpenFileDefaultUri(
  workspace: IWorkspaceService,
  history: IHistoryService,
  activeEditor: IEditorInput | undefined,
): URI | undefined {
  const folder = workspace.current?.folder
  const remoteAuthority = currentRemoteAuthority(workspace.current)
  const scheme = folder?.scheme ?? (remoteAuthority ? REMOTE_SCHEME : 'file')
  // Local windows don't filter authority (VSCode parity); remote windows must.
  const matches = (resource: URI): boolean =>
    resource.scheme === scheme &&
    (!remoteAuthority || normalizeRemoteAuthority(resource.authority) === remoteAuthority)

  const active = getOriginalResource(activeEditor)
  if (active && matches(active)) {
    const parent = parentDirectoryOf(active)
    if (parent) return parent
  }

  // getBackStack() is oldest-first; the current editor is at the end.
  const back = history.getBackStack()
  for (let i = back.length - 1; i >= 0; i--) {
    const entry = back[i]
    const resource = entry?.kind === 'view' ? undefined : entry?.resource
    if (resource && matches(resource)) {
      const parent = parentDirectoryOf(resource)
      if (parent) return parent
    }
  }

  return folder
}

/**
 * URI.joinPath instead of the Explorer's parentOf: keeps scheme/authority
 * (remote stays remote) and resolves a top-level file to the filesystem root.
 */
function parentDirectoryOf(resource: URI): URI | undefined {
  if (!resource.path) return undefined
  const parent = URI.joinPath(resource, '..')
  return parent.path === resource.path ? undefined : parent
}

export class ClearRecentFilesAction extends Action2 {
  static readonly ID = 'workbench.action.clearRecentFiles'
  constructor() {
    super({
      id: ClearRecentFilesAction.ID,
      title: localize2('action.clearRecentFiles.title', 'Clear Recently Opened Files'),
      category: localize2('command.category.file', 'File'),
      f1: true,
    })
  }
  override run(accessor: ServicesAccessor): void {
    accessor.get(IRecentFilesService).clear()
  }
}

export class OpenWithDefaultAppAction extends Action2 {
  static readonly ID = 'workbench.files.action.openWithDefaultApp'
  constructor() {
    super({
      id: OpenWithDefaultAppAction.ID,
      title: localize2('action.openWithDefaultApplication.title', 'Open with Default Application'),
      category: localize2('command.category.file', 'File'),
      f1: false,
    })
  }
  override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
    const target = reviveUri((args[0] as ITargetArg | undefined)?.target ?? null)
    if (!target) return
    const host = accessor.get(IHostService)
    const fsPath = localRevealFsPath(target, { isWindows: host.platform === 'win32' })
    if (fsPath) {
      const err = await host.openWithDefaultApp(fsPath)
      if (err) {
        const dialog = accessor.get(IDialogService)
        await dialog.confirm({
          message: localize('dialog.file.open.error', 'Unable to open file'),
          detail: err,
          type: 'error',
        })
      }
      return
    }
    // Remote resource without a local path (non-WSL remote, or a non-Windows
    // client for a WSL remote): the OS can't open it directly.
    accessor.get(INotificationService).notify({
      severity: Severity.Info,
      message: localize(
        'action.openContainingFolder.remoteNotSupported',
        'The file is on a remote host and cannot be opened in the local file manager.',
      ),
    })
    accessor
      .get(ILoggerService)
      .createLogger({ id: 'fileOpen', name: 'File Open' })
      .debug(`openWithDefaultApp: no local path for ${target.toString()}`)
  }
}

const GO_TO_FILE_PREFIX = ''

export class GoToFileAction extends Action2 {
  static readonly ID = 'workbench.action.quickOpen'
  constructor() {
    super({
      id: GoToFileAction.ID,
      title: localize2('action.goToFile.title', 'Go to File…'),
      category: localize2('command.category.file', 'File'),
      keybinding: { primary: 'ctrl+p', when: '!terminalFocus' },
      menu: { id: MenuId.MenubarFileMenu, group: '2_open', order: 1 },
      f1: true,
    })
  }

  /**
   * Unified quick open. An optional string `args[0]` (e.g. from a keybinding's
   * `args: "@:"`) prefills the picker so it lands directly in that mode; mirrors
   * VSCode's `workbench.action.quickOpen` argument. With no argument, a non-empty
   * editor selection seeds the file filter (VSCode parity), so "search the file
   * whose name I just selected" is one keystroke.
   */
  override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
    const initial =
      typeof args[0] === 'string'
        ? args[0]
        : (activeEditorSelectionText(accessor.get(IEditorService)) ?? GO_TO_FILE_PREFIX)
    await accessor.get(IQuickAccessController).show(initial)
  }
}

/**
 * The active file editor's first non-empty selection, trimmed to its first line
 * so it reads as a filename search term. Returns undefined when nothing usable is
 * selected. Mirrors `collectActiveSelectionContexts`' way of reaching the mounted
 * Monaco editor via {@link FileEditorRegistry}.
 */
export function activeEditorSelectionText(editorService: IEditorService): string | undefined {
  const active = editorService.activeEditor.get()
  if (!(active instanceof FileEditorInput)) return undefined
  const editor = FileEditorRegistry.get(active)
  const model = editor?.getModel()
  if (!editor || !model) return undefined
  const selection = editor.getSelection()
  if (!selection || selection.isEmpty()) return undefined
  const text = model.getValueInRange(selection).split('\n', 1)[0]?.trim()
  return text ? text : undefined
}

/**
 * Pin a file in the Timeline view (VSCode `files.openTimeline`): reveal the
 * Explorer container in the Side Bar and point the timeline at the resource,
 * stopping the view's follow-the-active-editor behaviour.
 */
export class OpenTimelineAction extends Action2 {
  static readonly ID = 'files.openTimeline'
  constructor() {
    super({
      id: OpenTimelineAction.ID,
      title: localize2('action.openTimeline.title', 'Open Timeline'),
      category: localize2('command.category.file', 'File'),
      f1: false,
    })
  }
  override run(accessor: ServicesAccessor, ...args: unknown[]): void {
    const arg = args[0] as ITargetArg | undefined
    const resource = reviveUri(arg?.resource ?? arg?.target ?? null)
    if (!resource) return
    const layout = accessor.get(ILayoutService)
    const views = accessor.get(IViewsService)
    const viewDescriptors = accessor.get(IViewDescriptorService)
    const timeline = accessor.get(ITimelineService)
    // The Timeline view is registered under the Explorer container by default,
    // but the user may have dragged it into its own container / part.
    const containerId = views.openViewContainerForView(TIMELINE_VIEW_ID)
    if (containerId === undefined) views.openViewContainer('workbench.view.explorer')
    const location =
      viewDescriptors.getViewContainerLocation(containerId ?? 'workbench.view.explorer') ??
      ViewContainerLocation.SideBar
    layout.setVisible(partIdForViewContainerLocation(location), true)
    if (viewDescriptors.getViewState(TIMELINE_VIEW_ID).collapsed === true) {
      viewDescriptors.setViewCollapsed(TIMELINE_VIEW_ID, false)
    }
    timeline.pinUri(resource)
  }
}

export class RefreshExplorerAction extends Action2 {
  static readonly ID = 'workbench.files.action.refresh'
  constructor() {
    super({
      id: RefreshExplorerAction.ID,
      title: localize2('action.refresh.title', 'Refresh Explorer'),
      category: localize2('command.category.file', 'File'),
      f1: true,
    })
  }
  override async run(accessor: ServicesAccessor, ...args: unknown[]): Promise<void> {
    const tree = accessor.get(IExplorerTreeService)
    const arg = args[0] as ITargetArg | undefined
    const resourceArg = reviveUri(arg?.resource ?? null)
    const parentArg = reviveUri(arg?.parent ?? null)
    const resource = resourceArg
      ? arg?.isDirectory === true
        ? resourceArg
        : (parentArg ?? parentOf(resourceArg) ?? resourceArg)
      : tree.root
    if (!resource) return
    // 递归重读该资源下已加载的子目录（右键时只作用于该子树），保留展开状态。
    await tree.refresh(resource, true)
  }
}
