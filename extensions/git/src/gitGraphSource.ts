/**
 * Git Graph data source. Pulls the commit DAG, refs and HEAD via `gitExec` and
 * assembles the JSON the renderer's Git Graph view needs. Read-only: no command
 * here mutates the repository.
 *
 * The single source of truth for these shapes is `@universe-editor/extensions-common`.
 * We alias its `GitGraph*Dto` types to the local (`Dto`-less) names this file has
 * always used, importing them as `import type` so this esbuild-bundled extension
 * doesn't pull that package (and its platform dep) into its bundle — a wire-field
 * rename in extensions-common then breaks this extension's compile immediately.
 */
import { basename, join } from 'node:path'
import {
  MAX_REVIEW_CONTENT_BYTES,
  classifyUtf8Bytes,
  mergeChangeContentSides,
  type ChangeSideContent,
  type CommitFileDiffContent,
  type GitGraphTagDto,
  type GitGraphRemoteDto,
  type GitGraphStashDto,
  type GitGraphWorktreeDto,
  type GitGraphRepoDto,
  type GitGraphBranchDto,
  type GitGraphBaselineDto,
  type GitGraphCommitDto,
  type GitGraphLoadOptions as GitGraphLoadOptionsDto,
  type GitGraphLoadResult as GitGraphLoadResultDto,
  type GitGraphFileChangeDto,
  type GitGraphCommitDetailsDto,
  type GitGraphCommitResolutionDto,
  type GitGraphFileDiffRequest as GitGraphFileDiffRequestDto,
  type ShowCommitChangesPayload,
} from '@universe-editor/extensions-common'
import { gitExec, gitExecBinary } from './gitService.js'
import {
  FIELD,
  buildLogArgs,
  buildQueryRevArgs,
  isBranchRefName,
  mapLogRecord,
  type LogRefs,
} from './gitLogStream.js'
import { discoverRepos, type DiscoverOptions } from './repoDiscovery.js'
import { normalizeUriArg } from './extension.js'
import { parseWorktrees } from './worktreeParser.js'
import { norm } from './pathUtil.js'

export type GitGraphTag = GitGraphTagDto
export type GitGraphRemote = GitGraphRemoteDto
export type GitGraphStash = GitGraphStashDto
export type GitGraphWorktree = GitGraphWorktreeDto
export type GitGraphRepo = GitGraphRepoDto
export type GitGraphBranch = GitGraphBranchDto
export type GitGraphCommit = GitGraphCommitDto

/** The wire `GitGraphLoadOptions` plus a host-only field the extension threads
 *  through to mark the current worktree; never crosses the command boundary. */
export type GitGraphLoadOptions = GitGraphLoadOptionsDto & {
  /** Absolute path of the open workspace folder, used to mark the current worktree. */
  workspaceRoot?: string
  /** Active baseline commit of the repo; host-only, injected by the extension. */
  baseline?: GitGraphBaselineDto | null
}

export type GitGraphLoadResult = GitGraphLoadResultDto
export type GitGraphFileChange = GitGraphFileChangeDto
export type GitGraphCommitDetails = GitGraphCommitDetailsDto
export type GitGraphFileDiffRequest = GitGraphFileDiffRequestDto

const OPEN_FILE_DIFF_COMMAND = 'git-graph.openFileDiff'

const HASH_REF = /^[0-9a-fA-F]{7,40}$/
const FULL_HASH = /^[0-9a-f]{40}$/

/** Resolve a (possibly abbreviated) commit hash in one repository. */
export async function resolveCommit(
  root: string,
  ref: string,
  log?: (msg: string) => void,
): Promise<GitGraphCommitResolutionDto> {
  const normalized = ref.trim().toLowerCase()
  if (!HASH_REF.test(normalized)) return { status: 'missing' }
  const verified = await gitExec(['rev-parse', '--verify', `${normalized}^{commit}`], root, log)
  if (verified.exitCode !== 0) {
    return /ambiguous/i.test(verified.stderr) ? { status: 'ambiguous' } : { status: 'missing' }
  }
  const hash = verified.stdout.trim().toLowerCase()
  if (!FULL_HASH.test(hash)) return { status: 'missing' }
  const show = await gitExec(
    ['show', '-s', `--format=%H${FIELD}%an${FIELD}%at${FIELD}%s`, hash],
    root,
    log,
  )
  if (show.exitCode !== 0) return { status: 'missing' }
  const [fullHash, author, at, ...subjectParts] = show.stdout.replace(/\r?\n$/, '').split(FIELD)
  if (!fullHash || !FULL_HASH.test(fullHash)) return { status: 'missing' }
  return {
    status: 'ok',
    hash: fullHash,
    message: subjectParts.join(FIELD),
    author: author ?? '',
    date: Number(at ?? 0),
  }
}

/** The empty tree object — diff base for the very first commit's added files. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export type Log = ((msg: string) => void) | undefined

export interface Refs extends LogRefs {
  head: string | null
  headName: string | null
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key)
  if (existing) existing.push(value)
  else map.set(key, [value])
}

export async function getRefs(root: string, log: Log): Promise<Refs> {
  const heads = new Map<string, string[]>()
  const tags = new Map<string, GitGraphTag[]>()
  const remotes = new Map<string, GitGraphRemote[]>()

  const res = await gitExec(
    [
      'for-each-ref',
      `--format=%(objectname)${FIELD}%(refname)${FIELD}%(*objectname)`,
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    root,
    log,
  )
  if (res.exitCode === 0) {
    for (const line of res.stdout.split('\n')) {
      if (!line) continue
      const [objectName, refName, derefName] = line.split(FIELD)
      if (!objectName || !refName) continue
      if (refName.startsWith('refs/heads/')) {
        push(heads, objectName, refName.slice('refs/heads/'.length))
      } else if (refName.startsWith('refs/remotes/')) {
        const name = refName.slice('refs/remotes/'.length)
        if (name.endsWith('/HEAD')) continue // symbolic origin/HEAD — skip
        const remote = name.includes('/') ? name.slice(0, name.indexOf('/')) : null
        push(remotes, objectName, { name, remote })
      } else if (refName.startsWith('refs/tags/')) {
        // Annotated tags resolve to a tag object; %(*objectname) dereferences to
        // the commit they ultimately point at.
        const target = derefName || objectName
        push(tags, target, {
          name: refName.slice('refs/tags/'.length),
          annotated: Boolean(derefName),
        })
      }
    }
  }

  const headRes = await gitExec(['rev-parse', 'HEAD'], root, log)
  const head = headRes.exitCode === 0 ? headRes.stdout.trim() || null : null
  const nameRes = await gitExec(['symbolic-ref', '--short', '-q', 'HEAD'], root, log)
  const headName = nameRes.exitCode === 0 ? nameRes.stdout.trim() || null : null

  return { head, headName, heads, tags, remotes }
}

export async function getCommits(
  root: string,
  opts: GitGraphLoadOptions,
  log?: (msg: string) => void,
): Promise<GitGraphLoadResult> {
  const max = opts.maxCommits ?? 300
  const args = buildLogArgs({
    ...(opts.order !== undefined ? { order: opts.order } : {}),
    includeRemotes: opts.includeRemotes !== false,
    maxCount: max + 1,
    ...(opts.scopeCommit !== undefined ? { scopeCommit: opts.scopeCommit } : {}),
    ...(opts.branchRefs !== undefined ? { branchRefs: opts.branchRefs } : {}),
  })

  const [res, meta] = await Promise.all([
    gitExec(args, root, log),
    loadGraphMetadata(root, opts, log),
  ])
  const { refs, uncommittedChanges, stashes, worktrees } = meta
  const baseline = meta.baseline

  if (res.exitCode !== 0) {
    // Unborn repo (no commits yet) or other failure — surface an empty graph.
    return {
      commits: [],
      head: refs.head,
      headName: refs.headName,
      moreAvailable: false,
      uncommittedChanges,
      baseline,
    }
  }

  const records = res.stdout.split('\0').filter(Boolean)
  const moreAvailable = records.length > max
  const commits: GitGraphCommit[] = records
    .slice(0, max)
    .map((record) => mapLogRecord(record, refs))

  for (const stash of stashes) mergeByDateDesc(commits, stash)

  // Attach linked working trees to the commit their HEAD points at. Only when the
  // repo actually uses worktrees (>1) — a plain repo shows no worktree badges.
  if (worktrees) {
    for (const commit of commits) {
      const wts = worktrees.get(commit.hash)
      if (wts) commit.worktrees = wts
    }
  }

  return {
    commits,
    head: refs.head,
    headName: refs.headName,
    moreAvailable,
    uncommittedChanges,
    baseline,
  }
}

/** Everything a commit page needs besides the log itself. */
export interface GitGraphMetadata {
  refs: Refs
  uncommittedChanges: number
  stashes: GitGraphCommit[]
  worktrees: Map<string, GitGraphWorktree[]> | null
  baseline: GitGraphBaselineDto | null
}

/**
 * Fetch the metadata that decorates a commit page. The four commands are
 * independent, so the stream can start `git log` immediately and await this
 * once before emitting its first batch.
 */
export async function loadGraphMetadata(
  root: string,
  opts: GitGraphLoadOptions,
  log?: Log,
): Promise<GitGraphMetadata> {
  const branchRefs = opts.branchRefs ?? []
  const baseline = opts.baseline ?? null
  const [refs, uncommittedChanges, stashes, worktrees] = await Promise.all([
    getRefs(root, log),
    countUncommitted(root, log, baseline?.hash),
    opts.scopeCommit === undefined && branchRefs.length === 0
      ? getStashes(root, log)
      : Promise.resolve([]),
    getWorktreesByHash(root, opts.workspaceRoot ?? root, log),
  ])
  return {
    refs: branchRefs.length > 0 ? filterRefsToBranches(refs, branchRefs) : refs,
    uncommittedChanges,
    stashes,
    worktrees,
    baseline,
  }
}

/** Hide refs that belong to branches outside the active branch filter. */
function filterRefsToBranches(refs: Refs, branchRefs: readonly string[]): Refs {
  const heads = new Set<string>()
  const remotes = new Set<string>()
  for (const ref of branchRefs) {
    if (ref.startsWith('refs/heads/')) heads.add(ref.slice('refs/heads/'.length))
    else if (ref.startsWith('refs/remotes/')) remotes.add(ref.slice('refs/remotes/'.length))
  }
  return {
    head: refs.head,
    headName: refs.headName,
    tags: refs.tags,
    heads: pruneMap(refs.heads, (name) => heads.has(name)),
    remotes: pruneMap(refs.remotes, (remote) => remotes.has(remote.name)),
  }
}

function pruneMap<K, V>(map: Map<K, V[]>, keep: (value: V) => boolean): Map<K, V[]> {
  const out = new Map<K, V[]>()
  for (const [key, values] of map) {
    const kept = values.filter(keep)
    if (kept.length > 0) out.set(key, kept)
  }
  return out
}

/** Total commits reachable from the graph's revset (`refs/stash` excluded). */
export async function countCommits(
  root: string,
  opts: GitGraphLoadOptions,
  log?: Log,
): Promise<number> {
  if (opts.scopeCommit === undefined) {
    const verify = await gitExec(['rev-parse', '--verify', '-q', 'HEAD'], root, log)
    if (verify.exitCode !== 0) return 0
  }
  const res = await gitExec(['rev-list', '--count', ...buildQueryRevArgs(opts)], root, log)
  if (res.exitCode !== 0) return 0
  const total = Number(res.stdout.trim())
  return Number.isFinite(total) ? total : 0
}

/**
 * Linked working trees grouped by the (full) commit hash their HEAD points at.
 * Returns null when the repo has at most one working tree, so callers can skip
 * attaching badges to a plain repo. The worktree whose path matches the open
 * workspace folder is flagged `isCurrent`.
 */
export async function getWorktreesByHash(
  root: string,
  currentRoot: string,
  log: Log,
): Promise<Map<string, GitGraphWorktree[]> | null> {
  const res = await gitExec(['worktree', 'list', '--porcelain'], root, log)
  if (res.exitCode !== 0) return null
  const list = parseWorktrees(res.stdout).filter((wt) => !wt.bare)
  if (list.length <= 1) return null

  const current = norm(currentRoot)
  const byHash = new Map<string, GitGraphWorktree[]>()
  for (const wt of list) {
    if (!wt.head) continue
    const entry: GitGraphWorktree = {
      path: wt.path,
      name: basename(wt.path),
      branch: wt.branch ?? null,
      isCurrent: norm(wt.path) === current,
      isMain: wt.isMain,
    }
    push(byHash, wt.head, entry)
  }
  return byHash
}

/**
 * Repositories the Git Graph view can switch between: the root repo plus any
 * submodules, plus independent repos nested in subfolders. Thin wrapper over
 * the shared `discoverRepos`.
 */
export async function getRepos(
  workspaceRoot: string,
  opts: DiscoverOptions,
  log?: (msg: string) => void,
): Promise<GitGraphRepo[]> {
  const { repos } = await discoverRepos(workspaceRoot, opts, log)
  return repos.map(({ root, name }) => ({ root, name }))
}

/** Local branch names, current branch first, for the cherry-pick target picker. */
export async function getBranches(root: string, log?: Log): Promise<string[]> {
  const res = await gitExec(
    ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads'],
    root,
    log,
  )
  if (res.exitCode !== 0) return []
  return res.stdout
    .split('\n')
    .map((b) => b.trim())
    .filter(Boolean)
}

/** Local + remote branches with tip metadata, for the Git Graph branch filter. */
export async function listBranches(root: string, log?: Log): Promise<GitGraphBranch[]> {
  const res = await gitExec(
    [
      'for-each-ref',
      `--format=%(refname)${FIELD}%(objectname)${FIELD}%(committerdate:unix)${FIELD}%(upstream)`,
      'refs/heads',
      'refs/remotes',
    ],
    root,
    log,
  )
  // A failed enumeration is not "no branches": reporting [] would make the
  // renderer treat every saved filter as stale and delete it.
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || 'Failed to list branches')
  }
  const nameRes = await gitExec(['symbolic-ref', '--short', '-q', 'HEAD'], root, log)
  const headName = nameRes.exitCode === 0 ? nameRes.stdout.trim() || null : null
  const branches: GitGraphBranch[] = []
  for (const line of res.stdout.split('\n')) {
    if (!line) continue
    const [refName, objectName, dateStr, upstreamRef] = line.split(FIELD)
    if (!refName || !objectName) continue
    let kind: 'local' | 'remote'
    let name: string
    if (refName.startsWith('refs/heads/')) {
      kind = 'local'
      name = refName.slice('refs/heads/'.length)
    } else if (refName.startsWith('refs/remotes/')) {
      kind = 'remote'
      name = refName.slice('refs/remotes/'.length)
      if (name.endsWith('/HEAD')) continue
    } else {
      continue
    }
    branches.push({
      name,
      fullName: refName,
      kind,
      tip: objectName,
      committerDate: Number(dateStr) || 0,
      upstream:
        kind === 'local' && upstreamRef && isBranchRefName(upstreamRef) ? upstreamRef : null,
      isHead: kind === 'local' && headName === name,
    })
  }
  branches.sort((a, b) => b.committerDate - a.committerDate || a.name.localeCompare(b.name))
  return branches
}

/**
 * Count changed files in the working tree (one porcelain line per path), or
 * relative to `baselineHash` when baseline mode is active (tracked diff entries
 * plus untracked files).
 */
export async function countUncommitted(
  root: string,
  log: Log,
  baselineHash?: string,
): Promise<number> {
  if (!baselineHash) {
    const res = await gitExec(['status', '--porcelain'], root, log)
    if (res.exitCode !== 0) return 0
    return res.stdout.split('\n').filter((l) => l.length > 0).length
  }
  const [diff, untracked] = await Promise.all([
    gitExec(['diff', '--name-status', '--find-renames', '-z', baselineHash, '--'], root, log),
    gitExec(['ls-files', '--others', '--exclude-standard', '-z'], root, log),
  ])
  if (diff.exitCode !== 0) return 0
  const seen = new Set<string>()
  const tokens = diff.stdout.split('\0')
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i]
    if (!token) {
      i++
      continue
    }
    const letter = token.charAt(0)
    if (letter === 'R' || letter === 'C') {
      const path = tokens[i + 2]
      if (path) seen.add(path)
      i += 3
    } else {
      const path = tokens[i + 1]
      if (path) seen.add(path)
      i += 2
    }
  }
  if (untracked.exitCode === 0) {
    for (const path of untracked.stdout.split('\0')) {
      if (path) seen.add(path)
    }
  }
  return seen.size
}

/** Stash entries as graph nodes, connected to the commit they were created on. */
export async function getStashes(root: string, log: Log): Promise<GitGraphCommit[]> {
  const res = await gitExec(
    ['stash', 'list', '-z', `--format=%H${FIELD}%P${FIELD}%gd${FIELD}%ct${FIELD}%s`],
    root,
    log,
  )
  if (res.exitCode !== 0) return []
  const stashes: GitGraphCommit[] = []
  for (const record of res.stdout.split('\0').filter(Boolean)) {
    const [hash, parentsStr, selector, ct, ...subjectParts] = record.split(FIELD)
    if (!hash || !selector) continue
    // A stash is a merge commit; only its first parent (the base commit) is part
    // of the visible history, so drop the index/untracked pseudo-parents.
    const baseHash = parentsStr ? (parentsStr.split(' ').filter(Boolean)[0] ?? '') : ''
    stashes.push({
      hash,
      parents: baseHash ? [baseHash] : [],
      author: '',
      email: '',
      date: Number(ct ?? 0),
      message: subjectParts.join(FIELD),
      heads: [],
      tags: [],
      remotes: [],
      stash: { selector, baseHash },
      worktrees: [],
    })
  }
  return stashes
}

/** Insert a node into a newest-first commit list, ordered by date. */
export function mergeByDateDesc(commits: GitGraphCommit[], node: GitGraphCommit): void {
  let i = 0
  while (i < commits.length && commits[i]!.date >= node.date) i++
  commits.splice(i, 0, node)
}

/** Parse `git diff --name-status -z` output into structured file changes. */
function parseNameStatusZ(out: string): GitGraphFileChange[] {
  const parts = out.split('\0')
  const files: GitGraphFileChange[] = []
  let i = 0
  while (i < parts.length) {
    const token = parts[i]
    if (!token) {
      i++
      continue
    }
    const letter = token.charAt(0)
    if (letter === 'R' || letter === 'C') {
      files.push({ status: letter, path: parts[i + 2] ?? '', oldPath: parts[i + 1] ?? null })
      i += 3
    } else {
      files.push({ status: letter, path: parts[i + 1] ?? '', oldPath: null })
      i += 2
    }
  }
  return files
}

export async function getCommitDetails(
  root: string,
  hash: string,
  log?: (msg: string) => void,
): Promise<GitGraphCommitDetails | null> {
  const fmt = `%H${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%cn${FIELD}%ce${FIELD}%ct${FIELD}%B`
  const res = await gitExec(['show', '-s', `--format=${fmt}`, hash], root, log)
  if (res.exitCode !== 0) return null
  const fields = res.stdout.split(FIELD)
  const parents = (fields[1] ?? '').split(' ').filter(Boolean)
  const body = fields.slice(8).join(FIELD).replace(/\n+$/, '')

  const filesRes =
    parents.length > 0
      ? await gitExec(
          ['diff', '--name-status', '--find-renames', '-z', parents[0]!, hash],
          root,
          log,
        )
      : await gitExec(
          [
            'diff-tree',
            '--root',
            '--no-commit-id',
            '--name-status',
            '--find-renames',
            '-r',
            '-z',
            hash,
          ],
          root,
          log,
        )
  const files = filesRes.exitCode === 0 ? parseNameStatusZ(filesRes.stdout) : []

  return {
    hash: fields[0] ?? hash,
    parents,
    author: fields[2] ?? '',
    authorEmail: fields[3] ?? '',
    authorDate: Number(fields[4] ?? 0),
    committer: fields[5] ?? '',
    committerEmail: fields[6] ?? '',
    committerDate: Number(fields[7] ?? 0),
    body,
    files,
  }
}

export async function compareCommits(
  root: string,
  from: string,
  to: string,
  log?: (msg: string) => void,
): Promise<GitGraphFileChange[]> {
  const res = await gitExec(['diff', '--name-status', '--find-renames', '-z', from, to], root, log)
  return res.exitCode === 0 ? parseNameStatusZ(res.stdout) : []
}

const MISSING_OBJECT =
  /does not exist|not a valid object name|invalid object name|exists on disk, but not in|bad object/i

/** Read one git object side for review (handles missing, submodule gitlink, size cap, binary). */
export async function readGitBlob(
  root: string,
  spec: string,
  log?: (msg: string) => void,
): Promise<ChangeSideContent> {
  const typeRes = await gitExec(['cat-file', '-t', spec], root, log)
  if (typeRes.exitCode !== 0) {
    const err = typeRes.stderr.trim()
    return MISSING_OBJECT.test(err) ? { kind: 'missing' } : { kind: 'unavailable', reason: err }
  }
  const type = typeRes.stdout.trim()
  if (type === 'commit') {
    const hashRes = await gitExec(['rev-parse', spec], root, log)
    return { kind: 'text', text: `Subproject commit ${hashRes.stdout.trim()}` }
  }
  if (type !== 'blob') return { kind: 'unavailable', reason: `Unsupported object type: ${type}` }
  const sizeRes = await gitExec(['cat-file', '-s', spec], root, log)
  const bytes = Number(sizeRes.stdout.trim())
  if (Number.isFinite(bytes) && bytes > MAX_REVIEW_CONTENT_BYTES) return { kind: 'too-large' }
  const blob = await gitExecBinary(['show', spec], root, log)
  if (blob.exitCode !== 0) return { kind: 'unavailable', reason: blob.stderr.trim() }
  return classifyUtf8Bytes(blob.stdout)
}

/** Fetch both sides of a file diff (classified blob contents). */
export async function getFileDiffContent(
  root: string,
  req: GitGraphFileDiffRequest,
  log?: (msg: string) => void,
): Promise<CommitFileDiffContent> {
  const status = req.status.charAt(0)
  const basePath = req.oldPath ?? req.path
  const from = req.fromHash || EMPTY_TREE

  const [baseline, current] = await Promise.all([
    status === 'A'
      ? Promise.resolve<ChangeSideContent>({ kind: 'missing' })
      : readGitBlob(root, `${from}:${basePath}`, log),
    status === 'D'
      ? Promise.resolve<ChangeSideContent>({ kind: 'missing' })
      : readGitBlob(root, `${req.toHash}:${req.path}`, log),
  ])
  return mergeChangeContentSides(baseline, current)
}

/**
 * Build the commit-changes payload for one commit: per-file metadata only (a
 * single file's diff is opened on demand via `git-graph.openFileDiff`). A root
 * commit has no parent, so `fromHash` is empty and the file diff falls back to
 * the empty tree.
 */
export async function buildCommitChangesPayload(
  root: string,
  hash: string,
  log?: (msg: string) => void,
): Promise<ShowCommitChangesPayload | null> {
  const details = await getCommitDetails(root, hash, log)
  if (!details) {
    log?.(`[git] buildCommitChangesPayload: no details for ${hash} in ${root}`)
    return null
  }
  const fromHash = details.parents[0] ?? ''
  const subject = details.body.split('\n', 1)[0] ?? ''
  return {
    providerId: 'git',
    title: `${details.hash.slice(0, 7)} — ${subject}`,
    subtitle: `${details.author} · ${new Date(details.authorDate * 1000).toLocaleString()}`,
    commitRef: details.hash,
    rootUri: root,
    openExternalCommand: OPEN_FILE_DIFF_COMMAND,
    files: details.files.map((f) => ({
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      resourcePath: join(root, f.path),
      args: {
        root,
        fromHash,
        toHash: details.hash,
        path: f.path,
        ...(f.oldPath !== null ? { oldPath: f.oldPath } : {}),
        status: f.status,
      } satisfies GitGraphFileDiffRequest & { root: string },
    })),
    metadata: {
      author: details.author,
      authorDate: details.authorDate,
      message: details.body,
      parents: details.parents,
    },
  }
}

/**
 * Match a caller-supplied file uri (string / Uri-like, any case of path the
 * blame or timeline route passes) against a payload's entries; returns the
 * entry's `path` so the commit-changes view can scroll to that entry, or
 * undefined when the file isn't part of the change set.
 */
export function revealPathForFile(
  payload: ShowCommitChangesPayload,
  fileUri: unknown,
): string | undefined {
  const fsPath = normalizeUriArg(fileUri)
  if (!fsPath) return undefined
  return payload.files.find(
    (entry) => entry.resourcePath !== null && norm(entry.resourcePath) === norm(fsPath),
  )?.path
}
