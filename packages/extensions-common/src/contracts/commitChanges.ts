/**
 * Commit-changes wire types, shared by the renderer (which renders the
 * Commit Changes sidebar view) and, structurally, by the `git` / `perforce`
 * extensions (which build the payload — extensions keep local copies of these
 * shapes to avoid bundling this package).
 *
 * The payload carries per-file *metadata* only: the view shows a file tree,
 * and a single file's diff content is fetched on demand by executing
 * `openExternalCommand`, which opens a dedicated single-file diff editor.
 */
import type { ChangeContentResult } from './dirtyDiff.js'

/** One changed file in a commit-changes payload — metadata only, no content. */
export interface CommitChangesFileEntry {
  /** Current path (the new path for renames), for display and language pick. */
  path: string
  /** Original path for renames, else null. */
  oldPath: string | null
  /** Single-letter status: A/M/D/R/C/T/U. */
  status: string
  /**
   * Absolute filesystem path of the file on the provider's host (the remote
   * server for remote workspaces) when the file exists in the workspace, else
   * null. Deliberately a bare path, not a URI: the payload builder may run on
   * the extension host, which doesn't know the workspace's remote authority —
   * the renderer view converts it via `fsPathToWorkspaceUri`.
   */
  resourcePath: string | null
  /** Provider-private argument passed verbatim to openExternalCommand. */
  args: unknown
}

/** Optional commit metadata rendered in the view header. */
export interface CommitChangesMetadata {
  author?: string
  /** Unix seconds. */
  authorDate?: number
  /** Full commit message including body. */
  message?: string
  /** Parent hashes — single-commit mode only. */
  parents?: string[]
  /** Set in compare mode ("from ↔ to"); mutually exclusive with parents. */
  compareRefs?: { from: string; to: string }
}

/** Argument of `_workbench.showCommitChanges` — one commit's (or CL's) changes. */
export interface ShowCommitChangesPayload {
  /** SCM provider id, e.g. 'git' | 'perforce'. */
  providerId: string
  /** Header title, e.g. 'a1b2c3d — fix crash' or 'a1b2c3d ↔ e5f6g7h'. */
  title: string
  /** Secondary line, e.g. author + date. */
  subtitle?: string
  /** Commit hash or changelist number — the identity key per provider. */
  commitRef: string
  /** Workspace (repo) root the change belongs to; disambiguates multi-root providers. */
  readonly rootUri?: string
  /** Command opening a single file's diff in a dedicated editor. */
  openExternalCommand: string
  files: CommitChangesFileEntry[]
  /**
   * One entry's `path` the view should scroll into view — set by the provider
   * when the caller opened the changes from a specific file (blame /
   * timeline). Absent when there's nothing to reveal.
   */
  revealPath?: string
  metadata?: CommitChangesMetadata
  /**
   * When true, the view's content is updated without revealing the SCM
   * container or expanding the view — used by selection-follow (e.g. a graph
   * reveal syncing the sidebar) where yanking the sidebar open would steal
   * the user's context. Absent/false keeps the default reveal behaviour.
   */
  silent?: boolean
}

export type CommitFileDiffContent = ChangeContentResult

const COMMIT_CHANGE_STATUSES = new Set(['A', 'M', 'D', 'R', 'C', 'T', 'U'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isMetadata(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.author !== undefined && typeof value.author !== 'string') return false
  if (value.authorDate !== undefined && typeof value.authorDate !== 'number') return false
  if (value.message !== undefined && typeof value.message !== 'string') return false
  if (
    value.parents !== undefined &&
    (!Array.isArray(value.parents) || !value.parents.every((p) => typeof p === 'string'))
  ) {
    return false
  }
  if (value.compareRefs !== undefined) {
    const c = value.compareRefs
    if (!isRecord(c) || typeof c.from !== 'string' || typeof c.to !== 'string') return false
  }
  return true
}

export function isCommitChangesFileEntry(value: unknown): value is CommitChangesFileEntry {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    (value.oldPath === null || typeof value.oldPath === 'string') &&
    typeof value.status === 'string' &&
    COMMIT_CHANGE_STATUSES.has(value.status) &&
    (value.resourcePath === null || typeof value.resourcePath === 'string') &&
    'args' in value
  )
}

export function isShowCommitChangesPayload(value: unknown): value is ShowCommitChangesPayload {
  return (
    isRecord(value) &&
    isNonEmptyString(value.providerId) &&
    isNonEmptyString(value.title) &&
    isNonEmptyString(value.commitRef) &&
    isNonEmptyString(value.openExternalCommand) &&
    (value.subtitle === undefined || typeof value.subtitle === 'string') &&
    (value.rootUri === undefined || typeof value.rootUri === 'string') &&
    (value.revealPath === undefined || typeof value.revealPath === 'string') &&
    (value.silent === undefined || typeof value.silent === 'boolean') &&
    (value.metadata === undefined || isMetadata(value.metadata)) &&
    Array.isArray(value.files) &&
    value.files.every(isCommitChangesFileEntry)
  )
}

export function commitFileDiffContentCommand(providerId: string): string {
  return `${providerId}-graph.getFileDiffContent`
}
