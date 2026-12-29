/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Workspace-related Action2 commands: Open Folder, Open Recent, Clear Recent,
 *  Close Folder. The actual fs / dialog work is delegated to IWorkspaceService.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IFileDialogService,
  IHostService,
  ILifecycleService,
  INotificationService,
  IProgressService,
  IQuickInputService,
  IWindowsService,
  IWorkspaceService,
  MenuId,
  REMOTE_SCHEME,
  Severity,
  ShutdownReason,
  URI,
  isWslAuthority,
  localize,
  localize2,
  type IKeyMods,
  type IQuickPickItem,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { REMOTE_MARKER, workspaceFullLabel } from '../services/workspace/workspaceLabel.js'
import { openFolderWithProgress } from '../services/workspace/openFolderWithProgress.js'
import { IRemoteConnectIntentService } from '../services/remote/RemoteConnectIntentService.js'

export class OpenFolderAction extends Action2 {
  static readonly ID = 'workbench.action.files.openFolder'
  constructor() {
    super({
      id: OpenFolderAction.ID,
      title: localize2('action.openFolder.title', 'Open Folder…'),
      category: localize2('command.category.file', 'File'),
      keybinding: { primary: ['ctrl+k', 'ctrl+o'] },
      menu: { id: MenuId.MenubarFileMenu, group: '2_open', order: 1 },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const lifecycle = accessor.get(ILifecycleService)
    const workspace = accessor.get(IWorkspaceService)
    const progress = accessor.get(IProgressService)
    const fileDialog = accessor.get(IFileDialogService)
    const windowsService = accessor.get(IWindowsService)
    const connectIntents = accessor.get(IRemoteConnectIntentService)

    const keyMods: IKeyMods = { ctrl: false, alt: false }
    const folder = (
      await fileDialog.showOpenDialog({
        title: localize('fileDialog.openFolder.title', 'Open Folder'),
        canSelectFiles: false,
        canSelectFolders: true,
        openLabel: localize('fileDialog.openFolderButton', 'Open'),
        keyMods,
        ...(workspace.current ? { defaultUri: workspace.current.folder } : {}),
      })
    )?.[0]
    if (!folder) return
    // Ctrl held → open in a new window (same as Open Folder in New Window).
    if (keyMods.ctrl) {
      await windowsService.openWindow(folder)
      return
    }
    if (await lifecycle.confirmBeforeShutdown(ShutdownReason.SwitchWorkspace)) return
    await openFolderWithProgress({ progress, workspace, connectIntents }, folder)
  }
}

export class CloseFolderAction extends Action2 {
  static readonly ID = 'workbench.action.closeFolder'
  constructor() {
    super({
      id: CloseFolderAction.ID,
      title: localize2('action.closeFolder.title', 'Close Folder'),
      category: localize2('command.category.file', 'File'),
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const lifecycle = accessor.get(ILifecycleService)
    const workspace = accessor.get(IWorkspaceService)
    if (await lifecycle.confirmBeforeShutdown(ShutdownReason.SwitchWorkspace)) return
    await workspace.closeFolder()
  }
}

export class OpenWorkspaceInVSCodeAction extends Action2 {
  static readonly ID = 'workbench.action.openWorkspaceInVSCode'
  constructor() {
    super({
      id: OpenWorkspaceInVSCodeAction.ID,
      title: localize2('action.openWorkspaceInVSCode.title', 'Open Workspace in VS Code'),
      category: localize2('command.category.file', 'File'),
      keybinding: { primary: 'ctrl+alt+e' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const workspace = accessor.get(IWorkspaceService)
    const host = accessor.get(IHostService)
    const notification = accessor.get(INotificationService)
    const folder = workspace.current?.folder
    if (!folder) return
    if (folder.scheme === REMOTE_SCHEME && !isWslAuthority(folder.authority)) {
      notification.notify({
        severity: Severity.Info,
        message: localize(
          'action.openWorkspaceInVSCode.remoteNotSupported',
          'Opening this remote workspace in VS Code is not supported for this remote type.',
        ),
      })
      return
    }
    // A WSL remote opens via `code --remote <authority>` with its POSIX path
    // passed verbatim (there is no local fs path for the remote side).
    const fsPath = folder.scheme === REMOTE_SCHEME ? folder.path : folder.fsPath
    const remoteAuthority = folder.scheme === REMOTE_SCHEME ? folder.authority : undefined
    const error = await host.openInVSCode(fsPath, remoteAuthority)
    if (error) {
      notification.notify({
        severity: Severity.Error,
        message: localize(
          'action.openWorkspaceInVSCode.failed',
          'Failed to open VS Code. Make sure the `code` command is on your PATH.',
        ),
      })
    }
  }
}

interface RecentPickItem extends IQuickPickItem {
  readonly index: number
}

export class OpenRecentAction extends Action2 {
  static readonly ID = 'workbench.action.openRecent'
  constructor() {
    super({
      id: OpenRecentAction.ID,
      title: localize2('action.openRecent.title', 'Open Recent…'),
      category: localize2('command.category.file', 'File'),
      keybinding: { primary: 'ctrl+r' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const lifecycle = accessor.get(ILifecycleService)
    const workspace = accessor.get(IWorkspaceService)
    const quickInput = accessor.get(IQuickInputService)
    const progress = accessor.get(IProgressService)
    const windowsService = accessor.get(IWindowsService)
    const connectIntents = accessor.get(IRemoteConnectIntentService)
    const recent = workspace.recent
    if (recent.length === 0) return

    let openFolders = new Set<string>()
    try {
      const windows = await windowsService.getWindows()
      openFolders = new Set(
        windows
          .map((w) => (w.folder ? (URI.revive(w.folder)?.toString() ?? null) : null))
          .filter((s): s is string => s !== null),
      )
    } catch {
      // Best-effort: without open-state we just omit the markers.
    }

    const items: RecentPickItem[] = recent.map((r, index) => {
      const isOpen = openFolders.has(r.folder.toString())
      const isRemote = r.folder.scheme === REMOTE_SCHEME
      return {
        // Keyed by folder, not by row: the panel hides a removed row by id, and an
        // index-shaped id would hide whichever entry slid into that slot.
        id: `recent.${r.folder.toString()}`,
        label: isRemote ? `${REMOTE_MARKER} ${r.name}` : r.name,
        description: workspaceFullLabel(r.folder),
        ...(isOpen ? { iconId: 'check' } : {}),
        index,
      }
    })

    const keyMods: IKeyMods = { ctrl: false, alt: false }
    const pick = await quickInput.pick<RecentPickItem>(items, {
      placeholder: localize('quickInput.openRecent.placeholder', 'Open Recent'),
      matchOnDescription: true,
      keyMods,
      onItemRemove: (item) => {
        const entry = recent[(item as RecentPickItem).index]
        if (entry) void workspace.removeRecent(entry.folder)
      },
    })
    if (!pick) return
    const target = recent[pick.index]
    if (!target) return
    // Ctrl held → open in a new window; otherwise open in this window (the main
    // process focuses an existing window if the folder is already open elsewhere).
    if (keyMods.ctrl) {
      await windowsService.openWindow(target.folder)
      return
    }
    // Same-window switch: confirm before interrupting any running session.
    if (await lifecycle.confirmBeforeShutdown(ShutdownReason.SwitchWorkspace)) return
    await openFolderWithProgress(
      { progress, workspace, connectIntents },
      target.folder,
      localize('progress.openRecent', 'Opening {name}…', { name: target.name }),
    )
  }
}

export class ClearRecentWorkspacesAction extends Action2 {
  static readonly ID = 'workbench.action.clearRecentlyOpened'
  constructor() {
    super({
      id: ClearRecentWorkspacesAction.ID,
      title: localize2('action.clearRecentWorkspaces.title', 'Clear Recently Opened'),
      category: localize2('command.category.file', 'File'),
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    void accessor.get(IWorkspaceService).clearRecent()
  }
}

/**
 * Remove one entry from Open Recent. Driven by the Remote Explorer recent-row
 * button / context menu (the folder URI is passed as a string arg).
 */
export class RemoveRecentWorkspaceAction extends Action2 {
  static readonly ID = 'workbench.action.removeRecent'
  constructor() {
    super({
      id: RemoveRecentWorkspaceAction.ID,
      title: localize2('action.removeRecent.title', 'Remove from Recently Opened'),
      category: localize2('command.category.file', 'File'),
      f1: false,
    })
  }

  override async run(accessor: ServicesAccessor, folderArg?: string): Promise<void> {
    if (folderArg === undefined || folderArg.trim() === '') return
    const workspace = accessor.get(IWorkspaceService)
    await workspace.removeRecent(URI.parse(folderArg))
  }
}

/**
 * Open a recent workspace in the CURRENT window. Driven by the Remote Explorer
 * recent-row plain click / context menu (the folder URI is passed as a string
 * arg). Mirrors the row click's semantics: open without a confirm prompt, while
 * still showing the shared open-folder progress / remote connect intent.
 */
export class OpenWorkspaceInCurrentWindowAction extends Action2 {
  static readonly ID = 'workbench.action.openWorkspaceInCurrentWindow'
  constructor() {
    super({
      id: OpenWorkspaceInCurrentWindowAction.ID,
      title: localize2('action.openWorkspaceInCurrentWindow.title', 'Open in Current Window'),
      category: localize2('command.category.file', 'File'),
      f1: false,
    })
  }

  override async run(accessor: ServicesAccessor, folderArg?: string): Promise<void> {
    if (folderArg === undefined || folderArg.trim() === '') return
    const workspace = accessor.get(IWorkspaceService)
    const progress = accessor.get(IProgressService)
    const connectIntents = accessor.get(IRemoteConnectIntentService)
    await openFolderWithProgress({ progress, workspace, connectIntents }, URI.parse(folderArg))
  }
}

/**
 * Open a recent workspace in a NEW window (Remote Explorer recent-row
 * ctrl+click / context menu). Main's openWindowForFolder focuses an existing
 * window for that folder instead of duplicating it, and bumps the shared
 * recent list itself (restoreCurrent), so nothing extra is needed here. A
 * remote-ssh URI relies on the app-scoped connection's implicit bring-up.
 */
export class OpenWorkspaceInNewWindowAction extends Action2 {
  static readonly ID = 'workbench.action.openWorkspaceInNewWindow'
  constructor() {
    super({
      id: OpenWorkspaceInNewWindowAction.ID,
      title: localize2('action.openWorkspaceInNewWindow.title', 'Open in New Window'),
      category: localize2('command.category.file', 'File'),
      f1: false,
    })
  }

  override async run(accessor: ServicesAccessor, folderArg?: string): Promise<void> {
    if (folderArg === undefined || folderArg.trim() === '') return
    const windows = accessor.get(IWindowsService)
    await windows.openWindow(URI.parse(folderArg))
  }
}
