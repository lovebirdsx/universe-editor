/**
 * In-process LSP client for the TypeScript plugin. Spawns the vendored
 * `typescript-language-server` (which drives TypeScript's bundled tsserver)
 * through Electron's own Node runtime (process.execPath + ELECTRON_RUN_AS_NODE)
 * and owns the standard-LSP connection (vscode-jsonrpc over stdio).
 *
 * Ported from the former main-process TypescriptLanguageClientService: same
 * spawn / env-sanitize / initialize-handshake / crash-restart skeleton, minus
 * the Electron/platform coupling. Which server to run (vendored TSLS or the Go
 * native LSP) is decided by the main process and injected via env
 * (UNIVERSE_TS_SERVER_KIND + UNIVERSE_TSLS_CLI/TSSERVER or UNIVERSE_TSGO_BIN);
 * path resolution is the only Electron-aware piece and stays in main.
 * Diagnostics are server PUSH, surfaced via onDiagnostics.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { basename, dirname, normalize, sep } from 'node:path'
import { Writable } from 'node:stream'
import {
  Emitter,
  CancellationTokenSource as RpcCancellationTokenSource,
  type CancellationToken as RpcCancellationToken,
  type Event,
} from 'vscode-jsonrpc'
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js'
import { URI } from 'vscode-uri'
import type {
  CancellationToken,
  TextDocumentContentChangeEvent,
} from '@universe-editor/extension-api'
import { consoleTsLogger, type TsLogger } from './logger.js'
import type {
  CodeAction,
  CodeActionContext,
  CodeLens,
  CompletionItem,
  CompletionList,
  Definition,
  DefinitionLink,
  Diagnostic,
  DocumentSymbol,
  Hover,
  Location,
  Position,
  Range,
  SemanticTokens,
  SignatureHelp,
  SymbolInformation,
  WorkspaceEdit,
  WorkspaceSymbol,
} from 'vscode-languageserver-types'

/** Global key the extension host installs for in-process built-in extensions.
 *  KEEP IN SYNC with `packages/extension-host/src/errorReporter.ts`. */
const BUILTIN_UNEXPECTED_ERROR_KEY = '__universeReportUnexpectedError__'

/** Route a fatal LSP forensics Error through the host's unexpected-error path so
 *  it lands in the renderer's errors.jsonl. Absent outside the host (tests,
 *  probes) it is a no-op — the output-channel log remains the interactive face. */
function reportUnexpectedError(error: Error): void {
  const report = (globalThis as Record<string, unknown>)[BUILTIN_UNEXPECTED_ERROR_KEY] as
    | ((e: unknown) => void)
    | undefined
  report?.(error)
}

export interface PublishDiagnosticsEvent {
  readonly uri: string
  readonly version?: number
  readonly diagnostics: readonly Diagnostic[]
}

/**
 * Which language-server implementation to spawn. `tsls` = vendored
 * typescript-language-server (a Node CLI run under ELECTRON_RUN_AS_NODE, which
 * forks the JS tsserver); `native` = the Go port's own LSP binary
 * (`tsgo --lsp --stdio`, a single self-contained process). The main process
 * picks one and hands it over via env (UNIVERSE_TS_SERVER_KIND + paths).
 */
export type TsServerSpec =
  | { kind: 'tsls'; cli: string; tsserver: string; version: string }
  | { kind: 'native'; binary: string; version: string }

/**
 * Lifecycle state of the language server, surfaced so the UI can tell the user
 * it is coming up. `starting` covers the spawn + `initialize` handshake window
 * (during which every language request blocks in `_ready()`); `ready` once the
 * handshake completes; `error` when the server can't be started.
 */
export type LspServerState = 'starting' | 'ready' | 'error'

/** Mirrors LSP `CompletionContext` (triggerKind 1 = invoked, 2 = char, 3 = re-trigger). */
export interface CompletionContext {
  readonly triggerKind: 1 | 2 | 3
  readonly triggerCharacter?: string
}

/** Mirrors LSP `SignatureHelpContext`. */
export interface SignatureHelpContext {
  readonly triggerKind: 1 | 2 | 3
  readonly triggerCharacter?: string
  readonly isRetrigger: boolean
}

const CROSS_PROJECT_REQUESTS = new Set([
  'textDocument/references',
  'textDocument/implementation',
  'textDocument/rename',
  'workspace/symbol',
  'workspace/executeCommand', // fileReferences; projectInfo bypasses the provider path
])

/**
 * Stripped from the child env (same rationale as the host/AcpHost): the
 * ELECTRON_* flags would make a Node-shaped child reinterpret its entrypoint as
 * an Electron helper, and NODE_OPTIONS could inject --inspect / --require.
 * ELECTRON_RUN_AS_NODE is re-added explicitly after sanitizing.
 */

const ENV_DENYLIST: readonly string[] = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_FORCE_IS_PACKAGED',
  'ELECTRON_DEFAULT_ERROR_MODE',
  'ELECTRON_ENABLE_LOGGING',
  'ELECTRON_ENABLE_STACK_DUMPING',
  'NODE_OPTIONS',
]

/** Crash-restart backstop: at most N respawns inside a rolling window. */
const MAX_CRASH_RESTARTS = 3
const CRASH_WINDOW_MS = 60_000

/** V8 heap ceiling actually enforced by the Electron runtime tsserver runs on.
 *  `--max-old-space-size` values above this are silently clamped (~4092 MB;
 *  Electron reports a 4192 MB heap limit), so an OOM restart loop cannot be
 *  escaped by raising `js/ts.tsserver.maxMemory` past it. */
export const ELECTRON_HEAP_CAP_MB = 4096

/** After the `initialize` handshake, how long to wait for tsserver to begin
 *  loading a project before declaring the server ready anyway. Covers workspaces
 *  with no TS/JS project (nothing ever loads) without hanging the spinner. */
const READY_GRACE_MS = 2_000

/** tsserver's project-load progress carries this title (matches VSCode). We only
 *  treat progress whose title starts with this as "loading a project"; other
 *  workDoneProgress (e.g. go-to-source-definition) must not gate readiness. */
const PROJECT_LOADING_TITLE = 'Initializing'

/** Workspace-symbol cap (VSCode's TS extension passes maxResultLimit 256 to
 *  navto; TSLS doesn't, so we slice the relevance-sorted result ourselves). */
const MAX_WORKSPACE_SYMBOLS = 256

/** tsserver heap cap, forwarded as `--max-old-space-size` by the language server
 *  (VSCode's `js/ts.tsserver.maxMemory` default). Without it the
 *  server inherits Node's default heap and a multi-MB d.ts can OOM tsserver.
 *  Overridable via the setting of the same name — a huge generated d.ts plus a
 *  large project can legitimately need more than 3 GB (exit code 134). TSLS-only:
 *  the native binary manages its own (Go) memory. */
const MAX_TSSERVER_MEMORY_MB = 3072

/** didOpen payloads above this get an info log — large-file forensics. */
const LARGE_DOC_LOG_CHARS = 1024 * 1024

/** Recent tsserver stderr lines kept for the crash report in `_onProcGone`. */
const STDERR_TAIL_LINES = 10

/** Non-stack stderr lines (e.g. "Error: tsserver process has exited ...") kept
 *  separately: TLS dumps 10+ stack frames on a tsserver exit, which pushes the
 *  headline out of the 10-line tail window. */
const STDERR_HEAD_LINES = 5

/** tsserver's own stderr reaches us via LSP `window/logMessage` (TLS forwards
 *  `onStdErr` through `tsserverLogger`), never via the TLS process stderr. Keep
 *  error/warning lines so crash/OOM evidence survives; a V8 OOM chunk carries
 *  GC preamble lines before the FATAL line, so split multi-line messages. */
const SERVER_LOG_TAIL_LINES = 40
const SERVER_LOG_LINE_CHARS = 400
const GONE_SERVER_ERROR_LINES = 5

/** OOM crashes spaced further apart than this are not part of one streak. */
const OOM_STREAK_WINDOW_MS = 10 * 60_000

/** Textual OOM evidence — Electron-as-node OOM surfaces as exit code 1 and/or
 *  the V8 FATAL text on tsserver stderr (forwarded via window/logMessage). */
const OOM_EVIDENCE_RE =
  /exit code:\s*134|exited\. code:\s*134|out of memory|allocation failed|reached heap limit/i

/** LSP `MessageType`: Error = 1, Warning = 2. */
const LSP_MESSAGE_TYPE_ERROR = 1
const LSP_MESSAGE_TYPE_WARNING = 2

/** Debounce between a document change and a pull-diagnostic request. Only used
 *  when the server speaks LSP 3.17 pull diagnostics (diagnosticProvider) and
 *  never pushes `publishDiagnostics` (e.g. tsgo). 400ms mirrors VSCode's
 *  interactivity threshold for error markers. */
const PULL_DIAGNOSTIC_DEBOUNCE_MS = 400

/** jsonrpc rejects every in-flight request with one of these codes when its
 *  connection is disposed (-32097 PendingResponseRejected) or goes inactive
 *  (-32096 ConnectionInactive) mid-request — the signature of a language server
 *  that died (or restarted) while we awaited an answer, not a real LSP error. */
const CONNECTION_LOST_CODES: ReadonlySet<number> = new Set([-32097, -32096])

function sanitizeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (ENV_DENYLIST.includes(k)) continue
    out[k] = v
  }
  return out
}

/**
 * Wraps the child's stdin so jsonrpc writes that land after the process has died
 * are dropped instead of throwing ERR_STREAM_DESTROYED (jsonrpc's internal
 * $/cancelRequest, responses).
 */
function guardedWritable(stdin: Writable): Writable {
  return new Writable({
    write(chunk, encoding, callback) {
      if (stdin.destroyed || !stdin.writable) {
        callback()
        return
      }
      stdin.write(chunk, encoding, callback)
    },
  })
}

/** A `name === 'Canceled'` error — survives the ext-host RPC round-trip and is
 *  silently dropped by platform's `isCancellationError` on the renderer. */
function canceledError(): Error {
  const err = new Error('Canceled')
  err.name = 'Canceled'
  return err
}

/** tsserver creates projects lazily (on didOpen / tsconfig discovery), so a
 *  semantic request for a file it has no project for fails with "No Project."
 *  (tsgo phrases it "no project found for URI …" — the `i` flag covers both).
 *  An expected transient state, not a failure. */
function isNoProjectError(err: unknown): boolean {
  const message = (err as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' && /no project/i.test(message)
}

/** A CodeLens' `data` carries `{kind,uri}` (tsgo's shape) — the uri is what the
 *  references fallback and the degrade log both key off. */
function codeLensUri(lens: CodeLens): string | undefined {
  const uri = (lens.data as { uri?: unknown } | undefined)?.uri
  return typeof uri === 'string' ? uri : undefined
}

/** The parts of the host's TextDocument the client needs; object identity tells
 *  one open incarnation from the next when a closed model is reopened with its
 *  version reset to 1. */
export interface HostDocument {
  readonly languageId: string
  readonly version: number
  getText(): string
}

interface OpenDoc {
  languageId: string
  /** Live host model, or a static snapshot after a pin close. A new host model
   *  always needs a full-text reconcile even when its version ties the old one. */
  hostDoc: HostDocument
  /** Host version whose text the server is known to hold on this connection. */
  hostVersion: number
  /** Last LSP wire version sent — monotonic across reopens, independent of the
   *  host model's version (which resets when Monaco recreates the model). */
  sentVersion: number
  sentLanguageId: string
  /** Host incarnation delivered on the current connection; guards against a
   *  duplicate full-text send when a start replay races the open call. */
  sentHostDoc: HostDocument | undefined
  /** Connection generation that received this doc's didOpen. */
  sentGeneration: number
  /** A restricted keep-alive pin must be probed anew after reconnect, unlike a prewarm seed. */
  restricted?: boolean
}

/** User-facing CodeLens toggles (js/ts.referencesCodeLens.* / implementationsCodeLens.*).
 *  Values are shared by the TS and JS namespaces for references; implementations
 *  is TypeScript-only. Defaults match VSCode (all off). */
export interface CodeLensSettings {
  readonly referencesCodeLens: { enabled: boolean; showOnAllFunctions: boolean }
  readonly implementationsCodeLens: {
    enabled: boolean
    showOnInterfaceMethods: boolean
    showOnAllClassMethods: boolean
  }
}

const DEFAULT_CODE_LENS_SETTINGS: CodeLensSettings = {
  referencesCodeLens: { enabled: false, showOnAllFunctions: false },
  implementationsCodeLens: {
    enabled: false,
    showOnInterfaceMethods: false,
    showOnAllClassMethods: false,
  },
}

/** Optional knobs for {@link LspClient}. */
export interface LspClientOptions {
  /** Read on every (re)start so a raised cap applies on the next crash-restart
   *  without reloading the window. TSLS-only (the native binary ignores it). */
  readonly getMaxTsServerMemoryMb?: () => Promise<number>
  /** tsserver file-log verbosity from the `js/ts.tsserver.log` setting (undefined
   *  for `off`). Resolved on every (re)start like the memory cap; the
   *  UNIVERSE_TS_LOG_LEVEL env override still wins inside `_logVerbosity`. */
  readonly getTsServerLogVerbosity?: () => Promise<string | undefined>
  /** CodeLens toggles from the js/ts.referencesCodeLens / implementationsCodeLens
   *  settings. Resolved on every (re)start and re-read on config change. */
  readonly getCodeLensSettings?: () => Promise<CodeLensSettings>
  readonly getReuseDeclarationProjects?: () => Promise<boolean>
  /** Timer injection for tests (defaults to global set/clearTimeout). */
  readonly timers?: { set: typeof setTimeout; clear: typeof clearTimeout }
  /** Diagnostic output; defaults to the console fallback (tests/probes). The
   *  plugin passes its "TypeScript" output-channel logger. */
  readonly logger?: TsLogger
}

export class LspClient {
  private _proc: ChildProcessWithoutNullStreams | undefined
  private _conn: MessageConnection | undefined
  /** Handshake done (`initialized` sent) — a config push before this is dropped
   *  by the server, so live toggles must wait for it. `_start` re-sends the
   *  settings right after the handshake, so nothing is lost. */
  private _initialized = false
  /** In-flight (or resolved) start, making `_ready` idempotent. Resolves only
   *  after the LSP `initialize` handshake completes. */
  private _starting: Promise<void> | undefined
  private _disposed = false
  private readonly _restartTimestamps: number[] = []
  /** Open documents we've forwarded, replayed on crash restart. */
  private readonly _open = new Map<string, OpenDoc>()
  /** `<uri>#<didOpen>#<delivered>` keys already reported by `_reportNoProject`.
   *  Hover and completion fire per keystroke, so an unattributable file would
   *  otherwise flood the channel with identical degrade lines. */
  private readonly _noProjectReported = new Set<string>()
  /** Bumped once per successful connection start; `OpenDoc.sentGeneration`
   *  matching this means the current server already holds the doc. */
  private _generation = 0
  /** Seed documents pinned open to keep workspace projects loaded (prewarm).
   *  A monorepo needs one seed per tsconfig, since tsserver's navto only searches
   *  the project owning an open file. A user `didClose` of a pinned uri is ignored
   *  so its project stays resident. */
  private readonly _pinnedUris = new Set<string>()
  private readonly _getReuseDeclarationProjects: (() => Promise<boolean>) | undefined
  private _reuseDeclarationProjects = false
  private readonly _openingDeclarations = new Map<string, Promise<void>>()
  /** Restricted documents (including keep-alive pins) → default config to restore. */
  private readonly _deferredProjects = new Map<string, string>()
  private _upgradingDeclarations: Promise<void> | undefined

  /** Configured projects the plugin knows about (tsconfig absolute paths plus
   *  their match-normalized directory, longest first), used to attribute open
   *  files to a project in logs and for the keep-alive pin. Heuristic only —
   *  tsserver's real assignment (include/exclude, references) may differ, which
   *  is why logs say `project≈`. */
  private _projects: ReadonlyArray<{ readonly tsconfig: string; readonly dir: string }> = []
  private readonly _configByPath = new Map<string, string>()
  /** Open, non-pinned doc count per project tsconfig — the keep-alive pin arms
   *  when it drops to one remaining file. */
  private readonly _projectOpen = new Map<string, number>()
  /** Pinned doc count per project tsconfig: one pin already keeps the project
   *  resident, so a project that has one needs no further keep-alive pins. */
  private readonly _projectPinned = new Map<string, number>()

  /** Semantic-tokens legend the server announces in its `initialize` response.
   *  Undefined until the handshake completes (or if the server omits it). */
  private _semanticTokensLegend: SemanticTokensLegend | undefined

  /** Pull-diagnostic mode, set from the initialize response when the server
   *  advertises `diagnosticProvider` (LSP 3.17): such servers (tsgo) never push
   *  real `publishDiagnostics`, so we poll `textDocument/diagnostic` per open
   *  doc, debounced after each didOpen/didChange. */
  private _pullDiagnostics = false
  private readonly _pullTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly _inFlightPulls = new Set<string>()
  /** Bumped on every connection teardown so late pull responses from a dead
   *  server can't overwrite fresh diagnostics. */
  private _connGeneration = 0

  private readonly _onDiagnostics: (e: PublishDiagnosticsEvent) => void
  /** Called when the server asks the client to refresh CodeLenses
   *  (`workspace/codeLens/refresh`), e.g. after project graph changes. */
  private _onCodeLensRefresh: (() => void) | undefined
  /** Called (at most once per client) when the server dies with an OOM signature. */
  private _onServerOOM: ((limitMb: number) => void) | undefined
  private _oomNotified = false
  /** Consecutive OOM crashes inside OOM_STREAK_WINDOW_MS; a slow OOM loop
   *  (replay → reload → crash) slips through the rolling crash window, so this
   *  streak pauses auto-restart after MAX_CRASH_RESTARTS. */
  private _oomRestartCount = 0
  private _lastOomAt = 0
  /** Set when the OOM streak trips; blocks `_ready()` from respawning on the
   *  next user request until an explicit `restart()`. */
  private _oomPaused = false
  /** Heap cap actually applied to the running server; refreshed from the setting
   *  on every (re)start, so raising it takes effect on the next crash-restart. */
  private _maxTsServerMemoryMb = MAX_TSSERVER_MEMORY_MB
  private readonly _getMaxTsServerMemoryMb: (() => Promise<number>) | undefined
  /** tsserver file-log verbosity last resolved from the setting; undefined means
   *  no file log (the `off` default). */
  private _tsServerLogVerbosity: string | undefined
  private readonly _getTsServerLogVerbosity: (() => Promise<string | undefined>) | undefined
  /** CodeLens toggles last resolved from the settings; re-read on config change. */
  private _codeLensSettings: CodeLensSettings = DEFAULT_CODE_LENS_SETTINGS
  private readonly _getCodeLensSettings: (() => Promise<CodeLensSettings>) | undefined
  private readonly _timers: { set: typeof setTimeout; clear: typeof clearTimeout }
  private readonly _log: TsLogger

  /** Current lifecycle state, fed to `onDidChangeState`. Starts `starting` since
   *  construction is immediately followed by a prewarm/first request that spawns. */
  private _state: LspServerState = 'starting'
  private readonly _onDidChangeState = new Emitter<LspServerState>()
  /** Fires whenever the server's lifecycle state changes (starting/ready/error). */
  readonly onDidChangeState: Event<LspServerState> = this._onDidChangeState.event

  /** Rolling tail of tsserver stderr, attached to the crash report so OOM
   *  evidence ("JavaScript heap out of memory") lands next to the exit code. */
  private readonly _stderrTail: string[] = []
  private readonly _stderrHead: string[] = []
  /** Rolling buffer of tsserver error/warning messages received via
   *  `window/logMessage` (tsserver stderr is forwarded there, not to TLS stderr). */
  private readonly _serverLogTail: string[] = []

  /** In-flight project-load progress tokens (from `window/workDoneProgress`, title
   *  "Initializing JS/TS…"). Non-empty ⇒ tsserver is still building a program, so
   *  semantic tokens / CodeLens aren't accurate yet. This — not the near-instant
   *  `initialize` handshake — is what "ready" tracks. */
  private readonly _loadingTokens = new Set<ProgressToken>()
  /** After the handshake, wait briefly for a project load to start. If none does
   *  (a workspace with no TS project, or a pure-JS folder), settle to `ready` so
   *  the spinner doesn't hang forever. Cleared once a load begins. */
  private _readyGraceTimer: ReturnType<typeof setTimeout> | undefined
  /** True between a successful handshake and the moment we've resolved readiness
   *  (either a project finished loading, or the grace window elapsed with none). */
  private _awaitingProjectLoad = false

  constructor(
    private readonly _spec: TsServerSpec,
    private readonly _workspaceRoot: string | undefined,
    onDiagnostics: (e: PublishDiagnosticsEvent) => void,
    options: LspClientOptions = {},
  ) {
    this._onDiagnostics = onDiagnostics
    this._getMaxTsServerMemoryMb = options.getMaxTsServerMemoryMb
    this._getTsServerLogVerbosity = options.getTsServerLogVerbosity
    this._getCodeLensSettings = options.getCodeLensSettings
    this._getReuseDeclarationProjects = options.getReuseDeclarationProjects
    this._timers = options.timers ?? { set: setTimeout, clear: clearTimeout }
    this._log = options.logger ?? consoleTsLogger
  }

  /** Register the OOM listener: fires when the server died with the V8
   *  out-of-memory signature, so the plugin can point the user at the
   *  `js/ts.tsserver.maxMemory` setting. */
  onServerOOM(listener: (limitMb: number) => void): void {
    this._onServerOOM = listener
  }

  /** Register the CodeLens refresh listener (the plugin bridges it to the
   *  provider's `onDidChangeCodeLenses`). */
  onCodeLensRefresh(listener: () => void): void {
    this._onCodeLensRefresh = listener
  }

  /** Re-read the CodeLens settings and re-send `workspace/didChangeConfiguration`
   *  plus fire a CodeLens refresh, so a js/ts.* CodeLens toggle change takes
   *  effect without reloading the window. */
  async refreshCodeLensConfiguration(): Promise<void> {
    await this._applyCodeLensSettings()
    const conn = this._conn
    // Pre-handshake the server ignores config pushes; `_start` sends the fresh
    // settings itself right after `initialized`, so skipping here loses nothing.
    if (!conn || !this._initialized) return
    this._sendDidChangeConfiguration(conn)
    this._onCodeLensRefresh?.()
  }

  /** The server's current lifecycle state. */
  get spec(): TsServerSpec {
    return this._spec
  }

  get state(): LspServerState {
    return this._state
  }

  private _setState(state: LspServerState): void {
    if (this._state === state) return
    this._state = state
    this._onDidChangeState.fire(state)
  }

  // --- prewarm -------------------------------------------------------------

  /**
   * Hand the client the workspace's tsconfig inventory (absolute paths) so it
   *  can attribute open files to their configured project in logs and pin the
   *  last open file of a project instead of closing it (see `didClose`).
   *  Best-effort: a tsconfig created after this call just isn't tracked.
   */
  setProjects(tsconfigs: readonly string[]): void {
    this._configByPath.clear()
    for (const file of tsconfigs) this._configByPath.set(this._matchKey(file), file)
    this._projects = tsconfigs
      .map((tsconfig) => ({ tsconfig, dir: `${this._matchKey(dirname(tsconfig))}${sep}` }))
      .sort((a, b) => b.dir.length - a.dir.length)
    this._log.info(`project attribution: tracking ${tsconfigs.length} tsconfig project(s)`)
  }

  /** Normalize a filesystem path for prefix matching (case-folded on Windows). */
  private _matchKey(fsPath: string): string {
    const normalized = normalize(fsPath)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }

  /** The configured project a document likely belongs to (longest directory
   *  prefix wins), or undefined for inferred-project / outside-workspace files. */
  private _attributeProject(
    uri: string,
  ): { readonly tsconfig: string; readonly dir: string } | undefined {
    if (this._projects.length === 0) return undefined
    // Host-local path: tsserver runs on this host, and the uri is already
    // scheme-gated to `file:` upstream (isServerBackedDocument).
    const filePath = this._matchKey(URI.parse(uri).fsPath)
    return this._projects.find((p) => filePath.startsWith(p.dir))
  }

  /** A tsconfig path shortened relative to the workspace root for log lines. */
  private _displayProject(tsconfig: string): string {
    const root = this._workspaceRoot
    if (root) {
      const prefix = `${normalize(root)}${sep}`
      const normalized = normalize(tsconfig)
      if (normalized.startsWith(prefix)) return normalized.slice(prefix.length)
    }
    return tsconfig
  }

  private _bumpCount(map: Map<string, number>, key: string, delta: number): void {
    const next = (map.get(key) ?? 0) + delta
    if (next <= 0) map.delete(key)
    else map.set(key, next)
  }

  /** Spawn tsserver and complete the `initialize` handshake ahead of the first
   *  language request. Idempotent (shares `_ready`), so a later real request
   *  reuses the already-warm connection instead of paying the cold start. */
  async ensureReady(): Promise<void> {
    await this._ready()
  }

  /**
   * Pin a seed document open to force tsserver to load a workspace project.
   * tsserver creates projects lazily — until at least one TS/JS file is open it
   * throws "No Project" for navto (workspace/symbol), so prewarming the process
   * alone isn't enough to make workspace symbols available before the user opens
   * a file. In a monorepo navto only searches the project owning an open file, so
   * one seed is pinned per tsconfig we want covered. Pinned documents stay open
   * for the client's lifetime (a user `didClose` of the same uri is ignored, see
   * `didClose`) and are replayed on crash restart via `_open`. Idempotent per uri.
   */
  async pinProject(uri: string, languageId: string, text: string): Promise<void> {
    if (this._pinnedUris.has(uri)) return
    this._pinnedUris.add(uri)
    const project = this._attributeProject(uri)
    if (project) this._bumpCount(this._projectPinned, project.tsconfig, 1)
    if (this._open.has(uri)) return // already really open — project is loaded
    await this.didOpen(uri, { languageId, version: 1, getText: () => text })
  }

  // --- document sync -------------------------------------------------------

  async didOpen(uri: string, hostDoc: HostDocument): Promise<void> {
    const project = this._attributeProject(uri)
    const existing = this._open.get(uri)
    let doc: OpenDoc
    if (existing) {
      doc = existing
      doc.hostDoc = hostDoc
      doc.languageId = hostDoc.languageId
    } else {
      doc = {
        languageId: hostDoc.languageId,
        hostDoc,
        hostVersion: -1,
        sentVersion: 0,
        sentLanguageId: '',
        sentHostDoc: undefined,
        sentGeneration: -1,
      }
      this._open.set(uri, doc)
      if (project && !this._pinnedUris.has(uri)) {
        this._bumpCount(this._projectOpen, project.tsconfig, 1)
      }
    }
    this._log.info(
      `didOpen ${uri} (project≈${project ? this._displayProject(project.tsconfig) : 'inferred'}, openDocs=${this._open.size})`,
    )
    const conn = await this._ready()
    const opening = this._openingDeclarations.get(uri)
    if (opening) {
      await opening
      if (this._conn !== conn) return
    }
    if (this._open.get(uri) !== doc || doc.hostDoc !== hostDoc) return
    if (doc.sentGeneration === this._generation) {
      if (doc.sentLanguageId !== doc.languageId) {
        this._deferredProjects.delete(uri)
        this._reopenDefault(conn, uri, doc)
        return
      }
      // A pin snapshot or a reopened model is a different host incarnation:
      // its version may have reset to 1, so only identity can tell whether the
      // server already has this text. Never gate the reconcile on version.
      if (doc.sentHostDoc !== hostDoc || hostDoc.version > doc.hostVersion) {
        this._sendFullChange(conn, uri, doc)
      }
      return
    }
    const parent = this._declarationParent(uri, doc)
    if (!parent) {
      this._sendOpen(conn, uri, doc)
      return
    }
    return this._beginDeclaration(conn, uri, doc, parent)
  }

  private async _beginDeclaration(
    conn: MessageConnection,
    uri: string,
    doc: OpenDoc,
    parent: string,
  ): Promise<void> {
    const probe = this._openDeclaration(conn, uri, doc, parent)
    this._openingDeclarations.set(uri, probe)
    try {
      await probe
    } finally {
      if (this._openingDeclarations.get(uri) === probe) this._openingDeclarations.delete(uri)
    }
  }

  private _declarationParent(uri: string, doc: OpenDoc): string | undefined {
    if (
      !this._reuseDeclarationProjects ||
      this._upgradingDeclarations ||
      !this._workspaceRoot ||
      (this._pinnedUris.has(uri) && !doc.restricted) ||
      doc.languageId !== 'typescript'
    )
      return undefined
    const resource = URI.parse(uri)
    if (resource.scheme !== 'file' || !/\.d\.[cm]?ts$/i.test(resource.path)) return undefined
    const file = this._matchKey(resource.fsPath)
    if (file.split(sep).includes('node_modules')) return undefined
    // Only a default tsconfig above the containing folder can be deferred.
    const parent = this._projects.find(
      (p) => basename(p.tsconfig) === 'tsconfig.json' && file.startsWith(p.dir),
    )
    if (!parent || dirname(file) === dirname(this._matchKey(parent.tsconfig))) return undefined
    return parent.tsconfig
  }

  private async _configuredProject(
    conn: MessageConnection,
    uri: string,
  ): Promise<string | undefined> {
    try {
      // The document may not be open in TSLS yet: send a host path, not an LSP URI.
      const response = await conn.sendRequest<{
        body?: { configFileName?: string; languageServiceDisabled?: boolean }
      }>('workspace/executeCommand', {
        command: 'typescript.tsserverRequest',
        arguments: ['projectInfo', { file: URI.parse(uri).fsPath, needFileNameList: false }],
      })
      const config = response?.body?.configFileName
      if (response?.body?.languageServiceDisabled || !config) return undefined
      return this._configByPath.get(this._matchKey(config))
    } catch (err) {
      this._log.verbose(`declaration reuse projectInfo ${uri}: ${(err as Error).message}`)
      return undefined
    }
  }

  private async _openDeclaration(
    conn: MessageConnection,
    uri: string,
    doc: OpenDoc,
    parent: string,
  ): Promise<void> {
    const current = () => this._conn === conn && this._open.get(uri) === doc
    const owner = await this._configuredProject(conn, uri)
    if (!current()) return
    if (
      !owner ||
      this._matchKey(URI.parse(uri).fsPath).startsWith(`${this._matchKey(dirname(owner))}${sep}`) ||
      (this._pinnedUris.has(uri) && !doc.restricted) ||
      doc.languageId !== 'typescript'
    ) {
      this._log.verbose(`declaration reuse skipped ${uri} (owner=${owner ?? 'unknown'})`)
      this._sendOpen(conn, uri, doc)
      return
    }
    this._deferredProjects.set(uri, parent)
    this._sendOpen(conn, uri, doc, true)
    const actual = await this._configuredProject(conn, uri)
    if (!current()) return
    if (actual !== owner) {
      this._log.info(`declaration reuse fallback ${uri} (expected=${owner}, actual=${actual})`)
      this._reopenDefault(conn, uri, doc)
      this._deferredProjects.delete(uri)
      return
    }
    this._log.info(`declaration reuse active ${uri} (owner=${this._displayProject(owner)})`)
    this._onCodeLensRefresh?.()
  }

  private _reopenDefault(conn: MessageConnection, uri: string, doc: OpenDoc): void {
    // A duplicate open doesn't reset tsserver's config cache; bypass the UI close/pin policy.
    this._notify(conn, 'textDocument/didClose', { textDocument: { uri } })
    this._sendOpen(conn, uri, doc)
  }

  private _sendOpen(conn: MessageConnection, uri: string, doc: OpenDoc, restricted = false): void {
    const openText = doc.hostDoc.getText()
    doc.restricted = restricted
    doc.sentVersion = Math.max(doc.sentVersion + 1, doc.hostDoc.version)
    doc.hostVersion = doc.hostDoc.version
    doc.sentLanguageId = doc.languageId
    doc.sentHostDoc = doc.hostDoc
    doc.sentGeneration = this._generation
    if (openText.length > LARGE_DOC_LOG_CHARS) {
      this._log.info(`[perf] didOpen ${uri} chars=${openText.length} gen=${this._generation}`)
    }
    this._notify(conn, 'textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: doc.languageId,
        version: doc.sentVersion,
        text: openText,
        ...(restricted ? { universeDeclarationProjectRoot: true } : {}),
      },
    })
    this._schedulePull(uri)
  }

  private _sendFullChange(conn: MessageConnection, uri: string, doc: OpenDoc): void {
    doc.sentVersion += 1
    doc.hostVersion = doc.hostDoc.version
    doc.sentLanguageId = doc.languageId
    doc.sentHostDoc = doc.hostDoc
    this._log.info(
      `didChange ${uri} (full reconcile, wire=${doc.sentVersion}, host=${doc.hostVersion})`,
    )
    this._notify(conn, 'textDocument/didChange', {
      textDocument: { uri, version: doc.sentVersion },
      contentChanges: [{ text: doc.hostDoc.getText() }],
    })
    this._schedulePull(uri)
  }

  async didChange(
    uri: string,
    hostDoc: HostDocument,
    contentChanges: readonly TextDocumentContentChangeEvent[],
  ): Promise<void> {
    const conn = await this._ready()
    // A crash-restart replay while we awaited the connection re-opened the doc
    // with text that already contains this delta — applying it again corrupts
    // the server's copy. A late event from a closed incarnation must also be
    // ignored, and host versions reset on reopen, so compare within the host
    // document, not against the wire version.
    const doc = this._open.get(uri)
    if (!doc || doc.hostDoc !== hostDoc) return
    // A pending project probe will open the latest mirror, including this delta.
    if (doc.sentGeneration !== this._generation && this._openingDeclarations.has(uri)) return
    if (hostDoc.version <= doc.hostVersion) return
    doc.sentVersion += 1
    doc.hostVersion = hostDoc.version
    doc.sentLanguageId = doc.languageId
    doc.sentHostDoc = doc.hostDoc
    this._notify(conn, 'textDocument/didChange', {
      textDocument: { uri, version: doc.sentVersion },
      contentChanges: contentChanges as TextDocumentContentChangeEvent[],
    })
    this._schedulePull(uri)
  }

  private _snapshotDoc(doc: OpenDoc, hostDoc: HostDocument): void {
    const text = hostDoc.getText()
    const version = hostDoc.version
    doc.hostDoc = {
      languageId: hostDoc.languageId,
      version,
      getText: () => text,
    }
    doc.languageId = hostDoc.languageId
    doc.hostVersion = version
    // Force the next real open to reconcile even if the same host object returns.
    doc.sentHostDoc = undefined
  }

  async didClose(uri: string, hostDoc: HostDocument): Promise<void> {
    const doc = this._open.get(uri)
    if (doc && doc.hostDoc !== hostDoc) {
      this._log.verbose(`didClose ignored (stale host document): ${uri}`)
      return
    }
    // Keep the prewarm pins open: closing one would unload its project (tsserver
    // drops a project the moment its last file closes), undoing the prewarm.
    if (this._pinnedUris.has(uri)) {
      if (doc) this._snapshotDoc(doc, hostDoc)
      this._log.verbose(`didClose ignored (prewarm pin stays open): ${uri}`)
      return
    }
    const project = this._attributeProject(uri)
    if (doc && doc.sentGeneration !== this._generation) {
      this._openingDeclarations.delete(uri)
      this._open.delete(uri)
      if (project) this._bumpCount(this._projectOpen, project.tsconfig, -1)
      return
    }
    if (project) {
      // Keep-alive pin: a crash restart replays only `_open`, so closing a
      // project's last open file would orphan the project until the user
      // reopens one of its files (paying a full reload). Pin the file instead
      // of closing it — reopening upgrades the pin's snapshot to live views
      // (see `didOpen`). Skipped when the project already has a pin: one
      // resident doc is enough, and pinning every file the user closes would
      // grow the server copy without bound.
      const lastOpen = (this._projectOpen.get(project.tsconfig) ?? 0) <= 1
      const hasPin = (this._projectPinned.get(project.tsconfig) ?? 0) > 0
      // Keep one deferred seed per project for queries from other tabs after close.
      if ((lastOpen || this._deferredProjects.has(uri)) && !hasPin) {
        this._pinnedUris.add(uri)
        this._bumpCount(this._projectOpen, project.tsconfig, -1)
        this._bumpCount(this._projectPinned, project.tsconfig, 1)
        if (doc) this._snapshotDoc(doc, hostDoc)
        this._log.info(
          `didClose ${uri} (project≈${this._displayProject(project.tsconfig)}); pinning it to keep the project loaded across crash restarts`,
        )
        return
      }
    }
    const wasOpen = this._open.delete(uri)
    this._deferredProjects.delete(uri)
    this._openingDeclarations.delete(uri)
    this._cancelPull(uri)
    const conn = await this._ready()
    this._notify(conn, 'textDocument/didClose', { textDocument: { uri } })
    if (!wasOpen) return
    if (project) this._bumpCount(this._projectOpen, project.tsconfig, -1)
    // tsserver keeps an idle configured project loaded (verified on 5.9.3: no
    // `remove Project` after the last file closes), so the next didOpen of one
    // of its files is cheap. What we can't observe over LSP is which project a
    // file belonged to — hence the attribution logs here and in `didOpen`.
    this._log.info(
      `didClose ${uri} (project≈${project ? this._displayProject(project.tsconfig) : 'inferred'}, openDocs=${this._open.size})`,
    )
    if (this._open.size === 0) {
      this._log.info('all TS documents closed')
    }
  }

  // --- pull diagnostics (LSP 3.17, e.g. tsgo) -------------------------------

  private _schedulePull(uri: string): void {
    if (!this._pullDiagnostics) return
    const existing = this._pullTimers.get(uri)
    if (existing !== undefined) this._timers.clear(existing)
    this._pullTimers.set(
      uri,
      this._timers.set(() => {
        this._pullTimers.delete(uri)
        void this._pullNow(uri)
      }, PULL_DIAGNOSTIC_DEBOUNCE_MS),
    )
  }

  private _cancelPull(uri: string): void {
    const timer = this._pullTimers.get(uri)
    if (timer !== undefined) {
      this._timers.clear(timer)
      this._pullTimers.delete(uri)
    }
  }

  /** One pull cycle: request `textDocument/diagnostic` and surface the report
   *  through the same callback push diagnostics use. */
  private async _pullNow(uri: string): Promise<void> {
    const conn = this._conn
    if (!conn || this._inFlightPulls.has(uri)) return
    const generation = this._connGeneration
    this._inFlightPulls.add(uri)
    try {
      const report = await this._request<FullDocumentDiagnosticReport | null>(
        conn,
        'textDocument/diagnostic',
        { textDocument: { uri } },
      )
      // A restart swapped the connection (stale report) or the doc closed
      // meanwhile (markers already cleared by the caller) — drop either way.
      if (generation !== this._connGeneration || !this._open.has(uri)) return
      if (report?.kind !== 'full') return
      const doc = this._open.get(uri)
      this._onDiagnostics({
        uri,
        ...(doc ? { version: doc.hostDoc.version } : {}),
        diagnostics: report.items ?? [],
      })
    } catch (err) {
      // Races with connection teardown are expected; the next didOpen/didChange
      // (or the restart replay) schedules a fresh pull.
      this._log.error(`pull diagnostics failed: ${(err as Error).message}`)
    } finally {
      this._inFlightPulls.delete(uri)
    }
  }

  // --- language requests ---------------------------------------------------

  private async _upgradeDeclarations(conn: MessageConnection, method: string): Promise<void> {
    if (this._upgradingDeclarations) return this._upgradingDeclarations
    const upgrade = this._restoreProjects(conn, method)
    this._upgradingDeclarations = upgrade
    try {
      await upgrade
    } finally {
      if (this._upgradingDeclarations === upgrade) {
        this._upgradingDeclarations = undefined
        this._onCodeLensRefresh?.()
      }
    }
  }

  private async _restoreProjects(conn: MessageConnection, method: string): Promise<void> {
    await Promise.all(this._openingDeclarations.values())
    if (this._conn !== conn) throw canceledError()
    for (const [uri, parent] of this._deferredProjects) {
      const doc = this._open.get(uri)
      if (!doc) continue
      this._log.info(`declaration reuse upgrade ${uri} (${method})`)
      this._reopenDefault(conn, uri, doc)
      const actual = await this._configuredProject(conn, uri)
      if (this._conn !== conn || this._open.get(uri) !== doc) throw canceledError()
      // Default discovery can select a referenced config instead of the nearest one.
      // Never keep recycling the same document after we've restored its normal root.
      this._deferredProjects.delete(uri)
      if (actual !== parent) {
        this._log.error(
          `declaration reuse upgrade unconfirmed ${uri} (expected=${parent}, actual=${actual})`,
        )
        throw canceledError()
      }
    }
  }

  /** Send an LSP request with verbose tracing (method + wall time). tsserver
   *  serves requests serially, so one slow request stalls everything queued
   *  behind it — the timings are the first thing to check for a frozen server. */
  private async _request<T>(
    conn: MessageConnection,
    method: string,
    params: unknown,
    token?: RpcCancellationToken,
  ): Promise<T> {
    const start = Date.now()
    try {
      try {
        return await this._sendRequest(conn, method, params, token)
      } catch (err) {
        if (!LspClient._isConnectionLost(err)) throw err
        if (this._disposed || token?.isCancellationRequested) throw canceledError()
        this._log.info(`connection lost mid-request, retrying ${method} on the restarted server`)
        try {
          const next = await this._ready()
          if (
            this._openingDeclarations.size ||
            this._deferredProjects.size ||
            this._upgradingDeclarations
          ) {
            if (CROSS_PROJECT_REQUESTS.has(method)) await this._upgradeDeclarations(next, method)
            else await Promise.all(this._openingDeclarations.values())
            if (next !== this._conn || token?.isCancellationRequested) throw canceledError()
          }
          return await this._sendRequest(next, method, params, token)
        } catch (retryErr) {
          throw LspClient._isConnectionLost(retryErr) ? canceledError() : retryErr
        }
      }
    } finally {
      this._log.verbose(`${method} ${Date.now() - start}ms`)
    }
  }

  private async _sendRequest<T>(
    conn: MessageConnection,
    method: string,
    params: unknown,
    token?: RpcCancellationToken,
  ): Promise<T> {
    return token
      ? await conn.sendRequest(method, params, token)
      : await conn.sendRequest(method, params)
  }

  private static _isConnectionLost(err: unknown): boolean {
    const code = (err as { code?: unknown } | null | undefined)?.code
    return typeof code === 'number' && CONNECTION_LOST_CODES.has(code)
  }

  /** Send a semantic request that must survive the server not having a project
   *  for the file yet. The bare rejection surfaces as a renderer error toast —
   *  tsserver answers "No Project." for any file it has neither opened nor seen
   *  in a tsconfig — so degrade to `null` ("no result") and leave a forensic
   *  line instead. Every other failure still propagates. */
  private async _requestOrNoProject<T>(
    conn: MessageConnection,
    method: string,
    uri: string | undefined,
    params: unknown,
    token?: RpcCancellationToken,
  ): Promise<T | null> {
    if (
      this._openingDeclarations.size ||
      this._deferredProjects.size ||
      this._upgradingDeclarations
    ) {
      const lens = method === 'textDocument/codeLens' || method === 'codeLens/resolve'
      if (lens && (this._deferredProjects.size || this._upgradingDeclarations)) return null
      const host = uri ? this._open.get(uri)?.hostDoc : undefined
      const version = host?.version
      if (CROSS_PROJECT_REQUESTS.has(method)) {
        await this._upgradeDeclarations(conn, method)
      } else {
        const opening = uri && this._openingDeclarations.get(uri)
        if (opening) await opening
        if (lens && this._deferredProjects.size) return null
      }
      if (
        this._conn !== conn ||
        token?.isCancellationRequested ||
        (uri && (this._open.get(uri)?.hostDoc !== host || host?.version !== version))
      )
        return null
    }
    try {
      return await this._request<T>(conn, method, params, token)
    } catch (err) {
      if (!isNoProjectError(err)) throw err
      this._reportNoProject(method, uri)
      return null
    }
  }

  /** Forensics for a degraded request; the two flags are a diagnosis ladder.
   *  `didOpen=no` → no doc held for the uri (document-sync gap, or a closed
   *  doc whose model still asks). `delivered=no` → held, but its didOpen hasn't
   *  reached this connection yet (handshake / crash-replay race). Both `yes` →
   *  the server got the didOpen and still has no project (extension / include /
   *  tsconfig attribution). */
  private _reportNoProject(method: string, uri: string | undefined): void {
    const doc = uri === undefined ? undefined : this._open.get(uri)
    const delivered = doc !== undefined && doc.sentGeneration === this._generation
    const target = uri ?? '(no uri)'
    const key = `${target}#${doc ? 'open' : 'closed'}#${delivered ? 'sent' : 'unsent'}`
    if (this._noProjectReported.has(key)) return
    this._noProjectReported.add(key)
    const project = uri === undefined ? undefined : this._attributeProject(uri)
    const flags = `didOpen=${doc ? 'yes' : 'no'}, delivered=${delivered ? 'yes' : 'no'}`
    const owner = project ? this._displayProject(project.tsconfig) : 'inferred'
    this._log.info(
      `no-project degrade ${method} ${target} (${flags}, ` +
        `project≈${owner}, openDocs=${this._open.size})`,
    )
  }

  async provideDefinition(
    uri: string,
    position: Position,
  ): Promise<Definition | DefinitionLink[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/definition', uri, {
      ...this._doc(uri),
      position,
    })
  }

  async provideReferences(
    uri: string,
    position: Position,
    includeDeclaration: boolean,
  ): Promise<Location[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/references', uri, {
      ...this._doc(uri),
      position,
      context: { includeDeclaration },
    })
  }

  /** VSCode's `fileReferences` request: every file that imports/references the
   *  whole `uri` (not a symbol inside it). TSLS exposes it only through the
   *  tsserver passthrough command; tsgo has no such command. tsserver reports
   *  1-based line/offset spans, LSP `Location`s are 0-based. */
  async provideFileReferences(uri: string): Promise<Location[] | null> {
    if (this._spec.kind !== 'tsls') return null
    const conn = await this._ready()
    const response = await this._requestOrNoProject<TsserverFileReferencesResponse>(
      conn,
      'workspace/executeCommand',
      uri,
      {
        command: 'typescript.tsserverRequest',
        arguments: ['fileReferences', { file: uri }],
      },
    )
    const refs = response?.body?.refs
    if (!Array.isArray(refs)) return null
    return refs.map((ref) => ({
      uri: URI.file(ref.file).toString(),
      range: {
        start: {
          line: Math.max(0, ref.start.line - 1),
          character: Math.max(0, ref.start.offset - 1),
        },
        end: {
          line: Math.max(0, ref.end.line - 1),
          character: Math.max(0, ref.end.offset - 1),
        },
      },
    }))
  }

  async provideImplementation(
    uri: string,
    position: Position,
  ): Promise<Definition | DefinitionLink[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/implementation', uri, {
      ...this._doc(uri),
      position,
    })
  }

  async provideTypeDefinition(
    uri: string,
    position: Position,
  ): Promise<Definition | DefinitionLink[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/typeDefinition', uri, {
      ...this._doc(uri),
      position,
    })
  }

  async provideHover(uri: string, position: Position): Promise<Hover | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/hover', uri, {
      ...this._doc(uri),
      position,
    })
  }

  async provideCompletion(
    uri: string,
    position: Position,
    context: CompletionContext,
  ): Promise<CompletionItem[] | CompletionList | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/completion', uri, {
      ...this._doc(uri),
      position,
      context,
    })
  }

  async resolveCompletion(item: CompletionItem): Promise<CompletionItem> {
    const conn = await this._ready()
    const resolved = await this._requestOrNoProject<CompletionItem>(
      conn,
      'completionItem/resolve',
      undefined,
      item,
    )
    return resolved ?? item
  }

  async provideSignatureHelp(
    uri: string,
    position: Position,
    context: SignatureHelpContext,
  ): Promise<SignatureHelp | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/signatureHelp', uri, {
      ...this._doc(uri),
      position,
      context,
    })
  }

  async provideDocumentSymbols(
    uri: string,
  ): Promise<DocumentSymbol[] | SymbolInformation[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/documentSymbol', uri, this._doc(uri))
  }

  async provideWorkspaceSymbols(
    query: string,
    token?: CancellationToken,
  ): Promise<WorkspaceSymbol[] | SymbolInformation[] | null> {
    // An empty query is a match-all: on a large project navto returns tens of
    // thousands of symbols (TSLS passes no maxResultLimit, so tsserver doesn't
    // cap either) and stalls the serialized request queue for seconds. VSCode's
    // TS extension returns no results for it; callers must not send it.
    if (!query) return []
    const conn = await this._ready()
    // Bridge the API token to jsonrpc's so cancellation reaches the server
    // ($/cancelRequest → TSLS cancellation pipe → tsserver aborts the navto).
    const cts = new RpcCancellationTokenSource()
    const sub = token?.onCancellationRequested(() => cts.cancel())
    try {
      const result = await this._requestOrNoProject<WorkspaceSymbol[] | SymbolInformation[] | null>(
        conn,
        'workspace/symbol',
        undefined,
        { query },
        cts.token,
      )
      // navto is unbounded; keep the relevance-sorted head (VSCode caps at 256)
      // so a broad query can't move a huge payload across both IPC hops.
      return Array.isArray(result) && result.length > MAX_WORKSPACE_SYMBOLS
        ? result.slice(0, MAX_WORKSPACE_SYMBOLS)
        : result
    } catch (err) {
      if (cts.token.isCancellationRequested) return null
      this._log.error(`workspace/symbol failed: ${(err as Error).message}`)
      return null
    } finally {
      sub?.dispose()
      cts.dispose()
    }
  }

  async provideRenameEdits(
    uri: string,
    position: Position,
    newName: string,
  ): Promise<WorkspaceEdit | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/rename', uri, {
      ...this._doc(uri),
      position,
      newName,
    })
  }

  /** The server's semantic-tokens legend, captured from the `initialize` response.
   *  Waits for the handshake so callers registering the Monaco provider get the
   *  real legend (its index → name mapping decodes `SemanticTokens.data`). */
  async getSemanticTokensLegend(): Promise<SemanticTokensLegend | undefined> {
    await this._ready()
    return this._semanticTokensLegend
  }

  async provideDocumentSemanticTokens(uri: string): Promise<SemanticTokens | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/semanticTokens/full', uri, this._doc(uri))
  }

  async provideCodeLenses(uri: string): Promise<CodeLens[] | null> {
    const conn = await this._ready()
    return this._requestOrNoProject(conn, 'textDocument/codeLens', uri, this._doc(uri))
  }

  async provideCodeActions(
    uri: string,
    range: Range,
    context: { readonly only?: readonly string[] },
  ): Promise<CodeAction[] | null> {
    const conn = await this._ready()
    // The wire layer doesn't ferry diagnostics; save-time source actions
    // (organizeImports/fixAll) don't need them. LSP requires the field, so send [].
    const lspContext: CodeActionContext = {
      diagnostics: [],
      ...(context.only ? { only: [...context.only] } : {}),
    }
    return this._requestOrNoProject(conn, 'textDocument/codeAction', uri, {
      ...this._doc(uri),
      range,
      context: lspContext,
    })
  }

  async resolveCodeLens(lens: CodeLens): Promise<CodeLens | null> {
    const conn = await this._ready()
    const resolved = await this._requestOrNoProject<CodeLens | null>(
      conn,
      'codeLens/resolve',
      codeLensUri(lens),
      lens,
    )
    if (resolved?.command && !resolved.command.command) {
      // tsgo resolves a references lens to a title with an empty command (no
      // `editor.action.showReferences`). Synthesize it client-side — same wire
      // shape TSLS produces — so downstream conversion needs no special case.
      return this._synthesizeCodeLensCommand(conn, resolved)
    }
    return resolved
  }

  /** Fill an empty-command references lens by asking the server for references
   *  at the lens position (lens.data carries `{kind,uri}` per tsgo's shape). */
  private async _synthesizeCodeLensCommand(
    conn: MessageConnection,
    lens: CodeLens,
  ): Promise<CodeLens | null> {
    const uri = codeLensUri(lens)
    if (uri === undefined || !lens.command) return lens
    try {
      const locations = await this._request(conn, 'textDocument/references', {
        textDocument: { uri },
        position: lens.range.start,
        context: { includeDeclaration: true },
      })
      return {
        ...lens,
        command: {
          ...lens.command,
          command: 'editor.action.showReferences',
          arguments: [uri, lens.range.start, locations ?? []],
        },
      }
    } catch (err) {
      this._log.error(`codeLens references fallback failed: ${(err as Error).message}`)
      return lens
    }
  }

  // --- lifecycle -----------------------------------------------------------

  /**
   * User-initiated restart (the `typescript.restartTsServer` command): tear down
   * the current server and respawn, replaying open documents from `_open`. Unlike
   * the crash path this bypasses the restart budget — the user asked explicitly.
   */
  async restart(): Promise<void> {
    if (this._disposed) return
    this._log.info('restart requested')
    // Wait out an in-flight start so two spawns don't race; a failed start is
    // fine — it gets replaced below either way.
    if (this._starting) {
      try {
        await this._starting
      } catch {
        // start failed; restarting anyway
      }
    }
    const proc = this._proc
    this._clearConnection()
    if (proc) {
      // Graceful stop (stdin EOF) so the TSLS CLI reaps its tsserver children —
      // same rationale as `dispose`. The old proc's exit event is ignored by
      // `_onProcGone` since `_clearConnection` already dropped the reference.
      try {
        proc.stdin.end()
      } catch {
        // already gone
      }
    }
    // A fresh server gets a fresh OOM notification.
    this._oomNotified = false
    this._oomRestartCount = 0
    this._lastOomAt = 0
    this._oomPaused = false
    this._starting = this._start()
    await this._starting
  }

  private _doc(uri: string): { textDocument: { uri: string } } {
    return { textDocument: { uri } }
  }

  private async _ready(): Promise<MessageConnection> {
    if (this._oomPaused) {
      throw new Error(
        'TypeScript language server paused after repeated out-of-memory crashes — fix the memory cap or project scope, then run "typescript.restartTsServer"',
      )
    }
    if (!this._starting) this._starting = this._start()
    await this._starting
    if (!this._conn) throw new Error('typescript language server is not running')
    return this._conn
  }

  private async _start(): Promise<void> {
    this._setState('starting')
    // Evidence buffers belong to the previous process; a crash report must not
    // mix them into the fresh connection's forensics.
    this._stderrTail.length = 0
    this._stderrHead.length = 0
    this._serverLogTail.length = 0
    if (this._getMaxTsServerMemoryMb) {
      try {
        const mb = await this._getMaxTsServerMemoryMb()
        if (Number.isFinite(mb) && mb >= 128) this._maxTsServerMemoryMb = Math.floor(mb)
      } catch {
        // keep the previous/default cap
      }
    }
    if (this._getTsServerLogVerbosity) {
      try {
        this._tsServerLogVerbosity = await this._getTsServerLogVerbosity()
      } catch {
        // keep the previous/default verbosity
      }
    }
    await this._applyCodeLensSettings()
    const spec = this._spec
    const reuseDeclarations =
      spec.kind === 'tsls' &&
      (await this._getReuseDeclarationProjects?.().catch(() => false)) === true
    const env = sanitizeEnv(process.env)
    // TSLS is a Node CLI, run under Electron's Node runtime; the native binary
    // is self-contained and spawned directly (no ELECTRON_RUN_AS_NODE).
    const command = spec.kind === 'native' ? spec.binary : process.execPath
    const args = spec.kind === 'native' ? ['--lsp', '--stdio'] : [spec.cli, '--stdio']
    if (spec.kind === 'tsls' && this._logVerbosity() === 'verbose') args.push('--log-level', '4')
    if (spec.kind === 'tsls') env.ELECTRON_RUN_AS_NODE = '1'

    let proc: ChildProcessWithoutNullStreams
    try {
      this._log.info(`spawning server kind=${spec.kind} command=${command}`)
      proc = spawn(command, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
    } catch (err) {
      this._starting = undefined
      this._setState('error')
      this._log.error(`spawn failed ${command}: ${(err as Error).message}`)
      throw err as Error
    }

    this._proc = proc

    proc.stderr.on('data', (buf: Buffer) => {
      if (this._proc !== proc) return
      const text = buf.toString('utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed) this._recordStderrLine(trimmed)
      }
    })
    proc.on('error', (err) => this._onProcGone(proc, `error ${err.message}`))
    // 'exit' can fire before the stdio pipes drain; defer one turn so the last
    // stderr lines / window/logMessage notifications make it into the report.
    proc.on('exit', (code, signal) => {
      setImmediate(() => this._onProcGone(proc, `exit code=${code} signal=${signal}`))
    })

    const conn = createMessageConnection(
      new StreamMessageReader(proc.stdout),
      new StreamMessageWriter(guardedWritable(proc.stdin)),
    )
    this._conn = conn

    conn.onNotification('window/logMessage', (params: { type?: number; message: string }) => {
      if (this._proc !== proc) return
      this._recordServerLogMessage(params.type, params.message)
    })
    conn.onNotification('textDocument/publishDiagnostics', (params: PublishDiagnosticsParams) => {
      this._onDiagnostics({
        uri: params.uri,
        ...(params.version !== undefined ? { version: params.version } : {}),
        diagnostics: params.diagnostics ?? [],
      })
    })
    // Server → client: "re-request CodeLenses". We ack with null and bridge the
    // signal to the plugin, which fires the provider's onDidChangeCodeLenses.
    conn.onRequest('workspace/codeLens/refresh', () => {
      this._onCodeLensRefresh?.()
      return null
    })
    // Server → client: create a progress token. tsserver uses this for project
    // loading ("Initializing JS/TS language features…"); we ack so the server
    // then streams `$/progress` begin/end for it. Requires
    // capabilities.window.workDoneProgress in `initialize` (below), else tsserver
    // silently drops all project-load progress.
    conn.onRequest('window/workDoneProgress/create', () => null)
    conn.onNotification('$/progress', (params: ProgressParams) => {
      this._onProgress(params)
    })
    conn.listen()

    try {
      const result = (await conn.sendRequest('initialize', this._initializeParams())) as
        | InitializeResult
        | undefined
      this._semanticTokensLegend = result?.capabilities?.semanticTokensProvider?.legend
      this._reuseDeclarationProjects =
        reuseDeclarations &&
        result?.capabilities?.experimental?.universeDeclarationProjectRoot === true
      if (reuseDeclarations && !this._reuseDeclarationProjects) {
        this._log.info('declaration reuse unavailable: missing TSLS capability')
      }
      // LSP 3.17 pull diagnostics: servers advertising this (tsgo) don't push
      // real publishDiagnostics, so didOpen/didChange schedule pulls instead.
      this._pullDiagnostics = result?.capabilities?.diagnosticProvider !== undefined
      if (this._pullDiagnostics) {
        this._log.info('server uses pull diagnostics (textDocument/diagnostic)')
      }
      this._notify(conn, 'initialized', {})
      this._initialized = true
      this._sendDidChangeConfiguration(conn)
    } catch (err) {
      if (this._proc !== proc) return // superseded by a concurrent restart
      this._setState('error')
      this._log.error(`initialize failed: ${(err as Error).message}`)
      this._clearConnection()
      throw err as Error
    }

    // Replay open documents (first start: docs opened while the handshake was in
    // flight; restart: re-prime the server with the CURRENT mirror text — the
    // live views make this delta-safe). Bumping the generation first lets the
    // in-flight didOpen calls detect their doc was already delivered here.
    this._generation++
    if (this._open.size > 0) {
      // Crash-restart forensics: which docs (and which projects, via the pins)
      // the fresh server gets back. Pinned docs are the keep-alive anchors that
      // let an idle project survive the restart.
      const docs = [...this._open.keys()]
        .map((uri) => {
          const project = this._attributeProject(uri)
          const tags = [
            this._pinnedUris.has(uri) ? 'pinned' : undefined,
            project ? `project≈${this._displayProject(project.tsconfig)}` : undefined,
          ]
            .filter(Boolean)
            .join(', ')
          return tags ? `${uri} (${tags})` : uri
        })
        .join(', ')
      this._log.info(`replaying ${this._open.size} open doc(s) on the fresh server: [${docs}]`)
    }
    this._replayDocuments(conn)
    // The handshake is near-instant, but semantic tokens / CodeLens only become
    // accurate once tsserver finishes loading the project — reported via
    // `$/progress`. Stay `starting` and wait for that (see `_onProgress`); if no
    // load begins within the grace window (no TS project in this workspace),
    // settle to `ready` anyway.
    this._awaitingProjectLoad = true
    this._armReadyGrace()
    this._log.info(
      `server started kind=${spec.kind} version=${spec.version} pid=${proc.pid ?? '?'} root=${this._workspaceRoot ?? '(none)'}`,
    )
  }

  private _replayDocuments(conn: MessageConnection): void {
    // Queue the source opens first so projectInfo can see the new server's actual graph.
    const candidates = new Map<string, string>()
    for (const [uri, doc] of this._open) {
      const parent = doc.restricted && this._declarationParent(uri, doc)
      if (parent) candidates.set(uri, parent)
      else this._sendOpen(conn, uri, doc)
    }
    for (const [uri, parent] of candidates) {
      const doc = this._open.get(uri)
      if (doc) void this._beginDeclaration(conn, uri, doc, parent)
    }
  }

  /** Handle `$/progress`: track project-load progress to drive the ready state. */
  private _onProgress(params: ProgressParams): void {
    const value = params.value
    if (value.kind === 'begin') {
      if (!value.title) return
      if (!value.title.startsWith(PROJECT_LOADING_TITLE)) {
        // Debug aid for server parity (e.g. the Go native LSP reports project
        // loading under different titles): anything not matching our title
        // must not gate readiness, but we want it visible in the logs.
        this._log.verbose(`progress begin (untracked) title=${value.title}`)
        return
      }
      this._clearReadyGrace()
      this._awaitingProjectLoad = false
      this._loadingTokens.add(params.token)
      this._log.info(`project load begin (pending=${this._loadingTokens.size})`)
      this._setState('starting')
    } else if (value.kind === 'end') {
      if (!this._loadingTokens.delete(params.token)) return
      this._log.info(`project load end (pending=${this._loadingTokens.size})`)
      if (this._loadingTokens.size === 0) this._setState('ready')
    }
  }

  /** Start (or restart) the post-handshake grace timer: if no project load has
   *  begun when it fires, declare the server ready. */
  private _armReadyGrace(): void {
    this._clearReadyGrace()
    this._readyGraceTimer = setTimeout(() => {
      this._readyGraceTimer = undefined
      // Only settle if we're still just waiting for a load that never came.
      if (this._awaitingProjectLoad && this._loadingTokens.size === 0) {
        this._awaitingProjectLoad = false
        this._setState('ready')
      }
    }, READY_GRACE_MS)
  }

  private _clearReadyGrace(): void {
    if (this._readyGraceTimer !== undefined) {
      clearTimeout(this._readyGraceTimer)
      this._readyGraceTimer = undefined
    }
  }

  private _initializeParams(): InitializeParams {
    const root = this._workspaceRoot
    const rootUri = root ? URI.file(root).toString() : null
    const logVerbosity = this._logVerbosity()
    return {
      processId: process.pid,
      rootUri,
      workspaceFolders: root ? [{ uri: rootUri as string, name: basename(root) }] : null,
      // Point the server at OUR bundled tsserver, never a project-local or
      // global TypeScript. The vendor dir ships exactly the version we pinned.
      // TSLS-only: the native binary has no tsserver to redirect. The memory cap
      // is forwarded as tsserver's --max-old-space-size (VSCode's default cap);
      // without it Node's default heap makes a huge d.ts an OOM crash.
      ...(this._spec.kind === 'tsls'
        ? {
            initializationOptions: {
              tsserver: {
                // normalize() to the platform separator: TLS validates the path by
                // splitting on path.sep, so a forward-slashed Windows path fails
                // its isValid check and TLS SILENTLY falls back to the workspace's
                // own node_modules/typescript instead of our pinned one.
                path: normalize(this._spec.tsserver),
                // tsserver's own file logging: UNIVERSE_TS_LOG_LEVEL=verbose wins
                // (dev forensics), otherwise the js/ts.tsserver.log setting (off →
                // no file log). TLS writes one
                // <workspace>/.log/tsserver-log-*/tsserver.log per spawned server,
                // the only artifact that records WHICH project loads and why
                // (the $/progress begin we surface drops projectName/reason).
                ...(logVerbosity ? { logVerbosity } : {}),
              },
              maxTsServerMemory: this._maxTsServerMemoryMb,
            },
          }
        : {}),
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false },
          completion: {
            completionItem: {
              snippetSupport: true,
              insertReplaceSupport: true,
              resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
            },
            completionItemKind: {},
            contextSupport: true,
          },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          signatureHelp: {
            signatureInformation: {
              documentationFormat: ['markdown', 'plaintext'],
              parameterInformation: { labelOffsetSupport: true },
            },
          },
          definition: { linkSupport: true },
          references: {},
          implementation: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { prepareSupport: true },
          publishDiagnostics: { relatedInformation: true, versionSupport: true },
          diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
          codeLens: {},
          codeAction: {
            // Literal support lets the server return CodeAction objects (kind +
            // edit) instead of bare Commands, which source actions
            // (organizeImports / fixAll) need.
            codeActionLiteralSupport: {
              codeActionKind: {
                valueSet: [
                  '',
                  'quickfix',
                  'refactor',
                  'source',
                  'source.organizeImports',
                  'source.fixAll',
                ],
              },
            },
          },
          semanticTokens: {
            // We only use whole-document tokens; the server still advertises its
            // legend in the initialize response, which we read to decode `data`.
            requests: { full: true, range: false },
            formats: ['relative'],
            tokenTypes: [],
            tokenModifiers: [],
          },
        },
        workspace: {
          workspaceFolders: true,
          symbol: {},
          // Lets the server ask us to re-request CodeLenses (workspace/codeLens/refresh).
          codeLens: { refreshSupport: true },
        },
        window: {
          // Opt into server-initiated progress. tsserver gates its project-load
          // progress ("Initializing JS/TS language features…") on this — without
          // it, `createWorkDoneProgress` returns a null reporter and no
          // begin/end `$/progress` is ever sent, so we can't tell when the
          // project (and thus semantic tokens / CodeLens) is actually ready.
          workDoneProgress: true,
        },
      },
    }
  }

  /** Record one line of the language-server wrapper's own stderr. */
  private _recordStderrLine(line: string): void {
    const full = line.trim()
    if (!full) return
    const capped = full.slice(0, 400)
    this._stderrTail.push(capped)
    if (this._stderrTail.length > STDERR_TAIL_LINES) this._stderrTail.shift()
    // Stack frames flood the tail window; keep non-stack headlines ("Error:
    // tsserver process has exited ...") separately so they survive.
    if (!/^\s*at\s/.test(capped) && !/^Node\.js v/.test(capped)) {
      this._stderrHead.push(capped)
      if (this._stderrHead.length > STDERR_HEAD_LINES) this._stderrHead.shift()
    }
    this._log.verbose(`server stderr: ${full}`)
  }

  /** Record an LSP `window/logMessage`. tsserver's own stderr (including V8 OOM
   *  text, delivered as a multi-line chunk after GC preamble lines) arrives here
   *  via TLS's tsserverLogger, never on TLS stderr. */
  private _recordServerLogMessage(type: number | undefined, message: string): void {
    this._log.verbose(`server: ${message}`)
    if (type !== LSP_MESSAGE_TYPE_ERROR && type !== LSP_MESSAGE_TYPE_WARNING) return
    const severity = type === LSP_MESSAGE_TYPE_ERROR ? 'error' : 'warn'
    for (const raw of message.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      this._serverLogTail.push(`${severity}: ${line.slice(0, SERVER_LOG_LINE_CHARS)}`)
      if (this._serverLogTail.length > SERVER_LOG_TAIL_LINES) this._serverLogTail.shift()
    }
  }

  private _formatGoneMessage(reason: string): string {
    // Forensics: which docs were open (and how big), which projects they anchor,
    // plus the last stderr lines and tsserver's own error messages — enough to
    // tell an OOM on a huge file from a plain tsserver bug, and which projects
    // the restart replay will re-prime.
    const docs = [...this._open]
      .map(([uri, doc]) => {
        const project = this._attributeProject(uri)
        const tags = [
          this._pinnedUris.has(uri) ? 'pinned' : undefined,
          project ? `project≈${this._displayProject(project.tsconfig)}` : undefined,
        ]
          .filter(Boolean)
          .join(', ')
        return `${uri}${tags ? ` (${tags})` : ''} chars=${doc.hostDoc.getText().length}`
      })
      .join(', ')
    // Keep the trailing errors plus any OOM evidence lines that sit earlier in
    // a long V8 fatal chunk and would otherwise be cut from the report.
    const picked = this._serverLogTail.slice(-GONE_SERVER_ERROR_LINES)
    const oomLines = this._serverLogTail.filter((m) => OOM_EVIDENCE_RE.test(m)).slice(-2)
    const serverErrors = [...new Set([...picked, ...oomLines])]
    const extra = [
      ...(this._stderrHead.length > 0 ? [`stderrHead=${JSON.stringify(this._stderrHead)}`] : []),
      ...(serverErrors.length > 0 ? [`serverErrors=${JSON.stringify(serverErrors)}`] : []),
    ]
    return `server gone (${reason}); restarts in window=${this._restartTimestamps.length}; openDocs=[${docs}]; stderrTail=${JSON.stringify(this._stderrTail)}${extra.length > 0 ? `; ${extra.join('; ')}` : ''}`
  }

  private _isOomCrash(): boolean {
    const evidence = [...this._stderrHead, ...this._stderrTail, ...this._serverLogTail].join('\n')
    return OOM_EVIDENCE_RE.test(evidence)
  }

  private _oomMessage(): string {
    if (this._spec.kind === 'native') {
      return 'tsserver (tsgo) ran out of memory — the Go language server has no memory-cap setting; narrow the project/tsconfig scope'
    }
    const cap = this._maxTsServerMemoryMb
    if (cap >= ELECTRON_HEAP_CAP_MB) {
      return `tsserver ran out of memory (cap ${cap} MB) — the Electron runtime caps the V8 heap at ~${ELECTRON_HEAP_CAP_MB} MB, so higher "js/ts.tsserver.maxMemory" values have no effect; narrow the project scope or switch to "js/ts.experimental.useTsgo"`
    }
    return `tsserver ran out of memory (cap ${cap} MB) — raise "js/ts.tsserver.maxMemory" in settings (up to ~${ELECTRON_HEAP_CAP_MB} MB; the Electron runtime caps it)`
  }

  private _onProcGone(proc: ChildProcessWithoutNullStreams, reason: string): void {
    if (this._proc !== proc) return // stale event from an already-replaced process
    this._clearConnection()
    if (this._disposed) return
    const goneMessage = this._formatGoneMessage(reason)
    this._log.error(goneMessage)
    reportUnexpectedError(new Error(goneMessage))
    // OOM signature: the V8 fatal text (on tsserver stderr via window/logMessage)
    // or an explicit exit 134. Surface the actionable fix once, and pause a slow
    // OOM restart loop (replay → reload → crash) after consecutive rounds.
    if (this._isOomCrash()) {
      const oomMessage = this._oomMessage()
      this._log.error(oomMessage)
      reportUnexpectedError(new Error(oomMessage))
      if (!this._oomNotified) {
        this._oomNotified = true
        this._onServerOOM?.(this._maxTsServerMemoryMb)
      }
      const now = Date.now()
      if (now - this._lastOomAt > OOM_STREAK_WINDOW_MS) this._oomRestartCount = 0
      this._lastOomAt = now
      this._oomRestartCount++
      if (this._oomRestartCount > MAX_CRASH_RESTARTS) {
        this._oomPaused = true
        this._setState('error')
        const hint =
          this._spec.kind === 'native'
            ? 'narrow the project/tsconfig scope or run "typescript.restartTsServer"'
            : `raise "js/ts.tsserver.maxMemory" (max ~${ELECTRON_HEAP_CAP_MB} MB), switch to "js/ts.experimental.useTsgo", or run "typescript.restartTsServer"`
        this._log.error(
          `server gone (${reason}); out of memory ${this._oomRestartCount} times in a row, auto-restart paused — ${hint}`,
        )
        return
      }
    }
    if (!this._registerRestartAttempt()) {
      this._setState('error')
      this._log.error(`server gone (${reason}); too many restarts, will retry on next request`)
      return
    }
    this._log.info(`server gone (${reason}); restarting`)
    this._starting = this._start()
    void this._starting.catch(() => undefined)
  }

  private _clearConnection(): void {
    try {
      this._conn?.dispose()
    } catch {
      // ignore — already gone
    }
    this._conn = undefined
    this._proc = undefined
    this._initialized = false
    this._starting = undefined
    this._connGeneration++
    this._openingDeclarations.clear()
    this._deferredProjects.clear()
    this._upgradingDeclarations = undefined
    this._reuseDeclarationProjects = false
    this._pullDiagnostics = false
    for (const timer of this._pullTimers.values()) this._timers.clear(timer)
    this._pullTimers.clear()
    // Drop any project-load tracking: a restart re-primes from scratch, and a
    // stale token would wedge the state (its `end` will never arrive).
    this._clearReadyGrace()
    this._loadingTokens.clear()
    this._awaitingProjectLoad = false
  }

  private _registerRestartAttempt(): boolean {
    const now = Date.now()
    while (
      this._restartTimestamps.length > 0 &&
      now - (this._restartTimestamps[0] ?? 0) > CRASH_WINDOW_MS
    ) {
      this._restartTimestamps.shift()
    }
    if (this._restartTimestamps.length >= MAX_CRASH_RESTARTS) return false
    this._restartTimestamps.push(now)
    return true
  }

  /** tsserver file-log verbosity: `UNIVERSE_TS_LOG_LEVEL=verbose` wins (dev
   *  forensics), otherwise the last resolved js/ts.tsserver.log value (undefined
   *  for `off`). */
  private _logVerbosity(): string | undefined {
    return process.env.UNIVERSE_TS_LOG_LEVEL === 'verbose' ? 'verbose' : this._tsServerLogVerbosity
  }

  /** Re-resolve the CodeLens toggles from the injected getter. */
  private async _applyCodeLensSettings(): Promise<void> {
    if (!this._getCodeLensSettings) return
    try {
      this._codeLensSettings = await this._getCodeLensSettings()
    } catch {
      // keep the previous/default settings
    }
  }

  /** Send the js/ts.* CodeLens settings to tsserver under its own LSP namespaces.
   *  The `typescript`/`javascript` keys are tsserver's protocol namespaces, not our
   *  setting keys — only the boolean values come from user config. implementations
   *  is TS-only, so `javascript` gets just the references part (matching VSCode). */
  private _sendDidChangeConfiguration(conn: MessageConnection): void {
    const { referencesCodeLens, implementationsCodeLens } = this._codeLensSettings
    this._notify(conn, 'workspace/didChangeConfiguration', {
      settings: {
        typescript: { referencesCodeLens, implementationsCodeLens },
        javascript: { referencesCodeLens },
      },
    })
  }

  /** Fire-and-forget LSP notification; must never surface as an unhandled rejection. */
  private _notify(conn: MessageConnection, method: string, params: object): void {
    try {
      void conn.sendNotification(method, params).catch(() => undefined)
    } catch {
      // connection disposed mid-teardown
    }
  }

  dispose(): void {
    this._disposed = true
    this._onDidChangeState.dispose()
    for (const timer of this._pullTimers.values()) this._timers.clear(timer)
    this._pullTimers.clear()
    const proc = this._proc
    if (proc) {
      // The TSLS CLI forks tsserver as its own children (a syntax + a semantic
      // server) and reaps them from its `process.on('exit')` hook. A hard kill
      // (`taskkill /F` / TerminateProcess) skips that hook, orphaning the
      // tsserver grandchildren — they survive app quit holding pipes open,
      // blocking Playwright teardown and leaking stray electron.exe for real
      // users. Closing stdin lets the server observe EOF and exit gracefully,
      // running its hook so tsserver dies with it. (The native binary is a
      // single process with no grandchildren, but stdin EOF is likewise its
      // graceful-shutdown signal.) The server exits on its own even after we
      // return, so no wait is needed on the synchronous shutdown path.
      try {
        proc.stdin.end()
      } catch {
        // Already gone — connection teardown below is still safe.
      }
    }
    this._clearConnection()
  }
}

/** LSP `initialize` params we actually populate (loosely typed — sent verbatim). */
interface InitializeParams {
  processId: number
  rootUri: string | null
  workspaceFolders: { uri: string; name: string }[] | null
  initializationOptions?: {
    tsserver: { path: string; logVerbosity?: string }
    maxTsServerMemory: number
  }
  capabilities: Record<string, unknown>
}

/** Subset of LSP `PublishDiagnosticsParams` we read. */
interface PublishDiagnosticsParams {
  uri: string
  version?: number
  diagnostics?: Diagnostic[]
}

/** LSP progress token (opaque, numeric or string). */
type ProgressToken = number | string

/** LSP `$/progress` notification carrying a `WorkDoneProgress` value. We only act
 *  on `begin` (with a title) and `end`; `report` is ignored. */
interface ProgressParams {
  token: ProgressToken
  value: { kind: 'begin' | 'report' | 'end'; title?: string; message?: string }
}

/** LSP semantic-tokens legend: index → token-type / modifier name. */
interface SemanticTokensLegend {
  tokenTypes: string[]
  tokenModifiers: string[]
}

/** Subset of the LSP `initialize` response we read (the semantic-tokens legend). */
interface InitializeResult {
  capabilities?: {
    experimental?: { universeDeclarationProjectRoot?: boolean }
    semanticTokensProvider?: {
      legend?: SemanticTokensLegend
    }
    /** LSP 3.17 pull-diagnostics advertisement; its presence switches the
     *  client to polling `textDocument/diagnostic`. */
    diagnosticProvider?: unknown
  }
}

/** LSP 3.17 `textDocument/diagnostic` result (`full` variant; `unchanged` is
 *  only valid when a previousResultId was sent, which we never do). */
interface FullDocumentDiagnosticReport {
  kind: 'full'
  items: Diagnostic[]
}

/** Raw tsserver response for the `fileReferences` command, reached through
 *  TSLS's `typescript.tsserverRequest` passthrough. */
interface TsserverFileReferencesResponse {
  body?: {
    refs?: Array<{
      file: string
      start: { line: number; offset: number }
      end: { line: number; offset: number }
    }>
  } | null
}
