/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Keyboard navigation for the Perforce Graph editor, mirroring the Git Graph
 *  behaviour: arrows / Home / End / PageUp / PageDown move the selection through
 *  the same entry point as mouse clicks, and Ctrl+Enter opens the selected
 *  change's context menu directly (a changelist row has exactly one menu
 *  target). The menu is keyboard-operable (arrows move, Enter runs, Escape
 *  closes).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import {
  Event,
  ICommandService,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  observableValue,
} from '@universe-editor/platform'
import {
  PerforceGraphCommands,
  type P4GraphChangeDetailsDto,
  type P4GraphLoadResult,
  type P4GraphRepoDto,
} from '@universe-editor/extensions-common'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { perforceGraphViewState } from '../../../services/perforceGraph/perforceGraphViewState.js'
import { scmViewState } from '../../scm/scmViewState.js'
import { _clearGraphPayloadCacheForTests } from '../../scm/commitChanges/graphPayloadCache.js'
import { ServicesContext } from '../../useService.js'
import {
  FocusCommitChangesAction,
  ShowCommitChangesAction,
} from '../../../actions/commitChangesActions.js'
import { SendContextToAgentChatAction } from '../../../actions/agentContextActions.js'
import { __resetVimSurfacesForTests, getActiveVimSurface } from '@universe-editor/workbench-ui'
import { PerforceGraphEditor } from '../PerforceGraphEditor.js'

const REPO: P4GraphRepoDto = { root: 'C:/ws/main', name: 'alice-ws' }

function makeResult(pendingCount = 0): P4GraphLoadResult {
  return {
    changes: [
      {
        id: '4521',
        parents: ['4519'],
        author: 'alice',
        client: 'alice-ws',
        date: 1,
        message: 'Fix widget',
        body: 'Fix widget',
      },
      {
        id: '4519',
        parents: ['4500'],
        author: 'bob',
        client: 'bob-ws',
        date: 1,
        message: 'Middle',
        body: 'Middle',
      },
      {
        id: '4500',
        parents: [],
        author: 'carol',
        client: 'carol-ws',
        date: 1,
        message: 'Initial',
        body: 'Initial',
      },
    ],
    head: '4521',
    headClient: 'alice-ws',
    moreAvailable: false,
    pendingCount,
  }
}

function makeDetails(): P4GraphChangeDetailsDto {
  return {
    id: '4521',
    author: 'alice',
    client: 'alice-ws',
    date: 1,
    body: 'Fix widget',
    files: [
      {
        status: 'M',
        path: 'depot/main/a.txt',
        oldPath: null,
        depotFile: '//depot/main/a.txt',
        rev: '3',
        localPath: 'C:/ws/main/a.txt',
      },
    ],
  }
}

function renderEditor(pendingCount = 0) {
  const executeCommand = vi.fn(async (id: string) => {
    switch (id) {
      case PerforceGraphCommands.getChanges:
        return makeResult(pendingCount)
      case PerforceGraphCommands.getRepos:
        return [REPO]
      case PerforceGraphCommands.getChangeDetails:
        return makeDetails()
      default:
        return undefined
    }
  })
  const openViewContainer = vi.fn()
  const openViewContainerForView = vi.fn(() => 'workbench.view.scm')
  const setViewCollapsed = vi.fn()
  const services = new ServiceCollection()
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
    onWillExecuteCommand: Event.None,
    onDidExecuteCommand: Event.None,
  } as unknown as ICommandService)
  services.set(IScmService, {
    _serviceBrand: undefined,
    sourceControls: observableValue('test.sourceControls', []),
    changeInputBoxValue: vi.fn(),
    setExtHost: vi.fn(),
    resetSourceControls: vi.fn(),
  } as unknown as IScmService)
  services.set(IStorageService, {
    _serviceBrand: undefined,
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
  } as unknown as IStorageService)
  services.set(IViewsService, {
    _serviceBrand: undefined,
    openViewContainer,
    openViewContainerForView,
  } as unknown as IViewsService)
  services.set(IViewDescriptorService, {
    _serviceBrand: undefined,
    setViewCollapsed,
  } as unknown as IViewDescriptorService)
  const utils = render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <PerforceGraphEditor input={{} as never} />
    </ServicesContext.Provider>,
  )
  return { executeCommand, openViewContainer, openViewContainerForView, setViewCollapsed, ...utils }
}

async function flush(): Promise<void> {
  // Several macro rounds: the storage-read → restore-decision →
  // default-selection → payload-fetch chain schedules one React render per step, and each
  // render is flushed on its own macrotask.
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

function resetViewState(): void {
  perforceGraphViewState.result = null
  perforceGraphViewState.selection = []
  perforceGraphViewState.repos = []
  perforceGraphViewState.selectedRepo = null
  perforceGraphViewState.wholeRepo = false
  perforceGraphViewState.searchQuery = ''
}

beforeEach(() => {
  resetViewState()
})

afterEach(() => {
  resetViewState()
  __resetVimSurfacesForTests()
  scmViewState.setSelectedRepo(undefined)
  _clearGraphPayloadCacheForTests()
  vi.clearAllMocks()
})

function scrollBody(container: HTMLElement): HTMLElement {
  return container.querySelector('[data-testid="perforceGraph-scrollBody"]')!
}

function bridgeCalls(executeCommand: ReturnType<typeof vi.fn>): unknown[][] {
  return executeCommand.mock.calls.filter((c) => c[0] === ShowCommitChangesAction.ID)
}

function openMenu(): HTMLElement | null {
  return document.querySelector('[role="menu"]')
}

function menuLabels(): string[] {
  return [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
}

describe('PerforceGraphEditor keyboard navigation', () => {
  it('selects the first change on open and drives the Commit Changes bridge', async () => {
    const { executeCommand } = renderEditor()
    await flush()

    // No arrow key needed: the first changelist is selected right after the load.
    expect(perforceGraphViewState.selection).toEqual(['4521'])
    expect(bridgeCalls(executeCommand)).toHaveLength(1)
  })

  it('mirrors list focus into data-focused, which drives the inactive fill', async () => {
    const { container } = renderEditor()
    await flush()

    const body = scrollBody(container)
    expect(body.getAttribute('data-focused')).toBe('false')
    fireEvent.focus(body)
    expect(body.getAttribute('data-focused')).toBe('true')
    fireEvent.blur(body)
    expect(body.getAttribute('data-focused')).toBe('false')
  })

  it('registers a stable Vim list surface for the row list', async () => {
    const { container } = renderEditor()
    await flush()

    act(() => scrollBody(container).focus())
    expect(getActiveVimSurface(document)?.surfaceKey).toBe('list:perforce-graph')
  })

  it('marks the selected row with role/aria-selected for the keyboard tooltip poller', async () => {
    const { container } = renderEditor()
    await flush()

    const selectedRow = container.querySelector('[data-id="4521"]')!
    expect(selectedRow.getAttribute('role')).toBe('option')
    expect(selectedRow.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-id="4519"]')!.getAttribute('aria-selected')).toBe('false')
  })

  it('ArrowDown/ArrowUp move the selection and drive the Commit Changes bridge', async () => {
    const { container, executeCommand } = renderEditor()
    await flush()

    const body = scrollBody(container)
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4519'])

    fireEvent.keyDown(body, { key: 'ArrowUp' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4521'])
    // Default selection + 2 moves all go through the bridge.
    expect(bridgeCalls(executeCommand)).toHaveLength(3)
  })

  it('Home/End jump to the first/last loaded row', async () => {
    const { container } = renderEditor()
    await flush()

    const body = scrollBody(container)
    fireEvent.keyDown(body, { key: 'End' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4500'])

    fireEvent.keyDown(body, { key: 'Home' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4521'])
  })

  it('PageDown/PageUp move by the visible row count', async () => {
    const { container } = renderEditor()
    await flush()

    const body = scrollBody(container)
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 48 })
    fireEvent.keyDown(body, { key: 'PageDown' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4500'])

    fireEvent.keyDown(body, { key: 'PageUp' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4521'])
  })

  it('the pending node is skipped: the first change is selected on open', async () => {
    const { container, executeCommand } = renderEditor(2)
    await flush()

    expect(perforceGraphViewState.selection).toEqual(['4521'])
    expect(bridgeCalls(executeCommand)).toHaveLength(1)

    const body = scrollBody(container)
    fireEvent.keyDown(body, { key: 'ArrowDown' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['4519'])
  })

  it('does not swallow plain character keys', async () => {
    const { container } = renderEditor()
    await flush()

    const notPrevented = fireEvent.keyDown(scrollBody(container), { key: 'x' })
    expect(notPrevented).toBe(true)
    expect(perforceGraphViewState.selection).toEqual(['4521'])
  })
})

describe('PerforceGraphEditor menu keyboard operation', () => {
  // Driven through document.activeElement like a real browser: a keypress lands
  // on whatever holds focus, so a broken raise path is directly observable.
  function pressKey(key: string, init: { ctrlKey?: boolean; shiftKey?: boolean } = {}): void {
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init })
  }

  function activeLabel(): string | undefined {
    return document.querySelector('[role="menuitem"][data-active]')?.textContent ?? undefined
  }

  it.each([
    ['ContextMenu key', 'ContextMenu', {}],
    ['Shift+F10', 'F10', { shiftKey: true }],
    ['Ctrl+Enter', 'Enter', { ctrlKey: true }],
  ])('%s opens the menu with the first row highlighted', async (_name, key, init) => {
    const { container } = renderEditor()
    await flush()

    scrollBody(container).focus()
    // The first changelist is already selected on open.
    expect(perforceGraphViewState.selection).toEqual(['4521'])

    pressKey(key, init)
    await flush()

    expect(openMenu()).not.toBeNull()
    expect(activeLabel()).toBe('Copy changelist number')
  })

  it('the graph keeps DOM focus; arrows operate the menu, not the graph', async () => {
    const { container } = renderEditor()
    await flush()

    const body = scrollBody(container)
    body.focus()
    pressKey('ContextMenu')
    await flush()

    expect(openMenu()).not.toBeNull()
    // Virtual focus: the menu drives the keyboard while the graph keeps its own
    // focus ring and selection.
    expect(document.activeElement).toBe(body)

    fireEvent.keyDown(window, { key: 'ArrowDown' })
    expect(activeLabel()).toBe('Copy commit message')
    expect(perforceGraphViewState.selection).toEqual(['4521'])
  })
})

describe('PerforceGraphEditor Enter focuses Commit Changes', () => {
  it('plain Enter on the selected row runs the focus command without opening the menu', async () => {
    const { container, executeCommand } = renderEditor()
    await flush()

    // The first changelist is already selected on open — Enter acts on it directly.
    fireEvent.keyDown(scrollBody(container), { key: 'Enter' })
    await flush()

    expect(executeCommand).toHaveBeenCalledWith(FocusCommitChangesAction.ID)
    expect(openMenu()).toBeNull()
  })

  it('Enter with no selection bubbles up untouched', async () => {
    const { container, executeCommand } = renderEditor()
    await flush()

    // Clicking the selected row again deselects it.
    fireEvent.click(container.querySelector('[data-id="4521"]')!)
    await flush()
    expect(perforceGraphViewState.selection).toEqual([])

    const notPrevented = fireEvent.keyDown(scrollBody(container), { key: 'Enter' })
    expect(notPrevented).toBe(true)
    expect(executeCommand).not.toHaveBeenCalledWith(FocusCommitChangesAction.ID)
  })
})

describe('PerforceGraphEditor Ctrl+Enter context menu', () => {
  it('opens the change menu directly (single menu target)', async () => {
    const { container } = renderEditor()
    await flush()

    // The open-selected first changelist is the menu target.
    fireEvent.keyDown(scrollBody(container), { key: 'Enter', ctrlKey: true })
    await flush()

    // The sync point is unknown in this fixture, so the menu carries the query
    // but no jump — there would be no row to jump to.
    expect(menuLabels()).toEqual([
      'Copy changelist number',
      'Copy commit message',
      'Send to Agent Chat',
      'Get This Revision',
      'Get Revision…',
      'Force Get (Overwrite Local Files)',
      'Query Sync Point',
    ])
  })

  it('opens no menu for the pending-changes node', async () => {
    const { container, openViewContainerForView, setViewCollapsed } = renderEditor(2)
    await flush()

    const body = scrollBody(container)
    // The pending node is the row right above the open-selected first change.
    fireEvent.keyDown(body, { key: 'ArrowUp' })
    await flush()
    expect(perforceGraphViewState.selection).toEqual(['*'])
    // Selection still bridges to the SCM main view — through the runtime mapping
    // so a moved view stays mounted (previously this threw and was swallowed).
    expect(openViewContainerForView).toHaveBeenCalledWith('workbench.view.scm.main')
    expect(setViewCollapsed).toHaveBeenCalledWith('workbench.view.scm.main', false)
    fireEvent.keyDown(body, { key: 'Enter', ctrlKey: true })
    await flush()
    expect(openMenu()).toBeNull()
  })

  it('menu keyboard: arrows skip separators, Enter runs, Escape closes', async () => {
    const { container, executeCommand } = renderEditor()
    await flush()

    fireEvent.keyDown(scrollBody(container), { key: 'Enter', ctrlKey: true })
    await flush()

    const menu = openMenu()!
    expect(menu.querySelector('[data-active]')?.textContent).toBe('Copy changelist number')

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(menu.querySelector('[data-active]')?.textContent).toBe('Send to Agent Chat')

    fireEvent.keyDown(menu, { key: 'Enter' })
    await flush()
    // The p4 graph injects p4-flavoured text through the shared context command —
    // not the git one (whose `Commit <hash>: …` wording would be wrong here).
    expect(executeCommand).toHaveBeenCalledWith(SendContextToAgentChatAction.ID, {
      text: 'Perforce changelist 4521: Fix widget',
    })
    expect(openMenu()).toBeNull()
  })
})
