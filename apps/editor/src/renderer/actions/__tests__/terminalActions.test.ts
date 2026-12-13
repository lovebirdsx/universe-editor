/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Terminal commands must focus the panel through LayoutService.focusView: the
 *  manager's DOM-only focus() leaves native keyboard focus behind when the
 *  command runs in an auxiliary window.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  ILayoutService,
  InstantiationService,
  IViewDescriptorService,
  IViewsService,
  PartId,
  ServiceCollection,
  ViewContainerLocation,
  registerAction2,
  type IDisposable,
} from '@universe-editor/platform'
import {
  FocusTerminalPanelAction,
  NewTerminalAction,
  SplitTerminalAction,
  ToggleTerminalAction,
} from '../terminalActions.js'
import { ITerminalManagerService } from '../../services/terminal/TerminalManagerService.js'
import { TERMINAL_VIEW_ID } from '../../services/terminal/terminalPanelFocus.js'

const disposables: IDisposable[] = []
afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.dispose()
})

interface Harness {
  readonly layout: {
    getVisible: ReturnType<typeof vi.fn>
    setVisible: ReturnType<typeof vi.fn>
    toggleVisible: ReturnType<typeof vi.fn>
    focusView: ReturnType<typeof vi.fn>
  }
  readonly manager: {
    newTerminal: ReturnType<typeof vi.fn>
    splitTerminal: ReturnType<typeof vi.fn>
    focus: ReturnType<typeof vi.fn>
  }
  run(action: { ID: string }): Promise<void>
}

function harness(
  options: {
    hasTerminal?: boolean
    panelVisible?: boolean
    activeContainer?: string
    terminalContainer?: string
    terminalLocation?: ViewContainerLocation
  } = {},
): Harness {
  const hasTerminal = options.hasTerminal ?? true
  const layout = {
    getVisible: vi.fn().mockReturnValue(options.panelVisible ?? false),
    setVisible: vi.fn(),
    toggleVisible: vi.fn(),
    focusView: vi.fn().mockResolvedValue(true),
  }
  const views = {
    getActiveViewContainerId: vi.fn().mockReturnValue(options.activeContainer),
  }
  const viewDescriptors = {
    getViewContainerByViewId: vi.fn(() => ({
      id: options.terminalContainer ?? 'workbench.view.terminal',
    })),
    getViewLocationById: vi.fn(() => options.terminalLocation ?? ViewContainerLocation.Panel),
  }
  const manager = {
    panelTerminals: {
      get: () => (hasTerminal ? [{ id: 't-existing' }] : []),
    },
    newTerminal: vi.fn().mockResolvedValue('t-new'),
    splitTerminal: vi.fn().mockResolvedValue('t-split'),
    focus: vi.fn(),
  }
  const services = new ServiceCollection()
  services.set(ILayoutService, { _serviceBrand: undefined, ...layout } as never)
  services.set(IViewsService, { _serviceBrand: undefined, ...views } as never)
  services.set(IViewDescriptorService, { _serviceBrand: undefined, ...viewDescriptors } as never)
  services.set(ITerminalManagerService, { _serviceBrand: undefined, ...manager } as never)
  const instantiation = new InstantiationService(services)
  return {
    layout,
    manager,
    async run(action) {
      const registration = registerAction2(action as never)
      disposables.push(registration)
      await instantiation.invokeFunction((accessor) => {
        const command = CommandsRegistry.getCommand(action.ID)
        expect(command).toBeDefined()
        return command!.handler(accessor)
      })
    },
  }
}

describe('terminal focus commands', () => {
  it('focuses the terminal view through the layout service', async () => {
    const { layout, manager, run } = harness()
    await run(FocusTerminalPanelAction)
    expect(manager.newTerminal).not.toHaveBeenCalled()
    expect(manager.focus).not.toHaveBeenCalled()
    expect(layout.focusView).toHaveBeenCalledWith(TERMINAL_VIEW_ID, { source: 'command' })
  })

  it('spawns a panel terminal before focusing when none exists', async () => {
    const { layout, manager, run } = harness({ hasTerminal: false })
    await run(FocusTerminalPanelAction)
    expect(manager.newTerminal).toHaveBeenCalledWith({ target: 'panel' })
    expect(manager.focus).not.toHaveBeenCalled()
    expect(manager.newTerminal.mock.invocationCallOrder[0]).toBeLessThan(
      layout.focusView.mock.invocationCallOrder[0]!,
    )
  })

  it('focuses the panel after splitting a terminal', async () => {
    const { layout, manager, run } = harness()
    await run(SplitTerminalAction)
    expect(manager.splitTerminal).toHaveBeenCalledWith({ target: 'panel' })
    expect(manager.focus).not.toHaveBeenCalled()
    expect(layout.focusView).toHaveBeenCalledWith(TERMINAL_VIEW_ID, { source: 'command' })
  })

  it('reveals and focuses the panel for a new terminal', async () => {
    const { layout, manager, run } = harness()
    await run(NewTerminalAction)
    expect(manager.newTerminal).toHaveBeenCalledWith({ target: 'panel' })
    expect(layout.focusView).toHaveBeenCalledWith(TERMINAL_VIEW_ID, { source: 'command' })
  })

  it('shows and focuses the panel when toggling it from hidden', async () => {
    const { layout, run } = harness({ panelVisible: false })
    await run(ToggleTerminalAction)
    expect(layout.toggleVisible).not.toHaveBeenCalled()
    expect(layout.focusView).toHaveBeenCalledWith(TERMINAL_VIEW_ID, { source: 'command' })
  })

  it('hides the panel without moving focus when it already shows the terminal', async () => {
    const { layout, run } = harness({
      panelVisible: true,
      activeContainer: 'workbench.view.terminal',
    })
    await run(ToggleTerminalAction)
    expect(layout.setVisible).toHaveBeenCalledWith(PartId.Panel, false)
    expect(layout.focusView).not.toHaveBeenCalled()
  })

  it('hides the part that actually hosts the terminal after it was moved', async () => {
    const movedContainer = 'workbench.view.generated.secondarySidebar.1'
    const { layout, run } = harness({
      panelVisible: true,
      activeContainer: movedContainer,
      terminalContainer: movedContainer,
      terminalLocation: ViewContainerLocation.SecondarySideBar,
    })
    await run(ToggleTerminalAction)
    expect(layout.setVisible).toHaveBeenCalledWith(PartId.SecondarySideBar, false)
    expect(layout.focusView).not.toHaveBeenCalled()
  })

  it('focuses the terminal container when the visible panel shows something else', async () => {
    const { layout, run } = harness({
      panelVisible: true,
      activeContainer: 'workbench.view.output',
    })
    await run(ToggleTerminalAction)
    expect(layout.toggleVisible).not.toHaveBeenCalled()
    expect(layout.focusView).toHaveBeenCalledWith(TERMINAL_VIEW_ID, { source: 'command' })
  })
})
