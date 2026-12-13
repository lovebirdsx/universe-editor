/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  OpenInTerminalAction — opens the OS external terminal at the workspace root
 *  (falls back to the active file's parent directory when no folder is open).
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IConfigurationService,
  IEditorGroupsService,
  IEditorService,
  IHostService,
  IInstantiationService,
  ILayoutService,
  IViewDescriptorService,
  IViewsService,
  IWorkspaceService,
  ViewContainerLocation,
  localize2,
  type ExternalTerminalKind,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { TerminalEditorInput } from '../services/editor/TerminalEditorInput.js'
import { ITerminalManagerService } from '../services/terminal/TerminalManagerService.js'
import { focusTerminalPanel, TERMINAL_VIEW_ID } from '../services/terminal/terminalPanelFocus.js'
import { partIdForViewContainerLocation } from '../services/layout/viewContainerLocation.js'

const TERMINAL_KIND_SETTING = 'terminal.external.windowsExec'
const VALID_KINDS: ReadonlySet<ExternalTerminalKind> = new Set(['wt', 'cmd', 'powershell', 'pwsh'])

function parentDirOf(fsPath: string): string | null {
  const lastSlash = Math.max(fsPath.lastIndexOf('/'), fsPath.lastIndexOf('\\'))
  if (lastSlash <= 0) return null
  return fsPath.slice(0, lastSlash)
}

export class OpenInTerminalAction extends Action2 {
  static readonly ID = 'workbench.action.terminal.openNativeConsole'
  constructor() {
    super({
      id: OpenInTerminalAction.ID,
      title: localize2('action.openInTerminal.title', 'Open in External Terminal'),
      category: localize2('command.category.terminal', 'Terminal'),
      keybinding: { primary: 'ctrl+shift+c' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const workspace = accessor.get(IWorkspaceService)
    const host = accessor.get(IHostService)
    const config = accessor.get(IConfigurationService)

    // 本机路径，不随远端工作区变化：外部终端在本机 spawn，cwd 必须是本机路径。
    let cwd: string | null = workspace.current?.folder.fsPath ?? null
    if (!cwd) {
      const groups = accessor.get(IEditorGroupsService)
      const active = groups.activeGroup.activeEditor
      if (active instanceof FileEditorInput && active.resource.scheme === 'file') {
        cwd = parentDirOf(active.resource.fsPath)
      }
    }
    if (!cwd) return

    const raw = config.get<string>(TERMINAL_KIND_SETTING)
    const kind: ExternalTerminalKind = VALID_KINDS.has(raw as ExternalTerminalKind)
      ? (raw as ExternalTerminalKind)
      : 'pwsh'

    await host.openTerminal(cwd, kind)
  }
}

/**
 * Toggle the integrated terminal panel:
 *   - hidden, or showing another panel container → show panel + switch to Terminal
 *   - already showing Terminal → hide the panel
 */
export class ToggleTerminalAction extends Action2 {
  static readonly ID = 'workbench.action.terminal.toggleTerminal'
  constructor() {
    super({
      id: ToggleTerminalAction.ID,
      title: localize2('action.toggleTerminal.title', 'Toggle Terminal'),
      category: localize2('command.category.terminal', 'Terminal'),
      f1: true,
    })
  }

  override run(accessor: ServicesAccessor): void {
    const layout = accessor.get(ILayoutService)
    const views = accessor.get(IViewsService)
    const viewDescriptors = accessor.get(IViewDescriptorService)
    // Resolve the Terminal view's runtime host: it may have been dragged out of
    // the static terminal container / Panel.
    const containerId = viewDescriptors.getViewContainerByViewId(TERMINAL_VIEW_ID)?.id
    const location =
      viewDescriptors.getViewLocationById(TERMINAL_VIEW_ID) ?? ViewContainerLocation.Panel
    const partId = partIdForViewContainerLocation(location)
    const visible = layout.getVisible(partId)
    const activeId = views.getActiveViewContainerId(location)
    if (visible && containerId !== undefined && activeId === containerId) {
      layout.setVisible(partId, false)
      return
    }
    focusTerminalPanel(layout)
  }
}

/** Open the terminal panel and spawn a fresh panel terminal. */
export class NewTerminalAction extends Action2 {
  static readonly ID = 'workbench.action.terminal.new'
  constructor() {
    super({
      id: NewTerminalAction.ID,
      title: localize2('action.newTerminal.title', 'New Terminal'),
      category: localize2('command.category.terminal', 'Terminal'),
      keybinding: [{ primary: 'ctrl+shift+`' }],
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const layout = accessor.get(ILayoutService)
    const manager = accessor.get(ITerminalManagerService)
    await manager.newTerminal({ target: 'panel' })
    focusTerminalPanel(layout)
  }
}

/** Split the active panel terminal: a sibling terminal in the same group. */
export class SplitTerminalAction extends Action2 {
  static readonly ID = 'workbench.action.terminal.split'
  constructor() {
    super({
      id: SplitTerminalAction.ID,
      title: localize2('action.splitTerminal.title', 'Split Terminal'),
      category: localize2('command.category.terminal', 'Terminal'),
      keybinding: { primary: 'ctrl+shift+5' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const layout = accessor.get(ILayoutService)
    const manager = accessor.get(ITerminalManagerService)
    await manager.splitTerminal({ target: 'panel' })
    focusTerminalPanel(layout)
  }
}

/** Focus the terminal panel (show + switch container + focus xterm). */
export class FocusTerminalPanelAction extends Action2 {
  static readonly ID = 'workbench.action.terminal.focus'
  constructor() {
    super({
      id: FocusTerminalPanelAction.ID,
      title: localize2('action.terminal.focusPanel.title', 'Focus Terminal'),
      category: localize2('command.category.terminal', 'Terminal'),
      keybinding: { primary: 'alt+`', when: '!terminalFocus' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const layout = accessor.get(ILayoutService)
    const manager = accessor.get(ITerminalManagerService)
    if (manager.panelTerminals.get().length === 0) {
      await manager.newTerminal({ target: 'panel' })
    }
    focusTerminalPanel(layout)
  }
}

/** Open a new terminal in an editor tab. */
export class OpenTerminalInEditorAction extends Action2 {
  static readonly ID = 'workbench.action.createTerminalEditor'
  constructor() {
    super({
      id: OpenTerminalInEditorAction.ID,
      title: localize2('action.terminalInEditor.title', 'Open Terminal in Editor'),
      category: localize2('command.category.terminal', 'Terminal'),
      keybinding: { primary: 'ctrl+`' },
      f1: true,
    })
  }

  override async run(accessor: ServicesAccessor): Promise<void> {
    const manager = accessor.get(ITerminalManagerService)
    const editorService = accessor.get(IEditorService)
    const inst = accessor.get(IInstantiationService)
    const id = await manager.newTerminal({ target: 'editor' })
    if (!id) return
    const info = manager.terminals.get().find((t) => t.id === id)
    if (!info) return
    const input = inst.createInstance(TerminalEditorInput, id, info.name, undefined)
    editorService.openEditor(input, { pinned: true })
  }
}
