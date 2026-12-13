/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  createWindowScopedServices: builds the per-window service stack for one
 *  BrowserWindow — its own workspace stack, storage, user-data, host, log
 *  channels, terminal, file watcher — plus the IPC bootstrap and cross-window
 *  session-switcher registration. Every window gets its own instances so opening
 *  a folder in one window never affects another; GLOBAL state stays on the shared
 *  app-singleton backends.
 *
 *  Extracted from WindowMainService.createWindow (roadmap 06 · task 2). The facade
 *  couplings (create a new window, look up a live renderer lifecycle, focus a
 *  window / a workspace's window) are passed in as callbacks so this stays a plain
 *  assembly function with no back-reference to the service.
 *--------------------------------------------------------------------------------------------*/

import { app, type BrowserWindow } from 'electron'
import { DisposableStore } from '@universe-editor/platform'
import { windowOwner } from '@universe-editor/node-services'
import { parse as parseJsonc } from 'jsonc-parser'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IRendererLifecycleService } from '../../../shared/ipc/lifecycleService.js'
import { bootstrapWindowIpc } from '../../ipc/registerMainServices.js'
import { MainHostService } from '../host/hostMainService.js'
import { MainWindowsService } from './windowsMainService.js'
import { MainLogChannelService } from '../log/mainLogChannelService.js'
import { LogFilesMainService } from '../log/logFilesMainService.js'
import type { LogMainService } from '../log/logMainService.js'
import { MainStorageService } from '../storage/storageMainService.js'
import { SessionChangesStoreMainService } from '../storage/sessionChangesStoreMainService.js'
import { WorkspaceMainService } from '../workspace/workspaceMainService.js'
import { UserDataMainService } from '../userData/userDataMainService.js'
import { TerminalMainService } from '../terminal/terminalMainService.js'
import { FileWatcherMainService } from '../fileWatcher/fileWatcherMainService.js'
import { VimInputMethodMainService } from '../vimInputMethod/vimInputMethodMainService.js'
import { ElectronFolderDialog } from '../workspace/electronFolderDialog.js'
import { getDefaultStorage } from '../../storage.js'
import type {
  ApplicationServices,
  WindowScopedServices,
} from '../../window/scopedServicesFactory.js'
import type { IWorkspace, IOpenNewWindowOptions } from '@universe-editor/platform'
import type { IWorkspaceFolderOpenGuard } from '../workspace/folderOpenGuard.js'
import type { WindowMainService } from './windowMainService.js'
import {
  WindowScopedAuxiliaryWindowsService,
  type AuxiliaryWindowsMainService,
} from './auxiliaryWindowsMainService.js'

/** Facade couplings the per-window stack needs, without a back-reference to it. */
export interface WindowScopeCallbacks {
  /** Open a fresh empty window (host "new window" affordance), optionally remote-scoped. */
  readonly createEmptyWindow: (options?: IOpenNewWindowOptions) => void
  /** The live renderer lifecycle for a window id, if it is still registered. */
  readonly getRendererLifecycle: (windowId: number) => IRendererLifecycleService | undefined
  /** Focus a window by id (cross-window session switcher target). */
  readonly focusWindow: (windowId: number) => void
  /** Focus the window already holding `workspaceId`; returns whether one existed. */
  readonly focusWindowForWorkspace: (workspaceId: string) => boolean
}

export interface WindowScopeResult {
  readonly disposables: DisposableStore
  readonly workspace: WorkspaceMainService
  readonly windowStorage: MainStorageService
  readonly sessionChangesStore: SessionChangesStoreMainService
  readonly rendererLifecycle: IRendererLifecycleService
}

// Read window.zoomLevel from the same settings.json the renderer's config service
// serves (there is no main-side IConfigurationService; updateMainService reads this
// file directly too). Falls back to 1 (100%) when the file is missing/unparseable
// or the value is not a positive finite number.
async function readConfiguredZoomFactor(configDir: string): Promise<number> {
  try {
    const text = await readFile(join(configDir, 'settings.json'), 'utf8')
    const value: unknown = parseJsonc(text)?.['window.zoomLevel']
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1
  } catch {
    return 1
  }
}

/**
 * Construct the per-window service stack, bootstrap its IPC, and register it with
 * the cross-window session switcher. The caller owns `disposables` (dispose on
 * window close) and wires window-lifecycle events (persist, close veto) itself.
 */
export async function createWindowScopedServices(opts: {
  win: BrowserWindow
  appServices: ApplicationServices
  logService: LogMainService
  configDir: string
  isFirstWindow: boolean
  restoreWorkspace?: IWorkspace | null
  callbacks: WindowScopeCallbacks
  /** Shared open-time folder guard; also used by WindowMainService's new-window path. */
  folderGuard: IWorkspaceFolderOpenGuard
  /** The owning service — needed only to back the cross-process IWindowsService adapter. */
  windowsServiceHost: WindowMainService
  /** App-singleton auxiliary-window registry; this window gets a parent-scoped adapter. */
  auxiliaryWindows: AuxiliaryWindowsMainService
}): Promise<WindowScopeResult> {
  const {
    win,
    appServices,
    logService,
    configDir,
    isFirstWindow,
    restoreWorkspace,
    callbacks,
    folderGuard,
    windowsServiceHost,
    auxiliaryWindows,
  } = opts

  const disposables = new DisposableStore()
  const windowStorage = disposables.add(new MainStorageService(getDefaultStorage()))
  const sessionChangesStore = disposables.add(
    new SessionChangesStoreMainService(windowStorage, logService, {
      userDataDir: app.getPath('userData'),
    }),
  )
  const folderDialog = new ElectronFolderDialog(win, (fallback) =>
    auxiliaryWindows.getDialogParent(win.id, fallback),
  )
  const workspace = disposables.add(
    new WorkspaceMainService(
      windowStorage,
      appServices.recentWorkspaces,
      folderDialog,
      logService.createLogger({ id: 'workspace', name: 'Workspace' }),
      (workspaceId) => callbacks.focusWindowForWorkspace(workspaceId),
      folderGuard,
    ),
  )
  // Restore the workspace before loadURL so the renderer's getCurrent() at
  // startup already sees it (and the WORKSPACE scope is bound for editor restore).
  if (restoreWorkspace) {
    await workspace.restoreCurrent(restoreWorkspace)
  }
  const userData = disposables.add(
    new UserDataMainService(workspace, configDir, appServices.fileSystem),
  )
  // Hot-reload user settings/keybindings when the config directory changes.
  disposables.add(appServices.configLocation.onDidChangeConfigDir((dir) => userData.relocate(dir)))
  const configuredZoomFactor = await readConfiguredZoomFactor(configDir)
  const host = disposables.add(
    new MainHostService(
      win,
      (options) => callbacks.createEmptyWindow(options),
      logService.createLogger({ id: 'host', name: 'Host' }),
      {
        getRendererLifecycle: () => callbacks.getRendererLifecycle(win.id),
      },
      configuredZoomFactor,
      (fallback) => auxiliaryWindows.getDialogParent(win.id, fallback),
      (token) => auxiliaryWindows.getWindowForToken(win.id, token),
    ),
  )
  // Apply the configured window.zoomLevel as soon as the renderer is ready, before
  // first paint, so the window never flashes at 100% then jumps to the configured
  // scale. did-finish-load is the same renderer-ready signal the show path uses.
  if (configuredZoomFactor !== 1) {
    win.webContents.once('did-finish-load', () => host.applyConfiguredZoom())
  }
  const logChannel = new MainLogChannelService(logService, win.id)
  const logFiles = new LogFilesMainService(logService, win.id)
  const terminal = disposables.add(
    new TerminalMainService(
      undefined,
      logService,
      appServices.remoteConnection,
      undefined,
      windowOwner(win.id),
    ),
  )
  const fileWatcher = disposables.add(
    new FileWatcherMainService(
      appServices.watcherProcess,
      logService,
      appServices.remoteConnection,
    ),
  )
  const vimInputMethod = disposables.add(
    new VimInputMethodMainService(
      logService.createLogger({ id: 'vimInputMethod', name: 'VimInputMethod' }),
      undefined,
      undefined,
      appServices.vimInputMethodState,
    ),
  )
  vimInputMethod.trackWindow(win)
  for (const existing of auxiliaryWindows.getWindows(win.id)) {
    const child = auxiliaryWindows.getWindowForToken(win.id, existing.token)
    if (child) vimInputMethod.trackWindow(child)
  }
  disposables.add(
    auxiliaryWindows.onDidCreateWindow((event) => {
      if (event.parentWindowId !== win.id) return
      const child = auxiliaryWindows.getWindowForToken(win.id, event.window.token)
      if (child) vimInputMethod.trackWindow(child)
    }),
  )
  const windowServices: WindowScopedServices = {
    host,
    logChannel,
    logFiles,
    storage: windowStorage,
    sessionChangesStore,
    workspace,
    userData,
    terminal,
    fileWatcher,
    auxiliaryWindows: new WindowScopedAuxiliaryWindowsService(auxiliaryWindows, win.id),
    vimInputMethod,
  }

  const windowsService = disposables.add(
    new MainWindowsService(windowsServiceHost, isFirstWindow, win.id),
  )
  const ipc = bootstrapWindowIpc(win, appServices, windowServices, windowsService)
  disposables.add(ipc.disposable)

  // Register this window with the cross-window session switcher so other windows'
  // Alt+S can list/reveal its sessions. Unregistered on `closed` (by the caller).
  appServices.sessionSwitcher.registerWindow(win.id, {
    rendererSessions: ipc.rendererSessions,
    getWorkspaceName: () => workspace.current?.name ?? '',
    focus: () => callbacks.focusWindow(win.id),
  })

  // Give the mobile gateway this window's reverse channel. Window close calls
  // unregisterWindowBridge alongside sessionSwitcher.unregisterWindow.
  appServices.mobileGateway.registerWindowBridge(
    win.id,
    ipc.rendererMobileBridge,
    () => workspace.current?.name ?? '',
  )

  // Give the trigger scheduler this window's run host. Window close calls
  // unregisterWindowHost alongside mobileGateway.unregisterWindowBridge. The
  // folder is handed over so a workspace with `.universe-editor/triggers.json`
  // gets registered for background scheduling as soon as it is opened.
  appServices.triggers.registerWindowHost(
    win.id,
    ipc.rendererTriggerRunHost,
    workspace.current?.folder ?? null,
  )
  disposables.add(
    workspace.onDidChangeWorkspace(() => {
      appServices.triggers.noteWindowWorkspace(workspace.current?.folder ?? null, win.id)
    }),
  )

  return {
    disposables,
    workspace,
    windowStorage,
    sessionChangesStore,
    rendererLifecycle: ipc.rendererLifecycle,
  }
}
