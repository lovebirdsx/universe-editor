import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@universe-editor/extension-api'
import type { Repository } from '../repository.js'
import type { RepositoryManager } from '../repositoryManager.js'
import type { GitStatusBarController } from '../gitStatusBar.js'
import { activate, createGitCommandsForTest, normalizeUriArg } from '../extension.js'

const mocks = vi.hoisted(() => ({
  gitExec: vi.fn(),
  gitExecBinary: vi.fn(),
  registerCommand: vi.fn(),
  executeCommand: vi.fn(),
  showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  showWarningMessage: vi.fn(),
  configValues: new Map<string, unknown>(),
  hasSubmodules: vi.fn(),
  workspaceRootPath: undefined as string | undefined,
  createOutputChannel: vi.fn(),
  discoverRepos: vi.fn(),
}))

vi.mock('../gitService.js', () => ({
  gitExec: mocks.gitExec,
  gitExecBinary: mocks.gitExecBinary,
  detectRepoRoot: vi.fn(),
  detectGitDirs: async () => undefined,
}))
// Make the .gitmodules probe a knob instead of touching the filesystem, while
// still routing the update through the real `updateSubmodules` so the git argv
// the extension issues is asserted for real.
vi.mock('../submoduleSync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../submoduleSync.js')>()
  return {
    ...actual,
    updateSubmodulesIfPresent: async (root: string, log?: (msg: string) => void) =>
      (await mocks.hasSubmodules(root))
        ? { ran: true, result: await actual.updateSubmodules(root, log) }
        : { ran: false },
  }
})
vi.mock('../repoDiscovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../repoDiscovery.js')>()
  return { ...actual, discoverRepos: mocks.discoverRepos }
})
// The real watcher opens fs.watch on the workspace root; activation tests only
// care about which commands the no-repository branch registers.
vi.mock('../possibleRepoWatcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../possibleRepoWatcher.js')>()
  return {
    ...actual,
    PossibleRepoWatcher: class {
      start(): void {}
      dispose(): void {}
    },
  }
})
vi.mock('@universe-editor/extension-api', () => ({
  commands: {
    registerCommand: mocks.registerCommand,
    executeCommand: mocks.executeCommand,
  },
  workspace: {
    get rootPath() {
      return mocks.workspaceRootPath
    },
    getConfiguration: () => ({
      get: vi.fn((k: string, d: unknown) =>
        mocks.configValues.has(k) ? mocks.configValues.get(k) : d,
      ),
    }),
  },
  window: {
    showWarningMessage: mocks.showWarningMessage,
    showInformationMessage: mocks.showInformationMessage,
    showErrorMessage: mocks.showErrorMessage,
    createOutputChannel: mocks.createOutputChannel,
  },
}))

const ROOT = process.platform === 'win32' ? 'c:\\repo' : '/repo'
const FILE = join(ROOT, 'src', 'a.ts')
const FIELD = '\x1f'
const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const PARENT = 'f0e1d2c3b4a5968778695a4b3c2d1e0f98765432'

function gitOk(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}
function gitFail() {
  return { stdout: '', stderr: 'fatal', exitCode: 128 }
}

function fakeRepo(root: string): Repository {
  return { root, refresh: vi.fn(async () => {}) } as unknown as Repository
}

function fakeManager(resolve: (arg: unknown) => Repository | undefined): RepositoryManager {
  return {
    resolveRepo: vi.fn(resolve),
    submodulesOf: vi.fn(() => []),
  } as unknown as RepositoryManager
}

function makeCommandsWithManager(
  mgr: RepositoryManager,
  graph = { current: ROOT },
): Map<string, (...args: unknown[]) => unknown> {
  mocks.registerCommand.mockImplementation(() => ({ dispose: () => undefined }))
  return createGitCommandsForTest(mgr, graph, {
    root: ROOT,
    scanOpts: { maxDepth: 0, ignoredFolders: [] },
    log: () => undefined,
  })
}

function makeCommands(
  resolve: (arg: unknown) => Repository | undefined,
  graph = { current: ROOT },
): Map<string, (...args: unknown[]) => unknown> {
  return makeCommandsWithManager(fakeManager(resolve), graph)
}

function mockCommitDetails() {
  mocks.gitExec.mockImplementation((args: string[]) => {
    if (args[0] === 'show' && args[1] === '-s') {
      return Promise.resolve(
        gitOk([HASH, PARENT, 'Ada', 'ada@x.io', '1700000000', '', '', '', 'fix crash'].join(FIELD)),
      )
    }
    if (args[0] === 'diff') return Promise.resolve(gitOk(['M', 'src/a.ts'].join('\0')))
    return Promise.resolve(gitOk(''))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.configValues.clear()
  mocks.hasSubmodules.mockResolvedValue(false)
  mocks.gitExec.mockResolvedValue(gitFail())
  mocks.gitExecBinary.mockResolvedValue({ stdout: Buffer.alloc(0), stderr: '', exitCode: 0 })
  mocks.executeCommand.mockResolvedValue(undefined)
  mocks.showWarningMessage.mockResolvedValue(undefined)
  mocks.workspaceRootPath = undefined
  mocks.registerCommand.mockImplementation(() => ({ dispose: () => undefined }))
  mocks.createOutputChannel.mockReturnValue({
    appendLine: vi.fn(),
    show: vi.fn(),
    dispose: vi.fn(),
  })
  mocks.discoverRepos.mockResolvedValue({ repos: [], mainRoot: undefined })
})

describe('activate in a workspace without git', () => {
  const NOT_A_REPOSITORY = {
    ok: false,
    error: {
      code: 'not_a_repository',
      message: 'The session working directory is not inside a git repository.',
    },
  }

  function makeContext(): ExtensionContext {
    return {
      subscriptions: [] as { dispose(): void }[],
      globalState: {
        get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
        update: vi.fn(async () => {}),
      },
    } as unknown as ExtensionContext
  }

  function probeHandler(): ((...args: unknown[]) => unknown) | undefined {
    const call = mocks.registerCommand.mock.calls.find(
      ([id]) => id === 'git.agentDelivery.hasPendingWork',
    )
    return call?.[1] as ((...args: unknown[]) => unknown) | undefined
  }

  function expectGateCleared(): void {
    const writes = mocks.executeCommand.mock.calls.filter(
      ([id, key]) => id === 'setContext' && key === 'gitHasRepository',
    )
    expect(writes.length).toBeGreaterThan(0)
    expect(writes.at(-1)).toEqual(['setContext', 'gitHasRepository', false])
    // The clear must precede the stub burst: a stale `true` left by the previous
    // activation would otherwise keep the palette open for the whole activation.
    expect(mocks.executeCommand.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.registerCommand.mock.invocationCallOrder[0]!,
    )
  }

  it('answers the pending-work probe when no folder is open', async () => {
    mocks.workspaceRootPath = undefined
    await activate(makeContext())

    expectGateCleared()
    expect(await probeHandler()?.({ sourceCwd: ROOT })).toEqual(NOT_A_REPOSITORY)
  })

  it('answers the probe when the open folder holds no repository', async () => {
    mocks.workspaceRootPath = ROOT
    await activate(makeContext())

    expectGateCleared()
    expect(await probeHandler()?.({ sourceCwd: ROOT })).toEqual(NOT_A_REPOSITORY)
  })
})

describe('normalizeUriArg', () => {
  it('passes plain fsPaths through', () => {
    expect(normalizeUriArg(FILE)).toBe(FILE)
  })

  it('decodes file URI strings', () => {
    expect(normalizeUriArg(pathToFileURL(FILE).href)).toBe(FILE)
  })

  it('accepts Uri objects via fsPath or file-scheme path', () => {
    expect(normalizeUriArg({ fsPath: FILE })).toBe(FILE)
    const uriPath = pathToFileURL(FILE).pathname
    expect(normalizeUriArg({ scheme: 'file', path: uriPath })).toBe(FILE)
  })

  it('returns undefined for anything unrecognizable', () => {
    expect(normalizeUriArg(undefined)).toBeUndefined()
    expect(normalizeUriArg({ scheme: 'untitled', path: '/x' })).toBeUndefined()
    expect(normalizeUriArg('https://example.com/x')).toBeUndefined()
  })
})

type SelectionRepo = Repository & {
  stage: ReturnType<typeof vi.fn>
  unstage: ReturnType<typeof vi.fn>
  discard: ReturnType<typeof vi.fn>
  discardFolder: ReturnType<typeof vi.fn>
  discardPaths: ReturnType<typeof vi.fn>
}

function fakeSelectionRepo(root: string): SelectionRepo {
  return {
    root,
    refresh: vi.fn(async () => {}),
    stage: vi.fn(async () => {}),
    unstage: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    discardFolder: vi.fn(async () => {}),
    discardPaths: vi.fn(async () => {}),
    basename: (path: string) => path.split(/[\\/]/).pop() ?? path,
  } as unknown as SelectionRepo
}

function fakeRoutingManager(repos: readonly Repository[]): RepositoryManager {
  const normPath = (path: string): string => path.replace(/\\/g, '/').toLowerCase()
  const resolveContaining = vi.fn((path: string) => {
    const target = normPath(path)
    let best: Repository | undefined
    let bestLen = -1
    for (const repo of repos) {
      const root = normPath(repo.root)
      if ((target === root || target.startsWith(`${root}/`)) && root.length > bestLen) {
        best = repo
        bestLen = root.length
      }
    }
    return best
  })
  return {
    resolveRepo: vi.fn((arg: unknown) => {
      const uri = (arg as { resourceUri?: string } | undefined)?.resourceUri
      return uri ? resolveContaining(uri) : repos[0]
    }),
    resolveContaining,
    submodulesOf: vi.fn(() => []),
  } as unknown as RepositoryManager
}

describe('git multi-selection commands', () => {
  const A = join(ROOT, 'a.ts')
  const B = join(ROOT, 'b.ts')
  const DIR = join(ROOT, 'src')
  const SUB = join(ROOT, 'sub')
  const SUB_FILE = join(SUB, 's.ts')

  function resource(resourceUri: string, overrides: Record<string, unknown> = {}) {
    return {
      resourceUri,
      contextValue: 'M',
      scmResourceGroupId: 'workingTree',
      ...overrides,
    }
  }

  function setup(...repos: Repository[]) {
    return { commands: makeCommandsWithManager(fakeRoutingManager(repos)) }
  }

  function confirmWithFirstButton(): void {
    mocks.showWarningMessage.mockImplementation(
      async (_message: unknown, button: unknown) => button,
    )
  }

  it('stages every selected working-tree file in one repo call', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.stage')?.({ resourceUri: A }, [resource(A), resource(B)])

    expect(repo.stage).toHaveBeenCalledTimes(1)
    expect(repo.stage).toHaveBeenCalledWith([A, B])
  })

  it('stages only working-tree entries from a mixed-group selection', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.stage')?.({ resourceUri: A }, [
      resource(A),
      resource(B, { scmResourceGroupId: 'index' }),
    ])

    expect(repo.stage).toHaveBeenCalledWith([A])
  })

  it('accepts selection entries without a group id and dedupes paths', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.stage')?.({ resourceUri: A }, [
      { resourceUri: A, contextValue: 'M' },
      { resourceUri: A, contextValue: 'M' },
      { resourceUri: B, contextValue: 'M' },
    ])

    expect(repo.stage).toHaveBeenCalledWith([A, B])
  })

  it('keeps the single directory target for a folder-row invocation', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.stage')?.({ resourceUri: DIR, isDirectory: true }, [
      resource(A),
      resource(B),
    ])

    expect(repo.stage).toHaveBeenCalledWith([DIR])
  })

  it('routes a multi-repo selection to each containing repo', async () => {
    const main = fakeSelectionRepo(ROOT)
    const sub = fakeSelectionRepo(SUB)
    const { commands } = setup(main, sub)

    await commands.get('git.stage')?.({ resourceUri: A }, [resource(A), resource(SUB_FILE)])

    expect(main.stage).toHaveBeenCalledWith([A])
    expect(sub.stage).toHaveBeenCalledWith([SUB_FILE])
  })

  it('falls back to the single primary target without a selection', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.stage')?.({ resourceUri: A, contextValue: 'M' })

    expect(repo.stage).toHaveBeenCalledWith([A])
  })

  it('unstages every selected index file and skips worktree / untracked rows', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.unstage')?.({ resourceUri: A }, [
      resource(A, { scmResourceGroupId: 'index' }),
      resource(B, { scmResourceGroupId: 'workingTree' }),
      resource(join(ROOT, 'new.ts'), { scmResourceGroupId: 'index', contextValue: '?' }),
    ])

    expect(repo.unstage).toHaveBeenCalledWith([A])
  })

  it('keeps the single directory target when unstaging a folder row', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.unstage')?.({ resourceUri: DIR, isDirectory: true }, [
      resource(A, { scmResourceGroupId: 'index' }),
    ])

    expect(repo.unstage).toHaveBeenCalledWith([DIR])
  })

  it('falls back to the single primary target when unstaging without a selection', async () => {
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.unstage')?.({ resourceUri: A, contextValue: 'M' })

    expect(repo.unstage).toHaveBeenCalledWith([A])
  })

  it('discards every selected working-tree file after one confirmation', async () => {
    confirmWithFirstButton()
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.discard')?.({ resourceUri: A }, [
      resource(A),
      resource(B, { contextValue: '?' }),
    ])

    expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1)
    expect(String(mocks.showWarningMessage.mock.calls[0]?.[0])).toContain('2')
    expect(repo.discardPaths).toHaveBeenCalledWith([
      { path: A, untracked: false },
      { path: B, untracked: true },
    ])
  })

  it('uses the single-file confirmation when the selection resolves to one file', async () => {
    confirmWithFirstButton()
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.discard')?.({ resourceUri: A }, [
      resource(A),
      resource(B, { scmResourceGroupId: 'index' }),
    ])

    expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1)
    expect(String(mocks.showWarningMessage.mock.calls[0]?.[0])).toContain('a.ts')
    expect(repo.discardPaths).toHaveBeenCalledWith([{ path: A, untracked: false }])
  })

  it('does nothing when the discard confirmation is dismissed', async () => {
    mocks.showWarningMessage.mockResolvedValue(undefined)
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.discard')?.({ resourceUri: A }, [resource(A), resource(B)])

    expect(repo.discardPaths).not.toHaveBeenCalled()
  })

  it('keeps the recursive folder discard for a folder-row invocation', async () => {
    confirmWithFirstButton()
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.discard')?.({ resourceUri: DIR, isDirectory: true }, [resource(A)])

    expect(repo.discardFolder).toHaveBeenCalledWith(DIR)
    expect(repo.discardPaths).not.toHaveBeenCalled()
  })

  it('routes a multi-repo discard selection to each containing repo', async () => {
    confirmWithFirstButton()
    const main = fakeSelectionRepo(ROOT)
    const sub = fakeSelectionRepo(SUB)
    const { commands } = setup(main, sub)

    await commands.get('git.discard')?.({ resourceUri: A }, [resource(A), resource(SUB_FILE)])

    expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1)
    expect(main.discardPaths).toHaveBeenCalledWith([{ path: A, untracked: false }])
    expect(sub.discardPaths).toHaveBeenCalledWith([{ path: SUB_FILE, untracked: false }])
  })

  it('falls back to the legacy single-file discard without a selection', async () => {
    confirmWithFirstButton()
    const repo = fakeSelectionRepo(ROOT)
    const { commands } = setup(repo)

    await commands.get('git.discard')?.({ resourceUri: A, contextValue: '?' })

    expect(mocks.showWarningMessage).toHaveBeenCalledTimes(1)
    expect(repo.discard).toHaveBeenCalledWith(A, true)
  })
})

describe('git.setActiveRepo', () => {
  /** A manager fake with the routing surface the setActiveRepo handler touches. */
  function makeSetActiveManager(known: ReadonlySet<string>) {
    const setActive = vi.fn()
    const mgr = {
      resolveRepo: vi.fn(() => undefined),
      submodulesOf: vi.fn(() => []),
      // Mirror the real RepositoryManager.has, which norm()s the key first —
      // norm(null) throws. Without this the null case below would pass even
      // against the pre-fix `root === undefined` guard.
      has: (root: string) => {
        if (root == null) throw new TypeError("Cannot read properties of null (reading 'replace')")
        return known.has(root)
      },
      setActive,
    } as unknown as RepositoryManager
    return { mgr, setActive }
  }

  function makeStatusBar() {
    const setVisible = vi.fn()
    return { statusBar: { setVisible } as unknown as GitStatusBarController, setVisible }
  }

  function makeCommandsFor(mgr: RepositoryManager, statusBar: GitStatusBarController) {
    mocks.registerCommand.mockImplementation(() => ({ dispose: () => undefined }))
    return createGitCommandsForTest(
      mgr,
      { current: ROOT },
      { root: ROOT, scanOpts: { maxDepth: 0, ignoredFolders: [] }, log: () => undefined },
      statusBar,
    )
  }

  it('hides the status bar when called without a root', () => {
    const { mgr } = makeSetActiveManager(new Set([ROOT]))
    const { statusBar, setVisible } = makeStatusBar()
    const commands = makeCommandsFor(mgr, statusBar)

    commands.get('git.setActiveRepo')?.(undefined)

    expect(setVisible).toHaveBeenCalledWith(false)
  })

  it('treats null as no selection without throwing (RPC nested-args semantics)', () => {
    const { mgr, setActive } = makeSetActiveManager(new Set([ROOT]))
    const { statusBar, setVisible } = makeStatusBar()
    const commands = makeCommandsFor(mgr, statusBar)

    expect(() => commands.get('git.setActiveRepo')?.(null)).not.toThrow()
    expect(setVisible).toHaveBeenCalledWith(false)
    expect(setActive).not.toHaveBeenCalled()
  })

  it('hides the status bar for a root the manager does not own', () => {
    const { mgr, setActive } = makeSetActiveManager(new Set([ROOT]))
    const { statusBar, setVisible } = makeStatusBar()
    const commands = makeCommandsFor(mgr, statusBar)

    commands.get('git.setActiveRepo')?.(join(ROOT, 'p4client'))

    expect(setVisible).toHaveBeenCalledWith(false)
    expect(setActive).not.toHaveBeenCalled()
  })

  it('activates the root and shows the status bar for an owned root', () => {
    const { mgr, setActive } = makeSetActiveManager(new Set([ROOT]))
    const { statusBar, setVisible } = makeStatusBar()
    const commands = makeCommandsFor(mgr, statusBar)

    commands.get('git.setActiveRepo')?.(ROOT)

    expect(setActive).toHaveBeenCalledWith(ROOT)
    expect(setVisible).toHaveBeenCalledWith(true)
  })
})

describe('git.viewCommit', () => {
  it('resolves the repo from the uri and opens the commit changes view', async () => {
    const repo = fakeRepo(ROOT)
    const commands = makeCommands(() => repo)
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(pathToFileURL(FILE).href, HASH)

    expect(mocks.executeCommand).toHaveBeenCalledTimes(1)
    const [command, payload] = mocks.executeCommand.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ]
    expect(command).toBe('_workbench.showCommitChanges')
    expect(payload.providerId).toBe('git')
    expect(payload.commitRef).toBe(HASH)
    expect(payload.openExternalCommand).toBe('git-graph.openFileDiff')
    expect('contentCommand' in payload).toBe(false)
    expect(payload.metadata).toEqual({
      author: 'Ada',
      authorDate: 1700000000,
      message: 'fix crash',
      parents: [PARENT],
    })
    const files = payload.files as { args: Record<string, unknown> }[]
    expect(files[0]?.args).toMatchObject({ root: ROOT, fromHash: PARENT, toHash: HASH })
  })

  it('accepts an fsPath string and a Uri object alike', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(FILE, HASH)
    expect(mocks.executeCommand).toHaveBeenCalledTimes(1)

    mocks.executeCommand.mockClear()
    await commands.get('git.viewCommit')?.({ fsPath: FILE }, HASH)
    expect(mocks.executeCommand).toHaveBeenCalledTimes(1)
  })

  it('falls back to the graph current repo when the uri resolves to nothing', async () => {
    const graph = { current: ROOT }
    const commands = makeCommands(() => undefined, graph)
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(undefined, HASH)

    const payload = mocks.executeCommand.mock.calls[0]?.[1] as {
      files: { args: { root: string } }[]
    }
    expect(payload.files[0]?.args.root).toBe(ROOT)
  })

  it('sets payload.revealPath when the passed file is part of the commit', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(pathToFileURL(FILE).href, HASH)

    const payload = mocks.executeCommand.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload.revealPath).toBe('src/a.ts')
  })

  it('sets revealPath from the explicit reveal uri over the repo uri', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(ROOT, HASH, pathToFileURL(FILE).href)

    const payload = mocks.executeCommand.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload.revealPath).toBe('src/a.ts')
  })

  it('omits revealPath when the file is not part of the commit', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockCommitDetails()

    await commands.get('git.viewCommit')?.(pathToFileURL(join(ROOT, 'other.ts')).href, HASH)

    const payload = mocks.executeCommand.mock.calls[0]?.[1] as Record<string, unknown>
    expect('revealPath' in payload).toBe(false)
  })

  it('does nothing without a hash or when the commit cannot be read', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))

    await commands.get('git.viewCommit')?.(FILE)
    await commands.get('git.viewCommit')?.(FILE, '')
    expect(mocks.executeCommand).not.toHaveBeenCalled()

    mocks.gitExec.mockResolvedValue(gitFail())
    await commands.get('git.viewCommit')?.(FILE, HASH)
    expect(mocks.executeCommand).not.toHaveBeenCalled()
  })
})

describe('git-graph.openFileDiff', () => {
  const REQ = { fromHash: PARENT, toHash: HASH, path: 'src/a.ts', status: 'M' }

  function mockBlobContents() {
    mocks.gitExec.mockImplementation((args: string[]) => {
      if (args[0] === 'cat-file' && args[1] === '-t') return Promise.resolve(gitOk('blob'))
      if (args[0] === 'cat-file' && args[1] === '-s') return Promise.resolve(gitOk('9'))
      return Promise.resolve(gitFail())
    })
    mocks.gitExecBinary.mockImplementation((args: string[]) =>
      Promise.resolve({ stdout: Buffer.from(`content of ${args[1]}`), stderr: '', exitCode: 0 }),
    )
  }

  it('opens the diff focused by default', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockBlobContents()

    await commands.get('git-graph.openFileDiff')?.(REQ)

    expect(mocks.executeCommand).toHaveBeenCalledWith(
      '_workbench.openDiff',
      expect.objectContaining({
        original: `content of ${PARENT}:src/a.ts`,
        modified: `content of ${HASH}:src/a.ts`,
        pinned: false,
        preserveFocus: false,
      }),
    )
  })

  it('passes preserveFocus through for Space-preview from the commit-changes view', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockBlobContents()

    await commands.get('git-graph.openFileDiff')?.(REQ, { preserveFocus: true })

    expect(mocks.executeCommand).toHaveBeenCalledWith(
      '_workbench.openDiff',
      expect.objectContaining({ preserveFocus: true }),
    )
  })

  it('passes openTarget through for side/new-window opens', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockBlobContents()

    await commands.get('git-graph.openFileDiff')?.(REQ, { openTarget: 'newWindow' })

    expect(mocks.executeCommand).toHaveBeenCalledWith(
      '_workbench.openDiff',
      expect.objectContaining({ openTarget: 'newWindow' }),
    )
  })

  it('passes pinned through so a targeted open does not land in the preview slot', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockBlobContents()

    await commands.get('git-graph.openFileDiff')?.(REQ, {
      pinned: true,
      openTarget: 'side',
    })

    expect(mocks.executeCommand).toHaveBeenCalledWith(
      '_workbench.openDiff',
      expect.objectContaining({ pinned: true, openTarget: 'side' }),
    )
  })

  it('opens an added file as a text snapshot instead of a blank-left diff', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockBlobContents()

    await commands.get('git-graph.openFileDiff')?.({ ...REQ, status: 'A' })

    expect(mocks.executeCommand).toHaveBeenCalledWith(
      '_workbench.openTextSnapshot',
      expect.objectContaining({
        content: `content of ${HASH}:src/a.ts`,
        fileName: 'src/a.ts',
        key: `git-graph:${ROOT}:${HASH}:src/a.ts`,
        pinned: false,
        preserveFocus: false,
      }),
    )
    expect(mocks.executeCommand).not.toHaveBeenCalledWith('_workbench.openDiff', expect.anything())
  })
})

describe('git open commands — openTarget forwarding', () => {
  it('git.openChange forwards the target to Repository.openChange', async () => {
    const openChange = vi.fn(async () => {})
    const repo = { root: ROOT, refresh: vi.fn(), openChange } as unknown as Repository
    const commands = makeCommands(() => repo)

    await commands.get('git.openChange')?.(
      { resourceUri: FILE },
      { pinned: true, openTarget: 'side' },
    )

    expect(openChange).toHaveBeenCalledWith(FILE, true, false, 'side', undefined, undefined)
  })

  it('git.openChange accepts the bare fsPath the unified renderer command sends', async () => {
    const openChange = vi.fn(async () => {})
    const repo = { root: ROOT, refresh: vi.fn(), openChange } as unknown as Repository
    const mgr = fakeManager(() => repo)
    const commands = makeCommandsWithManager(mgr)

    await commands.get('git.openChange')?.(FILE)

    expect(mgr.resolveRepo).toHaveBeenCalledWith({ resourceUri: FILE })
    expect(openChange).toHaveBeenCalledWith(FILE, false, false, undefined, undefined, undefined)
  })

  it('git.openChange forwards the editor group the diff belongs to', async () => {
    const openChange = vi.fn(async () => {})
    const repo = { root: ROOT, refresh: vi.fn(), openChange } as unknown as Repository
    const commands = makeCommands(() => repo)

    await commands.get('git.openChange')?.({ resourceUri: FILE }, { groupId: 7 })

    expect(openChange).toHaveBeenCalledWith(FILE, false, false, undefined, 7, undefined)
  })

  it('git.openChange forwards the SCM group id from the resource argument', async () => {
    const openChange = vi.fn(async () => {})
    const repo = { root: ROOT, refresh: vi.fn(), openChange } as unknown as Repository
    const commands = makeCommands(() => repo)

    await commands.get('git.openChange')?.({ resourceUri: FILE, groupId: 'index' })

    expect(openChange).toHaveBeenCalledWith(FILE, false, false, undefined, undefined, 'index')
  })

  it('git.openMergeEditor forwards the target', async () => {
    const openMergeEditor = vi.fn(async () => {})
    const repo = { root: ROOT, refresh: vi.fn(), openMergeEditor } as unknown as Repository
    const commands = makeCommands(() => repo)

    await commands.get('git.openMergeEditor')?.({ resourceUri: FILE }, { openTarget: 'newWindow' })

    expect(openMergeEditor).toHaveBeenCalledWith(FILE, 'newWindow')
  })

  it('git.openFile forwards the target to the renderer bridge', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))

    await commands.get('git.openFile')?.({ resourceUri: FILE }, { openTarget: 'side' })

    expect(mocks.executeCommand).toHaveBeenCalledWith('_workbench.openFile', FILE, {
      openTarget: 'side',
    })
  })
})

describe('git-graph operation follow-up', () => {
  const OTHER_WT =
    process.platform === 'win32' ? 'c:\\repo.worktrees\\main' : '/repo.worktrees/main'
  const submoduleCalls = (): string[][] =>
    mocks.gitExec.mock.calls
      .map(([args]) => args as string[])
      .filter((args) => args[0] === 'submodule')

  /** Canned responses that route a cherry-pick-to-branch into another worktree. */
  function mockCherryPickIntoOtherWorktree(): void {
    mocks.gitExec.mockImplementation((args: string[]) => {
      if (args[0] === 'worktree') {
        return Promise.resolve(
          gitOk(
            [
              `worktree ${OTHER_WT}`,
              'HEAD aaa',
              'branch refs/heads/main',
              '',
              `worktree ${ROOT}`,
              'HEAD bbb',
              'branch refs/heads/feature',
              '',
            ].join('\n'),
          ),
        )
      }
      return Promise.resolve(gitOk(''))
    })
  }

  it('tells the user when an operation landed in another worktree', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mockCherryPickIntoOtherWorktree()

    await commands.get('git-graph.cherryPickToBranch')?.(HASH, 'main')

    expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1)
    expect(String(mocks.showInformationMessage.mock.calls[0]?.[0])).toContain('main')
  })

  it('stays quiet about worktrees when the operation failed', async () => {
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitFail())

    await commands.get('git-graph.cherryPickToBranch')?.(HASH, 'main')

    expect(mocks.showInformationMessage).not.toHaveBeenCalled()
    expect(mocks.showErrorMessage).toHaveBeenCalled()
  })

  it('updates submodules after an operation that moves the working tree', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitOk(''))

    await commands.get('git-graph.cherrypick')?.(HASH)

    expect(submoduleCalls()).toEqual([['submodule', 'update', '--init', '--recursive']])
  })

  it('skips the submodule update when git.autoUpdateSubmodules is off', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    mocks.configValues.set('autoUpdateSubmodules', false)
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitOk(''))

    await commands.get('git-graph.cherrypick')?.(HASH)

    expect(submoduleCalls()).toEqual([])
  })

  describe('git-graph.pull', () => {
    const pullCalls = (): string[][] =>
      mocks.gitExec.mock.calls
        .map(([args]) => args as string[])
        .filter((args) => args[0] === 'pull')
    const worktreeCalls = (): string[][] =>
      mocks.gitExec.mock.calls
        .map(([args]) => args as string[])
        .filter((args) => args[0] === 'worktree')
    /** symbolic-ref reports `feature` checked out, so pulls run in place. */
    const mockOnFeature = (): void => {
      mocks.gitExec.mockImplementation((args: string[]) => {
        if (args[0] === 'symbolic-ref') return Promise.resolve(gitOk('feature'))
        return Promise.resolve(gitOk(''))
      })
    }

    it.each([
      ['default', ['pull']],
      ['rebase', ['pull', '--rebase']],
      ['autostash', ['pull', '--rebase', '--autostash']],
    ] as const)('pulls the current branch (%s)', async (mode, argv) => {
      const commands = makeCommands(() => fakeRepo(ROOT))
      mockOnFeature()
      mocks.configValues.set('autoSyncWorktreesAfterPull', false)

      const result = await commands.get('git-graph.pull')?.('feature', mode)

      expect(result).toBe(true)
      expect(pullCalls()).toEqual([argv])
    })

    it('syncs other worktrees to the pulled branch after success', async () => {
      const commands = makeCommands(() => fakeRepo(ROOT))
      mocks.gitExec.mockImplementation((args: string[]) => {
        if (args[0] === 'symbolic-ref') return Promise.resolve(gitOk('feature'))
        if (args[0] === 'rev-parse') return Promise.resolve(gitOk('b'.repeat(40)))
        return Promise.resolve(gitOk(''))
      })

      await commands.get('git-graph.pull')?.('feature', 'default')

      // The sync targets the pulled branch's ref, not HEAD — after a
      // cross-branch pull HEAD is back on the original branch.
      const revParseCalls = mocks.gitExec.mock.calls
        .map(([args]) => args as string[])
        .filter((args) => args[0] === 'rev-parse')
      expect(revParseCalls).toContainEqual(['rev-parse', 'feature'])
      expect(worktreeCalls()).toContainEqual(['worktree', 'list', '--porcelain'])
    })

    it('skips the worktree sync when git.autoSyncWorktreesAfterPull is off', async () => {
      const commands = makeCommands(() => fakeRepo(ROOT))
      mockOnFeature()
      mocks.configValues.set('autoSyncWorktreesAfterPull', false)

      await commands.get('git-graph.pull')?.('feature', 'default')

      expect(worktreeCalls()).toEqual([])
    })

    it('reports the pull failure and skips the worktree sync', async () => {
      const commands = makeCommands(() => fakeRepo(ROOT))
      mocks.gitExec.mockImplementation((args: string[]) => {
        if (args[0] === 'symbolic-ref') return Promise.resolve(gitOk('feature'))
        return Promise.resolve(gitFail())
      })

      const result = await commands.get('git-graph.pull')?.('feature', 'default')

      expect(result).toBe(false)
      expect(mocks.showErrorMessage).toHaveBeenCalled()
      expect(worktreeCalls()).toEqual([])
    })

    it('tells the user when a pull landed in another worktree', async () => {
      const commands = makeCommands(() => fakeRepo(ROOT))
      mocks.configValues.set('autoSyncWorktreesAfterPull', false)
      mocks.gitExec.mockImplementation((args: string[]) => {
        if (args[0] === 'symbolic-ref') return Promise.resolve(gitOk('feature'))
        if (args[0] === 'worktree') {
          return Promise.resolve(
            gitOk(
              [
                `worktree ${OTHER_WT}`,
                'HEAD aaa',
                'branch refs/heads/main',
                '',
                `worktree ${ROOT}`,
                'HEAD bbb',
                'branch refs/heads/feature',
                '',
              ].join('\n'),
            ),
          )
        }
        return Promise.resolve(gitOk(''))
      })

      await commands.get('git-graph.pull')?.('main', 'default')

      expect(mocks.showInformationMessage).toHaveBeenCalledTimes(1)
      expect(String(mocks.showInformationMessage.mock.calls[0]?.[0])).toContain('main')
    })
  })

  it('skips the submodule update when the operation failed', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitFail())

    await commands.get('git-graph.cherrypick')?.(HASH)

    expect(submoduleCalls()).toEqual([])
  })

  it('updates submodules after reset --hard but not after soft or mixed', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitOk(''))

    await commands.get('git-graph.reset')?.(HASH, 'hard')
    expect(submoduleCalls()).toHaveLength(1)

    vi.clearAllMocks()
    mocks.hasSubmodules.mockResolvedValue(true)
    mocks.gitExec.mockResolvedValue(gitOk(''))
    await commands.get('git-graph.reset')?.(HASH, 'mixed')
    await commands.get('git-graph.reset')?.(HASH, 'soft')
    expect(submoduleCalls()).toEqual([])
  })

  it('does not update submodules for ref-only operations', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    const commands = makeCommands(() => fakeRepo(ROOT))
    mocks.gitExec.mockResolvedValue(gitOk(''))

    await commands.get('git-graph.deleteBranch')?.('stale')
    await commands.get('git-graph.createTag')?.(HASH, 'v1')
    await commands.get('git-graph.stashDrop')?.('stash@{0}')

    expect(submoduleCalls()).toEqual([])
  })

  it('refreshes the submodule repos after updating them', async () => {
    mocks.hasSubmodules.mockResolvedValue(true)
    const sub = fakeRepo(join(ROOT, 'sub'))
    mocks.registerCommand.mockImplementation(() => ({ dispose: () => undefined }))
    const mgr = {
      resolveRepo: vi.fn(() => fakeRepo(ROOT)),
      submodulesOf: vi.fn(() => [sub]),
    } as unknown as RepositoryManager
    const commands = createGitCommandsForTest(
      mgr,
      { current: ROOT },
      {
        root: ROOT,
        scanOpts: { maxDepth: 0, ignoredFolders: [] },
        log: () => undefined,
      },
    )
    mocks.gitExec.mockResolvedValue(gitOk(''))

    await commands.get('git-graph.cherrypick')?.(HASH)

    expect((sub as unknown as { refresh: ReturnType<typeof vi.fn> }).refresh).toHaveBeenCalled()
  })
})
