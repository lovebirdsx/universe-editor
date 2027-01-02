/*---------------------------------------------------------------------------------------------
 *  E2E probe contract.
 *
 *  The probe is a renderer-side test hook exposed on `window.__E2E__` (main world)
 *  ONLY when the application is launched with the `UNIVERSE_E2E=1` environment
 *  variable. The main process forwards that signal to preload via
 *  `webPreferences.additionalArguments`, and the renderer installs the probe
 *  after the lifecycle reaches `Ready`.
 *
 *  See:
 *    - apps/editor/src/main/index.ts          (env → additionalArguments)
 *    - apps/editor/src/preload/index.ts       (argv → window.__UNIVERSE_E2E_ENABLED__)
 *    - apps/editor/src/renderer/e2e/probe.ts  (probe installation)
 *--------------------------------------------------------------------------------------------*/

export const E2E_PROBE_ARGV_FLAG = '--enable-e2e-probe'
export const E2E_PROBE_ENABLED_KEY = '__UNIVERSE_E2E_ENABLED__'
export const E2E_PROBE_KEY = '__E2E__'
export const DISPOSABLE_LEAK_REPORT_KEY = '__disposable_leak_report__'

export interface E2EDisposableLeakReport {
  readonly count: number
  readonly details: string
}

export type E2ELifecyclePhase = 'Starting' | 'Ready' | 'Restored' | 'Eventually'

/** Configuration layer names, ordered low → high priority (mirrors ConfigurationTarget). */
export type E2EConfigTarget =
  | 'default'
  | 'vscodeUser'
  | 'user'
  | 'vscodeWorkspace'
  | 'project'
  | 'memory'

export interface E2EStatusBarEntry {
  readonly id: string
  readonly text: string
  readonly alignment: 'left' | 'right'
  readonly icon?: string
  readonly tooltip?: string
  /** Semantic entry id (`IStatusBarEntry.id`), surfaced as `data-testid="statusbar-entry-<entryId>"`. */
  readonly entryId?: string
  /** Theme color id of the entry background (e.g. 'statusBarItem.remoteBackground'). */
  readonly backgroundColor?: string
}

export interface E2EUpdateState {
  readonly status: string
  readonly currentVersion: string
  readonly version?: string
  readonly percent?: number
  readonly error?: string
  /** `'important'` when the release is flagged for background download. */
  readonly urgency?: string
}

export interface E2ELayoutSizes {
  readonly sidebar: number
  readonly secondarySidebar: number
  readonly panel: number
}

export interface E2EEditorGroupLayout {
  /** String form of the group id — matches the DOM `data-group-id` attribute. */
  readonly id: string
  readonly active: boolean
  /** Flex weight inside the grid tree (unit-less; only ratios are meaningful). */
  readonly flexSize: number
  /** Pixels derived from the container size the renderer reported; 0 until then. */
  readonly width: number
  readonly height: number
}

export interface E2EEditorGroupsLayout {
  readonly orientation: 'horizontal' | 'vertical'
  readonly containerWidth: number
  readonly containerHeight: number
  /** Visual order (top-left to bottom-right): index 0 is the leftmost/topmost group. */
  readonly groups: readonly E2EEditorGroupLayout[]
}

export interface E2EEditorLayoutInfo {
  /** String form of the group id, matching `getEditorGroupEditorUris`. */
  readonly groupId: string
  readonly uri?: string
  /** Monaco's last applied layout size (what it writes to `.monaco-editor`). */
  readonly layout: { readonly width: number; readonly height: number }
  /** The container ElementSizeObserver measures (the `editor.create` container). */
  readonly container: { readonly width: number; readonly height: number }
  /** True when the editor's DOM lives in an auxiliary document. */
  readonly auxiliary: boolean
}

export interface E2EOpenWindow {
  readonly id: number
  /** Workspace folder fsPath, or null for an empty window. */
  readonly folder: string | null
  readonly name: string | null
}

export interface E2EMarkerRelatedInformation {
  readonly message: string
  readonly uri: string
}

export interface E2EMarker {
  readonly message: string
  /** Monaco MarkerSeverity: 8 Error, 4 Warning, 2 Info, 1 Hint. */
  readonly severity: number
  readonly startLineNumber: number
  readonly relatedInformation?: readonly E2EMarkerRelatedInformation[]
}

/** One toast/center notification as surfaced by the renderer notification service. */
export interface E2ENotification {
  readonly message: string
  readonly severity: 'info' | 'warning' | 'error'
  readonly actions: readonly string[]
}

/** One desktop notification an extension asked the renderer bridge to raise. */
export interface E2ESystemNotification {
  readonly title: string
  readonly body: string
}

/** One code action offered at a range (title + optional kind + whether it carries an edit). */
export interface E2ECodeAction {
  readonly title: string
  readonly kind?: string
  readonly hasEdit: boolean
}

/** A decoration currently painted on a document model (monaco's internal
 *  decorations included — filter by className / glyphMarginClassName to find
 *  extension-contributed ones). */
export interface E2EEditorDecoration {
  readonly startLineNumber: number
  readonly startColumn: number
  readonly endLineNumber: number
  readonly endColumn: number
  readonly className?: string
  readonly glyphMarginClassName?: string
  readonly description?: string
}

/** One dirty-diff change region and the surfaces its decoration paints on. */
export interface E2EDirtyDiffDecoration {
  readonly kind: 'added' | 'modified' | 'deleted'
  readonly startLineNumber: number
  readonly endLineNumber: number
  readonly hasOverviewRuler: boolean
  /** Concrete CSS color handed to monaco — never a ThemeColor reference. */
  readonly overviewRulerColor?: string
  readonly hasMinimap: boolean
  readonly minimapColor?: string
}

/**
 * A file's full SCM decoration as painted on its Explorer row: the badge
 * letter/colour derived from its resource group (local changes) plus the
 * supplementary grey-text description pushed by the provider (server-side
 * condition). The probe returns null when the file has no decoration at all —
 * a clean file asserting zero decoration is itself a scenario — and an object
 * without `description` when it has a letter but no grey text.
 */
export interface E2EScmDecoration {
  /** Badge letter (files only; untracked reads as 'U'). */
  readonly letter?: string
  /** Supplementary grey text rendered after the label (server-side condition). */
  readonly description?: string
  /** Tooltip contributed by the resource group decoration (local changes). */
  readonly tooltip?: string
  /** Tooltip contributed by the supplementary grey text. Kept separate from
   *  `tooltip` because the row renders both — a file can be locally changed AND
   *  in a server-side condition, and each producer keeps its own detail. */
  readonly descriptionTooltip?: string
  /** Concrete CSS color the file name/badge is painted with. */
  readonly color?: string
}

/**
 * One on-demand working-tree hint — the "uncollected changes" badge an Explorer
 * row carries for disk changes the provider hasn't published through its resource
 * groups yet (e.g. a Perforce file modified but never `p4 edit`-ed). Mirrors
 * `IWorkingTreeHint`. The probe returns null when the file has no hint: either
 * it is clean/off-host or the on-demand query hasn't resolved yet (specs poll).
 */
export interface E2EWorkingTreeHint {
  /** Badge letter (Perforce reconcile drift reuses the git action letter with an
   *  `R` prefix, e.g. 'RM' for a modified-but-unopened file). */
  readonly letter: string
  /** Concrete CSS color the file name/badge is painted with. */
  readonly color: string
  readonly tooltip?: string
  readonly strikeThrough?: boolean
}

/**
 * Ctrl+Tab / Ctrl+P recency 列表的一项（`IRecentTargetsService.getRecentTargets`）。
 * `id` 是目标自己的身份而非 pick id：视图给 viewId（= `focusedView` 的值），编辑器给
 * `EditorInput.id`（= `getActiveEditorUri()` 的值）。
 */
export interface E2ERecentTarget {
  readonly kind: 'editor' | 'view'
  readonly id: string
}

/** One top-level node of an extension-contributed tree view. */
export interface E2ETreeItem {
  readonly label: string
  readonly collapsibleState: 0 | 1 | 2
}

/** One timeline entry for a resource (provider-flattened). */
export interface E2ETimelineItem {
  readonly label: string
  readonly timestamp?: number
  readonly contextValue?: string
}

/** One extension-contributed MCP server resolved from `contributes.mcpServers`. */
export interface E2EContributedMcpServer {
  readonly name: string
  readonly command: string
}

/** One user-installed extension's identifier + version (version-selection assertions). */
export interface E2EInstalledExtension {
  readonly identifier: string
  readonly version: string
}

/** A pending marketplace update as reported by the management service. */
export interface E2EExtensionUpdate {
  readonly identifier: string
  readonly fromVersion: string
  readonly toVersion: string
}

/** The Extensions view's in-view notification strip, flattened for assertions. */
export interface E2EExtensionNotification {
  readonly kind: string
  readonly severity: string
  readonly message: string
  /** Action button labels, in render order. */
  readonly actions: readonly string[]
}

export interface E2EAiDebugRecord {
  readonly id: string
  readonly purpose?: string
  readonly modelId: string
  readonly status: string
  readonly responsePreview: string
}

/** Outcome of a bug-recording export, as reported back to a spec. */
export interface E2EBugRecordingResult {
  readonly zipPath: string
  readonly eventCount: number
  readonly screenshotCount: number
  readonly zipSizeBytes: number
}

export interface E2EBugRecordingStatus {
  readonly state: 'idle' | 'recording'
  readonly startedAt?: number
}

/** One resolved AI model as reported by the model service (three-segment id + metadata). */
export interface E2EAiModelInfo {
  readonly id: string
  readonly providerId: string
  readonly protocol: string
  readonly channelModel: string
  readonly vendor?: string
  readonly name: string
  readonly family: string
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  /** Per-million-token rate, present only when the provider declares a pricing source. */
  readonly pricing?: { readonly input: number; readonly output: number; readonly currency?: string }
  /** Which kind of source produced {@link pricing}: the built-in catalog or a gateway table. */
  readonly pricingOrigin?: string
}

/** One provider-configuration problem surfaced while resolving `providers[]`. */
export interface E2EAiProviderIssue {
  readonly providerId: string
  readonly reason: string
  readonly fatal: boolean
  readonly detail?: string
}

/** JSON-compatible per-model configuration value (mirrors AiModelConfigurationValue). */
export type E2EAiModelConfigurationValue =
  | string
  | number
  | boolean
  | readonly E2EAiModelConfigurationValue[]
  | { readonly [key: string]: E2EAiModelConfigurationValue }

export type E2EAiModelConfiguration = Readonly<Record<string, E2EAiModelConfigurationValue>>

/** A single-layer provider entry to persist into aiSettings.json (mirrors AiProviderEntry).
 * A `protocolMap` value is either a bare wire name or the object form the
 * model-declaration editor writes when the wire name and knowledge-base key differ.
 */
export interface E2EAiProviderEntry {
  readonly id: string
  readonly extends?: string
  readonly label?: string
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly defaultProtocol?: string
  readonly protocolMap?: Readonly<Record<string, readonly E2EAiProtocolModelRef[]>>
  readonly pricingSource?: E2EAiRemoteSourceSpec
  readonly usageSource?: E2EAiRemoteSourceSpec
}

export type E2EAiProtocolModelRef =
  | string
  | {
      /** Wire name the endpoint expects. */
      readonly id?: string
      /** Knowledge-base key metadata is read from. */
      readonly ref?: string
      readonly capabilities?: Readonly<Record<string, boolean>>
    }

/**
 * One user knowledge entry persisted under aiSettings.json `models` (mirrors
 * AiModelKnowledge). Merged field-by-field over the built-in entry of the same key.
 */
export interface E2EAiModelKnowledge {
  readonly name?: string
  readonly family?: string
  readonly vendor?: string
  readonly nativeProtocol?: string
  readonly maxInputTokens?: number
  readonly maxOutputTokens?: number
  readonly capabilities?: Readonly<Record<string, boolean>>
  readonly supportsReasoningEffort?: readonly string[]
}

export interface E2EAiRemoteSourceSpec {
  readonly id: string
  readonly options?: Readonly<Record<string, unknown>>
}

export interface E2EStartupPhase {
  readonly label: string
  readonly from: string
  readonly to: string
  readonly duration: number
}

export interface E2EStartupMetrics {
  readonly totalTime: number
  readonly phases: readonly E2EStartupPhase[]
}

/** One createSession handshake attempt, mirroring the renderer's
 *  `SessionCreateProfile` (see AcpSessionCreateProfiler). */
export interface E2EAcpSessionCreateProfile {
  readonly agentId: string
  readonly startedAt: number
  readonly steps: ReadonlyArray<{ readonly name: string; readonly at: number }>
  readonly endedAt?: number
  readonly failed?: string
  readonly pooledConnection: boolean
}

/** One hunk as the change tracker records it (same shape as `DiffHunk`). */
export interface E2ESessionChangeHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}

/** One tracked file in a session's change shard, as held in memory. */
export interface E2ESessionChangeFile {
  readonly path: string
  readonly origin: 'agent' | 'watched'
  /** Rollback batches currently retained (0 after a rewind or a load prune). */
  readonly batchCount: number
  readonly hasBaseline: boolean
  readonly baselineSource?: 'reported' | 'git'
  readonly created: boolean
  readonly ignored: boolean
}

export interface E2ESessionChangesSnapshot {
  readonly sessionId: string
  readonly files: readonly E2ESessionChangeFile[]
  /** Serialized bytes the tracker attributes to this session. */
  readonly bytes: number
}

export interface E2ESessionChangeImpact {
  readonly filesChanged: readonly string[]
  readonly insertions: number
  readonly deletions: number
}

/** One outbound frame observed by the renderer IPC bootstrap (shape only, never a body). */
export interface E2EIpcFrameObservation {
  readonly type: string
  readonly channel: string
  readonly name: string
  readonly id: number
  readonly bytes: number
  readonly startTime: number
  readonly durationMs: number
}

/** Cumulative outbound-encode diagnostics since the last reset. */
export interface E2EIpcEncodeStats {
  readonly count: number
  /** Frames at or above the 4MiB large-frame line. */
  readonly largeCount: number
  /** Frames whose synchronous encode took at least 5ms. */
  readonly slowCount: number
  readonly largestBytes: number
  readonly largest: E2EIpcFrameObservation | null
  /**
   * Successful encodes by frame kind and target, keyed `${type}:${channel}:${name}`
   * (e.g. `request:sessionChangesStore:write`). Cumulative since the last reset and
   * never evicted, unlike `recent`, so it can prove a call crossed the wire after
   * the ring rolled over.
   */
  readonly countByTarget: Readonly<Record<string, number>>
  /** Most recent observations, newest last (bounded ring). */
  readonly recent: readonly E2EIpcFrameObservation[]
}

/** One recorded slow interaction (≥ warn threshold) with its decomposition and
 *  attribution — the rows of the Interaction Performance report's slowest table. */
export interface E2EInteractionPerfSlowEntry {
  readonly label: string
  readonly durationMs: number
  /** performance.now() timebase — the same axis page.evaluate(performance.now) reads,
   *  so a spec can bucket entries into the scenario window that produced them. */
  readonly startTime: number
  readonly eventTypes: readonly string[]
  readonly decomposition: {
    readonly inputDelayMs: number
    readonly processingMs: number
    readonly presentationDelayMs: number
  }
  /** recordPerfPhase samples overlapping the interaction window. */
  readonly phases: readonly {
    readonly name: string
    readonly startTime: number
    readonly duration: number
  }[]
  /** Long-animation-frame samples overlapping the window, with script attribution. */
  readonly loafs: readonly {
    readonly startTime: number
    readonly duration: number
    readonly blockingDuration: number
    readonly scripts: readonly {
      readonly invoker: string
      readonly sourceUrl: string
      readonly sourceFunctionName: string
      readonly durationMs: number
    }[]
  }[]
  readonly context: { readonly target: string; readonly editor: string }
}

/** One cache's contribution to a forced memory release; see
 *  E2EProbe.getMemoryPressure. */
export interface E2EMemoryRelease {
  readonly id: string
  readonly freed: number
  readonly error?: string
}

/**
 * Renderer memory watermark state, plus the result of forcing a release. Exists so a
 * spec can prove the two assumptions the watermark design rests on: that
 * `performance.memory` is readable inside a real Electron renderer, and that the caches
 * registered themselves as releasers.
 */
export interface E2EMemoryPressure {
  /** `normal` | `elevated` | `critical`. */
  readonly level: string
  /** One-line summary the service writes to the log. */
  readonly describe: string
  readonly releaserIds: readonly string[]
  /** Raw V8 heap reading, or null when `performance.memory` is unavailable. */
  readonly usedBytes: number | null
  readonly limitBytes: number | null
  /** What the forced release at `level` freed. Empty when nothing could be given back. */
  readonly release: readonly E2EMemoryRelease[]
  /** Bytes the forced release returned in total. */
  readonly releasedBytes: number
}

/**
 * Where the window's heap-snapshot round stands, straight from `IDiagnosticsService`
 * (`getHeapSnapshotStatus`). Read-only: a spec cannot start, stop or configure a round
 * through it — the command and its consent dialog are the only way in, which is the
 * behaviour a spec is meant to exercise. Here so a spec can tell "the round is armed and
 * waiting for a stable baseline" from "the round ended, because the window reloaded"
 * without scraping log files for the reason.
 */
export interface E2EHeapSnapshotStatus {
  /** True while a round is armed for this window. */
  readonly active: boolean
  /** `off` | `baseline` | `watching` | `capturing` | `stopped`. */
  readonly phase: string
  /** Capture calls made this round (failures included, since they froze the window too). */
  readonly attempts: number
  readonly attemptLimit: number
  /** Capture calls made since the app started; stopping a round does not reset it. */
  readonly appAttempts: number
  readonly appAttemptLimit: number
  /** Snapshot files this round wrote. */
  readonly artifacts: number
  readonly bytes: number
  /** Why the round ended, or the last decision that kept it from capturing. */
  readonly code?: string
  /** Measurements only (counts, seconds, MB) — never paths or snapshot content. */
  readonly detail?: string
}

/** One replayed reading; see E2EProbe.driveMemoryReminder. */
export interface E2EMemoryReminderSample {
  /** Offset from the start of the replay — the replay is its own timeline. */
  readonly afterMs: number
  /** `normal` | `elevated` | `critical`. */
  readonly level: string
  readonly usedBytes: number
}

/** What the policy decided about one replayed reading. */
export interface E2EMemoryReminderDecision {
  readonly remind: boolean
  /** `remind` | `at-normal` | `observation-gap` | `reminded` | `cooldown` | `too-brief`. */
  readonly reason: string
  /** Present when `remind`: how long the heap has been high. */
  readonly sustainedMs?: number
  /** Present when `remind`: the reading the pause estimate was made from. */
  readonly usedBytes?: number
}

/** The reminder state after a replay, for asserting the stretch was measured as intended. */
export interface E2EMemoryReminderState {
  readonly sustainedSince: number | null
  readonly lastSampleAt: number | null
  readonly reminded: boolean
  readonly lastRemindedAt: number | null
}

/**
 * Renderer work counters; see E2EProbe.getHeapFlowCounters. The three dimensions stay
 * separate on purpose — `flow` is a process total, `gauge` an absolute reading,
 * `codeHtmlBytes` a resident total — because each answers a different question about
 * what a stream cost.
 */
export interface E2EHeapFlowCounters {
  /**
   * Calls and characters per counted operation, accumulated since process start.
   * Difference two readings to get an interval. Deliberately not the drained view the
   * heap sampler consumes: that one clears on read, so a spec sharing it would lose
   * whatever a 5-second sample took first.
   */
  readonly flow: ReadonlyArray<{
    readonly name: string
    readonly calls: number
    readonly chars: number
  }>
  /** Absolute readings written by the most recent render. */
  readonly gauge: ReadonlyArray<{ readonly name: string; readonly value: number }>
  /** Bytes of tokenized code HTML currently held by mounted code blocks. */
  readonly codeHtmlBytes: number
}

/**
 * 文档镜像管道此刻持有的载荷（`DocumentSyncStats.read()`），单位是**字符**。
 *
 * `openChars` 是镜像文档的**长度**（`getValueLength()`，不是正文），`pendingChars` /
 * `inflightChars` 是还没 ack 的积压增量与在途批次——也就是堆报告里 `docSync` holder 计入的
 * 那部分。
 */
export interface E2EDocumentSyncStats {
  readonly openDocs: number
  readonly openChars: number
  readonly pendingDocs: number
  readonly pendingDeltas: number
  readonly pendingChars: number
  readonly inflightDocs: number
  readonly inflightChars: number
  /** 已欠整篇推送的文档数。 */
  readonly fullDocs: number
}

/**
 * 活动文件编辑器缓冲区的内容指纹（FNV-1a，按 UTF-16 code unit）。
 *
 * 比对「模型与磁盘一致」不能靠把正文搬过桥：一份 10MB 的缓冲区不该为了比对而整体序列化进
 * node 侧。spec 用同一算法从磁盘内容算出期望值，两边只交换两个数。
 */
export interface E2ETextDigest {
  readonly length: number
  readonly hash: number
}

/** Session snapshot of the interaction-responsiveness floor; see
 *  E2EProbe.getInteractionPerfSummary. */
export interface E2EInteractionPerfSummary {
  /** Wall-clock epoch ms (Date.now) when the monitoring session started. */
  readonly startedAt: number | undefined
  /** Event Timing samples seen (≥16ms), deduped interactions + non-interactions. */
  readonly totalSampleCount: number
  /** Deduped user interactions (interactionId ≠ 0). */
  readonly interactionCount: number
  /** Interactions at or past the warn threshold. */
  readonly slowCount: number
  /** Per event-type aggregation for deduped interactions. */
  readonly byType: Readonly<
    Record<string, { count: number; maxMs: number; p95Ms: number; p99Ms: number }>
  >
  /** Long-animation-frame entries observed. */
  readonly loafCount: number
  /** Slowest recorded interactions (capped), slowest first. */
  readonly slowest: readonly E2EInteractionPerfSlowEntry[]
}

/**
 * Runtime state of the TS semantic-highlighting chain at a probed position (see
 * E2EProbe.getSemanticTokenDebug). All fields optional so the `no-model` early
 * return can carry just `error`.
 */
export interface E2ESemanticTokenDebug {
  error?: string
  providerCount?: number
  legend?: { tokenTypes: readonly string[]; tokenModifiers: readonly string[] }
  directTokenCount?: number
  semanticHighlightingSetting?: unknown
  foreground?: number
  foregroundHex?: string
  className?: string
  grammarClassName?: string
  languageId?: string
}

/**
 * Style resolution of the active color theme's semanticTokenColors chain (see
 * E2EProbe.getSemanticTokenStyleDebug). `style` is what
 * ColorThemeData.getTokenStyleMetadata returns for the given classifier (hex
 * foreground, four booleans) — undefined when no rule matches at all.
 * `semanticHighlighting` mirrors the semantic clone's flag inside Monaco
 * (resolved from `editor.semanticHighlighting.enabled` by the semantic theme
 * bridge; null until the bridge has injected its clone).
 */
export interface E2ESemanticTokenStyleDebug {
  style?: {
    foreground?: string
    bold?: boolean
    italic?: boolean
    underline?: boolean
    strikethrough?: boolean
  }
  semanticHighlighting: boolean | null
}

/**
 * Runtime state of the TS CodeLens chain at a probed position (see
 * E2EProbe.getCodeLensDebug). All fields optional so early returns can carry
 * just `error`.
 */
export interface E2ECodeLensDebug {
  error?: string
  providerCount?: number
  /** Number of lenses provideCodeLenses returned for the whole document. */
  lensCount?: number
  /** Command id after resolveCodeLens on the lens covering the probed line (empty
   *  when that lens has no command). */
  resolvedCommandId?: string
  /** Command title after resolve (e.g. "2 references"). */
  resolvedCommandTitle?: string
}

/** One CodeLens Monaco's own controller has computed + rendered for the active
 *  editor (the on-screen truth, not a direct provider call). */
export interface E2ERenderedCodeLens {
  /** 1-based line the lens sits above. */
  readonly line: number
  /** Resolved command id (empty until the viewport resolve fills it in). */
  readonly commandId: string
  /** Resolved command title, e.g. "1 reference". */
  readonly title: string
}

/** stat result for an arbitrary resource (any scheme, incl. remote-ssh). */
export interface E2EResourceStat {
  readonly resource: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly size: number
}

/** One filesystem change event buffered by the watcher probe. */
export interface E2EWatchedChangeEvent {
  readonly type: string
  readonly resource: string
}

/**
 * Snapshot of the shared file clipboard (main-process owned, so every window
 * reads the same one). `source: 'internal'` means the editor wrote the clipboard
 * itself and still owns it — the resources are the original high-fidelity URIs
 * (a remote-ssh URI survives in the snapshot even though the OS clipboard only
 * got a materialized local path).
 */
export interface E2EFileClipboardSnapshot {
  readonly resources: readonly { readonly resource: string; readonly isDirectory: boolean }[]
  readonly isCut: boolean
  readonly source: 'internal' | 'os'
}

/** Connection-state enum surfaced by the remote-status probe (string union DTO). */
export type E2ERemoteConnectionState =
  | 'idle'
  | 'deploying'
  | 'forwarding'
  | 'handshaking'
  | 'connected'
  | 'reconnecting'
  | 'failed'
  | 'disposed'

/** Per-authority remote-connection status, as reported by the main process. */
export interface E2ERemoteConnectionStatus {
  readonly authority: string
  readonly state: E2ERemoteConnectionState
  readonly errorMessage?: string
}

/**
 * A link the terminal's file-link provider reports for a given buffer row, with
 * the range it hands to xterm. `startX`/`startY` are xterm's 1-based inclusive
 * coordinates; `endY` is the 1-based row and `endX` the count of columns the
 * link occupies on it (equivalently: the 1-based inclusive end column). xterm
 * draws the underline straight from these, so a spec can only tell a correctly-
 * underlined wrapped link from a mis-mapped one by reading them.
 */
export interface E2ETerminalLink {
  readonly text: string
  readonly startX: number
  readonly startY: number
  readonly endX: number
  readonly endY: number
}

/**
 * Terminal Vim Normal state, read from the terminal's Normal-mode controller.
 * `cursor` is the virtual cursor on the physical buffer (1-based line, 1-based
 * string column); `visual` mirrors an active Visual selection. `normal` is
 * false while the shell owns the keyboard, so a spec can assert mode
 * transitions as well as cursor movement.
 */
export interface E2ETerminalVimState {
  readonly surfaceKey: string
  readonly normal: boolean
  readonly mode: 'normal' | 'visual' | 'visual-line' | 'visual-block'
  readonly cursor: { readonly line: number; readonly column: number }
  readonly visual: {
    readonly mode: 'visual' | 'visual-line' | 'visual-block'
    readonly anchor: { readonly line: number; readonly column: number }
    readonly cursor: { readonly line: number; readonly column: number }
  } | null
}

/**
 * Snapshot of a Monaco editor's find widget (the Ctrl+F overlay), read from its
 * find controller rather than from rendered DOM.
 */
export interface E2EFindWidgetState {
  readonly isRevealed: boolean
  /** Total matches for the current search string; 0 when none. */
  readonly matchesCount: number
  /** 1-based index of the highlighted match, or `null` when there is none. */
  readonly currentMatch: number | null
  readonly searchString: string
}

/**
 * `startOutlineRetentionProbe()` 之后 Outline 视图被要求渲染的代际的弱引用读数。
 * 只计数：探针只存 `WeakRef`、从不强引用，所以这里还活着的代际一定是被窗口里别的
 * 东西持有着——正是「回调链钉住每一代历史渲染」这个缺陷。要在强制回收之后读（见
 * `armGcControl`），并比较两段更新：有界的持有者会让 live 数保持恒定。
 */
export interface E2EOutlineRetentionStats {
  /** start 与 stop 之间为 true；stop 后读数仍可读。 */
  readonly recording: boolean
  /** 已记录的 outline 取值个数（受探针自己的上限约束）。 */
  readonly generations: number
  /** 因上限未记录的数量——非 0 表示这份读数少算了。 */
  readonly dropped: number
  /** 其中 model 仍可达的代际数。 */
  readonly aliveModels: number
  /** 其中首个符号仍可达的代际数（空 pull 记 0）。 */
  readonly aliveSymbols: number
  /** model 或首个符号任一仍可达的代际数。 */
  readonly aliveGenerations: number
}

/**
 * 探针的 GC 控制位状态：一个只剩 `WeakRef` 引用的对象。强制回收后仍是 `alive`
 * 只能说明「这一轮无法证明不可达对象可被回收」，因此同一时刻读到的存活数不可
 * 解释——不要据此推断「GC 没跑」。
 */
export type E2EGcControlState = 'unarmed' | 'alive' | 'collected'

/** One registered keybinding, as stored in KeybindingsRegistry. */
export interface E2EKeybindingEntry {
  readonly command: string
  /** Normalized first stroke, e.g. `ctrl+shift+k` (lowercase, sorted modifiers). */
  readonly key: string
  readonly weight: number
  /** Serialized when-clause, or undefined when the binding is unconditional. */
  readonly when?: string
  readonly isNegated: boolean
  /** Present only for 2-stroke chord bindings. */
  readonly chords?: readonly [string, string]
}

/** One binding the dispatcher examined for a keystroke, and why it was kept or skipped. */
export interface E2EKeybindingTraceCandidate {
  readonly command: string
  readonly weight: number
  readonly when?: string
  readonly whenMatched: boolean
  /** Why the candidate matched or was skipped; `matched` on the winner. */
  readonly reason: string
  /** True for the single candidate that won (at most one per trace). */
  readonly selected: boolean
  /** Live value of every context key the when-clause references. */
  readonly keys: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
}

/**
 * What the global key handler would do with a keystroke in the CURRENT context,
 * plus every candidate binding and why it lost. This is the attribution tool for
 * "the key did nothing": a winner that is not the expected command means the key
 * is *shadowed*, which is a different failure than a missing language capability.
 */
export interface E2EKeybindingTrace {
  readonly kind: 'execute' | 'enter-chord' | 'no-match'
  readonly command?: string
  readonly weight?: number
  readonly candidates: readonly E2EKeybindingTraceCandidate[]
}

export interface E2EAuxiliaryWindowGroupSnapshot {
  readonly id: number
  readonly active: boolean
  readonly activeEditorId?: string
  readonly activeEditorDirty: boolean
  readonly editorUris: readonly string[]
}

export interface E2EAuxiliaryWindowSnapshot {
  readonly token: string
  readonly partId: number
  readonly title: string
  readonly active: boolean
  readonly explicitEmpty: boolean
  readonly groups: readonly E2EAuxiliaryWindowGroupSnapshot[]
  readonly hasRoot: boolean
  readonly styleCount: number
  readonly baseHref: string
  readonly theme: string | undefined
  /** The minimal auxiliary preload must not expose the IPC bridge. */
  readonly hasIpc: boolean
  readonly hasAuxiliaryMarker: boolean
}

export interface E2EWorkbenchWindowSnapshot {
  readonly id: number
  readonly isMain: boolean
  readonly active: boolean
  readonly groupIds: readonly number[]
  /** The window's part currently owns keyboard focus. */
  readonly focusedPart: boolean
  /** New editors are being opened into this window's part. */
  readonly openTargetPart: boolean
}

export interface E2EMobileGatewayStatus {
  readonly state: 'stopped' | 'starting' | 'running' | 'error'
  readonly listenAddress?: string
  readonly origins: readonly string[]
  readonly connectedDeviceCount: number
  /** This build can register an OS login item (packaged Windows / macOS only). */
  readonly supportsLaunchAtLogin: boolean
  readonly capabilities?: { readonly installable: boolean; readonly push: boolean }
  readonly certificate?: {
    readonly fingerprint: string
    readonly addresses: readonly string[]
    readonly expiresAt: number
  }
}

export interface E2EMobileDevice {
  readonly deviceId: string
  readonly name: string
  readonly platform: string
  readonly connected: boolean
  readonly notificationsEnabled: boolean
}

/** One trigger as listed by the main-process scheduler. */
export interface E2ETriggerSummary {
  /** Composite workspace + trigger id; the argument every trigger command takes. */
  readonly key: string
  readonly id: string
  readonly name: string
  /** Definition fingerprint shown in the confirmation dialog; pass it to confirm. */
  readonly fingerprint: string
  /** Workspace URI string (`file:///…` / `remote-ssh://…`) that owns the definition. */
  readonly workspace: string
  readonly workspaceName: string
  readonly activationConfirmed: boolean
  readonly sourceType: 'manual' | 'schedule' | 'poll' | 'event' | 'unknown'
  readonly status: 'disabled' | 'idle' | 'running' | 'paused' | 'invalid' | 'needs-confirmation'
  readonly enabled: boolean
  readonly paused: boolean
  /** The owning remote workspace is disconnected; nothing is scheduled until it reconnects. */
  readonly offline?: boolean
  readonly elevatedMode: boolean
  /** Session settings listed in the activation confirmation. */
  readonly session?: {
    readonly agent?: string
    readonly mode?: string
    readonly skill?: string
    readonly mcpServers?: readonly string[]
  }
  readonly running: number
  readonly queued: number
  readonly consecutiveFailures: number
  readonly errors?: readonly string[]
}

/** One row of the machine-local trigger run history (`history.jsonl`). */
export interface E2ETriggerRunHistoryEntry {
  readonly runId: string
  readonly triggerKey: string
  readonly triggerId: string
  readonly triggerName: string
  readonly workspace: string
  readonly workspaceName: string
  readonly sessionId?: string
  readonly startedAt: number
  readonly endedAt: number
  readonly outcome:
    | 'completed'
    | 'budget-exceeded'
    | 'timeout'
    | 'approval-timeout'
    | 'cancelled'
    | 'failed'
  readonly verdict?: 'info' | 'escalate'
  readonly summary?: string
  readonly error?: string
  readonly costUsd?: number
  readonly durationMs?: number
}

/** A durable session-history row stamped by an automated trigger run. */
export interface E2ETriggerAutomationRow {
  readonly sessionId: string
  readonly title: string
  readonly agentId: string
  readonly cwd?: string
  /** Remote host the session (and its run directory) lives on; undefined = local. */
  readonly authority?: string
  readonly automation: {
    readonly triggerId: string
    readonly triggerName: string
    readonly workspaceName?: string
    readonly eventKey: string
    readonly runId: string
    readonly verdict?: string
    readonly summary?: string
    readonly outcome?: string
  }
  /** The session's recorded first prompt, including the rendered data fence. */
  readonly firstPrompt?: string
}

/** Result of reading one trigger run's report.md (mirrors the main-process shape). */
export type E2ETriggerRunReport =
  | {
      readonly kind: 'ok'
      readonly text: string
      /** Run directory URI string (`file:` or `remote-ssh:`). */
      readonly runDir: string
      readonly modifiedAt: number
    }
  | { readonly kind: 'not-found' | 'too-large' | 'unavailable' }

/** Focused reference and inline preview state of an open references peek. */
export interface E2EReferencePeekState {
  /** Source URI of the focused leaf reference; absent when focus is a group header. */
  readonly focusedUri?: string
  /** 1-based start line of the focused leaf reference. */
  readonly focusedLine?: number
  /** Whether the focused row is a file group header (collapsible). */
  readonly focusedCollapsible?: boolean
  /** Whether the focused group header is currently collapsed. */
  readonly focusedCollapsed?: boolean
  /** URI shown by the peek's inline preview editor. */
  readonly previewUri?: string
  /** 1-based line the inline preview editor is placed at. */
  readonly previewLine?: number
}

export interface E2EProbe {
  /** Resolves once the workbench has reached LifecyclePhase.Ready. */
  whenReady(): Promise<void>
  /** Resolves once React has mounted and the workbench reached LifecyclePhase.Restored. */
  whenRestored(): Promise<void>
  /**
   * Resolves once the one-shot bootstrap focus restore has landed. This restore
   * is fire-and-forget and runs AFTER whenRestored(), so a spec that then drives
   * focus elsewhere (e.g. into the terminal) must await this first — otherwise
   * the late restore steals focus back and makes the spec flaky.
   */
  whenBootstrapFocusSettled(): Promise<void>
  /** Returns the current lifecycle phase name. */
  getLifecyclePhase(): E2ELifecyclePhase
  /** Looks up a ContextKey value (falls back through scopes). */
  getContextKey(key: string): unknown
  /** Reads a configuration value through the merged layer stack (IConfigurationService.get). */
  getConfigurationValue(key: string): unknown
  /**
   * Highest-priority layer that owns the key, or undefined. Asserts which scope a
   * setting was written to (e.g. 'user' proves a toggle persisted globally).
   */
  getConfigurationValueOrigin(key: string): E2EConfigTarget | undefined
  /**
   * Resolves once settings.json hydration finished AND the write-back
   * subscription is live — a cold-start toggle fired before this would never
   * reach disk (the sync service subscribes to config events only at the end of
   * its initialize()).
   */
  whenUserSettingsInitialized(): Promise<void>
  /** Executes a command via ICommandService.executeCommand. */
  runCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T | undefined>
  /** Active editor URI string, or undefined if none. */
  getActiveEditorUri(): string | undefined
  /**
   * True when the references peek (Peek Definition / References) tree currently
   * holds DOM focus — the precondition for Enter to follow a reference. Mirrors
   * how PeekNavigationContribution detects the focused tree. Lets specs gate the
   * Enter press on the peek being open + focused instead of blindly poll-pressing
   * into the editor (which would corrupt the doc before the peek mounts).
   */
  isReferencePeekFocused(): boolean
  /**
   * Snapshot of the references peek's focused reference and inline preview.
   * Proves that keyboard navigation moves both the tree cursor and the preview.
   * Returns undefined when no peek is open (or monaco has not loaded).
   */
  getReferencePeekState(): Promise<E2EReferencePeekState | undefined>
  /** Snapshot of currently visible status bar entries. */
  getStatusBarEntries(): E2EStatusBarEntry[]
  /** Non-dismissed notifications (toast + center), newest last. */
  getNotifications(): E2ENotification[]
  /** Current auto-update state (status machine + versions). */
  getUpdateState(): Promise<E2EUpdateState>
  /**
   * Opens a workspace by file-system path, bypassing the native folder dialog.
   * Use this in E2E tests instead of triggering the real dialog.
   */
  openWorkspace(fsPath: string): Promise<void>
  /**
   * Closes the current workspace folder (swaps to the no-workspace scope),
   * tearing down its restored editor groups. Idempotent when none is open.
   * Used by the shared-app fixture reset to purge a prior test's ghost editors.
   */
  closeWorkspace(): Promise<void>
  /**
   * Flush GLOBAL-scope storage writes and drop the main-process backend's
   * in-memory cache so the next read re-loads from disk. The shared-app
   * fixture reset re-seeds state.json between tests, but a window reload does
   * NOT rebuild that backend — call this after re-seeding and before reloading
   * so the new renderer cannot read the previous test's in-memory state.
   */
  reloadStorageFromDisk(): Promise<void>
  /** Returns the current workspace folder's fsPath, or undefined if none is open. */
  getCurrentWorkspacePath(): string | undefined
  /**
   * Snapshot of all open application windows (id + workspace folder fsPath + name).
   * Backs Switch Window and the "已打开" markers in Open Recent.
   */
  getOpenWindows(): Promise<readonly E2EOpenWindow[]>
  /**
   * Bring the window with the given id to the foreground. Drives main-side
   * focus tracking (even in silent E2E mode where windows never take real
   * OS focus) — used to exercise the pending-error reveal on focus.
   */
  focusWindow(id: number): Promise<void>
  /**
   * Open a folder in a NEW window by file-system path, bypassing the native
   * folder dialog. If the folder is already open in some window, that window is
   * focused instead (single-writer constraint).
   */
  openFolderInNewWindow(fsPath: string): Promise<void>
  /** fsPaths of the recent-workspaces list, most-recent first. */
  getRecentWorkspacePaths(): readonly string[]
  /** Remove a folder from the recent-workspaces list by fsPath. */
  removeRecentWorkspace(fsPath: string): Promise<void>
  /** Returns current layout sizes (sidebar/secondarySidebar/panel in px). */
  getLayoutSizes(): E2ELayoutSizes
  /**
   * Every editor group's pixel box, in visual order, plus the container they
   * share. Backs resize assertions (which split moved, and by how many pixels)
   * without a spec reaching into the grid's flex weights or the DOM.
   */
  getEditorGroupsLayout(): E2EEditorGroupsLayout
  /**
   * Monaco layout + container box for a group's active editor, whichever
   * window/part owns the group. Exists so auxiliary-window relayout can be
   * asserted without reading Monaco's internal DOM from a spec.
   */
  getEditorLayoutInfo(groupId?: string): E2EEditorLayoutInfo | undefined
  /** Every auxiliary editor window, with its groups/editors and document chrome. */
  getAuxiliaryWindows(): readonly E2EAuxiliaryWindowSnapshot[]
  /** Every workbench window (main + auxiliary) and the groups it owns. */
  getWorkbenchWindows(): readonly E2EWorkbenchWindowSnapshot[]
  /** Marks an auxiliary window active without needing OS focus (offscreen E2E). */
  focusAuxiliaryWindow(token: string): Promise<void>
  /**
   * Marks the main window active without clicking its editor area — a click
   * would also retarget opens, masking the focus-only window switch a real
   * Alt+Tab performs.
   */
  focusMainWindow(): Promise<void>
  /** Runs the real user-close path (main-process veto + renderer transaction). */
  requestCloseAuxiliaryWindow(token: string): Promise<void>
  /**
   * Id of the active file icon theme ('' when None is selected — icons render
   * programmatically with the built-in Material SVGs). Backs the icon-theme
   * spec's switch assertions without peeking at private service state.
   */
  getFileIconThemeId(): string
  /** Ids of all registered (available) file icon themes — registration diagnostics. */
  getRegisteredFileIconThemeIds(): string[]
  /** Id of the active product icon theme ('' = built-in default codicons). */
  getProductIconThemeId(): string
  /** Programmatically set a layout size (triggers debounced persist). */
  setLayoutSize(key: 'sidebar' | 'secondarySidebar' | 'panel', value: number): void
  /** Force-flush any pending layout save. Resolves when data is on disk. */
  flushLayoutSave(): Promise<void>
  /**
   * Throws an error inside the renderer. Used by smoke.errorBoundary to test
   * that WorkbenchErrorBoundary catches and shows the fallback UI.
   */
  triggerError(message?: string): Promise<void>
  /**
   * Calls onUnexpectedError() inside the renderer, which routes through the
   * registered unexpected error handler (sticky Error toast). Unlike triggerError,
   * this does not throw — the error is handled in-place.
   */
  triggerUnexpectedError(message?: string): void
  /**
   * Register a dummy EditorInput + resolver binding for E2E testing purposes.
   * Opens files matching `glob` with a minimal no-op editor whose typeId is
   * `typeId`. Allows E2E specs to verify resolver dispatch without shipping real
   * editor implementations.
   */
  registerDummyEditor(glob: string, typeId: string): void
  /**
   * Returns the typeId of the currently active editor input, or undefined if
   * no editor is active. Used by E2E specs to verify resolver dispatch results.
   */
  getActiveEditorTypeId(): string | undefined
  /**
   * Counters for the in-renderer Mermaid render pool. Specs use them to prove a
   * remounted diagram reused an idle render instead of invoking Mermaid again.
   */
  getMermaidRenderCacheStats(): {
    readonly hits: number
    readonly renders: number
    readonly idle: number
  }
  /**
   * Open a file by absolute file-system path via EditorResolverService, bypassing
   * the native file picker dialog. Used by E2E specs that need to open a specific
   * file for resolver testing.
   */
  openFileUri(fsPath: string, options?: { pinned?: boolean }): Promise<void>
  /**
   * Report which engine backs the *resolved* tokenization support for a
   * language (constructor name), without forcing resolution — the product's
   * own warm-up must have resolved it. Used by TextMate specs to prove the
   * grammar-based factory took over from the Monarch fallback. Returns null
   * while unresolved or when the language has no support at all.
   */
  getTokenizationSupportInfo(languageId: string): Promise<{ constructorName: string } | null>
  /** Returns the number of editor groups currently open. */
  getEditorGroupCount(): number
  /**
   * Id of the currently active editor group (string form of IEditorGroup.id —
   * matches the DOM `data-group-id` attribute on the group container). Lets
   * specs assert which group a click/focus actually activated.
   */
  getActiveGroupId(): string | undefined
  /** Number of editors in the active group. */
  getActiveGroupEditorCount(): number
  /** URIs of every editor in the active group, in tab order. */
  getActiveGroupEditorUris(): readonly string[]
  /**
   * URIs of every editor in the group with this id (`getEditorGroupsLayout()`
   * / DOM `data-group-id` form), in tab order. The active-group accessor above
   * cannot see a group the user is not in, which is exactly what a spec
   * asserting "nothing was duplicated over there" needs.
   */
  getEditorGroupEditorUris(groupId: string): readonly string[]
  /**
   * Per-editor flags for the active group, in tab order. `sticky` is the
   * pinned (VSCode sticky-tab) flag; `preview` is the single preview-slot flag.
   * Lets specs assert the pin/unpin UI contract without peeking at the model.
   */
  getActiveGroupEditorFlags(): readonly {
    uri: string | undefined
    sticky: boolean
    preview: boolean
  }[]
  /**
   * Move the active Monaco editor's cursor to the given (1-based) line/column
   * and synchronously emit cursor + selection events. Used by E2E specs to
   * exercise HistoryContribution's debounced cursor recorder without typing.
   */
  setActiveEditorCursor(lineNumber: number, column: number): boolean
  /**
   * The active Monaco editor's 1-based cursor position, or undefined when the
   * active editor isn't a file editor (or its Monaco instance isn't mounted).
   * Used by Go to Symbol specs to assert the picker moved the cursor.
   */
  getActiveEditorCursor(): { lineNumber: number; column: number } | undefined
  /**
   * Number of active selections/cursors in the active Monaco editor, or
   * undefined when no text editor is mounted. Lets multicursor specs assert
   * that cursor-add commands actually landed before typing.
   */
  getActiveEditorSelectionCount(): number | undefined
  /**
   * The 1-based line currently at the top of the active file editor's viewport
   * (its first visible line), or undefined when the active editor isn't a file
   * editor (or its Monaco instance isn't mounted). Backs the markdown preview
   * scroll-restore spec: toggling preview→source must land the source near the
   * line the preview was showing.
   */
  getActiveEditorFirstVisibleLine(): number | undefined
  /**
   * The 1-based line currently at the bottom of the active file editor's viewport
   * (its last visible line), or undefined when the active editor isn't a file
   * editor. Backs the preview→source bottom-clamp spec: toggling back from a
   * preview scrolled to the end must land the last line at the viewport bottom,
   * not overshoot into scroll-beyond-last-line padding.
   */
  getActiveEditorLastVisibleLine(): number | undefined
  /**
   * How many lines of the active file editor are actually visible, i.e. not
   * hidden behind a fold. Folding is pure view state — the buffer never changes —
   * so this is the DOM-free way to prove a fold command ran, whichever folding
   * provider produced the region. Undefined when no file editor is mounted.
   */
  getActiveEditorVisibleLineCount(): number | undefined
  /**
   * The active editor's folding model: total regions, how many are collapsed,
   * and whether a region covers the cursor line (the one `editor.toggleFold`
   * would act on). Folding ranges reach the model asynchronously — the JSON
   * worker debounces, and a language-configuration update restarts the
   * computation — while monaco's fold actions resolve their model promise and
   * then silently do nothing when it still holds no regions. Specs must wait
   * for `regionAtCursor` (toggle) or `regionCount > 0` (fold-all) before a
   * single key press, or a cold editor swallows the press. Undefined when no
   * file editor is mounted.
   */
  getActiveEditorFoldingState():
    | { regionCount: number; collapsedCount: number; regionAtCursor: boolean }
    | undefined
  /**
   * Full text of the active Monaco editor's model, or undefined when the active
   * editor isn't a file editor (or its Monaco instance isn't mounted). Used by
   * the markdown-editing spec to assert the result of each editing command.
   */
  getActiveEditorText(): string | undefined
  /**
   * Replace the active Monaco editor's whole text and reset the cursor to the
   * top. Returns false when no file editor is active. Lets the markdown-editing
   * spec seed a known document before each editing command.
   */
  setActiveEditorText(text: string): boolean
  /**
   * Set the active Monaco editor's single selection (1-based, inclusive of the
   * anchor, exclusive of the active column as Monaco models it). When the four
   * coordinates collapse, places an empty cursor. Returns false when no file
   * editor is active. Backs the markdown-editing spec's per-command setup.
   */
  setActiveEditorSelection(
    startLineNumber: number,
    startColumn: number,
    endLineNumber: number,
    endColumn: number,
  ): boolean
  /**
   * The active Monaco editor's primary selection (1-based), or undefined when
   * the active editor isn't a file editor (or its Monaco instance isn't
   * mounted). Used by the findWordAtCursor spec to assert loose-mode jumps
   * select the matched range.
   */
  getActiveEditorSelection():
    | {
        startLineNumber: number
        startColumn: number
        endLineNumber: number
        endColumn: number
      }
    | undefined
  /**
   * Snapshot of the active diff editor's modified-side view state: the cursor
   * line and the first visible line. Used by diff auto-reveal specs to assert
   * the view scrolled to the first change. Undefined when the active editor is
   * not a diff editor (or its Monaco instance is not yet mounted).
   */
  getActiveDiffViewState():
    | {
        cursorLine: number
        firstVisibleLine: number
        lineChanges: number
        scrollTop: number
        layoutHeight: number
      }
    | undefined
  /** The cursor in the requested pane of the active diff, not the Peek preview. */
  getActiveDiffCursor(
    side: 'original' | 'modified',
  ): { lineNumber: number; column: number } | undefined
  /** Client coordinates of visible text in the requested diff pane, without scrolling it. */
  getActiveDiffTextPoint(
    side: 'original' | 'modified',
    lineNumber: number,
    column: number,
  ): { x: number; y: number } | undefined
  /** Client coordinates of visible text in the active file editor, without scrolling it. */
  getActiveEditorTextPoint(lineNumber: number, column: number): { x: number; y: number } | undefined
  /** Whether both definition and reference providers have registered for this language. */
  hasSymbolLocationProviders(languageId: string): boolean
  /** Register an independent Monaco declaration provider on the active modified model for this test. */
  installDiffDeclarationProvider(symbol: string, declarationLine: number): boolean
  /**
   * Original/modified text as currently rendered by the active diff editor's live
   * Monaco models (the on-screen truth, not the input's snapshot fields). Undefined
   * when the active editor is not a diff editor or its Monaco instance is not yet
   * mounted. Backs the session-diff live-refresh spec: after the agent edits the
   * open file again, the mounted models must reflect the new content without
   * reopening the tab.
   */
  getActiveDiffContent(): { original: string; modified: string } | undefined
  /**
   * Whether the active diff editor's modified side is the editable live
   * working-tree buffer, plus its current dirty state. Undefined when the active
   * editor is not a diff editor. Backs the editable-diff spec: a live working-tree
   * diff must report editable, a snapshot diff must not.
   */
  getActiveDiffEditable(): { editable: boolean; dirty: boolean } | undefined
  /**
   * Replace the active diff editor's editable modified buffer with `text` (the
   * same mutation a user typing over the whole file would produce). Returns false
   * when the active editor is not an editable diff. Backs the editable-diff save
   * spec's edit → dirty → save round-trip without driving Monaco's DOM.
   */
  setActiveDiffModifiedText(text: string): Promise<boolean>
  // -- Dirty-diff inline peek (quick diff widget) ---------------------------
  /**
   * Open the inline dirty-diff peek at the active editor's given line (the change
   * containing it, else the closest). Returns whether a peek opened. Backs the
   * dirty-diff peek spec.
   */
  openDirtyDiffPeekAtLine(line: number): boolean
  /** Snapshot of the inline dirty-diff peek, or undefined when none is open. */
  getDirtyDiffPeekState():
    | {
        open: boolean
        panelHeightPx: number
        maxHeightPx: number
        /** First visible line of the host editor — to assert it scrolled into view. */
        editorFirstVisibleLine: number
      }
    | undefined
  /** Whether the `dirtyDiffPeekVisible` context key is set. */
  isDirtyDiffPeekVisible(): boolean
  /** Resize the open peek by `deltaPx`; returns the resulting panel height in px. */
  resizeDirtyDiffPeekByPx(deltaPx: number): number | undefined
  /**
   * The dirty-diff decorations currently painted on a document, one entry per
   * change region, with the surfaces each one targets.
   *
   * Regions are recognised by their gutter class, so this only sees decorations
   * painted while `scm.diffDecorations` keeps the gutter on (`all` / `gutter`) —
   * the gutter-less modes are covered by the unit tests instead.
   */
  getDirtyDiffDecorationSummary(uri: string): Promise<readonly E2EDirtyDiffDecoration[]>
  // -- ACP probe -----------------------------------------------------------
  /**
   * Inject a test ACP agent that runs `node <jsPath>`. Writes into the Memory
   * layer of `acp.agents` so AcpAgentRegistry picks it up, and sets
   * `acp.defaultAgentId` to the same id. Returns once both configuration
   * updates are visible.
   */
  installAcpEchoAgent(agentId: string, jsPath: string, env?: Record<string, string>): void
  /** Number of open ACP sessions. */
  getAcpSessionCount(): number
  /** Number of durable history rows (populated at handshake, persisted later). */
  getAcpHistoryCount(): number
  /** Drain the history write debounce so a following reload sees every row. */
  flushAcpSessionHistory(): Promise<void>
  /** Active ACP session id (the local one assigned by AcpSessionService), if any. */
  getActiveAcpSessionId(): string | undefined
  /** Close and resume the active durable session, returning the resumed local id. */
  reloadActiveAcpSession(): Promise<string>
  /** Whether the active ACP session has advertised prompt image support. */
  getActiveAcpSessionImageSupported(): boolean
  /**
   * Send a prompt on the active ACP session. Fire-and-forget — the promise
   * resolves once the prompt request resolves on the agent side (one full
   * turn). Specs that don't want to wait should not await this call.
   */
  sendAcpPrompt(text: string): Promise<void>
  /**
   * Attach the active editor's current non-empty selections to an existing
   * prompt — Ctrl+K Ctrl+L's command. With no session open it creates one, so
   * specs may call it from a cold start.
   */
  addActiveSelectionToAcpPrompt(): Promise<void>
  /**
   * Force the active session's timeline display mode ('default' | 'collapsed' |
   * 'expanded' | 'hideThinking' | 'onlyMessage'). Lets a spec expand every card
   * so async-height bodies (terminal output, etc.) actually mount — the
   * scroll-jitter repro needs expanded cards — and covers the display filters.
   */
  setAcpCollapseMode(
    mode: 'default' | 'collapsed' | 'expanded' | 'hideThinking' | 'onlyMessage',
  ): void
  /**
   * Current text in the active session's prompt editor. The input is a Monaco
   * editor (no DOM `<input>`), so specs read it through this probe instead of
   * `locator.inputValue()`.
   */
  getAcpPromptText(): string
  /**
   * Reference pills currently tracked in the active session's prompt draft, with
   * their character ranges. Read from the same draft cache as `getAcpPromptText`,
   * so it reflects the live tracker on the next render after an edit/undo.
   */
  getAcpPromptRefs(): ReadonlyArray<{
    id: string
    kind: string
    label: string
    uri: string
    start: number
    end: number
  }>
  /**
   * The text actually rendered in the active session's prompt editor, read from
   * the visible Monaco view DOM (`.view-lines`). `getAcpPromptText` reads the
   * draft cache, which can diverge from what the user sees for one frame after a
   * remount — use this to assert the restored draft is genuinely on screen.
   * Multi-line content loses its line breaks (view lines concatenate).
   */
  getAcpVisiblePromptText(): string
  /**
   * Snapshot of the active session's messages, including attached selection labels.
   * `streaming` is the live flag: work counters a stream produces (parse, tokenize,
   * seals) are cleared when the message seals, so a spec that asserts on them must
   * wait for this to be true rather than race the agent's end-of-turn.
   */
  getAcpMessages(): ReadonlyArray<{
    role: string
    text: string
    streaming: boolean
    selectionLabels?: readonly string[]
  }>
  /**
   * Snapshot of the active session's tool calls (id, title, status, text), with the
   * sub-agent children folded under each card.
   *
   * Children report shape only — lengths and flags, never the text. A sub-agent
   * message is exactly the content this probe would be used to measure, and handing
   * it across the bridge would make the probe itself a holder of it.
   */
  getAcpToolCalls(): ReadonlyArray<{
    id: string
    title: string
    status: string
    text: string
    mcpServer?: string
    /** Present only on cards that have children. */
    children?: ReadonlyArray<{
      id: string
      kind: string
      /** Message children only. */
      role?: string
      textLength: number
      /** Message children only: still growing under its parent. */
      live?: boolean
      /** Message children only: the top-level streaming flag (false for children). */
      streaming?: boolean
    }>
  }>
  /**
   * Snapshot of the active session's MCP servers (name, connection status, and
   * transport when known). Backs the MCP Servers view and the AI status-bar
   * tooltip. Empty when no session is active or no MCP servers are involved.
   */
  getAcpMcpServers(): ReadonlyArray<{ name: string; status: string; transport?: string }>
  /**
   * Extension-contributed MCP servers resolved from `contributes.mcpServers`
   * (name + resolved command). Empty when no extension contributes any.
   */
  getContributedMcpServers(): readonly E2EContributedMcpServer[]
  /**
   * Pin the active session's MCP whitelist (`null` resets to inherit), exactly
   * like toggling checkboxes in the session MCP picker. May trigger a seamless
   * session reload in the background.
   */
  setAcpSessionMcpServers(names: readonly string[] | null): void
  /**
   * Set a server's default-enable override at GLOBAL scope (what new sessions
   * start with), exactly like toggling a "default" switch in the MCP picker or
   * the settings panel. Waits for the enablement store's cold-start barrier.
   */
  setAcpMcpServerEnabled(name: string, enabled: boolean): Promise<void>
  /** Status of the active ACP session ('connecting' | 'idle' | 'running' | 'closed'), if any. */
  getAcpSessionStatus(): string | undefined
  /**
   * The `remote-ssh` authority of the active session's durable history row
   * (undefined for a local session or when no active session / history row
   * exists yet). Backs the remote-ACP spec's assertion that a session created
   * in a remote workspace really routed its agent spawn to the remote host.
   */
  getActiveAcpSessionAuthority(): string | undefined
  /**
   * Ring buffer of recent createSession handshake profiles (most recent last).
   * Lets @perf specs assert the will/did step sequence and segment durations
   * without scraping the Output channel.
   */
  getAcpSessionCreateProfiles(): readonly E2EAcpSessionCreateProfile[]
  // -- Session change shards (main-owned persistence) ----------------------
  /**
   * Record a tool-call edit exactly as the agent bridge would. Flush it with
   * `sessionChangesFlush` before reading it back.
   */
  sessionChangesRecord(
    sessionId: string,
    path: string,
    toolCallId: string,
    hunks: readonly E2ESessionChangeHunk[],
    opts?: { readonly created?: boolean; readonly baseline?: string | null },
  ): void
  /** In-memory view of one session's tracked files and retained bytes. */
  sessionChangesRead(sessionId: string): E2ESessionChangesSnapshot
  /** Preview (without touching disk) the impact of un-applying these tool calls. */
  sessionChangesPreviewRestore(
    sessionId: string,
    toolCallIds: readonly string[],
  ): Promise<E2ESessionChangeImpact>
  /** Drain every dirty shard and the debounce; resolves once main has them. */
  sessionChangesFlush(): Promise<void>
  /**
   * Outbound-encode counters. Reset it immediately before a scenario and read it
   * after, so the assertion covers only the operation under test.
   */
  resetIpcEncodeStats(): void
  getIpcEncodeStats(): E2EIpcEncodeStats
  /**
   * Snapshot of the active session's pending elicitation (form mode), or
   * undefined when none is awaiting an answer. `fields` lists the normalized
   * field ids so specs can assert what the agent asked.
   */
  getAcpPendingElicitation():
    | { mode: string; message: string; fields: readonly string[] }
    | undefined
  /** Accept the active session's pending elicitation with the given content. */
  resolveAcpElicitation(content: Record<string, unknown>): void
  /** Dismiss the active session's pending elicitation (settles as cancel). */
  cancelAcpElicitation(): void
  // -- Agent trigger probe -------------------------------------------------
  /** Triggers as the main-process scheduler currently lists them (config + live state). */
  listTriggers(): Promise<readonly E2ETriggerSummary[]>
  /**
   * Fire a manual event for a trigger (composite workspace + id key). Resolves once
   * the event was accepted and queued — NOT when the automated session exists.
   * Rejects when the trigger is paused, unconfirmed, invalid or needs an
   * elevated-mode confirmation.
   */
  runTriggerNow(triggerKey: string): Promise<void>
  /** Pause / resume one trigger through the same main-process entry the list QuickPick uses. */
  setTriggerPaused(triggerKey: string, paused: boolean): Promise<void>
  /** Newest-first run history rows for one trigger (composite key); at most 100. */
  listTriggerRuns(triggerKey: string): Promise<readonly E2ETriggerRunHistoryEntry[]>
  /** Confirm a workspace-defined trigger on this machine (the activation gate). */
  confirmTriggerActivation(triggerKey: string): Promise<void>
  /** Absolute fs path of `<userData>/triggers/runs`; run directories live under it. */
  getTriggersRunsDir(): Promise<string>
  /** Durable history rows started by an agent trigger, with their automation provenance. */
  getAcpAutomationRows(): readonly E2ETriggerAutomationRow[]
  /**
   * Read one run's report.md through the trigger service. `authority` addresses
   * a remote host; the report body is read on that host, never from a local path.
   */
  readTriggerRunReport(runId: string, authority?: string): Promise<E2ETriggerRunReport>
  // -- Output probe --------------------------------------------------------
  /** Name of the currently active output channel, or undefined if none. */
  getActiveOutputChannelName(): string | undefined
  /** Snapshot of all currently registered output channel names. */
  getOutputChannelNames(): readonly string[]
  /** Create a named output channel (for testing restore without ACP). */
  createOutputChannel(name: string): void
  /**
   * Append to a named output channel, creating it if needed. Drives the panel
   * the same way a logging subsystem does (batched flush → Monaco model edit)
   * without waiting on the main-process log file round-trip.
   */
  appendToOutputChannel(name: string, text: string): void
  /**
   * Retained content of a named output channel, or `''` if no such channel.
   * Lets extension suites assert what a plugin logged (e.g. an ESLint server's
   * resolution / lint trace).
   */
  getOutputChannelContent(name: string): string
  /** Activate an output channel by name (as the toolbar dropdown would). */
  setActiveOutputChannel(name: string): void
  /**
   * Set the Output panel's level filter: the listed `LogLevel` values are the
   * ones hidden (mirrors unchecking them in the level dropdown).
   */
  setOutputHiddenLevels(levels: readonly number[]): void
  /** `LogLevel` values currently hidden by the Output panel's level filter. */
  getOutputHiddenLevels(): readonly number[]
  /** Set the Output panel's free-form text filter (`foo, !bar` syntax). */
  setOutputFilterText(text: string): void
  /**
   * Line ranges the filter *computes* as hidden for the active channel
   * (1-based, `endLineExclusive`). Compare against getVisibleOutputLines to
   * tell a wrong computation apart from one that never reached the editor.
   */
  getOutputHiddenRanges(): ReadonlyArray<{ startLine: number; endLineExclusive: number }>
  /**
   * Lines the Output panel actually renders: model lines minus the ones the
   * editor collapsed via hidden areas. Reads the live Monaco editor, so a
   * filter that was computed but never applied still shows up here.
   */
  getVisibleOutputLines(): readonly string[]
  /**
   * Find-widget state of the Output panel's Monaco editor, or `undefined` while
   * that editor isn't mounted. Reads the editor's find controller — service
   * state, not rendered DOM.
   */
  getOutputFindState(): E2EFindWidgetState | undefined
  /**
   * Find-widget state of the active group's editor (a file editor or untitled
   * buffer), or `undefined` if none is mounted. Exists so a spec can assert
   * Ctrl+F did *not* open that editor's find widget.
   */
  getFileEditorFindState(): E2EFindWidgetState | undefined
  /** Show the Output panel and hand it keyboard focus (as `toggleOutput` does). */
  focusOutputView(): void
  /**
   * Log through the renderer's ILoggerService, so the entry travels the real
   * path (IPC → main log file → onDidAppendEntry → the aggregated "All"
   * channel). `channelId`/`channelName` name the source logger.
   */
  logToChannel(
    channelId: string,
    channelName: string,
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error',
    message: string,
  ): void
  // -- Terminal probe ------------------------------------------------------
  /**
   * Create an integrated terminal directly via ITerminalService and return its
   * id. The probe begins accumulating its output immediately. This exercises the
   * full cross-process path (renderer → main → node-pty), which is the highest-
   * signal check that the native PTY actually spawns in the packaged build.
   */
  terminalCreate(): Promise<string>
  /**
   * Create a terminal through the renderer's terminal manager (the real user
   * path: `newTerminal()`), which resolves the cwd from the current workspace.
   * For a remote-ssh workspace this routes the terminal to the remote host.
   * Returns the terminal id, or null when creation failed.
   */
  terminalCreateInWorkspace(): Promise<string | null>
  /** Write input to a terminal created via `terminalCreate`. */
  terminalInput(id: string, data: string): Promise<void>
  /** Release (kill + remove) a terminal by id, as a user closing it would. */
  terminalClose(id: string): Promise<void>
  /** All output observed for a terminal id since creation. */
  terminalReadBuffer(id: string): string
  /**
   * Absolute buffer line at the top of the live xterm viewport (0 = top of
   * scrollback, `baseY` = bottom). Reads xterm's own state: the DOM renderer's
   * scrollbar is virtual, so `scrollTop` on `.xterm-viewport` stays 0.
   */
  terminalViewportY(id: string): number
  /**
   * Terminal Vim Normal state (virtual cursor + Visual range) for a terminal id,
   * or null when no Normal-mode controller is registered for it.
   */
  terminalVimState(id: string): E2ETerminalVimState | null
  /** How often a terminal got a fresh pty after its remote connection was lost (id unchanged). */
  terminalRestartCount(id: string): number
  /**
   * Ask the terminal's real link provider what links it reports for a buffer
   * row, and return their ranges. Read-only: it queries the live provider
   * registered on the xterm instance without moving the mouse or opening
   * anything. `row` is xterm's 1-based absolute buffer line, the same value the
   * provider receives on hover.
   */
  terminalProvideLinks(id: string, row: number): Promise<readonly E2ETerminalLink[]>
  /** Absolute 1-based buffer row of the last line containing `needle`, or -1. */
  terminalFindRow(id: string, needle: string): number
  /** Rendered text of one absolute 1-based buffer row, right-trimmed. */
  terminalRowText(id: string, row: number): string
  /**
   * Names of the detected terminal profiles (drives detection if needed).
   * Empty when no usable shell was found on this machine.
   */
  terminalProfiles(): Promise<readonly string[]>
  /** Number of live panel terminals held by the renderer's terminal manager. */
  getPanelTerminalCount(): number
  /**
   * Display names of the live panel terminals, in creation order. Lets a spec
   * tell restored terminals (persisted name) apart from auto-spawned ones
   * (profile name) when asserting restore counts.
   */
  getPanelTerminalNames(): readonly string[]
  /**
   * Read the Disposable leak report stored in sessionStorage by the previous
   * session's beforeunload handler. Returns null if no leaks were detected
   * (or if the tracker was not installed, e.g. in production builds).
   */
  getStoredLeakReport(): E2EDisposableLeakReport | null
  /**
   * Tear down React and compute the live Disposable leak report for the current
   * session WITHOUT waiting for unload. Replicates the beforeunload handler
   * (unmount React so useEffect cleanups run, then snapshot the tracker), so the
   * E2E fixture can assert "no leaks" at teardown for every spec — not just the
   * dedicated restart spec. Destructive: unmounts the workbench, so it must only
   * be called once, in fixture teardown, after the test body has finished.
   * Returns null when the tracker is not installed or no leaks were found.
   */
  computeTeardownLeakReport(): E2EDisposableLeakReport | null
  /** Number of currently registered SCM source controls. */
  getScmSourceControlCount(): number
  /** Commit input box value of the first SCM source control (undefined if none). */
  getScmInputBoxValue(): string | undefined
  /**
   * Resource-group ids that are *visible* in the SCM view (a group is hidden when
   * it's empty and `hideWhenEmpty`). Flattened across every source control, in
   * registration order. Lets a spec assert a freshly created (still-empty)
   * changelist group shows up.
   */
  getVisibleScmGroupIds(): readonly string[]
  /**
   * Group ids whose resource list contains a file whose path ends with `suffix`
   * (case-insensitive, separator-agnostic) — for asserting which changelist
   * group a file landed in after a drag-and-drop move.
   */
  getScmGroupIdsForResource(suffix: string): readonly string[]
  /**
   * Cached "is this resource git-ignored?" answer for a resource URI string, as
   * the Explorer rows and editor tabs read it when deciding to dim a label.
   * Declares the resource visible first (the read alone never queries), so the
   * answer can be produced regardless of what the tree's viewport covers.
   * `undefined` means the answer is still being batch-resolved — poll until it
   * settles. Off-host resources answer `false`.
   */
  isResourceGitIgnored(uri: string): boolean | undefined
  /**
   * Complete SCM decoration for the file whose path ends with `suffix` (same
   * case-insensitive, separator-agnostic matching as `getScmGroupIdsForResource`):
   * badge letter/colour plus the supplementary grey-text description. Returns
   * null when the file has no decoration at all — a clean file asserting zero
   * decoration is itself a scenario — and an object without `description` when
   * it has a letter but no grey text. Reads the decorations service, not the
   * DOM, so a spec can tell the grey text apart from a coincidental substring
   * of the label.
   */
  getScmDecorationForResource(suffix: string): E2EScmDecoration | null
  /**
   * The on-demand working-tree hint for the file whose path ends with `suffix`
   * (same case-insensitive, separator-agnostic matching as
   * `getScmDecorationForResource`): the badge an Explorer row shows for disk
   * changes the provider hasn't discovered yet. Reads the
   * `IScmWorkingTreeHintService.getHint` cache, which resolves asynchronously —
   * the query is driven by the tree's visible window and the first call for a
   * newly revealed row only enqueues it, so specs must `expect.poll`. Returns
   * null when the resource isn't in the workspace, when the answer is clean /
   * still unknown, or when the row was never on screen — it deliberately does
   * not declare the resource visible, which makes a non-null answer proof that
   * the viewport→query wiring ran; a spec needing an off-screen row's hint must
   * reveal or scroll to it first (e.g. `showExplorer` + reveal).
   */
  getScmWorkingTreeHintForResource(suffix: string): Promise<E2EWorkingTreeHint | null>
  // -- Extension management probe -------------------------------------------
  /**
   * Install a local `.vsix`, returning the installed extension's identifier.
   * With `authority`, uploads + installs it on the remote host instead.
   */
  installVsixExtension(vsixPath: string, authority?: string): Promise<string>
  /**
   * Install from the configured marketplace by `publisher.name`, returning the
   * installed identifier. Requires GALLERY_URL (and signing keys) to be wired
   * into the launched app; bypasses the publisher-trust dialog by calling the
   * management service directly.
   */
  installGalleryExtension(identifier: string): Promise<string>
  /** Uninstall an extension by identifier (from the remote host when `authority` set). */
  uninstallExtension(identifier: string, authority?: string): Promise<void>
  /** Identifiers of every user-installed extension (remote host's set when `authority` set). */
  getInstalledExtensionIds(authority?: string): Promise<readonly string[]>
  /** Identifier + version of every user-installed extension (for version-selection assertions). */
  getInstalledExtensionVersions(): Promise<readonly E2EInstalledExtension[]>
  /** Run the marketplace update check; returns only the compatible pending updates. */
  checkForExtensionUpdates(): Promise<readonly E2EExtensionUpdate[]>
  /**
   * Drive one renderer-side update cycle — the same path the 12h background check
   * takes (policy + auto-install when `auto`). Returns the pending updates the
   * cycle found, so a spec can assert detection without relying on a timer.
   */
  runExtensionsUpdateCycle(auto?: boolean): Promise<readonly E2EExtensionUpdate[]>
  /** The Extensions view's in-view notification strip, or null when there is none. */
  getExtensionUpdateNotification(): Promise<E2EExtensionNotification | null>
  /**
   * Update one extension through the workbench facade — the path the row's Update
   * button takes, trust gates included. Returns false when it was skipped.
   */
  updateExtensionViaWorkbench(identifier: string): Promise<boolean>
  /** Identifiers of every bundled built-in extension. */
  getBuiltinExtensionIds(): Promise<readonly string[]>
  /**
   * Identifiers of extensions loaded from --extension-development-path roots
   * (the host's `extensionIsUnderDevelopment` DTO flag). Empty outside ext-dev mode.
   */
  getDevExtensionIds(): Promise<readonly string[]>
  /**
   * Number of times IExtensionHostClientService has fired onDidChangeContributions
   * since probe install (starts at 0). A host restart re-scans and re-fires, so a
   * spec can assert the auto-restart actually happened even though the pre/post
   * contribution DTOs are identical.
   */
  getExtensionHostGeneration(): number
  /**
   * Messages of unhandled rejections the extension host pushed since this
   * renderer booted. The fixture teardown gate fails the test when non-empty.
   */
  getExtHostUnhandledRejections(): string[]
  /** Effective disabled identifiers (global ∪ workspace, workspace overrides applied). */
  getDisabledExtensionIds(): Promise<readonly string[]>
  /**
   * Identifiers of every extension whose `engines.universe` is incompatible with
   * the host version (across installed + built-in + dev), as the management
   * service reports for the UI list. These are auto-disabled by the host.
   */
  getVersionIncompatibleExtensionIds(): Promise<readonly string[]>
  /** Enable / disable an extension, globally (default) or for the current workspace. */
  setExtensionEnablement(identifier: string, enabled: boolean, workspace?: boolean): Promise<void>
  // -- Markdown language server probe ---------------------------------------
  /**
   * Flattened document-symbol names for an open markdown file, via the markdown
   * language server (the same path that drives the Outline / Breadcrumbs).
   */
  getMarkdownDocumentSymbols(uri: string): Promise<readonly string[]>
  /** Workspace-symbol names matching a query (backs the Ctrl+T picker). */
  queryMarkdownWorkspaceSymbols(query: string): Promise<readonly string[]>
  /**
   * Definition target URIs at a 1-based position (F12). Cross-file targets
   * resolve to other documents' URIs.
   */
  getMarkdownDefinition(uri: string, lineNumber: number, column: number): Promise<readonly string[]>
  /**
   * Definition target URIs at a 1-based position for any language, via the
   * registered definition provider (generic counterpart to getMarkdownDefinition).
   * Backs the remote extension-host spec: typescript definitions must resolve
   * against the remote tsserver.
   */
  getDefinition(uri: string, lineNumber: number, column: number): Promise<readonly string[]>
  /**
   * Concatenated hover markdown at a 1-based position for any language, via the
   * registered hover provider (generic counterpart to getMarkdownHover). Backs the
   * remote extension-host spec: typescript hovers must resolve against the remote
   * tsserver.
   */
  getHover(uri: string, lineNumber: number, column: number): Promise<string>
  /**
   * Folding ranges for an open markdown file as `[startLine, endLine]` pairs
   * (1-based), via the markdown language server's folding provider.
   */
  getMarkdownFoldingRanges(uri: string): Promise<ReadonlyArray<readonly [number, number]>>
  /** Markdown diagnostics currently set as Monaco markers (owner `markdown`). */
  getMarkdownMarkers(uri: string): Promise<readonly E2EMarker[]>
  /**
   * Monaco markers for a file, optionally filtered by owner (a diagnostic
   * collection name, e.g. `eslint`). Omit `owner` for markers from every owner.
   * Generic counterpart to {@link getMarkdownMarkers}, used by extension suites
   * asserting their own diagnostics.
   */
  getMarkers(uri: string, owner?: string): Promise<readonly E2EMarker[]>
  /**
   * Code actions offered at a 1-based range for any language, via the registered
   * code-action providers (title + optional kind + whether the action carries an edit).
   */
  getCodeActions(
    uri: string,
    range: {
      startLineNumber: number
      startColumn: number
      endLineNumber: number
      endColumn: number
    },
  ): Promise<readonly E2ECodeAction[]>
  /**
   * Decorations currently painted on a document model (monaco's internal
   * decorations included). Filter by `className` / `glyphMarginClassName` to
   * find extension-contributed decorations (`ext-deco-line-*` / `ext-deco-gutter-*`).
   */
  getEditorDecorations(uri: string): Promise<readonly E2EEditorDecoration[]>
  /**
   * Monarch token types for a single line of markdown source (1-based line),
   * as `[startColumn, type]` pairs. Used to assert YAML frontmatter highlighting
   * (keys tokenize as `type.md`, values as `string.md`).
   */
  getMarkdownLineTokens(
    uri: string,
    lineNumber: number,
  ): Promise<ReadonlyArray<readonly [number, string]>>
  /**
   * Runtime state of the TS semantic-highlighting chain at a 1-based position,
   * for diagnosing why semantic tokens aren't colored. Returns the registered
   * provider count, the server legend, the token count a direct provider call
   * yields (host RPC + tsserver), the resolved `editor.semanticHighlighting`
   * setting, and the foreground color id + class actually applied to the merged
   * line token at the probed column.
   */
  getSemanticTokenDebug(
    uri: string,
    lineNumber: number,
    column: number,
  ): Promise<E2ESemanticTokenDebug>
  /**
   * Pure style resolution of the ACTIVE color theme's semanticTokenColors chain —
   * no editor or LSP needed. `type`/`modifiers`/`language` go straight into
   * ColorThemeData.getTokenStyleMetadata (e.g. ('newOperator', [], 'typescript'));
   * the returned foreground is hex (the internal colorMap index is decoded
   * against the theme's tokenColorMap). `semanticHighlighting` is the flag the
   * semantic theme bridge injected into Monaco's active theme clone (null when
   * the bridge hasn't run yet). Used by the themes spec to assert built-in
   * semanticTokenColors resolve and the enabled:false kill-switch takes effect.
   */
  getSemanticTokenStyleDebug(
    type: string,
    modifiers: string[],
    language: string,
  ): Promise<E2ESemanticTokenStyleDebug>
  /**
   * Runtime state of the TS CodeLens chain: provider registered, lenses returned
   * by a direct provideCodeLenses call, and the command filled in by
   * resolveCodeLens on the lens covering `lineNumber` (1-based).
   */
  getCodeLensDebug(uri: string, lineNumber: number): Promise<E2ECodeLensDebug>
  /**
   * The CodeLenses Monaco's own controller has computed for the ACTIVE editor —
   * the real on-screen render path (gated by the `editor.codeLens` option, editor
   * focus and viewport resolution), not a direct provider call. Empty when no
   * lens is rendered (e.g. the option is off), which is exactly what
   * getCodeLensDebug cannot detect. Used to assert the reference-count lens
   * actually shows above the symbol.
   */
  getRenderedCodeLenses(): Promise<readonly E2ERenderedCodeLens[]>
  /**
   * Resolved document-link target URIs for an open markdown file (the link
   * provider that powers Ctrl+Click navigation), each `resolveLink`-ed.
   */
  getMarkdownDocumentLinks(uri: string): Promise<readonly string[]>
  /** Concatenated hover markdown at a 1-based position (empty when no hover). */
  getMarkdownHover(uri: string, lineNumber: number, column: number): Promise<string>
  /** Completion item labels offered at a 1-based position (path / header completions). */
  getMarkdownCompletions(
    uri: string,
    lineNumber: number,
    column: number,
  ): Promise<readonly string[]>
  /**
   * Completion item labels offered at a 1-based position for any language, via
   * the registered completion providers (generic counterpart to
   * getMarkdownCompletions).
   */
  getCompletions(uri: string, lineNumber: number, column: number): Promise<readonly string[]>
  /** Reference location URIs at a 1-based position (Shift+F12 backing). */
  getReferences(uri: string, lineNumber: number, column: number): Promise<readonly string[]>
  /**
   * Run the registered markdown `documentPasteEditProvider` with a single
   * `mime`/`data` entry over `selection` (default empty caret at 1:1) and return
   * the first edit's insert text (the snippet body when it is a snippet), or null
   * when no provider produced an edit. Exercises the paste-to-link enhancement.
   */
  getMarkdownPasteEdit(
    uri: string,
    mime: string,
    data: string,
    selection?: {
      startLineNumber: number
      startColumn: number
      endLineNumber: number
      endColumn: number
    },
  ): Promise<string | null>
  /**
   * Run the registered markdown `documentDropEditProvider` with a list of data
   * transfer `entries` (uri-list / text via `text`, binary image via `base64`)
   * dropped at 1:1 and return the first edit's insert text, or null when no
   * provider produced an edit. Exercises the drop-to-link enhancement, including
   * writing a pasted/dropped binary image into `assets/`.
   */
  getMarkdownDropEdit(
    uri: string,
    entries: { mime: string; text?: string; base64?: string; fileName?: string }[],
  ): Promise<string | null>
  /**
   * Insert a snippet into the active editor via SnippetController2 (the drop/paste
   * -to-link execution path) and return the resulting buffer text and the text
   * left selected — so a spec can assert the `${1:text}` placeholder is expanded
   * and selected.
   */
  insertMarkdownSnippet(snippet: string): { text: string; selected: string } | undefined
  /**
   * Run the markdown drop provider for `entries` and apply its edit through the
   * REAL bulk-edit path a live drag-and-drop flows through (monaco's
   * `createCombinedWorkspaceEdit` + `IBulkEditService.apply(edit, { editor })`,
   * i.e. FileBulkEditService), returning the resulting buffer text and the text
   * left selected. Unlike getMarkdownDropEdit (provider only) /
   * insertMarkdownSnippet (SnippetController only), this covers the glue layer, so
   * the "dropped link text not auto-selected" regression is caught end to end.
   * Requires the target `uri` to be the active editor's model. Returns null when
   * no drop edit was produced or the active editor doesn't match.
   */
  applyMarkdownDropEdit(
    uri: string,
    entries: { mime: string; text?: string; base64?: string; fileName?: string }[],
    position?: { lineNumber: number; column: number },
  ): Promise<{ text: string; selected: string } | null>
  // -- Outline probe --------------------------------------------------------
  /**
   * Flattened symbol names from `IOutlineService.outline` — the SAME observable the
   * Outline view renders, after going through OutlineService's attach/re-pull
   * logic. Differs from getMarkdownDocumentSymbols (which pulls the provider
   * directly): this catches the "Outline empties after switching files" bug.
   */
  getOutlineSymbols(): readonly string[]
  /** The URI the current outline was computed for, or undefined when empty. */
  getOutlineUri(): string | undefined
  /**
   * Name of the outline's active (highlighted) symbol — `IOutlineService.activeSymbol`,
   * the one the view marks selected under follow-cursor. Backs the "session
   * selection change moves the outline highlight" spec.
   */
  getOutlineActiveSymbol(): string | undefined
  /**
   * The editor surface the information views (Outline/Timeline/Explorer/@) are
   * following — the last-used editor surface, which can live in an auxiliary
   * window while the main window has focus.
   */
  getViewTargetGroup(): {
    readonly groupId: number
    readonly partId: number
    readonly isMain: boolean
  }
  /** 只读模型身份；不存在时返回 undefined，用于验证释放重建后的版本号复用。 */
  getTextModelIdentity(
    fsPath: string,
  ): Promise<{ readonly id: string; readonly versionId: number } | undefined>
  /**
   * 开始用弱引用记录此后每一个 `IOutlineService.outline` 取值（每代都是视图随后要渲染
   * 的一棵新树）及其首个符号。重复调用无效果；每轮记录有上限，探针自身有界。**每次
   * start 都开一轮新统计**（清空上一轮的读数）；这里不保留任何强引用，所以下面的计数
   * 回答的是「这一代能不能被回收」，而不是「它有没有被登记」。
   *
   * 仅 E2E 可用、显式 start/stop：生产路径不会武装它，stop 之后不再持有任何强引用。
   */
  startOutlineRetentionProbe(): void
  /** 停止记录（dispose 订阅）；读数保留，仍可读。 */
  stopOutlineRetentionProbe(): void
  /** 当前弱引用读数；只有经过强制回收（见 `armGcControl`）之后才有意义。 */
  getOutlineRetentionStats(): E2EOutlineRetentionStats
  /**
   * 分配一个只剩 `WeakRef` 引用的对象。spec 随后经 CDP 强制回收并读
   * `getGcControlState()`：控制位仍存活时，这一轮回收**未被证明**能回收不可达对象，
   * 同时读到的存活数也就不可解释——它把「已回收」与「没验证过」区分开。
   */
  armGcControl(): void
  /** 首次 arm 之前是 `unarmed`；否则表示控制位是否挺过了最近一次强制回收。 */
  getGcControlState(): E2EGcControlState
  // -- Keybindings probe ----------------------------------------------------
  /**
   * Resolve a single keystroke against KeybindingsRegistry (no when-clause
   * context). `no-match` means no binding for that key is registered at all —
   * the same condition the in-app key handler reports as "no binding registered
   * for this key". Backs the VSCode-compat keybinding reproduction spec.
   */
  resolveKeybinding(key: string): { kind: string; command?: string }
  /**
   * True once a command id is present in CommandsRegistry. Used to await the
   * extension host boot (e.g. `git.commit` from the built-in Git extension) so
   * the one-shot ExtensionsContribution keybinding reload has already run.
   */
  hasCommand(id: string): boolean
  /**
   * Command ids of every keybinding whose first chord equals `key`, ignoring the
   * `when` clause (so a binding present-but-context-gated still shows up). This is
   * the registration-level check: a binding to a lazily-registered monaco command
   * (e.g. editor.action.copyLinesDownAction) must end up here once the monaco
   * action bridge has run. resolveKeybinding() can't be used for when-claused
   * bindings since it evaluates `when` against the (unfocused) current context.
   */
  getKeybindingCommandsForKey(key: string): string[]
  /**
   * Every registered keybinding, normalized. Not filtered by `when` — the caller
   * decides. Enumerating the Monaco defaults (weight 50) from here is how a spec
   * learns which built-in editor keys exist at all; probing them one by one would
   * first require knowing the keys. Also carries `weight`, so "not registered" is
   * distinguishable from "registered but outranked".
   */
  getAllKeybindings(): readonly E2EKeybindingEntry[]
  /**
   * Command ids the `editor/context` menu resolves to under `context` (the keys
   * the caller wants set, e.g. `{ editorHasSelection: true, editorReadonly:
   * false }`), in menu order. A menu entry whose command is not registered still
   * renders and then does nothing when picked, so a spec uses this to assert the
   * ids it cares about — and that they resolve — without clicking the menu.
   */
  getEditorContextMenuCommands(context: Record<string, boolean>): string[]
  /**
   * The same decision `useGlobalKeybindingHandler` makes for `key` right now, with
   * the real context-key service bound — so `when` clauses (including the
   * `editorFocus` gate on every mirrored Monaco default) evaluate against live
   * state. Pass `pending` to trace a chord's second stroke.
   */
  traceKeybinding(key: string, pending?: readonly string[]): E2EKeybindingTrace
  /**
   * Snapshot of the user keybindings layer state for the "user binding missing"
   * race: the parsed user entries (what keybindings.json yielded) plus the
   * VSCode-layer diagnostics (parsed vs registered counts). When a ctrl+r user
   * binding silently loses to the VSCode-compat entry, this tells whether the
   * user layer was empty (file misread) or present-but-outranked (LIFO race).
   */
  getUserKeybindingDebug(): {
    userEntries: ReadonlyArray<{ key: string | null; command: string; when?: string }>
    vscodeParsedCount: number
    vscodeRegisteredCount: number
  }
  /**
   * Positive (non-removal) user-layer entries for ONE command, via
   * IUserKeybindingsService.getUserEntries. Backs the Keyboard Shortcuts editor
   * spec: after the define-keybinding flow a user entry must exist, and after
   * removal it must be gone — asserted on the service, not the DOM.
   */
  getUserKeybindingEntries(
    command: string,
  ): ReadonlyArray<{ key: string | null; command: string; when?: string }>
  /**
   * Write a configuration value at Memory scope, bypassing settings.json. Lets
   * specs flip runtime knobs (e.g. lowering
   * `workbench.chat.virtualizationThreshold` so a short timeline still exercises
   * the virtual-scroll path) without shipping fixtures of thousands of items.
   */
  updateConfigValue(key: string, value: unknown): void
  /**
   * Write a configuration value at User scope — the personal settings layer.
   * Resolves after the user-settings hydration, because a write that lands
   * before it is dropped. Needed for knobs that deliberately ignore the
   * workspace/Memory layers, e.g. `agentSettings.claude.planPermissionPolicy`.
   */
  updateUserConfigValue(key: string, value: unknown): Promise<void>
  /**
   * Rename an explorer resource (file/folder) by base name, via
   * ExplorerTreeService (the same path F2 uses). Returns the new URI string.
   * Fires the rename event that drives markdown link updating.
   */
  renameExplorerResource(fsPath: string, newName: string): Promise<string>
  /** Move an explorer resource into a destination directory. Returns the new URI string. */
  moveExplorerResource(fsPath: string, destDirFsPath: string): Promise<string>
  /** Read a workspace file's UTF-8 text from disk (post-edit assertion helper). */
  readWorkspaceFileText(fsPath: string): Promise<string>
  /**
   * Whether the workspace watcher has armed (the main-process subscription is
   * live). The recursive watch is deliberately deferred to the idle phase so it
   * does not compete with restore, and a file written before it arms produces
   * NO change event for anyone reading the shared stream. Poll this before
   * writing a file whose change a watcher-driven path must observe.
   */
  isWorkspaceWatchArmed(): boolean
  // -- Recency (MRU) probe --------------------------------------------------
  /**
   * 只读返回 Ctrl+Tab 使用的 MRU 列表，最近使用在前，不移动焦点或主动刷新。
   * 不含已关闭编辑器；Ctrl+P 会额外包含这些条目，不能用此探针断言其完整顺序。
   * 焦点同步到 MRU 有延迟，而 picker 仅在打开时快照列表，顺序断言前须等待同步。
   */
  getRecentTargets(): readonly E2ERecentTarget[]
  // -- Views / view-container customization probe ---------------------------
  /** Id of the container a view currently lives in (custom location aware). */
  getViewContainerByViewId(viewId: string): string | undefined
  /** Id of the currently active (visible) view container at a location. */
  getActiveViewContainerId(location: number): string | undefined
  /** Ids of the views in a container, in display order. */
  getViewIdsByContainer(containerId: string): readonly string[]
  /**
   * Top-level nodes of an extension-contributed tree view, pulled lazily from
   * the host through the TreeViewsService cache (label + collapsible state).
   */
  getTreeItems(viewId: string): Promise<readonly E2ETreeItem[]>
  /**
   * Timeline entries for a resource, flattened across every provider whose
   * schemes cover it (label + timestamp + optional contextValue).
   */
  getTimelineItems(uri: string): Promise<readonly E2ETimelineItem[]>
  /** Container ids at a location, in display order. */
  getViewContainerIdsByLocation(location: number): readonly string[]
  /** Move views into an existing container. */
  moveViewsToContainer(viewIds: readonly string[], targetContainerId: string): void
  /** Move a view to a location, generating a new container there. */
  moveViewToLocation(viewId: string, location: number): void
  /** Reorder a view within its container, dropping it onto `targetViewId`'s slot. */
  moveViewInContainer(containerId: string, viewId: string, targetViewId: string): void
  /** Move a whole container to another location. */
  moveViewContainerToLocation(containerId: string, location: number): void
  /** Merge every view of one container into another (the drag-to-centre gesture). */
  mergeViewContainerInto(sourceContainerId: string, targetContainerId: string): void
  /** A view's collapsed flag (defaults to false when unset). */
  getViewCollapsed(viewId: string): boolean
  /** Set a view's collapsed flag (persisted). */
  setViewCollapsed(viewId: string, collapsed: boolean): void
  /** A view's last persisted expanded size in px (undefined when never recorded). */
  getViewSize(viewId: string): number | undefined
  /** A view's authoritative persisted size (immune to live layout bookkeeping). */
  getPersistedViewSize(viewId: string): number | undefined
  /** Force-flush any pending view-customization save. Resolves when on disk. */
  flushViewCustomizationsSave(): Promise<void>
  /** Reset all view-container customizations to defaults. */
  resetViewLocations(): void
  /**
   * Register a fake inline-completion provider on the active Monaco editor that
   * always offers `text` at the cursor. Returns false when no file editor is
   * active. Lets the inline-completion spec exercise the ghost-text → Tab accept
   * path without a live AI model. Idempotent: a second call replaces the first.
   */
  installFakeInlineCompletion(text: string): boolean
  /**
   * The inline suggestion (ghost text) currently shown by the active editor's
   * inline-completions controller, or undefined when none is visible. Used to
   * assert a suggestion appeared before pressing Tab and disappeared after.
   */
  getActiveInlineSuggestionText(): string | undefined
  /**
   * Register a fake inline-EDIT (Next Edit Suggestion) provider on the active
   * Monaco editor that returns a whole-line replacement of [startLine, endLine]
   * (1-based, inclusive) with `text`, flagged isInlineEdit. Returns false when no
   * file editor is active. Lets the NES spec exercise the inline-edit → jump →
   * accept path without a live AI model. Idempotent: a second call replaces the
   * first.
   */
  installFakeInlineEdit(startLine: number, endLine: number, text: string): boolean
  /**
   * The inline edit currently offered by the active editor's inline-completions
   * controller (its inlineEditState), or undefined when none. Used to assert an
   * inline edit appeared and to read its replacement text.
   */
  getActiveInlineEditText(): string | undefined
  // -- Bug recording probe --------------------------------------------------
  /** Start a bug recording (same path as the Start Bug Recording command). */
  startBugRecording(): Promise<E2EBugRecordingStatus>
  /**
   * Stop the recording and export the evidence bundle, bypassing the redaction
   * dialog by passing the choice directly. Returns the bundle description so the
   * spec can unzip and assert on its contents.
   */
  stopBugRecording(redact: boolean): Promise<E2EBugRecordingResult>
  /** Record a manual step marker (forces a screenshot). */
  markBugRecordingStep(): Promise<void>
  /** Current recording status as mirrored from the main process. */
  getBugRecordingStatus(): E2EBugRecordingStatus

  // -- AI debug probe -------------------------------------------------------
  /**
   * Summaries of every recorded "direct provider" AI request, newest first, via
   * IAiDebugService. Each AI call (inline completion / session title / commit /
   * extension) lands here once it finishes. Backs the AI Debug panel.
   */
  getAiDebugRecords(): Promise<readonly E2EAiDebugRecord[]>
  /** Clear all recorded AI requests. */
  clearAiDebugRecords(): Promise<void>
  /**
   * Replay a recorded AI request as offline mock data (no model call) and return
   * the concatenated text emitted by its replayed chunks. Resolves once the
   * replay ends. Returns undefined when the record id is unknown.
   */
  replayAiDebugRecord(id: string): Promise<string | undefined>
  // -- AI model settings probe ---------------------------------------------
  /** Replace the persisted provider entries (rewrites aiSettings.json). */
  aiSetProviders(entries: readonly E2EAiProviderEntry[]): Promise<void>
  /** Replace the user model knowledge layer (rewrites aiSettings.json `models`). */
  aiSetModelKnowledge(entries: Readonly<Record<string, E2EAiModelKnowledge>>): Promise<void>
  /** Resolved models across every provider (three-segment id + metadata). */
  aiGetModels(): Promise<readonly E2EAiModelInfo[]>
  /** Configuration problems found while resolving `providers[]`. */
  aiGetProviderIssues(): Promise<readonly E2EAiProviderIssue[]>
  /** Persist per-model configuration into aiSettings.json `modelSettings` (defaults dropped). */
  aiSetModelConfiguration(modelId: string, config: E2EAiModelConfiguration): Promise<void>
  /** Resolved per-model configuration (schema default → user settings). */
  aiGetModelConfiguration(modelId: string): Promise<E2EAiModelConfiguration>
  /**
   * Aggregated startup timeline (main + renderer perf marks). Backs the @perf
   * spec that records startup phase durations as a CI artifact for regression
   * observability. See renderer TimerService.getStartupMetrics().
   */
  getStartupMetrics(): Promise<E2EStartupMetrics>
  /**
   * Session snapshot of the interaction-responsiveness floor (Event Timing
   * aggregation + slow-interaction counts). Backs the smoke spec that forces a
   * busy main thread and asserts a slow interaction was recorded. Note only
   * interactions ≥16ms are sampled (Event Timing duration threshold).
   */
  getInteractionPerfSummary(): E2EInteractionPerfSummary
  /**
   * Snapshot the renderer memory watermark, optionally forcing a release first.
   * `forceLevel` is `elevated` | `critical`; omit it to observe without releasing.
   */
  getMemoryPressure(forceLevel?: 'elevated' | 'critical'): Promise<E2EMemoryPressure>
  /**
   * The window's heap-snapshot round, as main sees it. Read-only on purpose: starting a
   * round is the user's decision (the command + its consent dialog are the only entry),
   * so a spec asserts on the state a real run reached rather than driving it.
   */
  getHeapSnapshotStatus(): Promise<E2EHeapSnapshotStatus>
  /**
   * Replay a series of heap readings through the reminder's real policy and notification
   * path. The reminder needs ten minutes above the elevated line, which a spec cannot
   * spend and cannot fake — the watermark reads a live renderer's `performance.memory` and
   * has no setter — so only the readings are synthetic here; the decision, the toast and
   * the action behind it are the shipping ones. Live readings stop feeding the policy for
   * the rest of this renderer's life, otherwise an ordinary reading would land between two
   * replayed ones and reset the stretch being built.
   */
  driveMemoryReminder(samples: readonly E2EMemoryReminderSample[]): void
  /** Every decision the most recent replay produced, in order. */
  getMemoryReminderDecisions(): E2EMemoryReminderDecision[]
  /** The reminder state the most recent replay left behind. */
  getMemoryReminderState(): E2EMemoryReminderState
  /**
   * Renderer work counters accumulated since process start, plus the current absolute
   * gauges. Reads the same module the heap reporter drains, but non-destructively, so a
   * spec can assert what a stream *cost* — by differencing two readings — without
   * waiting for a memory-pressure sample that a fixed build never reaches, and without
   * racing the sampler for the same numbers.
   */
  getHeapFlowCounters(): E2EHeapFlowCounters
  /**
   * 文档镜像管道此刻的读数。与 `flow=` 的 `docpush` / `docdrop` 是两种量纲：那两个是**区间
   * 累计**，这里是**瞬时持有**（这一刻积压 + 在途）。
   */
  getDocumentSyncStats(): E2EDocumentSyncStats
  /** 活动编辑器缓冲区是否脏；没有活动编辑器（或它不支持 dirty）时 undefined。 */
  isActiveEditorDirty(): boolean | undefined
  /**
   * Dirty state of the first open editor whose resource matches `uri`, across
   * all windows. Copies in auxiliary windows share a Monaco model, so this is
   * how a spec proves the other window observes an edit.
   */
  isEditorUriDirty(uri: string): boolean | undefined
  /** 活动文件编辑器模型文本的长度与指纹；没有文件编辑器挂载时 undefined。见 {@link E2ETextDigest}。 */
  getActiveEditorTextDigest(): E2ETextDigest | undefined
  /**
   * Drive one poll cycle of the Swarm review-notification contribution
   * synchronously (its own timer is 60s — far too slow for a spec). Resolves once
   * the poll + notify decision has run. No-op if the contribution isn't live.
   */
  driveSwarmNotificationPoll(): Promise<void>
  /**
   * Ids of each batch of newly-actionable reviews the Swarm notification
   * contribution decided to notify about, in order. Observes the contribution's
   * actual job — independent of the main-side blur gate / OS notification support
   * that make the desktop toast unobservable in a headless run.
   */
  getSwarmNotifiedReviewIds(): readonly (readonly string[])[]
  /** Diagnostic snapshot of the Swarm notification contribution's most recent poll:
   *  the actionable id set, so a spec can detect when the baseline has primed. */
  getSwarmNotifyDiag(): { lastActionable: readonly string[] }
  /**
   * Every desktop notification an extension asked the renderer bridge to raise
   * (`_workbench.showSystemNotification`), in order. Observes the bridge crossing
   * — the one thing the caller's job consists of — because the Toast itself is
   * raised main-side and gated on window blur + user presence, neither of which
   * holds in a headless run.
   */
  getSystemNotifications(): readonly E2ESystemNotification[]
  // -- Remote (remote-ssh) filesystem / search / watcher probe --------------
  /** Read a resource's UTF-8 text via IFileService (any scheme, incl. remote-ssh). */
  readFileText(uri: string): Promise<string>
  /** Write UTF-8 text to a resource via IFileService (creates/overwrites). */
  writeFileText(uri: string, text: string): Promise<void>
  /** stat a resource via IFileService; null when it does not exist. */
  statResource(uri: string): Promise<E2EResourceStat | null>
  /** Names of a directory's direct children via IFileService.list. */
  listResource(uri: string): Promise<readonly string[]>
  /** Delete a resource via IFileService. */
  deleteResource(uri: string): Promise<void>
  /** Full text search over an explicit root; returns hit resource URI strings. */
  searchTextInRoot(root: string, pattern: string): Promise<readonly string[]>
  /** Arm a recursive watch on a folder and reset the buffered change-event set. */
  watchFolder(uri: string): Promise<void>
  /** Change events buffered since the last watchFolder call. */
  getWatchedChangeEvents(): readonly E2EWatchedChangeEvent[]
  /** Latest known per-authority remote-connection state. */
  getRemoteConnections(): Promise<readonly E2ERemoteConnectionStatus[]>
  /** Drop the management socket for an authority to exercise transparent reconnect (E2E only). */
  dropRemoteSocket(authority: string): Promise<void>
  /** Drop the extension-host tunnel socket for an authority (E2E only). */
  dropRemoteExtensionHostSocket(authority: string): Promise<void>
  /**
   * Restart the remote daemon behind an authority as a new generation (new
   * port/token) and walk the normal recovery path, as if it had been restarted
   * or upgraded out-of-band (E2E only). Backs the remote ext-host rebuild spec.
   */
  restartRemoteDaemon(authority: string): Promise<void>
  // -- Remote workspace UI probe --------------------------------------------
  /**
   * Open a workspace folder by URI string (any scheme, incl. remote-ssh), going
   * through IWorkspaceService.openFolder exactly like the command flow — bypasses
   * the folder dialog. Backs the remote workspace-open chain spec.
   */
  openWorkspaceUri(uri: string): Promise<void>
  /**
   * Open a file by URI string through the editor resolver (any scheme, incl.
   * remote-ssh). Backs the remote open/edit/save chain spec.
   */
  openUri(uri: string): Promise<void>
  /** Current workspace folder URI string (scheme-preserving), or undefined. */
  getCurrentWorkspaceUri(): string | undefined
  /** Recent-workspaces folder URI strings (scheme-preserving), most-recent first. */
  getRecentWorkspaceUris(): readonly string[]
  /**
   * The window's current remote-ssh authority, via the renderer's unified getter
   * (`currentRemoteAuthority`): the workspace folder's authority when the
   * workspace is remote, otherwise the window's argv authority (an empty remote
   * window created via "New Window" carries it), otherwise undefined. A local
   * workspace is always a local window — it never falls back to the argv
   * authority.
   */
  getWindowRemoteAuthority(): Promise<string | undefined>
  // -- File clipboard probe ------------------------------------------------
  /**
   * Snapshot of the shared file clipboard as the explorer cut/copy/paste
   * commands see it (read-only). Backs the file-clipboard spec's assertions
   * about source/isCut/URIs without touching the OS clipboard state directly.
   */
  readClipboardSnapshot(): Promise<E2EFileClipboardSnapshot>
  // -- Mobile gateway probe ------------------------------------------------
  /**
   * Live phone-gateway state from the main process. `listenAddress` is the
   * actual `host:port` after binding (the configured port may be an ephemeral
   * one in e2e), and `origins[0]` is the loopback origin the PWA is served at.
   */
  getMobileGatewayStatus(): Promise<E2EMobileGatewayStatus>
  /**
   * Merge a field-level patch into `gateway.json` through the same service path
   * the settings page uses. Resolves with the validation outcome.
   */
  updateMobileGatewayConfig(patch: {
    enabled?: boolean
    keepRunningInBackground?: boolean
    launchAtLogin?: boolean
  }): Promise<{ ok: boolean; errors: string[] }>
  /** Paired devices with their live notification switch (no tokens leave main). */
  listMobileDevices(): Promise<readonly E2EMobileDevice[]>
}

declare global {
  interface Window {
    [E2E_PROBE_ENABLED_KEY]?: boolean
    [E2E_PROBE_KEY]?: E2EProbe
  }
}
