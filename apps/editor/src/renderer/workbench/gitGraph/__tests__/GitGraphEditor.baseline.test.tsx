/*---------------------------------------------------------------------------------------------
 *  Baseline mode in the Git Graph: the synthetic uncommitted node reports changes
 *  relative to the baseline commit, that commit carries a baseline badge, and the
 *  commit context menu toggles the baseline through the git extension commands.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import {
  CommandsRegistry,
  ICommandService,
  IDialogService,
  IProgressService,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  observableValue,
  type IDisposable,
} from '@universe-editor/platform'
import { GitGraphCommands, type GitGraphLoadResult } from '@universe-editor/extensions-common'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'
import { scmViewState } from '../../scm/scmViewState.js'
import { gitGraphViewState } from '../../../services/gitGraph/gitGraphViewState.js'
import { GitGraphEditor } from '../GitGraphEditor.js'

const H1 = '1111111111111111111111111111111111111111'
const H2 = '2222222222222222222222222222222222222222'

function makeResult(over: Partial<GitGraphLoadResult> = {}): GitGraphLoadResult {
  return {
    commits: [
      {
        hash: H2,
        parents: [H1],
        author: 'tester',
        email: 't@example.com',
        date: 2,
        message: 'second',
        heads: ['main'],
        tags: [],
        remotes: [],
        stash: null,
        worktrees: [],
      },
      {
        hash: H1,
        parents: [],
        author: 'tester',
        email: 't@example.com',
        date: 1,
        message: 'first',
        heads: [],
        tags: [],
        remotes: [],
        stash: null,
        worktrees: [],
      },
    ],
    head: H2,
    headName: 'main',
    moreAvailable: false,
    uncommittedChanges: 3,
    baseline: { hash: H1, shortHash: '1111111', subject: 'first' },
    ...over,
  }
}

function renderEditor(): { executeCommand: ReturnType<typeof vi.fn> } {
  const executeCommand = vi.fn(async (id: string) => {
    switch (id) {
      case GitGraphCommands.getCommits:
        return gitGraphViewState.result
      case GitGraphCommands.getRepos:
        return []
      default:
        return undefined
    }
  })
  const services = new ServiceCollection()
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
    onWillExecuteCommand: () => ({ dispose: () => {} }),
    onDidExecuteCommand: () => ({ dispose: () => {} }),
  } as unknown as ICommandService)
  services.set(IScmService, {
    _serviceBrand: undefined,
    sourceControls: observableValue('test.sourceControls', []),
    changeInputBoxValue: vi.fn(),
    setExtHost: vi.fn(),
    resetSourceControls: vi.fn(),
  } as unknown as IScmService)
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm: vi.fn().mockResolvedValue({ confirmed: true }),
    prompt: vi.fn().mockResolvedValue(undefined),
  } as unknown as IDialogService)
  services.set(IProgressService, {
    _serviceBrand: undefined,
    withProgress: vi.fn(async (_options: unknown, task: () => Promise<unknown>) => task()),
  } as unknown as IProgressService)
  services.set(IStorageService, {
    _serviceBrand: undefined,
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: () => ({ dispose: () => {} }),
  } as unknown as IStorageService)
  services.set(IViewsService, {
    _serviceBrand: undefined,
    openViewContainer: vi.fn(),
  } as unknown as IViewsService)
  services.set(IViewDescriptorService, {
    _serviceBrand: undefined,
    setViewCollapsed: vi.fn(),
  } as unknown as IViewDescriptorService)
  const instantiation = new InstantiationService(services)
  render(
    <ServicesContext.Provider value={instantiation}>
      <GitGraphEditor input={{} as never} />
    </ServicesContext.Provider>,
  )
  return { executeCommand }
}

async function flush(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

let graphCommandStub: IDisposable
beforeEach(() => {
  graphCommandStub = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
})

afterEach(() => {
  graphCommandStub.dispose()
  gitGraphViewState.result = null
  gitGraphViewState.selection = []
  gitGraphViewState.repos = []
  gitGraphViewState.selectedRepo = null
  scmViewState.setSelectedRepo(undefined)
  vi.clearAllMocks()
})

describe('GitGraphEditor baseline mode', () => {
  it('labels the uncommitted node relative to the baseline and badges the baseline commit', async () => {
    gitGraphViewState.result = makeResult()
    renderEditor()
    await flush()

    expect(screen.getByText('Changes vs 1111111 (3)')).toBeTruthy()
    const badges = screen.getAllByTestId('gitGraph-baseline-badge')
    expect(badges).toHaveLength(1)
    expect(badges[0]!.textContent).toBe('Baseline')
    const row = badges[0]!.closest('[data-hash]') as HTMLElement
    expect(row.getAttribute('data-hash')).toBe(H1)
  })

  it('keeps the uncommitted wording when no baseline is active', async () => {
    gitGraphViewState.result = makeResult({ baseline: null })
    renderEditor()
    await flush()

    expect(screen.getByText('Uncommitted Changes (3)')).toBeTruthy()
    expect(screen.queryByTestId('gitGraph-baseline-badge')).toBeNull()
  })

  it('offers Clear Baseline on the active baseline commit and Set as Baseline Commit elsewhere', async () => {
    gitGraphViewState.result = makeResult()
    const { executeCommand } = renderEditor()
    await flush()

    fireEvent.contextMenu(screen.getByText('first'))
    let menu = screen.getByRole('menu')
    expect(within(menu).queryByText('Set as Baseline Commit')).toBeNull()
    fireEvent.click(within(menu).getByText('Clear Baseline'))
    expect(executeCommand).toHaveBeenCalledWith('git.clearBaseline', {})

    executeCommand.mockClear()
    fireEvent.contextMenu(screen.getByText('second'))
    menu = screen.getByRole('menu')
    expect(within(menu).queryByText('Clear Baseline')).toBeNull()
    fireEvent.click(within(menu).getByText('Set as Baseline Commit'))
    expect(executeCommand).toHaveBeenCalledWith('git.setBaselineCommit', { hash: H2 })
  })
})
