/*---------------------------------------------------------------------------------------------
 *  Git Graph branch filter: popover selection, linked upstreams, persistence,
 *  self-healing of deleted branches, right-click solo/toggle and scope mutual
 *  exclusion.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  Event,
  ICommandService,
  IDialogService,
  INotificationService,
  IQuickInputService,
  IStorageService,
  IUriIdentityService,
  IViewDescriptorService,
  IViewsService,
  InstantiationService,
  ServiceCollection,
  StorageScope,
  observableValue,
  type IDisposable,
} from '@universe-editor/platform'
import {
  GitGraphCommands,
  type GitGraphBranchDto,
  type GitGraphCommitDto,
  type GitGraphLoadOptions,
  type GitGraphLoadResult,
  type GitGraphRepoDto,
} from '@universe-editor/extensions-common'
import { IScmService } from '../../../services/extensions/ScmService.js'
import { ServicesContext } from '../../useService.js'
import { scmViewState } from '../../scm/scmViewState.js'
import { _clearGraphPayloadCacheForTests } from '../../scm/commitChanges/graphPayloadCache.js'
import {
  gitGraphViewState,
  type GitGraphBranchFilter,
} from '../../../services/gitGraph/gitGraphViewState.js'
import { GitGraphEditor } from '../GitGraphEditor.js'

const REPO: GitGraphRepoDto = { root: '/repo', name: 'repo' }
const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const H3 = '3'.repeat(40)
const FILTER_KEY = 'gitGraph.branchFilters'

const BRANCHES: GitGraphBranchDto[] = [
  {
    name: 'main',
    fullName: 'refs/heads/main',
    kind: 'local',
    tip: H1,
    committerDate: 300,
    upstream: 'refs/remotes/origin/main',
    isHead: true,
  },
  {
    name: 'feature/x',
    fullName: 'refs/heads/feature/x',
    kind: 'local',
    tip: H2,
    committerDate: 200,
    upstream: null,
    isHead: false,
  },
  {
    name: 'origin/main',
    fullName: 'refs/remotes/origin/main',
    kind: 'remote',
    tip: H1,
    committerDate: 300,
    upstream: null,
    isHead: false,
  },
  {
    name: 'origin/release',
    fullName: 'refs/remotes/origin/release',
    kind: 'remote',
    tip: H3,
    committerDate: 100,
    upstream: null,
    isHead: false,
  },
]

function makeCommit(
  hash: string,
  message: string,
  heads: string[] = [],
  remotes: Array<{ name: string; remote: string | null }> = [],
): GitGraphCommitDto {
  return {
    hash,
    parents: [],
    author: 'tester',
    email: 't@example.com',
    date: 1,
    message,
    heads,
    tags: [],
    remotes,
    stash: null,
    worktrees: [],
  }
}

function makeResult(): GitGraphLoadResult {
  return {
    commits: [
      makeCommit(H1, 'commit main', ['main'], [{ name: 'origin/main', remote: 'origin' }]),
      makeCommit(H2, 'commit feature', ['feature/x']),
    ],
    head: H1,
    headName: 'main',
    moreAvailable: false,
    uncommittedChanges: 0,
    baseline: null,
  }
}

interface RenderOptions {
  readonly branches?: readonly GitGraphBranchDto[]
  readonly storedFilters?: Record<string, GitGraphBranchFilter>
  readonly storedSelection?: Record<string, string>
  readonly listBranchesError?: boolean
  readonly mergeGlobal?: boolean
}

function renderEditor(options: RenderOptions = {}) {
  const queries: GitGraphLoadOptions[] = []
  const storageSets: Array<{ key: string; value: unknown; scope: StorageScope }> = []
  const mergeCalls: Array<{ key: string; patch: unknown }> = []
  let mergedStorage: Record<string, unknown> = {}
  const mergeGlobalFn = vi.fn(async (key: string, patch: unknown) => {
    mergeCalls.push({ key, patch })
    if (patch === null) {
      mergedStorage = {}
      return undefined
    }
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      const next: Record<string, unknown> = { ...mergedStorage }
      for (const [entryKey, value] of Object.entries(patch as Record<string, unknown>)) {
        if (value === null) delete next[entryKey]
        else next[entryKey] = value
      }
      mergedStorage = next
    }
    return mergedStorage
  })
  const executeCommand = vi.fn(async (id: string, arg?: unknown) => {
    switch (id) {
      case GitGraphCommands.getCommits: {
        const query = (arg ?? {}) as GitGraphLoadOptions
        queries.push({ ...query })
        if (query.scopeCommit !== undefined) {
          return {
            ...makeResult(),
            commits: [makeCommit(query.scopeCommit, 'target commit'), ...makeResult().commits],
            head: query.scopeCommit,
          }
        }
        const base = makeResult()
        if (query.branchRefs !== undefined && query.branchRefs.length > 0) {
          const refs = new Set(query.branchRefs)
          return {
            ...base,
            commits: base.commits.filter(
              (commit) =>
                commit.heads.some((head) => refs.has(`refs/heads/${head}`)) ||
                commit.remotes.some((remote) => refs.has(`refs/remotes/${remote.name}`)),
            ),
          }
        }
        return base
      }
      case GitGraphCommands.getRepos:
        return [REPO] as GitGraphRepoDto[]
      case GitGraphCommands.listBranches:
        if (options.listBranchesError) throw new Error('list branches failed')
        return [...(options.branches ?? BRANCHES)]
      case GitGraphCommands.getCommitDetails:
      case GitGraphCommands.getBranches:
      default:
        return undefined
    }
  })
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
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm: vi.fn().mockResolvedValue({ confirmed: false }),
    prompt: vi.fn().mockResolvedValue(undefined),
  } as unknown as IDialogService)
  const storageService: Record<string, unknown> = {
    _serviceBrand: undefined,
    get: vi.fn(async (key: string) => {
      if (key === FILTER_KEY) {
        return options.mergeGlobal ? mergedStorage : options.storedFilters
      }
      if (key === 'gitGraph.lastSelectedCommit') return options.storedSelection
      return undefined
    }),
    set: vi.fn(async (key: string, value: unknown, scope: StorageScope) => {
      storageSets.push({ key, value, scope })
    }),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: Event.None,
  }
  if (options.mergeGlobal) {
    mergedStorage = { ...(options.storedFilters ?? {}) }
    storageService['mergeGlobal'] = mergeGlobalFn
  }
  services.set(IStorageService, storageService as unknown as IStorageService)
  services.set(IViewsService, {
    _serviceBrand: undefined,
    openViewContainer: vi.fn(),
  } as unknown as IViewsService)
  services.set(IViewDescriptorService, {
    _serviceBrand: undefined,
    setViewCollapsed: vi.fn(),
  } as unknown as IViewDescriptorService)
  services.set(IQuickInputService, {
    _serviceBrand: undefined,
    pick: vi.fn().mockResolvedValue(undefined),
  } as unknown as IQuickInputService)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify: vi.fn(),
  } as unknown as INotificationService)
  services.set(IUriIdentityService, {
    _serviceBrand: undefined,
    getPathComparisonKey: (path: string) => path,
  } as unknown as IUriIdentityService)

  const utils = render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <GitGraphEditor input={{} as never} />
    </ServicesContext.Provider>,
  )
  return { ...utils, executeCommand, queries, storageSets, mergeCalls }
}

async function flush(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
}

function lastQuery(queries: GitGraphLoadOptions[]): GitGraphLoadOptions {
  const query = queries.at(-1)
  if (!query) throw new Error('expected at least one getCommits query')
  return query
}

function openBranchFilter(): void {
  fireEvent.click(screen.getByTestId('gitGraph-branchFilter'))
}

function branchItem(fullName: string): HTMLElement {
  return screen.getByTestId(`gitGraph-branchFilter-item-${fullName}`)
}

function menuItem(label: string): HTMLElement {
  const item = screen.getAllByRole('menuitem').find((el) => (el.textContent ?? '').includes(label))
  if (!item) throw new Error(`menu item not found: ${label}`)
  return item
}

let graphCommandStub: IDisposable
beforeEach(() => {
  graphCommandStub = CommandsRegistry.registerCommand(GitGraphCommands.getCommits, () => undefined)
})

afterEach(() => {
  cleanup()
  graphCommandStub.dispose()
  gitGraphViewState._resetForTests()
  scmViewState.setSelectedRepo(undefined)
  _clearGraphPayloadCacheForTests()
  vi.clearAllMocks()
})

describe('GitGraphEditor branch filter', () => {
  it('selects a local branch with its upstream and reloads with branchRefs', async () => {
    const { queries, storageSets } = renderEditor()
    await flush()
    expect(lastQuery(queries).branchRefs).toBeUndefined()

    openBranchFilter()
    expect(screen.getByTestId('gitGraph-branchFilterPopover')).not.toBeNull()
    fireEvent.click(branchItem('refs/heads/main'))
    await flush()

    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/main', 'refs/remotes/origin/main'])
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/main'],
      linkUpstream: true,
    })
    const saved = storageSets.filter((set) => set.key === FILTER_KEY).at(-1)
    expect(saved?.value).toEqual({
      '/repo': { refs: ['refs/heads/main'], linkUpstream: true },
    })
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain(
      'main, origin/main',
    )
    expect(screen.getByTestId('gitGraph-branchFilter').textContent).toContain('2')
  })

  it('keeps upstreams out when linking is off and adds them back when re-enabled', async () => {
    const { queries } = renderEditor()
    await flush()

    openBranchFilter()
    const before = queries.length
    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-linkUpstream'))
    await flush()
    expect(queries.length).toBe(before)

    fireEvent.click(branchItem('refs/heads/main'))
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/main'])

    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-linkUpstream'))
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/main', 'refs/remotes/origin/main'])
    expect(gitGraphViewState.branchFilter?.linkUpstream).toBe(true)
  })

  it('supports the Current branch preset and clearing from the popover', async () => {
    const { queries } = renderEditor()
    await flush()

    openBranchFilter()
    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-current'))
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/main', 'refs/remotes/origin/main'])
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/main'],
      linkUpstream: true,
    })

    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-clear'))
    await flush()
    expect(lastQuery(queries).branchRefs).toBeUndefined()
    expect(gitGraphViewState.branchFilter).toBeNull()
    expect(screen.queryByTestId('gitGraph-branchFilterBanner')).toBeNull()
  })

  it('persists the selection per repository and removes the entry when cleared', async () => {
    const { queries, storageSets } = renderEditor()
    await flush()

    openBranchFilter()
    fireEvent.click(branchItem('refs/heads/feature/x'))
    await flush()

    const saved = storageSets.filter((s) => s.key === FILTER_KEY).at(-1)
    expect(saved).toBeDefined()
    expect(saved?.scope).toBe(StorageScope.GLOBAL)
    expect(saved?.value).toEqual({
      '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: true },
    })

    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-clear'))
    await flush()
    const cleared = storageSets.filter((s) => s.key === FILTER_KEY).at(-1)
    expect(cleared?.value).toEqual({})
    expect(lastQuery(queries).branchRefs).toBeUndefined()
  })

  it('restores a persisted filter before the first graph query', async () => {
    const { queries } = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: true },
      },
    })
    await flush()

    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((q) => q.branchRefs?.[0] === 'refs/heads/feature/x')).toBe(true)
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain('feature/x')
  })

  it('prunes deleted branches and clears the filter when all are gone', async () => {
    const { queries, storageSets } = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/main', 'refs/heads/deleted'], linkUpstream: true },
      },
    })
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/main', 'refs/remotes/origin/main'])

    cleanup()
    gitGraphViewState._resetForTests()
    storageSets.length = 0
    const second = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/deleted'], linkUpstream: true },
      },
    })
    await flush()
    expect(lastQuery(second.queries).branchRefs).toBeUndefined()
    expect(gitGraphViewState.branchFilter).toBeNull()
    const healed = second.storageSets.filter((s) => s.key === FILTER_KEY).at(-1)
    expect(healed?.value).toEqual({})
  })

  it('filters to one branch and toggles membership from the branch badge menu', async () => {
    const { queries } = renderEditor()
    await flush()

    fireEvent.contextMenu(screen.getByText('feature/x'))
    fireEvent.click(menuItem('Filter graph to this branch'))
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/feature/x'])

    fireEvent.contextMenu(screen.getByText('feature/x'))
    fireEvent.click(menuItem('Remove from branch filter'))
    await flush()
    expect(lastQuery(queries).branchRefs).toBeUndefined()
    expect(gitGraphViewState.branchFilter).toBeNull()
  })

  it('filters a remote branch from its badge menu', async () => {
    const { queries } = renderEditor()
    await flush()

    fireEvent.contextMenu(screen.getByText('origin/main'))
    fireEvent.click(menuItem('Filter graph to this branch'))
    await flush()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/remotes/origin/main'])
  })

  it('keeps a restored filter when the persisted selection is hidden or visible', async () => {
    const hidden = renderEditor({
      storedFilters: { '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: false } },
      storedSelection: { '/repo': H1 },
    })
    await flush()
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain('feature/x')
    expect(gitGraphViewState.scopeCommit).toBeNull()
    expect(hidden.queries.every((query) => query.scopeCommit === undefined)).toBe(true)
    expect(hidden.queries.every((query) => query.branchRefs?.[0] === 'refs/heads/feature/x')).toBe(
      true,
    )
    expect(hidden.storageSets.filter((set) => set.key === FILTER_KEY).at(-1)?.value).not.toEqual({})

    cleanup()
    gitGraphViewState._resetForTests()
    const visible = renderEditor({
      storedFilters: { '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: false } },
      storedSelection: { '/repo': H2 },
    })
    await flush()
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain('feature/x')
    expect(gitGraphViewState.scopeCommit).toBeNull()
    expect(visible.queries.every((query) => query.scopeCommit === undefined)).toBe(true)
    expect(visible.queries.every((query) => query.branchRefs?.[0] === 'refs/heads/feature/x')).toBe(
      true,
    )
  })

  it('hides the filter in memory when revealing a hidden commit and restores it from Show full graph', async () => {
    const { queries } = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: true },
      },
    })
    await flush()
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/feature/x'],
      linkUpstream: true,
    })

    await act(async () => {
      gitGraphViewState.revealCommit?.({ hash: H3 })
      await flush()
    })
    expect(gitGraphViewState.scopeCommit).toBe(H3)
    expect(gitGraphViewState.branchFilter).toBeNull()
    expect(screen.queryByTestId('gitGraph-branchFilterBanner')).toBeNull()
    expect(lastQuery(queries).scopeCommit).toBe(H3)
    expect(lastQuery(queries).branchRefs).toBeUndefined()

    fireEvent.click(screen.getByText('Show full graph'))
    await flush()
    expect(gitGraphViewState.scopeCommit).toBeNull()
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/feature/x'],
      linkUpstream: true,
    })
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain('feature/x')
    expect(lastQuery(queries).scopeCommit).toBeUndefined()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/feature/x'])
  })

  it('clears a single-commit scope when choosing a branch filter', async () => {
    const { queries } = renderEditor()
    await flush()

    await act(async () => {
      gitGraphViewState.revealCommit?.({ hash: H3 })
      await flush()
    })
    expect(gitGraphViewState.scopeCommit).toBe(H3)

    openBranchFilter()
    fireEvent.click(branchItem('refs/heads/feature/x'))
    await flush()
    expect(gitGraphViewState.scopeCommit).toBeNull()
    expect(screen.queryByTestId('gitGraph-scopeBanner')).toBeNull()
    expect(lastQuery(queries).scopeCommit).toBeUndefined()
    expect(lastQuery(queries).branchRefs).toEqual(['refs/heads/feature/x'])
  })

  it('keeps the persisted filter when listing branches fails instead of treating it as empty', async () => {
    const { queries, storageSets } = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/feature/x'], linkUpstream: true },
      },
      listBranchesError: true,
    })
    await flush()

    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((q) => q.branchRefs?.[0] === 'refs/heads/feature/x')).toBe(true)
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/feature/x'],
      linkUpstream: true,
    })
    expect(screen.getByTestId('gitGraph-branchFilterBanner').textContent).toContain('feature/x')
    expect(storageSets.filter((set) => set.key === FILTER_KEY)).toEqual([])
  })

  it('patches the GLOBAL filter map through mergeGlobal when available', async () => {
    const { mergeCalls, storageSets } = renderEditor({
      mergeGlobal: true,
      storedFilters: {
        '/other': { refs: ['refs/heads/feature/x'], linkUpstream: false },
      },
    })
    await flush()

    openBranchFilter()
    fireEvent.click(branchItem('refs/heads/main'))
    await flush()
    expect(mergeCalls.at(-1)).toEqual({
      key: FILTER_KEY,
      patch: { '/repo': { refs: ['refs/heads/main'], linkUpstream: true } },
    })
    expect(storageSets.filter((set) => set.key === FILTER_KEY)).toEqual([])

    fireEvent.click(screen.getByTestId('gitGraph-branchFilter-clear'))
    await flush()
    expect(mergeCalls.at(-1)).toEqual({
      key: FILTER_KEY,
      patch: { '/repo': null },
    })
    expect(storageSets.filter((set) => set.key === FILTER_KEY)).toEqual([])
  })

  it('hides derived upstreams when remote branches are hidden but keeps explicit remote selections', async () => {
    const implicit = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/main'], linkUpstream: true },
      },
    })
    await flush()
    expect(lastQuery(implicit.queries).branchRefs).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/main',
    ])

    await act(async () => {
      gitGraphViewState.toggleRemoteBranches?.()
      await flush()
    })
    expect(lastQuery(implicit.queries).branchRefs).toEqual(['refs/heads/main'])

    cleanup()
    gitGraphViewState._resetForTests()
    const explicit = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/remotes/origin/main'], linkUpstream: true },
      },
    })
    await flush()
    await act(async () => {
      gitGraphViewState.toggleRemoteBranches?.()
      await flush()
    })
    expect(lastQuery(explicit.queries).branchRefs).toEqual(['refs/remotes/origin/main'])
  })

  it('treats linked upstream rows as read-only until their local branch is unselected', async () => {
    const { queries } = renderEditor({
      storedFilters: {
        '/repo': { refs: ['refs/heads/main'], linkUpstream: true },
      },
    })
    await flush()

    openBranchFilter()
    const derivedRow = branchItem('refs/remotes/origin/main')
    expect(derivedRow.getAttribute('aria-checked')).toBe('true')
    expect(derivedRow.getAttribute('data-derived')).toBe('true')
    fireEvent.click(derivedRow)
    await flush()
    expect(gitGraphViewState.branchFilter).toEqual({
      refs: ['refs/heads/main'],
      linkUpstream: true,
    })

    fireEvent.click(branchItem('refs/heads/main'))
    await flush()
    expect(gitGraphViewState.branchFilter).toBeNull()
    expect(lastQuery(queries).branchRefs).toBeUndefined()
  })
})
