/**
 * Swarm (P4 Code Review) wire types, shared by the renderer (which calls the
 * commands) and, structurally, by the `perforce` extension's `swarm/` submodule
 * (which implements them — it keeps local copies of these shapes to avoid
 * bundling this package).
 *
 * Data crosses the contributed-command boundary as plain JSON: the renderer
 * calls `commands.executeCommand(SwarmCommands.*, ...)` and the extension's
 * handler returns one of the DTOs below.
 *
 * Swarm is a review layer over Helix Core: a review tracks a *shelved
 * changelist*, and each re-shelve produces a new *version*. State transitions
 * are decided server-side (moderation), never computed on the client. Dates are
 * Unix milliseconds unless noted.
 */

/** The fixed Swarm review state machine (server-authoritative). */
export type SwarmReviewState =
  | 'needsReview'
  | 'needsRevision'
  | 'approved'
  | 'rejected'
  | 'archived'

/** A single vote on a review, bound to a version. */
export interface SwarmVoteDto {
  /** The voting user. */
  user: string
  /** +1 (up), -1 (down), 0 (cleared). */
  value: number
  /** Whether this reviewer is required. */
  required: boolean
}

/** A review as shown in the list view (trimmed fields). */
export interface SwarmReviewDto {
  /** Review id (also the Swarm change id backing it), as a string. */
  id: string
  /** Machine state. */
  state: SwarmReviewState
  /** Localized / human label for the state, as Swarm reports it. */
  stateLabel: string
  /** The review author (p4 user). */
  author: string
  /** Description first line. */
  description: string
  /** Up-vote count. */
  upVotes: number
  /** Down-vote count. */
  downVotes: number
  /** Total comment count (all threads). */
  commentCount: number
  /** Open (unresolved) task count. */
  openTaskCount: number
  /** Automated test status, when Swarm tracks it. */
  testStatus: 'pass' | 'fail' | 'running' | 'none'
  /** Last-updated time, Unix ms. */
  updated: number
  /** The p4 stream this review targets, without the leading `//`
   *  (e.g. `depot/branch_x`). Absent when the review is not stream-based. */
  stream?: string
}

/** One participant (reviewer) on a review. */
export interface SwarmParticipantDto {
  user: string
  /** Whether this reviewer is required (must up-vote to approve). */
  required: boolean
  /** This participant's vote: 1 / -1 / 0 (no vote). */
  vote: number
}

/** One version of a review — a shelved (or committed) change snapshot. */
export interface SwarmVersionDto {
  /** 1-based version number (Swarm's `rev`). NOT unique: re-shelves of an
   *  unapproved review all report the same rev (it only increments on approve),
   *  so consumers must key version identity on the array position / `change`. */
  version: number
  /** The p4 change backing this version. */
  change: string
  /** Swarm's immutable shelved snapshot for this version, when available. */
  archiveChange?: string
  /** The p4 stream this version targets (e.g. `//depot/branch_x`), when the
   *  version is stream-based. */
  stream?: string
  /** Whether this version is committed (vs shelved). */
  pending: boolean
  /** Version creation time, Unix ms. */
  time: number
}

/** A file changed in a review version. */
export interface SwarmReviewFileDto {
  /** Single-letter status derived from the Swarm action: A/M/D/R. */
  status: string
  /** Display path (depot path without the leading `//`). */
  path: string
  /** Full depot path, for p4 operations. */
  depotFile: string
  /** Current client workspace path, or null when the depot file is not mapped. */
  localPath: string | null
  /** Depot revision the shelved file was based on; null for an added file. */
  baseRevision: string | null
}

/** Full review detail loaded when a review is opened. */
export interface SwarmReviewDetailDto {
  id: string
  state: SwarmReviewState
  stateLabel: string
  author: string
  /** Full description (all lines). */
  description: string
  updated: number
  versions: SwarmVersionDto[]
  participants: SwarmParticipantDto[]
  /** Legal transitions for the current user (from GET /reviews/{id}/transitions);
   *  the UI only offers these — it never computes permission itself. */
  transitions: SwarmTransitionDto[]
  commentCount: number
  openTaskCount: number
  testStatus: 'pass' | 'fail' | 'running' | 'none'
  /** The p4 stream the latest version targets, without the leading `//`
   *  (e.g. `depot/branch_x`). Absent when the review is not stream-based. */
  stream?: string
}

/** A legal state transition the current user may apply. */
export interface SwarmTransitionDto {
  /** Target state key (needsReview / needsRevision / approved / rejected / archived,
   *  or a composite like `approved:commit`). */
  state: string
  /** Human label for the transition button. */
  label: string
}

/** The task state machine on a comment: comment → open → addressed → verified. */
export type SwarmTaskState = 'comment' | 'open' | 'addressed' | 'verified'

/** A comment on a review (review-level, file-line, or reply). */
export interface SwarmCommentDto {
  id: string
  body: string
  author: string
  /** Task state; 'comment' means it isn't a task. */
  taskState: SwarmTaskState
  /** Last-updated time, Unix ms. */
  updated: number
  /** Location context; absent for review-level comments. */
  context?: SwarmCommentContext
}

/** Where a comment is anchored. Absent → review-level. */
export interface SwarmCommentContext {
  /** Depot file the comment is on. */
  file?: string
  /** 1-based line on the left (base) side. */
  leftLine?: number
  /** 1-based line on the right (target) side. */
  rightLine?: number
  /** The version this comment was made against. */
  version?: number
}

/** Filter parameters for the review list (maps to GET /reviews query). */
export interface SwarmReviewFilter {
  /** Reviews authored by these users. */
  author?: string[]
  /** Reviews these users participate in. */
  participants?: string[]
  /** States to include. */
  state?: SwarmReviewState[]
  /** Free-text keyword search. */
  keywords?: string
  /** Page size. */
  max?: number
  /** Opaque pagination cursor (Swarm `after`). */
  after?: string
}

/** One page of reviews. */
export interface SwarmReviewListResult {
  reviews: SwarmReviewDto[]
  /** Cursor to pass as `after` for the next page, or null when exhausted. */
  lastSeen: string | null
}

/** Argument for `perforce.swarm.getReview`. */
export interface SwarmGetReviewRequest {
  reviewId: string
  /** Bypass the short-lived Swarm cache. */
  force?: boolean
}

/** Argument for `perforce.swarm.dashboard`. */
export interface SwarmDashboardRequest {
  /** Bypass the short-lived review-list cache and re-fetch. */
  force?: boolean
  /** Free-text keyword pushed down to the review-list query, so filtering happens
   *  server-side instead of fetching everything and filtering in the renderer. */
  keywords?: string
  /** Enrich the sidebar-facing reviews (needsAction + authored) with each one's
   *  p4 stream by fetching its detail — the list endpoint omits `versions`, so the
   *  stream is otherwise unavailable. The status-bar / notification polls leave
   *  this off (they only need the count), so they don't pay the extra requests. */
  withStream?: boolean
}

/** The action-dashboard grouping the list view renders. */
export interface SwarmDashboardResult {
  /** Reviews needing the current user's action (reviewer, not yet voted / recalled). */
  needsAction: SwarmReviewDto[]
  /** Reviews the current user authored. */
  authored: SwarmReviewDto[]
  /** Reviews the current user participates in (voted / commented / joined). */
  participating: SwarmReviewDto[]
}

/** Argument for `perforce.swarm.createReview`. */
export interface SwarmCreateReviewRequest {
  /** The changelist to review (must be numbered + shelved). */
  changelist: string
  /** Review description (defaults to the CL description). */
  description?: string
  /** Optional reviewers. */
  reviewers?: string[]
  /** Optional required reviewers. */
  requiredReviewers?: string[]
}

/** Argument for `perforce.swarm.vote`. */
export interface SwarmVoteRequest {
  reviewId: string
  vote: 'up' | 'down' | 'clear'
  version?: number
}

/** Argument for `perforce.swarm.transition`. */
export interface SwarmTransitionRequest {
  reviewId: string
  /** Target state key from a {@link SwarmTransitionDto}. */
  state: string
  /** When approving, also commit the shelved change to the depot. Irreversible —
   *  the command layer confirms first. */
  commit?: boolean
  /** Optional description / message attached to the transition. */
  description?: string
}

/** Argument for `perforce.swarm.obliterateReview`. This permanently removes the
 *  review; callers must confirm the destructive action before invoking it. */
export interface SwarmObliterateReviewRequest {
  reviewId: string
}

/** Argument for `perforce.swarm.addChange` — associate a new version (author
 *  closure: re-shelve then link the change to the review). */
export interface SwarmAddChangeRequest {
  reviewId: string
  /** The p4 change to link as a new version. */
  change: string
  /** Whether to replace the current version's files or append. */
  mode?: 'replace' | 'append'
}

/** Argument for `perforce.swarm.updateReview` — the author re-shelves the given
 *  changelist and links it to the review as a new version. */
export interface SwarmUpdateReviewRequest {
  reviewId: string
  /** The changelist to re-shelve; defaults to prompting the user. */
  changelist?: string
}

/** Argument for `perforce.swarm.addComment`. */
export interface SwarmAddCommentRequest {
  reviewId: string
  body: string
  /** Mark the comment as an open task. */
  asTask?: boolean
  /** Anchor to a file line (inline comment). Absent → review-level. */
  context?: SwarmCommentContext
  /** For inline comments: the anchored line plus a few preceding lines, so Swarm
   *  can re-anchor after the file drifts (API requirement). */
  content?: string[]
}

/** Argument for `perforce.swarm.listComments`. */
export interface SwarmListCommentsRequest {
  reviewId: string
  tasksOnly?: boolean
  max?: number
  after?: string
  /** Bypass the short-lived Swarm cache. */
  force?: boolean
}

/** Argument for `perforce.swarm.setTaskState`. */
export interface SwarmSetTaskStateRequest {
  reviewId: string
  commentId: string
  taskState: SwarmTaskState
}

/** Argument for `perforce.swarm.getFileContent`. */
export interface SwarmFileContentRequest {
  depotFile: string
  /** A validated p4 revision suffix such as `#4` or `@=12345`. */
  revision: string
  /** True when the revision's backing change is an immutable archive shelf, so the
   *  content may be served from / stored in the persistent print cache. A pending
   *  shelf selected by `@=change` can be re-shelved in place and must stay uncached. */
  immutable?: boolean
  /** Review-side cap on the decoded content, in bytes (see `changeContent.ts`). */
  maxBytes?: number
}

/** Result of `perforce.swarm.getFileContent` / `perforce.swarm.getFileContentBytes`.
 *  A genuinely empty file comes back as `content: ''` with NO `error` key; a failed
 *  `p4 print` sets `error` (first stderr line) so callers never mistake an empty
 *  fetch for an empty file. */
export interface SwarmFileContentResult {
  content: string
  error?: string
  /** The revision exceeded the requested `maxBytes`; `content` is not usable. */
  tooLarge?: boolean
  /** The revision contains NUL bytes; `content` is not usable as text. */
  binary?: boolean
}

/** Argument for `perforce.swarm.describeVersion`. */
export interface SwarmDescribeVersionRequest {
  change: string
  /** Bypass the short-lived pending-shelf cache. Ignored for immutable snapshots. */
  force?: boolean
  /** The change is an immutable archive shelf — cache permanently, never re-fetch
   *  (skips the short-TTL pending-shelf cache and any force invalidation). */
  immutable?: boolean
}

/** One file of a review version, as sent by the renderer. */
export interface SwarmApplyFile {
  /** Full depot path of the review file. */
  depotFile: string
  /** Swarm action letter: A | M | D | R. The cross-stream path-mapping fallback
   *  needs it to decide between edit / add / skip (deletes). */
  status: string
}

/** Argument for `perforce.swarm.applyToLocal` — restore a review version's files
 *  into the workspace via `p4 unshelve -f`. */
export interface SwarmApplyToLocalRequest {
  /** Immutable snapshot change of the selected version (archiveChange ?? change). */
  change: string
  /** Files to restore. Files outside the client view are refused by p4 unless
   *  `force` maps them into the current stream; they then come back in
   *  {@link SwarmApplyToLocalResult.skipped} when mapping fails. */
  files: SwarmApplyFile[]
  /** When false, files are restored to disk but immediately un-opened
   *  (`p4 revert -k`): content is kept, nothing lands in a changelist.
   *  Defaults to true when omitted. */
  intoChangelist?: boolean
  /** Opt-in cross-stream apply. Only honored together with a valid `stream`;
   *  files not mapped in the current client view are mapped natively with
   *  `p4 unshelve -S <stream> -P <current stream>` and fall back to stream-path
   *  rewriting + `p4 print` when p4 cannot map them. */
  force?: boolean
  /** The review version's stream, normalized to `//depot/...`. */
  stream?: string
  /** The opened workspace folder (local fs path), used by the fallback to keep
   *  writes inside the workspace unless `includeOutside` allows otherwise. */
  workspaceRoot?: string
  /** Allow mapped targets outside `workspaceRoot` (the force counterpart of the
   *  "also replace files outside the workspace" toggle). */
  includeOutside?: boolean
}

/** Result of `perforce.swarm.applyToLocal`. */
export interface SwarmApplyToLocalResult {
  /** Source depot files successfully restored (even when a cross-stream apply
   *  wrote the corresponding target path in the current stream). */
  applied: string[]
  /** Files that could not be applied (p4 refusal, unmappable cross-stream
   *  target, containment check, or a print-fallback limitation), with either
   *  the first p4 error line or the host-generated reason. */
  skipped: { depotFile: string; reason: string }[]
  /** Files that were applied to disk but could NOT be un-opened (`revert -k`
   *  failed) — they remain in the default changelist. Only meaningful when the
   *  request had `intoChangelist: false`. Cross-stream files written through the
   *  print fallback are never opened, so they never appear here. */
  keptOpen?: { depotFile: string; reason: string }[]
}

/** Argument for `perforce.swarm.getFileDiff` — the two version snapshots to compare. */
export interface SwarmFileDiffRequest {
  reviewId: string
  depotFile: string
  /** Left (base) version's backing change; null for an added file. */
  fromChange: string | null
  /** Right (target) version's backing change; null for a deleted file. */
  toChange: string | null
}

/**
 * Contributed-command ids the `perforce` extension's swarm submodule registers.
 * Kept here as the single source of truth for the renderer side.
 *
 * NOTE on the shadowing guardrail (memory `renderer-action-shadowed-by-extension-
 * command-decl`): every id below has its handler in the extension host, so they
 * are safe to declare in package.json `commands`. Any command whose handler lives
 * in a renderer Action2 (e.g. "open review list") must NOT be added here or to the
 * package.json `commands` array — only to `menus`.
 */
export const SwarmCommands = {
  /** Connectivity self-check: returns a short status string. */
  ping: 'perforce.swarm.ping',
  listReviews: 'perforce.swarm.listReviews',
  dashboard: 'perforce.swarm.dashboard',
  getReview: 'perforce.swarm.getReview',
  getTransitions: 'perforce.swarm.getTransitions',
  createReview: 'perforce.swarm.createReview',
  vote: 'perforce.swarm.vote',
  transition: 'perforce.swarm.transition',
  obliterateReview: 'perforce.swarm.obliterateReview',
  addChange: 'perforce.swarm.addChange',
  updateReview: 'perforce.swarm.updateReview',
  updateReviewFromChangelist: 'perforce.swarm.updateReviewFromChangelist',
  listComments: 'perforce.swarm.listComments',
  addComment: 'perforce.swarm.addComment',
  setTaskState: 'perforce.swarm.setTaskState',
  getFileContent: 'perforce.swarm.getFileContent',
  /** Like {@link SwarmCommands.getFileContent} but returns the revision's raw
   *  bytes base64-encoded, for binary files (e.g. xlsx) that UTF-8 decoding would
   *  corrupt. Consumed by the spreadsheet webview diff. */
  getFileContentBytes: 'perforce.swarm.getFileContentBytes',
  describeVersion: 'perforce.swarm.describeVersion',
  /** Restore a review version's files into the workspace, overwriting local
   *  copies (`p4 unshelve -s <change> -f <depotFile...>`). p4-refused files
   *  (already opened / out-of-date base) come back in `skipped`. With
   *  `force` + `stream`, unmapped files are cross-mapped into the current
   *  stream (native `-S -P`, falling back to path rewriting + `p4 print`). */
  applyToLocal: 'perforce.swarm.applyToLocal',
  /** Renderer → host: push the sidebar group-scope "Needs My Action" count for
   *  the status bar to display. The host cannot derive it itself — the author /
   *  approvable filters and the client-side ignore set live renderer-side. */
  setStatusCount: 'perforce.swarm.setStatusCount',
  /** Renderer → host: push the `perforce.swarm.backgroundPoll.enabled` switch so
   *  the host-side poll driver (SwarmNotificationPoller) starts/stops with it.
   *  The host reads the setting once at activation; this keeps it in sync when
   *  the user toggles mid-session (the host has no config-change event). */
  setBackgroundPoll: 'perforce.swarm.setBackgroundPoll',
} as const

export type SwarmCommandId = (typeof SwarmCommands)[keyof typeof SwarmCommands]
