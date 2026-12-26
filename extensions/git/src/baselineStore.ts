/**
 * Per-repository baseline commit storage + resolution. A baseline commit is the
 * historical commit the read-only SCM / Graph views compare against instead of
 * HEAD; it is persisted in workspaceState keyed by normalized repo root so it
 * survives reloads and stays independent per repo / submodule.
 */
import type { Memento } from '@universe-editor/extension-api'
import { gitExec } from './gitService.js'
import { pathKey } from './pathUtil.js'

export interface GitBaselineInfo {
  readonly hash: string
  readonly shortHash: string
  readonly subject: string
}

const STORAGE_KEY = 'git.baselines'
const FIELD = '\x1f'

export class GitBaselineStore {
  constructor(private readonly _state: Memento) {}

  get(root: string): string | undefined {
    return this._read()[pathKey(root)]
  }

  set(root: string, baseline: GitBaselineInfo | undefined): void {
    const all = this._read()
    const key = pathKey(root)
    if (baseline) all[key] = baseline.hash
    else if (key in all) delete all[key]
    else return
    void this._state.update(STORAGE_KEY, all)
  }

  private _read(): Record<string, string> {
    const raw = this._state.get<Record<string, string>>(STORAGE_KEY)
    const out: Record<string, string> = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') out[key] = value
    }
    return out
  }
}

/** Resolve a ref/hash to its full hash, short hash and subject, or null. */
export async function resolveGitCommitInfo(
  root: string,
  ref: string,
  log?: (msg: string) => void,
): Promise<GitBaselineInfo | null> {
  const res = await gitExec(
    ['show', '-s', `--format=%H${FIELD}%h${FIELD}%s`, `${ref}^{commit}`],
    root,
    log,
  )
  if (res.exitCode !== 0) return null
  const [hash, shortHash, ...subject] = res.stdout.replace(/\r?\n$/, '').split(FIELD)
  if (!hash || !shortHash) return null
  return { hash, shortHash, subject: subject.join(FIELD) }
}

export type GitCommitProbe = 'present' | 'missing' | 'error'

const MISSING_REF =
  /unknown revision|bad revision|bad object|not a valid object name|does not exist|exists on disk, but not in|invalid object name|needed a single revision/i

/**
 * Tell a pruned/unknown reference apart from a transient git failure so callers
 * only clear a persisted baseline when the commit is actually gone. `git
 * cat-file -e` exits 128 for both cases, so classification goes by git's
 * "unknown revision / bad object" diagnostics instead of the exit code.
 */
export async function probeGitCommit(
  root: string,
  ref: string,
  log?: (msg: string) => void,
): Promise<GitCommitProbe> {
  try {
    const res = await gitExec(['rev-parse', '--verify', `${ref}^{commit}`], root, log)
    if (res.exitCode === 0) return 'present'
    return MISSING_REF.test(res.stderr) ? 'missing' : 'error'
  } catch {
    return 'error'
  }
}
