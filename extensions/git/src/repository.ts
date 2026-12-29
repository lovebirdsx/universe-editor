/**
 * A single git repository surfaced through the SCM API. Owns the SourceControl,
 * its staged / working-tree groups, and a debounced filesystem watcher that
 * re-runs `git status` on change. Branch / ahead-behind / in-flight state is
 * exposed as a snapshot plus an `onDidChange` signal; a single shared status-bar
 * controller renders whichever repo is active (see gitStatusBar.ts).
 *
 * All git work goes through `gitExec` (argv arrays, no shell). `refresh` is
 * re-entrant-safe: a change arriving mid-refresh queues exactly one more run.
 *
 * Domain helpers live alongside: status→rows in repositoryDecoration.ts, the fs
 * watcher in repositoryWatcher.ts, worktree operations in repositoryWorktrees.ts,
 * and types / input-command constants / classifiers in repositoryTypes.ts.
 */
import { basename, isAbsolute, join, relative } from 'node:path'
import { lstat, readFile, readlink, stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import {
  commands,
  scm,
  window,
  workspace,
  type Disposable,
  type SourceControl,
  type SourceControlResourceGroup,
} from '@universe-editor/extension-api'
import {
  MAX_REVIEW_CONTENT_BYTES,
  classifyUtf8Bytes,
  mergeChangeContentSides,
  type ChangeSideContent,
  type ScmChangeContentRequest,
  type ScmChangeContentResult,
} from '@universe-editor/extensions-common'
import { localize } from './nls.js'
import {
  detectGitDirs,
  gitExec,
  gitExecBinary,
  type GitDirs,
  type GitExecResult,
} from './gitService.js'
import { readGitBlob } from './gitGraphSource.js'
import { selectHunkPatch } from './hunkPatch.js'
import { notifyGitFailure } from './gitError.js'
import { parseStatus, type GitFileStatus } from './statusParser.js'
import {
  selectChangedFiles,
  truncateFileDiff,
  buildUntrackedPatch,
  MAX_UNTRACKED_READ_BYTES,
  type ChangeEntry,
  type CommitGenContext,
} from './commitContext.js'
import {
  baselineStates,
  stagedStates,
  workingStates,
  type BaselineDiffStates,
} from './repositoryDecoration.js'
import {
  probeGitCommit,
  resolveGitCommitInfo,
  type GitBaselineInfo,
  type GitBaselineStore,
} from './baselineStore.js'
import { debounce, throttle, timeout } from './async.js'
import { RepositoryWatcher } from './repositoryWatcher.js'
import { RepositoryWorktrees } from './repositoryWorktrees.js'
import { hasSubmodules, SUBMODULE_UPDATE_ARGS } from './submoduleSync.js'
import { autoSyncWorktreesAfterPull } from './worktreeAutoSync.js'
import {
  GIT_COMMIT_INPUT_COMMAND,
  gitCommitActions,
  gitPrimaryInputCommand,
  type FetchOptions,
  type RefreshOptions,
  type RepositoryOptions,
  type RepoStatus,
  type DiscardTarget,
} from './repositoryTypes.js'

export { parseWorktrees, type WorktreeInfo } from './worktreeParser.js'
export {
  gitPrimaryInputCommand,
  classifyWorktreeRemoveFailure,
  type RepoStatus,
  type WorktreeRemoveFailure,
} from './repositoryTypes.js'

const SPREADSHEET_EXTS = ['.xlsx', '.xls', '.xlsm', '.csv']

const AUTO_REFRESH_DEBOUNCE_MS = 1000
const AUTO_REFRESH_COOLDOWN_MS = 5000
const AUTO_REFRESH_BLUR_MAX_WAIT_MS = 60_000
const AUTOFETCH_INITIAL_MIN_MS = 3000
const AUTOFETCH_INITIAL_SPREAD_MS = 5000
const AUTOFETCH_JITTER = 0.2

/** git's refusal to push a branch that has no upstream (`builtin/push.c`). git's
 *  diagnostics are pinned to English in gitService so this stays matchable. */
const NO_UPSTREAM_BRANCH = 'has no upstream branch'

/** The persisted `confirmBranchPublish` preference: whether a push that can't
 *  proceed asks before publishing the branch. `activate` seeds it from globalState. */
let confirmBranchPublish = true
let persistBranchPublishConfirmation: (ask: boolean) => void = () => {}

/** Wire the persisted `confirmBranchPublish` preference. Called from `activate`. */
export function initPublishConfirmation(ask: boolean, persist: (ask: boolean) => void): void {
  confirmBranchPublish = ask
  persistBranchPublishConfirmation = persist
}

/** True when a path is a spreadsheet the Excel extension should diff in a webview. */
function isSpreadsheetPath(path: string): boolean {
  const lower = path.toLowerCase()
  return SPREADSHEET_EXTS.some((ext) => lower.endsWith(ext))
}

async function readLocalChangeText(absPath: string): Promise<ChangeSideContent> {
  try {
    const info = await lstat(absPath)
    if (info.isSymbolicLink()) return { kind: 'text', text: await readlink(absPath) }
    if (info.isDirectory()) return { kind: 'unavailable', reason: 'Directory entry' }
    if (info.size > MAX_REVIEW_CONTENT_BYTES) return { kind: 'too-large' }
    return classifyUtf8Bytes(await readFile(absPath))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unavailable', reason: (err as Error).message }
  }
}

export class Repository {
  private readonly _sc: SourceControl
  private readonly _staged: SourceControlResourceGroup
  private readonly _working: SourceControlResourceGroup
  private readonly _baselineGroup: SourceControlResourceGroup
  private readonly _baselineStore: GitBaselineStore | undefined
  private _baselineInfo: GitBaselineInfo | undefined
  /** Hash restored from workspaceState, resolved and validated on next refresh. */
  private _baselinePendingHash: string | undefined
  /** Bumped by every baseline mutation so an in-flight refresh or lookup from
   *  an older intent cannot overwrite the newer baseline state. */
  private _baselineEpoch = 0
  private _baselineRenamedOrigByPath = new Map<string, string>()
  private readonly _watcher: RepositoryWatcher
  private readonly _worktrees: RepositoryWorktrees
  private readonly _changeListeners = new Set<() => void>()
  private _refreshing = false
  private _queued = false
  private _inFlightRefresh: Promise<void> | undefined
  private _syncing = false
  private _fetching = false
  /** Count of in-flight progress operations; while > 0 the sync item shows a spinner. */
  private _busy = 0
  /** Count of in-flight non-read-only git operations; gates the watcher refresh chain. */
  private _operations = 0
  private _busyText: { text: string; kind: 'syncing' | 'spinning' } | undefined
  private _disposed = false
  private _stagedCount = 0
  private _workingCount = 0
  private _branch: string | undefined
  private _ahead = 0
  private _behind = 0
  private _stagedPaths = new Set<string>()
  private _renamedOrigByPath = new Map<string, string>()
  private _autofetchTimer: ReturnType<typeof setTimeout> | undefined
  private _autofetchInitial: ReturnType<typeof setTimeout> | undefined
  /** Set when the latest `git status` exceeded `git.statusLimit`; gates the watcher chain. */
  private _isRepositoryHuge = false
  /** One-shot git-dir probe started at construction; `_doRefresh` awaits it so
   *  the very first button state is worktree-correct and the watcher can retarget. */
  private readonly _gitDirsProbe: Promise<GitDirs | undefined>
  private readonly _disposedPromise: Promise<void>
  private _resolveDisposed!: () => void
  private readonly _onSubmodulesUpdated: (() => void) | undefined
  private readonly _idleWaiters = new Set<() => void>()
  private readonly _updateWhenIdleAndWait = throttle(async () => {
    // The autorefresh read is cross-process RPC; it runs here, after the debounce,
    // so a file storm costs at most one round-trip per second instead of per event.
    const autorefresh = await workspace.getConfiguration('git').get('autorefresh', true)
    if (!autorefresh) {
      this._log?.('[git] skip auto-refresh: git.autorefresh is disabled')
      return
    }
    const ok = await this._whenIdleAndFocused()
    if (!ok) return
    await this.refresh()
    await timeout(AUTO_REFRESH_COOLDOWN_MS)
  })
  private readonly _eventuallyUpdateWhenIdleAndWait = debounce(() => {
    void this._updateWhenIdleAndWait().catch((err) => {
      this._log?.(`[git] auto-refresh failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }, AUTO_REFRESH_DEBOUNCE_MS)

  constructor(
    readonly root: string,
    private readonly _log?: (msg: string) => void,
    opts: RepositoryOptions = {},
  ) {
    this._onSubmodulesUpdated = opts.onSubmodulesUpdated
    this._baselineStore = opts.baselineStore
    this._baselinePendingHash = opts.baselineStore?.get(root)
    this._disposedPromise = new Promise<void>((resolve) => (this._resolveDisposed = resolve))
    this._gitDirsProbe = detectGitDirs(root, this._log)
    this._sc = scm.createSourceControl('git', opts.label ?? 'Git', root)
    this._sc.inputBox.placeholder = localize(
      'git.input.placeholder',
      'Message (Ctrl+Enter to commit)',
    )
    this._sc.acceptInputCommand = GIT_COMMIT_INPUT_COMMAND

    this._staged = this._sc.createResourceGroup(
      'index',
      localize('git.group.staged', 'Staged Changes'),
    )
    this._staged.hideWhenEmpty = true
    this._working = this._sc.createResourceGroup(
      'workingTree',
      localize('git.group.changes', 'Changes'),
    )
    this._baselineGroup = this._sc.createResourceGroup(
      'baseline',
      localize('git.group.baseline', 'Changes vs {0}', { 0: '' }),
    )
    this._baselineGroup.hideWhenEmpty = true

    this._worktrees = new RepositoryWorktrees({
      root,
      ...(this._log !== undefined ? { log: this._log } : {}),
      beginProgress: (text, kind) => this._beginProgress(text, kind),
      endProgress: () => this._endProgress(),
      refresh: () => this.refresh(),
      listBranches: () => this._listBranches(),
      run: (args, label, progress) => this._run(args, label, progress),
    })

    this._watcher = new RepositoryWatcher({
      root,
      onChange: () => this._onWatcherChange(),
      createFileSystemWatcher: (globPattern) => workspace.createFileSystemWatcher(globPattern),
      ...(this._log !== undefined ? { log: this._log } : {}),
    })
    this._watcher.start()
    void this._gitDirsProbe
      .then((dirs) => {
        if (!this._disposed && dirs !== undefined) this._watcher.setGitDirs(dirs)
      })
      .catch((err) => this._log?.(`[git] git-dir probe failed: ${String(err)}`))
    void this._startAutofetch().catch((err) =>
      this._log?.(`[git] autofetch init failed: ${String(err)}`),
    )
  }

  /** Subscribe to branch / sync / busy state changes for the status bar. */
  onDidChange(listener: () => void): Disposable {
    this._changeListeners.add(listener)
    return { dispose: () => this._changeListeners.delete(listener) }
  }

  private _emitChange(): void {
    for (const l of this._changeListeners) l()
  }

  /** Current branch / ahead-behind / busy snapshot for the status bar. */
  get status(): RepoStatus {
    return {
      branch: this._branch,
      ahead: this._ahead,
      behind: this._behind,
      busy: this._busy > 0 ? this._busyText : undefined,
    }
  }

  async refresh(opts?: RefreshOptions): Promise<void> {
    if (this._refreshing) {
      this._queued = true
      // Resolve only once the in-flight pass (which observes the queued flag and
      // runs another round) finishes, so a caller's promise means "the refresh I
      // asked for has actually been served" — the SCM title Refresh button holds
      // its disabled/spinner state for exactly this long.
      await this._inFlightRefresh
      return
    }
    this._refreshing = true
    let shouldFetch = opts?.fetch === true
    const run = (async () => {
      try {
        do {
          this._queued = false
          if (shouldFetch) {
            shouldFetch = false
            await this._fetchRemote(
              opts?.silent !== undefined ? { silent: opts.silent } : undefined,
            )
          }
          await this._doRefresh()
        } while (this._queued && !this._disposed)
      } finally {
        this._refreshing = false
      }
    })()
    this._inFlightRefresh = run
    try {
      await run
    } finally {
      // A new pass may have started (and overwritten the field) between this run
      // settling and the finally running — only clear if it's still ours.
      if (this._inFlightRefresh === run) this._inFlightRefresh = undefined
    }
  }

  private async _doRefresh(): Promise<void> {
    const refreshEpoch = this._baselineEpoch
    const res = await gitExec(
      ['status', '--porcelain=v2', '--branch', '-z', '-uall'],
      this.root,
      this._log,
    )
    if (this._disposed || refreshEpoch !== this._baselineEpoch) return
    if (res.exitCode !== 0) {
      this._log?.(`[git] status failed: ${res.stderr.trim()}`)
      return
    }
    const status = parseStatus(res.stdout)
    const statusLimit = await workspace.getConfiguration('git').get('statusLimit', 10000)
    const files =
      status.files.length > statusLimit ? status.files.slice(0, statusLimit) : status.files
    this._isRepositoryHuge = status.files.length > statusLimit
    if (this._isRepositoryHuge) {
      this._log?.(`[git] status limited to ${statusLimit} entries (${status.files.length} total)`)
    }
    // scm.mergeEditor lives in the provider-neutral scm.* namespace (the core
    // registers it; extensions only read it).
    const mergeEditor = await workspace.getConfiguration('scm').get('mergeEditor', true)

    // A baseline restored from workspaceState is resolved/validated on the first
    // refresh: the commit may have been pruned (rebase/GC) since it was saved.
    if (this._baselinePendingHash !== undefined) {
      const pending = this._baselinePendingHash
      const resolved = await resolveGitCommitInfo(this.root, pending, this._log)
      if (this._disposed || refreshEpoch !== this._baselineEpoch) return
      if (resolved) {
        this._baselinePendingHash = undefined
        this._applyBaselineInfo(resolved, false)
      } else {
        const probe = await probeGitCommit(this.root, pending, this._log)
        if (this._disposed || refreshEpoch !== this._baselineEpoch) return
        if (probe === 'present') {
          this._log?.(`[git] stored baseline ${pending} failed to load; retrying later`)
          return
        }
        if (probe === 'error') {
          this._log?.(`[git] stored baseline ${pending} lookup failed; retrying later`)
          return
        }
        this._log?.(`[git] stored baseline ${pending} is gone; clearing`)
        this._baselinePendingHash = undefined
        this._applyBaselineInfo(undefined, true)
        this._notifyBaselineMissing(pending.slice(0, 7))
      }
    }

    let baseline = this._baselineInfo
    let baselineDiff: BaselineDiffStates | undefined
    if (baseline) {
      const diff = await gitExec(
        ['diff', '--name-status', '--find-renames', '-z', baseline.hash, '--'],
        this.root,
        this._log,
      )
      if (this._disposed || refreshEpoch !== this._baselineEpoch) return
      if (diff.exitCode === 0) {
        baselineDiff = baselineStates(this.root, files, diff.stdout, mergeEditor)
      } else {
        this._log?.(`[git] baseline diff failed: ${diff.stderr.trim()}`)
        const probe = await probeGitCommit(this.root, baseline.hash, this._log)
        if (this._disposed || refreshEpoch !== this._baselineEpoch) return
        if (probe !== 'missing') {
          // Transient failure: keep the baseline and its last good rows; the
          // next refresh retries instead of silently dropping the user's pick.
          this._log?.('[git] baseline diff failed transiently; keeping baseline')
          return
        }
        this._applyBaselineInfo(undefined, true)
        this._notifyBaselineMissing(baseline.shortHash)
        baseline = undefined
      }
    }

    const staged = stagedStates(this.root, files, mergeEditor)
    const working = workingStates(this.root, files, mergeEditor)
    this._stagedCount = staged.length
    this._workingCount = working.length
    const hasChanges = staged.length + working.length > 0
    const gitDirs = await this._gitDirsProbe
    if (this._disposed || refreshEpoch !== this._baselineEpoch) return
    if (gitDirs !== undefined) this._watcher.setGitDirs(gitDirs)
    const isLinkedWorktree = gitDirs?.isLinkedWorktree ?? false
    this._watcher.setUpstream(status.upstream)

    if (baseline && baselineDiff) {
      this._staged.resourceStates = []
      this._working.resourceStates = []
      if (this._working.hideWhenEmpty !== true) this._working.hideWhenEmpty = true
      const label = localize('git.group.baseline', 'Changes vs {0}', { 0: baseline.shortHash })
      if (this._baselineGroup.label !== label) this._baselineGroup.label = label
      const tooltip = `${baseline.shortHash} ${baseline.subject}`
      if (this._baselineGroup.tooltip !== tooltip) this._baselineGroup.tooltip = tooltip
      this._baselineGroup.resourceStates = baselineDiff.states
      this._baselineRenamedOrigByPath = baselineDiff.renamedOrigByPath
      // Publish only now: the renderer invalidates its dirty-diff cache and may
      // call getBaselineContent as soon as it sees the new hash, so the rename
      // map for that hash must already be installed.
      this._publishBaseline(baseline)
      this._sc.count = baselineDiff.states.length
      // Baseline mode is read-only display: the commit box stays inert until the
      // baseline is cleared and the normal HEAD/index groups return.
      this._sc.acceptInputCommand = undefined
      this._sc.acceptInputActions = undefined
      const placeholder = localize(
        'git.input.baselinePlaceholder',
        'Comparing against {0} — clear the baseline to stage or commit',
        { 0: baseline.shortHash },
      )
      if (this._sc.inputBox.placeholder !== placeholder) {
        this._sc.inputBox.placeholder = placeholder
      }
    } else {
      this._staged.resourceStates = staged
      this._working.resourceStates = working
      if (this._working.hideWhenEmpty === true) this._working.hideWhenEmpty = false
      if (this._baselineGroup.resourceStates.length > 0) {
        this._baselineGroup.resourceStates = []
        this._baselineRenamedOrigByPath = new Map()
      }
      if (this._sc.baseline !== undefined) this._sc.baseline = undefined
      this._sc.count = staged.length + working.length
      this._sc.acceptInputCommand = gitPrimaryInputCommand({
        hasChanges,
        branch: status.branch,
        upstream: status.upstream,
        headRevision: status.headRevision,
        ahead: status.ahead,
        behind: status.behind,
        isLinkedWorktree,
      })
      // With changes, offer the full commit split-button (commit / amend / push /
      // sync). With none, the single primary (push/pull/sync) button suffices, so
      // clear the actions to collapse the dropdown.
      this._sc.acceptInputActions = hasChanges ? gitCommitActions() : undefined
      const placeholder = localize('git.input.placeholder', 'Message (Ctrl+Enter to commit)')
      if (this._sc.inputBox.placeholder !== placeholder) {
        this._sc.inputBox.placeholder = placeholder
      }
    }

    this._branch = status.branch
    this._ahead = status.ahead
    this._behind = status.behind
    this._stagedPaths = new Set(
      files.filter((f) => f.kind === 'tracked' && f.index !== '.').map((f) => f.path),
    )
    this._renamedOrigByPath = new Map(
      files
        .filter((f): f is GitFileStatus & { origPath: string } => f.origPath !== undefined)
        .map((f) => [f.path, f.origPath]),
    )
    this._sc.headRevision = status.headRevision
    this._emitChange()
  }

  private _applyBaselineInfo(info: GitBaselineInfo | undefined, persist: boolean): void {
    if (this._baselineInfo?.hash !== info?.hash) this._baselineRenamedOrigByPath = new Map()
    this._baselineInfo = info
    if (persist) this._baselineStore?.set(this.root, info)
    // Clearing takes effect immediately (no rename map to wait for); a newly
    // chosen baseline is published by `_doRefresh` once its rows are ready.
    if (info === undefined && this._sc.baseline !== undefined) this._sc.baseline = undefined
  }

  private _publishBaseline(info: GitBaselineInfo): void {
    if (this._sc.baseline?.hash !== info.hash) this._sc.baseline = info
  }

  private _notifyBaselineMissing(ref: string): void {
    void window.showWarningMessage(
      localize(
        'git.baseline.missing',
        'Baseline commit {0} is no longer available; comparing against HEAD again.',
        { 0: ref },
      ),
    )
  }

  get baseline(): GitBaselineInfo | undefined {
    return this._baselineInfo
  }

  /** True when a baseline is active or still waiting to be restored/validated. */
  get hasBaseline(): boolean {
    return this._baselineInfo !== undefined || this._baselinePendingHash !== undefined
  }

  /** Apply a hash restored from workspaceState (resolved on the next refresh). */
  restoreBaseline(hash: string): void {
    if (hash) this._baselinePendingHash = hash
  }

  /** Set the read-only comparison baseline. Returns false when the ref is unknown. */
  async setBaseline(ref: string): Promise<boolean> {
    const epoch = this._baselineEpoch
    const resolved = await resolveGitCommitInfo(this.root, ref, this._log)
    if (this._disposed || epoch !== this._baselineEpoch) return false
    if (!resolved) {
      const probe = await probeGitCommit(this.root, ref, this._log)
      if (this._disposed || epoch !== this._baselineEpoch) return false
      if (probe === 'missing') {
        void window.showErrorMessage(
          localize('git.baseline.invalid', 'Cannot use "{0}" as the baseline: commit not found.', {
            0: ref,
          }),
        )
      } else {
        this._log?.(`[git] baseline lookup failed for ${ref}`)
        void window.showErrorMessage(
          localize('git.baseline.lookupFailed', 'Cannot look up "{0}" as the baseline.', {
            0: ref,
          }),
        )
      }
      return false
    }
    this._baselineEpoch++
    this._baselinePendingHash = undefined
    this._applyBaselineInfo(resolved, true)
    await this.refresh()
    return true
  }

  async clearBaseline(): Promise<void> {
    if (!this.hasBaseline) return
    this._baselineEpoch++
    this._baselinePendingHash = undefined
    this._applyBaselineInfo(undefined, true)
    await this.refresh()
  }

  /** Pick a recent commit via QuickPick and use it as the baseline. */
  async pickBaseline(): Promise<void> {
    const res = await gitExec(['log', '-n', '200', '--format=%H\x1f%h\x1f%s'], this.root, this._log)
    const items = res.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', shortHash = '', ...subjectParts] = line.split('\x1f')
        return { label: subjectParts.join('\x1f') || shortHash, description: shortHash, hash }
      })
      .filter((item) => item.description !== '' && item.hash !== '')
    if (items.length === 0) {
      void window.showInformationMessage(
        localize('git.baseline.noCommits', 'No commits available.'),
      )
      return
    }
    const picked = await window.showQuickPick(items, {
      title: localize('git.pick.baselineTitle', 'Set baseline commit'),
      placeHolder: localize('git.pick.baselineCommit', 'Select a commit to compare against'),
    })
    if (!picked?.hash) return
    await this.setBaseline(picked.hash)
  }

  /** Show a spinner on the sync item for the duration of an operation. */
  private _beginProgress(text: string, kind: 'syncing' | 'spinning'): void {
    this._busy++
    this._busyText = { text, kind }
    this._emitChange()
  }

  private _endProgress(): void {
    this._busy = Math.max(0, this._busy - 1)
    if (this._busy === 0) this._busyText = undefined
    this._emitChange()
  }

  private _beginOperation(): void {
    this._operations++
  }

  private _endOperation(): void {
    this._operations = Math.max(0, this._operations - 1)
    if (this._operations === 0) this._notifyIdle()
  }

  get hasStagedChanges(): boolean {
    return this._stagedCount > 0
  }

  get hasChanges(): boolean {
    return this._stagedCount > 0 || this._workingCount > 0
  }

  async stage(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return
    await this._run(['add', '--', ...paths], 'stage')
  }

  /**
   * Stage just the change hunk covering current-document lines [startLine, endLine]
   * (1-based), mirroring VSCode's "Stage Change". Diffs the index against the
   * working tree with zero context so each hunk maps 1:1 to a dirty-diff region,
   * keeps the one overlapping the region, and applies it back with
   * `git apply --cached`. Returns whether anything was staged.
   */
  async stageChange(absPath: string, startLine: number, endLine: number): Promise<boolean> {
    const rel = relative(this.root, absPath).replace(/\\/g, '/')
    const diff = await gitExec(['diff', '-U0', '--no-color', '--', rel], this.root, this._log)
    if (diff.exitCode !== 0) {
      await notifyGitFailure('stage change', diff)
      return false
    }
    const patch = selectHunkPatch(diff.stdout, startLine, endLine)
    if (!patch) {
      this._log?.(`stage change: no hunk at lines ${startLine}-${endLine}`)
      return false
    }
    this._beginOperation()
    try {
      const apply = await gitExec(
        ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-'],
        this.root,
        this._log,
        { input: patch },
      )
      if (apply.exitCode !== 0) {
        await notifyGitFailure('stage change', apply)
        return false
      }
    } finally {
      this._endOperation()
    }
    await this.refresh()
    return true
  }

  async stageAll(): Promise<boolean> {
    return this._run(['add', '-A'], 'stage all')
  }

  async unstage(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return
    await this._run(['reset', '-q', 'HEAD', '--', ...paths], 'unstage')
  }

  async unstageAll(): Promise<void> {
    await this._run(['reset', '-q', 'HEAD'], 'unstage all')
  }

  async commit(message: string): Promise<boolean> {
    this._beginOperation()
    this._beginProgress(localize('git.progress.committing', 'Committing…'), 'spinning')
    try {
      const res = await gitExec(['commit', '-m', message], this.root, this._log)
      if (res.exitCode !== 0) {
        await notifyGitFailure('commit', res)
        return false
      }
      return true
    } finally {
      this._endProgress()
      this._endOperation()
      await this.refresh()
    }
  }

  async getLastCommitMessage(): Promise<string> {
    const res = await gitExec(['log', '-1', '--format=%B', 'HEAD'], this.root, this._log)
    return res.exitCode === 0 ? res.stdout.trimEnd() : ''
  }

  async commitAmend(message: string): Promise<boolean> {
    this._beginOperation()
    this._beginProgress(localize('git.progress.amendingCommit', 'Amending commit…'), 'spinning')
    try {
      const res = await gitExec(['commit', '--amend', '-m', message], this.root, this._log)
      if (res.exitCode !== 0) {
        await notifyGitFailure('commit --amend', res)
        return false
      }
      return true
    } finally {
      this._endProgress()
      this._endOperation()
      await this.refresh()
    }
  }

  async undoLastCommit(): Promise<void> {
    const msgRes = await gitExec(['log', '-1', '--format=%B', 'HEAD'], this.root, this._log)
    const lastMessage = msgRes.exitCode === 0 ? msgRes.stdout.trimEnd() : ''
    await this._run(['reset', '--soft', 'HEAD~1'], 'undo last commit', {
      text: localize('git.progress.undoing', 'Undoing…'),
      kind: 'spinning',
    })
    if (lastMessage) this.commitMessage = lastMessage
  }

  async sync(): Promise<void> {
    if (this._syncing) return
    this._syncing = true
    this._beginOperation()
    this._beginProgress(localize('git.progress.syncing', 'Syncing…'), 'syncing')
    try {
      const pull = await gitExec(['pull', '--rebase'], this.root, this._log)
      if (pull.exitCode !== 0) {
        await notifyGitFailure('pull', pull)
        return
      }
      await this._updateSubmodulesIfNeeded()
      await this._syncWorktreesAfterPull()
      const push = await gitExec(['push'], this.root, this._log)
      if (push.exitCode !== 0) {
        await notifyGitFailure('push', push)
      }
    } finally {
      this._syncing = false
      this._endProgress()
      this._endOperation()
      await this.refresh()
    }
  }

  async pull(): Promise<void> {
    const ok = await this._run(['pull'], 'pull', {
      text: localize('git.progress.pulling', 'Pulling…'),
      kind: 'syncing',
    })
    if (ok) await this._afterPull()
  }

  async pullRebase(): Promise<void> {
    const ok = await this._run(['pull', '--rebase'], 'pull (rebase)', {
      text: localize('git.progress.pulling', 'Pulling…'),
      kind: 'syncing',
    })
    if (ok) await this._afterPull()
  }

  async pullAutostash(): Promise<void> {
    const ok = await this._run(['pull', '--rebase', '--autostash'], 'pull (autostash)', {
      text: localize('git.progress.pulling', 'Pulling…'),
      kind: 'syncing',
    })
    if (ok) await this._afterPull()
  }

  private async _afterPull(): Promise<void> {
    await this._updateSubmodulesIfNeeded()
    await this._syncWorktreesAfterPull()
  }

  async push(): Promise<void> {
    await this._run(
      ['push'],
      'push',
      { text: localize('git.progress.pushing', 'Pushing…'), kind: 'syncing' },
      (res) => this._offerPublishUnpublishedBranch(res),
    )
  }

  /**
   * A push git refused because the branch has no upstream offers to publish it
   * instead of the generic failure toast. Returns true when it was handled here.
   */
  private async _offerPublishUnpublishedBranch(res: GitExecResult): Promise<boolean> {
    if (!`${res.stderr}\n${res.stdout}`.includes(NO_UPSTREAM_BRANCH)) return false
    if (confirmBranchPublish) {
      const publish = localize('git.command.publishBranch', 'Publish Branch')
      const never = localize('git.btn.dontAskAgain', "Don't Ask Again")
      const picked = await window.showWarningMessage(
        localize('git.push.noUpstream', 'The branch "{0}" has no remote branch. Publish it now?', {
          0: this._branch ?? '',
        }),
        publish,
        never,
      )
      if (picked !== publish && picked !== never) return true
      if (picked === never) {
        confirmBranchPublish = false
        persistBranchPublishConfirmation(false)
      }
    }
    await this.publishBranch()
    return true
  }

  async pushForce(): Promise<void> {
    const BTN_FORCE_PUSH = localize('git.btn.forcePush', 'Force Push')
    const confirm = await window.showWarningMessage(
      localize(
        'git.push.forceConfirm',
        'Force push to the remote? This overwrites the remote branch history and can discard others’ commits.',
      ),
      BTN_FORCE_PUSH,
    )
    if (confirm !== BTN_FORCE_PUSH) return
    await this._run(['push', '--force-with-lease'], 'push (force)', {
      text: localize('git.progress.pushing', 'Pushing…'),
      kind: 'syncing',
    })
  }

  async pushTo(): Promise<void> {
    const remotes = await this._listRemotes()
    if (remotes.length === 0) {
      void window.showWarningMessage(localize('git.remote.none', 'No remotes configured.'))
      return
    }
    const remote = await window.showQuickPick(remotes, {
      placeHolder: localize('git.pick.remoteToPush', 'Select a remote to push to'),
    })
    if (!remote) return
    await this._run(['push', remote], 'push', {
      text: localize('git.progress.pushing', 'Pushing…'),
      kind: 'syncing',
    })
  }

  async fetch(opts?: FetchOptions): Promise<void> {
    await this._fetchRemote(opts)
    await this.refresh()
  }

  private async _fetchRemote(opts?: FetchOptions): Promise<void> {
    if (this._fetching) return
    this._fetching = true
    this._beginOperation()
    this._beginProgress(localize('git.progress.fetching', 'Fetching…'), 'spinning')
    try {
      const args = opts?.prune ? ['fetch', '--prune'] : ['fetch']
      const res = await gitExec(args, this.root, this._log)
      if (res.exitCode !== 0 && opts?.silent !== true) {
        await notifyGitFailure('fetch', res)
      }
    } finally {
      this._fetching = false
      this._endProgress()
      this._endOperation()
    }
  }

  async stashPush(includeUntracked = false): Promise<void> {
    if (!this.hasChanges) {
      void window.showInformationMessage(
        localize('git.stash.noChanges', 'There are no changes to stash.'),
      )
      return
    }
    const args = includeUntracked ? ['stash', 'push', '-u'] : ['stash', 'push']
    await this._run(args, 'stash')
  }

  async stashApply(pop = false): Promise<void> {
    const ref = await this._pickStash(
      pop
        ? localize('git.pick.stashToPop', 'Select a stash to pop')
        : localize('git.pick.stashToApply', 'Select a stash to apply'),
    )
    if (!ref) return
    const ok = await this._run(
      ['stash', pop ? 'pop' : 'apply', ref],
      pop ? 'stash pop' : 'stash apply',
    )
    if (ok) await this._updateSubmodulesIfNeeded()
  }

  async stashDrop(): Promise<void> {
    const ref = await this._pickStash(localize('git.pick.stashToDrop', 'Select a stash to drop'))
    if (!ref) return
    await this._run(['stash', 'drop', ref], 'stash drop')
  }

  async merge(): Promise<void> {
    const branch = await this._pickBranch(
      localize('git.pick.branchToMerge', 'Select a branch to merge into the current branch'),
    )
    if (!branch) return
    const ok = await this._run(['merge', branch], 'merge')
    if (ok) await this._updateSubmodulesIfNeeded()
  }

  async rebase(): Promise<void> {
    const branch = await this._pickBranch(
      localize('git.pick.branchToRebase', 'Select a branch to rebase onto'),
    )
    if (!branch) return
    const ok = await this._run(['rebase', branch], 'rebase')
    if (ok) await this._updateSubmodulesIfNeeded()
  }

  async renameBranch(): Promise<void> {
    const name = await window.showInputBox({
      prompt: localize('git.input.newBranchName', 'New branch name'),
      ...(this._branch !== undefined ? { value: this._branch } : {}),
    })
    if (!name) return
    await this._run(['branch', '-m', name.trim()], 'rename branch')
  }

  async deleteBranch(): Promise<void> {
    const branches = (await this._listBranches()).filter((b) => b !== this._branch)
    if (branches.length === 0) {
      void window.showInformationMessage(
        localize('git.branch.noOtherToDelete', 'No other branches to delete.'),
      )
      return
    }
    const branch = await window.showQuickPick(branches, {
      placeHolder: localize('git.pick.branchToDelete', 'Select a branch to delete'),
    })
    if (!branch) return
    this._beginOperation()
    try {
      const res = await gitExec(['branch', '-d', branch], this.root, this._log)
      if (res.exitCode !== 0) {
        // Not fully merged — offer a force delete.
        const BTN_DELETE = localize('git.btn.delete', 'Delete')
        const force = await window.showWarningMessage(
          localize(
            'git.branch.notFullyMerged',
            "Branch '{0}' is not fully merged. Delete anyway?",
            {
              0: branch,
            },
          ),
          BTN_DELETE,
        )
        if (force === BTN_DELETE) await this._run(['branch', '-D', branch], 'delete branch')
        return
      }
    } finally {
      this._endOperation()
    }
    await this.refresh()
  }

  async publishBranch(): Promise<void> {
    if (this._branch === undefined) {
      void window.showWarningMessage(localize('git.branch.noneToPublish', 'No branch to publish.'))
      return
    }
    const remotes = await this._listRemotes()
    const [defaultRemote, ...otherRemotes] = remotes
    if (defaultRemote === undefined) {
      void window.showWarningMessage(localize('git.remote.none', 'No remotes configured.'))
      return
    }
    let remote = defaultRemote
    if (otherRemotes.length > 0) {
      const pick = await window.showQuickPick(remotes, {
        placeHolder: localize('git.pick.remote', 'Select a remote'),
      })
      if (!pick) return
      remote = pick
    }
    await this._run(['push', '-u', remote, this._branch], 'publish branch', {
      text: localize('git.progress.publishing', 'Publishing…'),
      kind: 'syncing',
    })
  }

  async addRemote(): Promise<void> {
    const name = await window.showInputBox({
      prompt: localize('git.input.remoteName', 'Remote name (e.g. origin)'),
    })
    if (!name) return
    const url = await window.showInputBox({ prompt: localize('git.input.remoteUrl', 'Remote URL') })
    if (!url) return
    await this._run(['remote', 'add', name.trim(), url.trim()], 'add remote')
  }

  async removeRemote(): Promise<void> {
    const remotes = await this._listRemotes()
    if (remotes.length === 0) {
      void window.showInformationMessage(localize('git.remote.none', 'No remotes configured.'))
      return
    }
    const remote = await window.showQuickPick(remotes, {
      placeHolder: localize('git.pick.remoteToRemove', 'Select a remote to remove'),
    })
    if (!remote) return
    await this._run(['remote', 'remove', remote], 'remove remote')
  }

  async createTag(): Promise<void> {
    const name = await window.showInputBox({ prompt: localize('git.input.tagName', 'Tag name') })
    if (!name) return
    await this._run(['tag', name.trim()], 'create tag')
  }

  async deleteTag(): Promise<void> {
    const tags = await this._listTags()
    if (tags.length === 0) {
      void window.showInformationMessage(localize('git.tag.noneToDelete', 'No tags to delete.'))
      return
    }
    const tag = await window.showQuickPick(tags, {
      placeHolder: localize('git.pick.tagToDelete', 'Select a tag to delete'),
    })
    if (!tag) return
    await this._run(['tag', '-d', tag], 'delete tag')
  }

  async submoduleUpdateInit(): Promise<void> {
    const ok = await this._run(SUBMODULE_UPDATE_ARGS, 'submodule update', {
      text: localize('git.progress.updatingSubmodules', 'Updating submodules…'),
      kind: 'spinning',
    })
    if (ok) this._notifySubmodulesUpdated()
  }

  /**
   * Bring submodules to the commit HEAD now points at. Called after every
   * operation that moves HEAD and refreshes the working tree, so a submodule's
   * checkout never silently lags its recorded gitlink.
   */
  private async _updateSubmodulesIfNeeded(): Promise<void> {
    const enabled = await workspace.getConfiguration('git').get('autoUpdateSubmodules', true)
    if (!enabled) {
      this._log?.('[git] skip submodule update: git.autoUpdateSubmodules is disabled')
      return
    }
    if (!(await hasSubmodules(this.root))) return
    const ok = await this._run(SUBMODULE_UPDATE_ARGS, 'submodule update', {
      text: localize('git.progress.updatingSubmodules', 'Updating submodules…'),
      kind: 'spinning',
    })
    if (ok) this._notifySubmodulesUpdated()
  }

  /**
   * Fire the host's post-submodule-update hook. It runs on the tail of an already
   * finished operation, so a throw here must not turn a successful pull/checkout
   * into a reported failure.
   */
  private _notifySubmodulesUpdated(): void {
    try {
      this._onSubmodulesUpdated?.()
    } catch (err) {
      this._log?.(
        `[git] onSubmodulesUpdated failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async submoduleSync(): Promise<void> {
    const ok = await this._run(['submodule', 'sync', '--recursive'], 'submodule sync')
    if (ok) this._notifySubmodulesUpdated()
  }

  /**
   * Fast-forward the repository's other worktrees to the commit this pull landed
   * on. Only clean worktrees whose HEAD is an ancestor of it are moved; see
   * worktreeSync.ts for the rules. The sync + report live in worktreeAutoSync.ts
   * so the Git Graph pull command can reuse them; the progress shell stays here.
   */
  private async _syncWorktreesAfterPull(): Promise<void> {
    this._beginOperation()
    this._beginProgress(localize('git.progress.syncingWorktrees', 'Syncing worktrees…'), 'spinning')
    try {
      await autoSyncWorktreesAfterPull(this.root, 'HEAD', this._log)
    } finally {
      this._endProgress()
      this._endOperation()
    }
  }

  async discard(path: string, untracked: boolean): Promise<void> {
    await this.discardPaths([{ path, untracked }])
  }

  /** Discard a batch: one `checkout` for tracked paths, one `clean -f` for
   *  untracked paths, then a single refresh. The two kinds cannot share a
   *  command: `checkout` aborts when any pathspec is untracked. */
  async discardPaths(targets: readonly DiscardTarget[]): Promise<void> {
    if (targets.length === 0) return
    const tracked: string[] = []
    const untracked: string[] = []
    for (const target of targets) {
      if (target.untracked) untracked.push(target.path)
      else tracked.push(target.path)
    }
    this._beginOperation()
    try {
      if (tracked.length > 0) {
        const checkout = await gitExec(['checkout', '--', ...tracked], this.root, this._log)
        if (checkout.exitCode !== 0) await notifyGitFailure('discard', checkout)
      }
      if (untracked.length > 0) {
        const clean = await gitExec(['clean', '-f', '--', ...untracked], this.root, this._log)
        if (clean.exitCode !== 0) await notifyGitFailure('discard', clean)
      }
    } finally {
      this._endOperation()
      await this.refresh()
    }
  }

  /** Discard every change under a directory — restore tracked files and remove untracked ones. */
  async discardFolder(path: string): Promise<void> {
    // A folder may hold both tracked and untracked changes; `checkout` restores
    // the former (and harmlessly errors when there's nothing tracked to restore,
    // hence no error surfacing here), `clean -fd` removes the latter.
    this._beginOperation()
    try {
      await gitExec(['checkout', '--', path], this.root, this._log)
      const clean = await gitExec(['clean', '-fd', '--', path], this.root, this._log)
      if (clean.exitCode !== 0) {
        await notifyGitFailure('discard', clean)
      }
    } finally {
      this._endOperation()
    }
    await this.refresh()
  }

  async discardAll(): Promise<void> {
    const BTN_DISCARD_ALL = localize('git.btn.discardAll', 'Discard All Changes')
    const confirm = await window.showWarningMessage(
      localize(
        'git.discard.allConfirm',
        'Discard all changes in the working tree? This cannot be undone.',
      ),
      BTN_DISCARD_ALL,
    )
    if (confirm !== BTN_DISCARD_ALL) return
    this._beginOperation()
    let checkoutOk = false
    try {
      const checkout = await gitExec(['checkout', '--', '.'], this.root, this._log)
      if (checkout.exitCode !== 0) {
        await notifyGitFailure('discard', checkout)
      } else {
        checkoutOk = true
      }
      await gitExec(['clean', '-fd'], this.root, this._log)
    } finally {
      this._endOperation()
    }
    await this.refresh()
    if (checkoutOk) await this._updateSubmodulesIfNeeded()
  }

  async checkout(): Promise<void> {
    const pick = await this._pickBranch(
      localize('git.pick.branchToCheckout', 'Select a branch to checkout'),
    )
    if (!pick) return
    const ok = await this._run(['checkout', pick], 'checkout')
    if (ok) await this._updateSubmodulesIfNeeded()
  }

  async createBranch(): Promise<void> {
    const name = await window.showInputBox({
      prompt: localize('git.input.newBranchName', 'Name of the new branch'),
    })
    if (!name) return
    const ok = await this._run(['checkout', '-b', name.trim()], 'create branch')
    if (ok) await this._updateSubmodulesIfNeeded()
  }

  // --- worktrees: delegated to RepositoryWorktrees (constructed with this repo
  //     as its narrow host so it reuses progress + refresh + branch listing). ---

  createWorktree(): Promise<void> {
    return this._worktrees.createWorktree()
  }

  openWorktree(newWindow: boolean): Promise<void> {
    return this._worktrees.openWorktree(newWindow)
  }

  deleteWorktree(): Promise<void> {
    return this._worktrees.deleteWorktree()
  }

  removeWorktreeAt(path: string, label: string): Promise<void> {
    return this._worktrees.removeWorktreeAt(path, label)
  }

  /**
   * Unified diff to commit, mirroring VSCode commit semantics: staged changes
   * when anything is staged (`git diff --cached`), otherwise all tracked
   * working-tree changes (`git diff`). Untracked files are excluded — they carry
   * no diff git can produce without staging.
   */
  async getCommitDiff(): Promise<string> {
    const staged = await gitExec(['diff', '--cached'], this.root, this._log)
    if (staged.exitCode === 0 && staged.stdout.trim()) return staged.stdout
    const working = await gitExec(['diff'], this.root, this._log)
    return working.exitCode === 0 ? working.stdout : ''
  }

  /**
   * Structured context for AI commit-message generation, mirroring VSCode: the
   * staged file set when anything is staged, otherwise working-tree changes plus
   * untracked files (read as synthetic "new file" patches). Each file diff is
   * truncated; recent repository / author commit subjects are included so the
   * model can learn this repo's style.
   */
  async getCommitGenerationContext(): Promise<CommitGenContext> {
    const statusRes = await gitExec(
      ['status', '--porcelain=v2', '--branch', '-z', '-uall'],
      this.root,
      this._log,
    )
    const status = parseStatus(statusRes.exitCode === 0 ? statusRes.stdout : '')
    const entries = selectChangedFiles(status.files)

    const [files, recentCommits, userCommits] = await Promise.all([
      Promise.all(entries.map(async (e) => ({ path: e.path, diff: await this._entryDiff(e) }))),
      this._recentSubjects(),
      this._authorSubjects(),
    ])

    return {
      repoName: basename(this.root),
      branch: status.branch,
      recentCommits,
      userCommits,
      files: files.filter((f) => f.diff.trim().length > 0),
    }
  }

  private async _entryDiff(entry: ChangeEntry): Promise<string> {
    if (entry.source === 'untracked') {
      const abs = join(this.root, entry.path)
      try {
        const info = await stat(abs)
        if (info.size > MAX_UNTRACKED_READ_BYTES) {
          return `[untracked file omitted: ${entry.path} (${info.size} bytes)]`
        }
        return truncateFileDiff(buildUntrackedPatch(entry.path, await readFile(abs, 'utf8')))
      } catch {
        return ''
      }
    }
    const args =
      entry.source === 'index' ? ['diff', '--cached', '--', entry.path] : ['diff', '--', entry.path]
    const res = await gitExec(args, this.root, this._log)
    return res.exitCode === 0 ? truncateFileDiff(res.stdout) : ''
  }

  private async _recentSubjects(): Promise<string[]> {
    const res = await gitExec(['log', '-5', '--format=%s'], this.root, this._log)
    return this._splitSubjects(res.exitCode === 0 ? res.stdout : '')
  }

  private async _authorSubjects(): Promise<string[]> {
    const name = await gitExec(['config', 'user.name'], this.root, this._log)
    const author = name.exitCode === 0 ? name.stdout.trim() : ''
    if (!author) return []
    const res = await gitExec(
      ['log', `--author=${author}`, '-5', '--format=%s'],
      this.root,
      this._log,
    )
    return this._splitSubjects(res.exitCode === 0 ? res.stdout : '')
  }

  private _splitSubjects(raw: string): string[] {
    return raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  }

  /** The file's content at HEAD, or null when it has no HEAD revision (new / untracked). */
  async getHeadContent(absPath: string): Promise<string | null> {
    const rel = relative(this.root, absPath).replace(/\\/g, '/')
    const head = await gitExec(['show', `HEAD:${rel}`], this.root, this._log)
    return head.exitCode === 0 ? head.stdout : null
  }

  /** The file's content at the active baseline commit, or null when absent. */
  async getBaselineContent(absPath: string): Promise<string | null> {
    const baseline = this._baselineInfo
    if (!baseline) return null
    const rel = relative(this.root, absPath).replace(/\\/g, '/')
    const orig = this._baselineRenamedOrigByPath.get(rel) ?? rel
    const res = await gitExec(['show', `${baseline.hash}:${orig}`], this.root, this._log)
    return res.exitCode === 0 ? res.stdout : null
  }

  /**
   * Whether a change operation compares against the baseline commit. Explicit
   * `index` / `workingTree` groups keep their HEAD/index semantics (write
   * operations); an omitted group means the unified Open Changes flow.
   */
  private _usesBaseline(scmGroupId?: string): boolean {
    if (!this._baselineInfo) return false
    return scmGroupId === 'baseline' || (scmGroupId !== 'index' && scmGroupId !== 'workingTree')
  }

  private _baselineSpec(rel: string, scmGroupId?: string): string {
    if (this._usesBaseline(scmGroupId) && this._baselineInfo) {
      const orig = this._baselineRenamedOrigByPath.get(rel) ?? rel
      return `${this._baselineInfo.hash}:${orig}`
    }
    return scmGroupId === 'workingTree' && this._stagedPaths.has(rel)
      ? `:0:${rel}`
      : `${this._sc.headRevision || 'HEAD'}:${this._renamedOrigByPath.get(rel) ?? rel}`
  }

  async getChangeContent(req: ScmChangeContentRequest): Promise<ScmChangeContentResult> {
    const rel = relative(this.root, req.resourceUri).replace(/\\/g, '/')
    const [baseline, current] = await Promise.all([
      readGitBlob(this.root, this._baselineSpec(rel, req.groupId), this._log),
      req.groupId === 'index'
        ? readGitBlob(this.root, `:0:${rel}`, this._log)
        : readLocalChangeText(req.resourceUri),
    ])
    return mergeChangeContentSides(baseline, current)
  }

  /**
   * The subset of `absPaths` that gitignore-style rules exclude, returned in the
   * exact input string form. One batched `check-ignore --stdin -z` per call; exit
   * code 1 means "none ignored" (not an error), anything else unexpected degrades
   * to "none ignored" so callers never filter on a broken answer.
   */
  async checkIgnore(absPaths: readonly string[]): Promise<string[]> {
    const byRel = new Map<string, string>()
    for (const abs of absPaths) {
      const rel = relative(this.root, abs).replace(/\\/g, '/')
      if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) continue
      byRel.set(rel, abs)
    }
    if (byRel.size === 0) return []
    const res = await gitExec(['check-ignore', '--stdin', '-z'], this.root, this._log, {
      input: `${[...byRel.keys()].join('\0')}\0`,
    })
    if (res.exitCode !== 0) {
      if (res.exitCode !== 1) {
        this._log?.(`check-ignore failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
      }
      return []
    }
    return res.stdout
      .split('\0')
      .filter(Boolean)
      .map((rel) => byRel.get(rel) ?? rel)
  }

  /**
   * Open a diff for the file. The SCM group decides the baseline: staged rows
   * compare HEAD ↔ index (read-only snapshot), unstaged rows compare index ↔
   * working tree when the path is also staged, else HEAD ↔ working tree.
   */
  async openChange(
    absPath: string,
    pinned = false,
    preserveFocus = false,
    openTarget?: 'side' | 'newWindow',
    editorGroupId?: number,
    scmGroupId?: string,
  ): Promise<void> {
    const rel = relative(this.root, absPath).replace(/\\/g, '/')
    // Spreadsheets can't diff as text: route them to the Excel extension's
    // webview diff (baseline blob vs current bytes), if that extension is present.
    if (isSpreadsheetPath(absPath)) {
      await this._openSpreadsheetChange(
        absPath,
        rel,
        pinned,
        preserveFocus,
        openTarget,
        editorGroupId,
        scmGroupId,
      )
      return
    }
    const usesBaseline = this._usesBaseline(scmGroupId)
    const staged = !usesBaseline && scmGroupId === 'index'
    const title = this._changeTitle(absPath, staged, usesBaseline)
    const originalUri = pathToFileURL(absPath).href
    const openPending = (): Promise<unknown> =>
      commands.executeCommand('_workbench.openPendingDiff', {
        title,
        originalUri,
        pinned,
        preserveFocus,
        openableUri: originalUri,
        label: `Fetching changes for ${basename(absPath)}…`,
        ...(editorGroupId !== undefined ? { groupId: editorGroupId } : {}),
        ...(openTarget ? { openTarget } : {}),
      })
    const closePending = (errorMessage?: string): Promise<unknown> =>
      commands.executeCommand('_workbench.closePendingDiff', {
        originalUri,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      })
    await openPending()
    try {
      const head = await gitExec(
        ['show', this._baselineSpec(rel, scmGroupId)],
        this.root,
        this._log,
      )
      let modified: string | undefined
      if (staged) {
        const index = await gitExec(['show', `:0:${rel}`], this.root, this._log)
        modified = index.exitCode === 0 ? index.stdout : undefined
      } else {
        try {
          modified = await readFile(absPath, 'utf8')
        } catch {
          modified = undefined // deleted in the working tree
        }
      }
      // No baseline and the file is on disk: a new/untracked file. There is no
      // left side to diff, so open the source file instead of a blank-left diff.
      if (!staged && head.exitCode !== 0 && modified !== undefined) {
        await closePending()
        await this._openSourceFile(absPath, pinned, preserveFocus, openTarget, editorGroupId)
        return
      }
      const original = head.exitCode === 0 ? head.stdout : ''
      await commands.executeCommand('_workbench.openDiff', {
        title,
        originalUri,
        original,
        modified: modified ?? '',
        pinned,
        preserveFocus,
        openableUri: originalUri,
        liveModified: !staged,
        ...(editorGroupId !== undefined ? { groupId: editorGroupId } : {}),
        ...(openTarget ? { openTarget } : {}),
      })
    } catch (error) {
      await closePending(
        `Failed to open changes for ${basename(absPath)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /** Tab title for a change diff: which comparison the right side is against. */
  private _changeTitle(absPath: string, staged: boolean, usesBaseline: boolean): string {
    const side = usesBaseline
      ? localize('git.diff.baselineSide', 'Relative to {0}', {
          0: this._baselineInfo?.shortHash ?? 'baseline',
        })
      : staged
        ? 'Staged'
        : 'Working Tree'
    return `${basename(absPath)} (${side})`
  }

  /** Open the real working-tree file (new/untracked changes have no diff side). */
  private async _openSourceFile(
    absPath: string,
    pinned: boolean,
    preserveFocus: boolean,
    openTarget?: 'side' | 'newWindow',
    editorGroupId?: number,
  ): Promise<void> {
    await commands.executeCommand('_workbench.openFile', absPath, {
      pinned,
      preserveFocus,
      // Route images/spreadsheets through the editor resolver, not FileEditor.
      viaResolver: true,
      ...(editorGroupId !== undefined ? { groupId: editorGroupId } : {}),
      ...(openTarget ? { openTarget } : {}),
    })
  }

  /**
   * Open a spreadsheet's baseline revision vs current content as a webview diff
   * (the Excel extension renders it). Bytes go by value, base64-encoded; blobs
   * are read binary so xlsx isn't corrupted by UTF-8 decoding.
   */
  private async _openSpreadsheetChange(
    absPath: string,
    rel: string,
    pinned: boolean,
    preserveFocus: boolean,
    openTarget?: 'side' | 'newWindow',
    editorGroupId?: number,
    scmGroupId?: string,
  ): Promise<void> {
    const usesBaseline = this._usesBaseline(scmGroupId)
    const staged = !usesBaseline && scmGroupId === 'index'
    const head = await gitExecBinary(
      ['show', this._baselineSpec(rel, scmGroupId)],
      this.root,
      this._log,
    )
    let modified: Buffer | undefined
    if (staged) {
      const index = await gitExecBinary(['show', `:0:${rel}`], this.root, this._log)
      modified = index.exitCode === 0 ? index.stdout : undefined
    } else {
      try {
        modified = await readFile(absPath)
      } catch {
        modified = undefined // deleted in the working tree
      }
    }
    // New/untracked workbook: no baseline side to compare. Open the file itself
    // (the resolver routes it to the Excel custom editor).
    if (!staged && head.exitCode !== 0 && modified !== undefined) {
      await this._openSourceFile(absPath, pinned, preserveFocus, openTarget, editorGroupId)
      return
    }
    const original = head.exitCode === 0 ? head.stdout : Buffer.alloc(0)
    await commands.executeCommand('_workbench.openWebviewDiff', {
      viewType: 'universe.excel',
      title: this._changeTitle(absPath, staged, usesBaseline),
      leftUri: pathToFileURL(absPath).href,
      rightUri: pathToFileURL(absPath).href,
      leftBase64: original.toString('base64'),
      rightBase64: (modified ?? Buffer.alloc(0)).toString('base64'),
      pinned,
      preserveFocus,
      ...(editorGroupId !== undefined ? { groupId: editorGroupId } : {}),
      ...(openTarget ? { openTarget } : {}),
    })
  }

  /**
   * Open the 3-way merge editor for a conflicted file. Reads the three git merge
   * stages (`:1:` base, `:2:` ours/HEAD, `:3:` theirs/MERGE_HEAD) plus the
   * working-tree content (markers intact) as the result seed, and labels the two
   * sides from the HEAD / MERGE_HEAD commit subjects.
   */
  async openMergeEditor(absPath: string, openTarget?: 'side' | 'newWindow'): Promise<void> {
    const rel = relative(this.root, absPath).replace(/\\/g, '/')
    const [base, current, incoming] = await Promise.all([
      this._showStage(`:1:${rel}`),
      this._showStage(`:2:${rel}`),
      this._showStage(`:3:${rel}`),
    ])
    let merged = ''
    try {
      merged = await readFile(absPath, 'utf8')
    } catch {
      merged = ''
    }
    const [currentLabel, incomingLabel] = await Promise.all([
      this._mergeSideLabel('HEAD'),
      this._mergeSideLabel('MERGE_HEAD'),
    ])
    await commands.executeCommand('_workbench.openMergeEditor', {
      path: absPath,
      base,
      current,
      incoming,
      merged,
      currentLabel,
      incomingLabel,
      ...(openTarget ? { openTarget } : {}),
    })
  }

  /** Content of a git object path (e.g. `:2:foo.ts`), or '' when it doesn't exist. */
  private async _showStage(spec: string): Promise<string> {
    const res = await gitExec(['show', spec], this.root, this._log)
    return res.exitCode === 0 ? res.stdout : ''
  }

  /** A `<ref-name>: <subject>` label for a merge side, or '' when unavailable. */
  private async _mergeSideLabel(ref: string): Promise<string> {
    const subject = await gitExec(['log', '-1', '--format=%s', ref], this.root, this._log)
    const name = await gitExec(['rev-parse', '--abbrev-ref', ref], this.root, this._log)
    const shortRef = name.exitCode === 0 ? name.stdout.trim() : ''
    const label = shortRef && shortRef !== 'HEAD' ? shortRef : ref
    const text = subject.exitCode === 0 ? subject.stdout.trim() : ''
    return text ? `${label}: ${text}` : ''
  }

  private async _run(
    args: readonly string[],
    label: string,
    progress?: { text: string; kind: 'syncing' | 'spinning' },
    /** Handles a non-zero exit; return true when it took over the notification. */
    onFailure?: (res: GitExecResult) => Promise<boolean>,
  ): Promise<boolean> {
    this._beginOperation()
    if (progress) this._beginProgress(progress.text, progress.kind)
    let ok = false
    try {
      const res = await gitExec(args, this.root, this._log)
      if (res.exitCode !== 0) {
        const handled = onFailure !== undefined && (await onFailure(res))
        if (!handled) await notifyGitFailure(label, res)
      } else {
        ok = true
      }
    } finally {
      if (progress) this._endProgress()
      this._endOperation()
      await this.refresh()
    }
    return ok
  }

  private async _listBranches(): Promise<string[]> {
    const res = await gitExec(['branch', '--format=%(refname:short)'], this.root, this._log)
    return res.stdout
      .split('\n')
      .map((b) => b.trim())
      .filter(Boolean)
  }

  private async _listRemotes(): Promise<string[]> {
    const res = await gitExec(['remote'], this.root, this._log)
    return res.stdout
      .split('\n')
      .map((r) => r.trim())
      .filter(Boolean)
  }

  private async _listTags(): Promise<string[]> {
    const res = await gitExec(['tag'], this.root, this._log)
    return res.stdout
      .split('\n')
      .map((t) => t.trim())
      .filter(Boolean)
  }

  private async _pickBranch(placeHolder: string): Promise<string | undefined> {
    const branches = await this._listBranches()
    if (branches.length === 0) {
      void window.showInformationMessage(
        localize('git.branch.noneAvailable', 'No branches available.'),
      )
      return undefined
    }
    return window.showQuickPick(branches, { placeHolder })
  }

  /** Show the stash list as a rich quick pick; resolves to the chosen `stash@{n}` ref. */
  private async _pickStash(placeHolder: string): Promise<string | undefined> {
    const res = await gitExec(['stash', 'list', '--format=%gd%x1f%s'], this.root, this._log)
    const stashes = res.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, subject] = line.split('\x1f')
        return { ref: ref ?? '', label: subject ?? ref ?? '' }
      })
      .filter((s) => s.ref)
    if (stashes.length === 0) {
      void window.showInformationMessage(localize('git.stash.none', 'No stashes.'))
      return undefined
    }
    const pick = await window.showQuickPick(
      stashes.map((s) => ({ label: s.label, description: s.ref })),
      { placeHolder },
    )
    return pick?.description
  }

  private async _startAutofetch(): Promise<void> {
    const config = workspace.getConfiguration('git')
    const enabled = await config.get('autofetch', true)
    if (!enabled || this._disposed) return
    const period = await config.get('autofetchPeriod', 180)
    if (this._disposed) return
    const ms = Math.max(30, period) * 1000
    // Stagger the first fetch and each subsequent period so many windows/repos
    // don't all hit the network at once. Failures are logged, not toasted.
    this._autofetchInitial = setTimeout(
      () => void this._runAutofetch(ms),
      AUTOFETCH_INITIAL_MIN_MS + Math.random() * AUTOFETCH_INITIAL_SPREAD_MS,
    )
  }

  /** Run one autofetch cycle (deferring to window focus), then schedule the next. */
  private async _runAutofetch(ms: number): Promise<void> {
    try {
      if (!window.state.focused) {
        this._log?.('[git] autofetch deferred: window unfocused')
        await this._nextWindowFocus()
        if (this._disposed) return
        this._log?.('[git] autofetch catch-up: window refocused')
      }
      await this.fetch({ silent: true })
    } catch (err) {
      this._log?.(`[git] autofetch failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (!this._disposed) {
        this._autofetchTimer = setTimeout(
          () => void this._runAutofetch(ms),
          ms * (1 - AUTOFETCH_JITTER / 2 + Math.random() * AUTOFETCH_JITTER),
        )
      }
    }
  }

  private _onWatcherChange(): void {
    this._onFileChange()
  }

  /**
   * Watcher-driven entry point: synchronous, zero-RPC short-circuits only. The
   * autorefresh config read is cross-process RPC, so it lives after the debounce.
   */
  private _onFileChange(): void {
    if (this._disposed) return
    if (this._isRepositoryHuge) {
      this._log?.('[git] skip auto-refresh: repository exceeds git.statusLimit')
      return
    }
    if (!this._isOperationsIdle()) {
      this._log?.('[git] skip auto-refresh: a git operation is in progress')
      return
    }
    this._eventuallyUpdateWhenIdleAndWait()
  }

  private _isOperationsIdle(): boolean {
    return this._operations === 0
  }

  /** Resolve once idle; while busy, wait for the next operation to finish. */
  private async _whenIdleAndFocused(): Promise<boolean> {
    while (!this._disposed) {
      if (!this._isOperationsIdle()) {
        await this._nextOperationEnd()
        continue
      }
      if (window.state.focused) return true
      const focused = await this._nextWindowFocus(AUTO_REFRESH_BLUR_MAX_WAIT_MS)
      if (this._disposed) return false
      if (focused) return true
      this._log?.('[git] auto-refresh: window unfocused for too long; refreshing anyway')
      return true
    }
    return false
  }

  private _nextOperationEnd(): Promise<void> {
    return new Promise((resolve) => {
      this._idleWaiters.add(resolve)
    })
  }

  private _notifyIdle(): void {
    for (const waiter of this._idleWaiters) waiter()
    this._idleWaiters.clear()
  }

  private _nextWindowFocus(maxWaitMs?: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (focused: boolean) => {
        if (settled) return
        settled = true
        sub.dispose()
        if (timer !== undefined) clearTimeout(timer)
        resolve(focused)
      }
      const sub = window.onDidChangeWindowState((state) => {
        if (state.focused) done(true)
      })
      if (maxWaitMs !== undefined) timer = setTimeout(() => done(false), maxWaitMs)
      void this._disposedPromise.then(() => done(false))
    })
  }

  get commitMessage(): string {
    return this._sc.inputBox.value
  }
  set commitMessage(value: string) {
    this._sc.inputBox.value = value
  }

  basename(path: string): string {
    return basename(path)
  }

  dispose(): void {
    this._disposed = true
    this._resolveDisposed()
    this._eventuallyUpdateWhenIdleAndWait.cancel()
    this._updateWhenIdleAndWait.cancel()
    this._notifyIdle()
    this._watcher.dispose()
    if (this._autofetchInitial) clearTimeout(this._autofetchInitial)
    if (this._autofetchTimer) clearTimeout(this._autofetchTimer)
    this._changeListeners.clear()
    this._sc.dispose()
  }
}
