/**
 * One Perforce client (workspace) surfaced through the SCM API. Owns the
 * SourceControl, a dynamic set of changelist ResourceGroups (default + numbered),
 * and the refresh orchestration. Analogous to git's Repository, but the model is
 * different (see design §2): groups are dynamic (one per changelist), state lives
 * on the server (no FS watcher), and refresh is an explicit metadata query.
 *
 * Connection / login state is tracked so the provider can go "offline" (clear
 * groups, drop the count) without spamming errors when the server is unreachable
 * or the session expired.
 */
import {
  commands,
  scm,
  window,
  RelativePattern,
  type Command,
  type Disposable,
  type FileSystemWatcher,
  type GlobPattern,
  type QuickPickItem,
  type SourceControl,
  type SourceControlResourceGroup,
  type SourceControlResourceState,
  type SourceControlSupplementaryDecoration,
} from '@universe-editor/extension-api'
import {
  classifyChangeText,
  classifyUtf8Bytes,
  isBinaryBytes,
  MAX_REVIEW_CONTENT_BYTES,
  mergeChangeContentSides,
  type ChangeSideContent,
  type P4GraphHaveChangeResult,
  type ScmChangeContentRequest,
  type ScmChangeContentResult,
  type SwarmReviewFileDto,
  type WorkingTreeChangeDto,
} from '@universe-editor/extensions-common'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ConcurrencyGate } from './concurrency.js'
import {
  CONTENT_TRANSFER_EXEC,
  INTERACTIVE_CONTENT_EXEC,
  INTERACTIVE_EXEC,
  P4Service,
  chunkByLength,
  getP4CommandTimeoutMs,
  type P4Connection,
  type P4ExecOptions,
  type P4ExecResult,
} from './p4Service.js'
import {
  P4deltaService,
  type P4deltaLogSink,
  type P4deltaRecord,
  type P4deltaRunResult,
} from './p4delta/p4deltaService.js'
import {
  P4deltaSyncTally,
  summarizeRun,
  toReconcileFiles,
  toSyncOutcome,
  readP4deltaCallCount,
  type P4deltaSummary,
} from './p4delta/p4deltaParser.js'
import {
  discoverClient,
  connectionFor,
  parseClientsList,
  parseClientStream,
  type DiscoveredClient,
  type P4ClientEntry,
} from './clientDiscovery.js'
import { parseOpened, parsePending, filterOpenedByOthers } from './openedParser.js'
import {
  classifyUnshelveFailure,
  mapDepotAcrossStreams,
  normalizeStreamSpec,
} from './streamMapping.js'
import {
  createP4IoProbe,
  type P4IoProbe,
  type P4IoProbeFailureKind,
  type P4IoSample,
} from './processIo.js'
import {
  groupChangelists,
  countOpened,
  changelistIdFromGroupId,
  descriptionFirstLine,
  shelvedGroupId,
  RECONCILE_GROUP_ID,
  RESOLVE_GROUP_ID,
  type OpenedFile,
  type PendingChangelist,
  type P4Action,
} from './changelist.js'
import {
  toReconcileResourceState,
  toResourceStates,
  toShelvedResourceStates,
  toWorkingTreeHint,
} from './p4Decoration.js'
import { parseShelved, type ShelvedFile } from './shelveParser.js'
import { fstatBehind, parseFstat, type FstatInfo } from './fstatParser.js'
import { parseFilelog, type FilelogRevision } from './filelogParser.js'
import { parseIgnores } from './ignoresParser.js'
import { parseReconcile, type ReconcileFile } from './reconcileParser.js'
import {
  countLocalFilesUpTo,
  predictReconcileScanBatch,
  RECONCILE_SCAN_PRESPLIT_FILE_COUNT_THRESHOLD,
  type ReconcileScanPrediction,
  type ReconcileScanSplitPrediction,
} from './reconcileScanBudget.js'
import { buildScopeFilespec, type SyncScopeTarget } from './p4Filespec.js'
import { SyncP4CallCounter, type SyncRunFacts } from './syncHistory.js'
import {
  canHandTargetsToP4delta,
  carveReconcileFilespecs,
  carveReconcileTargets,
  p4deltaReconcileTargetSpecs,
} from './reconcileCarve.js'
import {
  canonicalLocalPath,
  isAbsoluteLocalPath,
  hostPathStyle,
  localPathKey,
  resolveScope,
  scopeCoversPath,
  scopeCoversTarget,
  scopeExcludeEntries,
  scopeIdentity,
  scopePartsWithin,
  scopeTargets,
  scopeTargetsWithin,
  targetsFromSpecs,
  type PathStyle,
  type ScopeState,
  type ScopeView,
} from './scope.js'
import { readScopeConfig, type ScopeConfigRead } from './scopeConfig.js'
import {
  noiseExcludeArgs,
  noiseFor,
  EMPTY_RECONCILE_NOISE,
  type ReconcileNoiseConfig,
} from './reconcileNoise.js'
import {
  norm,
  isUnderAny,
  isUnderAnyKey,
  isDirectChildOf,
  isScopeFile,
  containsAny,
  scopeKey,
  collapseScopeDirs,
  respellUnderRoot,
} from './pathUtil.js'
import { type OpenedTarget } from './revertPlan.js'
import {
  classifySyncLine,
  parseSyncApplied,
  parseSyncAppliedLine,
  parseSyncOutput,
  parseSyncOverwriteRefused,
  parseSyncPreview,
  parseSyncPreviewTotal,
  parseSyncRefused,
  parseResolveOutput,
  syncLineFile,
  type SyncPreviewFile,
  type SyncRunSummary,
} from './syncParser.js'
import { buildNewChangeSpec, replaceDescription, parseDescription } from './changeSpec.js'
import { parseAnnotate, buildBlameResult, type P4BlameResult } from './blameSource.js'
import {
  parseChangesList,
  parseLatestChangeId,
  dedupeChangesNewestFirst,
  parseChangeDescribe,
  parseWhereLocalPaths,
  statusFromAction,
  displayPath,
  openedUnderAnyScope,
  type GraphChangeMeta,
  type GraphDescribe,
} from './p4GraphParser.js'
import { BaselineProvider } from './baselineProvider.js'
import {
  P4Cache,
  P4CacheNs,
  registerP4CacheNamespaces,
  type P4CacheDiskBackend,
} from './p4Cache.js'
import {
  classifyP4Error,
  classifySyncError,
  notifyP4Failure,
  p4ErrorText,
  type P4FailureKind,
  type SyncErrorKind,
} from './p4Error.js'
import { localize } from './nls.js'

/** A group the SCM view should show this refresh: opened or shelved. Fed to
 *  {@link PerforceClient._applyGroups} which reconciles it against live groups. */
interface DesiredGroup {
  readonly id: string
  readonly label: string
  /** Hover text for the group header, when the group carries content that does
   *  not fit its one-line label (a changelist's full multi-line description). */
  readonly tooltip?: string
  readonly hideWhenEmpty: boolean
  readonly states: SourceControlResourceState[]
  /** Id of the changelist group this one nests under (shelved files under their
   *  owning changelist), or undefined for a top-level group. */
  readonly parentId?: string
}

/** What a local path is on disk, as far as a narrow reconcile query cares:
 *  `'gone'` is a distinct answer, not a flavour of `'file'` — see
 *  {@link PerforceClient._pathKind}. */
type PathKind = 'dir' | 'file' | 'gone'

/** The checkpoint payload for one scanned directory of the background reconcile
 *  scan ({@link P4CacheNs.reconcileScan}): what the scan found plus when. A
 *  `split` entry carries no hints — the parent's batch was split into its
 *  subdirectories and its own result was already published in the session it
 *  ran, or never produced at all (a slow failure or a pre-split on budget
 *  priors skips the parent batch without a result), so a replay only
 *  re-enqueues the subdirectories. */
interface ReconcileScanEntry {
  readonly completedAt: number
  /**
   * The directory's drift rows, verbatim from `reconcile -n`.
   *
   * Persisted as rows rather than as rendered hints because the SCM row derived
   * from one carries a click command that only `action` can decide (`add` has no
   * depot base, so it opens the file instead of a diff), and the rendered hint
   * cannot recover it: add / branch / move-add all render in the same colour with
   * no strike-through. Rows are the source both views derive from — the same
   * reason `toWorkingTreeHint` derives from `toReconcileResourceState` instead of
   * mapping the action a second time.
   */
  readonly files: ReconcileFile[]
  readonly split?: boolean
  /** Wall-clock ms the directory's batch took when this entry was written —
   *  persisted warm prior for the next session's pre-scan budget prediction
   *  ({@link predictReconcileScanBatch}). Written with complete-result
   *  checkpoints only; a split marker never carries one (its parent batch
   *  never completed a result to time). */
  readonly elapsedMs?: number
}

/**
 * Parse a persisted checkpoint, returning undefined when the stored value is
 * unusable — malformed JSON, or a shape this reader can't consume. Callers drop
 * the checkpoint and rescan rather than trust a partial read: an older build
 * persisted rendered hints under a different key, and reading `files` off one of
 * those yields undefined, which would look like "this directory is clean".
 */
function parseReconcileScanEntry(raw: string): ReconcileScanEntry | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const entry = parsed as Partial<ReconcileScanEntry>
  if (typeof entry.completedAt !== 'number') return undefined
  if (entry.split === true) return entry as ReconcileScanEntry
  if (!Array.isArray(entry.files)) return undefined
  return entry as ReconcileScanEntry
}

export type ConnectionState = 'connected' | 'offline' | 'not-logged-in'

/** Structured progress of the in-flight background reconcile scan, exposed on
 *  {@link ClientStatus.scanProgress} for the status bar. `done + pending` is the
 *  total work this run will process (it never shrinks: finishing a directory is
 *  `done+1`/`pending-1`; splitting one grows `pending` by the subdirectory
 *  count). */
export interface ScanProgress {
  readonly done: number
  readonly pending: number
  /** Directory currently being scanned, relative to the client root for display
   *  (`.` for the root itself). Undefined before the first batch and between
   *  batches. Absent under the δ engine, which scans the whole scope in one
   *  call. */
  readonly currentDir?: string
  /** Cumulative drift files found by this run. */
  readonly driftFound: number
  /** `_now()` at scan start, for the status bar's elapsed readout. */
  readonly startedAt: number
  /**
   * Phase of a whole-scope δ run — the contract's fixed ladder `start` /
   * `analyze` / `digest` / `report` / `done`. Present only while δ is the
   * engine, and then `done`/`pending` count PHASES, not directories: there are
   * no directories to count when one call covers the scope. The status bar
   * renders it instead of the directory counts, which would otherwise be a
   * fabricated "scanned 2 of 5 directories".
   *
   * A replayed phase ladder, not a live feed: the service hands over the stderr
   * progress records with the run's result.
   */
  readonly phase?: string
  /** The phase's index on that ladder (1-based, monotone) — display only. */
  readonly step?: number
}

/**
 * The ordinals behind the δ phase readout — `done`/`pending` count the fixed
 * phase ladder there, one whole-scope call, so the ordinal is the step the
 * engine reported rather than a directory count the run never had. Shared by
 * the status bar and the drift group title so the two surfaces cannot disagree
 * about the same run (both would otherwise print a fabricated "2 of 5").
 */
export function scanPhaseOrdinal(progress: ScanProgress): { step: number; total: number } {
  return { step: progress.step ?? progress.done, total: progress.done + progress.pending }
}

export interface ClientStatus {
  readonly clientName: string
  readonly connection: ConnectionState
  /** Files currently open across all changelists (the SCM badge count). */
  readonly openedCount: number
  /** Label of a long-running p4 operation in flight (e.g. "Submitting"), or
   *  undefined when idle. Drives the status-bar spinner. */
  readonly busy: string | undefined
  /** Whether the in-flight operation can be cancelled ({@link PerforceClient.cancelBusy}),
   *  so the status bar can offer it as a click action. */
  readonly busyCancellable: boolean
  /** Structured progress of the in-flight reconcile scan, or undefined when no
   *  scan is running. Drives the status bar's `N/M` readout. */
  readonly scanProgress?: ScanProgress
  /** Structured progress of the in-flight sync, or undefined when no sync is
   *  running. Drives the status bar's `N/M files` readout and tooltip. */
  readonly syncProgress?: SyncProgress
  /** The revision spec the most recently STARTED sync is pulling — `#head`,
   *  `#4`, `@12345`, `@2026/08/01`, or `''` for the per-file force get (each
   *  filespec carries its own `#rev` there).
   *
   *  The one sync field that OUTLIVES its run: {@link SyncProgress} is
   *  run-scoped, so it cannot tell the user what the last pull was once the run
   *  has ended. The status bar names the target from this both while the run is
   *  in flight and after it, so a user who missed the completion notification
   *  can still see it. Absent until this client's first sync; a later sync
   *  overwrites it, nothing clears it. */
  readonly lastSyncSpec?: string
}

/** Structured progress of the in-flight sync, exposed on
 *  {@link ClientStatus.syncProgress} for the status bar. `done` counts every
 *  outcome line p4 has printed (applied + keptOpen + mustResolve + refused). */
export interface SyncProgress {
  readonly done: number
  /** Last file p4 reported, basename only (e.g. `a.cpp`). */
  readonly currentFile?: string
  /** `_now()` at sync start, for the status bar's elapsed readout. */
  readonly startedAt: number
  /**
   * Working-tree watcher events observed since this sync armed — the "the disk
   * is being written" signal that fills p4's stdout silence under `--parallel`
   * (p4 flushes per batch, so `done` can freeze for minutes on a wide sync).
   *
   * Deliberately a LOWER BOUND and never authoritative: the renderer's file
   * watcher truncates each push at 5000 events and applies `files.watcherExclude`,
   * so the true write count is always >= this. Omitted while zero — also the
   * honest rendering when there is no watcher at all (remote workspace / no
   * watchRoot).
   *
   * When syncs overlap (the status bar, the Explorer and the graph can each
   * start one) the counter is shared across the overlap and resets only when
   * the LAST suspension releases — matching how `done` / `startedAt` already
   * describe the run that armed first.
   */
  readonly diskWrites?: number
  /**
   * Bytes the sync's p4 process tree has READ since this run armed — sampled
   * from the OS process I/O counters so it climbs from the first server
   * round-trip (p4's own streams), long before a single workspace file is
   * touched (which is the window {@link diskWrites} cannot fill) and through
   * every `--parallel` stdout gap.
   *
   * Present — zero included — exactly while a sampler is running for this run;
   * omitted when there is none (macOS, no PowerShell/WMI, a sampler that died),
   * which is how the status bar tells "sampling, nothing yet" from "no sampler"
   * and falls back to the watcher count. A LOWER BOUND: it counts the transfers
   * the OS books as reads (pipes and file reads on Windows; `rchar` on Linux),
   * not an on-disk figure — socket receive is NOT included on Windows, and
   * neither is directory enumeration (see {@link ioOtherBytes}).
   *
   * Shared across overlapping syncs (one sampler each, summed) and reset on the
   * same 0 → 1 suspension transition as `diskWrites`.
   */
  readonly ioReadBytes?: number
  /** The same run's cumulative write side, omitted together with
   *  {@link ioReadBytes}. Feeds the status bar's rate together with the read
   *  side: the two move in different phases (reads while p4 pulls from the
   *  server, writes while it lands the files in the workspace), so a read-only
   *  rate decays to zero exactly while the disk is busy. */
  readonly ioWriteBytes?: number
  /**
   * The same run's third Windows counter (`OtherTransferCount`) — directory
   * enumeration and metadata scans land there, and neither `ioReadBytes` nor
   * {@link ioWriteBytes} moves while they run. That is the window a force
   * repair's scan phase spends minutes in, so the status bar falls back to this
   * rate when read+write sits at zero. Zero on Linux (`rchar` already covers
   * it), omitted together with the other two.
   */
  readonly ioOtherBytes?: number
  /**
   * Which stage the δ engine says it is in — the engine's own phase word
   * (`scan` / `analyze` / `untracked` / `digest` / `apply`), published live from
   * its stderr progress records. Native runs have no stage vocabulary, so this
   * stays absent there; so does it until the first record arrives.
   *
   * Deliberately just the last signal, not a percentage: the ladder is sparse
   * (`digest` is skipped when the mtime shortcut leaves nothing to hash) and
   * the contract says progress records are hints, never conclusions. Reset with
   * the run, like the byte totals.
   */
  readonly phase?: string
  /** {@link phase}'s position in the engine's ladder (1-based), when the
   *  record carried one. The ladder's length changes per mode, so it travels
   *  with every record rather than being assumed. */
  readonly phaseStep?: number
  /** The length of the ladder {@link phaseStep} indexes (seven for a force
   *  repair), for rendering `Phase N/M`. */
  readonly phaseTotal?: number
}

export interface P4CacheOptions {
  readonly enabled: boolean
  readonly workspaceTtlMs: number
  readonly disk?: P4CacheDiskBackend
  /** Injectable clock for TTL logic; defaults to `Date.now`. Tests advance it. */
  readonly now?: () => number
}

const SPREADSHEET_EXTS = ['.xlsx', '.xls', '.xlsm', '.csv']

/**
 * Per-command cap for the shelved-file lookup (`describe -S -s <cl>`). Even
 * without diffs, `describe` lists every file in the changelist, so a giant
 * branch changelist emits GB of output and effectively never returns (measured
 * >3min — the same trap that once wedged blame). We only reach this command for
 * changelists that actually report a shelf, and a tight cap keeps one pathological
 * changelist from eating the generous global `perforce.commandTimeout` budget while
 * the user waits on a refresh.
 */
const SHELVED_DESCRIBE_TIMEOUT_MS = 30_000

/**
 * Above this many paths, a mutation clears every ttl cache namespace instead of
 * invalidating per file. Per-file invalidation walks each namespace's keys per
 * needle, so for a bulk operation (a whole changelist revert) the full clear is
 * both cheaper and no less correct.
 */
const MAX_FILE_SCOPED_INVALIDATIONS = 64

/**
 * Above this many files opened by others, the grey ✎ markers are
 * dropped and only the count survives — the cap is small because "in use by
 * others" is a per-file warning the user acts on one file at a time, and the
 * skip is always logged, never silent.
 */
const OPENED_BY_OTHERS_MAX_DECORATIONS = 300

/**
 * Floor between two opened-by-others scans — an open set churns far more often
 * than a submitted changelist does.
 */
const OPENED_BY_OTHERS_MIN_INTERVAL_MS = 30_000

/**
 * How long a config-file change waits before the daily scope is re-resolved.
 * An editor's save is several watcher events in a burst (a temp file, a rename,
 * a truncate+write), and each one would otherwise cost a δ report — and, when
 * the config is broken, a notice. Silence-based, like every debounce here.
 */
const SCOPE_RECHECK_DEBOUNCE_MS = 250

/**
 * Hard ceiling on the `p4 opened -a` pass.
 *
 * Unlike `sync -n`, `opened` reads the open table (db.opened) instead of walking
 * the client view, so its cost scales with how many files are open anywhere
 * rather than with workspace size — it has no 450k-file-workspace pathology, and
 * there is no changes-table signal a cheap gate could use either. What stays
 * unbounded is the reply on a busy shared server (`-m` bounds the records, not
 * the table scan), so the ceiling stays tight: a timed-out scan loses this
 * round's markers and nothing else, while a hung one would otherwise hold a
 * background ConcurrencyGate slot for the full 600s command budget.
 */
const OPENED_BY_OTHERS_TIMEOUT_MS = 20_000

/**
 * Hard ceiling on the `p4 fstat -Ru //...` unresolved probe inside refresh.
 *
 * Measured on a 450k-file workspace with nothing open: 1165ms. `-Ru` walks the
 * opened/have table (like `opened -a`, ~850ms) instead of the client view, so
 * there is no giant-workspace pathology, and it only runs when something is
 * open at all — the zero-opened refresh skips it entirely. 20s (the same
 * ceiling as the opened-by-others scan, which reads the same table) is two
 * orders of magnitude past the measured normal; a timed-out probe keeps the
 * previous unresolved set, which costs a stale badge at worst, never a wrong
 * "nothing to resolve".
 */
const FSTAT_UNRESOLVED_TIMEOUT_MS = 20_000

/**
 * Hard ceiling on a `p4 ignores -i` batch and the `fstat` depot filter that
 * follows it. Both batches are already capped by `chunkByLength`, so their cost
 * does not grow with the data set — a batch that hasn't answered in 20s is
 * hung, not slow (the same "we can assert how fast it should be" reasoning as
 * the opened-by-others / unresolved-probe ceilings).
 */
const CHECK_IGNORE_TIMEOUT_MS = 20_000

/** Background timeout for the visible-row behind probe — a batch fstat over many
 *  files can legitimately outrun the tight interactive budget, but must still die
 *  before it wedges the gate. */
const CHECK_BEHIND_TIMEOUT_MS = 20_000

/**
 * Budget for the graph's have-point probe (`p4 changes -m 1 <spec>#have`).
 *
 * Deliberately generous, and background: the probe's cost is the SIZE of the
 * scope, not of the answer — the revision specifier has to be resolved for every
 * file under the filespecs. Measured against a real million-file workspace:
 * ~40s for the workspace root, ~340ms for a narrow subtree, ~180ms for one file.
 * The old 5s interactive budget was therefore not a bound on a slow probe but a
 * timeout on every probe, and because it rode in the listing's `Promise.all` it
 * also held the first screen. It is now its own command (the renderer asks once
 * the list is up), so a slow answer costs only the badge's arrival and this
 * budget's only job is to kill a genuinely wedged p4.
 */
const HAVE_CHANGE_EXEC: P4ExecOptions = { priority: 'background', timeoutMs: 60_000 }

/**
 * FAST budget for the post-sync read-back (`p4 changes -m 1 <spec><revision>`),
 * the one question every get asks to learn where it just landed.
 *
 * The tight budget is there because the caller AWAITS it before reporting the
 * get complete: a wedged p4 must cost a few seconds and a missing ledger entry,
 * never a stalled sync. It is NOT a bound on the query — the read-back is only
 * cheap for a file scope. Measured against a real million-file workspace, same
 * CL, three filespec spellings (host path, depot syntax, client syntax — all
 * within noise, so this is scope WIDTH, not spelling):
 *
 * | scope | measured |
 * |---|---|
 * | one file | 205ms |
 * | `Source/Client/Content/...` | 12.8s |
 * | `Source/...` | 20.1s |
 * | workspace root | 27.3s |
 *
 * i.e. on anything wider than a file this window ALWAYS expires, and a bare
 * timeout here is exactly what made a wide get record nothing at all (measured:
 * the workspace-wide probe costs about what the `#have` probe it exists to avoid
 * costs). So a timeout is not a failure to report — it is the signal to keep
 * asking under {@link SYNC_POINT_READBACK_SLOW_EXEC}, off the get's critical
 * path. A genuine p4 failure stays silent by design (the get already succeeded).
 */
const SYNC_POINT_READBACK_EXEC: P4ExecOptions = { priority: 'background', timeoutMs: 5_000 }

/**
 * Budget for the read-back the get did not wait for — the same question, asked
 * again after {@link SYNC_POINT_READBACK_EXEC} expired, with a window wide
 * enough to hold the measured cost of the widest scope (27s; 60s only has to
 * outlast a genuinely wedged p4, and matches {@link HAVE_CHANGE_EXEC}). Still
 * background: it must never take the slot an interactive read is waiting for.
 */
export const SYNC_POINT_READBACK_SLOW_EXEC: P4ExecOptions = {
  priority: 'background',
  timeoutMs: 60_000,
}

/**
 * Default ceiling for one directory batch of the background reconcile scan
 * (`perforce.reconcileScan.maxBatchDurationMs`). A batch that outlasts it is
 * split into its direct subdirectories, so batches auto-converge to roughly
 * this duration whatever the tree shape — the server's per-batch cost scales
 * with the number of files under the filespec.
 */
const RECONCILE_SCAN_DEFAULT_MAX_BATCH_MS = 10_000
/**
 * Floor for the same ceiling, mirroring `perforce.reconcileScan.maxBatchDurationMs`
 * `minimum` in the manifest. A hand-edited 0 (or lower) would make every batch
 * "slow" and split it — a readdir + spawn storm for directories that were never
 * actually slow.
 */
const RECONCILE_SCAN_MIN_BATCH_MS = 1000
/**
 * Freshness ceiling for a replayed reconcile-scan checkpoint: older than this
 * the directory is rescanned rather than served from the persistent cache. The
 * checkpoint answers "what drift did this directory have when we last walked
 * it", and a quiet workspace can change on disk between sessions (external
 * tooling, another user's edit, a revert) — so an unbounded replay would pin a
 * clean directory clean (or a changed one changed) forever.
 */
const RECONCILE_SCAN_MAX_CHECKPOINT_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Consecutive δ scans that failed to answer (no summary, a non-JSON stdout line,
 * a usage error — never a user cancel) before the engine is disarmed for the
 * session and every later scan runs on p4.
 *
 * The count resets on any success, so a transient failure (a killed child, a
 * full disk) costs one slow round, not the engine; a broken binary (the wrong
 * `p4delta`, an uninstalled one) is out after three, which is enough to ride
 * out a fluke and short enough not to tax every refresh for a whole session.
 */
const P4DELTA_MAX_CONSECUTIVE_FAILURES = 3

/** δ get 留在内存里的已落盘行上限：只用于作废漂移行，超出改走漂移复核（只剩计数）。 */
const P4DELTA_SYNC_ROW_CAP = 50_000

/**
 * Steps on δ's fixed progress ladder (`start` `analyze` `digest` `report`
 * `done`, the contract's phase enum). Only used before the first progress
 * record arrives — the records carry their own `total`.
 */
const P4DELTA_SCAN_PHASE_TOTAL = 5

/** How often scan-progress change emits may fire: batches land every few ms and
 *  each emit re-renders the status bar, so intermediate frames are coalesced to
 *  this interval (terminal frames bypass it via {@link PerforceClient._flushScanProgress}). */
const SCAN_PROGRESS_THROTTLE_MS = 200

/**
 * Default cap on rows in the working-tree drift group, and the fallback when
 * `perforce.reconcileLimit` is unset. Mirrors git's `git.statusLimit` default:
 * assigning a group's `resourceStates` is O(rows) across the RPC boundary AND
 * O(rows × depth) in the renderer's folder aggregation, and a workspace with
 * more pending drift than this is one where the list has stopped being a work
 * queue anyway. Truncation is logged and annotated in the group title — never
 * silent.
 */
const RECONCILE_LIMIT_DEFAULT = 10_000

/**
 * Coalescing floor and per-row slope for drift-group assignments.
 *
 * A whole-array assignment is the only thing that makes retraction free (see
 * {@link PerforceClient._applyDriftGroup}), but it also means every assignment
 * costs O(rows) to build, to serialize across the RPC boundary, and to re-fold
 * into folder decorations on the far side. The background scan lands a batch
 * every few ms, so assigning per batch would push megabytes per second at a
 * 9000-row workspace — the shape of the flood that got the resident group
 * deleted in the first place.
 *
 * So the window scales with the set: small sets stay snappy (a save shows up in
 * 300ms), large ones back off to seconds. Interval = `rows × slope`, clamped to
 * [floor, ceiling].
 */
const DRIFT_APPLY_MIN_INTERVAL_MS = 300
const DRIFT_APPLY_MAX_INTERVAL_MS = 5000
const DRIFT_APPLY_MS_PER_ROW = 0.2

/** 固定合并窗口；在飞时只收集事件，下一轮必须等上一轮结束。 */
const EXTERNAL_CHANGE_DEBOUNCE_MS = 150
const EXTERNAL_CHANGE_QUIET_MS = 5000
const EXTERNAL_CHANGE_BUDGET_WINDOW_MS = 10_000

/** 连续事件流的累计路径预算，静默后恢复；超限只失效 checkpoint，不重扫工作区。 */
const MAX_EXTERNAL_NARROW_PATHS = 2000

/** 评审/基线内容上限的 MiB 值，仅用于用户提示文案。 */
const MAX_REVIEW_CONTENT_MIB = MAX_REVIEW_CONTENT_BYTES / (1024 * 1024)

/**
 * How long a plugin-initiated disk mutation suppresses the external-change
 * watcher. A mutation (`edit` / `revert` / `reconcile` / `sync` / `resolve`)
 * rewrites workspace files, which the watcher would otherwise read as external
 * drift and re-query — but the mutation's own
 * {@link PerforceClient._invalidateAfterMutation} + post-mutation refresh
 * already covers that. The window is sized to outlast a typical mutation plus
 * its follow-up refresh, because watcher events arrive late (RPC forwarding is
 * not synchronous with the child's writes) and would otherwise pile a second
 * query on top. It is deliberately NOT tied to the child's lifetime: a mutation
 * that outlives the window (a whole-workspace `sync`) leaks its late writes to
 * the watcher and costs one redundant narrow query — wasteful, not wrong, and
 * cheaper than keeping a suppression counter honest across every failure path.
 *
 * The cost runs the other way too, and is accepted: events arriving *inside* the
 * window are dropped outright ({@link PerforceClient._onExternalFileEvent}), not
 * deferred, so a genuinely external change landing during a mutation — or during
 * the window a *failed* mutation still armed — waits for the next session's scan.
 * Deferring them instead would mean queueing the mutation's own thousands of
 * writes, which is the flood this window exists to stop; and the window must be
 * armed before the child runs, since that is when the writes happen, so keying
 * it on success is not an option. Events queued *before* the window opens are a
 * different case and are deferred rather than dropped (see
 * {@link PerforceClient._flushExternalChanges}).
 */
const SELF_MUTATION_SUPPRESS_MS = 5000

/**
 * The tail suppression window armed when a sync releases its full-lifecycle
 * suspension ({@link PerforceClient._endExternalSuspend}). The sync's own writes
 * reach the watcher late (RPC forwarding is not synchronous with the child's
 * writes), so without a fresh window the write flood would re-enter the pipeline
 * as "external drift" the moment the suspension lifts. Named separately from
 * {@link SELF_MUTATION_SUPPRESS_MS} so a wide-sync tail can be tuned on its own.
 */
const SYNC_TAIL_SUPPRESS_MS = 5000

/** What a `p4 sync` run reports back — see {@link PerforceClient.sync}. */
export interface SyncRunResult {
  readonly ok: boolean
  readonly cancelled: boolean
  readonly summary: SyncRunSummary | undefined
  /**
   * The files an `allwrite noclobber` client refused because they hold
   * uncollected local work (`summary.refusedModified` is their count). Carried
   * out so the caller can offer to diff them: the refusal already names every
   * path, and re-deriving them with a second p4 call would be both slower and
   * free to disagree with the run the user is being told about.
   */
  readonly refusedFiles: readonly SyncPreviewFile[]
  /**
   * The files refused because an UNTRACKED file already sits at the target path
   * (`summary.refusedOverwrite` is their count). Kept apart from
   * {@link refusedFiles}: these are NOT in the have table, so there is no local
   * work to diff or collect — the only remedies are a force get or the user
   * removing the orphan. They feed the force-get picker with their own label
   * color, never the collect/diff channel.
   */
  readonly refusedOverwriteFiles: readonly SyncPreviewFile[]
  readonly error: { kind: SyncErrorKind; suggestion: string } | undefined
  /**
   * The editor refused this get before any engine could run it (see
   * {@link _nativeGetReject}). `ok: false` alone cannot say that: it also means
   * "p4 ran and failed", which is a different fact about a different process —
   * a refusal has no engine to name, no summary, and no transfer time. The
   * reason itself travels in {@link error}.
   */
  readonly notRun?: boolean
  /**
   * What only this class can observe about the run — the engine that served it,
   * the parallel-thread knob in force, and the I/O counters snapshotted before
   * the sync teardown zeroes them (see {@link _withSyncFacts}). Consumed by the
   * sync history; absent only for results this client did not decorate.
   */
  readonly facts?: SyncRunFacts
}

/** True when a path is a spreadsheet the Excel extension should diff in a webview. */
function isSpreadsheetPath(path: string): boolean {
  const lower = path.toLowerCase()
  return SPREADSHEET_EXTS.some((ext) => lower.endsWith(ext))
}

/** First non-empty stderr line — p4's per-file refusal reason, used as the
 *  human-facing `skipped`/`keptOpen` cause. */
function firstStderrLine(stderr: string): string | undefined {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
}

/** Accept both the legacy bare depot-path list and the review-file shape, dedupe
 *  by depot path (callers may merge mapped + unmapped groups) and default the
 *  status to M. */
function normalizeUnshelveTargets(
  targets: readonly (string | UnshelveTarget)[],
): NormalizedUnshelveTarget[] {
  const seen = new Set<string>()
  const out: NormalizedUnshelveTarget[] = []
  for (const target of targets) {
    const depotFile = typeof target === 'string' ? target : target.depotFile
    if (!depotFile || seen.has(depotFile)) continue
    seen.add(depotFile)
    out.push({
      depotFile,
      status: typeof target === 'string' ? 'M' : (target.status ?? 'M'),
    })
  }
  return out
}

/** Last non-empty line — where δ's human-readable stderr report puts its
 *  conclusion (the report itself runs above the `error: …` chain). */
function lastNonEmptyLine(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line.length > 0) return line
  }
  return undefined
}

function sameScopeDirs(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((dir, i) => scopeKey(dir) === scopeKey(b[i] ?? ''))
}

/**
 * Normalize and collapse a caller-supplied scope into the shallowest directories:
 * trailing separators stripped, case-insensitive duplicates collapsed, and any
 * directory nested under another dropped.
 *
 * Shared by the reconcile and sync scopes; pure.
 */
function normalizeScopeDirs(paths: readonly string[]): string[] {
  return collapseScopeDirs(paths)
}

/**
 * Normalize a caller-supplied scope-file list: trailing separators stripped and
 * case-insensitive duplicates collapsed (the same canonicalization
 * {@link normalizeScopeDirs} applies). NO nesting collapse — a file never
 * "contains" another scope entry, so the directory ancestor-collapse would only
 * ever drop a genuinely distinct file.
 */
function normalizeScopeFiles(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const trimmed = p.replace(/[/\\]+$/, '')
    const key = scopeKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/** Coerce the `readonly string[] | string | undefined` a scope setter accepts
 *  into a plain list. */
function asScopeList(localPaths: readonly string[] | string | undefined): readonly string[] {
  if (localPaths === undefined) return []
  return typeof localPaths === 'string' ? [localPaths] : localPaths
}

/** Display-only relative path for the scan-progress readout: `dir` under the
 *  client root as a forward-slashed relative path (`.` for the root itself).
 *  Presentation only — path identity elsewhere goes through pathUtil. */
function displayScanDir(dir: string, root: string): string {
  const rel = relative(root, dir)
  return rel === '' ? '.' : rel.replace(/\\/g, '/')
}

/** The one revision spec δ's `--to` can carry: a changelist. `@0` is excluded on
 *  purpose — δ's parser rejects it as a usage error (in p4 it means "before the
 *  first revision", which would delete every local file). */
const P4DELTA_SYNC_CHANGELIST_SPEC = /^@[1-9]\d*$/

/**
 * One δ sync record as a progress tick, or undefined when it is not a file
 * action. The depot path's last segment is the display name — the same one the
 * native streaming path shows (`syncLineFile` reads the same way), so the bar
 * looks identical whichever engine is running.
 */
function syncProgressTick(record: P4deltaRecord): { file: string | undefined } | undefined {
  if (record['kind'] !== 'file' || record['mode'] !== 'sync') return undefined
  const klass = record['class']
  // revert / restore 是强制修复档的类（普通 get 不会发）；untracked 是删除未跟踪档的类，
  // 它也是逐文件动作，同样要推进进度条。
  if (
    klass !== 'add' &&
    klass !== 'update' &&
    klass !== 'delete' &&
    klass !== 'resolve' &&
    klass !== 'revert' &&
    klass !== 'restore' &&
    klass !== 'untracked'
  ) {
    return undefined
  }
  const depotFile = record['depotFile']
  const name =
    typeof depotFile === 'string' ? depotFile.slice(depotFile.lastIndexOf('/') + 1) : undefined
  return { file: name !== undefined && name !== '' ? name : undefined }
}

/** δ's `step`/`total` as an ordinal, or undefined unless the record carries
 *  both as finite numbers: a lone `total` would render as `Phase ?/7`, and the
 *  contract calls these records hints — the honest reading of a half-formed one
 *  is "no ordinal", not a guess at the missing half. */
function deltaPhaseOrdinal(record: P4deltaRecord): { step: number; total: number } | undefined {
  const step = record['step']
  const total = record['total']
  if (typeof step !== 'number' || !Number.isFinite(step)) return undefined
  if (typeof total !== 'number' || !Number.isFinite(total)) return undefined
  return { step, total }
}

/** The revision suffix as a log fragment: `#head` is the default and says
 *  nothing, anything else (`#4`, `@4521`, `@2026/08/01`) is what makes one get
 *  different from the next — and it is what a user reading "why did this pull
 *  land an old revision" needs on the line. */
function specSuffix(spec: string): string {
  return spec === '#head' ? '' : ` ${spec}`
}

/** The parts of a get's options that decide which engine may run it. */
interface GetRangeOptions {
  readonly scope?: readonly string[]
  readonly scopeTargets?: readonly SyncScopeTarget[]
  readonly force?: boolean
  readonly deleteUntracked?: boolean
  readonly overrideScope?: boolean
}

/** Where a get goes when δ is the question: the engine (with the reason it was
 *  handed the get before a scan round proved it, if it was), or why δ does not
 *  take it — no reason at all when p4 simply runs it. */
type P4deltaGetRoute =
  | {
      readonly engine: P4deltaService
      readonly aheadOfVerdict?: string
      readonly reason?: undefined
    }
  | { readonly engine?: undefined; readonly aheadOfVerdict?: undefined; readonly reason?: string }

/** The half of a get refusal that says why δ did not run it instead. */
function p4deltaCannotRunEither(reason: string): string {
  return `p4delta cannot run it either (${reason})`
}

/**
 * δ's positional targets: ONE argv per target, a directory spelled with the
 * explicit recursive suffix and a file with its plain local path.
 *
 * The paths are handed over RAW — no p4 filespec escaping. δ escapes at the p4
 * boundary, so a literal `#`, `@`, `%`, `*` or `?` in a name stays that name;
 * pre-escaping would make the engine look for a file called `con%40tent`. The
 * `/...` suffix is the only spelling this side adds, and it is what tells the
 * engine "this is a directory" for a path that is not on disk yet.
 */
function p4deltaTargetArgs(targets: readonly SyncScopeTarget[]): string[] {
  return targets.map((target) =>
    target.isDirectory ? `${target.path.replace(/[/\\]+$/, '')}/...` : target.path,
  )
}

/**
 * Why a δ run does not count as an answer, or undefined when it does.
 *
 * Shared by the whole-scope scan and the narrow per-batch query on purpose: the
 * two used to be separate copies of the same table, and the copies had already
 * drifted — the narrow one rejected a `handoff` record and the scan's did not,
 * so one and the same stream read as "nothing drifted" on the scan and "no
 * conclusion" on the narrow query. A scan that reads it the permissive way
 * publishes an empty drift set AND writes the checkpoint that makes the answer
 * stick; the same shape must never mean two things.
 *
 * The contract's hard rules: a stream without a `summary` has no conclusion
 * (killed, crashed, cancelled), a non-JSON stdout line means the binary is not
 * the engine we think it is, and exit 2 is a usage error. `ok:false` is a
 * partial stream too — except `no-entry-matched`, which is the complete, correct
 * answer for a scope whose entries are all gone (an emptied focus folder), not a
 * failure. A summary for another `mode` answered a different question (a wiring
 * bug, an engine that picked its own default, or a build whose contract moved):
 * reading its records as this run's answer is how a scan ends up publishing —
 * and checkpointing — a set the caller never asked about. `handoff` is δ saying
 * it passed files to native p4 without reporting the action they would take; the
 * open-mode contract translates those into normal file records, so one surviving
 * is a stream this reader cannot conclude from.
 */
function p4deltaContractFailure(
  result: P4deltaRunResult,
  summary: P4deltaSummary | undefined,
): string | undefined {
  if (result.sawNonJsonStdout) return 'stdout carried a non-JSON line'
  if (result.code === 2) return 'usage error (exit 2)'
  if (summary === undefined) {
    return `no summary (exit ${result.code}${result.signal !== null ? `, signal ${result.signal}` : ''})`
  }
  if (result.records.some((r) => r['kind'] === 'file' && r['class'] === 'handoff')) {
    return 'files handed off to p4 with no action reported'
  }
  if (summary.mode !== 'open') {
    return `summary reports mode ${summary.mode ?? '<none>'} (expected open)`
  }
  if (!summary.ok && summary.reason !== 'no-entry-matched') {
    return `run did not conclude (${summary.reason ?? 'error'})`
  }
  return undefined
}

/** Creates the RPC-backed working-tree watcher; injectable for tests (mirrors
 *  git's `RepositoryWatcher.CreateFileSystemWatcher`). */
export type CreateFileSystemWatcher = (globPattern: GlobPattern) => FileSystemWatcher

/**
 * The range one collect / clean runs over, as the CALLER named it.
 *
 * `targets` is the real form, and the only one that survives a dialog: raw typed
 * local paths (a selection, a drift row, the daily scope's own includes). The
 * operation re-derives everything from them AT EXECUTION — intersecting the
 * scope and carving around the exclusions in force then — because a
 * confirmation may be minutes old when the write starts, and a config edited in
 * that window must change the run rather than be smuggled past by a list that
 * was computed before it.
 *
 * `specs` exists for the one range with no local targets behind it at all: a
 * depot spelling the caller named itself (`//...`, `//depot/x#rev`), which p4
 * reads as written and the daily scope never had a vote over.
 *
 * A pre-built carve product (`<dir>/*` fragments) is deliberately NOT
 * expressible here — that shape is exactly what made the window above unsafe.
 */
export interface WriteRange {
  readonly targets?: readonly SyncScopeTarget[]
  readonly specs?: readonly string[]
}

/** What one collect / clean carries besides its range. */
export interface WriteOptions {
  /**
   * The exact targets the user authorized through the noise gate
   * (`perforce.reconcile.excludeFolders`), never a copy of the rules those
   * targets were covered by.
   *
   * The rules are read HERE, at the write, from the setting in force
   * ({@link PerforceClient.currentReconcileRules} + `noiseFor`), and only the
   * rules covering these targets are lifted: a rule that appears between the
   * dialog and the run still shields everything the user did not name, and a
   * sibling, parent or nested target riding in the same batch keeps its rules.
   * Carrying a frozen rule set instead is what let a setting edited while the
   * dialog was up be silently overridden by the reading the dialog showed.
   */
  readonly confirmedTargets?: readonly SyncScopeTarget[]
  /**
   * The user's own "run as chosen" answer to the SCOPE question
   * ({@link PerforceClient.checkScopeTargets}): this call runs over exactly the
   * targets it names, with the scope's own exclusions set aside — the same thing
   * δ's `--no-scope-file` says. It never lifts the reconcile rules, and it is
   * only ever produced by a button the user pressed.
   */
  readonly overrideScope?: boolean
}

/** Construction-time dependencies beyond the positional connection/cache params.
 *  `log` is the output-channel logger; `createFileSystemWatcher` arms the
 *  external-change watcher that keeps the reconcile-scan checkpoints honest —
 *  when absent the client simply does not watch (external changes are then only
 *  caught by the next session's checkpoint-expiry rescan). */
export interface PerforceClientOptions {
  readonly log?: (msg: string) => void
  readonly createFileSystemWatcher?: CreateFileSystemWatcher
  /**
   * Directory the external-change watcher is anchored at — the OPEN FOLDER, not
   * the client root. The two differ whenever the client root is an ancestor of
   * the open folder (a game workspace mapping far more than what the user
   * opened, which {@link discoverClient} explicitly accepts), and the difference
   * decides how the watch is realized: a base inside the workspace joins the
   * workbench's out-of-process watch plan and inherits its `files.watcherExclude`
   * pruning, while a base OUTSIDE it arms an unfiltered in-main recursive
   * `fs.watch` over the whole client root — which on linux is the ENOSPC crash
   * `extensions/git/src/repositoryWatcher.ts` exists to avoid. Anchoring at the
   * open folder is also never a coverage loss: the reconcile scope is resolved
   * against that same folder, so nothing the scan can report lives above it.
   * Absent (tests, `switchClient` before a folder is known) → no watch.
   */
  readonly watchRoot?: string
  /**
   * The OPENED workspace folder: the boundary of the daily scope. Distinct from
   * {@link PerforceClient.root} (the client root) whenever the client maps more
   * than the folder the user opened — which is the normal case for a game
   * workspace, and exactly why every daily operation is bounded by this one.
   * Absent (tests, a client built before a folder is known) → the root.
   */
  readonly workspaceRoot?: string
  /** Overrides the `.p4delta-scope` read; tests inject an in-memory answer
   *  because their client root does not exist on the real filesystem. */
  readonly readScope?: (clientRoot: string) => ScopeConfigRead
  /** Overrides the path identity rules the scope arithmetic uses (case folding,
   *  separator shape). Defaults to the host's; tests pin them so a
   *  windows-shaped expectation means the same thing on every platform. */
  readonly scopePathStyle?: PathStyle
  /** Overrides {@link EXTERNAL_CHANGE_DEBOUNCE_MS}; tests pass 0 so the
   *  coalesced flush is a single deterministic macrotask. */
  readonly externalChangeDebounceMs?: number
  /**
   * Whether a scope file currently exists on disk, consulted by the reconcile
   * scan's per-file phase to skip querying a vanished file (a missing file has
   * no drift to report, and asking p4 about it is a wasted spawn). Defaults to
   * `node:fs.existsSync`; tests inject an in-memory answer because their client
   * root (`X:/p4ws/main`) does not exist on the real filesystem.
   */
  readonly scopeFileExists?: (absolutePath: string) => boolean
  /**
   * The δ engine this session may use, or absent when it must not (disabled in
   * the settings, no executable resolved, or a resolved path that is not there
   * — all decided in `extension.ts`, the only place workspace configuration is
   * read). `exe` is the path that gate admitted; the client builds its own
   * {@link P4deltaService} around it and can be re-pointed at runtime via
   * {@link PerforceClient.setP4delta}.
   *
   * `extraEnv` rides on every δ run of this session. The extension uses it for
   * `P4_EXE` — the `p4` the engine must hand undigestable files to — when it had
   * to resolve `p4` itself (a script override), because δ would otherwise look
   * one up on its own and hand files to a different client.
   */
  readonly p4delta?: {
    readonly exe: string
    readonly extraEnv?: Readonly<Record<string, string>>
  }
  /**
   * δ's diagnostic outlet (the `P4delta` output channel plus the on-disk run
   * log), built once by `extension.ts` and shared by every client of the
   * session. `P4deltaService` streams each run's own report here with the run
   * id stamped on every line, which is why the four call sites below no longer
   * replay `result.log` into the Perforce channel one run at a time.
   *
   * Absent (tests, a synthetic client) → the service falls back to that channel
   * rather than dropping the diagnostics.
   */
  readonly p4deltaLog?: P4deltaLogSink
}

/** One file to restore for "Apply to Local". `status` is the review action
 *  letter (A/M/D/R); the cross-stream fallback uses it to pick edit/add/skip. */
export interface UnshelveTarget {
  readonly depotFile: string
  readonly status?: string
}

export interface UnshelveFilesOptions {
  readonly intoChangelist?: boolean
  /** Cross-stream opt-in. Only honored together with {@link stream}. */
  readonly force?: boolean
  /** The review version's stream, normalized to `//depot/...`. */
  readonly stream?: string
  /** Opened workspace folder; fallback targets outside it are skipped unless
   *  {@link includeOutside}. */
  readonly workspaceRoot?: string
  readonly includeOutside?: boolean
}

interface NormalizedUnshelveTarget {
  readonly depotFile: string
  readonly status: string
}

/** A cross-stream file after path mapping and `p4 where` verification. */
interface CrossStreamEntry {
  readonly source: string
  readonly target: string
  readonly local: string
  readonly status: string
}

interface ApplyGroupResult {
  applied: string[]
  skipped: { depotFile: string; reason: string }[]
}

export class PerforceClient {
  private readonly _p4: P4Service
  /** Kept for the δ service, which shares the same gate and connection as
   *  {@link _p4} but is built (and re-built) by {@link setP4delta}. */
  private readonly _gate: ConcurrencyGate
  private readonly _p4Connection: P4Connection
  /** The δ engine for this session, or undefined while the session runs native
   *  (no option passed, the setting is off, or the engine was disarmed — see
   *  {@link _p4deltaDisarmed}). */
  private _p4delta: P4deltaService | undefined
  /** Consecutive δ runs that failed to answer — gets, writes, narrow queries
   *  and scans share one ladder. Reset by any run that concluded and by
   *  {@link setP4delta}; at {@link P4DELTA_MAX_CONSECUTIVE_FAILURES} the engine
   *  is disarmed. */
  private _p4deltaFailures = 0
  /** Latched once the failure ladder trips: every later get, write, narrow query
   *  and scan this session runs native ({@link PerforceClient._p4deltaEngine}),
   *  and only a reconfiguration ({@link setP4delta}) clears it. A success does
   *  not: the engine already proved it cannot answer this workspace's
   *  questions. */
  private _p4deltaDisarmed = false
  /** Which engine the current scan round writes checkpoints under — part of the
   *  key fingerprint ({@link _reconcileScanFingerprint}), so the two engines'
   *  checkpoints can never alias: a δ snapshot is whole-scope under the client
   *  root while a native one is per-directory, and replaying one as the other
   *  would publish a different set of rows. Set by the dispatcher before either
   *  path runs, and switched back to `'native'` when a failed δ round falls
   *  through, so the fallback's checkpoints are native ones. Also the verdict
   *  narrow queries and writes follow ({@link PerforceClient._p4deltaEngine}): the
   *  round that selected δ is the one that proved δ can answer this workspace.
   *  A reconfiguration ({@link setP4delta}) retracts that proof as well — it
   *  belongs to the engine that produced it. */
  private _reconcileScanEngine: 'native' | 'p4delta' = 'native'
  private readonly _sc: SourceControl
  private readonly _cache: P4Cache
  private readonly _baseline: BaselineProvider
  /** Live groups by group id (default / cl:<n>), so refresh can reuse or drop. */
  private readonly _groups = new Map<string, SourceControlResourceGroup>()
  /** The last set handed to {@link _applyGroups}, kept so {@link
   *  notifyScmStateChanged} can re-publish it without asking the server. */
  private _desiredGroups: readonly DesiredGroup[] = []
  /** The pinned "needs resolve" group, created before the changelist groups so it
   *  renders at the top (the SCM view renders groups in creation order). Hidden
   *  when empty, never in {@link _groups}, released in dispose(). */
  private readonly _resolveGroup: SourceControlResourceGroup
  /** The pinned working-tree drift group — files whose disk content diverged from
   *  the depot but that aren't opened. Created after {@link _resolveGroup} (a
   *  conflict blocks submit, drift does not, and git renders Merge Changes above
   *  Changes for the same reason) and before any changelist group. Hidden when
   *  empty, never in {@link _groups}, released in dispose(). */
  private readonly _reconcileGroup: SourceControlResourceGroup
  /**
   * The authoritative working-tree drift set, keyed by {@link scopeKey} of the
   * row's local path. This is the single source the drift group and (via the
   * renderer's own folder aggregation) the Explorer folder tint both read.
   *
   * It exists because the old design published each scanned directory's hints and
   * then forgot them, folding the answer into an aggregate that stored only the
   * winning file per directory. That aggregate is irretractable by construction —
   * once file identity is discarded there is no way to answer "is anything ELSE
   * in this directory still dirty", so a reverted folder stayed tinted. Keeping
   * the rows makes retraction the free side effect of a whole-array assignment,
   * exactly as it is for git.
   */
  private readonly _driftFiles = new Map<string, ReconcileFile>()
  /** Which drift keys each scanned directory contributed, so re-scanning that
   *  directory can drop its previous contribution without walking the whole set
   *  (its new answer is authoritative for its own subtree, including rows an
   *  earlier partial batch of the same directory had reported). */
  private readonly _driftByScanDir = new Map<string, readonly string[]>()
  /** Drift keys owned by the watcher's per-file channel rather than by a scanned
   *  directory. Tracked separately so a later scan of a covering directory can
   *  drop them: that scan's answer supersedes a per-file answer from before it,
   *  and these keys are in no directory's contribution list. */
  private readonly _driftWatchedKeys = new Set<string>()
  private _driftApplyTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the last assignment truncated at {@link _reconcileLimit}, so the
   *  log line fires on the transition instead of once per assignment. */
  private _driftTruncated = false
  private _driftShown = 0
  private _driftTotal = 0
  /** Last label written to the group, so the throttled progress tick only crosses
   *  the RPC boundary when the text actually changed. */
  private _driftLabel: string | undefined
  private _reconcileLimit = RECONCILE_LIMIT_DEFAULT
  /** Normalized client paths currently opened, from the last refresh. Lets the
   *  on-demand working-tree hint skip files p4 already tracks without a fresh
   *  `opened` round-trip. Mutable because revert -k must drop entries before the
   *  next refresh rebuilds the set. */
  private _openedPaths: Set<string> = new Set()
  /** Normalized client paths the server still reports unresolved, from the last
   *  refresh. The authoritative "what's left to resolve" after a resolve run. */
  private _unresolvedPaths: ReadonlySet<string> = new Set()
  /** Normalized client path → the changelist it's open in ('default' or a numbered
   *  id), from the last refresh. Lets file-scoped shelve resolve which changelist a
   *  clicked row belongs to without another `p4 opened` round-trip. */
  private _changelistByPath: ReadonlyMap<string, string> = new Map()
  /** Opened files by normalized local path from the last refresh, so multi-file
   *  review can read the action without another `p4 opened` round-trip. */
  private _openedFileByPath: ReadonlyMap<string, OpenedFile> = new Map()
  /** Shelved files by owning changelist id from the last refresh. */
  private _shelvedByChangelist: ReadonlyMap<string, readonly ShelvedFile[]> = new Map()
  /** Opened-file count from the last refresh. Contributes half of the SCM badge
   *  (the other half is the working-tree drift total); see {@link _updateScmCount}. */
  private _openedCount = 0
  private readonly _changeListeners = new Set<() => void>()
  /** Pending numbered changelists from the last refresh, for reopen quick-picks. */
  private _pending: readonly PendingChangelist[] = []
  private _connection: ConnectionState = 'connected'
  private _refreshing = false
  private _queued = false
  private _inFlightRefresh: Promise<void> | undefined
  /** The scope the on-demand working-tree hint covers, as plain local
   *  directories. Empty means the whole client — narrowed to the workspace focus
   *  folders (or the opened folder) so a query never reports a file the user
   *  deliberately scoped out (see {@link setReconcileScope}). */
  private _reconcileScopeDirs: readonly string[] = []
  /** Scope entries that resolve to a single FILE, not a directory (a focus
   *  entry like `Source/Client/Run.bat`). Unlike the directories these are never
   *  walked recursively — each is re-verified fresh every session by a narrow
   *  per-file `reconcile -n` and never checkpointed (see
   *  {@link setReconcileScope}). Empty when no focus entry is a file. */
  private _reconcileScopeFiles: readonly string[] = []
  /** When set, files sitting DIRECTLY in this directory are in the focus too —
   *  the workbench's `workspace.focusShowRootFiles`, so the drift group lists the
   *  root files the Explorer shows. Only the display predicate reads it; the
   *  existing root files reach the scan through `_reconcileScopeFiles`. */
  private _reconcileScopeRootFilesOf: string | undefined
  /** Local directories excluded from reconcile discovery and the background
   *  scan, as ONE set: the daily scope's own directory exclusions unioned with
   *  the configured reconcile noise (`perforce.reconcile.excludeFolders`). The
   *  merge is one-way and deliberate — every consumer of this field is a
   *  reconcile-style walk, a hint query or a carve, all of which must skip
   *  both. Anything that answers a question about the WORKSPACE RANGE (the
   *  daily scope, the default get, the sync ledger, the scope dialog, opened
   *  changelist operations) reads the scope's own exclusions instead, never this
   *  field: see {@link _scopeExcludeDirs} / {@link dailyScope}. */
  private _reconcileExcludeDirs: readonly string[] = []
  /** Exact local FILES the reconcile machinery must not touch, as one set: the
   *  scope's file exclusions (the config file's own self-exclusion above all,
   *  which each side derives from the config it read) plus the noise entries that
   *  did not resolve to a directory. They are not directories, so no walk skips
   *  them: they are what {@link nativeWriteReject} refuses a `<dir>/*` spec over
   *  and what {@link _isExcluded} drops. */
  private _reconcileExcludeFiles: readonly string[] = []
  /** The daily scope's OWN directory exclusions, kept apart from the noise so
   *  the merged set above can be recomputed when either side moves. */
  private _scopeExcludeDirs: readonly string[] = []
  /** The daily scope's OWN file exclusions (see {@link scopeExcludeFiles}). */
  private _scopeExcludeFiles: readonly string[] = []
  /** The configured reconcile noise (`perforce.reconcile.excludeFolders`), the
   *  only source of it. Kept typed (dirs vs files) because the δ request carries
   *  the kind, and separate from the scope's exclusions because the two answer
   *  different questions: a get runs over the scope with the noise applied by
   *  nobody, and editing the noise must not orphan a pending get preview. */
  private _reconcileNoise: ReconcileNoiseConfig = EMPTY_RECONCILE_NOISE
  /**
   * The daily scope this session last resolved, or undefined while it is
   * unresolved/blocked/empty. Computed locally (@link resolveScope) from the
   * client root's `.p4delta-scope` — no δ round trip, no snapshot file, no
   * fingerprint: the editor parses the same JSON δ does, so "what range is in
   * force" is a local answer.
   */
  private _scopeView: ScopeView | undefined
  /** The state {@link _scopeView} is in; see {@link ScopeState}. */
  private _scopeState: ScopeState = 'unresolved'
  /** Why the scope is unusable, when {@link _scopeState} says so. */
  private _scopeReason: string | undefined
  /** The read that produced {@link _scopeView}, for the log line and for the
   *  watcher's "did the config actually change" comparison. */
  private _scopeRead: ScopeConfigRead | undefined
  /** Path identity rules this client's scope arithmetic uses. */
  private readonly _style: PathStyle
  /** The opened workspace folder, canonical — the daily scope's boundary. */
  private readonly _workspaceRoot: string
  /** The `.p4delta-scope` read; injectable for tests (see
   *  {@link PerforceClientOptions.readScope}). */
  private readonly _readScope: (clientRoot: string) => ScopeConfigRead
  /** Filespecs a scope-less `sync` covers: the DAILY scope (opened workspace ∩
   *  `.p4delta-scope`), derived by {@link _applyScopeBase} — never the focus
   *  folders, and never `//...`. Until the first resolution it is the client
   *  root, which is the same thing a workspace with no config file resolves to. */
  private _syncScopes: readonly string[] = []
  private _syncScopeDirs: readonly string[] = []
  /** Coalesces the watcher burst of one config save into one re-resolution. */
  private _scopeRecheckTimer: ReturnType<typeof setTimeout> | undefined
  /** The last scope state the notice saw (see {@link _noteScopeState}). */
  private _scopeNotice: { state: ScopeState; reason: string | undefined } | undefined
  /** The command layer's notice for a scope that became unusable. */
  private _onScopeBlocked: ((reason: string | undefined) => void) | undefined
  /** Identity of the daily scope the checkpoint keys were built under
   *  ({@link scopeIdentity}). A local digest of the resolved range, so a config
   *  edit that moves the range orphans every checkpoint batch at once — and a
   *  comment-only edit that does not move it leaves them alone. */
  private _scopeIdentity = 'unresolved'
  /**
   * What the last CONCLUDED {@link previewSync} was about — the revision it
   * asked for and the range identity it read. Kept for exactly one purpose:
   * telling the user when the get that follows runs under a different range than
   * the one they just looked at ({@link _noteSyncPreviewDrift}).
   *
   * It is not a contract: no token, no TTL, nothing to adopt and nothing a get
   * must match. Only the preview-relevant inputs are here — the range identity
   * deliberately excludes the reconcile noise, which no get reads, so editing
   * that setting cannot make this notice fire.
   */
  private _syncPreview: { readonly spec: string; readonly scopeIdentity: string } | undefined
  /** In-flight opened-by-others scan, so it can't overlap itself and tests can
   *  await it. */
  private _backgroundOpenedByOthers: Promise<void> | undefined
  /** `_now()` of the last opened-by-others scan that actually ran p4, for the
   *  interval floor. */
  private _lastOpenedByOthersAt = 0
  /** Count of files other clients have open, from the last completed scan;
   *  undefined = never scanned. */
  private _openedByOthersCount: number | undefined
  /** Whether {@link _openedByOthersCount} is the decoration cap rather than a
   *  true total. */
  private _openedByOthersCapped = false
  /** Whether opened-by-others scans run automatically
   *  (`perforce.openedByOthers.autoCheck`). */
  private _openedByOthersAutoCheck = false
  /** Configured floor between automatic opened-by-others scans, in ms. */
  private _openedByOthersIntervalMs = OPENED_BY_OTHERS_MIN_INTERVAL_MS
  /** In-flight background reconcile scan, so it can't overlap itself and tests
   *  can await it. */
  private _backgroundReconcileScan: Promise<void> | undefined
  /** Abort source of the in-flight reconcile scan, if any — the one operation
   *  {@link _goOffline} is allowed to abort (a connection loss makes every
   *  remaining batch a doomed spawn, but other in-flight cancellable work, like
   *  a submit, owns its own failure reporting and must not be killed). */
  private _reconcileScanCancelSource: AbortController | undefined
  /** Whether the scan for this session has been armed. Set when the scan is
   *  scheduled and cleared on three occasions: when the connection drops
   *  ({@link _goOffline}) — a scan that never finished because the server went
   *  away must be able to re-arm when the connection comes back, because the
   *  un-scanned directories have no checkpoints to resume from — when the
   *  reconcile scope or its exclusions change
   *  ({@link _resetReconcileScanForScopeChange}), so the new scope re-preheats,
   *  and when the δ engine is (re)configured ({@link setP4delta}), because a
   *  round that proved a replaced binary says nothing about its successor. Those
   *  are the ONLY re-arms. The scope and engine resets both land in
   *  {@link _restartReconcileScan}; the offline clear does not go through it —
   *  the reconnect's refresh tail does that re-arming, and
   *  `scheduleReconcileScan`'s connection guard is what defers it until then. An
   *  external file change deliberately does not clear this, because its narrow
   *  query already published the drift for this session (see
   *  {@link _flushExternalChanges}) and the invalidated checkpoint is there for
   *  the NEXT one. A user-initiated cancel keeps it set: that is a deliberate
   *  "stop scanning this session", and completed checkpoints survive for the
   *  next one. */
  private _reconcileScanArmed = false
  /** Configured ceiling for one directory batch (`perforce.reconcileScan.maxBatchDurationMs`). */
  private _reconcileScanMaxBatchMs = RECONCILE_SCAN_DEFAULT_MAX_BATCH_MS
  /** Injected `workspace.createFileSystemWatcher` (undefined = no working-tree
   *  watch; see {@link PerforceClientOptions}). */
  private readonly _createFileSystemWatcher: CreateFileSystemWatcher | undefined
  /** Directory the working-tree watch is anchored at — the open folder, NOT
   *  {@link root} (see {@link PerforceClientOptions.watchRoot}). */
  private readonly _watchRoot: string | undefined
  /** Debounce delay for external file events ({@link EXTERNAL_CHANGE_DEBOUNCE_MS}). */
  private readonly _externalChangeDebounceMs: number
  /** Whether a scope file exists on disk ({@link PerforceClientOptions.scopeFileExists}). */
  private readonly _scopeFileExists: (absolutePath: string) => boolean
  /** The live RPC working-tree watcher, if {@link _createFileSystemWatcher} was
   *  provided. */
  private _workingTreeWatcher: FileSystemWatcher | undefined
  /** Event subscriptions of {@link _workingTreeWatcher}, released in dispose(). */
  private readonly _watcherSubscriptions: Disposable[] = []
  /** Local paths the watcher reported since the last debounce flush — drained by
   *  {@link _flushExternalChanges}. */
  private readonly _externalChangePending = new Set<string>()
  private _externalChangeOverflow = false
  private _externalReinvalidateAll = false
  private _externalStreamPaths = 0
  private _externalBudgetStartedAt = Number.NEGATIVE_INFINITY
  private _externalLastEventAt = Number.NEGATIVE_INFINITY
  /** The pending debounce timer for {@link _externalChangePending}. */
  private _externalChangeTimer: ReturnType<typeof setTimeout> | undefined
  /** Set while a flush has been deferred once past a mutation's suppression
   *  window, so the retry flushes unconditionally instead of deferring forever
   *  (see {@link _flushExternalChanges}). */
  private _externalFlushDeferred = false
  /** Paths whose checkpoint invalidation must be REDONE once the in-flight scan
   *  round settles: that round may be re-writing a checkpoint from a read that
   *  predates the change, undoing the invalidation the flush just did. Only
   *  populated by the cases that cannot be patched in place (see
   *  {@link _invalidateAndLatch}) — a patched checkpoint needs no replay, since
   *  the patch bumps the key's generation and a round's stale write is refused.
   *  Only the invalidation is replayed, never another scan round. */
  private readonly _externalReinvalidatePaths = new Set<string>()
  /** Paths {@link _flushExternalChanges} answered authoritatively by folding them
   *  into a covering checkpoint. The settle-time replay
   *  ({@link _externalReinvalidatePaths}) treats these as already-correct: a
   *  merged checkpoint is the flush's own narrow-query answer, and re-invalidate
   *  would only throw it away and re-introduce a full re-walk next session.
   *  Its lifetime must match the latch set's exactly — from the latch to the
   *  round's settle, cleared only where that set is (the scan's `.finally`,
   *  {@link _goOffline}, `dispose`). Clearing it per flush instead would let an
   *  empty flush, or a second flush before the round settles, forget a patch
   *  whose latch entry survives — silently restoring the destructive replay. */
  private readonly _externalPatchedPaths = new Set<string>()
  /** The in-flight narrow query of {@link _flushExternalChanges}, awaited by
   *  {@link whenExternalFlushSettled}. */
  private _externalFlushInFlight: Promise<void> | undefined
  /** `_now()` until which the watcher ignores events — the plugin's own
   *  disk mutations (see {@link SELF_MUTATION_SUPPRESS_MS}). */
  private _suppressExternalUntil = 0
  /** Depth of nested sync-lifecycle suspensions of external-drift handling
   *  (see {@link _beginExternalSuspend}). A counter, not a flag: runSync is
   *  reachable from the status bar, the Explorer, the graph and the timeline,
   *  and `_busyOps` is a stack — a flag would be released by whichever sync
   *  finished first. */
  private _externalSuspendCount = 0
  /** Watcher events observed while a sync-lifecycle suspension is armed — the
   *  status bar's disk-liveness counter (see {@link SyncProgress.diskWrites}).
   *  Reset when the suspension depth goes 0 → 1. */
  private _syncDiskWrites = 0
  /** Bytes read/written by the sync's p4 process tree since the current
   *  suspension armed (see {@link SyncProgress.ioReadBytes}), and whether this
   *  run has a sampler at all — the presence bit that decides whether the DTO
   *  carries them. Both reset on the same 0 → 1 transition as
   *  {@link _syncDiskWrites}. */
  private _syncIoReadBytes = 0
  private _syncIoWriteBytes = 0
  /** The third (Windows) counter — see {@link SyncProgress.ioOtherBytes}. Same
   *  reset points as the other two. */
  private _syncIoOtherBytes = 0
  private _syncIoActive = false
  /** Whether any sample actually arrived for this run. {@link _syncIoActive}
   *  says a sampler exists; this says it reported — the difference is a get that
   *  finished within one sampling tick, which has a sampler and zero samples.
   *  {@link _withSyncFacts} records "no sampler" there rather than a misleading
   *  0 B, and the status bar keeps showing its zeroed rate either way. */
  private _syncIoSampled = false
  /** Live samplers, one per spawned p4 (see {@link _onSyncP4Spawn}), released
   *  when the suspension releases and in {@link dispose}. */
  private readonly _syncIoProbes = new Map<number, P4IoProbe>()
  /** Latched once a sampler reports that this machine has no usable source at all
   *  (no PowerShell/WMI, no `/proc`): later syncs in the session skip the respawn
   *  and keep the watcher count, rather than paying a doomed process each time.
   *  Only the `'missing'` failure kind latches — a sampler that ran and then
   *  stalled is this run's bad luck, and the next sync gets a fresh one. */
  private _syncIoSourceMissing = false
  /** The spec of the most recently started sync (see
   *  {@link ClientStatus.lastSyncSpec}). Deliberately NOT reset on the 0 → 1
   *  suspension arm or on release: the status bar still names the target after
   *  the run ends. */
  private _lastSyncSpec: string | undefined
  /** Watcher events dropped over the suspension's whole lifetime, logged at
   *  release so a real machine can quantify the blind window (see
   *  {@link _endExternalSuspend}). */
  private _syncDroppedEvents = 0
  /** Grey ✎ markers (files other clients have open), keyed by {@link scopeKey}'d
   *  local path, published by {@link _publishSupplementaryDecorations}. */
  private readonly _othersDecorations = new Map<string, SourceControlSupplementaryDecoration>()
  /** Grey ↓ markers (files whose have revision is behind the depot head), keyed
   *  by {@link scopeKey}'d local path. Merged with `_othersDecorations` at publish
   *  time — a file can be both occupied and behind. */
  private readonly _behindDecorations = new Map<string, SourceControlSupplementaryDecoration>()
  private _disposed = false
  private _pollTimer: ReturnType<typeof setInterval> | undefined
  /** Whether Swarm is enabled + configured, so the commit bar offers "Request New
   *  Swarm Review…" as the default submit action. Set from config at activate. */
  private _swarmAvailable = false
  /** Labels of in-flight long-running p4 operations (a stack so overlapping ops
   *  keep the spinner up until the last one finishes). */
  private readonly _busyOps: string[] = []
  /** Abort sources for in-flight cancellable operations (see {@link cancelBusy}). */
  private readonly _cancelSources: AbortController[] = []
  /** Bumped whenever {@link _cancelSources} changes — see {@link cancellableEpoch}. */
  private _cancelEpoch = 0
  /** Structured progress of the in-flight reconcile scan (see
   *  {@link ScanProgress}); undefined when no scan is running. */
  private _scanProgress: ScanProgress | undefined
  /** Pending throttle timer for scan-progress change emits. */
  private _scanProgressTimer: ReturnType<typeof setTimeout> | undefined
  /** Structured progress of the in-flight sync (see {@link SyncProgress});
   *  undefined when no sync is running. */
  private _syncProgress: SyncProgress | undefined
  /** Pending throttle timer for sync-progress change emits. */
  private _syncProgressTimer: ReturnType<typeof setTimeout> | undefined
  /** The δ engine's last reported stage (see {@link SyncProgress.phase}) — run
   *  scoped like the byte totals: reset on the 0 → 1 suspension arm and when the
   *  progress clears. Only δ runs ever set them; a native run that takes over
   *  after a δ fallback shows no stage, which is the truth. */
  private _syncPhase: string | undefined
  private _syncPhaseStep: number | undefined
  private _syncPhaseTotal: number | undefined
  /** Clock shared with the cache, so a test that advances one advances both. */
  private readonly _now: () => number
  /** Threads for `sync --parallel=threads=N`; 0 syncs serially. Mutable so the
   *  `perforce.syncParallelThreads` setting hot-applies without a reload. */
  private _syncParallelThreads = 0
  /** The `syncParallelThreads` value already noted as inapplicable to δ, so the
   *  advisory is one line per configuration instead of one per get (the default
   *  is 4, i.e. every get would otherwise print it). */
  private _p4deltaParallelNoted: number | undefined
  /** Output-channel logger, from {@link PerforceClientOptions.log}. */
  private readonly _log: ((msg: string) => void) | undefined
  /** δ's dedicated diagnostic outlet, from {@link PerforceClientOptions.p4deltaLog}. */
  private readonly _p4deltaLog: P4deltaLogSink | undefined

  /** Set `p4 sync --parallel=threads=N` (`0` = serial). p4 itself falls back to
   *  serial when the server disallows parallel transfer, so no client-side
   *  capability probe is needed. */
  setSyncParallelThreads(n: number): void {
    this._syncParallelThreads = Math.max(0, Math.floor(n))
  }

  /**
   * Point this session's δ-backed questions at δ (`exe` is a p4delta executable
   * the gate admitted), or take the engine away (`undefined`). Called once from
   * the constructor and again whenever `perforce.p4delta.*` changes, so a config
   * edit applies to the next scan and the next narrow query of every live client
   * without a reload. `extraEnv` is the session-wide environment the engine
   * carries (see {@link PerforceClientOptions.p4delta}).
   *
   * The fallback ladder resets on every call — the whole point of a
   * reconfiguration is a clean slate, and an engine that was disarmed after
   * three failures must not be judged by the record of the binary it replaced.
   * The scan's engine verdict resets with it ({@link _reconcileScanEngine}):
   * routing writes and narrow queries to δ is a conclusion about the engine
   * that answered a scan here, and a new binary has not answered one yet. A
   * fresh round re-earns it ({@link _restartReconcileScan}) — this is also the
   * path the managed copy's install/upgrade takes, where the round that would
   * have proved the engine ran long before the binary landed.
   */
  setP4delta(exe: string | undefined, extraEnv?: Readonly<Record<string, string>>): void {
    const had = this._p4delta !== undefined
    this._p4deltaFailures = 0
    this._p4deltaDisarmed = false
    // The scan verdict goes with the ladder: `_reconcileScanEngine` is the
    // record of a round that PROVED this engine answers this workspace, and a
    // reconfiguration points at a different binary (or at the same one with the
    // exclusions/settings unchanged but no proof re-run) whose behaviour this
    // session has not observed. Keeping it would hand the very next click —
    // a whole-directory `--clean` — to an engine that never scanned here. Back
    // to `native` until a scan round answers on δ again.
    this._reconcileScanEngine = 'native'
    // The resolved scope is a product of this editor's own reading, so it does
    // not depend on which engine runs; only the scan verdict above is retracted.
    this._p4delta =
      exe === undefined
        ? undefined
        : new P4deltaService(
            this.root,
            this._gate,
            this._p4Connection,
            exe,
            this.root,
            this._log,
            getP4CommandTimeoutMs(),
            extraEnv,
            this._p4deltaLog,
          )
    if (exe !== undefined) this._log?.(`[perforce] p4delta engine: ${exe}`)
    else if (had)
      this._log?.(
        '[perforce] p4delta engine turned off; gets, writes, narrow queries and scans run on p4',
      )
    // Retracting the verdict is only half of it: the proof above must be
    // re-earned, and the session's scan runs once ({@link _reconcileScanArmed})
    // — long before a managed copy installs. Without the re-run the retraction
    // is permanent: gets, writes and narrow queries keep running native with an
    // engine sitting right there. Turning the engine OFF needs no round: there
    // is nothing to prove, and one would only re-walk the workspace to confirm
    // a verdict that cannot change.
    if (exe !== undefined) {
      this._restartReconcileScan('p4delta engine reconfigured; re-running to prove it')
    }
  }

  /** δ's fallback ladder as tests observe it (production code has no caller):
   *  how many consecutive runs failed to answer, and whether the engine is
   *  disarmed for the rest of the session. */
  get p4deltaFallbackState(): { readonly failures: number; readonly disarmed: boolean } {
    return { failures: this._p4deltaFailures, disarmed: this._p4deltaDisarmed }
  }

  /** The engine a write started right now would run on, as tests observe it.
   *
   *  Deliberately NOT an input to any decision: the engine fork lives inside
   *  {@link _mutateWrite}, on the same reading of the state as the range it
   *  builds, so a caller that read this first and branched on it would be
   *  deciding on a verdict that can move before its own call (and, for a call
   *  that lands native anyway, would hand p4 δ's uncarved target list). */
  get reconcileUsesP4delta(): boolean {
    return this._p4deltaEngine() !== undefined
  }

  /**
   * Why a force get over this spec/range cannot offer the "delete untracked
   * files" tier, or undefined when it can.
   *
   * Read while the confirmation dialog is built, so it must never spawn. It is
   * the run's own routing ({@link _p4deltaForGet}) asked with the tier on, plus
   * the pre-spawn checks a verified engine applies inside the run
   * ({@link _p4deltaGetPlan}) — so the button appears exactly when the run would
   * hand the get to δ. The run re-asks both; an `undefined` here is an offer,
   * not a promise.
   */
  p4deltaDeleteUntrackedReject(
    spec: string,
    options?: {
      scope?: readonly string[]
      scopeTargets?: readonly SyncScopeTarget[]
      overrideScope?: boolean
    },
  ): string | undefined {
    const tier = { ...options, force: true, deleteUntracked: true }
    const route = this._p4deltaForGet(spec, tier)
    if (route.engine === undefined) {
      return route.reason ?? 'gets are not routed to p4delta in this session'
    }
    const plan = this._p4deltaGetPlan(spec, tier)
    return plan.targets === undefined ? p4deltaCannotRunEither(plan.rejected) : undefined
  }

  /**
   * The result for a delete-untracked request this editor refuses to run.
   *
   * A refusal, not a failure: native p4 has no such capability, so falling back
   * would silently skip the deletion the user just asked for — the one outcome
   * the button must never produce. `notRun` keeps it out of the failure ladder
   * and out of the history's engine accounting.
   */
  private _deleteUntrackedNotRun(reason: string): SyncRunResult {
    return {
      ok: false,
      cancelled: false,
      notRun: true,
      summary: undefined,
      refusedFiles: [],
      refusedOverwriteFiles: [],
      error: {
        kind: 'other',
        suggestion: localize(
          'perforce.sync.deleteUntrackedUnavailable',
          'Deleting untracked files requires a force get served by p4delta ({0}); nothing was run.',
          { 0: reason },
        ),
      },
    }
  }

  private constructor(
    readonly root: string,
    private readonly _clientName: string,
    connection: P4Connection,
    gate: ConcurrencyGate,
    cacheOptions: P4CacheOptions,
    options: PerforceClientOptions = {},
  ) {
    this._log = options.log
    this._p4deltaLog = options.p4deltaLog
    // Assigned before `setP4delta` below: that call builds the δ service, which
    // takes this sink with it.
    this._createFileSystemWatcher = options.createFileSystemWatcher
    this._watchRoot = options.watchRoot
    this._externalChangeDebounceMs = options.externalChangeDebounceMs ?? EXTERNAL_CHANGE_DEBOUNCE_MS
    this._scopeFileExists = options.scopeFileExists ?? existsSync
    this._gate = gate
    this._p4Connection = connection
    this._p4 = new P4Service(root, gate, connection, this._log)
    this.setP4delta(options.p4delta?.exe, options.p4delta?.extraEnv)
    this._style = options.scopePathStyle ?? hostPathStyle()
    this._readScope = options.readScope ?? readScopeConfig
    this._workspaceRoot = canonicalLocalPath(options.workspaceRoot ?? root, this._style)
    // Until the first scope resolution the daily range is the client root — the
    // same answer a workspace with no config file resolves to — so a get or a
    // scan that races activation is bounded by something rather than by `//...`.
    this._syncScopeDirs = [root]
    this._syncScopes = [buildScopeFilespec(root, true)]
    this._now = cacheOptions.now ?? Date.now
    this._cache = new P4Cache(this._now, cacheOptions.disk, cacheOptions.enabled)
    registerP4CacheNamespaces(this._cache, cacheOptions.workspaceTtlMs)
    this._baseline = new BaselineProvider(this._p4, this._cache)
    this._sc = scm.createSourceControl('perforce', `Perforce: ${_clientName}`, root)
    // Created before any changelist group so it renders at the top (the SCM view
    // shows groups in creation order). Never in _groups, disposed separately.
    this._resolveGroup = this._sc.createResourceGroup(
      RESOLVE_GROUP_ID,
      localize('perforce.group.resolve', 'Needs Resolve'),
    )
    this._resolveGroup.hideWhenEmpty = true
    this._reconcileGroup = this._sc.createResourceGroup(
      RECONCILE_GROUP_ID,
      localize('perforce.group.reconcile', 'Changes'),
    )
    this._reconcileGroup.hideWhenEmpty = true
    this._sc.inputBox.placeholder = localize(
      'perforce.input.placeholder',
      'Message for the default changelist',
    )
    this._setAcceptInput(false)
    this._startExternalWatcher()
  }

  /** The client root as the SCM provider reported it (for review routing). */
  get rootUri(): string | undefined {
    return this._sc.rootUri
  }

  /** Discover the client for `folder` and build a PerforceClient, or undefined
   *  when the folder isn't inside a Perforce workspace. */
  static async create(
    folder: string,
    fallback: P4Connection,
    gate: ConcurrencyGate,
    cacheOptions: P4CacheOptions,
    options: PerforceClientOptions = {},
  ): Promise<PerforceClient | undefined> {
    // Connection-less probe first to resolve client + root from the environment.
    const probe = new P4Service(folder, gate, undefined, options.log)
    let discovered: DiscoveredClient | undefined
    try {
      discovered = await discoverClient(probe, folder, fallback, options.log)
    } catch {
      // Spawn failed (p4 missing) — surfaced by the caller's guard.
      return undefined
    }
    if (!discovered) return undefined
    return PerforceClient.createForClient(discovered, fallback, gate, cacheOptions, options)
  }

  /** Build a client for an already-known client name + root (the
   *  switch-workspace quick-pick), bypassing `p4 info` discovery. The connection
   *  reuses {@link connectionFor}: `-c` is pinned so the cwd's P4CONFIG can't
   *  resolve back to the ambient client, and `-p` is passed ONLY when
   *  `perforce.port` is set explicitly (`p4 info`'s serverAddress is the
   *  server's own bind address, not routable — see clientDiscovery). */
  static createForClient(
    discovered: DiscoveredClient,
    fallback: P4Connection,
    gate: ConcurrencyGate,
    cacheOptions: P4CacheOptions,
    options: PerforceClientOptions = {},
  ): PerforceClient {
    const connection = connectionFor(discovered, fallback)
    return new PerforceClient(
      discovered.clientRoot,
      discovered.clientName,
      connection,
      gate,
      cacheOptions,
      options,
    )
  }

  get status(): ClientStatus {
    return {
      clientName: this._clientName,
      connection: this._connection,
      openedCount: this._openedCount,
      busy: this._busyOps[this._busyOps.length - 1],
      busyCancellable: this._cancelSources.length > 0,
      ...(this._scanProgress !== undefined ? { scanProgress: this._scanProgress } : {}),
      ...(this._syncProgress !== undefined ? { syncProgress: this._syncProgress } : {}),
      // `!== undefined`, not truthiness: `''` is a real spec (the per-file force
      // get) and dropping it would hide the most common get of all.
      ...(this._lastSyncSpec !== undefined ? { lastSyncSpec: this._lastSyncSpec } : {}),
    }
  }

  /**
   * A read-only view of the working-tree drift set, keyed by the row's
   * `scopeKey`. Tests assert the per-directory orchestration (which directories
   * contributed what) against {@link scanDriftByDir} rather than against a
   * renderer-push that no longer exists; production code has no caller.
   */
  get scanDrift(): ReadonlyMap<string, ReconcileFile> {
    return this._driftFiles
  }

  /** Per-directory drift-key ownership, for the same tests (see {@link scanDrift}). */
  get scanDriftByDir(): ReadonlyMap<string, readonly string[]> {
    return this._driftByScanDir
  }

  /** Local paths of the drift rows the group currently displays — the exact
   *  `_applyDriftGroup` filter, sorted the same way. Group-header actions
   *  (collect-all, revert-all uncollected) act on what the user sees, nothing
   *  more. */
  driftGroupPaths(): string[] {
    const out: string[] = []
    for (const row of this._driftFiles.values()) {
      if (this._isDisplayableDriftRow(row) && row.clientFile !== undefined) out.push(row.clientFile)
    }
    out.sort()
    return out
  }

  /**
   * The one predicate both the drift group's rendered rows and
   * {@link driftGroupPaths}' action targets filter on, so a row can never be
   * displayed yet unreachable by the group-header actions (or the reverse).
   */
  private _isDisplayableDriftRow(row: ReconcileFile): boolean {
    if (row.clientFile === undefined) return false
    if (this._openedPaths.has(norm(row.clientFile))) return false
    if (this._isExcluded(row.clientFile)) return false
    // The drift set is maintained against the DAILY scope (the watcher and the
    // Explorer badge share it), so the focus must be applied here: otherwise a
    // watcher event under an unfocused folder surfaces in the group.
    return this._isInDiscoveryScope(row.clientFile)
  }

  /**
   * The drift group's rendered rows, for the same tests (see {@link scanDrift}).
   * The group is a resident SCM resource group whose rows are whole-array
   * assigned on every drift settle, so a directory revert that clears the set
   * is observable here as the group going empty. Production code has no caller.
   */
  get reconcileGroupStates(): readonly SourceControlResourceState[] {
    return this._reconcileGroup.resourceStates
  }

  /** The drift group's current title — the scan-progress / truncation
   *  annotation the group carries while a round is in flight, for the same
   *  tests (see {@link scanDrift}). Production code has no caller. */
  get reconcileGroupLabel(): string | undefined {
    return this._driftLabel
  }

  /**
   * Identity of the cancellable work in flight, or undefined when there is none.
   *
   * A confirmation dialog is an async gap: the run the user was asked about can
   * finish — and the client's own follow-up mutation (the collect after a get)
   * start — before they answer. A caller that captured this before asking can
   * tell "still the same work" from "that finished and something else started",
   * so a stale answer never kills work the user never saw. `busyCancellable`
   * alone can't: it answers "is there work now", and two consecutive syncs share
   * the same busy label.
   */
  get cancellableEpoch(): number | undefined {
    return this._cancelSources.length > 0 ? this._cancelEpoch : undefined
  }

  /**
   * Cancel the in-flight cancellable operation: kills the p4 child, which resolves
   * a failure result the normal error path then handles. Cancelling is a user
   * decision, not a fault, so the caller suppresses the failure toast.
   *
   * Aborts every registered source, since a mutation and its follow-up refresh can
   * both be in flight and leaving one running would keep the spinner up.
   */
  cancelBusy(): void {
    if (this._cancelSources.length === 0) return
    this._log?.('[perforce] cancelling in-flight p4 operation(s) at user request')
    for (const source of this._cancelSources.splice(0)) source.abort()
    this._cancelEpoch++
    this._emitChange()
  }

  /** Run `fn` while a busy label is active (drives the status-bar spinner). The
   *  label is pushed before and popped after, with a change emitted each way so
   *  the status bar shows "<clientName>: <label>…" for the duration. */
  private async _withBusy<T>(label: string, fn: () => Promise<T>): Promise<T> {
    this._busyOps.push(label)
    this._emitChange()
    try {
      return await fn()
    } finally {
      const i = this._busyOps.lastIndexOf(label)
      if (i !== -1) this._busyOps.splice(i, 1)
      this._emitChange()
    }
  }

  /**
   * Run `fn` with an abort signal the user can trip via {@link cancelBusy}, and
   * report whether it was cancelled so the caller can skip the failure toast.
   *
   * The source is deregistered in `finally` so a completed operation can't be
   * "cancelled" retroactively. `tag` additionally pins the source so targeted
   * teardown (going offline) can abort *this* operation without touching the
   * other in-flight cancellable work sharing {@link _cancelSources}.
   */
  private async _cancellable<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    tag?: 'reconcile-scan',
  ): Promise<{ value: T; cancelled: boolean }> {
    const source = new AbortController()
    if (tag === 'reconcile-scan') this._reconcileScanCancelSource = source
    this._cancelSources.push(source)
    this._cancelEpoch++
    this._emitChange()
    try {
      const value = await fn(source.signal)
      return { value, cancelled: source.signal.aborted }
    } finally {
      if (this._reconcileScanCancelSource === source) this._reconcileScanCancelSource = undefined
      const i = this._cancelSources.indexOf(source)
      if (i !== -1) this._cancelSources.splice(i, 1)
      this._cancelEpoch++
      this._emitChange()
    }
  }

  /** Subscribe to connection-state changes for the status bar. */
  onDidChange(listener: () => void): Disposable {
    this._changeListeners.add(listener)
    return { dispose: () => this._changeListeners.delete(listener) }
  }

  private _emitChange(): void {
    for (const l of this._changeListeners) l()
  }

  /**
   * Publish the current SCM state again so renderer-side observers re-derive
   * what they show. Zero p4 work: nothing about the workspace changed, only
   * something the renderer derives from it.
   *
   * The sync ledger is what needs this. A get's landing point is read back with
   * an index query whose cost is the scope's width, so on anything wider than a
   * file the answer lands long after the get returned (measured: 12.8s for a
   * mid subtree, 27.3s for a workspace root — see
   * {@link SYNC_POINT_READBACK_SLOW_EXEC}). The graph's "already synced" badge is
   * renderer state read from that ledger, and the SCM observables are the only
   * channel this extension has to tell the graph to look again (its auto-refresh
   * autorun watches exactly these) — so the late entry would otherwise sit
   * invisible until the user happened to reload the graph.
   *
   * Re-publishing the group states is the cheapest thing that fires them:
   * {@link _applyGroups} always re-assigns `resourceStates` (so it does reach
   * every observer — the SCM views, the decorations, and the graphs, which read
   * the same observable), unlike a no-op `refresh()` it spawns nothing.
   *
   * Only while the client still owns the picture, though: this call is by
   * definition LATE, so it can outlive the state it replays. `_goOffline` empties
   * every live group without touching `_desiredGroups`, and `dispose` tears the
   * SourceControl down, so replaying after either would put back rows the client
   * just retracted (a connected-looking list over a cleared count) — or, past
   * dispose, rebuild groups nothing will ever free.
   */
  notifyScmStateChanged(): void {
    if (this._disposed || this._connection !== 'connected') return
    this._applyGroups(this._desiredGroups)
  }

  /** Record a scan-progress transition and schedule a throttled change emit. The
   *  field updates immediately so {@link status} is always fresh; only the notify
   *  is coalesced (batches land every few ms and each emit re-renders the bar).
   *  `phase`/`step` are δ's ladder (see {@link ScanProgress.phase}) and are
   *  absent on the native per-directory walk. */
  private _setScanProgress(
    done: number,
    pending: number,
    currentDir: string | undefined,
    driftFound: number,
    phase?: string,
    step?: number,
  ): void {
    const startedAt = this._scanProgress?.startedAt ?? this._now()
    this._scanProgress = {
      done,
      pending,
      ...(currentDir !== undefined ? { currentDir: displayScanDir(currentDir, this.root) } : {}),
      driftFound,
      startedAt,
      ...(phase !== undefined ? { phase } : {}),
      ...(step !== undefined ? { step } : {}),
    }
    this._bumpScanProgress()
  }

  /** Coalesce scan-progress emits to {@link SCAN_PROGRESS_THROTTLE_MS}: at most one
   *  `_emitChange` per window, delivering whatever state is current when it fires. */
  private _bumpScanProgress(): void {
    if (this._scanProgressTimer !== undefined) return
    this._scanProgressTimer = setTimeout(() => {
      this._scanProgressTimer = undefined
      // The drift group's title carries the same progress the status bar does, so
      // it rides the same coalescing window rather than re-rendering per batch.
      this._updateDriftGroupLabel()
      this._emitChange()
    }, SCAN_PROGRESS_THROTTLE_MS)
    this._scanProgressTimer.unref?.()
  }

  /** Flush any pending throttled scan-progress emit immediately — the terminal
   *  frame (scan end / cancel / error) must never be swallowed by the throttle. */
  private _flushScanProgress(): void {
    if (this._scanProgressTimer !== undefined) {
      clearTimeout(this._scanProgressTimer)
      this._scanProgressTimer = undefined
    }
    this._updateDriftGroupLabel()
    this._emitChange()
  }

  private _clearScanProgress(): void {
    this._scanProgress = undefined
    this._flushScanProgress()
  }

  /** Record a sync-progress transition. Mirrors {@link _setScanProgress}: the
   *  field updates immediately so {@link status} is always fresh; only the
   *  notify is coalesced (p4 emits one line per file — an emit per line would
   *  re-render the status bar thousands of times on a wide sync). */
  private _setSyncProgress(done: number, currentFile: string | undefined): void {
    const startedAt = this._syncProgress?.startedAt ?? this._now()
    this._syncProgress = {
      done,
      ...(currentFile !== undefined ? { currentFile } : {}),
      startedAt,
      ...(this._syncDiskWrites > 0 ? { diskWrites: this._syncDiskWrites } : {}),
      ...(this._syncIoActive
        ? {
            ioReadBytes: this._syncIoReadBytes,
            ioWriteBytes: this._syncIoWriteBytes,
            ioOtherBytes: this._syncIoOtherBytes,
          }
        : {}),
      ...(this._syncPhase !== undefined
        ? {
            phase: this._syncPhase,
            ...(this._syncPhaseStep !== undefined ? { phaseStep: this._syncPhaseStep } : {}),
            ...(this._syncPhaseTotal !== undefined ? { phaseTotal: this._syncPhaseTotal } : {}),
          }
        : {}),
    }
    this._bumpSyncProgress()
  }

  /** One watcher-reported write while a sync is in flight. No-op without a
   *  streaming sync (nothing to attribute it to), and cheap by design — this
   *  runs inside the async watcher callback, which must never throw. Reuses
   *  {@link _setSyncProgress} so the 200ms emit throttle and the `startedAt` /
   *  `currentFile` fields are inherited, not reimplemented. */
  private _bumpSyncDiskWrites(): void {
    if (this._syncProgress === undefined) return
    this._syncDiskWrites++
    this._setSyncProgress(this._syncProgress.done, this._syncProgress.currentFile)
  }

  private _bumpSyncProgress(): void {
    if (this._syncProgressTimer !== undefined) return
    this._syncProgressTimer = setTimeout(() => {
      this._syncProgressTimer = undefined
      this._emitChange()
    }, SCAN_PROGRESS_THROTTLE_MS)
    this._syncProgressTimer.unref?.()
  }

  private _flushSyncProgress(): void {
    if (this._syncProgressTimer !== undefined) {
      clearTimeout(this._syncProgressTimer)
      this._syncProgressTimer = undefined
    }
    this._emitChange()
  }

  private _clearSyncProgress(): void {
    // Cleared before the early return: a phase can be set without the field
    // ever being published (a record arriving between runs), and a stage that
    // outlives its run would name the wrong thing under the next busy label.
    this._syncPhase = undefined
    this._syncPhaseStep = undefined
    this._syncPhaseTotal = undefined
    // A non-streaming sync never sets the field — skip the emit so it doesn't
    // pay a redraw for a clear that changes nothing.
    if (this._syncProgress === undefined && this._syncProgressTimer === undefined) return
    this._syncProgress = undefined
    this._flushSyncProgress()
  }

  /**
   * A p4 child of a streaming sync just spawned: attach an I/O sampler to it.
   *
   * Called from p4Service's spawn path, so it never throws (red line 4) and
   * treats "this platform has no source" as a non-event rather than an error —
   * `createP4IoProbe` returning undefined just means the bar keeps showing the
   * watcher count.
   */
  private _onSyncP4Spawn(pid: number): void {
    if (this._disposed || this._syncIoSourceMissing) return
    // Keyed by pid so a retry of the same spawn can't stack two samplers.
    if (this._syncIoProbes.has(pid)) return
    const probe = createP4IoProbe(pid, {
      onSample: (sample) => this._onSyncIoSample(sample),
      onUnavailable: (reason, kind) => this._onSyncIoUnavailable(reason, kind),
      log: (message) => this._log?.(message),
    })
    if (probe === undefined) return
    this._syncIoProbes.set(pid, probe)
    this._syncIoActive = true
    // Publish the (still zero) field now: the bar switches to the rate form the
    // moment a sampler exists, which is what fills the silent first minutes —
    // waiting for the first sample would leave the watcher count on screen for
    // exactly the window this feature is for.
    if (this._syncProgress !== undefined) {
      this._setSyncProgress(this._syncProgress.done, this._syncProgress.currentFile)
    }
  }

  /** One sampler tick. Accumulated, not assigned: overlapping syncs each have
   *  their own sampler and the run's readout is their sum. Runs from an async
   *  stdout/timer callback — never throws. */
  private _onSyncIoSample(sample: P4IoSample): void {
    if (this._disposed) return
    this._syncIoSampled = true
    this._syncIoReadBytes += sample.read
    this._syncIoWriteBytes += sample.write
    this._syncIoOtherBytes += sample.other
    if (this._syncProgress === undefined) return
    this._setSyncProgress(this._syncProgress.done, this._syncProgress.currentFile)
  }

  /** One δ stderr progress record (see {@link P4deltaService.run}'s
   *  `onProgress`): publish its stage onto the sync progress. Runs from a
   *  stderr data handler — never throws (red line 4).
   *
   *  A record whose shape is not what the contract promises is dropped rather
   *  than half-applied: `total` without `step` (or vice versa) would render a
   *  misleading `Phase ?/7`, and the contract marks these records as hints, so
   *  the honest reading of a malformed one is "no signal". */
  private _onSyncDeltaProgress(record: P4deltaRecord): void {
    if (this._disposed) return
    const phase = record['phase']
    if (typeof phase !== 'string' || phase === '') return
    const ordinal = deltaPhaseOrdinal(record)
    this._syncPhase = phase
    this._syncPhaseStep = ordinal?.step
    this._syncPhaseTotal = ordinal?.total
    if (this._syncProgress === undefined) return
    this._setSyncProgress(this._syncProgress.done, this._syncProgress.currentFile)
  }

  /** A sampler stopped reporting, with the reason and the one distinction the
   *  fallback turns on.
   *
   *  Either way the rate stops being published at once: a frozen readout decays
   *  to a permanent `000KB/s`, which reads as "stalled" — the exact false signal
   *  the rate exists to remove. The watcher count keeps moving while p4 writes,
   *  so the bar falls back to it. Silent by design: a rate is an extra signal,
   *  not something the user asked for and then lost, so it must never toast.
   *
   *  `'missing'` — the sampler never started on this machine — latches the whole
   *  session off so later syncs don't pay for a doomed process. `'transient'` —
   *  a stall, a wedged WMI query, a sampler that died mid-run — releases only the
   *  samplers of the current run; the next sync starts a fresh one. */
  private _onSyncIoUnavailable(reason: string, kind: P4IoProbeFailureKind): void {
    if (kind === 'missing') {
      if (this._syncIoSourceMissing) return
      this._syncIoSourceMissing = true
    } else if (!this._syncIoActive) {
      // Already fallen back for this run (or none was running) — one log line
      // per run, not one per failed sampler.
      return
    }
    this._log?.(`[perforce] sync I/O rate unavailable (${reason}); showing the watcher count`)
    const hadSampler = this._syncIoActive
    this._stopSyncIoProbes()
    if (hadSampler && this._syncProgress !== undefined) {
      this._setSyncProgress(this._syncProgress.done, this._syncProgress.currentFile)
    }
  }

  /** Release every sampler and forget the run's byte totals. The samplers also
   *  end on their own when the p4 they sample exits — this is the belt to that
   *  braces (cancel/watchdog kills, host shutdown, a sampler that outlived its
   *  process's disappearance). */
  private _stopSyncIoProbes(): void {
    for (const probe of this._syncIoProbes.values()) {
      try {
        probe.dispose()
      } catch {
        // best-effort: a failing dispose must not break the sync teardown
      }
    }
    this._syncIoProbes.clear()
    this._syncIoActive = false
    this._syncIoSampled = false
    this._syncIoReadBytes = 0
    this._syncIoWriteBytes = 0
    this._syncIoOtherBytes = 0
  }

  /**
   * Refresh the pending changelists (opened files + numbered CL metadata) and
   * rebuild the groups. Server metadata queries only — no working-tree walk.
   * Coalesces concurrent calls.
   */
  async refresh(): Promise<void> {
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
    const run = (async () => {
      try {
        do {
          this._queued = false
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

  /** Mark whether Swarm is available (enabled + configured) so the commit bar
   *  offers "Request New Swarm Review…" as the default submit action. Re-renders
   *  the commit actions on the next refresh; call `refresh()` to apply now. */
  setSwarmAvailable(available: boolean): void {
    this._swarmAvailable = available
  }

  /**
   * Narrow the DISCOVERY (the background scan and the explorer's tidying of its
   * rows) to the given local directories — the workspace focus folders. A
   * directory nested under another is dropped, since the shallowest one already
   * covers its files. `undefined` or an empty list restores the whole-workspace
   * default.
   *
   * This is now ONLY the focus dimension. The daily range (opened workspace ∩
   * `.p4delta-scope`) is resolved by {@link refreshScope} and applies to
   * everything; focus narrows the automatic discovery further, and NOTHING else
   * — the default get, the per-row hints and every explicit target keep the
   * daily range regardless of what the user is currently focused on.
   *
   * `scopeFiles` carries the focus entries that resolve to a single file rather
   * than a directory. The two buckets are updated in ONE step (one clear + one
   * scan reset) so a scope change never lands as a half-applied dirs-only update
   * that briefly widens a file-only focus to the whole workspace. Scope files
   * are matched by exact path ({@link isScopeFile}), not directory containment.
   */
  setReconcileScope(
    localPaths: readonly string[] | string | undefined,
    scopeFiles?: readonly string[],
    options?: { readonly rootFilesOf?: string },
  ): void {
    const paths = asScopeList(localPaths)
    const nextDirs = paths.length === 0 ? [] : normalizeScopeDirs(paths)
    const nextFiles =
      scopeFiles === undefined || scopeFiles.length === 0 ? [] : normalizeScopeFiles(scopeFiles)
    const nextRootFilesOf =
      options?.rootFilesOf === undefined ? undefined : norm(options.rootFilesOf)
    if (
      sameScopeDirs(this._reconcileScopeDirs, nextDirs) &&
      sameScopeDirs(this._reconcileScopeFiles, nextFiles) &&
      this._reconcileScopeRootFilesOf === nextRootFilesOf
    ) {
      return
    }
    this._reconcileScopeDirs = nextDirs
    this._reconcileScopeFiles = nextFiles
    this._reconcileScopeRootFilesOf = nextRootFilesOf
    // Every row in the drift set answers a question about the old discovery
    // range, and the checkpoint fingerprint already orphans the persisted
    // answers for the same reason. Dropping the rows keeps the panel from
    // listing files the user just scoped out.
    this._clearDrift()
    this._resetReconcileScanForScopeChange()
  }

  /**
   * Resolve (or re-resolve) the daily scope and re-derive everything that hangs
   * off it: the exclusion directories the command layer pre-checks against, the
   * default get's range, and the scan's checkpoint identity.
   *
   * Returns the state so a caller can report a blocked or empty scope instead of
   * running the daily operations — the two cases where the editor does NOT know
   * the range and must therefore do nothing, rather than fall back to the whole
   * client.
   */
  /**
   * Resolve (or re-resolve) the daily scope and re-derive everything that hangs
   * off it: the exclusion directories the command layer pre-checks against, the
   * default get's range, and the scan's checkpoint identity.
   *
   * One local read + one pure computation — the config is parsed here, exactly
   * as δ parses it, so no process is spawned and no range is negotiated. Returns
   * the state so a caller can report a blocked or empty scope instead of running
   * the daily operations — the two cases where the editor does NOT know the
   * range and must therefore do nothing, rather than fall back to the whole
   * client.
   */
  async refreshScope(): Promise<ScopeState> {
    const next = this._computeScope()
    this._applyScopeBase(next)
    if (next.state === 'blocked') {
      this._log?.(`[perforce] scope: blocked — ${next.reason ?? 'unknown reason'}`)
    } else if (next.state === 'empty') {
      this._log?.(`[perforce] scope: empty — ${next.reason ?? 'empty range'}`)
    } else if (next.view !== undefined) {
      this._log?.(`[perforce] scope: ${this._describeScope(next.view)}`)
    }
    this._scopeState = next.state
    this._scopeReason = next.reason
    this._scopeView = next.view
    this._noteScopeState(next.state, next.reason)
    return next.state
  }

  /**
   * Read `.p4delta-scope` and resolve the range against the opened workspace.
   *
   * The three answers are deliberately distinct: `blocked` (the file is there
   * but unreadable/illegal — a config the user believes is in force), `empty`
   * (a legal range with nothing in it, including `include: []`), and `ready`.
   * Only the first and last are conclusions about the FILE; an ENOENT config is
   * not an error at all — it means "no extra limit inside the client root", and
   * the range is then just the opened workspace.
   */
  private _computeScope():
    | { readonly state: 'ready'; readonly view: ScopeView; readonly reason: undefined }
    | { readonly state: 'empty' | 'blocked'; readonly view: undefined; readonly reason: string } {
    const read = this._readScope(this.root)
    this._scopeRead = read
    if (read.kind === 'error') return { state: 'blocked', view: undefined, reason: read.reason }
    const resolution = resolveScope({
      clientRoot: this.root,
      config: read.kind === 'ok' ? read.config : undefined,
      scopeFilePath: read.kind === 'ok' ? read.path : null,
      targets: [{ path: this._workspaceRoot, kind: 'directory' }],
      targetsDeclared: true,
      cliExcludes: [],
      style: this._style,
    })
    if (!resolution.ok) return { state: 'empty', view: undefined, reason: resolution.reason }
    return { state: 'ready', view: resolution.scope, reason: undefined }
  }

  /** A short, log-safe description of a scope: entry count and the config file.
   *  Deliberately never prints the entries — a scope over a home directory would
   *  fill the output channel on every scan. */
  private _describeScope(view: ScopeView): string {
    return (
      `${view.includes.length} include(s), ${view.excludes.length} exclusion(s)` +
      `, file=${view.implicitExclude ?? '<none>'}`
    )
  }

  /** The scope state as the command layer sees it. */
  get scopeState(): ScopeState {
    return this._scopeState
  }

  /** Why the scope is unusable, when {@link scopeState} says so. */
  get scopeUnusableReason(): string | undefined {
    return this._scopeReason
  }

  /** The daily scope's resolved range, for callers that need the actual entries
   *  (the graph ledger, the command layer's scope picker). */
  get dailyScope(): ScopeView | undefined {
    return this._scopeView
  }

  /**
   * The base scope when every daily operation may use it, or undefined.
   *
   * `ready` is the only state that answers: `empty` is a known-but-empty range
   * (an operation has nothing to do and must NOT widen to the client), and
   * `blocked`/`unresolved` mean the editor does not know the range at all. Both
   * of the latter reads differ from "no constraints", which is why they never
   * produce a range for a caller to fall back on.
   */
  private _readyScope(): ScopeView | undefined {
    if (this._scopeState !== 'ready') return undefined
    return this._scopeView
  }

  /**
   * Resolve the daily scope on demand, for the entry points that can be reached
   * before the extension's activation-time {@link refreshScope} (tests, a client
   * built mid-session). A blocked or empty state is NOT re-resolved here: it
   * only changes when the config file moves, and the watcher calls
   * {@link invalidateScope} for that.
   */
  private async _ensureScopeResolved(): Promise<void> {
    if (this._scopeState !== 'unresolved') return
    await this.refreshScope()
  }

  /**
   * The command layer's pre-flight for a get, a collect or a clean that named
   * paths itself: which parts of those targets the daily scope covers, and which
   * targets it does not cover WHOLE.
   *
   * `inside` is what "obey the workspace scope" runs over — the targets ∩ the
   * scope's includes, so a target straddling the boundary narrows to its
   * in-scope part, and a target holding exclusions stays whole: applying those
   * exclusions IS obeying the scope, and each engine does it inside the call.
   * `outside` is the dialog's list (targets to decide about, never to trim
   * silently) and is deliberately the stricter question: any target an
   * exclusion touches counts, because what the user named in full will not be
   * what runs.
   *
   * `blocked`/`unresolved` report every target as outside with the reason: the
   * editor cannot tell what is in range, and the safe answer to "may I run this"
   * is no. The command layer offers the user the explicit override on top of
   * this — never a silent narrowing.
   */
  async checkScopeTargets(targets: readonly SyncScopeTarget[]): Promise<{
    readonly state: ScopeState
    readonly reason: string | undefined
    readonly inside: readonly SyncScopeTarget[]
    readonly outside: readonly SyncScopeTarget[]
  }> {
    await this._ensureScopeResolved()
    const base = this._readyScope()
    const inside = base === undefined ? [] : scopePartsWithin(base, targets)
    const outside =
      base === undefined
        ? [...targets]
        : targets.filter((target) => !scopeCoversTarget(base, target))
    return {
      state: this._scopeState,
      reason: this._scopeReason,
      inside,
      outside,
    }
  }

  /**
   * Split this extension's own δ-form filespecs into the typed targets δ takes
   * on the command line, or report why they cannot be handed over (a p4
   * metacharacter, a depot spelling, an empty list).
   *
   * The reason string is only for the log — every caller's decision is "route
   * this to the native engine", which is what the undefined answer means.
   */
  private _deltaTargetsFor(specs: readonly string[]): SyncScopeTarget[] | undefined {
    return targetsFromSpecs(specs, this._style)
  }

  /**
   * Why native p4 may not run this operation over `targets`, or undefined when
   * it may: every target has to be covered whole by a RELIABLY resolved scope.
   *
   * This is the fail-closed half of the layering. The native engine has no typed
   * request, so its range is whatever the caller's filespecs say; if the scope
   * cannot vouch for them, running anyway would reach past the range the user
   * declared (through an excluded subtree, or outside the boundary entirely).
   * Refusing is the only answer that cannot do the wrong thing — and the command
   * layer's out-of-scope confirmation is the one path that legitimately
   * overrides it.
   */
  private _nativeScopeReject(targets: readonly SyncScopeTarget[]): string | undefined {
    const unusable = this._scopeUnusableReason()
    if (unusable !== undefined) return unusable
    const base = this._readyScope()
    if (base === undefined) return 'the daily scope is not resolved'
    for (const target of targets) {
      if (!scopeCoversTarget(base, target)) {
        // Two different problems wear the same verdict: the target is not in the
        // scope at all, or only part of it is — an exclusion sits inside it, or
        // the includes stop short of the whole target (a client root with a config
        // file always holds one exclusion: the file itself). The two need different
        // answers from the user, so they are not worded the same.
        const partsInRange = scopePartsWithin(base, [target]).length > 0
        return partsInRange
          ? `the daily scope covers only part of ${target.path}, and a native get cannot leave the rest out`
          : `the target ${target.path} is outside the daily scope`
      }
    }
    return undefined
  }

  /** Why the daily scope cannot be used at all, or undefined when it is
   *  `ready`. The half of {@link _nativeScopeReject} that does not depend on
   *  which targets are being asked about — the carve path needs exactly this
   *  much, because its spec list deliberately covers targets the whole-target
   *  test would veto. */
  private _scopeUnusableReason(): string | undefined {
    const state = this._scopeState
    if (state === 'unresolved' || state === 'blocked') {
      return `the daily scope is not usable (${this._scopeReason ?? state})`
    }
    if (state === 'empty') return 'the daily scope resolves to an empty range'
    if (this._readyScope() === undefined) return 'the daily scope is not resolved'
    return undefined
  }

  /**
   * The native branch's admission, asked inside the branch that is about to run
   * ({@link _mutateWrite}) — never by the command layer, and never about a list
   * prepared somewhere else.
   *
   * Two answers are possible, and they are different questions:
   *
   * - `undefined`: the range is this run's to execute. It is already the
   *   SCOPE's own intersection (so a target that only partly overlaps the scope
   *   runs over the part that does), and the carve turns the exclusions sitting
   *   INSIDE those targets into absent spec levels;
   * - a reason: nothing here may run. The target list has nothing in the scope
   *   at all, or an excluded FILE sits at a level the carve must cover with
   *   `<dir>/*` (see {@link _nativeFileExcludeReject}).
   *
   * The scope half is skipped when the user overrode it: "run as chosen" is the
   * same statement as δ's `--no-scope-file`, and re-applying the config here
   * would turn the user's own answer into a refusal. The file-exclusion half is
   * not optional even then — it is about the SHAPE of a spec p4 reads, not about
   * what the range allows.
   */
  private _nativeCarveReject(
    targets: readonly SyncScopeTarget[],
    noise: ReconcileNoiseConfig,
    scopeOverridden: boolean,
  ): string | undefined {
    if (!scopeOverridden) {
      const unusable = this._scopeUnusableReason()
      if (unusable !== undefined) return unusable
      const base = this._readyScope()
      if (base === undefined) return 'the daily scope is not resolved'
      for (const target of targets) {
        if (scopePartsWithin(base, [target]).length === 0) {
          return `the target ${target.path} is outside the daily scope`
        }
      }
    }
    return this._nativeFileExcludeReject(targets, noise)
  }

  /**
   * Drop the resolved scope (a config-file watcher event). The drift rows and
   * checkpoints of the old range are dropped here, because they answer a
   * question the new config no longer asks — and the scope is then RE-RESOLVED
   * (debounced, so an editor's atomic-save dance resolves once), because
   * invalidating silently is how a config that just became unusable left the user
   * with a workspace that reported nothing and never said why.
   */
  invalidateScope(): void {
    this._scopeState = 'unresolved'
    this._scopeReason = undefined
    this._scopeView = undefined
    this._clearDrift()
    this._resetReconcileScanForScopeChange()
    this._scheduleScopeRecheck()
  }

  /** Re-resolve the scope after a config change, coalescing a burst of watcher
   *  events into one resolution (and one notice, if it went bad). */
  private _scheduleScopeRecheck(): void {
    if (this._scopeRecheckTimer !== undefined) clearTimeout(this._scopeRecheckTimer)
    const timer = setTimeout(() => {
      this._scopeRecheckTimer = undefined
      if (this._disposed) return
      // Never let this throw: it is a background re-resolution, and an escaping
      // rejection would take the extension host down (red line).
      void this.refreshScope().catch((err: unknown) => {
        this._log?.(`[perforce] scope: re-resolution after a config change failed — ${String(err)}`)
      })
    }, SCOPE_RECHECK_DEBOUNCE_MS)
    timer.unref?.()
    this._scopeRecheckTimer = timer
  }

  /**
   * The command layer's notice for a scope that just became unusable, so the
   * user learns WHY the workspace went quiet (no drift rows, no hints, refused
   * collects) instead of concluding it is clean. Wired by `extension.ts`.
   */
  setScopeNoticeHandler(handler: ((reason: string | undefined) => void) | undefined): void {
    this._onScopeBlocked = handler
  }

  /**
   * Report a scope state to the notice, once per TRANSITION.
   *
   * Deduped on (state, reason) rather than on "blocked": a watcher burst, a
   * refresh and an operation all resolving the same blocked state must not queue
   * three identical dialogs — while any move OUT of blocked re-arms the notice,
   * so a scope that goes bad again (even for the same reason) is news again.
   */
  private _noteScopeState(state: ScopeState, reason: string | undefined): void {
    const previous = this._scopeNotice
    if (previous !== undefined && previous.state === state && previous.reason === reason) return
    this._scopeNotice = { state, reason }
    if (state !== 'blocked') return
    this._onScopeBlocked?.(reason)
  }

  private _applyScopeBase(next: {
    readonly state: ScopeState
    readonly view: ScopeView | undefined
    readonly reason: string | undefined
  }): void {
    const base = next.view
    // The EFFECTIVE exclusion set: the declared entries plus the config file's
    // own implicit exclusion (`scopeExcludeEntries`). Both sides read it the same
    // way, and the file half is what keeps `p4 clean` from deleting the config
    // and the reconcile walk from reporting it as new.
    const excluded = base === undefined ? [] : scopeExcludeEntries(base)
    const scopeDirs =
      base === undefined
        ? []
        : normalizeScopeDirs(
            excluded.filter((entry) => entry.kind === 'directory').map((entry) => entry.path),
          )
    const scopeFiles =
      base === undefined
        ? []
        : normalizeScopeFiles(
            excluded.filter((entry) => entry.kind === 'file').map((entry) => entry.path),
          )
    const excludesChanged =
      !sameScopeDirs(this._scopeExcludeDirs, scopeDirs) ||
      !sameScopeDirs(this._scopeExcludeFiles, scopeFiles)
    const previousIdentity = this._scopeIdentity
    this._scopeExcludeDirs = scopeDirs
    this._scopeExcludeFiles = scopeFiles
    if (excludesChanged) this._recomputeReconcileExcludes()
    // The default get's range is the DAILY scope — deliberately not the focus
    // folders (a get the user did not aim at must not follow what they happen to
    // be looking at), and deliberately not `//...`.
    //
    // No view means the scope is `empty` or `blocked`, and BOTH are a KNOWN range
    // with nothing to run over: widening to the workspace root here is how a
    // config that legitimately excludes everything turned back into
    // "the whole client". Only a ready scope has a view, and the no-config
    // resolution is ready with the workspace root as its include.
    const targets = base === undefined ? [] : scopeTargets(base)
    const dirs = targets.filter((target) => target.isDirectory).map((target) => target.path)
    this._syncScopeDirs = dirs
    this._syncScopes = targets.map((target) => buildScopeFilespec(target.path, target.isDirectory))
    this._scopeIdentity = base === undefined ? next.state : scopeIdentity(base)
    if (excludesChanged) {
      // Exclusions are applied when the group is assigned, not when rows are
      // merged, so a narrowed exclusion list re-admits rows already in the set
      // and a widened one drops them — one reassignment is the whole update.
      this._scheduleDriftApply()
    }
    if (excludesChanged || previousIdentity !== this._scopeIdentity) {
      this._resetReconcileScanForScopeChange()
    }
    if (previousIdentity !== this._scopeIdentity) {
      // A different range is a different question. The opened-by-others count is
      // a claim about the OLD scope (keeping it would show "someone has X open"
      // next to a scope that no longer covers X), and a behind marker says the
      // file is behind the revision the OLD range syncs to. Both are dropped
      // rather than reported against a range nobody asked about.
      this._openedByOthersCount = undefined
      this._openedByOthersCapped = false
      if (this._othersDecorations.size > 0) {
        this._othersDecorations.clear()
        this._publishSupplementaryDecorations()
      }
      this._clearBehindDecorations()
      this._emitChange()
    }
  }

  /** Cap on rows shown in the drift group (`perforce.reconcileLimit`). */
  setReconcileLimit(limit: number | undefined): void {
    const next = limit !== undefined && limit > 0 ? limit : RECONCILE_LIMIT_DEFAULT
    if (next === this._reconcileLimit) return
    this._reconcileLimit = next
    this._scheduleDriftApply()
  }

  /**
   * The filespecs a scope-less `sync` would target — the daily scope
   * (opened workspace ∩ `.p4delta-scope`), or the whole client root when no
   * scope has been resolved yet. Exposed so a clobber refusal on a scope-less
   * get can collect exactly the range that get covered, rather than degrading
   * to a discovery-only refresh that collects nothing.
   */
  get syncScopes(): readonly string[] {
    return this._syncScopes
  }

  /** The raw sync-scope directories, before they are rendered into the
   *  `<dir>/...` filespecs {@link syncScopes} returns. Exposed so the command
   *  layer can carve exclusions into them — a filespec list can't be re-carved. */
  get syncScopeDirs(): readonly string[] {
    return this._syncScopeDirs
  }

  /**
   * Whether a local path falls inside the DAILY scope: opened workspace ∩ the
   * resolved `.p4delta-scope`. This is the gate the on-demand hint, the watcher
   * and every narrow query pass through, so nothing outside the user's declared
   * range is ever reported or queried.
   *
   * Unresolved (no scope resolved yet, or a blocked/empty one) matches NOTHING:
   * the editor does not know the range, and "unknown" must not read as
   * "everything is in scope" — that is the direction that reports files the
   * config excludes. The exception is the whole-workspace default with no config
   * at all, which IS a resolved range (the opened folder).
   *
   * Focus does NOT narrow this: a user who opens a file outside their focused
   * folders still gets its drift badge. Focus narrows the automatic discovery
   * only ({@link _isInDiscoveryScope}).
   */
  private _isInReconcileScope(localPath: string): boolean {
    const base = this._scopeView
    if (base === undefined) return false
    if (this._isExcluded(localPath)) return false
    return scopeCoversPath(base, localPath)
  }

  /**
   * Whether a local path is inside the AUTOMATIC DISCOVERY range: the daily
   * scope further narrowed by the workspace focus folders. Only the background
   * scan and the drift group's row filter use it — the focus is the user saying
   * 「watch this while I work」, not a rule about the workspace.
   */
  private _isInDiscoveryScope(localPath: string): boolean {
    if (!this._isInReconcileScope(localPath)) return false
    if (this._reconcileScopeDirs.length === 0 && this._reconcileScopeFiles.length === 0) return true
    return (
      isUnderAny(localPath, this._reconcileScopeDirs) ||
      isScopeFile(localPath, this._reconcileScopeFiles) ||
      (this._reconcileScopeRootFilesOf !== undefined &&
        isDirectChildOf(localPath, this._reconcileScopeRootFilesOf))
    )
  }

  /**
   * Whether a local path may be acted on by the daily machinery: the scope
   * check, with the ONE answer it cannot give yet — a scope that has not been
   * resolved — read as "keep it" rather than "drop it".
   *
   * The distinction matters only for the watcher queue. A dropped event is LOST
   * (nothing asks about that path again later), while a kept one is re-checked by
   * the query that consumes it, which is bounded by the — by then resolved —
   * scope and refuses what the scope cannot vouch for. Before the first
   * resolution, a window the host can reach with an edit racing activation,
   * dropping would silently swallow the user's own change.
   */
  private _mayAffectScope(localPath: string): boolean {
    if (this._scopeView === undefined) return true
    return this._isInReconcileScope(localPath)
  }

  /** Whether `localPath` equals or sits under an excluded directory, or IS one
   *  of the excluded files. The merged view: the scope's own exclusions and the
   *  configured reconcile noise are both "do not report or act on this" for
   *  every caller of this predicate (row filters, hint queries, narrow queries,
   *  walk pruning). */
  private _isExcluded(localPath: string): boolean {
    return (
      isUnderAny(localPath, this._reconcileExcludeDirs) ||
      isScopeFile(localPath, this._reconcileExcludeFiles)
    )
  }

  /**
   * The daily scope's excluded FILES as exact local paths — the config file's
   * own self-exclusion included, and the noise's file entries too. Exposed for
   * the reconcile-side predicates that answer "is this path in the merged
   * exclusion set".
   */
  get reconcileExcludeFiles(): readonly string[] {
    return this._reconcileExcludeFiles
  }

  /**
   * Why the NATIVE engine may not run a clean / collect over these targets, or
   * undefined when it may — the file-exclusion half of "can this range be
   * expressed natively".
   *
   * The carve makes excluded SUBTREES native-expressible (their levels never get
   * a spec, so p4's traversal cannot reach them). An excluded FILE is a
   * different shape: the level it sits at is covered by `<dir>/*` — kept
   * verbatim because `reconcile -d` must see locally deleted files, which no
   * readdir enumeration can supply — and `*` matches the excluded file too. δ
   * always reports the config file itself as an excluded file, so every
   * config-bearing scope has this hole, and `p4 clean -a` DELETES unmanaged
   * files: running anyway would delete the very file the scope shields (a
   * collect would open it for add instead). δ applies the exclusions inside its
   * own walk and has no such hole, which is why this only ever refuses the
   * native engine — and why it is asked inside the native branch of
   * {@link _mutateWrite}, on the range that branch is about to run.
   */
  private _nativeFileExcludeReject(
    targets: readonly SyncScopeTarget[],
    noise: ReconcileNoiseConfig,
  ): string | undefined {
    // The scope's own file exclusions always apply (a scope override sets the
    // CONFIG aside, not the shape of a spec p4 cannot express). The noise files
    // come from the operation's own rules when it has them — an operation whose
    // target the user confirmed carries that rule LIFTED, and re-applying it here
    // would refuse a run the user just asked for.
    const files = [...this._scopeExcludeFiles, ...noise.files]
    if (files.length === 0) return undefined
    for (const target of targets) {
      const hit = files.find((file) =>
        target.isDirectory
          ? isUnderAny(file, [target.path])
          : scopeKey(file) === scopeKey(target.path),
      )
      if (hit !== undefined) {
        return `the scope excludes ${hit}, which a native p4 run over ${target.path}/... would reach`
      }
    }
    return undefined
  }

  /** Whether a local path is excluded from reconcile discovery, for the command
   *  layer to gate reconcile/collect interactions before they reach p4. */
  isReconcileTargetExcluded(path: string): boolean {
    return this._isExcluded(path)
  }

  /**
   * Whether the SCOPE half alone excludes `path` — the question for a call site
   * that is about to put a covered target to the user: the two layers have their
   * own gates, and a path the RANGE excludes is dropped as a range answer, not
   * offered as a noise choice. Its sibling {@link isReconcileTargetExcluded}
   * (scope ∪ noise) stays the predicate for batch walks.
   */
  isScopeTargetExcluded(path: string): boolean {
    if (isUnderAny(path, this._scopeExcludeDirs)) return true
    return this._scopeExcludeFiles.some((file) => scopeKey(file) === scopeKey(path))
  }

  /** Whether `dir` — proven by the caller to NOT be excluded itself — contains
   *  at least one excluded directory. `containsAny` also answers true when
   *  `dir` IS an excluded directory, so callers must test {@link _isExcluded}
   *  FIRST; this is the "has an excluded subtree to carve around" probe for
   *  {@link runReconcileScan}. */
  private _containsAnyExcluded(dir: string): boolean {
    return containsAny(dir, this._reconcileExcludeDirs)
  }

  /** The current excluded directories, raw — the command layer passes them to
   *  the carve functions so its own filespecs respect the same exclusion set.
   *  The MERGED set (scope ∪ noise): a carve that dropped either side would walk
   *  a subtree one of them shields. */
  get reconcileExcludeDirs(): readonly string[] {
    return this._reconcileExcludeDirs
  }

  /** The configured reconcile noise alone (dirs + files), for the command layer
   *  that has to decide which of a user's explicitly named targets it covers —
   *  a question about the SETTING, not about the merged exclusion set. */
  get reconcileNoise(): ReconcileNoiseConfig {
    return this._reconcileNoise
  }

  /** The daily scope's OWN directory exclusions, without the noise. The command
   *  layer composes the carve list from this and the operation's policy: the
   *  scope's exclusions apply to a run over the scope (and are set aside by an
   *  explicit scope override), while the noise applies to both — a confirmation
   *  of one never confirms the other. */
  get scopeExcludeDirs(): readonly string[] {
    return this._scopeExcludeDirs
  }

  /**
   * Apply `perforce.reconcile.excludeFolders`: the folders the reconcile
   * machinery hides. Deliberately NOT {@link invalidateScope} — the setting is
   * not a range source, so the daily scope, the sync ledger and any pending get
   * preview stay exactly as they were; only the reconcile-side answers (drift
   * rows, scan checkpoints, the discovery generation) move with it.
   */
  setReconcileExcludes(noise: ReconcileNoiseConfig): void {
    const next: ReconcileNoiseConfig = {
      dirs: normalizeScopeDirs(noise.dirs),
      files: normalizeScopeFiles(noise.files),
    }
    if (
      sameScopeDirs(this._reconcileNoise.dirs, next.dirs) &&
      sameScopeDirs(this._reconcileNoise.files, next.files)
    ) {
      return
    }
    this._reconcileNoise = next
    this._recomputeReconcileExcludes()
    this._log?.(
      `[perforce] reconcile exclusions: ${next.dirs.length} dir(s), ${next.files.length} file(s); ` +
        'drift rows and scan checkpoints of the previous set were dropped',
    )
    // Same update out of the two places a merged-exclusion change has to land in
    // as a scope-exclusion change does: the group's rows are filtered when it is
    // ASSIGNED (so a narrowed set re-admits rows and a widened one drops them),
    // and the in-flight round is answering a question nobody asks any more —
    // its lazily computed checkpoint keys would land old-set answers under the
    // new fingerprint.
    this._scheduleDriftApply()
    this._resetReconcileScanForScopeChange()
  }

  /** Recompute the merged exclusion view from its two sources. */
  private _recomputeReconcileExcludes(): void {
    const scopeDirs = this._scopeExcludeDirs
    const noiseDirs = this._reconcileNoise.dirs
    this._reconcileExcludeDirs = normalizeScopeDirs([...scopeDirs, ...noiseDirs])
    this._reconcileExcludeFiles = normalizeScopeFiles([
      ...this._scopeExcludeFiles,
      ...this._reconcileNoise.files.filter((file) => !isUnderAny(file, this._reconcileExcludeDirs)),
    ])
  }

  /**
   * The reconcile rules this operation runs under, read ONCE at its start.
   *
   * A confirmation may be minutes old by the time a write starts, and the
   * promise the dialog made was about the targets the user named — not about a
   * frozen copy of the settings. So the rules are read here, at the entry, and
   * the operation runs under whatever is in force; `confirmed` names the targets
   * the user explicitly lifted a rule for, and only those rules are lifted
   * ({@link noiseFor}). Nothing is re-derived from a stale plan, and nothing is
   * refused for having moved: the caller logs the difference and says so.
   */
  currentReconcileRules(confirmed: readonly SyncScopeTarget[]): ReconcileNoiseConfig {
    if (confirmed.length === 0) return this._reconcileNoise
    return noiseFor(this._reconcileNoise, confirmed)
  }

  /**
   * One refresh pass. Each stage is timed into the Perforce output channel: the
   * per-command `> p4 …` / `exit N (Xms)` lines say how long each process took, and
   * these say which stage of the refresh they belonged to — enough to tell "the
   * server is slow" from "we issued too many commands" when a refresh drags.
   */
  private async _doRefresh(): Promise<void> {
    const started = Date.now()
    const stage = (name: string, since: number): number => {
      const now = Date.now()
      this._log?.(`[perforce] refresh/${name} ${now - since}ms`)
      return now
    }
    const opened = await this._p4.execRecords(['opened'])
    if (this._disposed) return
    if (opened.result.exitCode !== 0) {
      this._goOffline(classifyP4Error(opened.result))
      return
    }
    let mark = stage('opened', started)
    // `-l`: without it p4 caps every changelist description at 31 characters.
    const changes = await this._p4.execRecords([
      'changes',
      '-l',
      '-s',
      'pending',
      '-c',
      this._clientName,
    ])
    if (this._disposed) return
    if (changes.result.exitCode !== 0) {
      this._goOffline(classifyP4Error(changes.result))
      return
    }

    this._connection = 'connected'
    mark = stage('changes', mark)
    const openedFiles = parseOpened(opened.records, this.root)
    const pending = parsePending(changes.records)
    this._pending = pending

    // Fetch shelved files for the pending changelists that report a shelf, and
    // interleave a shelved sub-group after each owning CL. Changelists without a
    // shelf are never described — see _fetchShelved for why that matters.
    const shelvedByCl = await this._fetchShelved(pending.filter((c) => c.shelved).map((c) => c.id))
    if (this._disposed) return
    mark = stage('shelved', mark)

    // The unresolved signal. Real servers never put `unresolved` in `p4 opened`
    // (PROBE-FINDINGS §11.5) — `fstat -Ru` does, as a bare key. Probing is
    // skipped entirely when nothing is open: with zero opened files there is
    // nothing to be unresolved, and the common refresh stays at zero extra p4
    // work. A failed probe is NOT evidence that nothing is unresolved, so the
    // previous set is kept (same reasoning as runOpenedByOthersScan); an empty
    // successful probe really does mean zero and clears it.
    let keepPreviousUnresolved = false
    let fstatUnresolved: Set<string> | undefined
    if (openedFiles.length > 0) {
      // `//...` is bound by the client view — the same scope `p4 resolve`
      // without a filespec covers. Background priority (refresh fan-out must
      // never take the interactive slot) with the tight ceiling above.
      const fstat = await this._p4.execRecords(['fstat', '-Ru', '//...'], {
        timeoutMs: FSTAT_UNRESOLVED_TIMEOUT_MS,
      })
      if (this._disposed) return
      if (fstat.result.exitCode !== 0) {
        keepPreviousUnresolved = true
        this._log?.(
          `[perforce] fstat -Ru failed (${p4ErrorText(fstat.result)}); keeping the previous unresolved set`,
        )
      } else {
        // fstat's `clientFile` is a LOCAL path (§3 PROBE-FINDINGS) — the one
        // command where it isn't client syntax — so no clientToLocalPath here;
        // `norm` only, exactly like the opened-set keys it merges with.
        fstatUnresolved = new Set(
          parseFstat(fstat.records)
            .filter((i) => i.unresolved && i.clientFile)
            .map((i) => norm(i.clientFile!)),
        )
      }
    }
    stage('unresolved', mark)

    // Final set = what `opened` still reports (defensive: other server versions
    // may carry the key) ∪ the fstat probe ∪, on a failed probe, the previous
    // set. Merging is by normed local path so both sources join on one key.
    const unresolvedPaths = new Set<string>()
    if (keepPreviousUnresolved) {
      for (const p of this._unresolvedPaths) unresolvedPaths.add(p)
    }
    for (const f of openedFiles) {
      if (f.unresolved && f.clientFile) unresolvedPaths.add(norm(f.clientFile))
    }
    if (fstatUnresolved) {
      for (const p of fstatUnresolved) unresolvedPaths.add(p)
    }
    this._unresolvedPaths = unresolvedPaths

    // Mark the opened entries the merged set points at. fstat only hands back
    // paths, so the U rows keep flowing through the OpenedFile chain — row
    // style, contextValue and multi-select arguments all depend on it.
    const markedOpenedFiles = openedFiles.map((f) =>
      f.clientFile && unresolvedPaths.has(norm(f.clientFile)) ? { ...f, unresolved: true } : f,
    )

    const groups = groupChangelists(markedOpenedFiles, pending, {
      default: () => localize('perforce.group.defaultShort', 'Default'),
      numbered: (id, desc) =>
        desc
          ? localize('perforce.group.numbered', '#{0}: {1}', { 0: id, 1: desc })
          : localize('perforce.group.numberedNoDesc', '#{0}', { 0: id }),
    })

    const desired: DesiredGroup[] = []
    for (const group of groups) {
      desired.push({
        id: group.id,
        label: group.label,
        ...(group.tooltip !== undefined ? { tooltip: group.tooltip } : {}),
        // A pending changelist (default or numbered) stays visible even when empty
        // — matching P4V, where a changelist exists until you delete it. Otherwise a
        // freshly created (still-empty) numbered changelist would vanish, leaving no
        // drop target to move files into.
        hideWhenEmpty: false,
        states: toResourceStates(group.files),
      })
      const clId = changelistIdFromGroupId(group.id)
      const shelved = shelvedByCl.get(clId)
      if (shelved && shelved.length > 0) {
        desired.push({
          id: shelvedGroupId(clId),
          label: localize('perforce.group.shelved', 'Shelved Files'),
          hideWhenEmpty: true,
          states: toShelvedResourceStates(shelved, clId, this._sc.rootUri),
          parentId: group.id,
        })
      }
    }

    this._applyGroups(desired)
    this._openedPaths = new Set(
      markedOpenedFiles
        .map((f) => (f.clientFile ? norm(f.clientFile) : undefined))
        .filter(Boolean) as string[],
    )
    // U files also stay in their owning changelist group (like git keeping
    // conflicted files in the working tree) — this pinned group is a shortcut,
    // not a move. Don't "fix" it by removing them from the changelist groups.
    this._resolveGroup.resourceStates = toResourceStates(
      markedOpenedFiles.filter((f) => f.unresolved),
    )
    this._changelistByPath = new Map(
      markedOpenedFiles
        .filter((f) => f.clientFile)
        .map((f) => [norm(f.clientFile!), f.changelist] as const),
    )
    this._openedFileByPath = new Map(
      markedOpenedFiles.filter((f) => f.clientFile).map((f) => [norm(f.clientFile!), f] as const),
    )
    this._shelvedByChangelist = new Map(shelvedByCl)
    // `_openedPaths` just changed, and the drift group filters on it: a file
    // collected since the last assignment must leave the drift group in the same
    // frame it appears in its changelist group, or it shows in both.
    this._applyDriftGroup()
    this._log?.(`[perforce] refresh total ${Date.now() - started}ms`)
    this._openedCount = countOpened(groups)
    this._updateScmCount()
    const defaultHasFiles = groups.some((g) => g.isDefault && g.files.length > 0)
    this._setAcceptInput(defaultHasFiles)
    this._emitChange()
    // Fire-and-forget, and deliberately last: the opened-by-others scan and the
    // reconcile scan are scope-wide server reads, so they must never be part of
    // the refresh the spinner covers. Their own guards decide whether anything
    // actually runs.
    this.scheduleOpenedByOthers()
    this.scheduleReconcileScan()
  }

  /** Wire the commit-bar Submit: enabled only when the default changelist has
   *  files to submit, mirroring git's disabled commit button when empty. */
  private _setAcceptInput(defaultHasFiles: boolean): void {
    this._sc.acceptInputCommand = {
      command: 'perforce.submitDefault',
      title: localize('perforce.command.submit.title', 'Submit'),
      disabled: !defaultHasFiles,
    }
    this._sc.acceptInputActions = defaultHasFiles ? this._buildAcceptActions() : undefined
  }

  /** Commit-bar actions for the default changelist. When Swarm is available, the
   *  primary (default) action is "Request New Swarm Review…", matching P4V's
   *  default; Submit + Revert Unchanged follow. Without Swarm the primary is
   *  Submit. Primary is always first (the view remembers the last-picked one, but
   *  defaults to index 0). */
  private _buildAcceptActions(): Command[] {
    const submit: Command = {
      command: 'perforce.submitDefault',
      title: localize('perforce.command.submit.title', 'Submit'),
      icon: 'check',
    }
    const revertUnchanged: Command = {
      command: 'perforce.revertUnchanged',
      title: localize('perforce.command.revertUnchanged.title', 'Revert Unchanged'),
      icon: 'discard',
    }
    if (this._swarmAvailable) {
      const requestReview: Command = {
        command: 'perforce.swarm.requestReview',
        title: localize('perforce.command.swarm.requestReview.title', 'Request New Swarm Review…'),
        icon: 'git-pull-request',
      }
      return [requestReview, submit, revertUnchanged]
    }
    return [submit, revertUnchanged]
  }

  /**
   * Fetch shelved files for the pending changelists that actually have a shelf,
   * keyed by changelist id. Failures per-CL are logged and skipped so one bad
   * describe doesn't sink the whole refresh.
   *
   * ⚠️ Never fan this out across *every* pending changelist. `describe -S -s`
   * lists all files in a changelist, so one giant branch CL emits GB of output and
   * never returns; a client with many pending changelists then serialized that cost
   * behind the status-bar spinner. Two guards, both required: the caller filters on
   * the `shelved` flag `p4 changes` reports (so we only ask changelists that have a
   * shelf — usually none), and each call carries
   * {@link SHELVED_DESCRIBE_TIMEOUT_MS}. Requests go out concurrently; the
   * ConcurrencyGate bounds how many actually run at once.
   */
  private async _fetchShelved(ids: readonly string[]): Promise<Map<string, ShelvedFile[]>> {
    const out = new Map<string, ShelvedFile[]>()
    if (ids.length === 0) return out
    const fetched = await Promise.all(
      ids.map(async (id) => {
        const res = await this._p4.execRecords(['describe', '-S', '-s', id], {
          timeoutMs: SHELVED_DESCRIBE_TIMEOUT_MS,
        })
        if (res.result.exitCode !== 0) {
          this._log?.(`[perforce] describe -S ${id} failed: ${res.result.stderr.trim()}`)
          return undefined
        }
        return { id, shelved: parseShelved(res.records) }
      }),
    )
    if (this._disposed) return out
    for (const entry of fetched) {
      if (entry && entry.shelved.length > 0) out.set(entry.id, entry.shelved)
    }
    return out
  }

  /**
   * Which of `paths` have working-tree drift that isn't visible anywhere else —
   * the on-demand channel behind the Explorer's per-row hint (the
   * `checkWorkingTree` capability). Whole-scope discovery is far too expensive to
   * run eagerly on a game depot, so the host asks about the rows it is actually
   * rendering and this answers just those: cost is O(visible rows), not O(tree).
   *
   * **Read-only by construction**: it never writes shared state, never persists
   * and never emits a change. Turning it into a discovery side-channel would
   * resurrect the whole-scope walk it exists to avoid, and would quietly turn
   * scrolling the Explorer into state that sticks around forever.
   *
   * Filters on two predicates so a row can never say something the changelist
   * decorations would contradict: already opened (the changelist decoration is the
   * authority), or outside the daily scope — which `_isInReconcileScope`
   * answers exclusion-first, so the scope's own exclusions fold into the same
   * test. When they filter everything out we return without spawning p4 at all.
   *
   * Results echo back the caller's own path strings — the scan reports paths
   * translated from client syntax against `this.root`, which need not be spelled
   * the way the host spelled them. Echoing also drops anything we weren't asked
   * about (the other half of a rename pair, say) rather than reporting it against
   * a row that doesn't exist.
   *
   * The echo map keys on {@link scopeKey}, not {@link norm}: its two sides come
   * from different places — the request is spelled the way the user opened the
   * folder, the answer is spelled the way `p4 info` reports the client root — so
   * on Windows/macOS they can differ in case while naming the same file. `norm`
   * (drive letter only) is still right for the `_openedPaths` lookup below, whose
   * keys are p4-reported like the values we compare them to.
   */
  async checkWorkingTree(paths: readonly string[]): Promise<WorkingTreeChangeDto[]> {
    const { rows } = await this._queryWorkingTreeRows(paths)
    const hints: WorkingTreeChangeDto[] = []
    for (const row of rows) {
      const hint = toWorkingTreeHint(row)
      if (hint) hints.push(hint)
    }
    return hints
  }

  /**
   * The narrow `reconcile -n` query behind {@link checkWorkingTree}, in its raw
   * row form.
   *
   * Two callers need two different things from one query, so the shared step
   * stops at the rows: the host-facing hint channel renders them into DTOs, while
   * the watcher's flush needs the rows themselves — the SCM row's click command
   * depends on `action`, which the rendered hint cannot recover.
   *
   * `subtreeSpecs` maps a requested path's {@link scopeKey} to the filespecs that
   * answer for it *instead* of its bare form — what a directory event (and a
   * vanished path, whose kind is unknowable) needs, since a bare path is p4's
   * single-file spec ({@link _querySpecsFor}). Rows such a query returns name
   * individual files, so they cannot echo-match the asked path and are kept under
   * their own path when they sit under a queried root.
   *
   * `covered` is what the query answered for: the paths it examined (opened and
   * out-of-scope paths are dropped before spawning, and paths whose batch failed
   * or timed out are dropped after) plus the individual paths it reported back.
   * It matters to the caller: "examined and not in `rows`" is the only defensible
   * reading of "clean", and treating an unexamined path as clean would write a lie
   * into a checkpoint — or delete a drift row the query never even looked at. The
   * asked paths must stay in it even when only their subtree was queried: the
   * scan's settle step matches them by exact string to decide whether the
   * checkpoint covering them still stands.
   *
   * Each returned row's `clientFile` is rewritten to the caller's own — or, for a
   * subtree answer, to the client-root spelling, for the reasons in
   * {@link checkWorkingTree}'s echo note.
   */
  private async _queryWorkingTreeRows(
    paths: readonly string[],
    subtreeSpecs: ReadonlyMap<string, readonly string[]> = new Map(),
  ): Promise<{ covered: readonly string[]; rows: readonly ReconcileFile[] }> {
    const empty = { covered: [], rows: [] } as const
    if (this._disposed || paths.length === 0) return empty
    const requested = new Map<string, string>()
    for (const p of paths) {
      const key = norm(p)
      if (this._openedPaths.has(key)) continue
      if (!this._isInReconcileScope(p)) continue
      requested.set(scopeKey(p), p)
    }
    if (requested.size === 0) return empty

    // Only a root that survived the filter above contributes its subtree specs,
    // or a row could be attributed to a path this query never asked about.
    const subtreeKeys = new Set<string>()
    const owners = new Map<string, string>()
    const specs: string[] = []
    for (const [key, path] of requested) {
      const subtree = subtreeSpecs.get(key)
      if (subtree !== undefined) subtreeKeys.add(key)
      for (const spec of subtree ?? [path]) {
        specs.push(spec)
        // Every spec is owned, so a failed batch can be traced back to the paths
        // it failed to answer for — a batch reports its specs, not its owners.
        owners.set(spec, key)
      }
    }

    const { files: fresh, failed, partial } = await this._rescanReconcilePaths(specs)
    if (this._disposed) return empty

    // A failed or timed-out batch did not answer for every path it asked about,
    // so those paths are not "covered" — drop them or the caller would read them
    // as clean and erase real drift rows. Their rows are still kept below: a row
    // is a lower bound, and silence from a batch that never answered is not a
    // conclusion.
    const unanswered = [...failed, ...partial]
    if (unanswered.length > 0) {
      this._log?.(
        `[perforce] reconcile query: ${unanswered.length} of ${specs.length} spec(s) not answered (failed or timed out); their paths keep the drift they had`,
      )
      for (const spec of unanswered) {
        const owner = owners.get(spec)
        if (owner !== undefined) requested.delete(owner)
      }
    }

    const rows: ReconcileFile[] = []
    for (const file of fresh) {
      if (!file.clientFile) continue
      const asAsked = requested.get(scopeKey(file.clientFile))
      if (asAsked !== undefined) {
        rows.push({ ...file, clientFile: asAsked })
        continue
      }
      if (!isUnderAnyKey(file.clientFile, subtreeKeys)) continue
      rows.push({ ...file, clientFile: respellUnderRoot(file.clientFile, this.root) })
    }
    const covered = new Map<string, string>()
    for (const [key, path] of requested) covered.set(key, path)
    for (const row of rows) {
      if (row.clientFile !== undefined) covered.set(scopeKey(row.clientFile), row.clientFile)
    }
    return { covered: [...covered.values()], rows }
  }

  /**
   * Visible-row behind probe: fstat each path, mark those behind the depot head,
   * and return the behind subset (each element identical to the input string).
   * Background priority + a batch-sized timeout — a render-path burst must not
   * hold the gate's interactive slot. The actual ↓ decoration is pushed through
   * `_behindDecorations`; the returned subset only tells the host which rows are
   * behind so it stops re-asking.
   */
  async checkBehind(paths: readonly string[]): Promise<string[]> {
    // Connection guard first (same as checkIgnore): a passive batch read the
    // host fires while scrolling the Explorer must answer "nothing is behind"
    // without spawning doomed commands that flood the output channel.
    if (this._connection !== 'connected') return []
    if (this._disposed || paths.length === 0) return []
    const exec = { timeoutMs: CHECK_BEHIND_TIMEOUT_MS }
    const behind: string[] = []
    let changed = false
    await Promise.all(
      paths.map(async (p) => {
        let info: FstatInfo | undefined
        try {
          info = await this._baseline.getFstatInfo(p, exec)
        } catch {
          info = undefined
        }
        if (this._disposed) return
        // A transient fstat failure (timeout / connection blip) is not evidence
        // of "not behind": keep the existing marker and just exclude the path
        // from the returned subset (same "failure ≠ clean" rule as the
        // opened-by-others scan and checkIgnore's depot filter).
        if (info === undefined) return
        changed = this._setBehindFromInfo(p, info) || changed
        if (fstatBehind(info).behind) behind.push(p)
      }),
    )
    // Republish once per batch rather than per path: each publish rebuilds the
    // merged map and runs the host's full supplementary diff, so a 100-row
    // re-probe would otherwise do 100 O(N) passes.
    if (changed) this._publishSupplementaryDecorations()
    return behind
  }

  /**
   * Record a behind verdict from an fstat the caller already ran (the status-bar
   * revision chip), so the Explorer marker appears without a second server query.
   */
  updateBehindFromFstat(fsPath: string, info: FstatInfo | undefined): void {
    if (this._setBehindFromInfo(fsPath, info)) this._publishSupplementaryDecorations()
  }

  /**
   * Run the `reconcile -n -a -e -d` dry-run scan for `paths` and return the
   * still-diverged results. A dry run never mutates server state (collecting a
   * file is a separate real `reconcile`).
   *
   * Split the paths into command-line-sized batches so a huge set can't overflow
   * the OS argv limit (Windows `ENAMETOOLONG`); results merge across batches.
   * Batches go out concurrently — the ConcurrencyGate (`perforce.maxConcurrent`)
   * already bounds how many p4 processes actually run, so awaiting them one by one
   * just left that budget idle. Results are folded back **in batch order** so the
   * answer is deterministic rather than dependent on completion order. A batch
   * that fails is logged where relevant and contributes nothing rather than
   * sinking the whole scan.
   *
   * `failed` carries the paths whose batch could not run (spawn error, non-timeout
   * non-zero exit, cancellation); `partial` carries those whose batch timed out,
   * which streamed a lower bound of its answer but never finished. The caller
   * needs both to tell "examined and clean" apart from "not really examined":
   * a timeout's silence proves nothing about the paths it never reached, and
   * deleting a drift row — or checkpointing "clean" — for one of them would report
   * a lie as clean (the extension's hard rule: a failed query logs, it never
   * resolves as clean). Rows are a lower bound in both cases and are returned
   * regardless; only the *silence* is discarded.
   *
   * Each batch is answered by whichever engine the session's scan selected
   * ({@link _narrowQueryBatch}); the three states above are all it may report,
   * so nothing here depends on that choice. A δ batch that could not answer
   * lands in `failed` and its paths keep the drift they had — the engine is
   * deliberately not re-run natively here, see that method.
   */
  private async _rescanReconcilePaths(paths: readonly string[]): Promise<{
    files: ReconcileFile[]
    failed: readonly string[]
    partial: readonly string[]
  }> {
    const batches = chunkByLength(paths)
    const perBatch = await Promise.all(
      batches.map(
        async (
          batch,
        ): Promise<{
          files: ReconcileFile[]
          failed: readonly string[]
          partial: readonly string[]
        }> => {
          if (this._disposed) return { files: [], failed: [], partial: [] }
          // No `recoverPartialOnTimeout` here: this serves `checkWorkingTree`, whose
          // contract is "which of exactly these paths drifted" — a partial answer
          // would let the renderer pin the un-covered paths as clean forever (the
          // in-flight-query-race class of false negative). A timeout therefore reads
          // as clean under the channel's existing lower-bound tradeoff; later
          // invalidation (file events / provider refresh / workspace switch) — not a
          // retry — is what corrects that cache entry.
          const res = await this._narrowQueryBatch(batch)
          if (res === undefined) return { files: [], failed: batch, partial: [] }
          return { files: res.files, failed: [], partial: res.partial ? batch : [] }
        },
      ),
    )
    return {
      files: perBatch.flatMap((b) => b.files),
      failed: perBatch.flatMap((b) => b.failed),
      partial: perBatch.flatMap((b) => b.partial),
    }
  }

  /**
   * One `reconcile -n -a -e -d` batch, or undefined when the batch could not
   * run — the distinction a background checkpoint depends on: a clean batch
   * ("no file(s) to reconcile") IS a result, while a failure (spawn error,
   * non-zero exit, cancellation) must not read as clean or it would be cached
   * as "nothing to see" and never retried.
   *
   * Three states, not two: `{ files, partial: false }` is a complete result,
   * `{ files, partial: true }` is a timed-out batch whose streamed `files` are a
   * lower bound of its drift — possibly empty, because the timeout itself is
   * conclusive — and `undefined` is a hard failure (spawn error, non-timeout
   * non-zero exit, cancellation). A partial result publishes its hints but must
   * never be checkpointed as complete.
   */
  private async _reconcileScanBatch(
    batch: readonly string[],
    options?: P4ExecOptions,
  ): Promise<{ files: ReconcileFile[]; partial: boolean } | undefined> {
    let res: Awaited<ReturnType<typeof this._p4.execRecords>>
    try {
      res = await this._p4.execRecords(['reconcile', '-n', '-a', '-e', '-d', ...batch], options)
    } catch (err) {
      this._log?.(`[perforce] incremental reconcile -n could not run: ${String(err)}`)
      return undefined
    }
    if (this._disposed) return undefined
    if (res.result.exitCode === 0) {
      return { files: this._parseReconcileRecords(res.records), partial: false }
    }
    if (res.result.timedOut) {
      // A timed-out batch reports whatever drift it streamed before the kill
      // (partial recovery) — even zero records: the timeout is what forces the
      // directory to split, not the row count, or a timeout that recovered
      // nothing would fall back to the elapsed heuristic and be re-run forever.
      return { files: this._parseReconcileRecords(res.records), partial: true }
    }
    const stderr = res.result.stderr.toLowerCase()
    if (stderr.includes('no file(s) to reconcile') || stderr.includes('- no such file')) {
      // Silence is a conclusion; the rows are a lower bound. A batch holds several
      // specs, so "this spec matched nothing" says nothing about the others: on a
      // server that exits non-zero for a spec it cannot expand, dropping the
      // records here would throw away real drift rows the other specs reported in
      // the same batch — the delete-only-speaks-for-its-own-spec rule `checkIgnore`
      // already learned. So keep the rows and mark the batch partial (never
      // checkpointed), which is exactly right: what came back is real, what did
      // not is not evidence of clean.
      const files = this._parseReconcileRecords(res.records)
      if (files.length > 0) {
        this._log?.(
          `[perforce] incremental reconcile -n reported no file(s) for some spec(s) (${stderr.split('\n')[0]?.trim() ?? ''}); kept ${files.length} row(s) from the same batch`,
        )
      }
      return { files, partial: files.length > 0 }
    }
    this._log?.(
      `[perforce] incremental reconcile -n failed: ${res.result.stderr.slice(0, 500).trim()} (${res.records.length} record(s) discarded)`,
    )
    return undefined
  }

  /**
   * One batch of the NARROW `reconcile -n` query — δ for the specs it can read,
   * the native batch for the rest, merged back into one answer. The answer
   * keeps {@link _reconcileScanBatch}'s three states, `undefined` included, so
   * no caller has to know which engine ran.
   *
   * The split is per spec, not per batch: the carve products that must run
   * native (a `*` fragment, an escaped metacharacter) can share a batch with
   * δ-form `<dir>/...` entries, and answering the whole batch natively would
   * re-widen every δ entry past its exclusions — a spec carries no exclusions
   * of its own (they ride on the δ call), so native p4 would traverse the
   * excluded subtrees it names. See {@link _narrowQuerySpecsFor} for where the
   * two shapes come from. Routing is not a health verdict: a spec that never
   * reaches δ never touches the fallback ladder.
   *
   * Whether a spec can be handed to δ's typed contract is the criterion the
   * split uses ({@link _deltaTargetsFor}, which rejects p4-escaped names and
   * depot spellings), and it is the same one the write path applies, so a carve
   * product always routes the same way in both.
   */
  private async _narrowQueryBatch(
    batch: readonly string[],
    options?: P4ExecOptions,
  ): Promise<{ files: ReconcileFile[]; partial: boolean } | undefined> {
    const engine = this._p4deltaEngine()
    if (engine === undefined) return this._reconcileScanBatch(batch, options)
    const readable: string[] = []
    const nativeOnly: string[] = []
    for (const spec of batch) {
      // The same criterion the request file itself applies: a spec δ's typed
      // contract cannot carry is one native p4 must answer — and a native batch
      // is built by the caller with the exclusions already carved into it
      // (`<dir>/*` level specs), which is exactly the spelling this routes.
      if (this._deltaTargetsFor([spec]) === undefined) nativeOnly.push(spec)
      else readable.push(spec)
    }
    if (nativeOnly.length === 0) return this._narrowQueryBatchViaP4delta(engine, batch, options)
    if (readable.length === 0) return this._reconcileScanBatch(batch, options)
    // Both halves in parallel (the shared gate bounds the real concurrency) and
    // one answer out: `undefined` from either side means the batch has no
    // conclusion — a half-answer would let the caller cover paths the other
    // engine never answered for.
    const [viaDelta, viaNative] = await Promise.all([
      this._narrowQueryBatchViaP4delta(engine, readable, options),
      this._reconcileScanBatch(nativeOnly, options),
    ])
    if (viaDelta === undefined || viaNative === undefined) return undefined
    return {
      files: [...viaDelta.files, ...viaNative.files],
      partial: viaDelta.partial || viaNative.partial,
    }
  }

  /**
   * δ for every question this session routes to it — narrow queries
   * ({@link _narrowQuerySpecsFor}), the three write operations that have a δ
   * counterpart ({@link _mutateWrite}) and the plain get ({@link sync}) — or
   * undefined while they run native.
   *
   * Deliberately the SCAN's verdict ({@link _reconcileScanEngine}) rather than
   * "an engine is configured": the scan round is the one that actually proved δ
   * can answer this workspace, and a second, independent health judgement
   * running alongside it would eventually disagree with the first. So before the
   * first scan round — and for the rest of the session once the ladder trips —
   * narrow queries, writes and the gets p4 can run are all native, and only
   * {@link setP4delta} (a reconfiguration) clears the latch.
   *
   * A get p4 CANNOT run is the one exception ({@link _p4deltaForGet}): without a
   * verdict it still goes to δ when δ is the only engine that can run it, since
   * refusing it would turn "not proved yet" into "not run". That is no second
   * health judgement — it never moves a get p4 can run, the ladder counts the
   * run like any other, and a disarmed engine takes none. The sync reader keeps
   * the contract's own guard either way — a stream whose summary reports a force
   * repair is no conclusion, never an ordinary get.
   */
  private _p4deltaEngine(): P4deltaService | undefined {
    if (this._p4deltaDisarmed || this._reconcileScanEngine !== 'p4delta') return undefined
    return this._p4delta
  }

  /**
   * δ behind one narrow batch: ONE `p4delta --json` call carrying the batch as
   * typed targets, so the daily scope's exclusions are applied by the engine
   * itself — the reason this path needs no carve ({@link _narrowQuerySpecsFor}).
   * Never `-a`: a narrow query is a preview by construction, and the write path
   * is separate.
   *
   * `undefined` is "no conclusion", never an empty row list presented as an
   * answer. The contract's hard rules decide which is which
   * ({@link _p4deltaNarrowFailure}): a stream without a summary has no
   * conclusion (killed / crashed / cancelled), a non-JSON stdout line means the
   * binary is not the engine we think it is, exit 2 is a usage error, and
   * `ok:false` outside `no-entry-matched` is a partial stream — reading it as
   * clean would turn a permission error into "nothing drifted". There is no
   * echoed-scope case to add to those any more: the engine reads the same config
   * this editor did, so whatever it answers is an answer about the range in
   * force.
   *
   * Unlike the scan ({@link _runP4deltaReconcileScan}), a failed batch is NOT
   * re-run natively in the same round: `undefined` already lands it in
   * {@link _rescanReconcilePaths}'s `failed` list, which drops its paths out of
   * `covered` — they keep the drift they had, which is all the safety the scan's
   * same-round rerun buys — and the narrow query is far too frequent to pay a
   * second spawn per failure.
   */
  private async _narrowQueryBatchViaP4delta(
    engine: P4deltaService,
    batch: readonly string[],
    options?: P4ExecOptions,
  ): Promise<{ files: ReconcileFile[]; partial: boolean } | undefined> {
    // No spawn for an answer that could not be used anyway: a disposed client, a
    // dropped connection and a cancelled caller all mean "no conclusion", and
    // none of them is the engine's fault, so none touches the ladder.
    if (!this._narrowQueryRunnable(options)) return undefined
    const targets = this._deltaTargetsFor(batch)
    if (targets === undefined) {
      // Nothing should have routed a metacharacter or a depot spelling here
      // ({@link _narrowQueryBatch} splits on exactly that), so this is a wiring
      // fault — and the safe reading of one is "no conclusion", never a native
      // query that would cross the exclusions this request exists to carry.
      this._log?.(
        '[perforce] narrow reconcile query: p4delta skipped — the batch is not expressible as local targets',
      )
      return undefined
    }
    const result = await engine.run(this._buildP4deltaNarrowArgs(targets, this._reconcileNoise), {
      // The slot `_reconcileScanBatch` takes by omitting a priority (P4Service's
      // default is `background`): narrow queries answer watcher and render
      // traffic, never a user click, so they must not take the gate's reserved
      // interactive slot — nor jump the scan's own queue.
      priority: 'background',
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    if (!this._narrowQueryRunnable(options)) return undefined
    const summary = summarizeRun(result)
    const failure = this._p4deltaNarrowFailure(result, summary)
    if (failure !== undefined) {
      this._noteP4deltaNarrowFailure(batch.length, failure)
      return undefined
    }
    // A run that concluded clears the ladder. `no-entry-matched` is one of those
    // — the `ok:false` that is a complete answer — and the scan's ladder resets
    // on it too (see _runP4deltaReconcileScan), so the two paths cannot disagree
    // about the same binary's health.
    this._p4deltaFailures = 0
    if (summary?.ok !== true) {
      // Every entry was answered "there is nothing here". For a deleted
      // directory's spec pair, or a path that never existed, that empty IS the
      // answer — a definite empty, never a missing one.
      this._log?.(
        `[perforce] narrow reconcile query (p4delta): no entry matched for ${batch.length} spec(s); answered as clean`,
      )
      return { files: [], partial: false }
    }
    const files = this._dropOpenedRows(toReconcileFiles(result.records, this.root))
    this._log?.(
      `[perforce] narrow reconcile query (p4delta): ${files.length} drift row(s) for ${batch.length} spec(s)`,
    )
    return { files, partial: false }
  }

  /** Whether a narrow δ run may proceed at all — see the call in
   *  {@link _narrowQueryBatchViaP4delta} for why a refusal is neither counted nor
   *  retried. */
  private _narrowQueryRunnable(options?: P4ExecOptions): boolean {
    return !this._disposed && this._connection === 'connected' && options?.signal?.aborted !== true
  }

  /**
   * δ's argv for one narrow batch: the contract switches, this operation's
   * exclusions, then the batch's paths as plain positional targets.
   *
   * One argv per target — no `;` splitting, no `-` prefix DSL — with directories
   * spelled `<dir>/...` and files their raw local name. The paths are NOT
   * pre-escaped for p4: the engine escapes at the p4 boundary, so a literal `#`
   * or `%` in a name stays the name the user has. Only the operation's OWN
   * exclusions travel here ({@link ReconcileNoiseConfig}, the reconcile noise):
   * the daily scope's own exclusions are δ's business — it reads the same
   * `.p4delta-scope` this editor parsed, and duplicating them would let a stale
   * copy disagree with the file on disk.
   *
   * No `-a`: narrow queries are previews.
   */
  private _buildP4deltaNarrowArgs(
    targets: readonly SyncScopeTarget[],
    noise: ReconcileNoiseConfig,
  ): string[] {
    return [
      '--json',
      '--client-root',
      this.root,
      '--no-revert-groups',
      ...noiseExcludeArgs(noise),
      ...p4deltaTargetArgs(targets),
    ]
  }

  /**
   * Why a δ narrow run does not count as an answer, or undefined when it does.
   * {@link p4deltaContractFailure} is the whole table — shared with the scan so
   * the same stream cannot be "no conclusion" here and "nothing drifted" there.
   */
  private _p4deltaNarrowFailure(
    result: P4deltaRunResult,
    summary: P4deltaSummary | undefined,
  ): string | undefined {
    return p4deltaContractFailure(result, summary)
  }

  /** One narrow batch δ could not answer, on the shared fallback ladder
   *  ({@link P4DELTA_MAX_CONSECUTIVE_FAILURES}). One log line per failure, like
   *  the scan's — a reader needs the reason, what happened to the paths, and how
   *  close the engine is to being disarmed. */
  private _noteP4deltaNarrowFailure(specs: number, failure: string): void {
    this._p4deltaFailures += 1
    if (this._p4deltaFailures >= P4DELTA_MAX_CONSECUTIVE_FAILURES) this._p4deltaDisarmed = true
    this._log?.(
      `[perforce] narrow reconcile query: p4delta did not answer — ${failure}; ` +
        `${specs} spec(s) keep the drift they had and stay un-checkpointed` +
        (this._p4deltaDisarmed
          ? ` (engine disabled for this session after ${this._p4deltaFailures} consecutive failures; narrow queries and scans stay on p4 until the engine is reconfigured)`
          : ` (${this._p4deltaFailures}/${P4DELTA_MAX_CONSECUTIVE_FAILURES})`),
    )
  }

  /** Shape `reconcile -n` records into drift rows, dropping the files the plugin
   *  already has open (their disk state is tracked through the open list, so
   *  listing them again would double-report). Shared by every exit path of
   *  {@link _reconcileScanBatch} so a row can never mean different things
   *  depending on how the batch ended. */
  private _parseReconcileRecords(records: readonly Record<string, unknown>[]): ReconcileFile[] {
    return this._dropOpenedRows(parseReconcile(records, this.root))
  }

  /** Drop the rows for files already opened in a changelist. Both engines feed
   *  this same filter: δ's `open` classification reports the `reopen_*` groups
   *  for opened files exactly like `p4 reconcile -a -e -d` does, and an opened
   *  file's disk state is tracked through the open list already — a drift row
   *  for it would double-report (and, in the group, never even render). */
  private _dropOpenedRows(files: readonly ReconcileFile[]): ReconcileFile[] {
    return files.filter((f) => !f.clientFile || !this._openedPaths.has(norm(f.clientFile)))
  }

  /** Reconcile the live ResourceGroups with the freshly computed groups: create
   *  new ones, update existing, dispose those that vanished. */
  private _applyGroups(groups: readonly DesiredGroup[]): void {
    this._desiredGroups = groups
    const seen = new Set<string>()
    for (const group of groups) {
      seen.add(group.id)
      let live = this._groups.get(group.id)
      if (!live) {
        live = this._sc.createResourceGroup(
          group.id,
          group.label,
          group.parentId !== undefined ? { parentId: group.parentId } : undefined,
        )
        live.hideWhenEmpty = group.hideWhenEmpty
        this._groups.set(group.id, live)
      } else {
        live.label = group.label
      }
      // Outside the branch on purpose: a group created in this very pass has no
      // creation-time tooltip channel, so it must be assigned here too.
      live.tooltip = group.tooltip
      live.resourceStates = group.states
    }
    for (const [id, live] of [...this._groups]) {
      if (!seen.has(id)) {
        live.dispose()
        this._groups.delete(id)
      }
    }
  }

  private _goOffline(kind: P4FailureKind): void {
    this._connection =
      kind === 'session-expired' || kind === 'not-logged-in' ? 'not-logged-in' : 'offline'
    for (const live of this._groups.values()) live.resourceStates = []
    this._openedPaths = new Set()
    this._resolveGroup.resourceStates = []
    // Drift is a claim about disk measured against the depot; with the server gone
    // we can no longer justify half of it, and disarming the scan below means
    // reconnecting rebuilds the set from scratch.
    this._driftFiles.clear()
    this._driftByScanDir.clear()
    this._driftWatchedKeys.clear()
    this._reconcileGroup.resourceStates = []
    this._unresolvedPaths = new Set()
    this._openedCount = 0
    this._driftShown = 0
    this._driftTotal = 0
    this._updateScmCount()
    this._setAcceptInput(false)
    // "Who has what open" is a claim about the server, so it goes as well.
    this._openedByOthersCount = undefined
    this._openedByOthersCapped = false
    this._othersDecorations.clear()
    this._publishSupplementaryDecorations()
    this._clearBehindDecorations()
    // The background reconcile scan is a scope-wide read: with the server gone,
    // every batch still queued would be a doomed spawn (a failure storm), and
    // the in-flight one would hang until the watchdog. Stop it — its completed
    // checkpoints stay valid — and clear the armed flag so the un-scanned
    // directories get their scan when the connection comes back.
    this._reconcileScanCancelSource?.abort()
    this._reconcileScanArmed = false
    // Whatever the watcher had queued or latched describes a workspace we can no
    // longer ask the server about, and disarming above already means reconnecting
    // re-walks everything those paths would have invalidated. Keeping the latch
    // would just spend one doomed round on the way back.
    this._externalChangePending.clear()
    this._externalChangeOverflow = false
    this._externalReinvalidateAll = false
    this._externalStreamPaths = 0
    this._externalBudgetStartedAt = Number.NEGATIVE_INFINITY
    this._externalLastEventAt = Number.NEGATIVE_INFINITY
    this._externalReinvalidatePaths.clear()
    this._externalPatchedPaths.clear()
    this._externalFlushDeferred = false
    this._log?.(`[perforce] ${this._clientName} → ${this._connection} (${kind})`)
    this._emitChange()
  }

  /** Log in by feeding the password/ticket to `p4 login` via stdin. */
  async login(password: string): Promise<{ ok: boolean; result: P4ExecResult }> {
    const result = await this._p4.exec(['login'], { input: `${password}\n` })
    return { ok: result.exitCode === 0, result }
  }

  async logout(): Promise<{ ok: boolean; result: P4ExecResult }> {
    const result = await this._p4.exec(['logout'])
    return { ok: result.exitCode === 0, result }
  }

  /** The description typed in the SCM input box (used when submitting the
   *  default changelist). */
  get description(): string {
    return this._sc.inputBox.value
  }
  set description(value: string) {
    this._sc.inputBox.value = value
  }

  /**
   * Run a mutating p4 command, surface a toast on failure, and always refresh
   * afterwards so the SCM view reflects the new server state. Returns whether it
   * succeeded. Empty `args` is a no-op (nothing to run).
   *
   * This is the NATIVE spelling of {@link _mutateVia}: it only builds the argv
   * (the fixed args plus the caller's paths) and hands the run to the shared
   * skeleton, so the write operations that have a δ counterpart can share every
   * other line of it ({@link _mutateWrite}).
   */
  private async _mutate(
    label: string,
    args: readonly string[],
    paths: readonly string[] = [],
    execOptions?: P4ExecOptions,
  ): Promise<boolean> {
    if (args.length === 0) return false
    return this._mutateVia(
      label,
      paths,
      // Content-transfer mutations (submit/unshelve/revert/clean…) pass
      // CONTENT_TRANSFER_EXEC here: their runtime scales with bytes moved, so the
      // `commandTimeout` watchdog is disarmed and the signal below is the only
      // stop. Metadata/scan mutations omit it and keep the 600s hang guard.
      (signal, options) => this._p4.exec([...args, ...paths], { signal, ...options }),
      execOptions,
    )
  }

  /**
   * The engine-agnostic skeleton behind every mutation: status-bar label,
   * user-cancellable run, and the three exits — cancel (log, refresh, false),
   * failure (toast, refresh, false), success (invalidate, refresh, true) — from
   * whichever engine actually ran.
   *
   * `run` is handed the cancel signal and the operation's {@link P4ExecOptions},
   * so the watchdog policy (content-transfer's `timeoutMs: 0`) stays a property
   * of the OPERATION rather than of the engine that executes it.
   */
  private async _mutateVia(
    label: string,
    paths: readonly string[],
    run: (signal: AbortSignal, execOptions?: P4ExecOptions) => Promise<P4ExecResult>,
    execOptions?: P4ExecOptions,
    /** Consulted after a run that succeeded, before the per-path invalidation:
     *  true widens it to the whole workspace (the δ write path, whose execution
     *  may have covered a scope other than the one the caller prepared for —
     *  see {@link _deltaWrite}). */
    invalidateAll?: () => boolean,
  ): Promise<boolean> {
    this._suppressExternalChanges()
    return this._withBusy(this._busyLabel(label), async () => {
      const { value: result, cancelled } = await this._cancellable((signal) =>
        run(signal, execOptions),
      )
      if (cancelled) {
        // The user asked for this — report it in the log, not as an error toast,
        // and still refresh so the view reflects whatever did land.
        this._log?.(`[perforce] ${label} cancelled by user`)
        await this._refreshAfterMutation()
        return false
      }
      if (result.exitCode !== 0) {
        await notifyP4Failure(label, result)
        await this._refreshAfterMutation()
        return false
      }
      // An empty path list is the same signal the small-batch rule uses for
      // "cannot attribute this to a few files" (see _invalidateAfterMutation).
      this._invalidateAfterMutation(invalidateAll?.() === true ? [] : paths)
      await this._refreshAfterMutation()
      return true
    })
  }

  /**
   * The write operations that have a δ counterpart ({@link reconcile} /
   * {@link reconcileInto} / {@link revertReconcile}), as one dispatcher — and
   * the place where BOTH engines' ranges are built.
   *
   * `open` is the collect direction (`reconcile -a -e -d`, δ's open mode with
   * `-a`), `clean` the discard direction (`clean -a -e -d`, δ's `--clean -a`),
   * and `changelist` is {@link reconcileInto}'s target (`'default'` omits `-c`,
   * as it does natively). Both engines run through the same {@link _mutateVia}
   * skeleton, so they differ only in which process runs.
   *
   * The caller hands over the range the user NAMED ({@link WriteRange}) and the
   * range decisions the user MADE, never a filespec list it prepared earlier.
   * Everything downstream of that is derived right here, once, from the state in
   * force at this instant:
   *
   * - the scope is resolved and the drift it names is read NOW, so a config
   *   edited while the confirmation dialog was up decides what runs (a carve
   *   built before the dialog would carry the old exclusion list silently);
   * - the native branch builds its filespecs from the raw targets: intersect
   *   with the scope, then carve around the exclusions — the merge of the
   *   scope's own and this operation's rules;
   * - the engine fork happens here too, on the same reading. A call the command
   *   layer expected to reach δ but that lands native (an engine disarmed or
   *   re-pointed in between) therefore gets a CARVE, never δ's wide target list:
   *   that list is only ever safe inside the engine that applies the exclusions
   *   itself.
   *
   * Nothing is refused for having "moved", and nothing is re-read step by step:
   * there is one reading per run, and the run is internally consistent with it.
   */
  private async _mutateWrite(
    mode: 'open' | 'clean',
    range: WriteRange,
    changelist?: string,
    options?: WriteOptions,
  ): Promise<boolean> {
    const label = mode === 'open' ? 'reconcile' : 'clean'
    const withChangelist = changelist !== undefined && changelist !== 'default'
    const nativeArgs =
      mode === 'open'
        ? ['reconcile', '-a', '-e', '-d', ...(withChangelist ? ['-c', changelist] : [])]
        : ['clean', '-a', '-e', '-d']
    // Same policy as the native path's: a clean moves file content, so its
    // watchdog is disarmed (CONTENT_TRANSFER_EXEC) and the signal is the only
    // stop — a collect is metadata and keeps the `commandTimeout` hang guard.
    // Forwarded to δ below, so the policy belongs to the operation.
    const execOptions = mode === 'clean' ? CONTENT_TRANSFER_EXEC : undefined
    await this._ensureScopeResolved()
    const override = options?.overrideScope === true
    const noise = this.currentReconcileRules(options?.confirmedTargets ?? [])
    const targets = range.targets
    // δ's `--no-scope-file` sets the config aside for this call, so a scope that
    // cannot be resolved is not this call's problem any more; without it, an
    // unusable scope is a range nobody can name, and both engines fail closed.
    if (!override) {
      const unusable = this._scopeUnusableReason()
      if (unusable !== undefined) return await this._refuseWrite(label, unusable)
    }
    if (targets === undefined || targets.length === 0) {
      // A range with no typed targets behind it is only a DEPOT spelling the
      // caller named itself (`//...`, `//depot/x#rev`): p4's own grammar, asked
      // for on purpose, and the daily scope never had a vote over it. Anything
      // else fails closed — "unparsable" must never mean "unconstrained".
      const specs = range.specs ?? []
      if (specs.length === 0) return false
      if (!override && !specs.every((spec) => spec.startsWith('//'))) {
        return await this._refuseWrite(
          label,
          'the targets are not expressible as local paths, so the workspace scope cannot vouch for them',
        )
      }
      return this._mutate(label, nativeArgs, specs, execOptions)
    }

    const engine = this._p4deltaEngine()
    if (engine !== undefined && canHandTargetsToP4delta(targets)) {
      // δ reads the config itself and applies every exclusion inside this one
      // call, so it gets the RAW targets — the spellings `buildScopeFilespec`
      // would escape are exactly the ones its own p4 boundary must escape.
      const specs = p4deltaReconcileTargetSpecs(targets, this._carveDirs(override, noise))
      if (specs.length === 0) {
        await this._notifyAllExcluded()
        return false
      }
      return await this._deltaWrite(
        engine,
        label,
        mode,
        targets,
        changelist,
        override,
        specs,
        execOptions,
        noise,
      )
    }

    // Native. The spec list is built HERE, from the targets and the rules in
    // force, so nothing about it can be older than this line.
    const inRange = this._writeRangeTargets(targets, override)
    if (inRange.length === 0) {
      return await this._refuseWrite(label, `the given paths are outside the daily scope`)
    }
    const rejected = this._nativeCarveReject(inRange, noise, override)
    if (rejected !== undefined) return await this._refuseWrite(label, rejected)
    const carved = await carveReconcileTargets(inRange, this._carveDirs(override, noise))
    await this._noteUnreadableCarves(carved.unreadableDirs)
    if (carved.specs.length === 0) {
      // An empty carve after a read failure is not "everything is excluded" —
      // the warning above already said what happened, and claiming the rules hid
      // these files would send the user to the wrong setting.
      if (carved.unreadableDirs.length === 0) await this._notifyAllExcluded()
      return false
    }
    return this._mutate(label, nativeArgs, carved.specs, execOptions)
  }

  /** The targets a write may run over: the scope's own intersection with what
   *  the caller named, so a target that only PARTLY overlaps the scope runs over
   *  the part that does (an exclusion inside it stays a hole the carve fills).
   *  An override names its targets itself and skips the intersection — that is
   *  what "run as chosen" means. */
  private _writeRangeTargets(
    targets: readonly SyncScopeTarget[],
    override: boolean,
  ): readonly SyncScopeTarget[] {
    if (override) return targets
    const base = this._readyScope()
    return base === undefined ? [] : scopePartsWithin(base, targets)
  }

  /** The directories the carve must avoid walking into: the scope's own
   *  exclusions (unless the user set the config aside for this call) unioned with
   *  this operation's rules. Both are read from the state in force now. */
  private _carveDirs(override: boolean, noise: ReconcileNoiseConfig): string[] {
    return collapseScopeDirs([...(override ? [] : this._scopeExcludeDirs), ...noise.dirs])
  }

  /** Report a write that will not run, in the one wording every gate shares. */
  private async _refuseWrite(label: string, reason: string): Promise<boolean> {
    this._log?.(`[perforce] ${label}: refused — ${reason}`)
    await window.showWarningMessage(
      localize(
        'perforce.scope.refused',
        'The {0} operation was not run: {1}. Nothing was changed.',
        { 0: label, 1: reason },
      ),
    )
    return false
  }

  /** Report directories the carve could not read. The caller keeps whatever
   *  specs the carve did produce — this says what was skipped, not that the run
   *  is cancelled. Wording stays action-neutral: collecting and `p4 clean` both
   *  skip here. */
  private async _noteUnreadableCarves(dirs: readonly string[]): Promise<void> {
    for (const dir of dirs) {
      this._log?.(`[perforce] cannot carve the scope around exclusions, skipping ${dir}`)
    }
    if (dirs.length === 0) return
    await window.showWarningMessage(
      localize(
        'perforce.reconcile.carveFailed',
        'Some directories could not be read, so files under them were skipped.',
      ),
    )
  }

  /** The whole selection sits outside the range the rules leave — an answer,
   *  never an empty call (`p4 reconcile` with no path would walk the client). */
  private async _notifyAllExcluded(): Promise<void> {
    await window.showInformationMessage(
      localize(
        'perforce.reconcile.allExcluded',
        'The selected paths are outside the workspace scope, or hidden by the exclusions in force.',
      ),
    )
  }

  /**
   * One collect / clean on δ: the operation's own targets travel as plain
   * positional argv, its exclusions as `--exclude-dir` / `--exclude-file`, and
   * the engine applies the `.p4delta-scope` it reads from the client root
   * itself. Nothing is frozen and nothing is echoed: this is the SAME contract
   * the editor evaluates locally ({@link resolveScope}), so a config edit between
   * the user's confirmation and this spawn cannot change what the call means —
   * both sides read the current file, and the range the user confirmed is the
   * range on disk.
   */
  private async _deltaWrite(
    engine: P4deltaService,
    label: string,
    mode: 'open' | 'clean',
    targets: readonly SyncScopeTarget[],
    changelist: string | undefined,
    overrideScope: boolean,
    paths: readonly string[],
    execOptions: P4ExecOptions | undefined,
    noise: ReconcileNoiseConfig,
  ): Promise<boolean> {
    return this._mutateVia(
      label,
      paths,
      async (signal, runOptions) => {
        if (signal.aborted) return { stdout: '', stderr: '', exitCode: 0 }
        const run = await this._runP4deltaWrite(
          engine,
          label,
          mode,
          this._buildP4deltaWriteArgs(mode, targets, noise, changelist, overrideScope),
          signal,
          runOptions,
        )
        return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }
      },
      execOptions,
    )
  }

  /**
   * δ's argv for a write: the contract switches every δ call carries, the mode's
   * flag, `-c` for {@link reconcileInto}, `-a` — a write applies by definition,
   * which is the whole difference from every other δ call in this file — then
   * this operation's own exclusions and its targets, one argv per target.
   *
   * The paths are raw local paths, never p4-escaped specs: the engine escapes at
   * the boundary, so a name with `#` or `%` stays the name the user has.
   * `--no-scope-file` is the explicit scope override and travels only when the
   * user chose it ({@link checkScopeTargets}).
   */
  private _buildP4deltaWriteArgs(
    mode: 'open' | 'clean',
    targets: readonly SyncScopeTarget[],
    noise: ReconcileNoiseConfig,
    changelist?: string,
    overrideScope = false,
  ): string[] {
    return [
      '--json',
      '--client-root',
      this.root,
      '--no-revert-groups',
      ...(mode === 'clean' ? ['--clean'] : []),
      ...(changelist !== undefined && changelist !== 'default' ? ['-c', changelist] : []),
      ...(overrideScope ? ['--no-scope-file'] : []),
      '-a',
      ...noiseExcludeArgs(noise),
      ...p4deltaTargetArgs(targets),
    ]
  }

  /**
   * One δ write, reported in {@link P4ExecResult}'s shape so
   * {@link _mutateVia}'s three exits stay the native ones.
   *
   * Success is the contract's only positive proof — a summary with `ok:true` —
   * and everything else is a failure ({@link _p4deltaAppliedRunFailure}): no summary
   * (killed / crashed), a non-JSON stdout line (not the engine we think it is),
   * exit 2 (usage error), `ok:false` (a partial stream). The reason, plus δ's
   * stderr tail, becomes the `stderr` the failure toast renders.
   *
   * A failed write is NEVER re-run natively, unlike the scan's same-round
   * fallback ({@link _runP4deltaReconcileScan}): `-a` means δ may already have
   * applied part of the change, and a second implementation would redo the work
   * from its own reading of the workspace — wrong in both directions, and
   * `--clean` (deleting files, discarding edits) cannot be undone at all. The
   * user gets the toast and p4 gets the next attempt.
   *
   * A cancel (the user's, or dispose, which aborts the same source) is not a
   * failure: no count, no toast, no spawn if it never started.
   */
  private async _runP4deltaWrite(
    engine: P4deltaService,
    label: string,
    mode: 'open' | 'clean',
    args: readonly string[],
    signal: AbortSignal,
    execOptions?: P4ExecOptions,
  ): Promise<P4ExecResult> {
    const none = { stdout: '', stderr: '', exitCode: 0 }
    // Cancelled before the run started: spawn nothing. That result is never
    // read — `_cancellable` reports the abort off this same signal and
    // `_mutateVia` takes its cancel exit.
    if (signal.aborted) return none
    const result = await engine.run(args, {
      signal,
      ...(execOptions?.priority !== undefined ? { priority: execOptions.priority } : {}),
      ...(execOptions?.timeoutMs !== undefined ? { timeoutMs: execOptions.timeoutMs } : {}),
    })
    // The engine's report went to the P4delta channel as it arrived (see
    // `P4deltaService`); replaying `result.log` here would give every line the
    // same timestamp at the END of the run and bury the per-run detail.
    // Killed under us — the user asked to stop. Not the engine failing to
    // answer; `_mutateVia` reads the abort and takes its cancel exit.
    if (signal.aborted) return none

    const summary = summarizeRun(result)
    const failure = this._p4deltaAppliedRunFailure(result, summary, mode)
    if (failure === undefined) {
      this._p4deltaFailures = 0
      const counts = Object.entries(summary?.counts ?? {})
        .map(([klass, n]) => `${klass} ${n}`)
        .join(', ')
      this._log?.(
        `[perforce] ${label} (p4delta): ${summary?.total ?? 0} file(s) applied` +
          (counts.length > 0 ? ` (${counts})` : ''),
      )
      return { stdout: '', stderr: '', exitCode: 0 }
    }

    this._p4deltaFailures += 1
    if (this._p4deltaFailures >= P4DELTA_MAX_CONSECUTIVE_FAILURES) this._p4deltaDisarmed = true
    const detail = lastNonEmptyLine(result.log)
    this._log?.(
      `[perforce] ${label}: p4delta did not conclude — ${failure}` +
        (detail !== undefined ? `; ${detail}` : '') +
        '; not retried on p4 (the engine may already have applied part of the change)' +
        (this._p4deltaDisarmed
          ? ` (engine disabled for this session after ${this._p4deltaFailures} consecutive failures; writes, narrow queries and scans stay on p4 until the engine is reconfigured)`
          : ` (${this._p4deltaFailures}/${P4DELTA_MAX_CONSECUTIVE_FAILURES})`),
    )
    return {
      stdout: '',
      stderr: `p4delta: ${failure}${detail !== undefined ? `; ${detail}` : ''}`,
      exitCode: result.code === 0 ? 1 : result.code,
    }
  }

  /**
   * Why a δ run does not count as done, or undefined when it does. One reader
   * for both callers — {@link _runP4deltaWrite} and the get — because the
   * contract's positive proof is the same for both: a summary that is `ok`, that
   * APPLIED (`applied:true`, the contract's `-a` marker) and that answers the
   * MODE this operation asked for.
   *
   * A records-complete `ok:true` preview — a build that ignored `-a`, or a reply
   * for the other direction — would otherwise exit the success path, which drops
   * the touched paths from the drift set and reports them handled while nothing
   * on disk or server changed. `ok:false` is always a failure here, including
   * `no-entry-matched`: a scan and a narrow query read that as the complete
   * answer "there is nothing there", but a user who asked to collect, clean or
   * get a set of paths, none of which exist, is owed the toast rather than a
   * silent success.
   */
  private _p4deltaAppliedRunFailure(
    result: P4deltaRunResult,
    summary: P4deltaSummary | undefined,
    expectedMode: 'open' | 'clean' | 'sync',
  ): string | undefined {
    if (result.sawNonJsonStdout) return 'stdout carried a non-JSON line'
    if (result.code === 2) return 'usage error (exit 2)'
    if (summary === undefined) {
      return `no summary (exit ${result.code}${result.signal !== null ? `, signal ${result.signal}` : ''})`
    }
    if (!summary.ok) return `run did not conclude (${summary.reason ?? 'error'})`
    if (summary.mode !== expectedMode) {
      return `summary reports mode ${summary.mode ?? '<none>'} (expected ${expectedMode})`
    }
    if (!summary.applied) return 'run did not apply (not marked applied)'
    return undefined
  }

  /** The post-mutation refresh, under its own busy label. The p4 command itself is
   *  done by now, so the status bar should say so instead of leaving the operation's
   *  label up for the whole refresh (`_busyOps` is a stack — the top one shows). */
  private async _refreshAfterMutation(): Promise<void> {
    await this._withBusy(localize('perforce.busy.refresh', 'Refreshing'), () => this.refresh())
  }

  /**
   * Drop the cache entries a just-finished mutation could have staled.
   *
   * A single-file operation only invalidates that file's entries plus the `opened`
   * namespace; a whole-client or bulk operation still clears every ttl namespace.
   * Why the narrow set is sufficient:
   *  - `opened` must always go: its only key is `'all'` (the graph's pending count
   *    and opened list), which no path needle can match.
   *  - `where` / `changeDetailPaths` depend on the client *view*, which a mutation
   *    doesn't change.
   *  - `filelog` / `changesSubmitted` only change on submit/sync, and those
   *    mutations pass no paths → they take the full-clear branch.
   *  - `shelvedDescribe` is keyed by changelist id, and shelve/unshelve likewise
   *    pass no paths → full clear.
   *  - `fstat` is a ttl namespace keyed by `norm(localPath)`, so it's covered by
   *    the `invalidateFile` needles above (and the full-clear branch) — no special
   *    case needed.
   * `invalidateFile` matches by substring, so a needle can over-match a similarly
   * named key; that only costs one extra fetch, never correctness.
   *
   * The reconcile-scan checkpoints are a separate case handled by this method too:
   * they describe on-disk drift, and a mutation is exactly what invalidates that
   * description. `invalidateFile` cannot reach them (it only walks ttl namespaces
   * and the scan keys are *directories*, which a file needle would never
   * substring-match the right way around). Three branches, narrowest first: a
   * per-file mutation drops the checkpoints covering each path; a bounded set of
   * `<dir>/...` specs drops only the subtrees it touched (both directions — see
   * {@link _invalidateReconcileScanUnder}); anything larger drops the namespace.
   */
  private _invalidateAfterMutation(paths: readonly string[]): void {
    // The drift set describes the same on-disk divergence the checkpoints do, so
    // it is corrected on every branch. Empty `paths` (submit / shelve) removes
    // nothing, which is right: those operate on files that are already opened, and
    // an unopened file's drift is unaffected by them.
    this._removeDriftUnder(paths)
    const bounded = paths.length > 0 && paths.length <= MAX_FILE_SCOPED_INVALIDATIONS
    const recursive = paths.filter((p) => p.endsWith('/...'))
    if (bounded && recursive.length === 0) {
      for (const p of paths) {
        this._cache.invalidateFile(p)
        const normalized = norm(p)
        if (normalized !== p) this._cache.invalidateFile(normalized)
        this._invalidateReconcileScanFor(p)
      }
      this._cache.invalidateNamespace(P4CacheNs.opened)
      return
    }
    // A bounded set of `<dir>/...` specs is a directory-scoped mutation, not a
    // workspace-wide one. Clearing the whole checkpoint namespace for it is what
    // made every directory Revert cost the next workspace open a full rescan —
    // so scope the checkpoint drop to the subtrees actually touched and leave
    // unrelated directories' checkpoints alone. The ttl layer is still cleared
    // wholesale: it is cheap to refetch and a recursive mutation can move files
    // between changelists anywhere in the view.
    if (bounded && recursive.length === paths.length) {
      this._cache.invalidateWorkspace()
      for (const spec of recursive) {
        this._invalidateReconcileScanUnder(spec.slice(0, -'/...'.length))
      }
      return
    }
    this._invalidateWorkspaceState()
  }

  /** Drop the whole ttl layer plus the reconcile-scan checkpoints: the shared
   *  post-mutation clear for operations that touch the workspace at large
   *  (submit / sync / unshelve / bulk mutations). The scan namespace is
   *  "immutable" in the cache sense only — its answers describe drift, which any
   *  whole-workspace mutation can change, so it must not survive one. */
  private _invalidateWorkspaceState(): void {
    this._cache.invalidateWorkspace()
    this._cache.invalidateNamespace(P4CacheNs.reconcileScan)
  }

  /** Drop the reconcile-scan checkpoints for every directory whose scan covered
   *  `path`: the checkpoint key is `<fingerprint>:<dir>`, and the scanned
   *  directory is everything after the first colon (the fingerprint is hex, so
   *  the first colon is always the separator). The containment test is
   *  directory-boundary aware via {@link isUnderAny}, so a mutation in
   *  `.../sub/x` never drops the checkpoint of `.../sub2`. */
  private _invalidateReconcileScanFor(path: string): void {
    this._cache.invalidateWhere(P4CacheNs.reconcileScan, (key) => {
      const dir = key.slice(key.indexOf(':') + 1)
      return isUnderAny(path, [dir])
    })
  }

  /** Drop the reconcile-scan checkpoints whose scanned directory sits inside
   *  `dir` — the mirror of {@link _invalidateReconcileScanFor}, which drops the
   *  ones that *cover* a path. A directory-recursive mutation stales both: its
   *  own subtree's checkpoints describe only territory the mutation rewrote, and
   *  an ancestor's checkpoint carries hints for that subtree among its own.
   *
   *  Under the δ engine the checkpoint is a single whole-scope snapshot keyed by
   *  the client root, so any invalidation below the root IS an invalidation of
   *  the entire snapshot — there is no way to correct part of it, and the test
   *  below catches it in one of the two directions (the root either contains
   *  `dir` or sits inside it). The native path is unaffected: each of its
   *  checkpoints still describes exactly one directory. */
  private _invalidateReconcileScanUnder(dir: string): void {
    this._cache.invalidateWhere(P4CacheNs.reconcileScan, (key) => {
      const scanned = key.slice(key.indexOf(':') + 1)
      return isUnderAny(scanned, [dir]) || isUnderAny(dir, [scanned])
    })
  }

  /**
   * Fold a narrow query's exact per-file answers into every checkpoint that
   * covers those paths, rather than dropping the checkpoints.
   *
   * Invalidating is destructive here, not merely cautious: `P4Cache.invalidate`
   * deletes the persisted copy too (it has to — the disk backend refuses to
   * overwrite an existing id, so a surviving file would replay forever). With
   * the default root-level scope a fast scan produces exactly ONE checkpoint for
   * the whole workspace, and `isUnderAny` makes every file in the workspace
   * "covered" by it — so answering one saved file by invalidating threw away a
   * 450k-file scan and forced a full re-walk on the next open. That was the
   * reported bug, and it was steady-state, not a startup edge.
   *
   * `completedAt` is preserved deliberately. It means "when this directory's
   * scan completed", and the freshness ceiling is what eventually forces a real
   * re-walk of the paths nobody asked about. Restamping it on every save would
   * renew the 24h window indefinitely, so a checkpoint whose unqueried paths
   * went stale long ago would never expire.
   *
   * Returns the paths whose answer was authoritatively folded into a checkpoint,
   * so the caller can distinguish "the flush corrected this" from "the flush
   * could not". The settle-time re-invalidation ({@link scheduleReconcileScan}'s
   * `.finally`) must only re-invalidate the latter: a patched checkpoint is
   * already correct, and its `wrap` generation bump fences off any stale write
   * from a round that read the key before the patch.
   *
   * `subtrees` are paths whose whole subtree the query answered for — a directory
   * event or a vanished path, whose spec was `<path>/...` ({@link _querySpecsFor}).
   * Their rows are pruned from the checkpoint, not just superseded: an
   * authoritative subtree answer that did not report a row is proof that row is
   * gone, which is the only way a row can leave a checkpoint for a path nobody
   * asked about by name. That is safe under a carved spec list too — a carve still
   * covers every non-excluded path below the directory, and an excluded one is
   * filtered out of the group anyway.
   */
  private async _patchReconcileScanCheckpoints(
    paths: readonly string[],
    drift: ReadonlyMap<string, ReconcileFile>,
    subtrees: readonly string[] = [],
  ): Promise<readonly string[]> {
    const merged: string[] = []
    const subtreeKeys = new Set(subtrees.map((p) => scopeKey(p)))
    for (const key of this._cache.keys(P4CacheNs.reconcileScan)) {
      const dir = key.slice(key.indexOf(':') + 1)
      const covered = paths.filter((p) => isUnderAny(p, [dir]))
      if (covered.length === 0) continue
      const raw = await this._cache.wrap(P4CacheNs.reconcileScan, key, async () => undefined)
      if (raw === undefined) continue
      const entry = parseReconcileScanEntry(raw)
      if (entry === undefined) {
        // Unreadable or legacy-shaped checkpoint: drop it instead of leaving a
        // value no reader can use. The next scan writes a fresh one.
        this._cache.invalidate(P4CacheNs.reconcileScan, key)
        continue
      }
      // A split marker carries no rows — the real data lives in the
      // subdirectory checkpoints, which this loop reaches on their own keys.
      if (entry.split === true) continue
      // Every queried path is superseded by this answer: present in `drift` means
      // it still drifts, absent means the query found it clean. Dropping first
      // and re-adding is what makes a now-clean file disappear from the
      // checkpoint — the retraction the aggregate could never express.
      const superseded = new Set(covered.map((p) => scopeKey(p)))
      const kept = entry.files.filter(
        (f) =>
          f.clientFile === undefined ||
          (!superseded.has(scopeKey(f.clientFile)) && !isUnderAnyKey(f.clientFile, subtreeKeys)),
      )
      const files = [...kept]
      for (const path of covered) {
        const row = drift.get(scopeKey(path))
        if (row === undefined) continue
        // Persist the row in the client-root spelling: it may still carry the
        // caller's (opened-folder) echo spelling, and a checkpoint written in
        // that spelling would replay the drift row — and the silent-Revert
        // misroute it causes — into the next session.
        files.push(
          row.clientFile === undefined
            ? row
            : { ...row, clientFile: respellUnderRoot(row.clientFile, this.root) },
        )
      }
      // The patch is authoritative for every covered path — whether or not this
      // checkpoint changed. Skipping the rewrite for a quiet save is a disk-cost
      // choice, not a "the path wasn't answered" one, so merge is recorded either
      // way.
      merged.push(...covered)
      if (files.length === entry.files.length && kept.length === entry.files.length) {
        // Nothing this checkpoint holds changed (the paths were clean before and
        // are clean now) — skip the rewrite so a quiet save does not churn disk.
        continue
      }
      this._cache.invalidate(P4CacheNs.reconcileScan, key)
      await this._cache.wrap(P4CacheNs.reconcileScan, key, async () =>
        JSON.stringify({
          completedAt: entry.completedAt,
          files,
          ...(entry.elapsedMs !== undefined ? { elapsedMs: entry.elapsedMs } : {}),
        } satisfies ReconcileScanEntry),
      )
      this._log?.(
        `[perforce] reconcile-scan: patched ${dir} checkpoint (${entry.files.length} → ${files.length} drift row(s))`,
      )
    }
    return merged
  }

  /**
   * What `path` is on disk right now. Three states, not two, because "gone" is
   * NOT "a deleted file": p4 reads a bare filespec as a single-FILE spec, and a
   * path that no longer exists names no file either, so `reconcile -n <gone dir>`
   * answers "no file(s) to reconcile" (exit 0, measured) and the subtree it used
   * to hold stays invisible. `stat` failing is therefore a third answer to carry,
   * not a verdict of "file" — that misreading is the reported bug.
   */
  private async _pathKind(path: string): Promise<PathKind> {
    try {
      return (await stat(path)).isDirectory() ? 'dir' : 'file'
    } catch {
      return 'gone'
    }
  }

  /**
   * The filespecs a narrow query must send to answer for `path`, or undefined
   * when no defensible spec can be built (the caller then invalidates instead of
   * querying — never a guess).
   *
   * A directory needs its subtree form: the bare path names no file, so a
   * directory event (a new folder, a moved subtree, a rename) would otherwise
   * match nothing and read as "clean". A path that is GONE gets BOTH — which of
   * "a file was deleted" and "a directory was deleted" happened cannot be known
   * from a path that is not there, and the two specs answer for the two cases;
   * a batch mixing them is fine (a spec that matches nothing only prints its own
   * stderr line, exit stays 0).
   */
  private async _querySpecsFor(
    path: string,
    kind: PathKind,
  ): Promise<readonly string[] | undefined> {
    if (kind === 'file') return [path]
    const subtree = this._containsAnyExcluded(path)
      ? // An excluded descendant makes `<path>/...` illegal — it would pull the
        // excluded subtree back into p4's traversal (the carve module's red
        // line). Carve around it; a carve that cannot run (readdir failure,
        // abort, directory budget) leaves no defensible spec at all.
        await carveReconcileFilespecs(path, this._reconcileExcludeDirs)
      : [buildScopeFilespec(path, true)]
    if (subtree === undefined) return kind === 'gone' ? [path] : undefined
    return kind === 'gone' ? [path, ...subtree] : subtree
  }

  /**
   * The specs a narrow query sends for `path`, engine-aware — the only
   * difference being whether the exclusions are carved around or handed to the
   * engine.
   *
   * Under δ the exclusion list travels as its own argv
   * ({@link _buildP4deltaNarrowArgs}) and the engine applies it inside the same
   * call, so nothing is carved: a directory answers to its `<dir>/...` even when
   * it holds excluded subtrees — answering all of that in one call is the
   * engine's whole point — and a carve would also hand δ the `<dir>/*` level
   * fragments its target grammar has no meaning for. Every configured exclusion
   * must reach that argv: an omission there would sweep a directory the user
   * explicitly excluded back into the answer, and that completeness is the
   * entire equivalence the native carve provides.
   *
   * Native keeps today's rule, carve included — a carve that cannot run still
   * yields no defensible spec at all, and the caller invalidates instead of
   * querying ({@link _querySpecsFor}).
   *
   * The batch travels as SPECS (the carve branch on the same batch produces
   * `<dir>/*` fragments δ has no grammar for), so the δ branch is taken only
   * when the spec ROUND-TRIPS back to the raw local path: δ reads its targets
   * as literal local names while p4 escapes these characters, so `con@tent`
   * arrives as `con%40tent` and cannot be told apart from a name that literally
   * contains `%`. Handing that spelling to δ would query a file nobody has, and
   * handing an un-carved `<dir>/...` to native p4 would reach the excluded
   * subtrees — so such a path takes the carved native branch, which spells and
   * escapes correctly. The carve products this produces are the shapes
   * {@link _narrowQueryBatch} routes native.
   */
  private async _narrowQuerySpecsFor(
    path: string,
    kind: PathKind,
  ): Promise<readonly string[] | undefined> {
    if (this._p4deltaEngine() === undefined) return this._querySpecsFor(path, kind)
    if (this._deltaTargetsFor([buildScopeFilespec(path, kind !== 'file')]) === undefined) {
      return this._querySpecsFor(path, kind)
    }
    if (kind === 'file') return [path]
    const subtree = buildScopeFilespec(path, true)
    return kind === 'gone' ? [path, subtree] : [subtree]
  }

  /** Human-friendly busy label for a raw p4 command label (e.g. `revert -k` →
   *  "Reverting"). Falls back to a generic "Working" for unmapped commands. */
  private _busyLabel(label: string): string {
    const full: Record<string, string> = {
      'delete changelist': localize('perforce.busy.deleteChangelist', 'Deleting changelist'),
      'delete shelved': localize('perforce.busy.deleteShelved', 'Deleting shelved files'),
      'revert -a': localize('perforce.busy.revert', 'Reverting'),
      'revert -k': localize('perforce.busy.reopen', 'Moving files'),
    }
    if (full[label]) return full[label]!
    const base = label.split(' ')[0] ?? label
    const map: Record<string, string> = {
      edit: localize('perforce.busy.edit', 'Opening for edit'),
      add: localize('perforce.busy.add', 'Opening for add'),
      delete: localize('perforce.busy.delete', 'Opening for delete'),
      revert: localize('perforce.busy.revert', 'Reverting'),
      clean: localize('perforce.busy.revert', 'Reverting'),
      reconcile: localize('perforce.busy.reconcile', 'Collecting changes'),
      submit: localize('perforce.busy.submit', 'Submitting'),
      reopen: localize('perforce.busy.reopen', 'Moving files'),
      shelve: localize('perforce.busy.shelve', 'Shelving'),
      unshelve: localize('perforce.busy.unshelve', 'Unshelving'),
      resolve: localize('perforce.busy.resolve', 'Resolving'),
      change: localize('perforce.busy.change', 'Updating changelist'),
    }
    return map[base] ?? localize('perforce.busy.generic', 'Working')
  }

  /** Open files for edit (checkout). */
  async edit(paths: readonly string[]): Promise<boolean> {
    return this._mutate('edit', ['edit'], paths)
  }

  /** Open files for add (schedule new files for addition). */
  async add(paths: readonly string[]): Promise<boolean> {
    return this._mutate('add', ['add'], paths)
  }

  /** Open files for delete (`p4 delete` marks them for deletion). */
  async delete(paths: readonly string[]): Promise<boolean> {
    return this._mutate('delete', ['delete'], paths)
  }

  /**
   * Collect (reconcile) working-tree changes into open state: open each file
   * for the action that matches its on-disk state (add / edit / delete). The
   * file then stops showing the Explorer's uncollected-drift hint and appears
   * in a changelist group. `range` is what the user named, not a filespec list
   * — the range is derived at execution time ({@link _mutateWrite}).
   *
   * Native is `p4 reconcile -a -e -d`; δ's open mode with `-a` answers the same
   * question in one call over the same targets ({@link _mutateWrite}).
   */
  async reconcile(range: WriteRange, options?: WriteOptions): Promise<boolean> {
    return this._mutateWrite('open', range, undefined, options)
  }

  /**
   * Collect working-tree changes straight into a specific changelist
   * (`p4 reconcile -a -e -d -c <cl>`): the uncollected-drift analogue of
   * {@link reopen}, used when a not-yet-opened file is dropped onto a changelist
   * group. Unlike {@link reopen} (which only moves *already-opened* files), this
   * opens the not-yet-opened files for their on-disk action directly in
   * `changelist`. `'default'` collects into the default changelist (no `-c`).
   */
  async reconcileInto(
    changelist: string,
    range: WriteRange,
    options?: WriteOptions,
  ): Promise<boolean> {
    return this._mutateWrite('open', range, changelist, options)
  }

  /** Revert files — discards the open state and restores the have revision. */
  async revert(paths: readonly string[]): Promise<boolean> {
    return this._mutate('revert', ['revert'], paths, CONTENT_TRANSFER_EXEC)
  }

  /**
   * Revert every open file in a changelist (`p4 revert -c <id> //...`), discarding
   * all its local edits. Destructive — the caller confirms first. `'default'`
   * reverts the default changelist's files.
   */
  async revertChangelist(changelist: string): Promise<boolean> {
    const args =
      changelist === 'default'
        ? ['revert', '-c', 'default', '//...']
        : ['revert', '-c', changelist, '//...']
    return this._mutate('revert', args, [], CONTENT_TRANSFER_EXEC)
  }

  /**
   * Revert only files that are open but unchanged from the depot (`p4 revert -a`).
   * Scoped to a numbered changelist when `changelist` is a number, otherwise the
   * whole client. Safe (never discards real edits), so no confirmation needed.
   */
  async revertUnchanged(changelist?: string): Promise<boolean> {
    const args =
      changelist && changelist !== 'default'
        ? ['revert', '-a', '-c', changelist, '//...']
        : ['revert', '-a', '//...']
    return this._mutate('revert -a', args)
  }

  /**
   * Submit a changelist. The default changelist needs a description (`-d`);
   * numbered changelists carry their own spec, so submit directly (`-c <id>`).
   * Returns whether the submit succeeded so the caller can clear the input box.
   */
  async submit(changelist: string, description?: string): Promise<boolean> {
    if (changelist === 'default') {
      const desc = (description ?? '').trim()
      if (!desc) return false
      return this._mutate('submit', ['submit', '-d', desc], [], CONTENT_TRANSFER_EXEC)
    }
    return this._mutate('submit', ['submit', '-c', changelist], [], CONTENT_TRANSFER_EXEC)
  }

  // --- Numbered changelist management (Phase 3) ----------------------------

  /**
   * Create a new numbered changelist with `description` (empty default group
   * left as-is). Returns the new changelist id, or undefined on failure. Files
   * can then be moved in via {@link reopen}. Uses `p4 change -i` fed a spec.
   */
  async newChangelist(description: string): Promise<string | undefined> {
    const spec = buildNewChangeSpec(description, this._p4.connection)
    const res = await this._p4.exec(['change', '-i'], { input: spec })
    if (res.exitCode !== 0) {
      await notifyP4Failure('new changelist', res)
      return undefined
    }
    // `Change 12345 created.` — pull the id out of stdout.
    const m = /Change (\d+) created/.exec(res.stdout)
    await this.refresh()
    return m?.[1]
  }

  /**
   * Move files into a changelist (`p4 reopen -c <target>`). `target` is a
   * numbered id or 'default'. This is how files migrate between changelist groups
   * in the SCM view.
   */
  async reopen(target: string, paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) return false
    const cl = target === 'default' ? 'default' : target
    return this._mutate('reopen', ['reopen', '-c', cl], paths)
  }

  /** The changelist a currently-opened local path belongs to ('default' or a
   *  numbered id), from the last refresh, or undefined if the path isn't open. */
  /** The changelist a currently-opened local path belongs to ('default' or a
   *  numbered id), from the last refresh, or undefined if the path isn't open.
   *  Lookup keys on `scopeKey`: callers pass drift-row paths (opened-folder
   *  spelling) while the map is built from p4-reported spelling. */
  changelistOf(localPath: string): string | undefined {
    const key = scopeKey(localPath)
    for (const [p, cl] of this._changelistByPath) {
      if (scopeKey(p) === key) return cl
    }
    return undefined
  }

  /**
   * Opened state of `paths` for the unified Revert confirm. Key is `norm(path)`;
   * presence means opened; value is `'default'` / a numbered id, or `undefined`
   * when we know it's opened but not which changelist.
   *
   * Cache-first (`_changelistByPath`). Cache misses go to one live `p4 opened`
   * (`INTERACTIVE_EXEC`) so an out-of-band `p4 edit` since the last refresh is
   * not misreported as unopened. Fails open: a query that errors counts every
   * path as opened (unknown CL for the misses) so the confirm lists them as
   * leaving a changelist instead of promising a silent `p4 clean`.
   */
  async openedStateAmong(
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, string | undefined>> {
    const out = new Map<string, string | undefined>()
    if (paths.length === 0) return out
    // The returned map is keyed by `scopeKey(path)`: its consumer
    // (`classifyRevertTargets`) compares with `scopeKey`, and `paths` may be
    // spelled the way the user opened the folder (watcher/drift rows) while the
    // cache and `p4 opened` answer in clientRoot spelling — on Windows the two
    // differ in case beyond the drive letter, which `norm` alone would miss.
    const cacheByScope = new Map(
      [...this._changelistByPath].map(([p, cl]) => [scopeKey(p), cl] as const),
    )
    for (const p of paths) {
      const n = scopeKey(p)
      if (cacheByScope.has(n)) out.set(n, cacheByScope.get(n))
    }
    const missed = paths.filter((p) => !out.has(scopeKey(p)))
    if (missed.length === 0) return out
    const res = await this._p4
      .execRecords(['opened', ...missed], INTERACTIVE_EXEC)
      .catch((err: unknown) => {
        this._log?.(`[perforce] opened precheck failed: ${String(err)}`)
        return undefined
      })
    if (!res || this._disposed || res.result.exitCode !== 0) {
      for (const p of missed) out.set(scopeKey(p), undefined)
      return out
    }
    const live = new Map<string, string>()
    for (const f of parseOpened(res.records, this.root)) {
      if (!f.clientFile) continue
      live.set(scopeKey(f.clientFile), f.changelist)
    }
    for (const p of missed) {
      const n = scopeKey(p)
      const cl = live.get(n)
      if (cl !== undefined) out.set(n, cl)
    }
    return out
  }

  /**
   * Opened files under `dir` for a directory Revert confirm. Cache
   * (`_changelistByPath` + `isUnderAny`) is unioned with a live
   * `p4 opened <dir>/...` (`INTERACTIVE_EXEC`) so the list is never a stale
   * under-count. Live failure: cache if any; otherwise `{ files: [], unknown:
   * true }` — the command must not confirm as uncollected-only, and still runs
   * `p4 revert dir/...`.
   */
  async openedInTree(dir: string): Promise<{ files: OpenedTarget[]; unknown: boolean }> {
    return this.openedInTrees([dir])
  }

  /**
   * Batch variant of {@link openedInTree} for multi-directory selections: one
   * live `p4 opened <d1>/... <d2>/... ...` round-trip instead of N serial
   * ones (the confirm dialog waits on this, so its latency must not grow with
   * the selection size). Same cache union + fail-open contract: `unknown` when
   * the live query failed and the unioned cache came back empty.
   */
  async openedInTrees(
    dirs: readonly string[],
  ): Promise<{ files: OpenedTarget[]; unknown: boolean }> {
    const roots = dirs.map((d) => d.replace(/[/\\]+$/, '')).filter((d) => d.length > 0)
    if (roots.length === 0) return { files: [], unknown: false }
    const byNorm = new Map<string, OpenedTarget>()
    for (const [path, changelist] of this._changelistByPath) {
      if (isUnderAny(path, roots)) byNorm.set(path, { path, changelist })
    }
    const res = await this._p4
      .execRecords(['opened', ...roots.map((r) => `${r}/...`)], INTERACTIVE_EXEC)
      .catch((err: unknown) => {
        this._log?.(`[perforce] openedInTrees live failed: ${String(err)}`)
        return undefined
      })
    if (!res || this._disposed || res.result.exitCode !== 0) {
      const files = [...byNorm.values()]
      const unknown = files.length === 0
      if (unknown) {
        this._log?.(
          `[perforce] openedInTrees ${roots.join(', ')}: unknown (live failed, cache empty)`,
        )
      }
      return { files, unknown }
    }
    for (const f of parseOpened(res.records, this.root)) {
      if (!f.clientFile) continue
      const n = norm(f.clientFile)
      byNorm.set(n, { path: f.clientFile, changelist: f.changelist })
    }
    return { files: [...byNorm.values()], unknown: false }
  }

  /**
   * Create a new numbered changelist with `description` and move `paths` into it
   * in one step — the common "group these edits into a new changelist" intent,
   * instead of creating an empty changelist and moving files separately. Returns
   * the new changelist id, or undefined on failure.
   */
  async moveToNewChangelist(
    description: string,
    paths: readonly string[],
  ): Promise<string | undefined> {
    const created = await this.newChangelist(description)
    if (!created) return undefined
    if (paths.length > 0) await this.reopen(created, paths)
    return created
  }

  /**
   * Quick-pick targets for {@link reopen}: the default changelist, every pending
   * numbered changelist (from the last refresh), and a "New Changelist" entry
   * (id `'new'`) the command handler expands into a create-then-reopen flow.
   */
  async changelistPicks(): Promise<(QuickPickItem & { id: string })[]> {
    const items: (QuickPickItem & { id: string })[] = [
      { id: 'default', label: localize('perforce.group.default', 'Default Changelist') },
    ]
    for (const cl of this._pending) {
      const firstLine = descriptionFirstLine(cl.description)
      items.push({
        id: cl.id,
        label: `#${cl.id}`,
        ...(firstLine ? { description: firstLine } : {}),
      })
    }
    items.push({
      id: 'new',
      label: localize('perforce.reopen.newChangelist', 'New Changelist…'),
    })
    return items
  }

  /** Read a changelist's current description (from its `change -o` spec).
   *  A user click (group-header menu / Send to Agent Chat) must not sit behind a
   *  background batch — the spec carries the CL's whole Files list, hence
   *  interactive priority without the tight timeout. */
  async getChangelistDescription(changelist: string): Promise<string> {
    const res = await this._p4.exec(['change', '-o', changelist], INTERACTIVE_CONTENT_EXEC)
    if (res.exitCode !== 0) return ''
    return parseDescription(res.stdout)
  }

  /**
   * Replace a numbered changelist's description, preserving its Files list and
   * every other field. Reads the current spec, rewrites the Description block,
   * feeds it back through `p4 change -i`.
   */
  async editChangelistDescription(changelist: string, description: string): Promise<boolean> {
    const current = await this._p4.exec(['change', '-o', changelist], INTERACTIVE_CONTENT_EXEC)
    if (current.exitCode !== 0) {
      await notifyP4Failure('edit changelist', current)
      return false
    }
    const updated = replaceDescription(current.stdout, description)
    const res = await this._p4.exec(['change', '-i'], { input: updated })
    if (res.exitCode !== 0) {
      await notifyP4Failure('edit changelist', res)
      return false
    }
    await this.refresh()
    return true
  }

  // --- Shelve / unshelve (Phase 3) -----------------------------------------

  /** Local paths of files currently open in `changelist` ('default' or a numbered
   *  id), from the last refresh. Lets the default-changelist shelve flow gather the
   *  files to move into a fresh numbered changelist before shelving. */
  pathsInChangelist(changelist: string): string[] {
    const out: string[] = []
    for (const [path, cl] of this._changelistByPath) {
      if (cl === changelist) out.push(path)
    }
    return out
  }

  /**
   * Pending numbered changelists with at least one opened file under `dir`,
   * cache-only (`_changelistByPath` from the last refresh, no p4 call).
   *
   * A changelist whose opened files all sit outside `dir` is not listed, and
   * neither is one that only holds shelved files — its files are not "opened",
   * so the cached map has no entry pointing at it. The default changelist is
   * never returned: it has no number and no description of its own.
   */
  pendingChangelistsUnder(dir: string): readonly PendingChangelist[] {
    const ids = new Set<string>()
    for (const [path, changelist] of this._changelistByPath) {
      if (changelist !== 'default' && isUnderAny(path, [dir])) ids.add(changelist)
    }
    if (ids.size === 0) return []
    return this._pending.filter((cl) => ids.has(cl.id))
  }

  /** Shelve a changelist's open files (`p4 shelve -c <id>`), leaving them open.
   *  The default changelist can't be shelved directly (p4 requires a numbered CL);
   *  the command handler moves its files into a fresh numbered CL first. */
  async shelve(changelist: string): Promise<boolean> {
    if (changelist === 'default') return false
    return this._mutate('shelve', ['shelve', '-r', '-c', changelist], [], CONTENT_TRANSFER_EXEC)
  }

  /** Restore a whole changelist's shelved files into the workspace
   *  (`p4 unshelve -s <id>`), overwriting local copies (`-f`). */
  async unshelve(changelist: string): Promise<boolean> {
    if (changelist === 'default') return false
    return this._mutate(
      'unshelve',
      ['unshelve', '-s', changelist, '-c', changelist, '-f'],
      [],
      CONTENT_TRANSFER_EXEC,
    )
  }

  /** Restore a single shelved file into the workspace (`p4 unshelve -s <id> <depotFile>`),
   *  overwriting the local copy (`-f`). */
  async unshelveFile(changelist: string, depotFile: string): Promise<boolean> {
    if (changelist === 'default') return false
    return this._mutate(
      'unshelve',
      ['unshelve', '-s', changelist, '-c', changelist, '-f', depotFile],
      [],
      CONTENT_TRANSFER_EXEC,
    )
  }

  /**
   * Restore an arbitrary changelist's shelf into the default changelist
   * (`p4 unshelve -s <n> -f`) — for shelves that aren't shown in this workspace's
   * panel (a teammate's, or one made on another machine). Destructive: `-f`
   * overwrites local copies, so the command handler confirms first.
   */
  async unshelveByNumber(changelist: string): Promise<boolean> {
    return this._mutate('unshelve', ['unshelve', '-s', changelist, '-f'], [], CONTENT_TRANSFER_EXEC)
  }

  /**
   * Restore a SUBSET of a shelved change's files into the default changelist
   * (`p4 unshelve -s <change> -f <depotFile...>`), overwriting local copies.
   * Not a `_mutate`: partial failure is the norm here (p4 refuses files already
   * open for edit, or whose base revision is stale), and the caller needs the
   * structured applied/skipped split rather than a toast + boolean. Falls back
   * to per-file retries when the batch fails so one refused file doesn't take
   * down the rest. Refreshes once at the end when anything applied.
   *
   * With `opts.intoChangelist === false` the restored files are immediately
   * un-opened again (`p4 revert -k`): content stays on disk but nothing lands
   * in a changelist. A failed revert leaves the file open (content is never
   * lost) and is reported in `keptOpen`.
   *
   * With `opts.force` + `opts.stream`, files that `p4 where` cannot map are
   * cross-mapped into the current stream instead of being refused: native
   * `p4 unshelve -S <review stream> -P <current stream>` first, then a stream
   * path-rewrite + `p4 print` fallback for what p4 cannot map.
   */
  async unshelveFiles(
    change: string,
    targets: readonly (string | UnshelveTarget)[],
    opts?: UnshelveFilesOptions,
  ): Promise<{
    applied: string[]
    skipped: { depotFile: string; reason: string }[]
    keptOpen: { depotFile: string; reason: string }[]
  }> {
    const empty: {
      applied: string[]
      skipped: { depotFile: string; reason: string }[]
      keptOpen: { depotFile: string; reason: string }[]
    } = { applied: [], skipped: [], keptOpen: [] }
    const normalized = normalizeUnshelveTargets(targets)
    if (!change || change === 'default' || normalized.length === 0) return empty
    return this._withBusy(this._busyLabel('unshelve'), async () => {
      const force = opts?.force === true && normalizeStreamSpec(opts.stream) !== undefined
      let mapped = normalized
      let crossStream: NormalizedUnshelveTarget[] = []
      if (force) {
        // `where` is the authoritative split: mapped files keep the existing
        // unshelve semantics (including add/delete actions), unmapped files are
        // the only ones the cross-stream path may touch.
        const where = await this._whereLocalPathsResult(
          normalized.map((target) => target.depotFile),
          INTERACTIVE_EXEC,
        )
        if (!where.ok) {
          return {
            applied: [],
            skipped: normalized.map((target) => ({
              depotFile: target.depotFile,
              reason: 'could not resolve the client view (p4 where failed)',
            })),
            keptOpen: [],
          }
        }
        mapped = normalized.filter((target) => where.paths.has(target.depotFile))
        crossStream = normalized.filter((target) => !where.paths.has(target.depotFile))
      }

      const results: {
        applied: string[]
        skipped: { depotFile: string; reason: string }[]
        keptOpen: { depotFile: string; reason: string }[]
      }[] = []
      if (mapped.length > 0) {
        results.push(
          await this._unshelveMappedGroup(
            change,
            mapped.map((target) => target.depotFile),
            opts,
          ),
        )
      }
      if (crossStream.length > 0) {
        const cross = await this._unshelveCrossStreamGroup(change, crossStream, opts)
        results.push({ ...cross, keptOpen: [] })
      }

      const applied = [...new Set(results.flatMap((result) => result.applied))]
      const appliedSet = new Set(applied)
      const skipped: { depotFile: string; reason: string }[] = []
      const seenSkipped = new Set<string>()
      for (const entry of results.flatMap((result) => result.skipped)) {
        if (appliedSet.has(entry.depotFile) || seenSkipped.has(entry.depotFile)) continue
        seenSkipped.add(entry.depotFile)
        skipped.push(entry)
      }
      const keptOpen = results.flatMap((result) => result.keptOpen)
      if (applied.length > 0) {
        this._invalidateWorkspaceState()
        await this.refresh()
      }
      return { applied, skipped, keptOpen }
    })
  }

  /** Mapped files: the historical batch → per-file → committed-print pipeline.
   *  Kept separate so a failure in the cross-stream group cannot discard the
   *  result of the mapped one. */
  private async _unshelveMappedGroup(
    change: string,
    depotFiles: readonly string[],
    opts?: UnshelveFilesOptions,
  ): Promise<{
    applied: string[]
    skipped: { depotFile: string; reason: string }[]
    keptOpen: { depotFile: string; reason: string }[]
  }> {
    const empty = { applied: [], skipped: [], keptOpen: [] } as {
      applied: string[]
      skipped: { depotFile: string; reason: string }[]
      keptOpen: { depotFile: string; reason: string }[]
    }
    // Unshelve is a content transfer (CONTENT_TRANSFER_EXEC): runtime scales
    // with the bytes restored, so the watchdog is disarmed and the signal is
    // the only stop. Wraps the batch in `_cancellable` — without it the run
    // would be un-killable now that no timeout applies.
    const { value: batch, cancelled } = await this._cancellable((signal) =>
      this._p4.exec(['unshelve', '-s', change, '-f', ...depotFiles], {
        signal,
        ...CONTENT_TRANSFER_EXEC,
      }),
    )
    if (cancelled) return empty
    // A committed change has no shelf to unshelve (approved-and-committed
    // reviews) — force-apply by printing the committed snapshot instead.
    if (batch.exitCode !== 0 && /already committed/i.test(batch.stderr)) {
      this._log?.(
        `[perforce] unshelve -s ${change} refused (already committed) — applying via print`,
      )
      return this._applyCommittedChange(change, depotFiles, opts, false)
    }
    const result =
      batch.exitCode === 0
        ? { applied: [...depotFiles], skipped: empty.skipped }
        : await this._unshelveFilesIndividually(change, depotFiles)
    let keptOpen = empty.keptOpen
    if (result.applied.length > 0 && opts?.intoChangelist === false) {
      keptOpen = await this._unopenFilesKeepContent(result.applied)
    }
    return { ...result, keptOpen }
  }

  /** The client spec's `Stream` field, or undefined for a classic client.
   *  Deliberately uncached: `p4 switch` changes the workspace stream without
   *  recreating this client, and a stale stream would map writes onto the wrong
   *  paths. One extra metadata read per forced apply is cheap. */
  private async _resolveClientStream(): Promise<string | undefined> {
    const { result, records } = await this._p4.execTagged(['client', '-o'], INTERACTIVE_EXEC)
    if (result.exitCode !== 0) {
      this._log?.(
        `[perforce] p4 client -o failed (exit ${result.exitCode}); cross-stream apply unavailable`,
      )
      return undefined
    }
    for (const record of records) {
      const stream = parseClientStream(record)
      if (stream) return stream
    }
    this._log?.('[perforce] the client spec has no Stream; cross-stream apply unavailable')
    return undefined
  }

  /** Files outside the client view: map each review-stream path onto the same
   *  relative path in the current stream, verify the target is mapped, then let
   *  p4 map natively (`-S -P`) or rewrite the content via `p4 print`. */
  private async _unshelveCrossStreamGroup(
    change: string,
    targets: readonly NormalizedUnshelveTarget[],
    opts?: UnshelveFilesOptions,
  ): Promise<ApplyGroupResult> {
    const reviewStream = normalizeStreamSpec(opts?.stream)
    if (!reviewStream) {
      return {
        applied: [],
        skipped: targets.map((target) => ({
          depotFile: target.depotFile,
          reason: 'the review has no stream; cross-stream apply is unavailable',
        })),
      }
    }
    const clientStream = await this._resolveClientStream()
    if (!clientStream) {
      return {
        applied: [],
        skipped: targets.map((target) => ({
          depotFile: target.depotFile,
          reason: 'the current client is not a stream client; cross-stream apply is unavailable',
        })),
      }
    }

    const skipped: { depotFile: string; reason: string }[] = []
    const candidates: { source: string; target: string; status: string }[] = []
    for (const target of targets) {
      // Deletes stay in the native batch — p4 can unshelve them across streams.
      // Only the print fallback (which has no delete primitive) skips them.
      const mapped = mapDepotAcrossStreams(target.depotFile, reviewStream, clientStream)
      if (!mapped) {
        skipped.push({
          depotFile: target.depotFile,
          reason: `cannot map this path from ${reviewStream} to ${clientStream}`,
        })
        continue
      }
      candidates.push({ source: target.depotFile, target: mapped, status: target.status })
    }
    if (candidates.length === 0) return { applied: [], skipped }

    const where = await this._whereLocalPathsResult(
      candidates.map((candidate) => candidate.target),
      INTERACTIVE_EXEC,
    )
    if (!where.ok) {
      for (const candidate of candidates) {
        skipped.push({
          depotFile: candidate.source,
          reason: 'could not resolve the target paths (p4 where failed)',
        })
      }
      return { applied: [], skipped }
    }
    const verified: CrossStreamEntry[] = []
    for (const candidate of candidates) {
      const local = where.paths.get(candidate.target)
      if (!local) {
        skipped.push({
          depotFile: candidate.source,
          reason: `${candidate.target} is not mapped in the client view`,
        })
        continue
      }
      if (!isUnderAny(local, [this.root])) {
        skipped.push({
          depotFile: candidate.source,
          reason: 'the mapped target is outside the client root',
        })
        continue
      }
      if (
        opts?.includeOutside !== true &&
        opts?.workspaceRoot !== undefined &&
        !isUnderAny(local, [opts.workspaceRoot])
      ) {
        skipped.push({
          depotFile: candidate.source,
          reason: 'the mapped target is outside the workspace',
        })
        continue
      }
      verified.push({ ...candidate, local })
    }
    if (verified.length === 0) return { applied: [], skipped }

    // Not opening anything is the whole point of the "don't put it in a
    // changelist" mode; writing content directly also avoids having to know
    // p4's own target spelling for a later revert.
    if (opts?.intoChangelist === false) {
      const fallback = await this._applyPrintFallback(change, verified, false)
      return { applied: fallback.applied, skipped: [...skipped, ...fallback.skipped] }
    }

    const streamArgs = ['-S', reviewStream, '-P', clientStream]
    const { value: batch, cancelled } = await this._cancellable((signal) =>
      this._p4.exec(
        ['unshelve', '-s', change, '-f', ...streamArgs, ...verified.map((entry) => entry.source)],
        { signal, ...CONTENT_TRANSFER_EXEC },
      ),
    )
    if (cancelled) return { applied: [], skipped }
    if (batch.exitCode === 0) {
      return { applied: verified.map((entry) => entry.source), skipped }
    }
    const failure = classifyUnshelveFailure(batch.stderr)
    this._log?.(
      `[perforce] cross-stream unshelve -s ${change} -S ${reviewStream} -P ${clientStream} failed (${failure})${batch.stderr.trim() ? `: ${firstStderrLine(batch.stderr)}` : ''}`,
    )
    if (failure === 'committed' || failure === 'stream-unsupported') {
      // These fail identically for every file (no shelf / no -S support), so
      // one fallback pass is cheaper than N doomed retries. A bad stream
      // relationship can still be per-file after a partial batch, so it takes
      // the retry path like any other failure.
      const fallback = await this._applyPrintFallback(change, verified, true)
      return { applied: fallback.applied, skipped: [...skipped, ...fallback.skipped] }
    }
    const applied: string[] = []
    const needFallback: CrossStreamEntry[] = []
    for (const entry of verified) {
      const res = await this._p4.exec(
        ['unshelve', '-s', change, '-f', ...streamArgs, entry.source],
        { ...CONTENT_TRANSFER_EXEC },
      )
      if (res.exitCode === 0) applied.push(entry.source)
      else needFallback.push(entry)
    }
    const fallback =
      needFallback.length > 0
        ? await this._applyPrintFallback(change, needFallback, true)
        : { applied: [], skipped: [] as { depotFile: string; reason: string }[] }
    return {
      applied: [...applied, ...fallback.applied],
      skipped: [...skipped, ...fallback.skipped],
    }
  }

  /** `intoChangelist` false: print each review snapshot straight over the
   *  mapped target. True: open the target first (edit, or add for a new file),
   *  then write, so a refused open never leaves a modified-but-unopened file.
   *  Deletes are native-only: the fallback has no way to remove the target and
   *  reports them as skipped instead. */
  private async _applyPrintFallback(
    change: string,
    entries: readonly CrossStreamEntry[],
    intoChangelist: boolean,
  ): Promise<ApplyGroupResult> {
    const applied: string[] = []
    const skipped: { depotFile: string; reason: string }[] = []
    for (const entry of entries) {
      if (entry.status === 'D') {
        skipped.push({
          depotFile: entry.source,
          reason: 'the cross-stream path fallback cannot apply deleted files',
        })
        continue
      }
      // `@=<change>` works for a pending shelf and a committed change alike,
      // and `noClient` lets an out-of-view source print.
      const res = await this._p4.execBinary(['print', '-q', `${entry.source}@=${change}`], {
        noClient: true,
      })
      if (res.exitCode !== 0) {
        skipped.push({
          depotFile: entry.source,
          reason: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})`,
        })
        continue
      }
      if (!intoChangelist) {
        const written = await this._writeApplyContent(entry.local, res.stdout)
        if (!written.ok) {
          skipped.push({ depotFile: entry.source, reason: written.reason })
          continue
        }
        applied.push(entry.source)
        continue
      }
      const opened = await this._openCrossStreamTarget(entry, res.stdout)
      if (!opened.ok) {
        skipped.push({ depotFile: entry.source, reason: opened.reason })
        continue
      }
      if (!opened.contentWritten) {
        const written = await this._writeApplyContent(entry.local, res.stdout)
        if (!written.ok) {
          // Un-open only what THIS call opened — an already-open file belongs
          // to the user's changelist and must survive a failed overwrite.
          if (opened.openedByUs) {
            await this._p4.exec(['revert', '-k', entry.target]).catch(() => undefined)
          }
          skipped.push({ depotFile: entry.source, reason: written.reason })
          continue
        }
      }
      applied.push(entry.source)
    }
    return { applied, skipped }
  }

  /** Write content over a workspace file, creating missing parent directories
   *  (a review add can land in a directory this workspace never synced) and
   *  retrying after chmod for the read-only files p4 leaves when they are not
   *  open. */
  private async _writeApplyContent(
    local: string,
    content: Buffer,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      await mkdir(dirname(local), { recursive: true })
      await writeFile(local, content)
      return { ok: true }
    } catch {
      try {
        await chmod(local, 0o666)
        await writeFile(local, content)
        return { ok: true }
      } catch (e: unknown) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) }
      }
    }
  }

  /** Open the target for the changelist. A review add (or the add half of a
   *  move) whose target is not in the current stream yet needs the content on
   *  disk before `p4 add`; in that case the content is written here and
   *  reported as already written. `openedByUs` distinguishes a fresh open from
   *  an existing user changelist entry so a failed write does not revert the
   *  latter. */
  private async _openCrossStreamTarget(
    entry: CrossStreamEntry,
    content: Buffer,
  ): Promise<
    { ok: true; contentWritten: boolean; openedByUs: boolean } | { ok: false; reason: string }
  > {
    const edit = await this._p4.exec(['edit', entry.target])
    if (edit.exitCode === 0) return { ok: true, contentWritten: false, openedByUs: true }
    if (/already opened/i.test(edit.stderr)) {
      return { ok: true, contentWritten: false, openedByUs: false }
    }
    if (entry.status !== 'A' && entry.status !== 'R') {
      return {
        ok: false,
        reason: firstStderrLine(edit.stderr) ?? `p4 edit failed (exit ${edit.exitCode})`,
      }
    }
    const existed = existsSync(entry.local)
    const written = await this._writeApplyContent(entry.local, content)
    if (!written.ok) return written
    const add = await this._p4.exec(['add', entry.local])
    if (add.exitCode === 0) return { ok: true, contentWritten: true, openedByUs: true }
    if (/already opened/i.test(add.stderr)) {
      return { ok: true, contentWritten: true, openedByUs: false }
    }
    if (!existed) {
      await unlink(entry.local).catch(() => undefined)
    }
    return {
      ok: false,
      reason: firstStderrLine(add.stderr) ?? `p4 add failed (exit ${add.exitCode})`,
    }
  }

  /** Un-open files while keeping their workspace content (`p4 revert -k`).
   *  Used after an unshelve that must not land in a changelist. A failed
   *  revert is a safe degradation (file stays open, content intact) and comes
   *  back with the first non-empty stderr line as the reason. */
  private async _unopenFilesKeepContent(
    depotFiles: readonly string[],
  ): Promise<{ depotFile: string; reason: string }[]> {
    const batch = await this._p4.exec(['revert', '-k', ...depotFiles])
    if (batch.exitCode === 0) return []
    const keptOpen: { depotFile: string; reason: string }[] = []
    for (const depotFile of depotFiles) {
      const res = await this._p4.exec(['revert', '-k', depotFile])
      if (res.exitCode !== 0) {
        const reason = firstStderrLine(res.stderr) ?? `p4 revert -k failed (exit ${res.exitCode})`
        keptOpen.push({ depotFile, reason })
      }
    }
    return keptOpen
  }

  /** Force-apply a COMMITTED change's files: `p4 unshelve` only works on
   *  pending shelves, so approved-and-committed reviews take this path —
   *  print each file's content as of the change (`@=<change>`) and write it
   *  over the local copy. With `intoChangelist` the files are first opened
   *  for edit (default changelist, which also clears the read-only bit);
   *  otherwise they stay un-opened and a read-only local file is chmodded
   *  writable. Files that can't be mapped / edited / printed / written land
   *  in `skipped`; `keptOpen` is always empty here (a failed edit already
   *  skips the file). */
  private async _applyCommittedChange(
    change: string,
    depotFiles: readonly string[],
    opts?: { intoChangelist?: boolean },
    refresh = true,
  ): Promise<{
    applied: string[]
    skipped: { depotFile: string; reason: string }[]
    keptOpen: { depotFile: string; reason: string }[]
  }> {
    this._suppressExternalChanges()
    const applied: string[] = []
    const skipped: { depotFile: string; reason: string }[] = []
    const localByDepot = await this._whereLocalPaths(depotFiles)
    const editFailed = new Set<string>()
    if (opts?.intoChangelist !== false) {
      const mappable = depotFiles.filter((f) => localByDepot.has(f))
      const batchEdit = mappable.length > 0 ? await this._p4.exec(['edit', ...mappable]) : undefined
      if (batchEdit && batchEdit.exitCode !== 0) {
        for (const depotFile of mappable) {
          const res = await this._p4.exec(['edit', depotFile])
          // Already-open files are fine — overwriting them is the point.
          if (res.exitCode !== 0 && !/already opened/i.test(res.stderr)) {
            editFailed.add(depotFile)
            skipped.push({
              depotFile,
              reason: firstStderrLine(res.stderr) ?? `p4 edit failed (exit ${res.exitCode})`,
            })
          }
        }
      }
    }
    for (const depotFile of depotFiles) {
      if (editFailed.has(depotFile)) continue
      const local = localByDepot.get(depotFile)
      if (!local) {
        skipped.push({ depotFile, reason: 'not mapped in the client view' })
        continue
      }
      const res = await this._p4.execBinary(['print', '-q', `${depotFile}@=${change}`], {
        noClient: true,
      })
      if (res.exitCode !== 0) {
        skipped.push({
          depotFile,
          reason: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})`,
        })
        continue
      }
      const written = await this._writeApplyContent(local, res.stdout)
      if (!written.ok) {
        skipped.push({ depotFile, reason: written.reason })
        continue
      }
      applied.push(depotFile)
    }
    if (applied.length > 0) {
      this._invalidateWorkspaceState()
      if (refresh) await this.refresh()
    }
    return { applied, skipped, keptOpen: [] }
  }

  /** Per-file unshelve retry after a batch failure. A single-file unshelve is
   *  idempotent (`-f` overwrites), so files the batch already restored report
   *  success again; only genuinely refused files land in `skipped`, with the
   *  first non-empty stderr line as the reason. */
  private async _unshelveFilesIndividually(
    change: string,
    depotFiles: readonly string[],
  ): Promise<{ applied: string[]; skipped: { depotFile: string; reason: string }[] }> {
    const applied: string[] = []
    const skipped: { depotFile: string; reason: string }[] = []
    for (const depotFile of depotFiles) {
      const res = await this._p4.exec(['unshelve', '-s', change, '-f', depotFile], {
        ...CONTENT_TRANSFER_EXEC,
      })
      if (res.exitCode === 0) {
        applied.push(depotFile)
      } else {
        const reason = firstStderrLine(res.stderr) ?? `p4 unshelve failed (exit ${res.exitCode})`
        skipped.push({ depotFile, reason })
      }
    }
    return { applied, skipped }
  }

  /** Delete a changelist's shelved files from the server (`p4 shelve -d`). */
  async deleteShelved(changelist: string): Promise<boolean> {
    if (changelist === 'default') return false
    return this._mutate('delete shelved', ['shelve', '-d', '-c', changelist])
  }

  /** Delete a single shelved file from the server (`p4 shelve -d -c <id> <depotFile>`). */
  async deleteShelvedFile(changelist: string, depotFile: string): Promise<boolean> {
    if (changelist === 'default') return false
    return this._mutate('delete shelved', ['shelve', '-d', '-c', changelist, depotFile])
  }

  // --- Sync (get revision) -------------------------------------------------

  /**
   * Run a get and report what actually landed.
   *
   * Deliberately not routed through {@link _mutate}: that returns a bare boolean,
   * and a sync's whole point is the summary — how many files updated, how many
   * were skipped because they're open, how many now need a resolve. The skeleton
   * is otherwise identical (busy label, user-cancellable, refresh either way,
   * cache invalidation on success).
   *
   * `spec` is the revision suffix p4 understands (`#head`, `#4`, `@12345`,
   * `@2026/08/01`), appended to each scope filespec. `force` is `p4 sync -f` —
   * it re-fetches files p4 thinks you already have, and overwrites writable
   * local files, so the caller must confirm first.
   *
   * Engine-agnostic by construction: this method owns everything the user sees
   * (busy label, progress lifecycle, the external-change suspension, cancel) and
   * hands the run itself to {@link _syncViaP4delta} when this session may use it,
   * else to {@link _syncViaP4}. The δ path returns undefined when it concluded
   * nothing AND wrote nothing, which is the cue to take the native path in the
   * same call — the user asked for a get, and one served slower beats one
   * refused. Both paths return the same {@link SyncRunResult}, so every caller
   * (and the whole of `runSync`'s UI) is engine-agnostic.
   */
  async sync(
    spec: string,
    options?: {
      scope?: readonly string[]
      /**
       * The typed targets `scope` was built from. The command layer always has
       * them (they are what it ran the scope gate on), and they are the only
       * trustworthy statement of the get's range: a spec list is a SPELLING
       * (`buildScopeFilespec` escapes `@#*%`), so a spec that will not parse
       * back must never be read as "no targets to check" — that is how an
       * "obey the scope" answer ends up fetching an excluded subtree.
       */
      scopeTargets?: readonly SyncScopeTarget[]
      force?: boolean
      /**
       * 强制修复的附加档：把范围内 depot 不跟踪、且未被 p4ignore 保护的本地文件从磁盘删掉。
       * 只有 δ 有这个能力，所以请求它时**绝不回退原生**——原生会静默少做一件事。
       * 必须与 `force: true` 同时出现，单独出现是调用方错误。
       */
      deleteUntracked?: boolean
      onProgress?: (progress: { done: number; file: string | undefined }) => void
      /** The command layer's record of an explicit user choice to run this get
       *  over targets the daily scope does not cover ({@link checkScopeTargets}).
       *  Only ever consulted together with an explicit `scope`. */
      overrideScope?: boolean
    },
  ): Promise<SyncRunResult> {
    const force = options?.force === true
    const deleteUntracked = options?.deleteUntracked === true
    // 删除未跟踪文件只在强制档有意义（普通 get 不会走到「修复工作区」这一步）；
    // 单独请求是调用方错误，按拒绝处理而不是悄悄忽略这个开关。
    if (deleteUntracked && !force) {
      const reason = 'deleting untracked files requires a force get'
      this._log?.(`[perforce] sync${specSuffix(spec)}: refused — ${reason}`)
      await window.showErrorMessage(
        localize('perforce.sync.scopeRefused', 'The get was not run: {0}', {
          0: this._deleteUntrackedNotRun(reason).error?.suggestion ?? reason,
        }),
      )
      return this._deleteUntrackedNotRun(reason)
    }
    // Recorded before the run starts, so the status bar can name the target from
    // the first frame — and still name it after the run ends. Last started wins:
    // the counters in SyncProgress are shared across overlapping syncs (see
    // `diskWrites`), so there is no single "the" run to match, and the get the
    // user most recently asked for is the label they are looking for.
    this._lastSyncSpec = spec
    this._suppressExternalChanges()
    // Suspend external-drift handling for the sync's whole lifecycle: its own
    // write flood would otherwise leak past the 5s window (a wide sync far
    // outlives it) and pile narrow `reconcile -n` queries onto the same
    // background concurrency slots the sync itself is using. Watcher events
    // during the suspension are counted for the status bar's disk readout and
    // dropped from the drift pipeline — the follow-up refresh and the next
    // session's reconcile scan cover them.
    this._beginExternalSuspend()
    try {
      await this._ensureScopeResolved()
      // A preview is not a contract, and nothing here adopts it: the get runs
      // over the range in force at this instant. All that survives is the
      // notice when that range is not the one the user just looked at.
      await this._noteSyncPreviewDrift(spec, options?.overrideScope === true)
      // The run's own clock, carried out on {@link SyncRunFacts} so the
      // history's duration is measured around the whole get rather than around
      // the spawn. Taken after the drift notice, whose dialog the user may sit
      // on for minutes: it is an episode BEFORE the get, not part of it.
      const startedAt = this._now()
      // The await is load-bearing: without it the finally below would release
      // the suspension the moment this function returns, before the sync settles.
      // `deltaAttempted`/`usedDelta` are what tell the history whether δ was
      // merely unavailable or was tried and handed the run back to native p4.
      let deltaAttempted = false
      let usedDelta = false
      // Per-run, threaded into both engine bodies: a client field would bill this
      // get for whatever else the shared P4Service is running (see the class).
      const calls = new SyncP4CallCounter()
      const run = await this._withBusy(localize('perforce.busy.sync', 'Syncing'), async () => {
        // 换引擎只由资格决定，强制拉取不再预先排除：普通 get 与修复是同一个请求加一个
        // `--force`，δ 读不懂的 spec（如拒绝清单点名的 `#rev`）照旧由 `_p4deltaSyncReject` 挡回原生。
        const route = this._p4deltaForGet(spec, options)
        if (route.engine !== undefined) {
          if (route.aheadOfVerdict !== undefined) {
            this._log?.(
              `[perforce] sync${specSuffix(spec)}: ${route.aheadOfVerdict}; p4delta runs it ahead of the scan verdict`,
            )
          }
          deltaAttempted = true
          const viaDelta = await this._syncViaP4delta(route.engine, spec, options, calls)
          if (viaDelta !== undefined) {
            usedDelta = true
            return viaDelta
          }
        }
        // 删除未跟踪档只存在于 δ：原生没有这个能力，交给它只会静默少做一件事。
        // 因此这里绝不回退——引擎没接这份 get 时如实拒绝。
        if (deleteUntracked) {
          const reason = route.reason ?? 'the p4delta engine is not in use for this workspace'
          const rejection = this._deleteUntrackedNotRun(reason)
          this._log?.(
            `[perforce] sync${specSuffix(spec)}: refused — ${rejection.error?.suggestion ?? reason}`,
          )
          await window.showErrorMessage(
            localize('perforce.sync.scopeRefused', 'The get was not run: {0}', {
              0: rejection.error?.suggestion ?? reason,
            }),
          )
          return rejection
        }
        const nativeRejected = this._nativeGetReject(options)
        if (nativeRejected !== undefined) {
          const rejected = this._withP4deltaDeclined(nativeRejected, spec, options, route)
          this._log?.(`[perforce] sync${specSuffix(spec)}: refused — ${rejected}`)
          await window.showErrorMessage(
            localize('perforce.sync.scopeRefused', 'The get was not run: {0}', { 0: rejected }),
          )
          return {
            ok: false,
            cancelled: false,
            notRun: true,
            summary: undefined,
            refusedFiles: [],
            refusedOverwriteFiles: [],
            // The reason rides along so callers that record the run (the sync
            // history) can show WHY nothing ran instead of a generic failure —
            // and `'other'` keeps it out of the command layer's clobber remedy,
            // whose retry would only be refused again.
            error: { kind: 'other', suggestion: rejected },
          } satisfies SyncRunResult
        }
        return await this._syncViaP4(spec, options, calls)
      })
      // Snapshot before the finally: `_endExternalSuspend` releases the samplers
      // and `_stopSyncIoProbes` zeroes the very byte totals this reads.
      return this._withSyncFacts(run, startedAt, deltaAttempted, usedDelta, calls)
    } finally {
      // Paired with the arm above `_withBusy`: if `_withBusy`'s own emit (or
      // anything in the callback) throws before the settle, the suspension must
      // not outlive the run — this finally is the single release point on every
      // path (success / cancel / throw).
      this._endExternalSuspend()
      // The same single release point for the progress bar, and the reason it
      // lives HERE rather than only in the two engine bodies: a count that
      // outlives its run is not just cosmetic — the bar keeps its 1s heartbeat
      // armed, the next run inherits this run's `startedAt` (elapsed would count
      // from the wrong origin), and every later busy operation renders THIS
      // run's count under its own label. `_clearSyncProgress` is idempotent, so
      // both bodies clearing early costs nothing.
      this._clearSyncProgress()
    }
  }

  /**
   * Attach the run's {@link SyncRunFacts}: the engine that served it, the
   * parallel-thread knob in force, and the I/O counters.
   *
   * MUST run before {@link _endExternalSuspend} — that releases the samplers and
   * calls {@link _stopSyncIoProbes}, which zeroes the byte totals; a snapshot
   * taken after it always reads "no sampler".
   *
   * A run the editor itself refused gets no facts at all: `engine: 'p4'` would
   * name a process that never started, `parallelThreads` a knob with nothing to
   * bound, and the shared I/O counters whatever an OVERLAPPING get happened to
   * move. Absent facts say the only true thing — there is nothing to report.
   *
   * `io` is present only when a sampler actually REPORTED for this run
   * ({@link _syncIoSampled}), not merely existed: a get that finishes within one
   * 1s tick has an active sampler and zero samples, and publishing that as 0 B
   * would read as "this get moved nothing". Overlapping syncs share one set of
   * counters (see {@link SyncProgress.diskWrites}), so the numbers are the sum
   * for every run in the overlap.
   *
   * `p4Calls` is the opposite: it is the run's OWN counter
   * ({@link SyncP4CallCounter}), so an overlapping get does not inflate it. Its
   * `complete` flag is false when the δ side was never confirmed final.
   */
  private _withSyncFacts(
    run: SyncRunResult,
    startedAt: number,
    deltaAttempted: boolean,
    usedDelta: boolean,
    calls: SyncP4CallCounter,
  ): SyncRunResult {
    if (run.notRun === true) return run
    return {
      ...run,
      facts: {
        engine: usedDelta ? 'p4delta' : 'p4',
        engineFallback: deltaAttempted && !usedDelta,
        parallelThreads: this._syncParallelThreads,
        startedAt,
        endedAt: this._now(),
        ...(this._syncIoSampled
          ? { io: { readBytes: this._syncIoReadBytes, writeBytes: this._syncIoWriteBytes } }
          : {}),
        diskWrites: this._syncDiskWrites,
        p4Calls: calls.snapshot(),
        ...(calls.deltaRunId !== undefined ? { deltaRunId: calls.deltaRunId } : {}),
      },
    }
  }

  /**
   * Why native p4 may not run this get, or undefined when it may.
   *
   * Two kinds of get reach here and they are bounded by different things:
   *
   * - A SCOPE-LESS get (the status-bar entry, the marker's default action). Its
   *   range IS the daily scope — there is nothing else to check, but a scope that
   *   is not `ready` means the editor does not know the range, and running would
   *   pull something the user never declared. Refused with the reason.
   * - An EXPLICIT get (`options.scope`, built from paths the caller named). Here
   *   the daily scope is a bound the command layer PUT TO THE USER before the run
   *   (`confirmScopeTargets`: obey → the narrowed filespecs, or run-as-chosen →
   *   `overrideScope`) — so what reaches the client is already the decided range,
   *   and what is left to refuse is a range p4 would execute more widely than the
   *   scope it was checked against ({@link _nativeScopeReject}) and a spec list
   *   whose RANGE this editor cannot read back at all. The check runs on
   *   `options.scopeTargets` when the caller has them: `buildScopeFilespec`
   *   escapes `@#*%`, so an escaped spelling parses back to nothing and must not
   *   be mistaken for "nothing to check".
   *   Two unreadable shapes keep their explicit meaning instead: a DEPOT spelling
   *   the caller named itself (`//...`, `//depot/x#rev` — the whole-client get,
   *   the graph's time travel, the timeline) and the per-file `#rev` list a
   *   refusal named (also depot syntax). Those are p4's own grammar, asked for on
   *   purpose; refusing them would take away the explicit whole-client get the
   *   plan keeps. Everything else fails closed.
   *
   * Per-file force specs are the one explicit shape that also skips the target
   * check: they are exact FILE targets named by a previous get's refusal, they
   * carry a `#` no local path may contain, and a depot→local mapping to validate
   * them would cost a `p4 where` round trip for a target the user just confirmed
   * one file at a time.
   */
  private _nativeGetReject(options?: {
    readonly scope?: readonly string[]
    readonly scopeTargets?: readonly SyncScopeTarget[]
    readonly force?: boolean
    readonly overrideScope?: boolean
  }): string | undefined {
    const explicitScope =
      options?.scope !== undefined && options.scope.length > 0 ? options.scope : undefined
    if (options?.overrideScope === true) return undefined
    if (explicitScope === undefined) {
      const state = this._scopeState
      if (state !== 'ready') {
        if (state === 'empty') return 'the daily scope resolves to an empty range'
        return `the daily scope is not usable (${this._scopeReason ?? state})`
      }
      // A scope-less get's range is the daily scope's includes, spelled
      // `<include>/...`. An exclusion inside one of them — the config file itself
      // is always one of those — is not expressible in that spec, and a local
      // walk cannot substitute for it (a get must also fetch files that were never
      // downloaded), so the native engine refuses instead of widening past the
      // range the scope declared.
      const base = this._readyScope()
      if (base !== undefined && scopeTargetsWithin(base, scopeTargets(base)) === undefined) {
        return 'the daily scope excludes entries inside its own range, which a native get cannot express (the p4delta engine applies them)'
      }
      return undefined
    }
    const specs = explicitScope
    // The caller's own typed targets win over the specs' own parse. Both name
    // the same range when the specs are plain, but only the targets survive the
    // ESCAPED spellings `buildScopeFilespec` produces: `con@tent` reaches p4 as
    // `con%40tent` (and a whole directory as `<dir>/...`), neither of which
    // parses back to a target — and reading that failure as "nothing to check"
    // is how "obey the daily scope" ends up fetching an excluded subtree.
    const typed = options?.scopeTargets
    if (typed !== undefined && typed.length > 0) return this._nativeScopeReject(typed)
    const targets = targetsFromSpecs(specs, this._style)
    if (targets !== undefined) return this._nativeScopeReject(targets)
    // No targets to check. Two shapes keep their explicit meaning — a depot
    // spelling the caller named itself (`//...`, `//depot/x#rev`: the graph's,
    // the timeline's and the whole-client's ranges, which the daily scope never
    // had a vote over), and the per-file `#rev` list a refusal named (also depot
    // syntax). Anything else fails CLOSED: a spec list this editor cannot read
    // back is not a range it may claim the scope covers.
    if (specs.every((spec) => spec.startsWith('//'))) {
      this._log?.(
        `[perforce] sync: ${specs.length} depot spec(s) run as named by the caller (the daily scope does not bound them)`,
      )
      return undefined
    }
    return 'the get names paths this editor cannot read back as local paths, so the workspace scope cannot vouch for the range p4 would fetch'
  }

  /**
   * A native refusal plus why δ did not run the get instead. On its own, "p4
   * cannot express this range" reads as "nothing can", when the real answer is
   * that the engine which can was not available or cannot carry this spec — and
   * that is the half the user can act on. A scope this editor cannot use is left
   * alone: that reason is the whole story, for both engines.
   */
  private _withP4deltaDeclined(
    rejected: string,
    spec: string,
    options: GetRangeOptions | undefined,
    route: P4deltaGetRoute,
  ): string {
    if (this._scopeUnusableReason() !== undefined) return rejected
    let declined = route.reason
    if (route.engine !== undefined) {
      // A verified engine was handed the get and declined it before spawning.
      const plan = this._p4deltaGetPlan(spec, options)
      if (plan.targets === undefined) declined = p4deltaCannotRunEither(plan.rejected)
    }
    return declined !== undefined ? `${rejected}; ${declined}` : rejected
  }

  /**
   * The native get: `p4 sync`.
   *
   * `onProgress` fires per output line p4 emits while the sync runs, for a live
   * progress bar. Streaming and the final summary are one source of truth: both
   * classify lines with the same {@link classifySyncLine}, so the bar can never
   * drift from the counts the user is shown at the end. On the streaming path
   * the buffered stdout never materializes (p4Service skips it — a wide sync is
   * what overflowed the old 256MB output cap), so the summary is accumulated
   * line-by-line as p4 emits it instead of re-parsed from a full string.
   *
   * No pre-flight `sync -n` count: on a wide scope the dry run walks the same
   * server comparison as the sync itself, so it can hold the user at "counting"
   * for close to a minute before the first byte moves — pure cost, no transfer.
   * The bar reports `done` plus the elapsed clock instead of a `done/total`.
   */
  private async _syncViaP4(
    spec: string,
    options:
      | {
          scope?: readonly string[]
          force?: boolean
          onProgress?: (progress: { done: number; file: string | undefined }) => void
        }
      | undefined,
    calls: SyncP4CallCounter,
  ): Promise<SyncRunResult> {
    const targets = this._syncTargets(spec, options?.scope)
    const parallel =
      this._syncParallelThreads > 0 ? [`--parallel=threads=${this._syncParallelThreads}`] : []
    const args = ['sync', ...parallel, ...(options?.force === true ? ['-f'] : []), ...targets]
    const onProgress = options?.onProgress
    // The `-f` marker is the only trace of a force-get in the log: a plain get
    // and a force that both succeed print the same counts, and p4's own command
    // line never reaches this channel. It goes on every outcome, not just the
    // summary — "was the run that just clobbered me a force-get?" is asked
    // about the refusals and the cancels at least as often as the successes.
    const forceMark = options?.force === true ? ' -f' : ''
    // When streaming, the authoritative summary is accumulated line-by-line as
    // p4 emits it — the buffered stdout never materializes (p4Service skips it
    // entirely on this path), so `parseSyncOutput` would see an empty string.
    // Non-applied outcome lines are also kept verbatim: on a non-zero exit the
    // error classifier/toast reads stdout+stderr, and stdout is empty here, so
    // these lines are the only record of what p4 said on that channel. Only the
    // non-applied outcomes are kept — applied lines are the bulk of a wide sync
    // and are counted, not stored — so the list is bounded by the run's
    // exceptional files, not its size.
    let applied = 0
    let trackedDeleted = 0
    let keptOpen = 0
    let mustResolve = 0
    let refusedModified = 0
    let refusedOverwrite = 0
    // Measured on P4D 2024.2 the "file(s) up-to-date." notice arrives on
    // stderr, but parseSyncOutput checks BOTH channels — so the streaming
    // path watches stdout for it too, keeping the same whole-run verdict
    // however a future server reports it. It is a whole-run verdict, not a
    // counted outcome, so it doesn't touch `done`.
    let sawUpToDateLine = false
    const outcomeLines: string[] = []
    // The applied lines as structured rows, kept so the success tail can subtract
    // exactly the files p4 rewrote from the drift set (see `_removeDriftForSyncRun`).
    // Only the streaming path needs a running list — the buffered path re-parses
    // stdout whole — and only on a streaming run is the line otherwise gone once
    // counted.
    const appliedRows: SyncPreviewFile[] = []
    // Lines classifySyncLine couldn't place. Logged whole and as they arrive —
    // a `--parallel` run whose output shape differs from serial would otherwise
    // leave the bar at `Syncing 0` with no trace of what p4 said, and the end
    // of a long run is too late to learn the first refusal's wording. Capped so
    // a pathological transcript can't flood the output channel.
    let unrecognizedLogged = 0
    const MAX_UNRECOGNIZED_LOGGED = 20
    const doneCount = (): number =>
      applied + keptOpen + mustResolve + refusedModified + refusedOverwrite
    const onStdoutLine = onProgress
      ? (line: string): void => {
          const kind = classifySyncLine(line)
          if (kind === undefined) {
            if (/file\(s\) up-to-date/i.test(line)) sawUpToDateLine = true
            else if (unrecognizedLogged < MAX_UNRECOGNIZED_LOGGED) {
              unrecognizedLogged++
              this._log?.(`[perforce] sync: unrecognized stdout line: ${line}`)
            }
            return
          }
          if (kind === 'applied') {
            applied++
            const row = parseSyncAppliedLine(line, this.root)
            if (row) {
              appliedRows.push(row)
              if (row.action === 'deleted') trackedDeleted++
            }
          } else {
            if (kind === 'keptOpen') keptOpen++
            else if (kind === 'mustResolve') mustResolve++
            else if (kind === 'refused') refusedModified++
            else refusedOverwrite++
            outcomeLines.push(line)
          }
          const file = syncLineFile(line)
          this._setSyncProgress(doneCount(), file)
          onProgress({ done: doneCount(), file })
        }
      : undefined
    try {
      const { value: result, cancelled } = await this._cancellable(async (signal) => {
        // Seed the bar immediately — with no pre-flight count, the first line
        // can take a while on a wide scope (and `--parallel` may hold stdout
        // longer still), and without this frame the bar sits on the bare
        // fallback label for that whole span.
        if (onStdoutLine) this._setSyncProgress(0, undefined)
        return this._p4.exec(args, {
          // Sync moves content: its runtime scales with the bytes fetched, so
          // CONTENT_TRANSFER_EXEC disarms the `commandTimeout` watchdog that
          // would otherwise kill a healthy whole-repo pull at 600s. The signal
          // from `_cancellable` is the only stop now.
          signal,
          ...CONTENT_TRANSFER_EXEC,
          // Counted on EVERY get, streaming or not: this is the one native p4
          // process the run starts, and the count is per-run (the counter is not
          // the client's). A process that never spawned (ENOENT, killed while
          // queued) fires no hook and is not counted; one that started and then
          // failed is, which is what "a call that happened" means.
          onSpawn: (pid: number) => {
            calls.countNative()
            // The I/O sampler is streaming-only: a non-streaming sync publishes
            // no progress, so there would be nothing for a sample to update.
            if (onStdoutLine) this._onSyncP4Spawn(pid)
          },
          ...(onStdoutLine ? { onStdoutLine } : {}),
        })
      })
      // Clear as soon as the p4 run settles — the count belongs to the
      // "Syncing" label, and the follow-up refresh runs under its own busy
      // label ("Refreshing"). The finally below still covers the throws
      // between here and there (classify, parse, cache invalidation).
      this._clearSyncProgress()
      if (cancelled) {
        // The user asked for this — log it, don't toast it, and still refresh so
        // the view reflects whatever landed before the abort. Whatever p4 already
        // reported as applied IS on disk matching its have revision, so those
        // drift rows are subtracted exactly as on a clean exit.
        this._log?.(`[perforce] sync${forceMark} cancelled by user`)
        // Whatever p4 already reported as applied IS on disk matching its have
        // revision, so those drift rows are subtracted exactly as on a clean
        // exit. Streaming runs collected them on the way through; a buffered run
        // re-parses the partial stdout.
        this._removeDriftForSyncRun(
          onStdoutLine ? appliedRows : parseSyncApplied(result.stdout, this.root),
          [],
          [],
        )
        await this._refreshAfterMutation()
        this._clearBehindDecorations()
        return {
          ok: false,
          cancelled: true,
          summary: undefined,
          refusedFiles: [],
          refusedOverwriteFiles: [],
          error: undefined,
        }
      }
      const summary: SyncRunSummary = onStdoutLine
        ? {
            applied,
            trackedDeleted,
            keptOpen,
            mustResolve,
            refusedModified,
            refusedOverwrite,
            // 原生 p4 不会把文件转交出去，只有 δ 的修复档会发 handoff。
            handoff: 0,
            upToDate: sawUpToDateLine || /file\(s\) up-to-date/i.test(result.stderr),
            unrecognized: false,
          }
        : parseSyncOutput(result.stdout, result.stderr)
      const refusedFiles = onStdoutLine
        ? parseSyncRefused(outcomeLines.join('\n'), this.root)
        : parseSyncRefused(result.stdout, this.root)
      const refusedOverwriteFiles = onStdoutLine
        ? parseSyncOverwriteRefused(outcomeLines.join('\n'), this.root)
        : parseSyncOverwriteRefused(result.stdout, this.root)
      const appliedFiles = onStdoutLine ? appliedRows : parseSyncApplied(result.stdout, this.root)
      // Zero counted lines on a streaming run means the bar sat at `Syncing 0`
      // the whole run; the per-line log above already captured what p4 actually
      // said, so all that's left is to say so once.
      if (onStdoutLine && doneCount() === 0 && !sawUpToDateLine && unrecognizedLogged > 0) {
        this._log?.(
          `[perforce] sync: ${unrecognizedLogged} unrecognized line(s) logged above; none counted`,
        )
      }
      // Measured on P4D 2024.2: "file(s) up-to-date." arrives on **stderr with
      // exit 0**. Checked before the exit code so the outcome is the same however
      // a given server reports it — a future non-zero variant must not read as a
      // failure, and this one must not read as "applied 0 files, something's off".
      if (
        summary.upToDate &&
        summary.applied === 0 &&
        summary.refusedModified === 0 &&
        summary.refusedOverwrite === 0
      ) {
        this._log?.(`[perforce] sync${forceMark}: already up to date`)
        return {
          ok: true,
          cancelled: false,
          summary,
          refusedFiles,
          refusedOverwriteFiles,
          error: undefined,
        }
      }
      if (result.exitCode !== 0) {
        // Streaming runs have no buffered stdout, so give the classifier the
        // outcome lines collected on the way through — a `must resolve` abort
        // would otherwise be invisible (it prints to stdout, not stderr).
        const errorInput = onStdoutLine ? { ...result, stdout: outcomeLines.join('\n') } : result
        const error = classifySyncError(errorInput)
        this._log?.(
          `[perforce] sync${forceMark} failed (${error.kind}): ${p4ErrorText(errorInput)}`,
        )
        await this._refreshAfterMutation()
        this._clearBehindDecorations()
        return {
          ok: false,
          cancelled: false,
          summary,
          refusedFiles,
          refusedOverwriteFiles,
          error,
        }
      }
      if (summary.unrecognized) {
        // Exit 0 with output we couldn't account for: never silent — the counts
        // shown to the user would otherwise read as "nothing happened".
        this._log?.(
          `[perforce] sync: output not parseable, reporting as unknown — ${result.stdout.trim().slice(0, 500)}`,
        )
      }
      // The `-f` marker is the only trace of a force-get in the summary: a
      // plain get and a force that both succeed print the same counts, so
      // without it "which operation overwrote my local copy" has no answer
      // in the log. p4's own command line never reaches this channel.
      this._log?.(
        `[perforce] sync${forceMark} ${spec}: ${summary.applied} applied, ${summary.keptOpen} kept open, ` +
          `${summary.mustResolve} need resolve, ${summary.refusedModified} refused (locally modified), ` +
          `${summary.refusedOverwrite} refused (untracked file in the way)`,
      )
      // A sync only ever REMOVES drift, never adds it: a file p4 rewrote now
      // matches its (new) have revision, so its drift row is stale; a file p4
      // refused was left on disk untouched, so its row must survive. Subtract
      // exactly the server-reported applied set — never the sync targets, which
      // include up-to-date files that still carry real drift.
      this._removeDriftForSyncRun(appliedFiles, refusedFiles, refusedOverwriteFiles)
      if (appliedFiles.length < summary.applied) {
        // A line the counter accepted but extraction couldn't place: the drift
        // row for that file is still standing, so re-ask reconcile about what's
        // left instead of guessing at the gap.
        this._log?.(
          `[perforce] sync: ${summary.applied - appliedFiles.length} applied line(s) yielded no local path; revalidating the drift rows`,
        )
        await this._revalidateDriftAfterSync()
      }
      // A sync rewrites have-revisions across the scope, so every path-keyed
      // cache entry (fstat/print/filelog) is potentially stale — full clear.
      this._invalidateWorkspaceState()
      this._clearBehindDecorations()
      await this._refreshAfterMutation()
      return {
        ok: true,
        cancelled: false,
        summary,
        refusedFiles,
        refusedOverwriteFiles,
        error: undefined,
      }
    } finally {
      // Backstop for the throws between the settle and here (classify, parse,
      // cache invalidation): the bar must never show a stale count.
      this._clearSyncProgress()
    }
  }

  /**
   * Which engine runs this get when δ is the question: δ, or why it does not
   * take the get (no reason at all when p4 simply runs it).
   *
   * A get p4 CAN run follows the scan's verdict ({@link _p4deltaEngine}), and a
   * verified engine is handed every get — its own pre-spawn checks send the ones
   * it cannot carry back to p4. The verdict does not get to turn a get ONLY δ
   * can run into one nothing runs, though. Before the first round, for the
   * whole of a session whose focus resolved to files alone (a fresh workspace
   * whose focus folders are not on disk yet hands the round no directory, so it
   * never asks δ), after a failed round and after a reconfiguration withdrew the
   * verdict, p4 used to refuse such a range while the engine sat right there.
   * So δ takes a get ahead of the verdict exactly when it is the only engine
   * that can run it: p4 cannot express the range ({@link _nativeGetReject}), or
   * the delete-untracked tier was asked for. Nothing else moves — the ladder
   * counts the run like any other, a disarmed engine takes none, and the
   * verdict stays the scan's to give.
   */
  private _p4deltaForGet(spec: string, options: GetRangeOptions | undefined): P4deltaGetRoute {
    const verified = this._p4deltaEngine()
    if (verified !== undefined) return { engine: verified }
    const engine = this._p4delta
    if (engine === undefined) return { reason: 'no p4delta engine is available to run it instead' }
    if (this._p4deltaDisarmed) {
      return {
        reason: `the p4delta engine is disabled for this session after ${this._p4deltaFailures} consecutive failures`,
      }
    }
    // δ reads the same `.p4delta-scope`: a config this editor found broken or
    // empty is no range for δ either, and p4's refusal already names it. The
    // user's scope override sets the file aside for this call (`--no-scope-file`),
    // so its state cannot veto it; `unresolved` is no verdict about the file (the
    // dialog's offer can be built before anything resolved it).
    const unusable =
      options?.overrideScope === true || this._scopeState === 'unresolved'
        ? undefined
        : this._scopeUnusableReason()
    if (unusable !== undefined) return { reason: unusable }
    const plan = this._p4deltaGetPlan(spec, options)
    if (plan.targets === undefined) return { reason: p4deltaCannotRunEither(plan.rejected) }
    if (options?.deleteUntracked === true && options.force === true) {
      return { engine, aheadOfVerdict: 'only p4delta can delete untracked files' }
    }
    // Past the plan on purpose: a depot spelling (which δ cannot carry) never
    // reaches the native check here, so its "run as named" line is not doubled.
    const nativeRejected = this._nativeGetReject(options)
    if (nativeRejected === undefined) return {}
    return { engine, aheadOfVerdict: `p4 cannot run this get (${nativeRejected})` }
  }

  /**
   * δ 的 get：一次 `p4delta --json --sync [-a] [--force]`，记录经 {@link toSyncOutcome} 归约成与原生
   * 路径相同的 {@link SyncRunResult}；普通 get 与强制修复只差 `--force`。
   *
   * 返回 undefined = 资格不允许（spawn 前判定，交给原生），或普通 get 未进 apply 就失败（唯一能
   * 证明没写盘的形态）且原生确实接得住这份范围。强制修复不论失败形态都绝不重跑：它没有 apply 阶段
   * 可观察，且可能已把文件转交给原生 p4。普通 get 未进 apply 但原生被范围挡住时也不再交回
   * undefined——那只会让调用方用范围错误盖住 δ 的真实失败，改为如实上报。
   */
  private async _syncViaP4delta(
    engine: P4deltaService,
    spec: string,
    options:
      | {
          scope?: readonly string[]
          scopeTargets?: readonly SyncScopeTarget[]
          force?: boolean
          deleteUntracked?: boolean
          onProgress?: (progress: { done: number; file: string | undefined }) => void
          overrideScope?: boolean
        }
      | undefined,
    calls: SyncP4CallCounter,
  ): Promise<SyncRunResult | undefined> {
    const force = options?.force === true
    const deleteUntracked = options?.deleteUntracked === true && force
    const override = options?.overrideScope === true
    // A requested delete-untracked tier may not fall back to native p4 — native
    // has no such capability, and taking the fallback would silently skip the
    // deletion while reporting a completed force repair. Undefined means
    // "native may run this instead"; for this tier it becomes an explicit
    // refusal carrying the same reason the log would have given.
    const decline = (reason: string): SyncRunResult | undefined => {
      if (deleteUntracked) {
        this._log?.(`[perforce] sync: p4delta cannot serve this get — ${reason}`)
        const rejection = this._deleteUntrackedNotRun(reason)
        // `runSync` treats `notRun` as "the client already said why" and stays
        // silent; this branch decides before spawning, so the saying is ours.
        // A confirmed destructive get that never ran must not just vanish.
        void window.showErrorMessage(
          localize('perforce.sync.scopeRefused', 'The get was not run: {0}', {
            0: rejection.error?.suggestion ?? reason,
          }),
        )
        return rejection
      }
      this._log?.(`[perforce] sync: p4delta skipped — ${reason}; running on p4`)
      return undefined
    }
    const plan = this._p4deltaGetPlan(spec, options)
    if (plan.targets === undefined) return decline(plan.rejected)
    const targets = plan.targets
    if (this._syncParallelThreads > 0 && this._p4deltaParallelNoted !== this._syncParallelThreads) {
      // δ spawns its own p4, so the native `--parallel` knob has nothing to
      // attach to. Say it rather than let a configured value look applied: a
      // user who set `perforce.syncParallelThreads` expects it to mean something.
      // Once per value — the setting defaults to 4, so "once per get" would be
      // the whole output channel.
      this._p4deltaParallelNoted = this._syncParallelThreads
      this._log?.(
        `[perforce] sync (p4delta): perforce.syncParallelThreads=${this._syncParallelThreads} does not apply to this engine`,
      )
    }
    const args = this._buildP4deltaSyncArgs(spec, targets, true, override, force, deleteUntracked)
    const onProgress = options?.onProgress
    // The engine emits its file records per apply batch, so the bar advances in
    // chunks instead of line by line. Same contract as the native streaming path
    // (`done` + current file), just a coarser cadence.
    let done = 0
    // Whether δ actually started. Set from the engine's spawn hook, which is the
    // only evidence: a run refused before `engine.run` (the eligibility checks
    // above) must not leave a "δ side missing" mark on an otherwise exact native
    // count — there is no δ side to be missing.
    let deltaSpawned = false
    // file 记录不进 result.records（宽范围 get 可达数百万条），在这里边收边记。
    const tally = new P4deltaSyncTally(this.root, force, P4DELTA_SYNC_ROW_CAP)
    const run = await this._cancellable((signal) => {
      // Seed the bar before anything else: the engine's own preview pass walks
      // the scope first and can run for a long time without one file record.
      this._setSyncProgress(0, undefined)
      return engine.run(args, {
        signal,
        // A get moves content: its runtime scales with the bytes fetched, so the
        // same watchdog exemption the native path takes applies here — the cancel
        // signal is the only stop.
        ...CONTENT_TRANSFER_EXEC,
        retainFileRecords: false,
        onRecord: (record) => {
          tally.push(record)
          const tick = syncProgressTick(record)
          if (tick === undefined) return
          done += 1
          this._setSyncProgress(done, tick.file)
          onProgress?.({ done, file: tick.file })
        },
        // The status bar samples this pid's process tree; the engine's own p4
        // children hang off it, so the disk/IO readout keeps working. The same
        // hook is the evidence that δ really started — see `deltaSpawned`.
        onSpawn: (pid) => {
          deltaSpawned = true
          this._onSyncP4Spawn(pid)
        },
        // The engine's stage ladder (start / scan / analyze / untracked / digest
        // / apply / done for a force repair), live off stderr — the bar names the
        // stage the run is in, which for a wide repair is most of the elapsed
        // time. `untracked` only speaks when `--delete-untracked` is on.
        onProgress: (record) => this._onSyncDeltaProgress(record),
      })
    })
    const result = run.value
    const cancelled = run.cancelled
    // Counted before the cancel/failure branches: δ really did start those p4
    // processes, so a killed or failed run keeps what it observed (as a lower
    // bound when its stream never reached a valid summary).
    calls.noteDelta({
      spawned: deltaSpawned,
      // The reference to this attempt's log, taken from the run itself rather
      // than from a "last run" field on the client (two overlapping gets would
      // cross-bill). `runId` is minted per attempt, so a cancel, a crash or a
      // fallback to native still points at the log that explains it — and a
      // fallback never invents a second δ run.
      runId: result.runId,
      ...readP4deltaCallCount(result),
    })
    // Clear as soon as the engine settles — the count belongs to the "Syncing"
    // label, and the follow-up refresh runs under its own busy label
    // ("Refreshing"). Same point on the run's timeline as the native path's
    // clear; `sync()`'s finally is the backstop for both engines.
    this._clearSyncProgress()
    if (cancelled) {
      this._log?.(`[perforce] sync (p4delta)${specSuffix(spec)} cancelled by user`)
      // Same rule as the native cancel: whatever the server reported as applied
      // IS on disk at its have revision, so those drift rows go. A killed stream
      // has no summary by construction, so the records that already arrived are
      // the only trace of it.
      //
      // 强制修复的记录没有 stage，看不出哪个文件真的被覆盖过，所以一个漂移行都不清，
      // 交给紧随的 refresh 用 have 重新对账。
      this._removeDriftForSyncRun(force ? [] : tally.applyStage, [], [])
      if (!force && !tally.applyStageComplete) await this._revalidateDriftAfterSync()
      await this._refreshAfterMutation()
      this._clearBehindDecorations()
      return {
        ok: false,
        cancelled: true,
        summary: undefined,
        refusedFiles: [],
        refusedOverwriteFiles: [],
        error: undefined,
      }
    }
    const outcome = toSyncOutcome(result, this.root, true, force, tally)
    if (outcome === undefined) {
      const failure =
        this._p4deltaAppliedRunFailure(result, summarizeRun(result), 'sync') ?? 'no conclusion'
      // 只有普通 get 且未进 apply 才可改走原生：强制修复没有这一阶段可观察，任何失败形态
      // （含 exit 2）都可能在报错前已覆盖过文件，只能如实上报，绝不自动重跑。
      const canFallBack = !force && !this._p4deltaSyncStarted(result, tally)
      // 能回退还不够，原生也得接得住这份范围：含排除项的根目标没有对应 filespec，原生跑起来
      // 必然失败。此时把 undefined 交回去，调用方只会再报一次范围错误，把 δ 的真实原因盖掉，
      // 所以改为如实上报 δ 的失败。
      const reject = canFallBack ? this._nativeGetReject(options) : undefined
      if (canFallBack && reject === undefined) {
        // Nothing was applied — the run never reached its apply phase (or never
        // started). Falling back is free: the user gets the get they asked for,
        // one engine later, and the log says why.
        this._log?.(`[perforce] sync: p4delta did not answer — ${failure}; running this get on p4`)
        return undefined
      }
      if (canFallBack) {
        // 未进 apply（一个字都没写），但仍不能换实现重跑：范围不允许。这条不是引擎的过错，
        // 不推高失败阶梯；日志说清「没写盘 + 为什么不可回退」，不假称已写。
        this._log?.(
          `[perforce] sync: p4delta did not answer — ${failure}; nothing was applied, but p4 ` +
            `cannot take this get over (${reject}); reporting the engine failure`,
        )
      } else {
        this._noteP4deltaSyncFailure(failure, result)
      }
      // The synthesized result keeps every user-facing branch of the native
      // failure path: `classifySyncError` reads the engine's own error record and
      // stderr tail, so a clobber abort still offers Collect Changes / Force Get.
      const error = classifySyncError(this._p4deltaSyncFailureResult(result, failure))
      await this._refreshAfterMutation()
      this._clearBehindDecorations()
      return {
        ok: false,
        cancelled: false,
        summary: undefined,
        refusedFiles: [],
        refusedOverwriteFiles: [],
        error,
      }
    }
    this._p4deltaFailures = 0
    const summary = outcome.summary
    if (summary.upToDate) {
      this._log?.(`[perforce] sync (p4delta)${specSuffix(spec)}: already up to date`)
      return {
        ok: true,
        cancelled: false,
        summary,
        refusedFiles: outcome.refusedFiles,
        refusedOverwriteFiles: outcome.refusedOverwriteFiles,
        error: undefined,
      }
    }
    const counts =
      `: ${summary.applied} applied, ${summary.keptOpen} kept open, ` +
      `${summary.mustResolve} need resolve, ${summary.refusedModified} refused (locally modified), ` +
      `${summary.refusedOverwrite} refused (untracked file in the way)` +
      // 只有强制修复档会记这个数，普通 get 恒为 0。
      (summary.handoff > 0 ? `, ${summary.handoff} handed to p4` : '')
    if (summary.unrecognized) {
      // A concluding summary with no record behind it is never silent: the counts
      // shown to the user would otherwise read as "nothing happened".
      this._log?.(`[perforce] sync (p4delta): output not parseable, reporting as unknown`)
    }
    this._log?.(`[perforce] sync (p4delta)${specSuffix(spec)}${counts}`)
    // Same drift bookkeeping as the native path: a get only ever REMOVES drift —
    // the files the engine reported as applied match their (new) have revision,
    // the refused ones were left untouched and keep their row.
    this._removeDriftForSyncRun(
      outcome.appliedFiles,
      outcome.refusedFiles,
      outcome.refusedOverwriteFiles,
    )
    if (!outcome.appliedFilesComplete) {
      // 行列表被上限截断：剩下的那些漂移行不能凭空作废，也不能留着冒充未改，同原生路径的复核。
      this._log?.(
        `[perforce] sync (p4delta): ${outcome.appliedFiles.length} of ${summary.applied} applied row(s) kept (cap ${P4DELTA_SYNC_ROW_CAP}); revalidating the drift rows`,
      )
      await this._revalidateDriftAfterSync()
    }
    this._invalidateWorkspaceState()
    this._clearBehindDecorations()
    await this._refreshAfterMutation()
    return {
      ok: true,
      cancelled: false,
      summary,
      refusedFiles: outcome.refusedFiles,
      refusedOverwriteFiles: outcome.refusedOverwriteFiles,
      error: undefined,
    }
  }

  /**
   * What δ would run this get over, or why it cannot carry it: every check that
   * decides before anything spawns. The run ({@link _syncViaP4delta}), its
   * preview and the routing ({@link _p4deltaForGet}) ask this one function, so an
   * engine handed a get ahead of the scan verdict never declines it afterwards.
   */
  private _p4deltaGetPlan(
    spec: string,
    options: GetRangeOptions | undefined,
  ):
    | { readonly targets: SyncScopeTarget[]; readonly rejected?: undefined }
    | { readonly targets?: undefined; readonly rejected: string } {
    const explicit = options?.scope !== undefined && options.scope.length > 0
    // An override without an explicit scope would have to mean "the daily scope
    // is wrong, get everything" — which is a widening nobody asked for. The
    // command layer always carries the user's own selection with an override.
    if (options?.overrideScope === true && !explicit && options.scopeTargets === undefined) {
      return { rejected: 'a scope override needs the explicit targets it overrides for' }
    }
    const targets = this._p4deltaGetTargets(options)
    if (targets === undefined) return { rejected: 'the scope is not expressible as local targets' }
    const rejected = this._p4deltaSyncReject(spec, targets)
    return rejected !== undefined ? { rejected } : { targets }
  }

  /**
   * Why this get cannot go to δ, or undefined when it can. A reason sends the
   * whole get to p4 (the two engines cannot split one target list), so the
   * revision spec and every target have to be shapes its command line reads:
   *
   * - `spec`: `#head`, or a changelist (`@12345`, δ's `--to`). `#4` is a
   *   PER-FILE revision and `@2026/08/01` a date — neither has a δ spelling, and
   *   the per-file force form (`''`, with the `#rev` already inside the specs) is
   *   force by definition. 强制拉取沿用同一判据：修复目标还是同一个 spec，所以只有
   *   `#head` / `@<CL>` 能交给 δ，拒绝清单点名的逐文件 `#rev` 正是它读不懂的形态；
   * - a target that is not an absolute local path (a depot spelling the caller
   *   named itself, `//...` above all). Local paths — metacharacters and all —
   *   are fine: the engine escapes at the p4 boundary, which is the whole reason
   *   its argv takes raw names.
   */
  private _p4deltaSyncReject(
    spec: string,
    targets: readonly SyncScopeTarget[],
  ): string | undefined {
    const specRejected = this._p4deltaSyncSpecReject(spec)
    if (specRejected !== undefined) return specRejected
    if (targets.length === 0) return 'no targets'
    for (const target of targets) {
      if (!isAbsoluteLocalPath(target.path, this._style)) {
        return `target ${target.path} is not an absolute local path`
      }
    }
    return undefined
  }

  /** The revision half of {@link _p4deltaSyncReject}: δ's get takes `#head` or a
   *  changelist (`@12345`), and nothing else has a spelling in its contract. */
  private _p4deltaSyncSpecReject(spec: string): string | undefined {
    if (spec !== '#head' && !P4DELTA_SYNC_CHANGELIST_SPEC.test(spec)) {
      return `revision spec ${spec === '' ? '(per-file force)' : spec} has no p4delta form`
    }
    return undefined
  }

  /**
   * What a δ get runs over: the caller's typed targets, its filespecs parsed back
   * into targets, or — for a scope-less get — the OPENED WORKSPACE as a hard upper
   * bound.
   *
   * That last one is deliberate, and is where this differs from the native path:
   * the native engine needs the scope's own include list as its filespecs
   * ({@link _syncScopes}), while δ reads the same `.p4delta-scope` this editor
   * parsed and intersects on its side. Handing it a list computed from an older
   * reading of the config would silently substitute one range for another.
   *
   * `undefined` means "no targets this engine can carry": a depot spelling, an
   * escaped spec list with no raw targets behind it, or an empty list.
   */
  private _p4deltaGetTargets(options?: {
    scope?: readonly string[]
    scopeTargets?: readonly SyncScopeTarget[]
  }): SyncScopeTarget[] | undefined {
    const named = options?.scopeTargets
    if (named !== undefined && named.length > 0) {
      return named.every((target) => isAbsoluteLocalPath(target.path, this._style))
        ? [...named]
        : undefined
    }
    if (options?.scope !== undefined && options.scope.length > 0) {
      return targetsFromSpecs(options.scope, this._style)
    }
    return [{ path: this._workspaceRoot, isDirectory: true }]
  }

  /**
   * δ's argv for a get: the contract switches every δ call carries, the mode, the
   * target changelist when there is one, `-a` for a real get (without it the run
   * is a preview), then this operation's targets, one argv per target.
   *
   * `--force` 只在用户确认过的强制修复档出现；`--delete-untracked` 只随它出现
   * （δ 的 clap 契约也要求两者同现）。
   *
   * The paths are raw local paths, never p4-escaped specs — the engine escapes at
   * the boundary. `--no-scope-file` is the explicit scope override and travels
   * only when the user chose it.
   */
  private _buildP4deltaSyncArgs(
    spec: string,
    targets: readonly SyncScopeTarget[],
    apply: boolean,
    overrideScope = false,
    force = false,
    deleteUntracked = false,
  ): string[] {
    return [
      '--json',
      '--client-root',
      this.root,
      '--sync',
      ...(force ? ['--force'] : []),
      ...(force && deleteUntracked ? ['--delete-untracked'] : []),
      ...(spec === '#head' ? [] : ['--to', spec.slice(1)]),
      ...(apply ? ['-a'] : []),
      ...(overrideScope ? ['--no-scope-file'] : []),
      ...p4deltaTargetArgs(targets),
    ]
  }

  /**
   * Whether a δ PLAIN get got as far as applying. Its phase table is
   * `start → preview → filter → apply → done`, and the apply phase is announced
   * immediately BEFORE the first write — so this is the evidence that decides
   * whether a failed run may be re-served on p4 ("wrote nothing") or must be
   * reported as-is ("may have landed part of the transfer").
   *
   * 强制修复档不问这个问题：它的流里没有任何能证明「没写盘」的标记（没有 apply 记录或
   * apply 阶段），问了只会得到「一个字都没写」——那正是唯一绝不能给出的答案。
   */
  private _p4deltaSyncStarted(result: P4deltaRunResult, tally: P4deltaSyncTally): boolean {
    if (tally.sawApplyRecord) return true
    return result.progress.some((r) => r['phase'] === 'apply')
  }

  /**
   * A failed δ get in {@link P4ExecResult}'s shape, so the native error
   * classifier and its user-facing branches read it unchanged. The engine's own
   * `error` record is the machine-readable reason; its stderr tail is the human
   * one (a `can't clobber writable file` abort arrives exactly there). */
  private _p4deltaSyncFailureResult(result: P4deltaRunResult, failure: string): P4ExecResult {
    const errorRecord = [...result.records].reverse().find((r) => r['kind'] === 'error')
    const message = errorRecord?.['message']
    const detail = lastNonEmptyLine(result.log)
    return {
      stdout: '',
      stderr: [`p4delta: ${failure}`, typeof message === 'string' ? message : undefined, detail]
        .filter((line): line is string => line !== undefined)
        .join('\n'),
      exitCode: result.code === 0 ? 1 : result.code,
    }
  }

  /**
   * Record a δ get that failed AFTER applying as an engine failure. Only this
   * shape counts: a failure the caller transparently re-ran on p4 is not
   * evidence that the engine cannot work here, and counting it would disarm an
   * engine the user never saw misbehave. At the cap the whole session's δ
   * traffic falls back to p4 until a reconfiguration (same ladder as the scans',
   * shared by every δ path).
   */
  private _noteP4deltaSyncFailure(failure: string, result: P4deltaRunResult): void {
    this._p4deltaFailures += 1
    if (this._p4deltaFailures >= P4DELTA_MAX_CONSECUTIVE_FAILURES) this._p4deltaDisarmed = true
    const detail = lastNonEmptyLine(result.log)
    this._log?.(
      `[perforce] sync: p4delta did not conclude — ${failure}` +
        (detail !== undefined ? `; ${detail}` : '') +
        '; not retried on p4 (the run may already have applied part of the transfer)' +
        (this._p4deltaDisarmed
          ? ` (engine disabled for this session after ${this._p4deltaFailures} consecutive failures; gets, writes, narrow queries and scans stay on p4 until the engine is reconfigured)`
          : ` (${this._p4deltaFailures}/${P4DELTA_MAX_CONSECUTIVE_FAILURES})`),
    )
  }

  /** Sync a specific set of local paths to `spec` (defaults to `#head`). Used by
   *  the Explorer's per-file/folder "get latest revision". */
  async syncFiles(
    paths: readonly string[],
    spec = '#head',
    options?: { force?: boolean },
  ): Promise<SyncRunResult> {
    if (paths.length === 0) {
      return {
        ok: false,
        cancelled: false,
        summary: undefined,
        refusedFiles: [],
        refusedOverwriteFiles: [],
        error: undefined,
      }
    }
    return this.sync(spec, {
      scope: paths,
      ...(options?.force !== undefined ? { force: options.force } : {}),
    })
  }

  /**
   * Dry-run `p4 sync -n`: what *would* a sync bring in.
   *
   * Goes through `execTagged` (`-ztag`) rather than `execRecords`: measured on
   * P4D 2024.2, `-Mj sync -n` collapses to `{"data":...}` blobs in **both** the
   * has-updates and the up-to-date case, so `execRecords` would pay for a
   * guaranteed-useless `-Mj` spawn before falling back every single time.
   *
   * Runs at **background** priority — the scope-wide server comparison must never
   * take the slot a user's click is waiting on. `limit` becomes `-m <n>`, which
   * bounds how many records come back — but **not** how much of the client view
   * the server walks. Pass `timeoutMs` for any caller that must not hold a gate
   * slot for the full command budget.
   *
   * A δ session answers this from {@link _p4deltaPreviewSync} when it can, so the
   * preview and the get it previews agree on which files are behind.
   */
  async previewSync(
    scope?: readonly string[],
    spec = '#head',
    limit?: number,
    options?: { timeoutMs?: number; scopeTargets?: readonly SyncScopeTarget[] },
  ): Promise<{
    ok: boolean
    files: SyncPreviewFile[]
    total: number | undefined
    upToDate: boolean
  }> {
    // `-m` has no δ spelling, so a bounded preview stays native by construction.
    // The scope is resolved on demand (a preview can be the first thing a fresh
    // session or a test asks): the range check below is only meaningful with a
    // scope behind it, and refusing is what happens when there is none.
    await this._ensureScopeResolved()
    // The get's own range, so the preview is routed and refused by the very rules
    // the get it previews will be.
    const range = {
      ...(scope !== undefined && scope.length > 0 ? { scope } : {}),
      ...(options?.scopeTargets !== undefined ? { scopeTargets: options.scopeTargets } : {}),
    }
    const route = limit === undefined ? this._p4deltaForGet(spec, range) : undefined
    if (route?.engine !== undefined) {
      if (route.aheadOfVerdict !== undefined) {
        this._log?.(
          `[perforce] sync -n${specSuffix(spec)}: ${route.aheadOfVerdict}; p4delta answers it ahead of the scan verdict`,
        )
      }
      const viaDelta = await this._p4deltaPreviewSync(route.engine, spec, {
        ...range,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
      if (viaDelta !== undefined) {
        if (viaDelta.ok) this._recordSyncPreview(spec)
        return viaDelta
      }
    }
    // The native preview answers over the same range the get would, and is
    // refused by the same rule: a `<dir>/...` filespec that cannot express the
    // scope's exclusions would list files the get is not going to fetch — a
    // preview that lies about the range is worse than no preview. The
    // scope-less form is checked against the same implicit range the get uses.
    const rejected = this._nativeGetReject(range)
    if (rejected !== undefined) {
      this._log?.(`[perforce] sync -n: refused — ${rejected}`)
      return { ok: false, files: [], total: undefined, upToDate: false }
    }
    const targets = this._syncTargets(spec, scope)
    const limitArgs = limit !== undefined && limit > 0 ? ['-m', String(limit)] : []
    const res = await this._p4.execTagged(
      ['sync', '-n', ...limitArgs, ...targets],
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    )
    // `-ztag` drops the plain refusal lines an `allwrite noclobber` client emits
    // for locally-modified files, and those files ARE behind — folding them back
    // in is what stops a single-file preview (no structured records at all) from
    // reporting "up to date" while the revision chip shows `↓`.
    const refused = parseSyncRefused(res.result.stdout, this.root)
    // Measured: "up-to-date" arrives on **stderr with exit 0** and no records, so
    // it has to be tested before the exit code — not only in a failure branch.
    // Refusals outrank it: a multi-filespec run can report one scope up to date
    // while refusing files in another, and answering "up to date" there would
    // hide exactly the files the user needs to act on.
    if (refused.length === 0 && classifySyncError(res.result).kind === 'upToDate') {
      this._recordSyncPreview(spec)
      return { ok: true, files: [], total: undefined, upToDate: true }
    }
    if (res.result.exitCode !== 0) {
      this._log?.(`[perforce] sync -n failed: ${p4ErrorText(res.result)}`)
      return { ok: false, files: [], total: undefined, upToDate: false }
    }
    const files = [...parseSyncPreview(res.records, this.root), ...refused]
    // `total` stays record-derived on purpose: measured, `totalFileCount` already
    // counts the refusal lines, so adding them again would double-count on a wide
    // scope. Where the server omits it, the caller falls back to `files.length`,
    // which now includes them.
    const total = parseSyncPreviewTotal(res.records)
    this._recordSyncPreview(spec)
    return { ok: true, files, total, upToDate: files.length === 0 }
  }

  /**
   * Remember what a concluded preview was about, for the ONE thing the record is
   * worth: {@link _noteSyncPreviewDrift}. A preview that never concluded
   * (refused, failed) records nothing — there is no list the user looked at.
   */
  private _recordSyncPreview(spec: string): void {
    this._syncPreview = { spec, scopeIdentity: this._scopeIdentity }
  }

  /**
   * Tell the user when the range moved between a `previewSync` and the get it
   * previewed — the get runs over the config in force NOW either way, and this is
   * the only part of the old "frozen plan" idea worth keeping.
   *
   * Three things keep it honest:
   * - it is consumed by the first get that follows (one preview, one get), and
   *   never blocks, delays or refuses anything;
   * - the identity is the scope's own normalized range ({@link scopeIdentity}),
   *   so the reconcile NOISE — which no get reads — cannot trigger it, and
   *   neither can a comment-only config edit;
   * - a get after a different revision (or an unconcluded preview) matches
   *   nothing: the preview was not about this run, so there is nothing to point
   *   at, and the record is dropped silently.
   *
   * A get that will not run at all is left to its own refusal message rather than
   * being announced as "running under the current config".
   */
  private async _noteSyncPreviewDrift(spec: string, overrideScope: boolean): Promise<void> {
    const preview = this._syncPreview
    this._syncPreview = undefined
    if (preview === undefined || preview.spec !== spec) return
    if (preview.scopeIdentity === this._scopeIdentity) return
    if (!overrideScope && this._scopeState !== 'ready') return
    this._log?.(
      `[perforce] sync${specSuffix(spec)}: the previewed range moved ` +
        `(${preview.scopeIdentity} → ${this._scopeIdentity}); running under the current config`,
    )
    await window.showInformationMessage(
      localize(
        'perforce.sync.previewConfigMoved',
        'The workspace scope changed after the preview — this get runs under the config in force now.',
      ),
    )
  }

  /**
   * The δ dry run (`--sync` without `-a`): what a get would bring in, in the
   * shape the native `p4 sync -n` reader already produces.
   *
   * Read-only, so ANY failure — no summary, a mode mismatch, a spawn failure —
   * returns undefined and the native preview answers instead: nothing on disk or
   * server can have changed, which is exactly what makes a same-call fallback
   * safe here (unlike the write path's, where `-a` may already have landed).
   *
   * The preview is a HINT, not a contract: it runs over the same targets the get
   * will (the get re-derives them from the same caller-supplied scope), and the
   * config may move in between. That is not a correctness problem — both sides
   * read the current file — but it is why this returns no token for the get to
   * adopt: there is nothing to freeze.
   */
  private async _p4deltaPreviewSync(
    engine: P4deltaService,
    spec: string,
    options?: {
      scope?: readonly string[]
      scopeTargets?: readonly SyncScopeTarget[]
      timeoutMs?: number
    },
  ): Promise<
    | { ok: boolean; files: SyncPreviewFile[]; total: number | undefined; upToDate: boolean }
    | undefined
  > {
    const plan = this._p4deltaGetPlan(spec, options)
    if (plan.targets === undefined) {
      this._log?.(`[perforce] sync -n: p4delta skipped — ${plan.rejected}; running on p4`)
      return undefined
    }
    const targets = plan.targets
    const result = await engine.run(this._buildP4deltaSyncArgs(spec, targets, false), {
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    // No `result.log` replay: the diagnostics streamed to the P4delta channel
    // while the preview ran (see `P4deltaService`).
    const outcome = result.sawNonJsonStdout ? undefined : toSyncOutcome(result, this.root, false)
    if (outcome === undefined) {
      this._log?.(`[perforce] sync -n: p4delta did not answer (exit ${result.code}); running on p4`)
      return undefined
    }
    // Refused files fold in exactly as they do on the native path: they ARE
    // behind and carry uncollected work, so a preview that dropped them would
    // report "up to date" over a scope the revision chip shows as behind.
    const files = [...outcome.appliedFiles, ...outcome.refusedFiles]
    return { ok: true, files, total: files.length, upToDate: outcome.upToDate }
  }

  /** Append the revision `spec` to each target filespec, falling back to the
   *  configured sync scope when the caller gives none. Local paths are passed
   *  through verbatim (p4 accepts them); directories must already carry `/...`. */
  private _syncTargets(spec: string, scope?: readonly string[]): string[] {
    const base = scope !== undefined && scope.length > 0 ? scope : this._syncScopes
    return base.map((target) => `${target}${spec}`)
  }

  // --- Opened-by-others awareness ------------------------------------------

  /** Apply `perforce.openedByOthers.*`. Turning auto-check off clears what's
   *  shown: stale ✎ markers are worse than none, since nothing will
   *  refresh them. */
  setOpenedByOthersOptions(options: { autoCheck: boolean; intervalMs: number }): void {
    this._openedByOthersAutoCheck = options.autoCheck
    this._openedByOthersIntervalMs = Math.max(OPENED_BY_OTHERS_MIN_INTERVAL_MS, options.intervalMs)
    if (!options.autoCheck) {
      this._openedByOthersCount = undefined
      this._openedByOthersCapped = false
      if (this._othersDecorations.size > 0) {
        this._othersDecorations.clear()
        this._publishSupplementaryDecorations()
      }
      this._emitChange()
    }
  }

  /**
   * Ask who has what open: `p4 opened -a` over the sync scope, filtered to other
   * clients, published as grey ✎ markers.
   *
   * No cheap gate in front: `opened` reads the
   * server's *open table* rather than walking the client view, so its cost
   * scales with how many files are open anywhere, not with workspace size — a
   * 450k-file workspace doesn't make it slower, and there is no changes-table
   * signal that would tell us "someone opened something" anyway. What stays
   * unbounded is the reply on a busy shared server, so the probe always carries
   * `-m` (cap + 1) plus a tight timeout: a failed or timed-out probe keeps the
   * previous result, because it is not evidence that nobody has anything open.
   * The cap is judged on the RAW reply — `-a` includes this client's own
   * files, so judging on the filtered set would read a self-saturated probe
   * as "nobody has anything open" (a saturated reply keeps the previous
   * markers too, same as a failure).
   *
   * Local paths come from `p4 where` on the depot paths — NEVER from
   * translating the records' `clientFile`. Under `-a` that field is the *other*
   * client's client-syntax path (`//otherclient/...`), and translating it with
   * this client's root manufactures a local path that doesn't exist — the same
   * mistranslation as the old "edit renders as whole-file delete" bug.
   */
  async runOpenedByOthersScan(): Promise<{ others: number; capped: boolean; ok: boolean }> {
    // The scan has NO range of its own: it asks about `_syncScopes`, and an
    // empty list is not "nothing in range" to p4 — `p4 opened -a` with no
    // filespec asks about the WHOLE DEPOT. A blocked scope is the same trap from
    // the other side (its fallback is the client root, which is not the range
    // anyone declared). Neither may be read as "no scope constraints": the
    // markers are a claim about a range, so with no trustworthy range there is
    // nothing to claim — and no spawn.
    const unusable = this._openedByOthersScopeRefusal()
    if (unusable !== undefined) {
      this._log?.(`[perforce] opened-by-others: skipped — ${unusable}`)
      return this._previousOpenedByOthersResult()
    }
    const probe = OPENED_BY_OTHERS_MAX_DECORATIONS + 1
    const res = await this._p4.execRecords(
      ['opened', '-a', '-m', String(probe), ...this._syncScopes],
      { timeoutMs: OPENED_BY_OTHERS_TIMEOUT_MS },
    )
    if (res.result.exitCode !== 0) {
      // Degrade visibly in the log only: a failed or timed-out probe is not
      // evidence that nobody has anything open, so the previous count and
      // markers stay exactly as they are.
      this._log?.(`[perforce] opened-by-others scan failed: ${p4ErrorText(res.result)}`)
      return this._previousOpenedByOthersResult()
    }
    // Deliberately parsed WITHOUT this.root: under `-a`, `clientFile` is the
    // other client's client-syntax path, and the clientRoot translation would
    // fake a local path that doesn't exist.
    const others = filterOpenedByOthers(parseOpened(res.records), this._clientName)
    // The cap must be judged on the RAW reply, not on `others`: `opened -a`
    // includes this client's own files, so a user with >300 of their own open
    // can saturate the probe with records that all filter out — reading that
    // as "nobody has anything open" is exactly the silent-zero trap. A reply
    // at the probe size is "the open table is bigger than the cap", no matter
    // whose files happened to come first. (Measured: `opened -a` has no
    // `totalFileCount`, so the raw record count is all there is to judge by.)
    const capped = res.records.length >= probe
    const count = capped ? OPENED_BY_OTHERS_MAX_DECORATIONS : others.length
    if (capped) {
      // Never silent, and never clearing: truncation is NOT evidence that
      // nobody has anything open, so the previous markers stay put (same
      // semantics as a failed scan) and the log says why.
      this._openedByOthersCount = count
      this._openedByOthersCapped = true
      this._log?.(
        `[perforce] opened-by-others: the -m ${probe} probe saturated; ` +
          `showing the count only, keeping the previous markers`,
      )
      this._log?.(`[perforce] opened-by-others: ${count}+ file(s)`)
      this._emitChange()
      return { others: count, capped: true, ok: true }
    }
    let localByDepot: Map<string, string> | undefined
    if (others.length > 0) {
      const where = await this._whereLocalPathsResult(others.map((f) => f.depotFile))
      if (!where.ok) {
        // The lookup itself failed, so we don't know which files to mark: keep the
        // previous result rather than publish a fresh count next to markers that
        // no longer agree with it. Note this is NOT the same as an empty result —
        // on a real shared server most files opened by others live on branches
        // outside this client's view, so zero local paths is the normal case, and
        // treating it as a failure would keep the count blank forever.
        this._log?.('[perforce] opened-by-others where lookup failed; keeping the previous result')
        return this._previousOpenedByOthersResult()
      }
      localByDepot = where.paths
    }
    this._openedByOthersCount = count
    this._openedByOthersCapped = false
    this._othersDecorations.clear()
    if (localByDepot) {
      for (const file of others) {
        const local = localByDepot.get(file.depotFile)
        // No local path means the file isn't in this client's view — there is no
        // Explorer row to decorate (the count already includes it).
        if (!local) continue
        const client = file.openedByClient ?? ''
        const owner = file.openedByUser ? `${file.openedByUser}@${client}` : client
        this._othersDecorations.set(scopeKey(local), {
          resourceUri: local,
          description: localize('perforce.deco.occupied', '✎'),
          tooltip: localize(
            'perforce.deco.occupied.tooltip',
            'In use by others — {0} has this file open',
            {
              0: owner,
            },
          ),
        })
      }
    }
    this._publishSupplementaryDecorations()
    this._emitChange()
    this._log?.(`[perforce] opened-by-others: ${count} file(s)`)
    return { others: count, capped: false, ok: true }
  }

  /** The previous scan's result — what both failure paths report, since a
   *  failed probe changes nothing. */
  private _previousOpenedByOthersResult(): { others: number; capped: boolean; ok: boolean } {
    return { others: this._openedByOthersCount ?? 0, capped: this._openedByOthersCapped, ok: false }
  }

  /**
   * Why the opened-by-others probe has no range to ask about, or undefined when
   * it has one. The probe's filespecs ARE the daily sync scope, so the same two
   * states that make a scope unusable for every other operation make it
   * unusable here — with one extra edge this command owns: an EMPTY scope means
   * an empty filespec list, and p4 reads a bare `opened -a` as the whole depot.
   * Never reported as "nobody has anything open" (that is the silent-zero trap
   * the count's `undefined` state exists for) — the scan simply does not run.
   */
  private _openedByOthersScopeRefusal(): string | undefined {
    const unusable = this._scopeUnusableReason()
    if (unusable !== undefined) return unusable
    if (this._syncScopes.length === 0) return 'the daily scope has no sync range to probe'
    return undefined
  }

  /**
   * Run an opened-by-others scan in the background if one is due, and never
   * block a caller.
   *
   * Five guards: auto-check on, no scan in flight, the interval floor elapsed,
   * client connected, and a range the probe may ask about (see
   * {@link _openedByOthersScopeRefusal} — the check is repeated here so a
   * blocked or empty scope spawns nothing at all, and again inside the scan
   * itself, because the scope can go bad while a scheduled run waits its turn).
   */
  scheduleOpenedByOthers(): void {
    if (!this._openedByOthersAutoCheck) return
    if (this._backgroundOpenedByOthers) return
    if (this._connection !== 'connected') return
    if (this._openedByOthersScopeRefusal() !== undefined) return
    const now = this._now()
    if (now - this._lastOpenedByOthersAt < this._openedByOthersIntervalMs) return
    this._lastOpenedByOthersAt = now
    const run = (async () => {
      // Cross a macrotask first: chaining alone would still land inside the
      // caller's awaited window, so the spinner would cover a scan the user
      // never asked to wait for.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 0)
        timer.unref?.()
      })
      if (this._disposed) return
      await this.runOpenedByOthersScan()
    })()
      // Mandatory, not defensive: an unhandled rejection from a floating promise
      // takes down the whole extension host.
      .catch((err: unknown) => {
        this._log?.(`[perforce] background opened-by-others scan failed: ${String(err)}`)
      })
      .finally(() => {
        if (this._backgroundOpenedByOthers === run) this._backgroundOpenedByOthers = undefined
      })
    this._backgroundOpenedByOthers = run
  }

  /** Await any in-flight opened-by-others scan (tests; also lets callers settle). */
  async whenOpenedByOthersSettled(): Promise<void> {
    await this._backgroundOpenedByOthers
  }

  // --- Background reconcile scan -------------------------------------------

  /** Apply `perforce.reconcileScan.*`. */
  setReconcileScanOptions(options: { maxBatchDurationMs: number }): void {
    this._reconcileScanMaxBatchMs = Math.max(
      RECONCILE_SCAN_MIN_BATCH_MS,
      options.maxBatchDurationMs,
    )
  }

  /**
   * The scan's verdict is about a question — the scope, its exclusions, and the
   * engine that answered it — and when any of those moves, an in-flight round is
   * answering a question nobody is asking any more. Abort it (completed
   * checkpoints survive, but a moved fingerprint orphans them), clear the armed
   * flag, and re-arm.
   *
   * The abort is load-bearing, not tidiness: a round allowed to run to the end
   * would do so AFTER its verdict was retracted — and since the retraction
   * ({@link setP4delta}, the scope appliers) is what got us here, nothing would
   * write a verdict back. The once-per-session scan ({@link _reconcileScanArmed})
   * would never run again, and the session would keep the retracted answer, which
   * is exactly the "engine is configured but gets, writes and narrow queries run
   * native all session" state. Aborting also stops the round from writing
   * old-question answers under the new fingerprint's keys.
   *
   * Uses the pinned per-scan source ({@link _reconcileScanCancelSource}), NOT
   * {@link cancelBusy}: a configuration change is not a user cancel, and must not
   * abort an in-flight submit or other cancellable work. This mirrors the
   * targeted abort {@link _goOffline} performs.
   *
   * The re-arm while the aborted round is still settling is deferred to that
   * round's settle: `scheduleReconcileScan`'s singleton guard swallows an
   * immediate schedule by design, and the settle re-arms because this left the
   * armed flag false (see the `finally` in {@link scheduleReconcileScan}). The
   * immediate `scheduleReconcileScan()` here covers the no-round-in-flight case.
   *
   * A round that has not yet registered its cancel source (still in the
   * refresh-scope / discovery / busy-queue window) cannot be aborted and runs to
   * the end — correctly, on the new state, since it reads the engine and builds
   * its checkpoint keys after this returns. The settle's re-arm then adds one
   * round that normally replays the checkpoint the first one just wrote: extra
   * work in a rare window, never a wrong session.
   *
   * A client that never armed its scan this session (the constructor's own
   * {@link setP4delta}, the initial configuration apply, tests driving
   * {@link runReconcileScan} directly) is left alone — the refresh tail remains
   * the only arming point for the first scan, which is what keeps the scan
   * options (batch ceiling) applied before it starts.
   */
  private _restartReconcileScan(reason: string): void {
    if (!this._reconcileScanArmed && !this._backgroundReconcileScan) return
    this._reconcileScanCancelSource?.abort()
    this._reconcileScanArmed = false
    this._log?.(`[perforce] reconcile-scan: ${reason}`)
    this.scheduleReconcileScan()
  }

  /**
   * The reconcile scope (or its exclusions) changed: the checkpoint fingerprint
   * moved, so the round is answering a question nobody asked any more — and,
   * since it computes each directory's checkpoint key lazily, letting it finish
   * would write old-scope answers under NEW-fingerprint keys and burn tens of
   * minutes on directories the new scope may not even contain.
   */
  private _resetReconcileScanForScopeChange(): void {
    this._restartReconcileScan('scope changed; resetting for the new scope')
  }

  /**
   * Arm the once-per-session background reconcile scan. Called from the refresh
   * tail like the other background scans, but unlike them it does not re-arm
   * while armed: the scan checkpoints every completed directory, so a finished
   * scan (or a user-cancelled one, whose checkpoints survive) has nothing left
   * to do until the next session. Re-arming happens only when the armed flag is
   * cleared — by going offline ({@link _goOffline}) so the un-scanned
   * directories are picked up on reconnect, by a reconcile-scope / exclusion
   * change ({@link _resetReconcileScanForScopeChange}) so the new scope
   * re-preheats, or by an engine (re)configuration ({@link setP4delta}) so a
   * newly delivered binary gets the round that proves it; in the in-flight case
   * the reset ({@link _restartReconcileScan}) aborts and disarms, and the
   * settling round's `finally` below re-arms. An external file change notably
   * does NOT re-arm: it is answered by a narrow per-file query instead
   * ({@link _flushExternalChanges}), because re-walking a directory to learn
   * what a handful of paths already reported is the cost that design exists to
   * avoid.
   */
  scheduleReconcileScan(): void {
    if (this._reconcileScanArmed) return
    if (this._backgroundReconcileScan) return
    if (this._connection !== 'connected') return
    this._reconcileScanArmed = true
    const run = (async () => {
      // Cross a macrotask first: chaining alone would still land inside the
      // caller's awaited window, so the spinner would cover a scan the user
      // never asked to wait for.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 0)
        timer.unref?.()
      })
      if (this._disposed) return
      await this.runReconcileScan()
    })()
      // Mandatory, not defensive: an unhandled rejection from a floating promise
      // takes down the whole extension host.
      .catch((err: unknown) => {
        this._log?.(`[perforce] background reconcile scan failed: ${String(err)}`)
      })
      .finally(() => {
        if (this._backgroundReconcileScan === run) this._backgroundReconcileScan = undefined
        // This round's view predates the external changes that landed while it
        // was in flight, so it may have re-written a checkpoint the flush had
        // just invalidated. Redo the invalidation now that nothing is writing —
        // and only the invalidation: the flush's narrow query already published
        // this session's tints, so another round would buy nothing. Paths the
        // flush folded into a checkpoint are already correct (the merge bumped
        // the key's generation, refusing the round's stale write), so they are
        // skipped — re-invalidating them would only throw the corrected
        // checkpoint away and re-introduce a full re-walk next session.
        // Both sets are snapshotted before either is cleared: reading a live
        // reference here once made the skip a no-op (the clear below emptied it
        // before the loop asked), which silently restored the destructive
        // behaviour this branch exists to prevent.
        const patched = new Set(this._externalPatchedPaths)
        const stale = [...this._externalReinvalidatePaths]
        this._externalReinvalidatePaths.clear()
        this._externalPatchedPaths.clear()
        for (const path of stale) {
          if (!patched.has(path)) this._invalidateReconcileScanFor(path)
        }
        if (this._externalReinvalidateAll) {
          this._cache.invalidateNamespace(P4CacheNs.reconcileScan)
          this._externalReinvalidateAll = false
        }
        // A scope change or an engine reconfiguration during the round disarmed
        // it ({@link _restartReconcileScan}, from
        // {@link _resetReconcileScanForScopeChange} / {@link setP4delta}); that
        // is the signal to re-arm for the new question. Runs AFTER the
        // invalidation replay above so
        // the new round reads the checkpoints the replay just invalidated, and
        // after the singleton was cleared so the schedule is not swallowed. A
        // user cancel and a normal completion keep armed set (no re-arm); going
        // offline disarms too, but the connection guard in scheduleReconcileScan
        // swallows the re-arm until the refresh after reconnect re-arms it.
        if (!this._disposed && !this._reconcileScanArmed) {
          this.scheduleReconcileScan()
        }
      })
    this._backgroundReconcileScan = run
  }

  /** Await any in-flight reconcile scan (tests; also lets callers settle). */
  async whenReconcileScanSettled(): Promise<void> {
    await this._backgroundReconcileScan
  }

  /** Await the narrow query of an in-flight external-change flush (tests; the
   *  flush is not part of {@link whenReconcileScanSettled} — that is the whole
   *  point of the change that replaced the rescan with a per-file query). */
  async whenExternalFlushSettled(): Promise<void> {
    await this._externalFlushInFlight
  }

  // --- External-change watcher ----------------------------------------------

  /**
   * Arm the working-tree watcher that keeps the reconcile-scan checkpoints
   * honest about external drift. It serves the *folder tint* channel only — the
   * file-level RC badge is the renderer's job, and `ScmWorkingTreeHintService`
   * already drops and re-asks a changed file's cache entry off its own file
   * watcher, so nothing here needs to.
   *
   * The watcher is the RPC-backed `workspace.createFileSystemWatcher` (same shape
   * as git's {@code RepositoryWatcher}), anchored at
   * {@link PerforceClientOptions.watchRoot} — the open folder, NOT {@link root};
   * that choice is what keeps the watch inside the workbench's out-of-process,
   * `files.watcherExclude`-pruned plan instead of an unfiltered in-main recursive
   * `fs.watch` (rationale on the option). No watchRoot (tests, a client built
   * before the folder is known) means no watch. A failure to create it (e.g. the
   * workspace is unmounted) degrades to a log line — external changes are then
   * only caught by the next session's checkpoint-expiry rescan.
   */
  private _startExternalWatcher(): void {
    if (!this._createFileSystemWatcher) return
    const base = this._watchRoot
    if (base === undefined) return
    let watcher: FileSystemWatcher
    try {
      watcher = this._createFileSystemWatcher(new RelativePattern(base, '**/*'))
    } catch (err) {
      this._log?.(`[perforce] working-tree watcher unavailable: ${String(err)}`)
      return
    }
    this._workingTreeWatcher = watcher
    this._watcherSubscriptions.push(
      watcher.onDidCreate((uri) => this._onExternalFileEvent(uri.fsPath)),
      watcher.onDidChange((uri) => this._onExternalFileEvent(uri.fsPath)),
      watcher.onDidDelete((uri) => this._onExternalFileEvent(uri.fsPath)),
    )
  }

  /**
   * One external file event. Cheap guards first (disposed / offline / the
   * plugin's own mutation aftermath / excluded / out of scope), then the path is
   * queued into the debounced pending set — invalidation and the narrow query
   * happen once per burst in {@link _flushExternalChanges}, never per event.
   */
  private _onExternalFileEvent(path: string): void {
    if (this._disposed) return
    if (this._connection !== 'connected') return
    if (!path) return
    if (this._externalSuspendCount > 0) {
      // The sync's own write flood. Count it (the bar's liveness signal — p4
      // stdout goes quiet for minutes under `--parallel`), then drop it
      // outright: never the pending set, never a narrow query. Counting sits
      // before the scope guard because its semantics are "the workspace is
      // being written", not "there is in-scope drift".
      this._syncDroppedEvents++
      this._bumpSyncDiskWrites()
      return
    }
    if (this._now() < this._suppressExternalUntil) return
    if (!this._mayAffectScope(path)) return
    const now = this._now()
    if (
      now - this._externalLastEventAt >= EXTERNAL_CHANGE_QUIET_MS ||
      (this._externalStreamPaths <= MAX_EXTERNAL_NARROW_PATHS &&
        now - this._externalBudgetStartedAt >= EXTERNAL_CHANGE_BUDGET_WINDOW_MS)
    ) {
      this._externalStreamPaths = 0
      this._externalBudgetStartedAt = now
    }
    this._externalLastEventAt = now
    if (this._externalChangePending.has(path)) return
    if (this._externalChangePending.size <= MAX_EXTERNAL_NARROW_PATHS) {
      this._externalChangePending.add(path)
    } else {
      this._externalChangeOverflow = true
    }
    this._scheduleExternalInvalidation()
  }

  /** 在飞查询结束后才消费下一批，避免把持续事件流灌进并发门的等待队列。 */
  private _scheduleExternalInvalidation(): void {
    if (
      this._disposed ||
      this._connection !== 'connected' ||
      this._externalSuspendCount > 0 ||
      this._externalFlushInFlight !== undefined ||
      this._externalChangeTimer !== undefined
    )
      return
    this._externalChangeTimer = setTimeout(() => {
      this._externalChangeTimer = undefined
      // The catch is mandatory, not defensive: this promise is floating (only
      // tests await it), and an unhandled rejection takes down the whole
      // extension host — the same rule scheduleReconcileScan follows.
      const flush = this._flushExternalChanges()
        .catch((err: unknown) => {
          this._log?.(`[perforce] external-change flush failed: ${String(err)}`)
        })
        .finally(() => {
          if (this._externalFlushInFlight === flush) this._externalFlushInFlight = undefined
          if (this._externalChangePending.size > 0) this._scheduleExternalInvalidation()
        })
      this._externalFlushInFlight = flush
    }, this._externalChangeDebounceMs)
    this._externalChangeTimer.unref?.()
  }

  /**
   * Drain the pending external paths and answer them with a NARROW query: one
   * `reconcile -n -a -e -d <specs for those paths>` (via
   * {@link _queryWorkingTreeRows}), whose drift is published straight to the
   * renderer. The watcher's signal is per-path, so the response is per-path —
   * answering a save with the scan's recursive `<dir>/...` walk over the whole
   * workspace would spend minutes of a 450k-file workspace to learn what a
   * handful of paths already told us.
   *
   * What that spec is depends on what the path IS on disk ({@link _pathKind}):
   * a file answers to its bare path, but a directory — and any path that is gone,
   * whose kind cannot be known — answers only to its subtree form
   * ({@link _querySpecsFor}). Reading "the path is gone" as "a deleted file" is
   * what made a deleted directory invisible: p4 expands a bare spec from the
   * filesystem, so a path that is not there names no file, `reconcile -n` answers
   * "no file(s) to reconcile" (exit 0, measured), and that clean verdict was
   * patched into the covering checkpoint for the next 24h.
   *
   * The answer is then merged INTO the covering checkpoints rather than dropping
   * them ({@link _patchReconcileScanCheckpoints}) — dropping one is destructive
   * to disk, and with a root-level scope every file in the workspace covers the
   * single root checkpoint, so invalidating on save cost the next session a full
   * re-walk. Two cases cannot be merged and still invalidate: a batch over
   * {@link MAX_EXTERNAL_NARROW_PATHS} (no query, so no state), and a path whose
   * specs could not be built at all (an excluded subtree that cannot be carved
   * around), which has no defensible answer to record.
   *
   * A mutation that opened its suppression window *after* these paths were
   * queued gets one debounce tick of grace, then the flush proceeds anyway
   * instead of dropping the batch. Both halves matter: the queued paths are
   * genuine external drift the mutation's narrow invalidation would not cover,
   * so dropping them would strand a stale checkpoint until the next session;
   * and flushing after exactly one deferral is what makes this terminate
   * regardless of the clock (the injected test clock does not advance with the
   * timer, and a long `sync` would otherwise defer for its whole duration). The
   * mutation's *own* writes are never in this queue — they are dropped at
   * {@link _onExternalFileEvent} while the window is open.
   */
  private async _flushExternalChanges(): Promise<void> {
    // Disposed / offline: drop the queue outright. Offline is safe to drop
    // because _goOffline already disarmed the scan, so reconnecting re-walks
    // everything these paths would have invalidated.
    if (this._disposed || this._connection !== 'connected') {
      this._externalChangePending.clear()
      this._externalFlushDeferred = false
      return
    }
    // A sync-lifecycle suspension is armed: keep the queue (only pre-sync paths
    // can be in it — the suspension drops new events at the watcher entry) and
    // let the release re-arm the timer. Never reschedule here, or a long sync
    // would run a narrow query per debounce tick — exactly the flood this
    // suspension exists to stop.
    if (this._externalSuspendCount > 0) return
    if (
      this._now() < this._suppressExternalUntil &&
      !this._externalFlushDeferred &&
      this._externalChangePending.size > 0
    ) {
      this._externalFlushDeferred = true
      this._scheduleExternalInvalidation()
      return
    }
    this._externalFlushDeferred = false
    const paths = [...this._externalChangePending]
    this._externalChangePending.clear()
    if (paths.length === 0) return

    const overflow = this._externalChangeOverflow
    this._externalChangeOverflow = false
    const wasOverBudget = this._externalStreamPaths > MAX_EXTERNAL_NARROW_PATHS
    this._externalStreamPaths = Math.min(
      MAX_EXTERNAL_NARROW_PATHS + 1,
      this._externalStreamPaths + paths.length,
    )
    if (this._externalStreamPaths > MAX_EXTERNAL_NARROW_PATHS) {
      if (overflow) {
        // 队列已经丢弃具体路径，不能只失效保留下来的前缀，更不能宣称剩余路径干净。
        this._cache.invalidateNamespace(P4CacheNs.reconcileScan)
        if (this._backgroundReconcileScan !== undefined) this._externalReinvalidateAll = true
      } else {
        this._invalidateAndLatch(paths)
      }
      if (!wasOverBudget) {
        this._log?.(
          `[perforce] external changes exceed the ${MAX_EXTERNAL_NARROW_PATHS}-path stream budget; checkpoints invalidated, narrow queries paused until ${EXTERNAL_CHANGE_QUIET_MS}ms quiet`,
        )
      }
      return
    }

    // Every path is classified once, and the classification decides its spec:
    // a file answers to its bare path, a directory or a vanished path to its
    // subtree form. `gone` sends BOTH specs (see _narrowQuerySpecsFor) so the
    // batch covers "a file was deleted" and "a directory was deleted" at once; a
    // directory whose excluded subtrees cannot be carved around has no
    // defensible spec, so it invalidates instead of being queried — under δ that
    // last case cannot arise (the engine applies the exclusions itself and the
    // spec is never carved, see _narrowQuerySpecsFor).
    const queryPaths: string[] = []
    const subtreeSpecs = new Map<string, readonly string[]>()
    const unanswerable: string[] = []
    for (const path of paths) {
      const kind = await this._pathKind(path)
      const specs = await this._narrowQuerySpecsFor(path, kind)
      if (specs === undefined) {
        unanswerable.push(path)
        continue
      }
      queryPaths.push(path)
      if (kind !== 'file') subtreeSpecs.set(scopeKey(path), specs)
    }
    if (this._disposed || this._connection !== 'connected') return
    if (unanswerable.length > 0) {
      this._log?.(
        `[perforce] ${unanswerable.length} external path(s) have no usable filespec (excluded subtree that could not be carved); their checkpoints are invalidated instead`,
      )
      this._invalidateAndLatch(unanswerable)
    }
    if (queryPaths.length === 0) return
    this._log?.(
      `[perforce] external flush: ${paths.length} path(s) → ${queryPaths.length} queried (${subtreeSpecs.size} as subtrees), ${unanswerable.length} invalidated`,
    )
    // Latched before the query, not after the patch: the whole span from here to
    // the write is a window in which an in-flight round can install a checkpoint
    // built from a pre-change read, and a patch cannot fence a checkpoint that
    // does not exist yet.
    this._latchForInFlightScan(queryPaths)

    // Already filtered by _queryWorkingTreeRows (opened files, out-of-scope and
    // excluded paths).
    let covered: readonly string[]
    let rows: readonly ReconcileFile[]
    try {
      ;({ covered, rows } = await this._queryWorkingTreeRows(queryPaths, subtreeSpecs))
    } catch (err) {
      // The paths' state is unknown, and treating unknown as clean would write a
      // lie into the checkpoint that nothing later corrects.
      this._invalidateAndLatch(queryPaths)
      this._log?.(`[perforce] external-change narrow query failed: ${String(err)}`)
      return
    }
    if (this._disposed || this._connection !== 'connected') return

    // `covered` — not `queryPaths` — is the authoritative set here: the query drops
    // opened and out-of-scope paths before spawning, and calling those clean would
    // record a claim the query never made.
    this._applyDriftFromWatcher(covered, rows)
    // The answer covers every examined path — drift for the ones present, clean
    // for the ones absent — so the checkpoints can be corrected in place instead
    // of thrown away.
    const patched = await this._patchReconcileScanCheckpoints(
      covered,
      new Map(
        rows
          .filter((r) => r.clientFile !== undefined)
          .map((r) => [scopeKey(r.clientFile!), r] as const),
      ),
      [...subtreeSpecs.keys()],
    )
    for (const path of patched) this._externalPatchedPaths.add(path)
    if (this._disposed || this._connection !== 'connected') return
  }

  /** Drop the checkpoints covering `paths`, and latch for a settle-time replay. */
  private _invalidateAndLatch(paths: readonly string[]): void {
    for (const path of paths) {
      this._externalPatchedPaths.delete(path)
      this._invalidateReconcileScanFor(path)
    }
    this._latchForInFlightScan(paths)
  }

  /**
   * Remember `paths` for a re-invalidation once an in-flight scan round settles.
   * Needed even when the flush patched successfully: a patch only bumps the key
   * generation for checkpoints that ALREADY EXIST, and a round in flight has not
   * written its own yet. Its write is a read that predates the change, so
   * without this the round would install a checkpoint that says "clean" for a
   * path this flush just proved dirty — and nothing would correct it until the
   * freshness ceiling expired a day later.
   */
  private _latchForInFlightScan(paths: readonly string[]): void {
    if (this._backgroundReconcileScan === undefined) return
    for (const path of paths) this._externalReinvalidatePaths.add(path)
  }

  /** Mark the start of a plugin-initiated disk mutation so the watcher ignores
   *  the workspace writes it causes (they are the mutation's own effect, already
   *  covered by {@link _invalidateAfterMutation} + the post-mutation refresh —
   *  the watcher must not pile a second round on top). */
  private _suppressExternalChanges(ms: number = SELF_MUTATION_SUPPRESS_MS): void {
    this._suppressExternalUntil = this._now() + ms
  }

  /** Arm the sync-lifecycle suspension of external-drift handling. Nested calls
   *  stack (see {@link _externalSuspendCount}); the disk counter resets only on
   *  the 0 → 1 transition so overlapping syncs share one count, matching how
   *  `done` / `startedAt` are already shared. */
  private _beginExternalSuspend(): void {
    if (this._externalSuspendCount === 0) {
      this._syncDiskWrites = 0
      this._syncDroppedEvents = 0
      this._syncIoReadBytes = 0
      this._syncIoWriteBytes = 0
      this._syncIoOtherBytes = 0
      this._syncIoActive = false
      this._syncIoSampled = false
      this._syncPhase = undefined
      this._syncPhaseStep = undefined
      this._syncPhaseTotal = undefined
    }
    this._externalSuspendCount++
  }

  /** Release one level of the sync-lifecycle suspension. At depth 0 the tail
   *  window is re-armed (this run's own writes reach the watcher late via RPC)
   *  and any external changes queued BEFORE the sync are re-queried. */
  private _endExternalSuspend(): void {
    if (this._externalSuspendCount > 0) this._externalSuspendCount--
    if (this._externalSuspendCount > 0) return
    if (this._disposed) return
    this._log?.(
      `[perforce] sync: released external-change suspension (${this._syncDroppedEvents} watcher event(s) dropped)`,
    )
    // Every sampler of this run belongs to the run that just ended. A probe whose
    // p4 is still alive would only keep polling; one whose p4 is gone self-exits.
    this._stopSyncIoProbes()
    this._suppressExternalChanges(SYNC_TAIL_SUPPRESS_MS)
    if (this._externalChangePending.size > 0) {
      this._scheduleExternalInvalidation()
    }
  }

  /**
   * The background reconcile scan, dispatched to whichever engine this session
   * has: δ when one is configured and the failure ladder has not disarmed it, the
   * native `reconcile -n` walk otherwise. Both engines publish into the same
   * drift set / progress / checkpoint pipeline (see {@link _runNativeReconcileScan}
   * and {@link _runP4deltaReconcileScan}), so the consumer of the scan cannot
   * tell which one ran except by how fast the answer arrived.
   *
   * The native walk is the reference implementation and is documented in full
   * on {@link _runNativeReconcileScan}; this method only computes the scope and
   * picks the engine.
   *
   * Read-only by construction, like {@link checkWorkingTree}: it never writes
   * server state, never persists anything but the scan's own checkpoint cache,
   * and never emits a change — it only feeds the Explorer folder tints.
   * Cancellable via {@link cancelBusy}; the checkpoint of every directory that
   * already completed survives a cancel. Going offline aborts it (see
   * {@link _goOffline}). Background priority throughout — the ConcurrencyGate's
   * static reserve keeps the interactive slot free.
   */
  async runReconcileScan(): Promise<void> {
    // The daily scope is re-checked on every round: one local read of the fixed
    // config path is what catches a config created/edited/removed since the last
    // round, and it costs no process at all.
    await this.refreshScope()
    const scopeState = this._scopeState
    if (scopeState !== 'ready') {
      this._log?.(
        `[perforce] reconcile-scan: the daily scope is ${scopeState}` +
          (this._scopeReason !== undefined ? ` (${this._scopeReason})` : '') +
          '; nothing scanned — an unusable scope never widens to the whole workspace',
      )
      return
    }
    // Files-only focus (a focus entry naming one file, no directory entries) sets
    // `_reconcileScopeDirs` empty while `_reconcileScopeFiles` is non-empty. Falling
    // back to `[this.root]` there would re-walk the whole depot — the exact
    // narrowing the user asked to avoid — so the root fallback only applies when
    // BOTH buckets are empty (unfocused = the whole-client default documented on
    // setReconcileScope), and the per-file phase below stands on its own.
    const rawScopeDirs =
      this._reconcileScopeDirs.length > 0
        ? [...this._reconcileScopeDirs]
        : this._reconcileScopeFiles.length > 0
          ? []
          : [this.root]
    // Discovery = daily scope ∩ focus (see {@link _isInDiscoveryScope}). The
    // intersection is computed here, once, and both engines are handed its
    // result: δ as the call's positional targets, native as the directories to
    // walk. The two must agree or the engines would answer different questions.
    //
    // The PARTS form, deliberately: an exclude inside a covered directory is the
    // round's own business (native carves that directory level by level, δ
    // intersects on its own side), and vetoing the hole would let one excluded
    // subdirectory of the focus stop the whole discovery round — the round that
    // exists to keep reporting everything else.
    const focusTargets: SyncScopeTarget[] = [
      ...rawScopeDirs.map((dir) => ({ path: dir, isDirectory: true })),
      ...this._reconcileScopeFiles.map((path) => ({ path, isDirectory: false })),
    ]
    const discovery = scopePartsWithin(this._scopeView!, focusTargets).filter(
      // The noise is pruned HERE, before either engine is handed anything: a
      // focus entry the user hid must not become this round's target (nothing
      // can then "skip" it after paying for the spawn), while a directory that
      // merely CONTAINS a noise subtree stays — its own round carves around it,
      // and vetoing it would let one hidden subfolder stop the whole discovery.
      (part) => !this._isExcluded(part.path),
    )
    const scopeDirs = discovery.filter((t) => t.isDirectory).map((t) => t.path)
    if (scopeDirs.length === 0 && this._reconcileScopeFiles.length === 0) {
      this._log?.(`[perforce] reconcile-scan: no scope dirs and no scope files; nothing to scan`)
      return
    }
    await this._withBusy(localize('perforce.busy.scan', 'Scanning workspace'), async () => {
      await this._cancellable(async (signal) => {
        this._log?.(
          `[perforce] reconcile-scan: ${scopeDirs.length} scope dir(s), ` +
            `${this._reconcileScopeFiles.length} scope file(s), ` +
            `${this._reconcileScanMaxBatchMs}ms batch ceiling`,
        )
        try {
          // δ covers the whole scope in one call, so it only applies when there
          // IS a directory scope to hand it. A files-only focus keeps the native
          // path: its directory phase is a no-op there anyway, and the per-file
          // phase is a narrow query either way.
          const engine = this._p4deltaDisarmed ? undefined : this._p4delta
          if (engine !== undefined && scopeDirs.length > 0) {
            this._reconcileScanEngine = 'p4delta'
            if (await this._runP4deltaReconcileScan(engine, scopeDirs, signal)) return
          }
          this._reconcileScanEngine = 'native'
          // The fallback walks directories with native filespecs. Its range is
          // re-derived from the CURRENT base (a δ round may have died because the
          // config moved under it), and it is the parts form like the discovery
          // above: a directory with an excluded subtree is walkable — the scan
          // carves it level by level — while a directory the scope no longer
          // covers at all drops out. An empty list is a valid answer (a
          // files-only focus has no directories to walk by construction): the
          // per-file phase below still runs.
          const native = this._nativeScanFallback(scopeDirs)
          if (native === undefined) {
            this._log?.(
              '[perforce] reconcile-scan: the daily scope is not resolved for the native fallback; leaving the drift as it was',
            )
            return
          }
          await this._runNativeReconcileScan(native, signal)
        } finally {
          this._clearScanProgress()
        }
      }, 'reconcile-scan')
    })
  }

  /** The directories a native fallback round may walk, or undefined when the
   *  scope cannot vouch for any range at all (it is no longer resolved). The
   *  intersection is the {@link scopePartsWithin} form, matching the
   *  discovery that produced the list: a directory holding an excluded subtree
   *  stays walkable (the round carves around it), and the answer may be empty —
   *  a files-only focus legitimately has no directory to walk, and the round
   *  still owes it the per-file phase. Re-resolves nothing: the base this round
   *  started under is the one its checkpoints are keyed to, and a config change
   *  during the round aborts it outright ({@link invalidateScope}). */
  private _nativeScanFallback(scopeDirs: readonly string[]): readonly string[] | undefined {
    const base = this._readyScope()
    if (base === undefined) return undefined
    return scopePartsWithin(
      base,
      scopeDirs.map((dir) => ({ path: dir, isDirectory: true })),
    )
      .filter((target) => target.isDirectory)
      .map((target) => target.path)
  }

  /**
   * The native scan: walk the reconcile scope directory by directory with
   * `reconcile -n -a -e -d` (dry-run), publishing each batch to the renderer the
   * moment it lands and checkpointing completed directories into
   * {@link P4CacheNs.reconcileScan} so the next session resumes instead of
   * rescanning. Before a directory's batch runs, cheap priors decide whether it
   * would outlast the batch ceiling anyway ({@link predictReconcileScanBatch}):
   * the elapsed ms persisted on an expired checkpoint (a measurement), or —
   * when the directory never produced a result — a local early-exit file count
   * (a coarse estimate). A predicted over-budget directory is split into its
   * subdirectories without ever spawning the doomed parent batch. A directory
   * whose batch outlasts
   * `perforce.reconcileScan.maxBatchDurationMs` AND found drift is split into
   * its direct subdirectories — each split batch is smaller, so batches
   * auto-converge to roughly the configured duration. (A slow-but-clean
   * directory is NOT split: its cost is inherent hashing, and splitting would
   * re-hash the whole subtree per child for zero new information — it
   * checkpoints clean and lets the freshness ceiling schedule the rescan.) A
   * batch that outlasts the ceiling and then FAILS (watchdog kill, dropped
   * connection) is split the same way: re-running the same doomed parent every
   * session would never converge. The split itself is checkpointed as a marker
   * (no hints), so a later session resumes at the subdirectories instead of
   * re-running the same slow parent batch; result checkpoints older than
   * {@link RECONCILE_SCAN_MAX_CHECKPOINT_AGE_MS} are rescanned rather than
   * replayed.
   *
   * Also the fallback engine: when a δ round fails to answer,
   * {@link runReconcileScan} calls straight into this with the same scope and
   * signal, so the round still produces a native answer — a broken δ costs a
   * slow scan, never a missing one.
   */
  private async _runNativeReconcileScan(
    scopeDirs: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    const queue: string[] = [...scopeDirs]
    let batches = 0
    let done = 0
    let driftFound = 0
    // `pending` counts directories this run has not finished yet (the in-flight
    // one plus the queue). `done + pending` is the run's total and never
    // shrinks — finishing a directory is `done+1`/`pending-1`, splitting one
    // grows `pending` by the subdirectory count.
    let pending = scopeDirs.length
    this._scanProgress = { done, pending, driftFound, startedAt: this._now() }
    this._emitChange()
    while (queue.length > 0) {
      // The connection guard on top of the abort check: going offline aborts
      // the scan's source (see _goOffline), but this also covers the window
      // before the abort propagates — without it, a dropped connection would
      // spawn one doomed p4 per remaining directory.
      if (this._disposed || signal.aborted || this._connection !== 'connected') return
      const dir = queue.shift()!
      // A hot config reload can exclude a directory after the queue was
      // built — enqueue-time filtering can't see it, so this is the last
      // line of defense before p4 does.
      if (this._isExcluded(dir)) {
        this._log?.(`[perforce] reconcile-scan: ${dir} excluded mid-scan; skipping`)
        done += 1
        pending -= 1
        this._setScanProgress(done, pending, undefined, driftFound)
        continue
      }
      this._setScanProgress(done, pending, dir, driftFound)
      const key = this._reconcileScanKey(dir)
      // Checkpoint probe: a directory scanned by an earlier session is served
      // from cache — published straight to the renderer, zero p4 spawns.
      const cached = await this._cache.wrap(P4CacheNs.reconcileScan, key, async () => undefined)
      // Warm prior for the budget prediction below: an expired result
      // checkpoint proves nothing about the disk any more, but its
      // measured elapsed ms is still the best cost signal for the
      // directory — keep it across the invalidation.
      let priorElapsedMs: number | undefined
      const cachedEntry = cached === undefined ? undefined : parseReconcileScanEntry(cached)
      if (cached !== undefined && cachedEntry === undefined) {
        // Unreadable or legacy-shaped checkpoint (an older build persisted
        // rendered hints, which cannot recover the row's action): drop it and
        // rescan rather than replay a shape this reader can't use.
        this._cache.invalidate(P4CacheNs.reconcileScan, key)
        this._log?.(`[perforce] reconcile-scan: ${dir} checkpoint unusable; rescanning`)
      }
      if (cachedEntry !== undefined) {
        if (cachedEntry.split) {
          // A split marker means the parent's slow batch was already split in
          // an earlier session and its own result was published back then.
          // Replaying the parent's hints here would double-publish (each
          // subdirectory checkpoint publishes its own), so the replay only
          // re-enqueues the subdirectories.
          const subdirs = await this._listSubdirs(dir)
          if (subdirs.length > 0) {
            this._log?.(
              `[perforce] reconcile-scan: ${dir} split checkpoint; resuming at ${subdirs.length} subdirectories`,
            )
            queue.push(...subdirs)
            done += 1
            pending += subdirs.length - 1
            this._setScanProgress(done, pending, undefined, driftFound)
            continue
          }
          // The directory can no longer be split (gone or unreadable): drop
          // the marker and fall through to rescan the parent rather than
          // replaying a split that can never resume.
          this._cache.invalidate(P4CacheNs.reconcileScan, key)
        } else if (this._now() - cachedEntry.completedAt <= RECONCILE_SCAN_MAX_CHECKPOINT_AGE_MS) {
          this._acceptReconcileScanEntry(dir, cachedEntry)
          driftFound += cachedEntry.files.length
          this._log?.(`[perforce] reconcile-scan: ${dir} served from checkpoint`)
          done += 1
          pending -= 1
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        } else {
          // A checkpoint past the freshness ceiling proves nothing about the
          // disk any more: drop it and fall through to rescan now, so a
          // directory whose drift changed between sessions is corrected this
          // session instead of replaying a stale "clean"/"changed" answer.
          priorElapsedMs = cachedEntry.elapsedMs
          this._cache.invalidate(P4CacheNs.reconcileScan, key)
          this._log?.(`[perforce] reconcile-scan: ${dir} checkpoint expired; rescanning`)
        }
      }
      // Budget prediction before the batch: when cheap priors say the
      // directory would outlast the ceiling, enqueue its subdirectories
      // directly instead of spawning the doomed parent batch (the
      // post-hoc slow/timeout split below stays as the backstop).
      const prediction = await this._predictReconcileScanBatch(dir, priorElapsedMs, signal)
      // Re-check after the local awaits above (file count / readdir): a
      // scope-change abort that landed during them must not write a split
      // marker under the new fingerprint from this orphaned round.
      if (this._disposed || signal.aborted) return
      if (prediction.action === 'split') {
        const subdirs = await this._listSubdirs(dir)
        if (subdirs.length > 0) {
          this._log?.(
            `[perforce] reconcile-scan: ${dir} ${this._describeReconcileScanPrediction(prediction)} ` +
              `— pre-splitting into ${subdirs.length} subdirectories, skipping the parent batch`,
          )
          queue.push(...subdirs)
          done += 1
          pending += subdirs.length - 1
          // Split marker with no hints — the parent batch never ran, so
          // nothing was published for it; the marker only resumes later
          // sessions at the subdirectories.
          await this._writeReconcileScanSplitCheckpoint(key)
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        }
        // Predicted over budget but nothing to split into (leaf or
        // unreadable) — degrade to the normal batch, like every other
        // split that finds no subdirectories.
        this._log?.(
          `[perforce] reconcile-scan: ${dir} ${this._describeReconcileScanPrediction(prediction)} ` +
            `but has no subdirectories; scanning normally`,
        )
      }
      let specs: readonly string[]
      if (this._isExcluded(dir)) {
        // Re-checked here, not just at the top of the loop: the awaits in
        // between (checkpoint probe, `_listSubdirs`, budget prediction) let
        // a config hot-reload land, and `_containsAnyExcluded` answers true
        // for a directory that just became excluded itself — carving one
        // would spawn a dry-run batch rooted inside excluded territory.
        this._log?.(`[perforce] reconcile-scan: ${dir} became excluded; skipping`)
        done += 1
        pending -= 1
        this._setScanProgress(done, pending, undefined, driftFound)
        continue
      }
      if (this._containsAnyExcluded(dir)) {
        // A directory that contains excluded subtrees can't be answered by a
        // recursive `<dir>/...` — that filespec drags the excluded subtrees
        // back into p4's traversal, which is exactly how the exclusion broke.
        // Carve it into the level's `/*` plus the clean subtrees' `/...`
        // instead. (`_isExcluded` was tested above — that is the whole-skip
        // case; this probe really means "has an excluded subtree to carve".)
        const carved = await carveReconcileFilespecs(dir, this._reconcileExcludeDirs, signal)
        if (this._disposed || signal.aborted) return
        if (carved === undefined) {
          // Carve failure has no safe fallback: `<dir>/...` would re-breach
          // the exclusion, and a checkpoint would be a lie either way — a
          // split marker pretends the scan can resume, an empty result
          // pretends the directory is clean. Leave it un-checkpointed so
          // the next session retries it.
          this._log?.(
            `[perforce] reconcile-scan: ${dir} contains excluded subtree(s) but carving failed; leaving un-checkpointed`,
          )
          done += 1
          pending -= 1
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        }
        specs = carved
      } else {
        specs = [buildScopeFilespec(dir, true)]
      }
      const started = this._now()
      const batch = await this._reconcileScanBatch(specs, {
        signal,
        // The background scan publishes a lower bound of drift found, so a
        // timed-out batch keeps whatever it already streamed (more is always
        // better); `checkWorkingTree` deliberately omits this option.
        recoverPartialOnTimeout: true,
      })
      if (this._disposed || signal.aborted) return
      const elapsed = this._now() - started
      if (batch === undefined) {
        // Failure is not "clean": the directory stays un-checkpointed so the
        // next session retries it. The single exception is a slow failure —
        // a batch that already burned the whole ceiling (watchdog kill,
        // dropped connection) would fail just as slowly next session, so it
        // is split like a slow success: the subtree is scanned piecemeal now
        // and a split checkpoint makes later sessions resume at the
        // subdirectories instead of re-running the same doomed parent batch.
        const subdirs = elapsed > this._reconcileScanMaxBatchMs ? await this._listSubdirs(dir) : []
        done += 1
        pending += subdirs.length - 1
        if (subdirs.length > 0) {
          this._log?.(
            `[perforce] reconcile-scan: ${dir} failed after ${elapsed}ms — splitting into ${subdirs.length} subdirectories`,
          )
          queue.push(...subdirs)
          await this._writeReconcileScanSplitCheckpoint(key)
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        }
        this._log?.(`[perforce] reconcile-scan: ${dir} failed; leaving un-checkpointed`)
        this._setScanProgress(done, pending, undefined, driftFound)
        continue
      }
      if (batch.partial) {
        // Keep what streamed before the kill — it is a lower bound of the
        // directory's drift — but NEVER checkpoint it: a partial result saved
        // as complete would freeze the missed paths into later sessions (the
        // exact worst case). A timeout is conclusive proof the directory is
        // too big, so split unconditionally rather than comparing against
        // `maxBatchDurationMs` — that ceiling and `commandTimeout` are
        // independent settings and either may be the larger one.
        driftFound += batch.files.length
        const entry: ReconcileScanEntry = {
          completedAt: this._now(),
          files: [...batch.files],
        }
        // A partial answer is a lower bound, so it may only ADD: replacing the
        // directory's contribution here would retract rows an earlier batch
        // legitimately found in the part this run never reached.
        for (const file of entry.files) this._upsertDriftRow(dir, file)
        const subdirs = await this._listSubdirs(dir)
        done += 1
        pending += subdirs.length - 1
        if (subdirs.length > 0) {
          this._log?.(
            `[perforce] reconcile-scan: ${dir} timed out after ${elapsed}ms — kept ${entry.files.length} drift row(s), splitting into ${subdirs.length} subdirectories`,
          )
          queue.push(...subdirs)
          // Split marker with no rows — the parent's partial rows are already
          // in the drift set, so the marker only resumes later sessions at
          // the subdirectories.
          await this._writeReconcileScanSplitCheckpoint(key)
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        }
        this._log?.(
          `[perforce] reconcile-scan: ${dir} timed out after ${elapsed}ms — kept ${entry.files.length} drift row(s), no subdirectories to split; leaving un-checkpointed`,
        )
        this._setScanProgress(done, pending, undefined, driftFound)
        continue
      }
      driftFound += batch.files.length
      const entry: ReconcileScanEntry = {
        completedAt: this._now(),
        files: [...batch.files],
        // Warm prior for the next session's budget prediction: a
        // measurement beats any size estimate, so persist it with the
        // result.
        elapsedMs: elapsed,
      }
      this._acceptReconcileScanEntry(dir, entry)
      batches++
      done += 1
      pending -= 1
      // Split only a slow batch that FOUND drift. A slow-but-clean directory
      // (a huge tree whose hashing cost is inherent, not a sign of scattered
      // drift) would be re-hashed by every child batch if split — the parent
      // already hashed the whole subtree, so splitting multiplies the total
      // work by depth for zero new information. Checkpoint it as a result
      // and let the freshness ceiling schedule the rescan instead.
      if (entry.files.length > 0 && elapsed > this._reconcileScanMaxBatchMs) {
        const subdirs = await this._listSubdirs(dir)
        if (subdirs.length > 0) {
          this._log?.(
            `[perforce] reconcile-scan: ${dir} took ${elapsed}ms — splitting into ${subdirs.length} subdirectories`,
          )
          queue.push(...subdirs)
          pending += subdirs.length
          // Checkpoint the split itself (no hints — the parent's result was
          // published just above): the subdirectory checkpoints as they land
          // are the actual resume points, and the marker makes the next
          // session enqueue the subdirectories instead of re-running the
          // same slow parent batch.
          await this._writeReconcileScanSplitCheckpoint(key)
          this._setScanProgress(done, pending, undefined, driftFound)
          continue
        }
      }
      // Checkpoint: `wrap` with a fetch that just returns the value persists
      // it (immutable namespace mirrors to disk).
      await this._cache.wrap(P4CacheNs.reconcileScan, key, async () => JSON.stringify(entry))
      this._setScanProgress(done, pending, undefined, driftFound)
    }
    // Per-file fresh verification: each scope FILE (a focus entry that names
    // one file, not a directory) is re-examined every session by a narrow
    // `reconcile -n` and NEVER checkpointed. A file entry fed to the
    // directory phase instead would become the filespec `<file>/...` — a
    // no-such-file p4 answers as clean (exit 0, empty) — and that empty
    // answer would be checkpointed forever, so the file's real drift would
    // never be re-queried (the bug this phase exists to kill). The query is
    // per-session and uncached precisely so "clean now" and "drifted now"
    // both reflect the disk at this moment.
    const { rows: scopeFileRows, completed } = await this._verifyReconcileScopeFiles(signal)
    if (!completed) return
    driftFound += scopeFileRows
    if (signal.aborted) {
      this._log?.('[perforce] reconcile-scan cancelled; checkpoints kept')
      return
    }
    // Final flush so the group settles in the same tick the scan does — see
    // _flushDriftApply.
    this._flushDriftApply()
    this._log?.(
      `[perforce] reconcile-scan complete: ${batches} batch(es), ${done} directories, ${driftFound} drift file(s)`,
    )
  }

  /**
   * Per-file fresh verification of the scope FILES (a focus entry that names
   * one file, not a directory): a narrow per-session query, never
   * checkpointed. Returns the rows it found, plus whether it ran to the end —
   * `false` means the client was disposed, the run was cancelled or the
   * connection dropped mid-way, which the caller must keep propagating as an
   * early return rather than treat as an answer.
   */
  private async _verifyReconcileScopeFiles(
    signal: AbortSignal,
  ): Promise<{ rows: number; completed: boolean }> {
    if (this._reconcileScopeFiles.length === 0) return { rows: 0, completed: true }
    if (this._disposed || signal.aborted || this._connection !== 'connected') {
      return { rows: 0, completed: false }
    }
    const existing = this._reconcileScopeFiles.filter((p) => this._scopeFileExists(p))
    if (existing.length === 0) return { rows: 0, completed: true }
    this._log?.(
      `[perforce] reconcile-scan: verifying ${existing.length} scope file(s) fresh (uncached)`,
    )
    const { covered, rows } = await this._queryWorkingTreeRows(existing)
    if (this._disposed || signal.aborted) return { rows: 0, completed: false }
    this._applyDriftFromWatcher(covered, rows)
    return { rows: rows.length, completed: true }
  }

  /**
   * The whole-scope δ scan: ONE `p4delta --json` call answers every scope
   * directory at once (that is the engine's point), and its rows then exit
   * through the same drift / progress / checkpoint pipeline the native walk
   * uses.
   *
   * Returns true when this round has an answer: a fresh whole-scope checkpoint
   * was replayed, the run concluded, or the round was cancelled. Returns false
   * when δ could not answer, and the caller re-runs the same scope natively —
   * a failed engine must never be read as "nothing drifted".
   *
   * A cancel (the user's, or the connection dropping, which aborts the same
   * source) is NOT a failure and does not count toward the fallback ladder:
   * nothing said the engine is broken, and the native re-run would only spawn
   * doomed children.
   */
  private async _runP4deltaReconcileScan(
    engine: P4deltaService,
    scopeDirs: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const started = this._now()
    this._scanProgress = {
      done: 0,
      pending: P4DELTA_SCAN_PHASE_TOTAL,
      driftFound: 0,
      // δ's ladder is 1-based (`start` is index 0 + 1); the run's own progress
      // records only arrive with its result, so `start` is what the readout
      // shows for the whole call.
      phase: 'start',
      step: 1,
      startedAt: this._now(),
    }
    this._emitChange()

    // One checkpoint for the whole scope: a fresh one IS the answer, so it is
    // replayed with zero spawns — the same "a hit is a result" semantics the
    // native path gives a scanned directory.
    const key = this._reconcileScanKey(this.root)
    const cached = await this._cache.wrap(P4CacheNs.reconcileScan, key, async () => undefined)
    if (this._disposed || signal.aborted) return true
    if (cached !== undefined) {
      const cachedEntry = parseReconcileScanEntry(cached)
      if (
        cachedEntry !== undefined &&
        cachedEntry.split !== true &&
        this._now() - cachedEntry.completedAt <= RECONCILE_SCAN_MAX_CHECKPOINT_AGE_MS
      ) {
        this._acceptWholeScopeDrift(cachedEntry.files)
        this._flushDriftApply()
        this._log?.(
          `[perforce] reconcile-scan: p4delta whole-scope checkpoint hit (${cachedEntry.files.length} drift row(s), no spawn)`,
        )
        return true
      }
      // Unusable (a shape no reader can consume) or past the freshness ceiling:
      // drop it and rescan, rather than replay an answer that proves nothing.
      this._cache.invalidate(P4CacheNs.reconcileScan, key)
      this._log?.(
        `[perforce] reconcile-scan: p4delta checkpoint ${cachedEntry === undefined ? 'unusable' : 'expired'}; rescanning`,
      )
    }

    const targets: SyncScopeTarget[] = scopeDirs.map((dir) => ({ path: dir, isDirectory: true }))
    // The round's directories travel as plain positional targets and the noise as
    // `--exclude-*`: the engine reads the same `.p4delta-scope` this editor just
    // resolved, so the exclusions (the config's own, and their interaction with
    // the boundary) are applied by the one implementation that resolved the
    // scope — and the round must not even walk the folders the user hid.
    const args = this._buildP4deltaScanArgs(targets, this._reconcileNoise)
    this._log?.(
      `[perforce] reconcile-scan: p4delta covering ${scopeDirs.length} scope dir(s) in one run`,
    )
    const result = await engine.run(args, { priority: 'background', signal })
    if (this._disposed || signal.aborted) return true
    // The human-readable report (and the engine's own warnings — including the
    // timestamp-shortcut line) streamed to the P4delta channel as it arrived;
    // replaying it here would timestamp the whole report at the END of the run.
    this._applyP4deltaProgress(result.progress)

    const failure = this._p4deltaRunFailure(result)
    if (failure !== undefined) {
      this._p4deltaFailures += 1
      if (this._p4deltaFailures >= P4DELTA_MAX_CONSECUTIVE_FAILURES) this._p4deltaDisarmed = true
      this._log?.(
        `[perforce] reconcile-scan: p4delta did not answer — ${failure}; rerunning this round on p4` +
          (this._p4deltaDisarmed
            ? ` (engine disabled for this session after ${this._p4deltaFailures} consecutive failures; scans stay on p4 until the engine is reconfigured)`
            : ` (${this._p4deltaFailures}/${P4DELTA_MAX_CONSECUTIVE_FAILURES})`),
      )
      return false
    }
    this._p4deltaFailures = 0

    const summary = summarizeRun(result)
    const files = this._dropOpenedRows(toReconcileFiles(result.records, this.root))
    const unmatched = summary?.unmatched ?? 0
    const elapsed = this._now() - started
    this._setScanProgress(
      P4DELTA_SCAN_PHASE_TOTAL,
      0,
      undefined,
      files.length,
      'done',
      P4DELTA_SCAN_PHASE_TOTAL,
    )
    const entry: ReconcileScanEntry = {
      completedAt: this._now(),
      files: [...files],
      elapsedMs: elapsed,
    }
    this._acceptWholeScopeDrift(entry.files)
    this._flushDriftApply()
    // `wrap` with a fetch that just returns the value persists it; the key was
    // just probed, so there is nothing to overwrite.
    await this._cache.wrap(P4CacheNs.reconcileScan, key, async () => JSON.stringify(entry))
    // Scope files are re-verified fresh every session and never checkpointed —
    // the same per-file rule the native path follows, `completed` included: a
    // dispose/cancel mid-way is not an answer, so the round must not report
    // itself complete (the δ part already landed; there is nothing to fall back
    // to, and the caller's `true` only means "this round did not fail").
    const { rows: scopeFileRows, completed } = await this._verifyReconcileScopeFiles(signal)
    if (!completed) {
      this._log?.('[perforce] reconcile-scan cancelled; checkpoints kept')
      return true
    }
    this._log?.(
      `[perforce] reconcile-scan complete (p4delta): ${files.length} drift file(s) in ${elapsed}ms` +
        (scopeFileRows > 0 ? `, ${scopeFileRows} scope file(s) verified` : '') +
        (unmatched > 0 ? `, ${unmatched} scope entry(ies) matched nothing` : ''),
    )
    return true
  }

  /** Build δ's argv for one scan round.
   *
   * `--json` selects the machine contract, `--client-root` saves the engine a
   * `p4 info` round-trip, and `--no-revert-groups` brings the `open`
   * classification down to line-for-line `p4 reconcile -a -e -d`.
   *
   * The scanned directories travel as plain positional targets, one argv each,
   * and the noise as `--exclude-*`: the engine intersects them with the daily
   * scope it reads from the client root itself, so the exclusions are applied by
   * the one implementation that resolved the scope instead of being re-derived
   * here. The paths are raw local names (the engine escapes at the p4 boundary).
   */
  private _buildP4deltaScanArgs(
    targets: readonly SyncScopeTarget[],
    noise: ReconcileNoiseConfig,
  ): string[] {
    return [
      '--json',
      '--client-root',
      this.root,
      '--no-revert-groups',
      ...noiseExcludeArgs(noise),
      ...p4deltaTargetArgs(targets),
    ]
  }

  /**
   * Why a δ scan run does not count as an answer, or undefined when it does.
   * {@link p4deltaContractFailure} is the whole table — the `handoff` guard
   * included, so a stream that hands files to p4 without an action reaches the
   * native re-run instead of publishing (and checkpointing) "nothing drifted".
   */
  private _p4deltaRunFailure(result: P4deltaRunResult): string | undefined {
    return p4deltaContractFailure(result, summarizeRun(result))
  }

  /**
   * Replay δ's stderr `kind:"progress"` records onto the scan readout. The
   * records arrive with the run's result (the service collects them), so this
   * is the phase ladder as it was walked, not a live feed — the phase text and
   * its messages are still what the status bar and the output channel show for
   * the round.
   *
   * `done`/`pending` keep the "done + pending is this run's total" invariant by
   * counting phases: there are no directories to count when one call covers
   * everything. The last ordinal phase (`done`) ends on the total, so the
   * readout reads as complete just before the progress clears.
   */
  private _applyP4deltaProgress(progress: readonly P4deltaRecord[]): void {
    for (const record of progress) {
      const phase = typeof record['phase'] === 'string' ? record['phase'] : undefined
      const step = typeof record['step'] === 'number' ? record['step'] : undefined
      const message = typeof record['message'] === 'string' ? record['message'] : undefined
      if (message !== undefined) {
        this._log?.(`  p4delta: ${phase ?? 'progress'} — ${message}`)
      }
      const total = typeof record['total'] === 'number' ? record['total'] : P4DELTA_SCAN_PHASE_TOTAL
      const done = phase === 'done' ? total : Math.max(0, (step ?? 1) - 1)
      this._setScanProgress(
        done,
        Math.max(0, total - done),
        undefined,
        this._scanProgress?.driftFound ?? 0,
        phase,
        step,
      )
    }
  }

  /** The checkpoint key for one scanned directory — the focus fingerprint plus
   *  the directory itself, so a focus change orphans every old entry at once
   *  (the fingerprint is part of the key prefix) instead of serving scans that
   *  answered a different scope. */
  private _reconcileScanKey(dir: string): string {
    return `${this._reconcileScanFingerprint()}:${dir}`
  }

  /** A stable fingerprint of everything a scan's checkpoints are an answer to:
   *  the daily scope's IDENTITY ({@link _scopeIdentity} — a digest of the
   *  RESOLVED range, so a config edit that moves nothing leaves it alone), the
   *  focus (the discovery range is scope ∩ focus, so a focus change answers a
   *  different question), the resolved include/exclude entries, the configured
   *  reconcile noise, and which engine the round runs on — for δ, down to the
   *  executable's identity, so a replaced build's snapshot cannot pass as the new
   *  one's answer. Hashed together, so any one of them changing orphans the whole
   *  batch at once.
   *
   *  The scope identity is what the pre-scope design could not express: an edited
   *  `.p4delta-scope` can leave the focus and even the exclude list looking
   *  identical while the range a directory was scanned under changed
   *  completely — that edit adds or removes an INCLUDE, and replaying the old
   *  checkpoint would publish rows for a range nobody asked about. The engine
   *  marker keeps the two engines from aliasing: δ answers the whole scope in one
   *  round while a native scan is per-directory — and for δ it carries the
   *  executable's path too, so an upgraded build starts from its own keys instead
   *  of replaying the snapshot of the binary it replaced. The noise belongs here for the same
   *  reason the focus does: it narrows which files the round ANSWERED for, and
   *  replayed rows from a round that walked wider folders would list files the
   *  current setting hides. */
  private _reconcileScanFingerprint(): string {
    const scopeDirs = this._reconcileScopeDirs.length > 0 ? this._reconcileScopeDirs : [this.root]
    const scopeCanonical = scopeDirs
      .map((dir) => scopeKey(dir))
      .sort()
      .join('\n')
    const base = this._scopeView
    const includeCanonical = (base?.includes ?? [])
      .map((entry) => `${entry.kind}:${localPathKey(entry.path, this._style)}`)
      .sort()
      .join('\n')
    const excludeCanonical = (base?.excludes ?? [])
      .map((entry) => `${entry.kind}:${localPathKey(entry.path, this._style)}`)
      .sort()
      .join('\n')
    const noiseCanonical = [
      ...this._reconcileNoise.dirs.map((dir) => `d:${scopeKey(dir)}`),
      ...this._reconcileNoise.files.map((file) => `f:${scopeKey(file)}`),
    ]
      .sort()
      .join('\n')
    // The engine's IDENTITY, not just its name: a δ checkpoint is one build's
    // answer, and the managed copy's upgrade IS a different executable —
    // replaying the predecessor's snapshot would hand this session a proof the
    // new build never gave. The identity is a path, not a content hash (an
    // executable overwritten in place is not noticed; the managed copy's
    // versioned directories are what make "an upgrade changes the path" true).
    // The native marker carries no path: there is no binary behind it, so a
    // non-δ session's keys stay byte-for-byte what they were.
    const engineMarker =
      this._reconcileScanEngine === 'p4delta' && this._p4delta !== undefined
        ? `${this._reconcileScanEngine}:${localPathKey(this._p4delta.exe, this._style)}`
        : this._reconcileScanEngine
    const canonical =
      `${scopeCanonical}--scope--${this._scopeIdentity}--include--${includeCanonical}` +
      `--exclude--${excludeCanonical}--noise--${noiseCanonical}--engine--${engineMarker}`
    return createHash('sha1').update(canonical).digest('hex').slice(0, 16)
  }

  /** The direct subdirectories of `dir` (for splitting an over-long batch), or
   *  [] when the directory can't be listed — a missing dir at this point is not
   *  an error, the scan just finishes at this level. */
  private async _listSubdirs(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      // Same `/`-append rule as the carve walk (`reconcileCarve.ts`): these paths
      // end up in scan filespecs, and `node:path.join` would normalize the whole
      // string — flipping the caller's spelling on Windows.
      const base = dir.replace(/[/\\]+$/, '')
      const child = (name: string): string => `${base}/${name}`
      return entries
        .filter((entry) => entry.isDirectory() && !this._isExcluded(child(entry.name)))
        .map((entry) => child(entry.name))
    } catch (err) {
      this._log?.(`[perforce] reconcile-scan: readdir ${dir} failed: ${String(err)}`)
      return []
    }
  }

  /** Budget prediction for a directory about to be batched. A warm prior
   *  (previous scan's elapsed ms, carried over an expired checkpoint) decides
   *  alone when present — a measurement supersedes any estimate; otherwise one
   *  early-exit local file count gives the cold answer (abortable mid-walk, so
   *  a cancel during the count degrades instead of leaving the spinner
   *  spinning). An unreadable directory degrades to a normal scan (the
   *  prediction is an optimization, never a gate). */
  private async _predictReconcileScanBatch(
    dir: string,
    priorElapsedMs: number | undefined,
    signal: AbortSignal,
  ): Promise<ReconcileScanPrediction> {
    if (priorElapsedMs !== undefined) {
      return predictReconcileScanBatch({ elapsedMs: priorElapsedMs }, this._reconcileScanMaxBatchMs)
    }
    const fileCount = await countLocalFilesUpTo(
      dir,
      RECONCILE_SCAN_PRESPLIT_FILE_COUNT_THRESHOLD,
      signal,
      this._reconcileExcludeDirs,
    )
    if (fileCount === undefined) return { action: 'scan' }
    return predictReconcileScanBatch({ fileCount }, this._reconcileScanMaxBatchMs)
  }

  /** Human-readable reason for a pre-split log line: which prior decided and
   *  what it observed. The file count is a lower bound — the walk stops at
   *  the threshold instead of finishing. */
  private _describeReconcileScanPrediction(prediction: ReconcileScanSplitPrediction): string {
    return prediction.reason === 'elapsedMs'
      ? `prior elapsed ${prediction.value}ms > ${this._reconcileScanMaxBatchMs}ms ceiling`
      : `local file count ≥ ${prediction.value} (stopped counting at the threshold)`
  }

  /** Persist a split marker for `key`: `files` stays empty (the parent's own
   *  result was already published, or never produced at all — a slow failure
   *  and a pre-split on budget priors both skip the parent batch without a
   *  result), so the next session resumes at the subdirectories rather than
   *  re-running the slow parent batch. */
  private async _writeReconcileScanSplitCheckpoint(key: string): Promise<void> {
    // `wrap` returns the existing value for a hit key without overwriting it and
    // `P4Cache` has no `set` — the call sites today are constructed so the key
    // is empty, but invalidating first makes this unconditionally correct.
    this._cache.invalidate(P4CacheNs.reconcileScan, key)
    await this._cache.wrap(P4CacheNs.reconcileScan, key, async () =>
      JSON.stringify({
        completedAt: this._now(),
        files: [],
        split: true,
      } satisfies ReconcileScanEntry),
    )
  }

  /**
   * Accept one scanned directory's result as that directory's authoritative drift
   * contribution.
   *
   * The merge REPLACES the directory's previous contribution rather than adding to
   * it: the batch answered `<dir>/...` recursively, so what it did not report is
   * clean, and a row an earlier partial batch of the same directory reported must
   * not survive its complete answer. That replacement — not any extra retraction
   * logic — is what makes a reverted folder go clean.
   */
  private _acceptReconcileScanEntry(dir: string, entry: ReconcileScanEntry): void {
    this._mergeDriftFromScan(dir, entry.files)
  }

  /**
   * Accept a WHOLE-SCOPE δ answer — a fresh run or a replayed snapshot. It is
   * authoritative for every row the scope covers, so it replaces the drift set
   * outright rather than merging into one directory's contribution: a δ
   * snapshot answers the scope in one shot, and merging it as if it were the
   * root's own contribution would leave rows an earlier round of the OTHER
   * engine left behind under its own ownership key (the keys are engine-
   * specific, see {@link _reconcileScanEngine}).
   */
  private _acceptWholeScopeDrift(files: readonly ReconcileFile[]): void {
    this._clearDrift()
    this._mergeDriftFromScan(this.root, files)
  }

  /** Replace `dir`'s contribution to the drift set with `files`. Also drops the
   *  watcher-owned keys inside `dir`: a directory batch that just finished is a
   *  later, wider observation than any per-file answer from before it. */
  private _mergeDriftFromScan(dir: string, files: readonly ReconcileFile[]): void {
    for (const key of this._driftByScanDir.get(dir) ?? []) this._driftFiles.delete(key)
    for (const key of [...this._driftWatchedKeys]) {
      const existing = this._driftFiles.get(key)
      const path = existing?.clientFile
      if (path !== undefined && !isUnderAny(path, [dir])) continue
      this._driftFiles.delete(key)
      this._driftWatchedKeys.delete(key)
    }
    const keys: string[] = []
    for (const file of files) {
      if (!file.clientFile) continue
      const key = scopeKey(file.clientFile)
      this._driftFiles.set(key, file)
      keys.push(key)
    }
    this._driftByScanDir.set(dir, keys)
    this._scheduleDriftApply()
  }

  /** Add one row to `dir`'s contribution without retracting anything, for a
   *  partial (timed-out) batch whose silence proves nothing. */
  private _upsertDriftRow(dir: string, file: ReconcileFile): void {
    if (!file.clientFile) return
    const key = scopeKey(file.clientFile)
    this._driftFiles.set(key, file)
    const keys = this._driftByScanDir.get(dir)
    if (keys === undefined) this._driftByScanDir.set(dir, [key])
    else if (!keys.includes(key)) this._driftByScanDir.set(dir, [...keys, key])
    this._scheduleDriftApply()
  }

  /**
   * Fold a narrow query's per-file answer into the drift set: `rows` still drift,
   * every other path in `covered` was examined and found clean.
   *
   * Per-file upsert/delete is exactly the granularity the watcher signal has, and
   * it is the half the scan cannot supply — the scan runs once per session, so
   * without this a file edited externally after the scan would stay invisible (or
   * a file cleaned up externally would stay listed) until the next session.
   */
  private _applyDriftFromWatcher(covered: readonly string[], rows: readonly ReconcileFile[]): void {
    const drifting = new Map(
      rows
        .filter((r) => r.clientFile !== undefined)
        .map((r) => [scopeKey(r.clientFile!), r] as const),
    )
    for (const path of covered) {
      const key = scopeKey(path)
      const row = drifting.get(key)
      if (row === undefined) {
        this._driftFiles.delete(key)
        this._driftWatchedKeys.delete(key)
        continue
      }
      // The row was echoed back in the caller's (opened-folder) spelling by
      // `_queryWorkingTreeRows`. `_driftFiles` feeds both the SCM group's
      // `resourceStates.resourceUri` and the mutation arguments, and the p4
      // Revert precheck matches `p4 opened <filespec>` case-sensitively — so a
      // row that lands here in the opened-folder spelling (differing from the
      // p4-reported client root only by case on Windows) shows as a raw
      // absolute path and makes directory Revert a silent no-op. Respell the
      // root segment to the client-root spelling before it lands; the hint
      // channel keeps the echo for its own renderer cache keying.
      const respelled =
        row.clientFile === undefined
          ? row
          : { ...row, clientFile: respellUnderRoot(row.clientFile, this.root) }
      this._driftFiles.set(key, respelled)
      this._driftWatchedKeys.add(key)
    }
    this._scheduleDriftApply()
  }

  /**
   * Drop the drift rows a successful mutation just resolved. `paths` are p4
   * filespecs, so a `<dir>/...` entry drops the whole subtree.
   *
   * Deliberately independent of whether the mutation's plan was complete: an
   * excluded subdirectory, a partially failed revert, a multi-select mixing files
   * and directories all leave the drift set optimistic, and the watcher's disk
   * events plus the next narrow query are the authority that corrects it. Removing
   * eagerly is still right — the row the user just acted on must leave the list
   * immediately, not after a round-trip.
   */
  private _removeDriftUnder(paths: readonly string[]): void {
    if (paths.length === 0 || this._driftFiles.size === 0) return
    const dirs: string[] = []
    const files = new Set<string>()
    for (const path of paths) {
      if (path.endsWith('/...')) dirs.push(path.slice(0, -'/...'.length))
      else files.add(scopeKey(path))
    }
    let removed = 0
    for (const [key, row] of [...this._driftFiles]) {
      const local = row.clientFile
      const hit =
        files.has(key) || (local !== undefined && dirs.length > 0 && isUnderAny(local, dirs))
      if (!hit) continue
      this._driftFiles.delete(key)
      this._driftWatchedKeys.delete(key)
      removed++
    }
    if (removed === 0) return
    // The scan-directory index would otherwise keep pointing at keys that are
    // gone; harmless for lookups but it would resurrect nothing and cost nothing
    // to leave, so only the per-directory lists that lost entries are rebuilt.
    for (const [dir, keys] of [...this._driftByScanDir]) {
      const kept = keys.filter((k) => this._driftFiles.has(k))
      if (kept.length !== keys.length) this._driftByScanDir.set(dir, kept)
    }
    this._scheduleDriftApply()
  }

  /**
   * Subtract the drift rows a successful sync just resolved. `applied` is p4's own
   * per-file record of what it rewrote — the authoritative answer to "which files
   * now match their have revision". The refused lists are differenced out because
   * an `allwrite noclobber` run prints `- updating <local>` before refusing, so the
   * verb alone is not proof the file landed.
   *
   * Joins on the local path via {@link scopeKey}: the drift set is keyed by the
   * caller-spelled local path, and `applied`/`refused` rows carry the p4-reported
   * spelling — same file, possibly different case on Windows/macOS.
   */
  private _removeDriftForSyncRun(
    applied: readonly SyncPreviewFile[],
    refused: readonly SyncPreviewFile[],
    refusedOverwrite: readonly SyncPreviewFile[],
  ): void {
    if (applied.length === 0 || this._driftFiles.size === 0) return
    const refusedKeys = new Set(
      [...refused, ...refusedOverwrite]
        .filter((r) => r.clientFile !== undefined)
        .map((r) => scopeKey(r.clientFile!)),
    )
    this._removeDriftUnder(
      applied
        .filter((r) => r.clientFile !== undefined && !refusedKeys.has(scopeKey(r.clientFile)))
        .map((r) => r.clientFile!),
    )
  }

  /**
   * Fallback for a count/extraction mismatch: when the summary counted more applied
   * lines than could be resolved to local paths, re-ask `reconcile -n` about the
   * rows still standing (the watcher flush's exact shape) rather than guess at the
   * gap. Over the narrow-query budget the defer-to-next-scan answer is the honest
   * one — a sync scope can be the whole workspace.
   */
  private async _revalidateDriftAfterSync(): Promise<void> {
    if (this._disposed || this._connection !== 'connected') return
    const candidates = [...this._driftFiles.values()]
      .map((r) => r.clientFile)
      .filter((p): p is string => p !== undefined)
    if (candidates.length === 0) return
    if (candidates.length > MAX_EXTERNAL_NARROW_PATHS) {
      this._log?.(
        `[perforce] sync: ${candidates.length} drift rows exceed the ${MAX_EXTERNAL_NARROW_PATHS}-path narrow-query budget; deferring to the next scan`,
      )
      return
    }
    try {
      const { covered, rows } = await this._queryWorkingTreeRows(candidates)
      if (this._disposed) return
      this._applyDriftFromWatcher(covered, rows)
    } catch (err) {
      this._log?.(`[perforce] sync drift revalidation failed: ${String(err)}`)
    }
  }

  /** Drop the whole drift set — the scope changed, so every row in it answers a
   *  question nobody asked. */
  private _clearDrift(): void {
    if (this._driftFiles.size === 0 && this._driftByScanDir.size === 0) return
    this._driftFiles.clear()
    this._driftByScanDir.clear()
    this._driftWatchedKeys.clear()
    this._scheduleDriftApply()
  }

  /** Coalesce drift-group assignments; see {@link DRIFT_APPLY_MIN_INTERVAL_MS} for
   *  why the window scales with the row count. */
  private _scheduleDriftApply(): void {
    if (this._driftApplyTimer !== undefined) return
    const interval = Math.min(
      DRIFT_APPLY_MAX_INTERVAL_MS,
      Math.max(DRIFT_APPLY_MIN_INTERVAL_MS, this._driftFiles.size * DRIFT_APPLY_MS_PER_ROW),
    )
    this._driftApplyTimer = setTimeout(() => {
      this._driftApplyTimer = undefined
      this._applyDriftGroup()
    }, interval)
    this._driftApplyTimer.unref?.()
  }

  /**
   * Flush a pending drift-group assignment immediately. A scan round ends with a
   * final flush so the group settles in the same tick the scan does — the scan's
   * "scanning x/y" suffix is cleared right after, and a still-pending coalesced
   * apply would otherwise leave the panel showing a stale set during the gap.
   */
  private _flushDriftApply(): void {
    if (this._driftApplyTimer !== undefined) {
      clearTimeout(this._driftApplyTimer)
      this._driftApplyTimer = undefined
    }
    this._applyDriftGroup()
  }

  /**
   * Assign the drift group's rows — the ONLY place `_reconcileGroup.resourceStates`
   * is written, and always the whole array.
   *
   * Whole-array assignment is the load-bearing part: the renderer rebuilds its
   * file and folder decorations from the new array outright, so a row that left
   * the set takes its folder tint with it, ancestors included. Patching individual
   * rows would put us back where the folder aggregate was.
   *
   * The two filters run here rather than at merge time so they re-evaluate for
   * free: collecting a file makes it `opened`, and it should move to its changelist
   * group on the next refresh without needing a rescan to forget it. They also
   * cover two cases no producer can: a checkpoint replayed in a later session must
   * not resurrect rows for files collected since the JSON was written, and an
   * active batch's p4 can still report lines inside an excluded directory (a path
   * shape the carve doesn't cover, or p4's own matching) — as can a checkpoint
   * written before the exclusion existed under the same fingerprint, since the
   * fingerprint only orphans whole batches on a config change.
   */
  private _applyDriftGroup(): void {
    if (this._disposed) return
    const rows = [...this._driftFiles.values()]
      .filter((row) => this._isDisplayableDriftRow(row))
      .sort((a, b) => (a.clientFile! < b.clientFile! ? -1 : a.clientFile! > b.clientFile! ? 1 : 0))
    const truncated = rows.length > this._reconcileLimit
    if (truncated !== this._driftTruncated) {
      this._driftTruncated = truncated
      if (truncated) {
        this._log?.(
          `[perforce] working-tree drift exceeds perforce.reconcileLimit (${rows.length} > ${this._reconcileLimit}); showing the first ${this._reconcileLimit}`,
        )
      }
    }
    const shown = truncated ? rows.slice(0, this._reconcileLimit) : rows
    this._reconcileGroup.resourceStates = shown
      .map((row) => toReconcileResourceState(row))
      .filter((s): s is SourceControlResourceState => s !== undefined)
    this._driftShown = shown.length
    this._driftTotal = rows.length
    this._updateDriftGroupLabel()
    this._updateScmCount()
  }

  /**
   * Annotate the group title with scan progress while the background walk is still
   * running, and with the truncation count when the list is capped.
   *
   * The progress suffix is not decoration: p4's drift discovery advances directory
   * by directory rather than landing as one atomic `git status`, so an unannotated
   * partial list reads as complete and the user would submit believing they had
   * seen everything.
   */
  private _updateDriftGroupLabel(): void {
    if (this._disposed) return
    const base = localize('perforce.group.reconcile', 'Changes')
    const notes: string[] = []
    const progress = this._scanProgress
    if (progress !== undefined) {
      if (progress.phase !== undefined) {
        // δ's ladder again: `done`/`pending` are phase ordinals there, so the
        // group title names the phase instead of printing numbers that read as
        // directory counts (the status bar renders the same ladder —
        // {@link scanPhaseOrdinal} keeps the two in step).
        const { step, total } = scanPhaseOrdinal(progress)
        notes.push(
          localize('perforce.group.reconcile.scanPhase', 'scanning {0} ({1}/{2})', {
            0: progress.phase,
            1: step,
            2: total,
          }),
        )
      } else {
        notes.push(
          localize('perforce.group.reconcile.scanning', 'scanning {0}/{1}', {
            0: progress.done,
            1: progress.done + progress.pending,
          }),
        )
      }
    }
    if (this._driftShown < this._driftTotal) {
      notes.push(
        localize('perforce.group.reconcile.truncated', 'showing {0} of {1}', {
          0: this._driftShown,
          1: this._driftTotal,
        }),
      )
    }
    const label = notes.length === 0 ? base : `${base} (${notes.join(', ')})`
    if (label !== this._driftLabel) {
      this._driftLabel = label
      this._reconcileGroup.label = label
    }
  }

  /**
   * SCM badge count = opened files (pending changelists) + working-tree drift
   * (uncollected local modifications), mirroring git's staged + working total.
   * `_driftTotal` is the true post-filter total (pre-truncation) so the badge
   * reports the real modification count even when the group list is capped.
   */
  private _updateScmCount(): void {
    if (this._disposed) return
    this._sc.count = this._openedCount + this._driftTotal
  }

  /**
   * Publish the opened-by-others and behind markers. The channel replaces the
   * provider's whole set, so this is the single place the producer's maps are
   * turned into the published decorations — a file both occupied and behind
   * merges into one `✎ ↓` entry.
   */
  private _publishSupplementaryDecorations(): void {
    const merged = new Map(this._behindDecorations)
    for (const [key, deco] of this._othersDecorations) {
      const behind = merged.get(key)
      if (!behind) {
        merged.set(key, deco)
        continue
      }
      const tooltip = [deco.tooltip, behind.tooltip]
        .filter((t): t is string => t !== undefined)
        .join('\n')
      merged.set(key, {
        resourceUri: deco.resourceUri,
        description: localize('perforce.deco.occupiedAndBehind', '✎ ↓'),
        ...(tooltip.length > 0 ? { tooltip } : {}),
      })
    }
    this._sc.setSupplementaryDecorations([...merged.values()])
  }

  /** Write or clear one file's behind marker from a fresh fstat; does NOT
   *  republish. Single funnel so the status-bar chip and the visible-row probe
   *  stay consistent. Returns true when the caller should republish — the set
   *  membership changed, or the marker was already present and a fresh `info`
   *  may carry a newer headRev for the tooltip. */
  private _setBehindFromInfo(localPath: string, info: FstatInfo | undefined): boolean {
    const key = scopeKey(localPath)
    const had = this._behindDecorations.has(key)
    if (info) {
      const { behind, headRev } = fstatBehind(info)
      if (behind && headRev !== undefined) {
        this._behindDecorations.set(key, {
          resourceUri: localPath,
          description: localize('perforce.deco.behind', '↓'),
          tooltip: localize('perforce.deco.behind.tooltip', 'Server has newer — head is {0}', {
            0: `#${headRev}`,
          }),
        })
      } else {
        this._behindDecorations.delete(key)
      }
    } else {
      this._behindDecorations.delete(key)
    }
    return had !== this._behindDecorations.has(key) || (had && info !== undefined)
  }

  private _clearBehindDecorations(): void {
    if (this._behindDecorations.size === 0) return
    this._behindDecorations.clear()
    this._publishSupplementaryDecorations()
  }

  // --- Resolve (Phase 3) ---------------------------------------------------

  /**
   * Auto-resolve files with the safe merge strategy (`p4 resolve -am`): accepts
   * clean automatic merges, leaves genuine conflicts open for manual handling.
   *
   * Deliberately NOT routed through {@link _mutate}: `-am` exits 0 even when some
   * files are left unresolved, so exit-code-only handling would silently swallow
   * the "partially resolved" outcome — the user clicks Resolve and gets nothing.
   * The skeleton mirrors `_mutate` (busy label, user-cancellable, cache
   * invalidation, refresh either way), but the outcome is reported from TWO
   * sources: the merge transcript text is a first signal, and the freshly
   * refreshed `opened` is authoritative — how many of the resolved paths the
   * server STILL reports unresolved after the run is what "remaining" means.
   * The text counts are the fallback when the post-resolve refresh lost the
   * connection (nothing authoritative exists then).
   */
  async resolve(paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) return false
    return this._runResolve(['resolve', '-am', ...paths], paths)
  }

  /**
   * Shared core for every `-am` entry point. Both the per-row and the whole-group
   * command must report the partial outcome; the group one is the *more* common
   * click, so leaving it on the exit-code-only path would have kept the silent
   * failure exactly where users meet it most.
   *
   * `candidates` are the rows this run was expected to resolve — the denominator
   * for "auto-merged N" and the set re-checked against the refreshed `opened`.
   */
  private async _runResolve(
    args: readonly string[],
    candidates: readonly string[],
  ): Promise<boolean> {
    this._suppressExternalChanges()
    return this._withBusy(this._busyLabel('resolve'), async () => {
      const { value: result, cancelled } = await this._cancellable((signal) =>
        this._p4.exec([...args], { signal }),
      )
      if (cancelled) {
        // The user asked for this — log it, don't toast it, and still refresh so
        // the view reflects whatever landed before the abort.
        this._log?.('[perforce] resolve cancelled by user')
        await this._refreshAfterMutation()
        return false
      }
      if (result.exitCode !== 0) {
        await notifyP4Failure('resolve', result)
        await this._refreshAfterMutation()
        return false
      }
      const text = parseResolveOutput(result.stdout)
      if (text.unrecognized) {
        // Never silent: exit 0 with output we couldn't account for means the
        // counts below would otherwise read as "nothing happened".
        this._log?.(
          `[perforce] resolve: output not parseable, reporting as unknown — ${result.stdout.trim().slice(0, 500)}`,
        )
      }
      this._invalidateAfterMutation(candidates)
      await this._refreshAfterMutation()
      // The refresh is authoritative when the connection survived; the merge
      // transcript is the fallback when it didn't (the refresh's `opened` may
      // have gone offline, clearing _unresolvedPaths).
      const authoritative = this._connection === 'connected'
      const remaining = authoritative
        ? candidates.filter((p) => this._unresolvedPaths.has(norm(p))).length
        : text.remaining
      const merged = authoritative ? candidates.length - remaining : text.merged
      if ((text.unrecognized && remaining === 0) || (merged === 0 && remaining === 0)) {
        // Exit 0 but no source accounts for any effect: the transcript
        // recognized nothing (logged above) and the server reports nothing
        // left to resolve (e.g. "no file(s) to resolve" on an already-resolved
        // row). Never silent, and never fabricate an "auto-merged N".
        await window.showInformationMessage(
          localize('perforce.resolve.completed', 'Resolve completed.'),
        )
        return true
      }
      const message =
        merged > 0 && remaining > 0
          ? localize(
              'perforce.resolve.summary',
              'Auto-merged {0}; {1} still need manual resolution.',
              {
                0: String(merged),
                1: String(remaining),
              },
            )
          : merged > 0
            ? localize('perforce.resolve.done', 'Auto-merged {0} file(s).', {
                0: String(merged),
              })
            : localize('perforce.resolve.still', '{0} file(s) still need manual resolution.', {
                0: String(remaining),
              })
      if (remaining > 0) {
        // Guide the user to what's left: open the 3-way merge editor on the
        // first file that is still unresolved.
        const BTN_RESOLVE = localize('perforce.btn.resolveNow', 'Resolve Conflicts')
        const picked = await window.showWarningMessage(message, BTN_RESOLVE)
        if (picked === BTN_RESOLVE) {
          const first = candidates.find((p) => this._unresolvedPaths.has(norm(p)))
          if (first) await commands.executeCommand('perforce.openMergeEditor', first)
        }
        return true
      }
      await window.showInformationMessage(message)
      return true
    })
  }

  /** Accept our side of each merge (`p4 resolve -ay`) — discards the incoming
   *  side, so the command layer confirms first. */
  async resolveAcceptYours(paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) return false
    return this._mutate('resolve', ['resolve', '-ay'], paths)
  }

  /** Accept the incoming side of each merge (`p4 resolve -at`) — discards our
   *  local edits, so the command layer confirms first. */
  async resolveAcceptTheirs(paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) return false
    return this._mutate('resolve', ['resolve', '-at'], paths)
  }

  /**
   * Accept the just-saved merge-editor result as "ours" (`p4 resolve -ay`):
   * the user hand-merged on disk, so saving means "take my content". Backs the
   * runtime command `perforce.acceptResolved` (the merge editor's saveCommand).
   * No confirmation — saving the merge editor IS the confirmation.
   */
  async acceptResolved(localPath: string): Promise<boolean> {
    return this._mutate('resolve', ['resolve', '-ay'], [localPath])
  }

  /**
   * Open the 3-way merge editor for an unresolved file. base = the have revision
   * content (`depotFile#haveRev`), incoming = the depot head (`depotFile#headRev`),
   * current + merged = the on-disk file — its p4 conflict markers are recognized
   * by the renderer's conflictParser, so the result pane seeds with the raw
   * conflicted content. Saving the merged result runs `perforce.acceptResolved`
   * (see MergeEditorInput.saveCommand).
   *
   * fstat is a metadata read, so it keeps the interactive tight timeout; the two
   * prints are whole-file content transfers and keep the generous command budget
   * (INTERACTIVE_CONTENT_EXEC — a 30s cap would kill a large file on a slow link).
   */
  async openMergeEditor(localPath: string, openTarget?: 'side' | 'newWindow'): Promise<void> {
    await this._withBusy(
      localize('perforce.busy.openMergeEditor', 'Opening Merge Editor'),
      async () => {
        const title = localize('perforce.command.openMergeEditor.title', 'Open Merge Editor')
        const res = await this._p4.execRecords(['fstat', localPath], INTERACTIVE_EXEC)
        if (res.result.exitCode !== 0) {
          await notifyP4Failure(title, res.result)
          return
        }
        const info = parseFstat(res.records)[0]
        if (!info) {
          // Not under depot control — there is nothing to three-way merge against.
          await window.showErrorMessage(
            localize(
              'perforce.openMergeEditor.notControlled',
              'The file is not under depot control.',
            ),
          )
          return
        }
        // `haveRev` is 'none' for an open-for-add file (no have revision yet) —
        // the base side is simply empty then, like git's added-on-both-sides merge.
        const haveRev = info.haveRev && info.haveRev !== 'none' ? info.haveRev : undefined
        const baseSpec = haveRev ? `${info.depotFile}#${haveRev}` : null
        const incomingSpec = info.headRev ? `${info.depotFile}#${info.headRev}` : null
        const [base, incoming] = await Promise.all([
          this.printRevision(baseSpec),
          this.printRevision(incomingSpec),
        ])
        let current = ''
        try {
          current = await readFile(localPath, 'utf8')
        } catch {
          current = '' // deleted on disk
        }
        const currentLabel = haveRev
          ? localize('perforce.mergeEditor.yoursRev', 'Yours (have #{0})', { 0: haveRev })
          : localize('perforce.mergeEditor.yours', 'Yours')
        const incomingLabel = info.headRev
          ? localize('perforce.mergeEditor.theirsRev', 'Theirs (head #{0})', {
              0: info.headRev,
            })
          : localize('perforce.mergeEditor.theirs', 'Theirs')
        await commands.executeCommand('_workbench.openMergeEditor', {
          path: localPath,
          base,
          current,
          incoming,
          merged: current,
          currentLabel,
          incomingLabel,
          saveCommand: {
            command: 'perforce.acceptResolved',
            arguments: [localPath],
          },
          ...(openTarget ? { openTarget } : {}),
        })
      },
    )
  }

  /** Auto-resolve every unresolved file in a numbered changelist. */
  async resolveChangelist(changelist: string): Promise<boolean> {
    // The candidate set has to be captured BEFORE the run: afterwards the
    // resolved rows are gone from `_changelistByPath`, and an empty denominator
    // would report every partial merge as "nothing happened".
    const candidates = this.pathsInChangelist(changelist).filter((p) =>
      this._unresolvedPaths.has(norm(p)),
    )
    const args =
      changelist === 'default' ? ['resolve', '-am'] : ['resolve', '-am', '-c', changelist]
    return this._runResolve(args, candidates)
  }

  /**
   * Open a diff of a shelved file: left = the file's base revision content from
   * the depot (`depotFile#rev`), right = the shelved content (`depotFile@=<cl>`).
   * An added file has no base revision, so it just opens the shelved content on
   * the right (empty left). Shelved files have no local working copy, so both
   * sides come from `p4 print`.
   */
  async openShelvedFile(
    changelist: string,
    depotFile: string,
    rev: string | undefined,
    action: P4Action,
    openTarget?: 'side' | 'newWindow',
  ): Promise<void> {
    const isAdd = action === 'add' || action === 'branch' || action === 'import'
    const baseSpec = !isAdd && rev ? `${depotFile}#${rev}` : null
    const shelfSpec = `${depotFile}@=${changelist}`
    const [original, modified] = await Promise.all([
      this.printRevision(baseSpec),
      this.printRevision(shelfSpec),
    ])
    const name = basename(displayPath(depotFile))
    await commands.executeCommand('_workbench.openDiff', {
      title: `${name} (Shelved #${changelist})`,
      originalUri: pathToFileURL(displayPath(depotFile)).href,
      original,
      modified,
      pinned: false,
      preserveFocus: false,
      ...(openTarget ? { openTarget } : {}),
    })
  }

  /**
   * Delete a pending numbered changelist (`p4 change -d <n>`). Perforce refuses to
   * delete a changelist that still has open files, so the caller guards on that
   * first (matching P4V). Shelved files DO block `change -d`, so any shelf is
   * removed first (`shelve -d`) — mirroring P4V, where a shelf doesn't stop you
   * deleting the changelist. The default changelist can't be deleted.
   */
  async deleteChangelist(changelist: string): Promise<boolean> {
    if (changelist === 'default' || !/^\d+$/.test(changelist)) return false
    // Drop any shelved files first so `change -d` isn't blocked by them.
    const describe = await this._p4.execRecords(['describe', '-S', '-s', changelist])
    if (describe.result.exitCode === 0 && parseShelved(describe.records).length > 0) {
      const del = await this._p4.exec(['shelve', '-d', '-c', changelist])
      if (del.exitCode !== 0) {
        await notifyP4Failure('delete changelist', del)
        await this.refresh()
        return false
      }
    }
    return this._mutate('delete changelist', ['change', '-d', changelist])
  }

  /** Whether a changelist currently has any open files (blocks deletion). Reads
   *  the last refresh's opened→changelist map, so no extra round-trip. */
  hasOpenFiles(changelist: string): boolean {
    for (const cl of this._changelistByPath.values()) {
      if (cl === changelist) return true
    }
    return false
  }

  /**
   * Move files out of their changelist without touching the working tree
   * (`p4 revert -k`): the open state is discarded but local content is kept, so
   * the files become uncollected drift again (their disk state has diverged from
   * the depot but they're no longer opened) and pick the Explorer's RC hint back
   * up on the next query.
   *
   * `_mutate` refreshes afterwards, which rebuilds `_openedPaths` from a fresh
   * `p4 opened` — that's what drops these paths from the opened set, so the hint
   * channel stops filtering them out as tracked. It does NOT, however, put them
   * back into the working-tree drift set: the post-mutation invalidation
   * (`_removeDriftUnder`) drops what the mutation resolved, and the mutation's own
   * watcher events are suppressed — so without the narrow re-query below the files
   * would stay invisible in the "Changes" group until the next session's scan.
   * Re-query them (`reconcile -n`, same dry-run as the watcher flush) and fold the
   * still-diverged rows back in, so the group updates in this session.
   */
  async moveToReconcile(paths: readonly string[]): Promise<boolean> {
    if (paths.length === 0) return false
    const ok = await this._mutate('revert -k', ['revert', '-k'], paths)
    if (ok && !this._disposed && this._connection === 'connected') {
      await this._reapplyDriftForMutation(paths)
    }
    return ok
  }

  /** Fold a mutation's own reverted paths back into the drift set, in place of the
   *  watcher events the mutation suppressed. Each path is spelled by the same rule
   *  the watcher flush uses ({@link _narrowQuerySpecsFor}): a directory — and a
   *  path that is GONE, which is the case that matters here, since a `revert -k`
   *  on a directory deleted on disk leaves the files opened but absent — needs its
   *  `<path>/...` form, because a bare path names no file at all. A narrow query
   *  ({@link _narrowQueryBatch}) returns the still-diverged rows (a file the
   *  mutation un-opened is no longer in `_openedPaths`, so it is no longer
   *  filtered out), and each is upserted exactly like
   *  {@link _applyDriftFromWatcher}. A failed query just leaves drift where the
   *  next session's scan will find it — never recorded as clean. */
  private async _reapplyDriftForMutation(paths: readonly string[]): Promise<void> {
    const specs: string[] = []
    for (const path of paths) {
      if (path.endsWith('/...')) {
        specs.push(path)
        continue
      }
      const built = await this._narrowQuerySpecsFor(path, await this._pathKind(path))
      if (built === undefined) {
        this._log?.(
          `[perforce] revert -k: no usable filespec for ${path} (excluded subtree that could not be carved); its drift is left to the next scan`,
        )
        continue
      }
      specs.push(...built)
    }
    if (specs.length === 0) return
    // A `revert -k`'d file is no longer opened, but `_openedPaths` is still the
    // pre-mutation refresh snapshot. The narrow query filters rows by it, so the
    // row would be dropped before it reaches the drift set. Remove the reverted
    // paths up front so the query's answer lands.
    for (const path of paths) {
      if (path.endsWith('/...')) {
        const dir = path.slice(0, -4)
        for (const p of [...this._openedPaths]) {
          if (isUnderAny(p, [dir])) this._openedPaths.delete(p)
        }
      } else {
        this._openedPaths.delete(norm(path))
      }
    }
    try {
      const result = await this._narrowQueryBatch(specs)
      if (result === undefined || this._disposed || !result.files.length) return
      for (const file of result.files) {
        if (!file.clientFile) continue
        const key = scopeKey(file.clientFile)
        this._driftFiles.set(key, file)
        this._driftWatchedKeys.add(key)
      }
      this._scheduleDriftApply()
    } catch (err) {
      this._log?.(`[perforce] re-apply drift after revert -k failed: ${String(err)}`)
    }
  }

  /**
   * Discard working-tree changes for not-yet-opened files: re-adds files deleted
   * on disk, deletes files added on disk, and reverts edited-on-disk content back
   * to the have revision. Destructive (local edits are lost) — the command layer
   * confirms first, and the range it runs over is derived HERE, after that
   * confirmation ({@link _mutateWrite}), so a setting edited while the dialog was
   * up decides what is deleted rather than being ignored.
   *
   * Native is `p4 clean -a -e -d`; δ's `--clean -a` is the same direction, and
   * inherits this operation's {@link CONTENT_TRANSFER_EXEC} policy — no watchdog,
   * cancel signal only.
   */
  async revertReconcile(range: WriteRange, options?: WriteOptions): Promise<boolean> {
    return this._mutateWrite('clean', range, undefined, options)
  }

  /**
   * Open a diff of `localPath`: left = the have-revision content from the depot,
   * right = the local file content. Falls back to just opening the file when
   * there's no have revision (e.g. open-for-add). A *failed* fstat/print toasts
   * instead of silently opening the plain file, so the user knows the diff didn't
   * come up rather than mistaking "diff became a plain editor" for normal.
   */
  async openChange(
    localPath: string,
    pinned = false,
    preserveFocus = false,
    openTarget?: 'side' | 'newWindow',
    groupId?: number,
  ): Promise<void> {
    await this._withBusy(localize('perforce.busy.openChange', 'Opening Changes'), async () => {
      if (isSpreadsheetPath(localPath)) {
        await this._openSpreadsheetChange(localPath, pinned, preserveFocus, openTarget, groupId)
        return
      }
      const started = Date.now()
      const baseline = await this._baseline.getHaveContentResult(localPath)
      if (baseline.tooLarge) {
        await window.showWarningMessage(
          localize(
            'perforce.openChange.tooLarge',
            'The Perforce have revision is too large for a text diff (limit {0} MiB).',
            { 0: MAX_REVIEW_CONTENT_MIB },
          ),
        )
        this._log?.(`[perforce] openChange baseline too large after ${Date.now() - started}ms`)
        return
      }
      if (baseline.error) {
        await notifyP4Failure(
          localize('perforce.command.openChange.title', 'Open Changes'),
          baseline.error,
        )
        this._log?.(`[perforce] openChange failed after ${Date.now() - started}ms`)
        return
      }
      if (baseline.content === undefined) {
        // No have revision (open-for-add / not under depot control) — opening the
        // file is the correct fallback, there's no depot side to diff against.
        if (openTarget) {
          await commands.executeCommand('_workbench.openFile', localPath, {
            openTarget,
            ...(groupId !== undefined ? { groupId } : {}),
          })
        } else if (groupId !== undefined) {
          await commands.executeCommand('_workbench.openFile', localPath, { groupId })
        } else {
          await commands.executeCommand('_workbench.openFile', localPath)
        }
        return
      }
      const readStart = Date.now()
      let modified = ''
      try {
        modified = await readFile(localPath, 'utf8')
      } catch {
        modified = '' // deleted on disk
      }
      const readMs = Date.now() - readStart
      this._log?.(
        `[perforce] openChange fstat ${baseline.timings.fstatMs}ms / print ${baseline.timings.printMs}ms` +
          `${baseline.timings.printCached ? '(cached)' : ''} / read ${readMs}ms / total ${Date.now() - started}ms`,
      )
      await commands.executeCommand('_workbench.openDiff', {
        title: `${basename(localPath)} (Perforce)`,
        originalUri: pathToFileURL(localPath).href,
        original: baseline.content,
        modified,
        pinned,
        preserveFocus,
        openableUri: pathToFileURL(localPath).href,
        liveModified: true,
        ...(groupId !== undefined ? { groupId } : {}),
        ...(openTarget ? { openTarget } : {}),
      })
    })
  }

  /**
   * Open a spreadsheet's have revision vs local content as a webview diff (the
   * Excel extension renders it). Baseline + local are read as raw bytes so the
   * xlsx isn't corrupted by UTF-8 decoding, then passed by value (base64).
   */
  private async _openSpreadsheetChange(
    localPath: string,
    pinned = false,
    preserveFocus = false,
    openTarget?: 'side' | 'newWindow',
    groupId?: number,
  ): Promise<void> {
    const started = Date.now()
    const baseline = await this._baseline.getHaveContentBytesResult(localPath)
    if (baseline.error) {
      await notifyP4Failure(
        localize('perforce.command.openChange.title', 'Open Changes'),
        baseline.error,
      )
      this._log?.(`[perforce] openChange(spreadsheet) failed after ${Date.now() - started}ms`)
      return
    }
    if (baseline.content === undefined) {
      // No have revision — open the file directly (see openChange).
      if (openTarget) {
        await commands.executeCommand('_workbench.openFile', localPath, {
          openTarget,
          ...(groupId !== undefined ? { groupId } : {}),
        })
      } else if (groupId !== undefined) {
        await commands.executeCommand('_workbench.openFile', localPath, { groupId })
      } else {
        await commands.executeCommand('_workbench.openFile', localPath)
      }
      return
    }
    let modified: Buffer
    try {
      modified = await readFile(localPath)
    } catch {
      modified = Buffer.alloc(0) // deleted on disk
    }
    this._log?.(`[perforce] openChange(spreadsheet) total ${Date.now() - started}ms`)
    await commands.executeCommand('_workbench.openWebviewDiff', {
      viewType: 'universe.excel',
      title: `${basename(localPath)} (Perforce)`,
      leftUri: pathToFileURL(localPath).href,
      rightUri: pathToFileURL(localPath).href,
      leftBase64: baseline.content.toString('base64'),
      rightBase64: modified.toString('base64'),
      pinned,
      preserveFocus,
      ...(groupId !== undefined ? { groupId } : {}),
      ...(openTarget ? { openTarget } : {}),
    })
  }

  /**
   * The have-revision content of `localPath` for the dirty-diff gutter baseline.
   * `null` = no have revision (open-for-add / outside the depot); `undefined` =
   * the baseline is unavailable (read failed, or the revision exceeds
   * {@link MAX_REVIEW_CONTENT_BYTES}). The two must stay distinct: the session
   * diff reads `null` as "the file is new" (whole file added), so an oversized
   * read must never collapse into it. Contributed to the host as
   * `perforce.getHeadContent`.
   */
  async getHeadContent(localPath: string): Promise<string | null | undefined> {
    const result = await this._baseline.getHaveContentResult(localPath)
    if (result.content !== undefined) return result.content
    if (result.error !== undefined || result.tooLarge) return undefined
    return null
  }

  /**
   * Both sides of one SCM group row for multi-file review. Shelved rows read the
   * shelf + its base revision (both depot-only); opened rows read the have
   * revision + the working-tree file. Identity comes from the cached refresh
   * state, never from rendered command arguments.
   */
  async getChangeContent(req: ScmChangeContentRequest): Promise<ScmChangeContentResult> {
    if (req.groupId.startsWith('shelved:')) {
      const changelist = changelistIdFromGroupId(req.groupId)
      const file = this._shelvedByChangelist
        .get(changelist)
        ?.find((candidate) => candidate.depotFile === req.resourceUri)
      if (!file) {
        return {
          kind: 'unavailable',
          reason: `shelved file ${req.resourceUri} not in changelist ${changelist}`,
        }
      }
      const isAdd = file.action === 'add' || file.action === 'branch' || file.action === 'import'
      const isDelete =
        file.action === 'delete' || file.action === 'move/delete' || file.action === 'purge'
      const baseSpec = !isAdd && file.rev ? `${file.depotFile}#${file.rev}` : null
      const shelfSpec = isDelete ? null : `${file.depotFile}@=${changelist}`
      const [baseline, current] = await Promise.all([
        this.printRevisionForReview(baseSpec),
        this.printRevisionForReview(shelfSpec),
      ])
      return mergeChangeContentSides(baseline, current)
    }

    const action = this._openedFileByPath.get(norm(req.resourceUri))?.action
    const isNew =
      action === 'add' || action === 'branch' || action === 'import' || action === 'move/add'
    const isDeleted = action === 'delete' || action === 'move/delete' || action === 'purge'

    const baseline = (async (): Promise<ChangeSideContent> => {
      if (isNew) return { kind: 'missing' }
      const base = await this._baseline.getHaveContentResult(req.resourceUri)
      // 超限有独立的 kind：不能退化成空文本（会被当成整文件新增），也不能回退
      // 到无界的同源读取。
      if (base.tooLarge) return { kind: 'too-large' }
      if (base.error) return { kind: 'unavailable', reason: p4ErrorText(base.error) }
      if (base.content === undefined) return { kind: 'missing' }
      return classifyChangeText(base.content)
    })()

    const current = (async (): Promise<ChangeSideContent> => {
      if (isDeleted) return { kind: 'missing' }
      let info
      try {
        info = await stat(req.resourceUri)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
        return { kind: 'unavailable', reason: (err as Error).message }
      }
      if (info.size > MAX_REVIEW_CONTENT_BYTES) return { kind: 'too-large' }
      let buf: Buffer
      try {
        buf = await readFile(req.resourceUri)
      } catch (err) {
        return { kind: 'unavailable', reason: (err as Error).message }
      }
      return classifyUtf8Bytes(buf)
    })()

    return mergeChangeContentSides(await baseline, await current)
  }

  /**
   * Blame for `localPath` in the {@link P4BlameResult} shape (== BlameResultDto),
   * or null when annotate fails (unsubmitted / non-depot file). Runs
   * `p4 annotate -c -q`, then resolves author/summary/time for the referenced
   * changelists from one `p4 changes -l <file>` (the file's own history).
   * Contributed to the host as `perforce.getBlame`.
   *
   * `-ztag`, not `-Mj`: on some servers (observed on P4D 2024.2) the JSON output
   * of `annotate` collapses every line into a single `data` blob and drops the
   * structured `lower`/`upper` fields — only tagged output carries them.
   *
   * Metadata deliberately does NOT come from `p4 describe -s <cl>`: a describe
   * lists every file in the changelist, and on a giant branch changelist
   * (hundreds of thousands of files) that output is gigabytes and the command
   * never returns (observed >3min on a real server) — blame stayed blank.
   * `changes -l <file>` is bounded by the file's own history and sub-second.
   */
  async getBlame(localPath: string): Promise<P4BlameResult | null> {
    const annotate = await this._p4.execTagged(
      ['annotate', '-c', '-q', localPath],
      INTERACTIVE_EXEC,
    )
    if (annotate.result.exitCode !== 0) return null
    const lines = parseAnnotate(annotate.records)
    if (lines.length === 0) return null

    const summaries = new Map<string, { summary: string; user?: string; time?: number }>()
    const json = await this._cache.wrap(
      P4CacheNs.changesSubmitted,
      `blame:${localPath}`,
      async () => {
        const changes = await this._p4.execTagged(['changes', '-l', localPath], INTERACTIVE_EXEC)
        if (changes.result.exitCode !== 0) return undefined
        return JSON.stringify(parseChangesList(changes.records))
      },
    )
    if (json) {
      for (const meta of JSON.parse(json) as GraphChangeMeta[]) {
        summaries.set(meta.id, {
          summary: meta.message,
          ...(meta.author ? { user: meta.author } : {}),
          ...(meta.date ? { time: meta.date * 1000 } : {}),
        })
      }
    }

    return buildBlameResult(lines, summaries)
  }

  /**
   * The subset of `paths` the client's ignore rules exclude, returned in the
   * exact input string form (the host keys the dimmed Explorer rows / editor
   * tabs against the input strings). Contributed to the host as
   * `perforce.checkIgnore`. Degrades to "nothing ignored" (empty array) on any
   * failure — the caller must never filter a row out on a broken answer.
   *
   * Runs `p4 ignores -i <paths…>` (a pure rule evaluator — p4 documents it as
   * a debugging aid for add/reconcile), then filters the survivors through
   * `p4 fstat` to drop files already under depot control (see the filter's
   * comment).
   */
  async checkIgnore(paths: readonly string[]): Promise<string[]> {
    // Connection guard first: this is a passive batch read the host fires while
    // scrolling the Explorer / switching editor tabs, so an offline client must
    // answer "nothing is ignored" without spawning a command that is doomed to
    // fail (which would flood the output channel on every scroll).
    if (this._connection !== 'connected') return []
    // No `-i` args sends `p4 ignores` into listing mode — a completely different
    // output — so the empty request never reaches the command.
    if (paths.length === 0) return []

    const candidates: string[] = []
    for (const batch of chunkByLength(paths)) {
      // Background priority (omitted), never interactive: this is a scroll-driven
      // batch decoration read, not a click waiting for a result. Marking it
      // interactive would consume the ConcurrencyGate's statically reserved slot
      // and queue real clicks (open diff) behind a scroll fan-out — the exact
      // "shared FIFO gate flooded → clicks queue for minutes" pathology this
      // extension already fixed once.
      let res: P4ExecResult
      try {
        res = await this._p4.exec(['ignores', '-i', ...batch], {
          timeoutMs: CHECK_IGNORE_TIMEOUT_MS,
        })
      } catch {
        // spawn failure (p4 missing) — degrade to "nothing ignored".
        return candidates
      }
      if (this._disposed) return candidates
      if (res.exitCode !== 0) {
        const kind = classifyP4Error(res)
        if (kind === 'offline' || kind === 'session-expired' || kind === 'not-logged-in') {
          this._goOffline(kind)
          // Abort the remaining batches: the connection is gone, they'd all fail
          // the same way.
          return candidates
        }
        // An unrelated per-batch failure must not sink the other batches, and
        // must never toast — this is not a user action.
        this._log?.(`[perforce] ignores failed (exit ${res.exitCode}): ${p4ErrorText(res)}`)
        continue
      }
      candidates.push(...parseIgnores(res.stdout, batch))
    }
    if (candidates.length === 0) return []

    // Depot filter: `p4 ignores -i` is a pure rule evaluator, so it may report a
    // file that is already in the depot (git's `check-ignore` consults the index
    // and never does). The renderer only dims rows that have no SCM decoration,
    // which a synced, unmodified controlled file also has — so without this pass
    // whole regions of the depot would dim. Drop every candidate that fstat shows
    // as in-depot with a non-delete head action; anything fstat doesn't answer for
    // keeps the candidate, because the ignore rule already matched and this pass
    // only refines it.
    const inDepot = new Set<string>()
    for (const batch of chunkByLength(candidates)) {
      let res: { result: P4ExecResult; records: Record<string, unknown>[] }
      try {
        res = await this._p4.execRecords(['fstat', '-T', 'clientFile,headAction', ...batch], {
          timeoutMs: CHECK_IGNORE_TIMEOUT_MS,
        })
      } catch (err) {
        this._log?.(`[perforce] fstat filter failed: ${String(err)}`)
        return candidates
      }
      if (this._disposed) return candidates
      if (res.result.exitCode !== 0) {
        const kind = classifyP4Error(res.result)
        if (kind === 'offline' || kind === 'session-expired' || kind === 'not-logged-in') {
          // The connection died between the two passes. Report nothing rather
          // than the unfiltered candidates: an unfiltered list dims controlled
          // files and the renderer caches that until the next invalidation.
          this._goOffline(kind)
          return []
        }
        // 🔴 A non-zero exit here is the NORMAL case, not a failure: this batch is
        // mostly local-only files and `p4 fstat` exits non-zero as soon as one
        // argument matches nothing (`no such file(s).`). The records for the files
        // it DID know are still on stdout, so keep filtering with them — an early
        // return would make the whole depot filter dead on a real server.
        this._log?.(
          `[perforce] fstat filter partial (exit ${res.result.exitCode}): ${p4ErrorText(res.result)}`,
        )
      }
      for (const r of res.records) {
        const clientFile = typeof r['clientFile'] === 'string' ? r['clientFile'] : undefined
        const headAction = typeof r['headAction'] === 'string' ? r['headAction'] : undefined
        // `clientFile` from fstat is a LOCAL path (the one command where it isn't
        // client syntax) — directly comparable to the candidates via scopeKey.
        if (clientFile && headAction && !headAction.includes('delete')) {
          inDepot.add(scopeKey(clientFile))
        }
      }
    }
    return candidates.filter((p) => !inDepot.has(scopeKey(p)))
  }

  // --- Perforce Graph (read-only history view) -----------------------------

  /** The client name, for the graph's repo picker / head label. */
  get clientName(): string {
    return this._clientName
  }

  /** The bound p4 service, so the Swarm submodule can resolve a login ticket over
   *  the same connection (Swarm auth reuses the p4 session — see swarmAuth). */
  get p4Service(): P4Service {
    return this._p4
  }

  /** The p4 user this client authenticates as (for Swarm Basic auth). */
  get user(): string | undefined {
    return this._p4.connection?.user
  }

  /**
   * Ensure a changelist is a numbered, shelved change ready for Swarm review, and
   * return its numbered id. The default changelist can't be shelved directly, so
   * its files are first moved into a fresh numbered changelist (using `description`
   * or a placeholder). Then `p4 shelve -r -c <id>` (re)shelves. Returns undefined
   * on failure (surfaced via toast by `shelve`/`moveToNewChangelist`).
   */
  async shelveForReview(changelist: string, description?: string): Promise<string | undefined> {
    let target = changelist
    if (target === 'default') {
      const paths = this.pathsInChangelist('default')
      if (paths.length === 0) return undefined
      const created = await this.moveToNewChangelist(description?.trim() || 'Review', paths)
      if (!created) return undefined
      target = created
    }
    const ok = await this.shelve(target)
    return ok ? target : undefined
  }
  async describeChangeFiles(
    change: string,
    force = false,
    immutable = false,
  ): Promise<SwarmReviewFileDto[] | null> {
    // An archive shelf is a permanent, content-addressed snapshot: cache it
    // forever and never let a caller's `force` re-run p4 on it. Only a mutable
    // pending shelf (the author's changelist, re-shelvable in place) uses the
    // short-TTL namespace + force invalidation.
    const ns = immutable ? P4CacheNs.archiveDescribe : P4CacheNs.shelvedDescribe
    if (force && !immutable) this._cache.invalidate(P4CacheNs.shelvedDescribe, change)
    let cached: string | undefined
    try {
      cached = await this._cache.wrap(ns, change, async () => {
        // Expanding a Swarm review's file list is a click-triggered read, but
        // `describe -S -s` lists every file in the CL (GB-scale on a giant branch
        // CL) — priority-only, so it keeps the 600s budget rather than a 30s cap.
        const res = await this._p4.execRecords(
          ['describe', '-S', '-s', change],
          INTERACTIVE_CONTENT_EXEC,
        )
        // A non-zero exit (or a spawn failure) is a real p4 error, not an empty
        // changelist — leave the value uncached so the next call retries, and let
        // the caller report "unavailable".
        if (res.result.exitCode !== 0) {
          this._log?.(
            `[perforce] describe -S -s ${change} failed (exit ${res.result.exitCode}): ${res.result.stderr.trim()}`,
          )
          return undefined
        }
        const record = res.records[0]
        // Success with no record is a genuinely empty changelist.
        if (!record) return JSON.stringify([])
        const detail = parseChangeDescribe(record)
        if (!detail) return undefined
        const { paths: localPaths, ok } = await this._whereLocalPathsResult(
          detail.files.map((file) => file.depotFile),
          INTERACTIVE_EXEC,
        )
        // A failed `where` is a real p4 error too: the review's local paths would
        // silently read as "outside the client view".
        if (!ok) return undefined
        // `describe -S` reports each file's `rev` with a state-dependent meaning
        // (confirmed against a real server): for a SUBMITTED change the rev is the
        // revision that CONTAINS this edit (e.g. #18), so the pre-edit base is
        // #(rev-1); for a PENDING shelf the rev is already the pre-edit base (the
        // edit only lives in the shelf), so it's used as-is. Using `#rev` for a
        // submitted change made both diff sides the post-edit content (blank diff).
        const submitted = detail.status === 'submitted'
        const baseRevisionOf = (rev: string): string | null => {
          if (!submitted) return rev || null
          const n = Number(rev)
          return Number.isFinite(n) && n > 1 ? String(n - 1) : null
        }
        return JSON.stringify(
          detail.files.map((f) => {
            const status = statusFromAction(f.action)
            return {
              status,
              path: displayPath(f.depotFile),
              depotFile: f.depotFile,
              localPath: localPaths.get(f.depotFile) ?? null,
              baseRevision: status === 'A' ? null : baseRevisionOf(f.rev),
            }
          }),
        )
      })
    } catch (err) {
      this._log?.(`[perforce] describe -S -s ${change} spawn failed: ${String(err)}`)
      return null
    }
    return cached === undefined ? null : (JSON.parse(cached) as SwarmReviewFileDto[])
  }

  /**
   * Submitted-changelist history for the graph, newest-first, scoped to `scopes`
   * (p4 filespecs — the opened workspace folder as `<path>/...` by default, the
   * whole client depot `//...`, or one filespec per selected path). More than one
   * filespec asks p4 for the **union**: the changes affecting any of them, which
   * is what a merged (multi-select) history shows. Each change's synthetic parent
   * is the next-older change in the list, so the swim-lane layout draws a single
   * lane. Returns null on connection failure so the renderer shows "unavailable".
   *
   * One command regardless of filespec count: `prepareSpawnArgs` moves an
   * over-long path list into a `-x` argfile at the spawn layer, so there is no
   * need to batch here (batching would also force merging per-batch top-N).
   *
   * `moreAvailable` is decided on the RAW record count, before dedupe: `-m` caps
   * records, not distinct changelists, so a union that reports one changelist
   * several times can dedupe below the cap while older changes were still cut off.
   * Reading it off the deduped list would hide the "Load more" button.
   */
  async getGraphChanges(
    maxChanges: number,
    scopes: readonly string[],
  ): Promise<{ changes: GraphChangeMeta[]; moreAvailable: boolean } | null> {
    // Sorted key: `buildSyncFilespecs` preserves the user's selection order, so
    // an unsorted key would cache the same selection once per click order.
    const key = `${[...scopes].sort().join('\n')}:${maxChanges}`
    const json = await this._cache.wrap(P4CacheNs.changesSubmitted, key, async () => {
      const res = await this._p4.execRecords(
        ['changes', '-s', 'submitted', '-l', '-m', String(maxChanges + 1), ...scopes],
        INTERACTIVE_EXEC,
      )
      if (res.result.exitCode !== 0) return undefined
      const parsed = parseChangesList(res.records)
      return JSON.stringify({
        changes: dedupeChangesNewestFirst(parsed),
        moreAvailable: parsed.length > maxChanges,
      })
    })
    return json === undefined
      ? null
      : (JSON.parse(json) as { changes: GraphChangeMeta[]; moreAvailable: boolean })
  }

  /**
   * The newest submitted change that is already in this workspace's have list for
   * `scopes` — the graph's "local sync point". Reads `#have`, p4's have-revision
   * specifier, so a get done outside the editor (P4V, the CLI) counts too.
   *
   * `#have` rather than `@<clientName>` because the two answer identically (both
   * resolve to the revision in the have list — verified against a real server)
   * while `@client` first materializes the client's ENTIRE have list: on a
   * million-file workspace that is ~6s before any path is touched, and ~15s for a
   * scope `#have` answers in 340ms.
   *
   * `scopes` must be the SAME filespecs the caller listed with: the renderer
   * badges the row whose id comes back, and a differently scoped probe can name a
   * change the list does not contain (badge silently never shows). That also
   * means the caller owes this method a filespec a revision specifier may be
   * appended to — `//...` takes none (p4 rejects it with `Path '…' is not under
   * client's root`), so the whole-repo graph hands over the client root's own
   * wildcard instead.
   *
   * Answers `failed: true` whenever the answer cannot be established — the query
   * failed/timed out, or there is no filespec to ask about — because the badge is
   * an annotation on the listing: it must never surface an error nor hold up the
   * history, and a failure must not be mistaken for "nothing synced here" (the
   * caller keeps its previous badge instead of dropping a correct one).
   *
   * `force` re-runs a cached answer; only an explicit reload should ask for that.
   */
  async getGraphHaveChange(
    scopes: readonly string[],
    force = false,
  ): Promise<P4GraphHaveChangeResult> {
    // No filespec means no place to hang `#have`, so the command would degrade to
    // a depot-global `-m 1` — the newest change anywhere, which is the opposite of
    // a have point. Worse, it would answer successfully and thus cache. Callers
    // shouldn't produce an empty list (a selection that scopes to nothing takes
    // the whole-repo branch upstream), so this is a floor, not a case to handle
    // gracefully.
    if (scopes.length === 0) return { id: null, failed: true }
    // Sorted key, same reason as `getGraphChanges`: the caller's selection order
    // must not fan the same probe into several cache entries. No `maxChanges`
    // component — this is always `-m 1`.
    const key = [...scopes].sort().join('\n')
    if (force) this._cache.invalidate(P4CacheNs.haveChange, key)
    try {
      const json = await this._cache.wrap(P4CacheNs.haveChange, key, async () => {
        // The suffix is appended AFTER escaping: `escapeFilespecPath` turns a
        // literal `#` in a path into `%23`, so this is the only position where
        // `#have` can be added without a path's own `#` being read as the
        // separator (same rule as `buildForceGetFilespecs`'s `#rev`).
        const specs = scopes.map((s) => `${s}#have`)
        const started = Date.now()
        const res = await this._p4.execRecords(
          ['changes', '-s', 'submitted', '-m', '1', ...specs],
          HAVE_CHANGE_EXEC,
        )
        const elapsed = Date.now() - started
        if (res.result.exitCode !== 0) {
          const stderr = res.result.stderr.trim()
          this._log?.(
            `[perforce] graph have point query failed (exit ${res.result.exitCode}, ${elapsed}ms)${
              stderr ? `: ${stderr.slice(0, 200)}` : ''
            }; no sync badge`,
          )
          // undefined = "don't cache": a failure must be retried, not remembered.
          return undefined
        }
        // An empty answer IS an answer ("nothing synced for this scope") — and p4
        // reports it as a clean exit with no records, including for a filespec
        // that matches nothing at all (measured: 184ms, exit 0). So it caches:
        // otherwise every revalidate pays a doomed round trip.
        const id = parseLatestChangeId(res.records)
        this._log?.(
          `[perforce] graph have point: ${id ? `#${id}` : 'none'} (${scopes.length} filespec(s), ${elapsed}ms)`,
        )
        return JSON.stringify({ id })
      })
      if (json === undefined) return { id: null, failed: true }
      return { id: (JSON.parse(json) as { id: string | null }).id, failed: false }
    } catch (err) {
      // `P4Service` only rejects when the spawn itself fails (p4 missing) — and
      // the caller awaits this inside its own command, where a throw would surface
      // as a rejected `executeCommand`.
      this._log?.(
        `[perforce] graph have point skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { id: null, failed: true }
    }
  }

  /**
   * Read back the sync point a `p4 sync` just established: the newest submitted
   * change touching `scopes` as of `revision` — `p4 changes -s submitted -m 1
   * <spec><revision>`. With the get having just landed, that IS the scope's have
   * point.
   *
   * The caller passes the spec it synced with, verbatim: `@4521` for a get-to-
   * changelist, `#head`/`''` for a get-latest, `#4` for the timeline's per-file
   * get. The suffix must be appended AFTER escaping (same rule as `#have`).
   *
   * Reading back rather than recording the requested changelist is what keeps
   * the ledger honest in both directions. A get to `@4521` over `src/` lands
   * `src/` at whatever changelist last touched it at or before 4521 — recording
   * 4521 outright would badge a row that never touched the scope, and 4521 need
   * not be in this scope's history at all (the Explorer's "Get Revision…" picks
   * a target without regard to what it changed).
   *
   * The cost is the WIDTH of the scope, not the answer (see
   * {@link SYNC_POINT_READBACK_EXEC} for the measured table) — which is why the
   * budget is a parameter: the caller awaits one attempt under the narrow
   * window, and on `timedOut` asks again under {@link
   * SYNC_POINT_READBACK_SLOW_EXEC} off the get's critical path.
   *
   * `failed: true` covers "could not ask" (p4 failed or timed out): the caller
   * records NOTHING, because an unreadable sync point must not be invented —
   * `timedOut` is what tells it apart from "cannot ever be answered", i.e. a
   * window that expired versus a p4 that refused. `{ id: null, failed: false }`
   * is a real answer — nothing here was ever submitted, and it is the ONE shape
   * that may be written down as a tombstone, so a timed-out attempt must never be
   * reported as it (the two are ordered, not tested together).
   */
  async readGraphSyncPoint(
    scopes: readonly string[],
    revision: string,
    exec: P4ExecOptions = SYNC_POINT_READBACK_EXEC,
  ): Promise<{ id: string | null; failed: boolean; timedOut: boolean }> {
    if (scopes.length === 0) return { id: null, failed: true, timedOut: false }
    try {
      const specs = scopes.map((s) => `${s}${revision}`)
      const started = Date.now()
      const res = await this._p4.execRecords(
        ['changes', '-s', 'submitted', '-m', '1', ...specs],
        exec,
      )
      const elapsed = Date.now() - started
      // The expired window is judged FIRST, ahead of the exit code. `_spawn`
      // resolves a timeout with the child's REAL exit code (`code ?? 1`), so a
      // read-back that answered successfully a moment before the kill landed
      // arrives as `exitCode: 0` with its stdout already discarded — read as an
      // answer, that is a tombstone ("nothing synced here") for a scope that just
      // synced, and it retires every wider record standing behind it. A window
      // that expired is never an answer, whatever the exit code says. (The other
      // two branches that also resolve with an empty stdout — the output cap and
      // a decode failure — cannot be reached by a `-m 1` answer.)
      if (res.result.timedOut === true) {
        this._log?.(
          `[perforce] sync point read-back timed out after ${elapsed}ms: ${res.result.stderr
            .trim()
            .slice(0, 200)}`,
        )
        return { id: null, failed: true, timedOut: true }
      }
      if (res.result.exitCode !== 0) {
        this._log?.(
          `[perforce] sync point read-back failed (exit ${
            res.result.exitCode
          }): ${res.result.stderr.trim().slice(0, 200)}`,
        )
        return { id: null, failed: true, timedOut: false }
      }
      const id = parseLatestChangeId(res.records)
      this._log?.(
        `[perforce] sync point read-back ${revision || '(head)'}: ${id ? `#${id}` : 'none'} (${
          scopes.length
        } filespec(s), ${elapsed}ms)`,
      )
      return { id, failed: false, timedOut: false }
    } catch (err) {
      this._log?.(
        `[perforce] sync point read-back skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { id: null, failed: true, timedOut: false }
    }
  }

  /** Count files currently open in the workspace (the synthetic pending node),
   *  optionally restricted to `scopes` (local paths, files and/or directories). */
  async getPendingCount(
    scopes?: readonly { path: string; isDirectory: boolean }[],
  ): Promise<number> {
    const opened = await this._openedFiles()
    return (scopes ? openedUnderAnyScope(opened, scopes) : opened).length
  }

  /**
   * `p4 fstat` for one local file: depot path, have/head revisions, and the open
   * action (undefined when not open). Returns undefined when the file is not
   * under depot control (or the query fails) — the Timeline provider treats that
   * as "not ours" and stays silent for the file.
   */
  async fstat(localPath: string): Promise<FstatInfo | undefined> {
    return this._baseline.getFstatInfo(localPath)
  }

  /**
   * The user's clients (`p4 clients`), for the switch-workspace quick-pick.
   * Runs on this client's connection, so the `-u` global pins the user the
   * client resolved — the cwd P4CONFIG at a foreign root can't re-resolve it.
   * Empty on failure (offline / not logged in); the caller surfaces that.
   */
  async listUserClients(): Promise<P4ClientEntry[]> {
    const { result, records } = await this._p4.execRecords(['clients'], INTERACTIVE_EXEC)
    if (result.exitCode !== 0) {
      this._log?.(
        `[perforce] p4 clients failed (exit ${result.exitCode})${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}; cannot list clients`,
      )
      return []
    }
    return parseClientsList(records)
  }

  /**
   * One page of a file's revision history (`p4 filelog -m <max> <depotFile>`,
   * newest-first). `fromRev` bounds the page from above (`<depotFile>#<fromRev>`),
   * which is how the Timeline view pages backwards without re-resolving the
   * depot path. Empty array on failure (e.g. an open-for-add file with no depot
   * history yet). Cached with the workspace TTL — the Timeline view re-pulls the
   * first page on every active-editor switch, and history only grows on
   * submit/sync (which `_mutate` invalidates).
   */
  async getFilelog(depotFile: string, max: number, fromRev?: number): Promise<FilelogRevision[]> {
    const spec = fromRev !== undefined ? `${depotFile}#${fromRev}` : depotFile
    const json = await this._cache.wrap(P4CacheNs.filelog, `${spec}:${max}`, async () => {
      const res = await this._p4.execRecords(['filelog', '-m', String(max), spec], INTERACTIVE_EXEC)
      if (res.result.exitCode !== 0) return undefined
      return JSON.stringify(parseFilelog(res.records))
    })
    return json === undefined ? [] : (JSON.parse(json) as FilelogRevision[])
  }

  /**
   * True when the working-tree content of an UNOPENED file differs from its have
   * revision (`p4 diff -se`) — the reconcile-drift case the Timeline "pending"
   * entry mirrors from git's uncommitted row. Opened files don't need this (their
   * fstat action already says so); an unopened clean file prints nothing.
   */
  async differsFromHave(localPath: string): Promise<boolean> {
    const res = await this._p4.exec(['diff', '-se', localPath], INTERACTIVE_EXEC)
    return res.exitCode === 0 && res.stdout.trim().length > 0
  }

  /**
   * Currently open files (across all pending changelists) as graph file entries,
   * with resolved local paths. Feeds the synthetic "pending changes" node — the
   * Perforce analogue of git's uncommitted-changes row.
   */
  async getOpenedForGraph(): Promise<
    {
      depotFile: string
      action: P4Action
      rev: string | undefined
      localPath: string | null
    }[]
  > {
    const opened = await this._openedFiles()
    const localByDepot = await this._whereLocalPaths(
      opened.map((f) => f.depotFile),
      INTERACTIVE_EXEC,
    )
    return opened.map((f) => ({
      depotFile: f.depotFile,
      action: f.action,
      rev: f.rev,
      localPath: f.clientFile ?? localByDepot.get(f.depotFile) ?? null,
    }))
  }

  /** Parsed `p4 opened` for the graph's pending consumers, cached (ttl) so the
   *  count and the file list share one round-trip. */
  private async _openedFiles(): Promise<ReturnType<typeof parseOpened>> {
    const json = await this._cache.wrap(P4CacheNs.opened, 'all', async () => {
      // Only the graph's pending-node consumers reach here (the refresh issues its
      // own `opened`), so this is always a click-triggered read.
      const res = await this._p4.execRecords(['opened'], INTERACTIVE_EXEC)
      if (res.result.exitCode !== 0) return undefined
      return JSON.stringify(parseOpened(res.records, this.root))
    })
    return json === undefined ? [] : (JSON.parse(json) as ReturnType<typeof parseOpened>)
  }

  /**
   * Full detail of one submitted change: metadata + changed files with resolved
   * local paths (via `p4 where`). Returns null when the change can't be described.
   *
   * A submitted change never changes, so `describe` is cached immutably (and
   * persisted across sessions). The depot→local resolution is separately cached
   * immutably per change id, but in memory only — the mapping depends on the
   * client view, which can differ across sessions, so it isn't persisted. This
   * keeps reopening a change a zero-round-trip cache hit within a session
   * (previously the `where` half re-ran on every open once its short TTL lapsed).
   */
  async getGraphChangeDetails(
    id: string,
  ): Promise<(GraphDescribe & { localPaths: Map<string, string> }) | null> {
    const json = await this._cache.wrap(P4CacheNs.describe, id, async () => {
      // `describe -s` lists every file in the CL — GB-scale on a giant branch CL —
      // so priority-only: a 30s interactive cap would kill a legitimate large change.
      const res = await this._p4.execRecords(['describe', '-s', id], INTERACTIVE_CONTENT_EXEC)
      if (res.result.exitCode !== 0) return undefined
      const record = res.records[0]
      if (!record) return undefined
      const detail = parseChangeDescribe(record)
      return detail ? JSON.stringify(detail) : undefined
    })
    if (json === undefined) return null
    const detail = JSON.parse(json) as GraphDescribe
    const localPaths = await this._changeLocalPaths(
      id,
      detail.files.map((f) => f.depotFile),
    )
    return { ...detail, localPaths }
  }

  /** Depot→local resolution for one submitted change's files, cached immutably
   *  (in memory, not persisted) per change id so reopening the change never
   *  re-runs `p4 where`. A submitted change's file set is fixed, so the mapping is
   *  stable for the session. */
  private async _changeLocalPaths(
    id: string,
    depotFiles: readonly string[],
  ): Promise<Map<string, string>> {
    if (depotFiles.length === 0) return new Map()
    const json = await this._cache.wrap(P4CacheNs.changeDetailPaths, id, async () => {
      const map = await this._whereLocalPaths(depotFiles, INTERACTIVE_EXEC)
      return JSON.stringify([...map])
    })
    return json === undefined ? new Map() : new Map(JSON.parse(json) as [string, string][])
  }

  /** Resolve depot → local paths for a batch of files (`p4 where`). Cached (ttl)
   *  keyed on the sorted depot-file set so repeated lookups reuse one query.
   *  Defaults to background priority — the one background caller is the
   *  apply-committed-change mutation; the graph/Swarm read callers pass
   *  {@link INTERACTIVE_EXEC} (a sub-second metadata read). */
  private async _whereLocalPaths(
    depotFiles: readonly string[],
    options?: P4ExecOptions,
  ): Promise<Map<string, string>> {
    return (await this._whereLocalPathsResult(depotFiles, options)).paths
  }

  /**
   * {@link _whereLocalPaths} with the failure surfaced. An empty map is
   * ambiguous on its own: `where` exits 0 with zero records when none of the
   * depot paths map into this client's view, which on a real shared server is
   * the common case rather than an error (files opened by others usually live on
   * other branches). A caller that treats "no local paths" as a failed lookup
   * would then never publish anything at all.
   */
  private async _whereLocalPathsResult(
    depotFiles: readonly string[],
    options?: P4ExecOptions,
  ): Promise<{ paths: Map<string, string>; ok: boolean }> {
    if (depotFiles.length === 0) return { paths: new Map(), ok: true }
    const key = [...depotFiles].sort().join('\n')
    const json = await this._cache.wrap(P4CacheNs.where, key, async () => {
      // Batch the depot paths so a large set (a changelist with tens of thousands
      // of files) can't overflow the OS command-line limit (`ENAMETOOLONG`); each
      // batch's records merge into one map. A failed batch fails the whole lookup.
      const merged = new Map<string, string>()
      for (const batch of chunkByLength(depotFiles)) {
        const res = await this._p4.execRecords(['where', ...batch], options)
        if (res.result.exitCode !== 0) return undefined
        for (const [depot, local] of parseWhereLocalPaths(res.records)) merged.set(depot, local)
      }
      return JSON.stringify([...merged])
    })
    if (json === undefined) return { paths: new Map(), ok: false }
    return { paths: new Map(JSON.parse(json) as [string, string][]), ok: true }
  }

  /**
   * Print a file revision's content (`p4 print -q <spec>`) for the diff editor,
   * or empty string when the spec is null (an added/deleted side) or print fails.
   * A concrete `#revision` is immutable and cached. A pending shelf selected by
   * `@=change` can be replaced in place, so it must bypass the persistent cache —
   * unless the caller marks it `immutable` (a Swarm archive shelf, which is a
   * content-addressed snapshot that can never be re-shelved).
   */
  async printRevision(spec: string | null, immutable = false): Promise<string> {
    if (!spec) return ''
    return (await this.printRevisionResult(spec, immutable)).content
  }

  /**
   * {@link printRevision} variant that reports WHY the content is empty, for the
   * Swarm review diff: a genuinely empty revision and a failed print must not be
   * indistinguishable (an empty string fed to the renderer's size-based routing
   * reads as a 0-byte file).
   */
  async printRevisionResult(
    spec: string,
    immutable = false,
  ): Promise<{ content: string; error?: string }> {
    // Read via depot syntax with no client (`noClient`), so a file not mapped in
    // the current client's view still prints — the out-of-workspace Swarm diff
    // case. A shelf spec (`@=change`) can be re-shelved in place, so it bypasses
    // the persistent cache; a concrete `#revision` is immutable and cached.
    if (!immutable && spec.includes('@=')) {
      const res = await this._p4.exec(['print', '-q', spec], {
        ...INTERACTIVE_CONTENT_EXEC,
        noClient: true,
      })
      if (res.exitCode !== 0) {
        this._log?.(`[perforce] print ${spec} failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
        return {
          content: '',
          error: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})`,
        }
      }
      return { content: res.stdout }
    }
    const { value, error } = await this._cache.wrapWithError(P4CacheNs.print, spec, async () => {
      this._log?.(`[perforce] print ${spec} (cache miss, p4 print)`)
      const res = await this._p4.exec(['print', '-q', spec], {
        ...INTERACTIVE_CONTENT_EXEC,
        noClient: true,
      })
      if (res.exitCode !== 0) {
        this._log?.(`[perforce] print ${spec} failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
        // Failures stay out of the print cache — a transient p4 failure must be
        // retried on the next request, not replayed forever.
        return { error: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})` }
      }
      return { value: res.stdout }
    })
    if (value !== undefined) return { content: value }
    return { content: '', error: error ?? 'p4 print failed' }
  }

  /**
   * One side of a multi-file review, classified in-band. The raw byte cap makes
   * an oversized revision a `too-large` result instead of a multi-gigabyte string
   * crossing the wire; NUL bytes make it `binary`; a null spec is a genuinely
   * absent side (`missing`), distinct from an empty file.
   */
  async printRevisionForReview(
    spec: string | null,
    maxBytes = MAX_REVIEW_CONTENT_BYTES,
  ): Promise<ChangeSideContent> {
    if (!spec) return { kind: 'missing' }
    let res: { stdout: Buffer; stderr: string; exitCode: number; truncated?: boolean }
    try {
      res = await this._p4.execBinary(['print', '-q', spec], {
        ...INTERACTIVE_CONTENT_EXEC,
        noClient: true,
        maxOutputBytes: maxBytes,
      })
    } catch (err) {
      return { kind: 'unavailable', reason: (err as Error).message }
    }
    if (res.truncated) return { kind: 'too-large' }
    if (res.exitCode !== 0) {
      this._log?.(`[perforce] print ${spec} failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
      return {
        kind: 'unavailable',
        reason: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})`,
      }
    }
    if (res.stdout.byteLength > maxBytes) return { kind: 'too-large' }
    if (isBinaryBytes(res.stdout)) return { kind: 'binary' }
    return { kind: 'text', text: res.stdout.toString('utf8') }
  }

  /**
   * Print a file revision's content as raw bytes (`p4 print -q <spec>`), for
   * binary files (e.g. xlsx) that UTF-8 decoding would corrupt. Returns an empty
   * buffer when the spec is null (an added/deleted side) or print fails. Like
   * `printRevision`, a pending `@=change` shelf bypasses the cache unless the
   * caller marks it `immutable`; cached bytes are base64-encoded into the string
   * cache under a `bytes:` key prefix so they never collide with decoded text.
   */
  async printRevisionBytes(spec: string | null, immutable = false): Promise<Buffer> {
    if (!spec) return Buffer.alloc(0)
    return (await this.printRevisionBytesResult(spec, immutable)).bytes
  }

  /**
   * {@link printRevisionBytes} variant that reports WHY the bytes are empty — see
   * {@link printRevisionResult}.
   */
  async printRevisionBytesResult(
    spec: string,
    immutable = false,
  ): Promise<{ bytes: Buffer; error?: string }> {
    const fetch = async (): Promise<{ bytes?: Buffer; error?: string }> => {
      const res = await this._p4.execBinary(['print', '-q', spec], {
        ...INTERACTIVE_CONTENT_EXEC,
        noClient: true,
      })
      if (res.exitCode !== 0) {
        this._log?.(`[perforce] print ${spec} failed (exit ${res.exitCode}): ${res.stderr.trim()}`)
        // Failures stay out of the print cache — a transient p4 failure must be
        // retried on the next request, not replayed forever.
        return { error: firstStderrLine(res.stderr) ?? `p4 print failed (exit ${res.exitCode})` }
      }
      return { bytes: res.stdout }
    }
    if (!immutable && spec.includes('@=')) {
      const { bytes, error } = await fetch()
      if (error !== undefined || bytes === undefined)
        return { bytes: Buffer.alloc(0), error: error ?? 'p4 print failed' }
      return { bytes }
    }
    const { value, error } = await this._cache.wrapWithError(
      P4CacheNs.print,
      `bytes:${spec}`,
      async () => {
        this._log?.(`[perforce] print ${spec} (cache miss, p4 print bytes)`)
        const { bytes, error: fetchError } = await fetch()
        if (fetchError !== undefined || bytes === undefined)
          return { error: fetchError ?? 'p4 print failed' }
        return { value: bytes.toString('base64') }
      },
    )
    if (value === undefined) return { bytes: Buffer.alloc(0), error: error ?? 'p4 print failed' }
    return { bytes: Buffer.from(value, 'base64') }
  }

  /**
   * Start a low-frequency background refresh every `seconds` (0 / negative
   * disables). Perforce state lives on the server with no FS watcher, so polling
   * is the only way to catch changes made outside the editor — kept opt-in and
   * infrequent (default off) so it doesn't hammer the server. A minimum floor of
   * 10s guards against a misconfigured tiny interval.
   */
  startPolling(seconds: number): void {
    this.stopPolling()
    if (!Number.isFinite(seconds) || seconds <= 0) return
    const ms = Math.max(10, seconds) * 1000
    this._pollTimer = setInterval(() => {
      if (!this._disposed) void this.refresh()
    }, ms)
    this._log?.(`[perforce] polling ${this._clientName} every ${Math.round(ms / 1000)}s`)
  }

  stopPolling(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = undefined
    }
  }

  dispose(): void {
    this._disposed = true
    this.stopPolling()
    // Drop any pending scan-progress throttle timer so dispose leaves no dangling
    // emit behind (the in-flight scan's own finally also clears it once settled).
    if (this._scanProgressTimer !== undefined) {
      clearTimeout(this._scanProgressTimer)
      this._scanProgressTimer = undefined
    }
    this._scanProgress = undefined
    if (this._syncProgressTimer !== undefined) {
      clearTimeout(this._syncProgressTimer)
      this._syncProgressTimer = undefined
    }
    this._syncProgress = undefined
    // A disposed client must not re-arm timers from a late release, and the
    // counters have nothing left to describe.
    this._externalSuspendCount = 0
    this._syncDiskWrites = 0
    this._syncDroppedEvents = 0
    // Release the OS sampler processes explicitly: their own end-of-life depends
    // on observing p4 exit, which a shutdown mid-sync may outrun.
    this._stopSyncIoProbes()
    // A coalesced drift assignment must never fire into a disposed client either.
    if (this._driftApplyTimer !== undefined) {
      clearTimeout(this._driftApplyTimer)
      this._driftApplyTimer = undefined
    }
    // Release the external-change watcher and its debounce timer: a pending
    // coalesced flush must never fire into a disposed client, and the watcher
    // subscriptions must not outlive it.
    if (this._externalChangeTimer !== undefined) {
      clearTimeout(this._externalChangeTimer)
      this._externalChangeTimer = undefined
    }
    this._externalChangePending.clear()
    this._externalChangeOverflow = false
    this._externalReinvalidateAll = false
    this._externalStreamPaths = 0
    this._externalBudgetStartedAt = Number.NEGATIVE_INFINITY
    this._externalLastEventAt = Number.NEGATIVE_INFINITY
    this._externalReinvalidatePaths.clear()
    this._externalPatchedPaths.clear()
    for (const sub of this._watcherSubscriptions.splice(0)) sub.dispose()
    try {
      this._workingTreeWatcher?.dispose()
    } catch {
      // ignore
    }
    this._workingTreeWatcher = undefined
    // In-flight cancellable p4 spawns (a held reconcile batch, a submit) would
    // otherwise outlive the client and hang until the SpawnWatchdog kills them
    // — abort them so dispose settles them now. The disposed flag makes their
    // aftermath a no-op.
    for (const source of this._cancelSources.splice(0)) source.abort()
    this._cancelEpoch++
    this._cache.clear()
    for (const live of this._groups.values()) live.dispose()
    this._groups.clear()
    this._resolveGroup.dispose()
    this._reconcileGroup.dispose()
    if (this._scopeRecheckTimer !== undefined) {
      clearTimeout(this._scopeRecheckTimer)
      this._scopeRecheckTimer = undefined
    }
    this._onScopeBlocked = undefined
    this._sc.dispose()
    this._changeListeners.clear()
  }
}
