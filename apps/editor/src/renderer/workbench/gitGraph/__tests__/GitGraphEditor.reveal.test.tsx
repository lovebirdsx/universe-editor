/*---------------------------------------------------------------------------------------------
 *  Coverage for commit navigation into Git Graph. A loaded commit is selected
 *  in place; any other commit loads a history slice rooted at that commit, even
 *  when the graph was closed and no regular page was ever loaded.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import {
  CommandsRegistry,
  ICommandService,
  IDialogService,
  IStorageService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  observableValue,
} from '@universe-editor/platform'
import {
  GitGraphCommands,
  type GitGraphCommitDto,
  type GitGraphLoadOptions,
  type GitGraphLoadResult,
  type GitGraphRepoDto,
} from '@universe-editor/extensions-common'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'
import { scmViewState } from '../../scm/scmViewState.js'
import {
  GIT_GRAPH_PAGE_SIZE,
  gitGraphViewState,
} from '../../../services/gitGraph/gitGraphViewState.js'
import { GitGraphEditor } from '../GitGraphEditor.js'

const LOADED_HASH = '1111111111111111111111111111111111111111'
const TARGET_HASH = '2222222222222222222222222222222222222222'

function commit(hash: string, message: string): GitGraphCommitDto {
  return {
    hash,
    parents: [],
    author: 'tester',
    email: 't@example.com',
    date: 1,
    message,
    heads: [],
    tags: [],
    remotes: [],
    stash: null,
    worktrees: [],
  }
}

function resultWith(commits: GitGraphCommitDto[], moreAvailable = false): GitGraphLoadResult {
  return {
    commits,
    head: commits[0]?.hash ?? null,
    headName: 'main',
    moreAvailable,
    uncommittedChanges: 0,
    baseline: null,
  }
}

function renderEditor(
  getCommits: (
    options: GitGraphLoadOptions,
  ) => GitGraphLoadResult | undefined | Promise<GitGraphLoadResult | undefined>,
) {
  const executeCommand = vi.fn(async (id: string, arg?: unknown) => {
    switch (id) {
      case GitGraphCommands.getCommits:
        return getCommits((arg ?? {}) as GitGraphLoadOptions)
      case GitGraphCommands.getRepos:
        return [{ root: '/repo', name: 'repo' }] as GitGraphRepoDto[]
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
    confirm: vi.fn().mockResolvedValue({ confirmed: false }),
    prompt: vi.fn().mockResolvedValue(undefined),
  } as unknown as IDialogService)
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
  const utils = render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <GitGraphEditor input={{} as never} />
    </ServicesContext.Provider>,
  )
  return { executeCommand, ...utils }
}

async function flush(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
  }
}

function resetViewState(): void {
  gitGraphViewState.revealCommit = null
  gitGraphViewState.pendingReveal.set(null, undefined)
  gitGraphViewState.scopeCommit = null
  gitGraphViewState.result = null
  gitGraphViewState.selection = []
  gitGraphViewState.repos = []
  gitGraphViewState.selectedRepo = null
  gitGraphViewState.searchQuery = ''
  gitGraphViewState.limit = GIT_GRAPH_PAGE_SIZE
}

let scrollIntoViewSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  scrollIntoViewSpy = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoViewSpy
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
    cb(0)
    return 0
  })
})

afterEach(() => {
  resetViewState()
  scmViewState.setSelectedRepo(undefined)
  vi.restoreAllMocks()
})

describe('GitGraphEditor commit navigation', () => {
  it('selects an already-loaded commit in place without starting a scoped query', async () => {
    const gate = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
    try {
      const { executeCommand } = renderEditor(() => resultWith([commit(LOADED_HASH, 'first')]))
      await flush()

      await act(async () => {
        gitGraphViewState.revealCommit?.(LOADED_HASH)
        await flush()
      })

      expect(gitGraphViewState.selection).toEqual([LOADED_HASH])
      expect(gitGraphViewState.scopeCommit).toBeNull()
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'center' })
      const scopeCalls = executeCommand.mock.calls.filter(
        (c) => c[0] === GitGraphCommands.getCommits && (c[1] as GitGraphLoadOptions).scopeCommit,
      )
      expect(scopeCalls).toHaveLength(0)
    } finally {
      gate.dispose()
    }
  })

  it('loads a history slice rooted at an unloaded commit and selects its first row', async () => {
    const gate = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
    try {
      const { executeCommand, queryByTestId } = renderEditor((options) =>
        options.scopeCommit === TARGET_HASH
          ? resultWith([commit(TARGET_HASH, 'target'), commit(LOADED_HASH, 'parent')])
          : resultWith([commit(LOADED_HASH, 'first')], true),
      )
      await flush()

      await act(async () => {
        gitGraphViewState.revealCommit?.(TARGET_HASH)
        await flush()
      })

      expect(gitGraphViewState.scopeCommit).toBe(TARGET_HASH)
      expect(gitGraphViewState.selection).toEqual([TARGET_HASH])
      expect(queryByTestId('gitGraph-scopeBanner')).not.toBeNull()
      const scoped = executeCommand.mock.calls.filter(
        (c) =>
          c[0] === GitGraphCommands.getCommits &&
          (c[1] as GitGraphLoadOptions).scopeCommit === TARGET_HASH,
      )
      expect(scoped).toHaveLength(1)
      expect((scoped[0]![1] as GitGraphLoadOptions).maxCommits).toBe(GIT_GRAPH_PAGE_SIZE)
    } finally {
      gate.dispose()
    }
  })

  it('uses the scoped query as the initial load when the graph was closed', async () => {
    const gate = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
    try {
      gitGraphViewState.pendingReveal.set({ hash: TARGET_HASH }, undefined)
      const { executeCommand } = renderEditor((options) =>
        options.scopeCommit === TARGET_HASH
          ? resultWith([commit(TARGET_HASH, 'target')])
          : resultWith([commit(LOADED_HASH, 'unrelated')]),
      )
      await flush()

      const loads = executeCommand.mock.calls.filter((c) => c[0] === GitGraphCommands.getCommits)
      expect(loads).toHaveLength(1)
      expect((loads[0]![1] as GitGraphLoadOptions).scopeCommit).toBe(TARGET_HASH)
      expect(gitGraphViewState.selection).toEqual([TARGET_HASH])
    } finally {
      gate.dispose()
    }
  })

  it('switches to the repository named by the navigation target before loading', async () => {
    const gate = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
    try {
      scmViewState.setSelectedRepo('/repo')
      const { executeCommand } = renderEditor((options) =>
        options.scopeCommit === TARGET_HASH
          ? resultWith([commit(TARGET_HASH, 'submodule commit')])
          : resultWith([commit(LOADED_HASH, 'main commit')]),
      )
      await flush()
      executeCommand.mockClear()

      await act(async () => {
        gitGraphViewState.revealCommit?.({
          hash: TARGET_HASH,
          repoRoot: '/workspace/submodule',
        })
        await flush()
      })

      const ids = executeCommand.mock.calls.map((c) => c[0])
      expect(ids.indexOf(GitGraphCommands.setRepo)).toBeLessThan(
        ids.indexOf(GitGraphCommands.getCommits),
      )
      expect(executeCommand).toHaveBeenCalledWith(GitGraphCommands.setRepo, '/workspace/submodule')
      expect(gitGraphViewState.selection).toEqual([TARGET_HASH])
    } finally {
      gate.dispose()
    }
  })

  it('keeps the commit scope for Load all and its preflight count', async () => {
    const gates = [
      CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined),
      CommandsRegistry.registerCommand(GitGraphCommands.countCommits, () => undefined),
      CommandsRegistry.registerCommand(GitGraphCommands.startCommitStream, () => undefined),
    ]
    try {
      gitGraphViewState.pendingReveal.set({ hash: TARGET_HASH }, undefined)
      const { executeCommand } = renderEditor((options) =>
        options.scopeCommit === TARGET_HASH
          ? resultWith([commit(TARGET_HASH, 'target')], true)
          : resultWith([commit(LOADED_HASH, 'first')]),
      )
      await flush()
      executeCommand.mockClear()

      await act(async () => {
        gitGraphViewState.loadAll?.()
        await flush()
      })

      const stream = executeCommand.mock.calls.find(
        (c) => c[0] === GitGraphCommands.startCommitStream,
      )
      expect(stream?.[1]).toMatchObject({ scopeCommit: TARGET_HASH })
      const count = executeCommand.mock.calls.find((c) => c[0] === GitGraphCommands.countCommits)
      expect(count?.[1]).toMatchObject({ scopeCommit: TARGET_HASH })
    } finally {
      for (const gate of gates) gate.dispose()
    }
  })

  it('returns from a scoped history to the full graph query', async () => {
    const gate = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
    try {
      gitGraphViewState.pendingReveal.set({ hash: TARGET_HASH }, undefined)
      const { executeCommand, getByTestId, queryByTestId } = renderEditor((options) =>
        options.scopeCommit === TARGET_HASH
          ? resultWith([commit(TARGET_HASH, 'target')])
          : resultWith([commit(LOADED_HASH, 'first')]),
      )
      await flush()
      executeCommand.mockClear()

      await act(async () => {
        getByTestId('gitGraph-scopeBanner').querySelector('button')?.click()
        await flush()
      })

      expect(gitGraphViewState.scopeCommit).toBeNull()
      expect(queryByTestId('gitGraph-scopeBanner')).toBeNull()
      const loads = executeCommand.mock.calls.filter((c) => c[0] === GitGraphCommands.getCommits)
      expect(loads).toHaveLength(1)
      expect((loads[0]![1] as GitGraphLoadOptions).scopeCommit).toBeUndefined()
    } finally {
      gate.dispose()
    }
  })
})
