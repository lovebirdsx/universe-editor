/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/actions/workspaceActions.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  Emitter,
  IFileDialogService,
  IHostService,
  ILifecycleService,
  INotificationService,
  IProgressService,
  IQuickInputService,
  IWindowsService,
  IWorkspaceService,
  InstantiationService,
  KeybindingsRegistry,
  LifecycleService,
  MenuId,
  MenuRegistry,
  ServiceCollection,
  Severity,
  URI,
  registerAction2,
  type IDisposable,
  type IFileDialogOptions,
  type IFileDialogService as IFileDialogServiceType,
  type IHostService as IHostServiceType,
  type IOpenWindowInfo,
  type IPickOptions,
  type IProgressOptions,
  type IProgressService as IProgressServiceType,
  type IProgressStep,
  type IQuickInputService as IQuickInputServiceType,
  type IQuickPick,
  type IQuickPickItem,
  type INotificationService as INotificationServiceType,
  type QuickPickInput,
  type IRecentWorkspace,
  type IWindowsService as IWindowsServiceType,
  type IWorkspace,
  type IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import { CancellationToken } from '@universe-editor/platform'
import {
  ClearRecentWorkspacesAction,
  CloseFolderAction,
  OpenFolderAction,
  OpenRecentAction,
  OpenWorkspaceInCurrentWindowAction,
  OpenWorkspaceInNewWindowAction,
  OpenWorkspaceInVSCodeAction,
  RemoveRecentWorkspaceAction,
} from '../workspaceActions.js'
import {
  IRemoteConnectIntentService,
  RemoteConnectIntentService,
} from '../../services/remote/RemoteConnectIntentService.js'

interface WorkspaceStub extends IWorkspaceServiceType {
  readonly openCalls: URI[]
  readonly removeCalls: URI[]
  readonly clearCalls: number
  readonly closeCalls: number
  setRecent(recent: readonly IRecentWorkspace[]): void
}

function asQuickPickItem(
  item: QuickPickInput<IQuickPickItem> | undefined,
): IQuickPickItem | undefined {
  if (!item) return undefined
  if ('type' in item && item.type === 'separator') return undefined
  return item as IQuickPickItem
}

function makeWorkspaceStub(recent: readonly IRecentWorkspace[] = []): WorkspaceStub {
  const wsEmitter = new Emitter<IWorkspace | null>()
  const recentEmitter = new Emitter<readonly IRecentWorkspace[]>()
  let currentRecent = recent
  const openCalls: URI[] = []
  const removeCalls: URI[] = []
  let clearCalls = 0
  let closeCalls = 0
  return {
    _serviceBrand: undefined,
    get current() {
      return null
    },
    onDidChangeWorkspace: wsEmitter.event,
    get recent() {
      return currentRecent
    },
    onDidChangeRecent: recentEmitter.event,
    openCalls,
    removeCalls,
    get clearCalls() {
      return clearCalls
    },
    get closeCalls() {
      return closeCalls
    },
    setRecent(next) {
      currentRecent = next
      recentEmitter.fire(next)
    },
    async openFolder(folder?: URI) {
      if (folder) openCalls.push(folder)
      else openCalls.push(URI.parse('cmd:dialog'))
    },
    async closeFolder() {
      closeCalls++
    },
    async clearRecent() {
      clearCalls++
      currentRecent = []
      recentEmitter.fire([])
    },
    async removeRecent(folder: URI) {
      removeCalls.push(folder)
    },
  } as WorkspaceStub
}

interface QuickInputStubConfig {
  pickResult?: IQuickPickItem | undefined
  /** Simulate the user holding Ctrl when accepting. */
  ctrl?: boolean
  /** Simulate triggering remove on the item at this index before accepting. */
  removeIndex?: number
}

function makeQuickInputStub(cfg: QuickInputStubConfig = {}): IQuickInputServiceType & {
  pickCalls: QuickPickInput<IQuickPickItem>[][]
} {
  const pickCalls: QuickPickInput<IQuickPickItem>[][] = []
  return {
    _serviceBrand: undefined,
    pickCalls,
    createQuickPick<T extends IQuickPickItem>(): IQuickPick<T> {
      throw new Error('not used in these tests')
    },
    async pick<T extends IQuickPickItem>(
      items: readonly QuickPickInput<T>[],
      options?: IPickOptions,
    ): Promise<T | undefined> {
      pickCalls.push([...items])
      if (cfg.removeIndex !== undefined) {
        const target = asQuickPickItem(items[cfg.removeIndex])
        if (target) options?.onItemRemove?.(target)
      }
      if (cfg.ctrl && options?.keyMods) options.keyMods.ctrl = true
      return cfg.pickResult as T | undefined
    },
    async input() {
      return undefined
    },
  } as IQuickInputServiceType & { pickCalls: QuickPickInput<IQuickPickItem>[][] }
}

interface WindowsStub extends IWindowsServiceType {
  readonly openWindowCalls: (URI | undefined)[]
}

function makeWindowsStub(open: readonly IOpenWindowInfo[] = []): WindowsStub {
  const emitter = new Emitter<void>()
  const openWindowCalls: (URI | undefined)[] = []
  return {
    _serviceBrand: undefined,
    onDidChangeWindows: emitter.event,
    openWindowCalls,
    async getWindows() {
      return open
    },
    async isCurrentWindowFirst() {
      return true
    },
    async getCurrentWindowId() {
      return 1
    },
    async getFocusedWindowId() {
      return 1
    },
    onDidChangeFocusedWindow: () => ({ dispose: () => {} }),
    async getLastRenderCrash() {
      return null
    },
    async focusWindow() {},
    async openWindow(folder?: URI) {
      openWindowCalls.push(folder)
    },
    async reportShutdownPromptShown() {},
    async quit() {},
  } as WindowsStub
}

function makeProgressStub(): IProgressServiceType {
  return {
    _serviceBrand: undefined,
    async withProgress<R>(
      _options: IProgressOptions,
      task: (
        progress: { report(value: IProgressStep): void },
        token: CancellationToken,
      ) => Promise<R>,
    ): Promise<R> {
      return task({ report() {} }, CancellationToken.None)
    },
  }
}

interface FileDialogStub extends IFileDialogServiceType {
  readonly openCalls: IFileDialogOptions[]
}

function makeFileDialogStub(result?: URI): FileDialogStub {
  const openCalls: IFileDialogOptions[] = []
  return {
    _serviceBrand: undefined,
    openCalls,
    async showOpenDialog(opts: IFileDialogOptions) {
      openCalls.push(opts)
      return result === undefined ? undefined : [result]
    },
    async showSaveDialog() {
      return undefined
    },
  } as FileDialogStub
}

function runCommand(
  id: string,
  workspace: IWorkspaceServiceType,
  quickInput?: IQuickInputServiceType,
  windows: IWindowsServiceType = makeWindowsStub(),
  fileDialog: IFileDialogServiceType = makeFileDialogStub(),
): Promise<unknown> {
  const services = new ServiceCollection()
  services.set(IWorkspaceService, workspace)
  services.set(IProgressService, makeProgressStub())
  services.set(IRemoteConnectIntentService, new RemoteConnectIntentService())
  services.set(IWindowsService, windows)
  services.set(IFileDialogService, fileDialog)
  services.set(ILifecycleService, new LifecycleService())
  if (quickInput) services.set(IQuickInputService, quickInput)
  const inst = new InstantiationService(services)
  return new Promise((resolve) => {
    inst.invokeFunction(async (accessor) => {
      const cmd = CommandsRegistry.getCommand(id)!
      resolve(await cmd.handler(accessor))
    })
  })
}

describe('workspaceActions', () => {
  const disposables: IDisposable[] = []
  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
  })

  it('OpenFolder registers with chord, File menu, and command palette', () => {
    disposables.push(registerAction2(OpenFolderAction))
    expect(CommandsRegistry.getCommand(OpenFolderAction.ID)).toBeDefined()
    // chord resolves through the two-stroke path
    const first = KeybindingsRegistry.resolveKeystroke('ctrl+k')
    expect(first.kind).toBe('enter-chord')
    const second = KeybindingsRegistry.resolveKeystroke('ctrl+o', undefined, ['ctrl+k'])
    expect(second).toMatchObject({ kind: 'execute', command: OpenFolderAction.ID })
    expect(
      MenuRegistry.getMenuItems(MenuId.MenubarFileMenu).some(
        (i) => 'command' in i && i.command === OpenFolderAction.ID,
      ),
    ).toBe(true)
    expect(
      MenuRegistry.getMenuItems(MenuId.CommandPalette).some(
        (i) => 'command' in i && i.command === OpenFolderAction.ID,
      ),
    ).toBe(true)
  })

  it('OpenFolder.run shows the file dialog then opens the picked folder', async () => {
    disposables.push(registerAction2(OpenFolderAction))
    const ws = makeWorkspaceStub()
    const picked = URI.file('/tmp/picked')
    const fileDialog = makeFileDialogStub(picked)
    await runCommand(OpenFolderAction.ID, ws, undefined, makeWindowsStub(), fileDialog)
    expect(fileDialog.openCalls).toHaveLength(1)
    expect(fileDialog.openCalls[0]?.canSelectFolders).toBe(true)
    expect(ws.openCalls).toHaveLength(1)
    expect(ws.openCalls[0]?.toString()).toBe(picked.toString())
  })

  it('OpenFolder.run does nothing when the dialog is cancelled', async () => {
    disposables.push(registerAction2(OpenFolderAction))
    const ws = makeWorkspaceStub()
    await runCommand(OpenFolderAction.ID, ws, undefined, makeWindowsStub(), makeFileDialogStub())
    expect(ws.openCalls).toHaveLength(0)
  })

  it('CloseFolder.run delegates to IWorkspaceService.closeFolder()', async () => {
    disposables.push(registerAction2(CloseFolderAction))
    const ws = makeWorkspaceStub()
    await runCommand(CloseFolderAction.ID, ws)
    expect(ws.closeCalls).toBe(1)
  })

  it('OpenRecent.run shows a QuickPick from the recent list and opens the choice', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const folderA = URI.file('/tmp/a')
    const folderB = URI.file('/tmp/b')
    const ws = makeWorkspaceStub([
      { folder: folderA, name: 'a', lastOpened: 2 },
      { folder: folderB, name: 'b', lastOpened: 1 },
    ])
    const qi = makeQuickInputStub({
      pickResult: { id: 'recent.1', label: 'b', index: 1 } as IQuickPickItem,
    })
    await runCommand(OpenRecentAction.ID, ws, qi)
    expect(qi.pickCalls).toHaveLength(1)
    expect(qi.pickCalls[0]).toHaveLength(2)
    expect(ws.openCalls).toHaveLength(1)
    expect(ws.openCalls[0]?.toString()).toBe(folderB.toString())
  })

  it('OpenRecent.run marks entries already open in a window', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const folderA = URI.file('/tmp/a')
    const folderB = URI.file('/tmp/b')
    const ws = makeWorkspaceStub([
      { folder: folderA, name: 'a', lastOpened: 2 },
      { folder: folderB, name: 'b', lastOpened: 1 },
    ])
    const qi = makeQuickInputStub({})
    const windows = makeWindowsStub([{ id: 1, folder: folderA.toJSON(), name: 'a' }])
    await runCommand(OpenRecentAction.ID, ws, qi, windows)
    const items = qi.pickCalls[0]!
    expect(asQuickPickItem(items[0])?.iconId).toBe('check')
    expect(asQuickPickItem(items[1])?.iconId).toBeUndefined()
  })

  it('OpenRecent.run prepends the remote marker to remote recent entries', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const remoteFolder = URI.from({ scheme: 'remote-ssh', authority: 'e2e-local', path: '/tmp/a' })
    const localFolder = URI.file('/tmp/b')
    const ws = makeWorkspaceStub([
      { folder: remoteFolder, name: 'a', lastOpened: 2 },
      { folder: localFolder, name: 'b', lastOpened: 1 },
    ])
    const qi = makeQuickInputStub({})
    await runCommand(OpenRecentAction.ID, ws, qi)
    const items = qi.pickCalls[0]!
    expect(asQuickPickItem(items[0])?.label).toBe('⇄ a')
    expect(asQuickPickItem(items[1])?.label).toBe('b')
  })

  it('OpenRecent.run with Ctrl held opens the choice in a new window', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const folderA = URI.file('/tmp/a')
    const ws = makeWorkspaceStub([{ folder: folderA, name: 'a', lastOpened: 1 }])
    const qi = makeQuickInputStub({
      pickResult: { id: 'recent.0', label: 'a', index: 0 } as IQuickPickItem,
      ctrl: true,
    })
    const windows = makeWindowsStub()
    await runCommand(OpenRecentAction.ID, ws, qi, windows)
    expect(windows.openWindowCalls).toHaveLength(1)
    expect(windows.openWindowCalls[0]?.toString()).toBe(folderA.toString())
    // Same-window openFolder must NOT have been called.
    expect(ws.openCalls).toHaveLength(0)
  })

  it('OpenRecent.run keys items by folder, not by row index', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const folderA = URI.file('/tmp/a')
    const folderB = URI.file('/tmp/b')
    const ws = makeWorkspaceStub([
      { folder: folderA, name: 'a', lastOpened: 2 },
      { folder: folderB, name: 'b', lastOpened: 1 },
    ])
    const qi = makeQuickInputStub({})
    await runCommand(OpenRecentAction.ID, ws, qi)
    const pickItems = qi.pickCalls[0] as unknown as readonly {
      readonly id: string
      readonly index: number
    }[]
    // The panel hides a removed row by id, so an index-shaped id would hide
    // whichever entry moved into that slot.
    expect(pickItems[0]?.id).toBe(`recent.${folderA.toString()}`)
    expect(pickItems[1]?.id).toBe(`recent.${folderB.toString()}`)
    // The row still carries its positional payload: accept and remove read it.
    expect(pickItems[1]?.index).toBe(1)
  })

  it('OpenRecent.run remove affordance delegates to removeRecent', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const folderA = URI.file('/tmp/a')
    const folderB = URI.file('/tmp/b')
    const ws = makeWorkspaceStub([
      { folder: folderA, name: 'a', lastOpened: 2 },
      { folder: folderB, name: 'b', lastOpened: 1 },
    ])
    // Remove the second entry, then cancel (no pickResult).
    const qi = makeQuickInputStub({ removeIndex: 1 })
    await runCommand(OpenRecentAction.ID, ws, qi)
    expect(ws.removeCalls).toHaveLength(1)
    expect(ws.removeCalls[0]?.toString()).toBe(folderB.toString())
    expect(ws.openCalls).toHaveLength(0)
  })

  it('OpenRecent.run with empty recent list is a no-op', async () => {
    disposables.push(registerAction2(OpenRecentAction))
    const ws = makeWorkspaceStub([])
    const qi = makeQuickInputStub({})
    await runCommand(OpenRecentAction.ID, ws, qi)
    expect(qi.pickCalls).toHaveLength(0)
    expect(ws.openCalls).toHaveLength(0)
  })

  it('ClearRecent.run delegates to IWorkspaceService.clearRecent()', async () => {
    disposables.push(registerAction2(ClearRecentWorkspacesAction))
    const ws = makeWorkspaceStub([{ folder: URI.file('/tmp/x'), name: 'x', lastOpened: 1 }])
    await runCommand(ClearRecentWorkspacesAction.ID, ws)
    expect(ws.clearCalls).toBe(1)
  })

  it('RemoveRecent.run removes the folder parsed from the URI-string argument', async () => {
    disposables.push(registerAction2(RemoveRecentWorkspaceAction))
    const folder = URI.parse('remote-ssh://alice@host/home/u/proj')
    const ws = makeWorkspaceStub([{ folder, name: 'proj', lastOpened: 1 }])
    const services = new ServiceCollection()
    services.set(IWorkspaceService, ws)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      const cmd = CommandsRegistry.getCommand(RemoveRecentWorkspaceAction.ID)!
      await cmd.handler(accessor, folder.toString())
    })
    expect(ws.removeCalls).toHaveLength(1)
    expect(ws.removeCalls[0]?.toString()).toBe(folder.toString())
  })

  it('RemoveRecent.run is a no-op without a folder argument or with a blank one', async () => {
    disposables.push(registerAction2(RemoveRecentWorkspaceAction))
    const ws = makeWorkspaceStub([{ folder: URI.file('/tmp/x'), name: 'x', lastOpened: 1 }])
    const services = new ServiceCollection()
    services.set(IWorkspaceService, ws)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      const cmd = CommandsRegistry.getCommand(RemoveRecentWorkspaceAction.ID)!
      await cmd.handler(accessor, undefined)
      await cmd.handler(accessor, '   ')
    })
    expect(ws.removeCalls).toHaveLength(0)
  })

  it('OpenWorkspaceInCurrentWindow.run opens the parsed folder in this window', async () => {
    disposables.push(registerAction2(OpenWorkspaceInCurrentWindowAction))
    const folder = URI.parse('remote-ssh://alice@host/home/u/proj')
    const ws = makeWorkspaceStub([{ folder, name: 'proj', lastOpened: 1 }])
    const windows = makeWindowsStub()
    const services = new ServiceCollection()
    services.set(IWorkspaceService, ws)
    services.set(IProgressService, makeProgressStub())
    services.set(IRemoteConnectIntentService, new RemoteConnectIntentService())
    services.set(IWindowsService, windows)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      const cmd = CommandsRegistry.getCommand(OpenWorkspaceInCurrentWindowAction.ID)!
      await cmd.handler(accessor, folder.toString())
    })
    expect(ws.openCalls).toHaveLength(1)
    expect(ws.openCalls[0]?.toString()).toBe(folder.toString())
    expect(windows.openWindowCalls).toHaveLength(0)
  })

  it('OpenWorkspaceInNewWindow.run delegates to windowsService.openWindow', async () => {
    disposables.push(registerAction2(OpenWorkspaceInNewWindowAction))
    const folder = URI.parse('remote-ssh://alice@host/home/u/proj')
    const ws = makeWorkspaceStub([{ folder, name: 'proj', lastOpened: 1 }])
    const windows = makeWindowsStub()
    const services = new ServiceCollection()
    services.set(IWorkspaceService, ws)
    services.set(IWindowsService, windows)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      const cmd = CommandsRegistry.getCommand(OpenWorkspaceInNewWindowAction.ID)!
      await cmd.handler(accessor, folder.toString())
    })
    expect(windows.openWindowCalls).toHaveLength(1)
    expect(windows.openWindowCalls[0]?.toString()).toBe(folder.toString())
    expect(ws.openCalls).toHaveLength(0)
  })

  it('OpenWorkspaceIn*Window.run is a no-op without a folder argument or with a blank one', async () => {
    disposables.push(registerAction2(OpenWorkspaceInCurrentWindowAction))
    disposables.push(registerAction2(OpenWorkspaceInNewWindowAction))
    const ws = makeWorkspaceStub([{ folder: URI.file('/tmp/x'), name: 'x', lastOpened: 1 }])
    const windows = makeWindowsStub()
    const services = new ServiceCollection()
    services.set(IWorkspaceService, ws)
    services.set(IProgressService, makeProgressStub())
    services.set(IRemoteConnectIntentService, new RemoteConnectIntentService())
    services.set(IWindowsService, windows)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      const current = CommandsRegistry.getCommand(OpenWorkspaceInCurrentWindowAction.ID)!
      const next = CommandsRegistry.getCommand(OpenWorkspaceInNewWindowAction.ID)!
      await current.handler(accessor, undefined)
      await current.handler(accessor, '   ')
      await next.handler(accessor, undefined)
      await next.handler(accessor, '   ')
    })
    expect(ws.openCalls).toHaveLength(0)
    expect(windows.openWindowCalls).toHaveLength(0)
  })

  it('OpenWorkspaceIn*Window are hidden from the command palette', () => {
    disposables.push(registerAction2(OpenWorkspaceInCurrentWindowAction))
    disposables.push(registerAction2(OpenWorkspaceInNewWindowAction))
    const paletteIds = MenuRegistry.getMenuItems(MenuId.CommandPalette)
      .filter((i): i is { command: string } => 'command' in i)
      .map((i) => i.command)
    expect(paletteIds).not.toContain(OpenWorkspaceInCurrentWindowAction.ID)
    expect(paletteIds).not.toContain(OpenWorkspaceInNewWindowAction.ID)
  })
})

// Spy on console to silence expected logs (none here, but defensive).
vi.spyOn(console, 'warn').mockImplementation(() => {})

class VscodeHost {
  declare readonly _serviceBrand: undefined
  readonly calls: Array<[string, string | undefined]> = []
  async openInVSCode(fsPath: string, remoteAuthority?: string): Promise<string> {
    this.calls.push([fsPath, remoteAuthority])
    return ''
  }
}

class VscodeNotification {
  declare readonly _serviceBrand: undefined
  readonly notified: Array<{ severity: Severity; message: string }> = []
  notify(opts: { severity: Severity; message: string }): void {
    this.notified.push(opts)
  }
}

function makeVscodeWorkspace(folder: URI | null): IWorkspaceServiceType {
  return {
    _serviceBrand: undefined,
    current: folder ? { folder, name: 'ws' } : null,
  } as unknown as IWorkspaceServiceType
}

async function runVscode(folder: URI | null, host: VscodeHost, notification: VscodeNotification) {
  const services = new ServiceCollection()
  services.set(IWorkspaceService, makeVscodeWorkspace(folder))
  services.set(IHostService, host as unknown as IHostServiceType)
  services.set(INotificationService, notification as unknown as INotificationServiceType)
  const inst = new InstantiationService(services)
  await inst.invokeFunction(async (accessor) => {
    const cmd = CommandsRegistry.getCommand(OpenWorkspaceInVSCodeAction.ID)!
    await cmd.handler(accessor)
  })
}

describe('OpenWorkspaceInVSCodeAction', () => {
  const disposables: Array<{ dispose(): void }> = []
  beforeEach(() => {
    disposables.push(registerAction2(OpenWorkspaceInVSCodeAction))
  })
  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
  })

  it('opens a local workspace with its fs path', async () => {
    const folder = URI.file('/ws')
    const host = new VscodeHost()
    await runVscode(folder, host, new VscodeNotification())
    expect(host.calls).toEqual([[folder.fsPath, undefined]])
  })

  it('opens a WSL remote workspace via --remote with its POSIX path', async () => {
    const folder = URI.parse('remote-ssh://wsl+ubuntu-24.04/home/u/proj')
    const host = new VscodeHost()
    await runVscode(folder, host, new VscodeNotification())
    expect(host.calls).toEqual([['/home/u/proj', 'wsl+ubuntu-24.04']])
  })

  it('notifies for a non-WSL remote workspace without invoking code', async () => {
    const folder = URI.parse('remote-ssh://alice@host/home/u/proj')
    const host = new VscodeHost()
    const notification = new VscodeNotification()
    await runVscode(folder, host, notification)
    expect(host.calls).toHaveLength(0)
    expect(notification.notified).toHaveLength(1)
    expect(notification.notified[0]?.severity).toBe(Severity.Info)
  })

  it('does nothing without an open workspace', async () => {
    const host = new VscodeHost()
    const notification = new VscodeNotification()
    await runVscode(null, host, notification)
    expect(host.calls).toHaveLength(0)
    expect(notification.notified).toHaveLength(0)
  })
})
