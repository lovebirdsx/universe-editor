import { execFile } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyWorktreeRemoveFailure,
  gitPrimaryInputCommand,
  initPublishConfirmation,
  parseWorktrees,
  Repository,
} from '../repository.js'
import { getTempRoot, mkTempDir } from '@universe-editor/temp-root'
import { GitBaselineStore } from '../baselineStore.js'

interface FakeCommand {
  readonly command: string
  readonly title: string
  readonly disabled?: boolean
}

interface FakeGroup {
  id: string
  label: string
  tooltip?: string
  hideWhenEmpty: boolean | undefined
  resourceStates: unknown[]
  dispose(): void
}

interface FakeSourceControl {
  acceptInputCommand: FakeCommand | undefined
  acceptInputActions?: FakeCommand[] | undefined
  baseline?: { hash: string; shortHash: string; subject: string } | undefined
  inputBox: { value: string; placeholder: string }
  count?: number | undefined
  groups: FakeGroup[]
  createResourceGroup(id: string, label: string): FakeGroup
  dispose(): void
}

const extensionApiMock = vi.hoisted(() => {
  const sourceControls: FakeSourceControl[] = []
  const showWarningMessage = vi.fn()
  const executeCommand = vi.fn(async () => {})
  return {
    sourceControls,
    showWarningMessage,
    executeCommand,
    reset() {
      sourceControls.length = 0
      showWarningMessage.mockReset()
      executeCommand.mockReset()
    },
  }
})

vi.mock('@universe-editor/extension-api', () => ({
  StatusBarAlignment: { Left: 1 },
  RelativePattern: class {
    constructor(
      public readonly base: string,
      public readonly pattern: string,
    ) {}
  },
  commands: {
    executeCommand: extensionApiMock.executeCommand,
  },
  scm: {
    createSourceControl: vi.fn(() => {
      const sc: FakeSourceControl = {
        acceptInputCommand: undefined,
        acceptInputActions: undefined,
        baseline: undefined,
        inputBox: { value: '', placeholder: '' },
        count: undefined,
        groups: [],
        createResourceGroup(id: string, label: string) {
          const group: FakeGroup = {
            id,
            label,
            hideWhenEmpty: undefined,
            resourceStates: [],
            dispose() {},
          }
          sc.groups.push(group)
          return group
        },
        dispose() {},
      }
      extensionApiMock.sourceControls.push(sc)
      return sc
    }),
  },
  window: {
    createStatusBarItem: vi.fn(() => ({
      text: '',
      tooltip: '',
      command: undefined,
      showProgress: false,
      show() {},
      hide() {},
      dispose() {},
    })),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showQuickPick: vi.fn(),
    showWarningMessage: extensionApiMock.showWarningMessage,
  },
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn(async (key: string, fallback: unknown) =>
        key === 'autofetch' ? false : fallback,
      ),
    })),
    createFileSystemWatcher: vi.fn(() => ({
      onDidCreate: vi.fn(() => ({ dispose() {} })),
      onDidChange: vi.fn(() => ({ dispose() {} })),
      onDidDelete: vi.fn(() => ({ dispose() {} })),
      dispose() {},
    })),
  },
}))

const execFileAsync = promisify(execFile)
const tmpRoots: string[] = []

async function git(args: readonly string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Universe Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Universe Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return stdout
}

async function commitFile(repo: string, content: string, message: string): Promise<void> {
  await writeFile(join(repo, 'file.txt'), content)
  await git(['add', 'file.txt'], repo)
  await git(['commit', '-m', message], repo)
}

async function createRemoteBackedRepo(): Promise<{ root: string; local: string; other: string }> {
  const root = mkTempDir('ue-git-repo-')
  tmpRoots.push(root)
  const remote = join(root, 'remote.git')
  const local = join(root, 'local')
  const other = join(root, 'other')

  await git(['init', '--bare', remote])
  await git(['clone', remote, local])
  await commitFile(local, 'initial\n', 'initial')
  await git(['push', '-u', 'origin', 'HEAD'], local)
  await git(['clone', remote, other])

  return { root, local, other }
}

async function refreshCommandFor(repoPath: string): Promise<FakeCommand | undefined> {
  const repo = new Repository(repoPath)
  try {
    await repo.refresh({ fetch: true })
    return extensionApiMock.sourceControls.at(-1)?.acceptInputCommand
  } finally {
    repo.dispose()
  }
}

afterEach(async () => {
  extensionApiMock.reset()
  // On Windows a just-finished `git` child can still hold a handle on its repo
  // dir, so rmdir hits EBUSY/EPERM; retry to let the OS release it.
  await Promise.all(
    tmpRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  )
})

/** Input-command state; the head fields default to a published `main`. */
function primaryCommand(
  sync: { hasChanges: boolean; ahead: number; behind: number },
  head: {
    branch: string | undefined
    upstream: string | undefined
    headRevision: string | undefined
  } = { branch: 'main', upstream: 'origin/main', headRevision: 'abc123' },
  isLinkedWorktree = false,
): ReturnType<typeof gitPrimaryInputCommand> {
  return gitPrimaryInputCommand({ ...sync, ...head, isLinkedWorktree })
}

describe('gitPrimaryInputCommand', () => {
  it('uses Commit when local changes are present', () => {
    expect(primaryCommand({ hasChanges: true, ahead: 1, behind: 1 })).toEqual({
      command: 'git.commit',
      title: 'Commit',
    })
  })

  it('uses Pull Rebase when local and remote commits both exist', () => {
    expect(primaryCommand({ hasChanges: false, ahead: 1, behind: 1 })).toEqual({
      command: 'git.pullRebase',
      title: 'Pull Rebase',
    })
  })

  it('uses Push when only local commits exist', () => {
    expect(primaryCommand({ hasChanges: false, ahead: 1, behind: 0 })).toEqual({
      command: 'git.push',
      title: 'Push',
    })
  })

  it('uses Pull when only remote commits exist', () => {
    expect(primaryCommand({ hasChanges: false, ahead: 0, behind: 1 })).toEqual({
      command: 'git.pull',
      title: 'Pull',
    })
  })

  it('disables Commit when there is nothing to synchronize', () => {
    expect(primaryCommand({ hasChanges: false, ahead: 0, behind: 0 })).toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('offers Publish Branch on a clean branch with no upstream', () => {
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 0, behind: 0 },
        { branch: 'feature/x', upstream: undefined, headRevision: 'abc123' },
      ),
    ).toEqual({ command: 'git.publishBranch', title: 'Publish Branch' })
  })

  it('prefers Publish Branch over the sync states when there is no upstream', () => {
    // Porcelain reports no ahead/behind without an upstream; this pins the chain
    // order regardless of what a caller passes.
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 1, behind: 1 },
        { branch: 'feature/x', upstream: undefined, headRevision: 'abc123' },
      ),
    ).toEqual({ command: 'git.publishBranch', title: 'Publish Branch' })
  })

  it('keeps Commit ahead of Publish when local changes are present', () => {
    expect(
      primaryCommand(
        { hasChanges: true, ahead: 0, behind: 0 },
        { branch: 'feature/x', upstream: undefined, headRevision: 'abc123' },
      ),
    ).toEqual({ command: 'git.commit', title: 'Commit' })
  })

  it('does not offer Publish on a detached HEAD', () => {
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 0, behind: 0 },
        { branch: undefined, upstream: undefined, headRevision: 'abc123' },
      ),
    ).toEqual({ command: 'git.commit', title: 'Commit', disabled: true })
  })

  it('does not offer Publish on an unborn branch, which has nothing to push', () => {
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 0, behind: 0 },
        { branch: 'main', upstream: undefined, headRevision: undefined },
      ),
    ).toEqual({ command: 'git.commit', title: 'Commit', disabled: true })
  })

  it('disables Commit instead of offering Publish in a linked worktree', () => {
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 0, behind: 0 },
        { branch: 'feature/x', upstream: undefined, headRevision: 'abc123' },
        true,
      ),
    ).toEqual({ command: 'git.commit', title: 'Commit', disabled: true })
  })

  it('keeps Commit ahead of Publish with local changes in a linked worktree', () => {
    expect(
      primaryCommand(
        { hasChanges: true, ahead: 0, behind: 0 },
        { branch: 'feature/x', upstream: undefined, headRevision: 'abc123' },
        true,
      ),
    ).toEqual({ command: 'git.commit', title: 'Commit' })
  })

  it('keeps the sync states in a linked worktree once the branch has an upstream', () => {
    expect(
      primaryCommand(
        { hasChanges: false, ahead: 1, behind: 0 },
        { branch: 'feature/x', upstream: 'origin/feature/x', headRevision: 'abc123' },
        true,
      ),
    ).toEqual({ command: 'git.push', title: 'Push' })
  })
})

describe('parseWorktrees', () => {
  it('parses the main worktree, a branch worktree, and a detached one', () => {
    const out = [
      'worktree /repo/main',
      'HEAD abc123',
      'branch refs/heads/main',
      '',
      'worktree /repo.worktrees/feature',
      'HEAD def456',
      'branch refs/heads/feature',
      '',
      'worktree /repo.worktrees/loose',
      'HEAD 789aaa',
      'detached',
      '',
    ].join('\n')

    const result = parseWorktrees(out)
    expect(result).toEqual([
      {
        path: '/repo/main',
        branch: 'main',
        head: 'abc123',
        bare: false,
        detached: false,
        isMain: true,
      },
      {
        path: '/repo.worktrees/feature',
        branch: 'feature',
        head: 'def456',
        bare: false,
        detached: false,
        isMain: false,
      },
      {
        path: '/repo.worktrees/loose',
        branch: undefined,
        head: '789aaa',
        bare: false,
        detached: true,
        isMain: false,
      },
    ])
  })

  it('marks a bare main worktree', () => {
    const out = ['worktree /repo/bare', 'bare', ''].join('\n')
    const [main] = parseWorktrees(out)
    expect(main).toMatchObject({ path: '/repo/bare', bare: true, isMain: true, branch: undefined })
  })

  it('returns an empty list for empty output', () => {
    expect(parseWorktrees('')).toEqual([])
  })
})

describe('classifyWorktreeRemoveFailure', () => {
  it('treats an in-use folder as busy (Windows EINVAL / access denied)', () => {
    expect(
      classifyWorktreeRemoveFailure(
        "error: failed to delete 'D:/workspace/universe-editor2': Invalid argument",
      ),
    ).toBe('busy')
    expect(classifyWorktreeRemoveFailure('Access is denied')).toBe('busy')
    expect(
      classifyWorktreeRemoveFailure(
        'The process cannot access the file because it is being used by another process',
      ),
    ).toBe('busy')
  })

  it('treats POSIX busy/permission errors as busy', () => {
    expect(classifyWorktreeRemoveFailure('rm: cannot remove: Device or resource busy')).toBe('busy')
    expect(classifyWorktreeRemoveFailure('Operation not permitted')).toBe('busy')
  })

  it('treats dirty or locked worktrees as dirty-or-locked', () => {
    expect(
      classifyWorktreeRemoveFailure(
        "fatal: '../wt' contains modified or untracked files, use --force to delete it",
      ),
    ).toBe('dirty-or-locked')
    expect(classifyWorktreeRemoveFailure('fatal: working tree is locked')).toBe('dirty-or-locked')
  })

  it('treats a worktree with submodules as submodule', () => {
    expect(
      classifyWorktreeRemoveFailure(
        'fatal: working trees containing submodules cannot be moved or removed',
      ),
    ).toBe('submodule')
  })

  it('falls back to other for unrecognized errors', () => {
    expect(classifyWorktreeRemoveFailure('fatal: not a working tree')).toBe('other')
    expect(classifyWorktreeRemoveFailure('')).toBe('other')
  })
})

describe('Repository remote state refresh', () => {
  it('shows Pull after refresh when only the remote has new commits', async () => {
    const { local, other } = await createRemoteBackedRepo()
    await commitFile(other, 'remote\n', 'remote')
    await git(['push'], other)

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.pull',
      title: 'Pull',
    })
  })

  it('shows Pull Rebase after refresh when local and remote commits diverged', async () => {
    const { local, other } = await createRemoteBackedRepo()
    await commitFile(other, 'remote\n', 'remote')
    await git(['push'], other)
    await commitFile(local, 'local\n', 'local')

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.pullRebase',
      title: 'Pull Rebase',
    })
  })

  it('shows Publish Branch on a clean branch that was never published', async () => {
    const { local } = await createRemoteBackedRepo()
    await git(['checkout', '-b', 'feature'], local)

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.publishBranch',
      title: 'Publish Branch',
    })
  })

  it('disables Commit once the branch is published and in sync', async () => {
    const { local } = await createRemoteBackedRepo()

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('drops Publish after the branch gains an upstream', async () => {
    const { local } = await createRemoteBackedRepo()
    await git(['checkout', '-b', 'feature'], local)
    await git(['push', '-u', 'origin', 'feature'], local)

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('does not offer Publish on an unborn branch, which has nothing to push', async () => {
    const root = mkTempDir('ue-git-unborn-')
    tmpRoots.push(root)
    await git(['init', root])

    await expect(refreshCommandFor(root)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('does not offer Publish in a linked worktree whose branch has no upstream', async () => {
    const { root, local } = await createRemoteBackedRepo()
    const worktree = join(root, 'wt')
    await git(['worktree', 'add', '-b', 'task', worktree], local)

    await expect(refreshCommandFor(worktree)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('still offers Publish in the main checkout after a worktree is added', async () => {
    const { root, local } = await createRemoteBackedRepo()
    await git(['checkout', '-b', 'feature'], local)
    await git(['worktree', 'add', '-b', 'task', join(root, 'wt')], local)

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.publishBranch',
      title: 'Publish Branch',
    })
  })

  it('offers Push in a linked worktree once its branch tracks an upstream', async () => {
    const { root, local } = await createRemoteBackedRepo()
    const worktree = join(root, 'wt')
    await git(['worktree', 'add', '-b', 'task', worktree], local)
    await git(['push', '-u', 'origin', 'task'], worktree)
    await commitFile(worktree, 'worktree\n', 'worktree work')

    await expect(refreshCommandFor(worktree)).resolves.toEqual({
      command: 'git.push',
      title: 'Push',
    })
  })
})

describe('Repository push without an upstream', () => {
  /** Run `push` on a fresh Repository, answering the publish prompt with `picker`. */
  async function pushOn(repoPath: string, picker: string | undefined): Promise<void> {
    extensionApiMock.showWarningMessage.mockResolvedValue(picker)
    const repo = new Repository(repoPath)
    try {
      await repo.refresh({ fetch: true })
      await repo.push()
    } finally {
      repo.dispose()
    }
  }

  it('offers to publish, and publishes when the prompt is accepted', async () => {
    const { local } = await createRemoteBackedRepo()
    await git(['checkout', '-b', 'feature'], local)

    await pushOn(local, 'Publish Branch')

    expect(extensionApiMock.showWarningMessage).toHaveBeenCalledTimes(1)
    expect(extensionApiMock.showWarningMessage.mock.calls[0]?.[0]).toContain('feature')
    // Published now, so the button falls back to the in-sync state.
    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })

  it('leaves the branch unpublished when the prompt is dismissed', async () => {
    const { local } = await createRemoteBackedRepo()
    await git(['checkout', '-b', 'feature'], local)

    await pushOn(local, undefined)

    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.publishBranch',
      title: 'Publish Branch',
    })
  })

  it('stops asking after "Don\'t Ask Again" and publishes directly', async () => {
    const { local } = await createRemoteBackedRepo()
    const persist = vi.fn()
    initPublishConfirmation(true, persist)
    try {
      await git(['checkout', '-b', 'feature'], local)
      await pushOn(local, "Don't Ask Again")
      expect(persist).toHaveBeenCalledWith(false)

      await git(['checkout', '-b', 'feature2'], local)
      await pushOn(local, undefined)
      // The second branch published without a second prompt.
      expect(extensionApiMock.showWarningMessage).toHaveBeenCalledTimes(1)
    } finally {
      initPublishConfirmation(true, () => {})
    }
    await expect(refreshCommandFor(local)).resolves.toEqual({
      command: 'git.commit',
      title: 'Commit',
      disabled: true,
    })
  })
})

describe('Repository submodule update callback', () => {
  async function createRepoWithSubmoduleMarker(): Promise<string> {
    const root = mkTempDir('ue-git-submodule-')
    tmpRoots.push(root)
    await git(['init', root])
    await writeFile(join(root, '.gitmodules'), '')
    return root
  }

  it('notifies once submodule update succeeds so submodule repos can refresh', async () => {
    const root = await createRepoWithSubmoduleMarker()
    const onSubmodulesUpdated = vi.fn()
    const repo = new Repository(root, undefined, { onSubmodulesUpdated })
    try {
      await repo.submoduleUpdateInit()
    } finally {
      repo.dispose()
    }

    expect(onSubmodulesUpdated).toHaveBeenCalledTimes(1)
  })

  it('does not notify when the update fails', async () => {
    // No repository at all — `git submodule update` exits non-zero.
    const root = mkTempDir('ue-git-nosubmodule-')
    tmpRoots.push(root)
    const onSubmodulesUpdated = vi.fn()
    const repo = new Repository(root, undefined, { onSubmodulesUpdated })
    try {
      await repo.submoduleUpdateInit()
    } finally {
      repo.dispose()
    }

    expect(onSubmodulesUpdated).not.toHaveBeenCalled()
  })

  it('contains a throwing listener so the operation still counts as succeeded', async () => {
    const root = await createRepoWithSubmoduleMarker()
    const log = vi.fn()
    const repo = new Repository(root, log, {
      onSubmodulesUpdated: () => {
        throw new Error('refresh exploded')
      },
    })
    try {
      await expect(repo.submoduleUpdateInit()).resolves.toBeUndefined()
    } finally {
      repo.dispose()
    }

    expect(log.mock.calls.flat().join('\n')).toContain('refresh exploded')
  })
})

describe('Repository.checkIgnore', () => {
  async function createPlainRepo(): Promise<string> {
    const root = mkTempDir('ue-git-checkignore-')
    tmpRoots.push(root)
    await git(['init', root])
    return root
  }

  it('returns the ignored subset of a batch, in the input string form', async () => {
    const root = await createPlainRepo()
    await writeFile(join(root, '.gitignore'), '.eslintcache\ndist/\n')
    const repo = new Repository(root)
    try {
      const ignoredCache = join(root, '.eslintcache')
      const ignoredDist = join(root, 'dist', 'bundle.js')
      const kept = join(root, 'src', 'app.ts')
      await expect(repo.checkIgnore([kept, ignoredCache, ignoredDist])).resolves.toEqual([
        ignoredCache,
        ignoredDist,
      ])
    } finally {
      repo.dispose()
    }
  })

  it('treats exit code 1 (nothing ignored) as an empty result, not an error', async () => {
    const root = await createPlainRepo()
    await writeFile(join(root, '.gitignore'), '.eslintcache\n')
    const repo = new Repository(root)
    try {
      await expect(repo.checkIgnore([join(root, 'src', 'app.ts')])).resolves.toEqual([])
    } finally {
      repo.dispose()
    }
  })

  it('skips paths outside the repository root', async () => {
    const root = await createPlainRepo()
    const repo = new Repository(root)
    try {
      await expect(
        repo.checkIgnore([join(getTempRoot(), 'elsewhere-xyz', '.eslintcache')]),
      ).resolves.toEqual([])
    } finally {
      repo.dispose()
    }
  })

  it('degrades to "nothing ignored" when git check-ignore fails', async () => {
    const root = mkTempDir('ue-git-notrepo-')
    tmpRoots.push(root)
    const repo = new Repository(root) // no `git init` — check-ignore exits 128
    try {
      await expect(repo.checkIgnore([join(root, 'x.ts')])).resolves.toEqual([])
    } finally {
      repo.dispose()
    }
  })
})

describe('Repository.discardPaths', () => {
  async function createRepoWithFiles(): Promise<{ root: string; tracked: string; other: string }> {
    const root = mkTempDir('ue-git-discard-')
    tmpRoots.push(root)
    await git(['init', root])
    // A global `core.autocrlf=true` would make the restore write CRLF and break the byte checks.
    await git(['config', 'core.autocrlf', 'false'], root)
    const tracked = join(root, 'tracked.txt')
    const other = join(root, 'other.txt')
    await writeFile(tracked, 'head\n')
    await writeFile(other, 'head\n')
    await git(['add', 'tracked.txt', 'other.txt'], root)
    await git(['commit', '-m', 'initial'], root)
    return { root, tracked, other }
  }

  it('restores tracked files and removes untracked ones in one batch', async () => {
    const { root, tracked, other } = await createRepoWithFiles()
    const untracked = join(root, 'new.txt')
    await writeFile(tracked, 'dirty\n')
    await writeFile(other, 'dirty2\n')
    await writeFile(untracked, 'new\n')
    const repo = new Repository(root)
    try {
      await repo.discardPaths([
        { path: tracked, untracked: false },
        { path: untracked, untracked: true },
      ])
      await expect(readFile(tracked, 'utf8')).resolves.toBe('head\n')
      // A file outside the batch stays dirty.
      await expect(readFile(other, 'utf8')).resolves.toBe('dirty2\n')
      await expect(readFile(untracked, 'utf8')).rejects.toThrow()
    } finally {
      repo.dispose()
    }
  })

  it('keeps tracked changes when the batch only contains untracked files', async () => {
    const { root, tracked } = await createRepoWithFiles()
    const untracked = join(root, 'new.txt')
    await writeFile(tracked, 'dirty\n')
    await writeFile(untracked, 'new\n')
    const repo = new Repository(root)
    try {
      await repo.discardPaths([{ path: untracked, untracked: true }])
      await expect(readFile(untracked, 'utf8')).rejects.toThrow()
      await expect(readFile(tracked, 'utf8')).resolves.toBe('dirty\n')
    } finally {
      repo.dispose()
    }
  })

  it('is a no-op for an empty batch', async () => {
    const { root, tracked } = await createRepoWithFiles()
    await writeFile(tracked, 'dirty\n')
    const repo = new Repository(root)
    try {
      await repo.discardPaths([])
      await expect(readFile(tracked, 'utf8')).resolves.toBe('dirty\n')
    } finally {
      repo.dispose()
    }
  })
})

describe('Repository.openChange', () => {
  async function initRepo(): Promise<{ root: string; repo: Repository }> {
    const root = mkTempDir('ue-git-open-')
    tmpRoots.push(root)
    await git(['init'], root)
    return { root, repo: new Repository(root) }
  }

  it('opens the source file for an untracked file instead of a blank-left diff', async () => {
    const { root, repo } = await initRepo()
    try {
      const file = join(root, 'new.ts')
      await writeFile(file, 'export {}\n')

      await repo.openChange(file)

      expect(extensionApiMock.executeCommand).toHaveBeenCalledWith('_workbench.openFile', file, {
        pinned: false,
        preserveFocus: false,
        viaResolver: true,
      })
    } finally {
      repo.dispose()
    }
  })

  it('keeps the diff for a tracked file with a HEAD revision', async () => {
    const { root, repo } = await initRepo()
    try {
      await commitFile(root, 'v1\n', 'base')
      const file = join(root, 'file.txt')
      await writeFile(file, 'v2\n')

      await repo.openChange(file)

      expect(extensionApiMock.executeCommand).toHaveBeenCalledWith(
        '_workbench.openDiff',
        expect.objectContaining({ original: 'v1\n', modified: 'v2\n' }),
      )
    } finally {
      repo.dispose()
    }
  })

  it('keeps the diff for a file deleted from the working tree', async () => {
    const { root, repo } = await initRepo()
    try {
      await commitFile(root, 'v1\n', 'base')
      const file = join(root, 'file.txt')
      await rm(file)

      await repo.openChange(file)

      expect(extensionApiMock.executeCommand).toHaveBeenCalledWith(
        '_workbench.openDiff',
        expect.objectContaining({ original: 'v1\n', modified: '' }),
      )
    } finally {
      repo.dispose()
    }
  })

  it('opens a new untracked spreadsheet through the resolver, not a webview diff', async () => {
    const { root, repo } = await initRepo()
    try {
      const file = join(root, 'new.xlsx')
      await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]))

      await repo.openChange(file)

      expect(extensionApiMock.executeCommand).toHaveBeenCalledWith(
        '_workbench.openFile',
        file,
        expect.objectContaining({ viaResolver: true }),
      )
    } finally {
      repo.dispose()
    }
  })

  it('opens staged HEAD ↔ index and unstaged index ↔ working tree diffs', async () => {
    const { root, repo } = await initRepo()
    try {
      await commitFile(root, 'v1\n', 'base')
      const file = join(root, 'file.txt')
      await writeFile(file, 'staged\n')
      await git(['add', 'file.txt'], root)
      await writeFile(file, 'disk\n')
      await repo.refresh()

      await repo.openChange(file, false, false, undefined, undefined, 'index')
      expect(extensionApiMock.executeCommand).toHaveBeenLastCalledWith(
        '_workbench.openDiff',
        expect.objectContaining({
          title: expect.stringContaining('Staged'),
          original: 'v1\n',
          modified: 'staged\n',
          liveModified: false,
        }),
      )
      await repo.openChange(file, false, false, undefined, undefined, 'workingTree')
      expect(extensionApiMock.executeCommand).toHaveBeenLastCalledWith(
        '_workbench.openDiff',
        expect.objectContaining({
          title: expect.stringContaining('Working Tree'),
          original: 'staged\n',
          modified: 'disk\n',
          liveModified: true,
        }),
      )
    } finally {
      repo.dispose()
    }
  })

  it('getChangeContent splits staged/working-tree baselines, tracks renames, and detects binary/too-large', async () => {
    const { root, repo } = await initRepo()
    try {
      await git(['config', 'core.autocrlf', 'false'], root)
      const v1 = 'line-1\nline-2\nline-3\nv1\n'
      const staged = 'line-1\nline-2\nline-3\nstaged\n'
      const disk = 'line-1\nline-2\nline-3\ndisk\n'
      await commitFile(root, v1, 'base')
      const file = join(root, 'file.txt')
      await writeFile(file, staged)
      await git(['add', 'file.txt'], root)
      await writeFile(file, disk)
      await writeFile(join(root, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]))
      await repo.refresh()

      const content = (groupId: string, resourceUri = file) =>
        repo.getChangeContent({ groupId, resourceUri })
      await expect(content('index')).resolves.toEqual({
        kind: 'text',
        baseline: v1,
        current: staged,
      })
      await expect(content('workingTree')).resolves.toEqual({
        kind: 'text',
        baseline: staged,
        current: disk,
      })
      await expect(content('workingTree', join(root, 'bin.dat'))).resolves.toEqual({
        kind: 'binary',
      })

      await git(['mv', 'file.txt', 'renamed.txt'], root)
      await repo.refresh()
      await expect(content('index', join(root, 'renamed.txt'))).resolves.toEqual({
        kind: 'text',
        baseline: v1,
        current: staged,
      })
    } finally {
      repo.dispose()
    }
  })
})

describe('Repository baseline', () => {
  function makeBaselineStore(): {
    store: GitBaselineStore
    data: Record<string, unknown>
  } {
    const data: Record<string, unknown> = {}
    const state = {
      get: (key: string) => data[key],
      update: (key: string, value: unknown) => {
        data[key] = value
        return Promise.resolve()
      },
    } as never
    return { store: new GitBaselineStore(state), data }
  }

  async function initTwoCommitRepo(): Promise<{
    root: string
    first: string
    shortFirst: string
    head: string
  }> {
    const root = mkTempDir('ue-git-baseline-')
    tmpRoots.push(root)
    await git(['init'], root)
    await commitFile(root, 'v1\n', 'first commit')
    await commitFile(root, 'v2\n', 'second commit')
    const first = (await git(['rev-parse', 'HEAD~1'], root)).trim()
    const shortFirst = (await git(['rev-parse', '--short', 'HEAD~1'], root)).trim()
    const head = (await git(['rev-parse', 'HEAD'], root)).trim()
    return { root, first, shortFirst, head }
  }

  const lastSc = (): FakeSourceControl => extensionApiMock.sourceControls.at(-1)!
  const groupOf = (sc: FakeSourceControl, id: string): FakeGroup =>
    sc.groups.find((g) => g.id === id)!

  it('sets, persists and clears a baseline while keeping HEAD semantics for write helpers', async () => {
    const { root, first, shortFirst, head } = await initTwoCommitRepo()
    const { store } = makeBaselineStore()
    const repo = new Repository(root, undefined, { baselineStore: store })
    try {
      await repo.refresh()
      await writeFile(join(root, 'untracked.txt'), 'new\n')
      await expect(repo.setBaseline('does-not-exist')).resolves.toBe(false)
      expect(repo.baseline).toBeUndefined()

      await expect(repo.setBaseline(first)).resolves.toBe(true)
      expect(repo.baseline).toMatchObject({
        hash: first,
        shortHash: shortFirst,
        subject: 'first commit',
      })
      expect(store.get(root)).toBe(first)

      const file = join(root, 'file.txt')
      await expect(repo.getBaselineContent(file)).resolves.toBe('v1\n')
      // HEAD lookups keep their original meaning (Session Changes depends on it).
      await expect(repo.getHeadContent(file)).resolves.toBe('v2\n')

      const sc = lastSc()
      expect(sc.baseline).toEqual({
        hash: first,
        shortHash: shortFirst,
        subject: 'first commit',
      })
      expect(sc.count).toBe(2)
      expect(sc.acceptInputCommand).toBeUndefined()
      expect(sc.acceptInputActions).toBeUndefined()
      expect(groupOf(sc, 'workingTree').resourceStates).toEqual([])
      expect(groupOf(sc, 'workingTree').hideWhenEmpty).toBe(true)
      expect(groupOf(sc, 'baseline').label).toContain(shortFirst)
      expect(groupOf(sc, 'baseline').hideWhenEmpty).toBe(true)
      expect(
        (
          groupOf(sc, 'baseline').resourceStates as Array<{
            resourceUri: string
            contextValue: string
          }>
        )
          .map((s) => [s.resourceUri, s.contextValue])
          .sort(),
      ).toEqual(
        [
          [file, 'M'],
          [join(root, 'untracked.txt'), '?'],
        ].sort(),
      )

      await expect(
        repo.getChangeContent({ groupId: 'baseline', resourceUri: file }),
      ).resolves.toMatchObject({ kind: 'text', baseline: 'v1\n', current: 'v2\n' })
      // Explicit working-tree group still compares HEAD ↔ working tree.
      await expect(
        repo.getChangeContent({ groupId: 'workingTree', resourceUri: file }),
      ).resolves.toMatchObject({ kind: 'text', baseline: 'v2\n', current: 'v2\n' })

      await repo.openChange(file)
      expect(extensionApiMock.executeCommand).toHaveBeenLastCalledWith(
        '_workbench.openDiff',
        expect.objectContaining({
          title: expect.stringContaining(`Relative to ${shortFirst}`),
          original: 'v1\n',
          modified: 'v2\n',
        }),
      )

      await repo.clearBaseline()
      expect(repo.baseline).toBeUndefined()
      expect(store.get(root)).toBeUndefined()
      expect(lastSc().baseline).toBeUndefined()
      expect(groupOf(lastSc(), 'baseline').resourceStates).toEqual([])
      expect(groupOf(lastSc(), 'workingTree').hideWhenEmpty).toBe(false)
      expect(lastSc().acceptInputCommand).toBeDefined()
      // Sanity: HEAD did not move while switching baselines.
      expect((await git(['rev-parse', 'HEAD'], root)).trim()).toBe(head)
    } finally {
      repo.dispose()
    }
  })

  it('restores a persisted baseline on the first refresh', async () => {
    const { root, first } = await initTwoCommitRepo()
    const { store } = makeBaselineStore()
    store.set(root, { hash: first, shortHash: 'short', subject: 'first commit' })

    const repo = new Repository(root, undefined, { baselineStore: store })
    try {
      await repo.refresh()
      expect(repo.baseline?.hash).toBe(first)
      expect(lastSc().baseline?.hash).toBe(first)
    } finally {
      repo.dispose()
    }
  })

  it('clears a persisted baseline before its first refresh resolves it', async () => {
    const { root, first } = await initTwoCommitRepo()
    const { store } = makeBaselineStore()
    store.set(root, { hash: first, shortHash: 'short', subject: 'first commit' })

    const repo = new Repository(root, undefined, { baselineStore: store })
    try {
      expect(repo.hasBaseline).toBe(true)
      await repo.clearBaseline()
      expect(repo.hasBaseline).toBe(false)
      expect(store.get(root)).toBeUndefined()

      await repo.refresh()
      expect(repo.baseline).toBeUndefined()
      expect(lastSc().baseline).toBeUndefined()
    } finally {
      repo.dispose()
    }
  })

  it('clears a persisted baseline whose commit is gone and notifies once', async () => {
    const { root } = await initTwoCommitRepo()
    const { store } = makeBaselineStore()
    const stale = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
    store.set(root, { hash: stale, shortHash: 'deadbee', subject: 'gone' })

    const repo = new Repository(root, undefined, { baselineStore: store })
    try {
      await repo.refresh()
      expect(repo.baseline).toBeUndefined()
      expect(store.get(root)).toBeUndefined()
      expect(extensionApiMock.showWarningMessage).toHaveBeenCalledTimes(1)
      expect(String(extensionApiMock.showWarningMessage.mock.calls[0]?.[0])).toContain('deadbee')
    } finally {
      repo.dispose()
    }
  })
})
