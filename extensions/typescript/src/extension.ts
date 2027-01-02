/**
 * TypeScript language features as a built-in plugin. On activation it spawns an
 * in-process `typescript-language-server` (LspClient) and wires the full set of
 * language providers, a diagnostics collection, and document sync to it — the
 * VSCode-native shape, where TS is just another extension.
 *
 * Which server to run (vendored TSLS or the Go native LSP) comes from the main
 * process via env (UNIVERSE_TS_SERVER_KIND + path envs); the plugin itself
 * touches no Electron API.
 */
import {
  commands,
  languages,
  window,
  workspace,
  FileType,
  ProgressLocation,
  StatusBarAlignment,
  Uri as ApiUri,
  type CompletionContext,
  type ExtensionContext,
  type ReferenceContext,
  type SignatureHelpContext,
  type TextDocument,
  type UriComponents,
} from '@universe-editor/extension-api'
import { URI } from 'vscode-uri'
import { Emitter } from 'vscode-jsonrpc'
import type { Location } from 'vscode-languageserver-types'
import {
  ELECTRON_HEAP_CAP_MB,
  LspClient,
  type CodeLensSettings,
  type LspServerState,
  type TsServerSpec,
} from './lspClient.js'
import {
  logVerbosityForSetting,
  loggerLevelForSetting,
  OutputChannelLogger,
  parseTsLogLevel,
  parseTsServerLogSetting,
  type TsLogger,
} from './logger.js'
import { localize } from './nls.js'
import { statusBarContent } from './statusIndicator.js'

const TS_JS_LANGUAGES = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact']

/** File extension → LSP languageId for the seed document that pins the project. */
const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.cts': 'typescript',
  '.mts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.cjs': 'javascript',
  '.mjs': 'javascript',
  '.jsx': 'javascriptreact',
}

/** Directories never worth descending into when hunting for tsconfigs / seeds. */
const PREWARM_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next'])
/** Bound the tsconfig / seed search so a huge tree can't stall prewarm. */
const PREWARM_MAX_DIRS = 400
/** Bound on tsconfigs collected for project attribution and prewarm targeting. */
const PREWARM_MAX_TSCONFIGS = 1000
/** Seed selection skips loose config files (eslint.config.js, vite.config.ts, …):
 *  they usually live outside any tsconfig's include, so tsserver builds an
 *  inferred project for them whose navto can't see the real workspace symbols. */
const SEED_SKIP_FILE = /\.config\.[cm]?[jt]sx?$/i

/** tsserver completion trigger characters (mirrors the core TS provider). */
const COMPLETION_TRIGGER_CHARACTERS = ['.', '"', "'", '`', '/', '@', '<', '#', ' ']
const SIGNATURE_TRIGGER_CHARACTERS = ['(', ',', '<']
const SIGNATURE_RETRIGGER_CHARACTERS = [')']

/** VSCode's semanticTokens.ts CONTENT_LENGTH_LIMIT: documents above this many
 *  characters get no semantic tokens (whole-file classification is too costly). */
const SEMANTIC_TOKENS_CONTENT_LENGTH_LIMIT = 100_000

/** Above this many characters, documentSymbol (navtree) is skipped: on a
 *  pathological generated file (e.g. a 15MB / 340K-line .d.ts) tsserver's
 *  navtree never returns (>8min measured), and because tsserver serves requests
 *  serially the whole language service freezes behind it — search, hover,
 *  completion all stall. Outline is cosmetic; it must never take the server
 *  hostage. 2MB stays well above hand-written sources. */
const DOCUMENT_SYMBOL_CONTENT_LENGTH_LIMIT = 2_000_000

/**
 * Only real files may reach the language server (VSCode parity: its TS plugin's
 * documentSelector carries `scheme: 'file'`; ours is language-only, so we gate
 * here). Diff/peek views edit synthetic models on other schemes (diff-original /
 * diff-modified) whose URIs the server can never resolve to a project — tsgo
 * answers "no project found for URI …" and the rejection surfaces as a renderer
 * error. Gates both document sync and every provider call.
 */
export function isServerBackedDocument(doc: Pick<TextDocument, 'languageId' | 'uri'>): boolean {
  return TS_JS_LANGUAGES.includes(doc.languageId) && doc.uri.scheme === 'file'
}

/** Drop a provider call when its document isn't server-backed (see above). */
function forServerDocs<Args extends unknown[], R>(
  run: (doc: TextDocument, ...args: Args) => R,
): (doc: TextDocument, ...args: Args) => R | null {
  return (doc, ...args) => (isServerBackedDocument(doc) ? run(doc, ...args) : null)
}

function uriString(uri: UriComponents): string {
  return URI.from({
    scheme: uri.scheme,
    authority: uri.authority ?? '',
    path: uri.path ?? '',
    query: uri.query ?? '',
    fragment: uri.fragment ?? '',
  }).toString()
}

function uriComponents(uri: string): UriComponents {
  const u = URI.parse(uri)
  return {
    scheme: u.scheme,
    authority: u.authority,
    path: u.path,
    query: u.query,
    fragment: u.fragment,
  }
}

/**
 * Resolve the files that import/reference `input` (VSCode's
 * `typescript.findAllFileReferences`). The renderer hosts the references peek;
 * this only returns locations, in the same shape as the markdown equivalent.
 */
export async function getFileReferences(
  client: Pick<LspClient, 'didOpen' | 'provideFileReferences'>,
  serverKind: TsServerSpec['kind'],
  input: unknown,
): Promise<Location[]> {
  if (typeof input !== 'string') return []
  const uri = ApiUri.parse(input)
  if (uri.scheme !== 'file') return []
  if (serverKind !== 'tsls') {
    void window.showWarningMessage(
      localize(
        'ts.fileReferences.unsupported',
        'Find File References requires typescript-language-server; the current server (tsgo) does not support it.',
      ),
    )
    return []
  }
  const doc = await workspace.openTextDocument(uri)
  if (!isServerBackedDocument(doc)) return []
  const docUri = uriString(doc.uri)
  // TSLS only rewrites `fileReferences.file` when the document is open; this
  // also forces tsserver to load the project that owns it.
  await client.didOpen(docUri, doc)
  return (await client.provideFileReferences(docUri)) ?? []
}

/** Read which server the main process provisioned for us (see lspClient.ts). */
function resolveServerSpec(log: TsLogger): TsServerSpec | undefined {
  const version = process.env.UNIVERSE_TS_SERVER_VERSION ?? 'unknown'
  if (process.env.UNIVERSE_TS_SERVER_KIND === 'native') {
    const binary = process.env.UNIVERSE_TSGO_BIN
    if (binary) return { kind: 'native', binary, version }
    log.error('UNIVERSE_TS_SERVER_KIND=native but UNIVERSE_TSGO_BIN missing')
    return undefined
  }
  const cli = process.env.UNIVERSE_TSLS_CLI
  const tsserver = process.env.UNIVERSE_TSLS_TSSERVER
  if (!cli || !tsserver) {
    log.error('missing UNIVERSE_TSLS_CLI / UNIVERSE_TSLS_TSSERVER; not activating')
    return undefined
  }
  return { kind: 'tsls', cli, tsserver, version }
}

/** Resolve the log level once at activation: the `js/ts.tsserver.log` setting
 *  (VSCode parity, mapped to the plugin channel level), with an env override for
 *  dev/e2e sessions where editing settings isn't practical. The env override
 *  accepts the plugin's internal levels (off/error/info/verbose), not the
 *  VSCode setting values. */
function applyLogLevel(logger: OutputChannelLogger): void {
  const envLevel = parseTsLogLevel(process.env.UNIVERSE_TS_LOG_LEVEL)
  if (envLevel) {
    logger.setLevel(envLevel)
    return
  }
  void workspace
    .getConfiguration('js/ts')
    .get<string>('tsserver.log', 'off')
    .then((v) => logger.setLevel(loggerLevelForSetting(parseTsServerLogSetting(v) ?? 'off')))
}

/** The tsserver file-log verbosity derived from `js/ts.tsserver.log` (off → no
 *  file log). Read on every (re)start; `UNIVERSE_TS_LOG_LEVEL` still wins inside
 *  the client. */
function readLogVerbosity(): Promise<string | undefined> {
  return workspace
    .getConfiguration('js/ts')
    .get<string>('tsserver.log', 'off')
    .then((v) => logVerbosityForSetting(parseTsServerLogSetting(v) ?? 'off'))
}

/** The user-facing CodeLens toggles (js/ts.referencesCodeLens.* /
 *  implementationsCodeLens.*). Defaults match VSCode (all off). */
async function readCodeLensSettings(): Promise<CodeLensSettings> {
  const config = workspace.getConfiguration('js/ts')
  const [refEnabled, refAllFunctions, implEnabled, implInterface, implAllClass] = await Promise.all(
    [
      config.get<boolean>('referencesCodeLens.enabled', false),
      config.get<boolean>('referencesCodeLens.showOnAllFunctions', false),
      config.get<boolean>('implementationsCodeLens.enabled', false),
      config.get<boolean>('implementationsCodeLens.showOnInterfaceMethods', false),
      config.get<boolean>('implementationsCodeLens.showOnAllClassMethods', false),
    ],
  )
  return {
    referencesCodeLens: {
      enabled: refEnabled === true,
      showOnAllFunctions: refAllFunctions === true,
    },
    implementationsCodeLens: {
      enabled: implEnabled === true,
      showOnInterfaceMethods: implInterface === true,
      showOnAllClassMethods: implAllClass === true,
    },
  }
}

export function activate(context: ExtensionContext): void {
  // The output channel comes first: even when activation fails (missing server
  // env) the reason lands here, and typescript.openTsServerLog stays usable.
  const channel = window.createOutputChannel('TypeScript')
  const logger = new OutputChannelLogger(channel)
  applyLogLevel(logger)

  context.subscriptions.push(
    channel,
    commands.registerCommand('typescript.openTsServerLog', () => channel.show()),
  )

  const spec = resolveServerSpec(logger)
  if (!spec) {
    // The renderer's Find File References command still routes here even when
    // activation found no server; answer empty instead of rejecting the call.
    context.subscriptions.push(commands.registerCommand('typescript.getFileReferences', () => []))
    return
  }

  const diagnostics = languages.createDiagnosticCollection('typescript')
  const client = new LspClient(
    spec,
    workspace.rootPath,
    (e) => {
      diagnostics.set(uriComponents(e.uri), e.diagnostics)
    },
    {
      // Read on every (re)start so a raised cap applies on the next crash-restart
      // without reloading the window. 3072 matches VSCode's default.
      getMaxTsServerMemoryMb: () =>
        workspace.getConfiguration('js/ts').get<number>('tsserver.maxMemory', 3072),
      getTsServerLogVerbosity: readLogVerbosity,
      getReuseDeclarationProjects: () =>
        workspace
          .getConfiguration('js/ts')
          .get<boolean>('experimental.reuseDeclarationProjects', false),
      getCodeLensSettings: readCodeLensSettings,
      logger,
    },
  )
  const openLog = localize('ts.btn.openLog', 'Open TypeScript Log')
  client.onServerOOM((limitMb) => {
    const hint =
      limitMb >= ELECTRON_HEAP_CAP_MB
        ? localize(
            'ts.oom.hint.atCap',
            'The Electron runtime caps the V8 heap at ~{capMb} MB, so raising "js/ts.tsserver.maxMemory" further has no effect — switch to "js/ts.experimental.useTsgo" or narrow the project scope.',
            { capMb: ELECTRON_HEAP_CAP_MB },
          )
        : localize(
            'ts.oom.hint.raise',
            'Raise "js/ts.tsserver.maxMemory" in settings (up to ~{capMb} MB; the Electron runtime caps the V8 heap there).',
            { capMb: ELECTRON_HEAP_CAP_MB },
          )
    const message =
      spec.kind === 'native'
        ? localize(
            'ts.oom.notification.native',
            'The TypeScript language server (tsgo) ran out of memory — narrow the project/tsconfig scope and restart it.',
          )
        : localize(
            'ts.oom.notification',
            'The TypeScript language server ran out of memory (limit {limitMb} MB). {hint}',
            { limitMb, hint },
          )
    void window.showWarningMessage(message, openLog).then((picked) => {
      if (picked === openLog) channel.show()
    })
  })

  context.subscriptions.push(
    diagnostics,
    { dispose: () => client.dispose() },
    commands.registerCommand('typescript.restartTsServer', async () => {
      try {
        await window.withProgress(
          {
            location: ProgressLocation.Window,
            title: localize('ts.restart.progress', 'Restarting TypeScript language server…'),
          },
          () => client.restart(),
        )
      } catch (err) {
        logger.error(`restart failed: ${(err as Error).message}`)
        void window.showErrorMessage(
          localize(
            'ts.restart.failed',
            'Failed to restart the TypeScript language server: {message}',
            { message: (err as Error).message },
          ),
        )
      }
    }),
    // Invoked by the renderer (command palette / tab / Explorer), which hosts
    // the references peek; here we only resolve the locations.
    commands.registerCommand('typescript.getFileReferences', async (input: unknown) => {
      try {
        return await getFileReferences(client, spec.kind, input)
      } catch (err) {
        logger.error(`getFileReferences failed: ${(err as Error).message}`)
        void window.showErrorMessage(
          localize('ts.fileReferences.failed', 'Failed to find file references: {message}', {
            message: (err as Error).message,
          }),
        )
        return []
      }
    }),
  )

  registerStatusIndicator(context, client)
  registerProviders(context, client, logger)
  registerDocumentSync(context, client)

  // A CodeLens toggle change re-sends didChangeConfiguration and refreshes
  // CodeLenses, so the new visibility applies without reloading the window
  // (other settings, like the log level, still apply on reload).
  context.subscriptions.push(
    workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('js/ts.referencesCodeLens') ||
        e.affectsConfiguration('js/ts.implementationsCodeLens')
      ) {
        void client.refreshCodeLensConfiguration()
      }
    }),
  )

  // Prewarm: spawn tsserver now (every provider needs it) and pin one seed file
  // per targeted tsconfig so the workspace projects actually load — without an
  // open TS/JS file tsserver has no project and workspace/symbol throws "No
  // Project", and navto only searches the project owning an open file. This makes
  // symbols searchable before the user opens any editor. Which tsconfigs to warm
  // is driven by `js/ts.prewarm.projects` (see resolvePrewarmTargets). The
  // same tsconfig inventory feeds the client's project attribution (logs and the
  // last-file keep-alive pin).
  void (async () => {
    const root = workspace.rootPath
    if (!root) return
    const readDir: ReadDir = async (dir) => {
      try {
        return await workspace.fs.readDirectory(dir)
      } catch {
        return []
      }
    }
    const allTsconfigs = await enumerateTsconfigs(async (include, exclude, maxResults) => {
      const found = await workspace.findFiles(include, exclude, maxResults)
      return found.map((uri) => workspace.asRelativePath(uri, false).replace(/\\/g, '/'))
    })
    client.setProjects(allTsconfigs.map((rel) => `${root}/${rel}`))
    await prewarm(client, logger, allTsconfigs, readDir)
  })()
}

/** A directory-reading dependency, so the prewarm search is unit-testable. */
type ReadDir = (dir: string) => Promise<Array<[string, FileType]>>

/**
 * Eager-start tsserver and pin a seed file for each targeted tsconfig so its
 * project loads. Best-effort: any failure leaves the plugin working lazily (the
 * first real request still spawns the server and loads the file's project).
 * `allTsconfigs` / `readDir` come from the caller so the tsconfig tree is
 * walked once and shared with the client's project attribution.
 */
async function prewarm(
  client: LspClient,
  log: TsLogger,
  allTsconfigs: readonly string[],
  readDir: ReadDir,
): Promise<void> {
  await client.ensureReady()
  const root = workspace.rootPath
  if (!root) return

  const configured = await workspace.getConfiguration('js/ts').get<string[]>('prewarm.projects', [])
  const targets = resolvePrewarmTargets(allTsconfigs, configured)

  for (const tsconfigDir of targets) {
    const startDir = tsconfigDir === '' ? root : `${root}/${tsconfigDir}`
    const seed = await findSeedFile(startDir, readDir)
    if (!seed) continue
    try {
      const bytes = await workspace.fs.readFile(seed.path)
      const text = new TextDecoder().decode(bytes)
      await client.pinProject(URI.file(seed.path).toString(), seed.languageId, text)
    } catch (err) {
      log.error(`prewarm pin failed: ${(err as Error).message}`)
    }
  }
}

/**
 * Decide which tsconfig directories to prewarm, returning the directory of each
 * target tsconfig (a seed is hunted inside it). Rules:
 * - single tsconfig in the workspace → always warm it (small projects are free);
 * - multiple tsconfigs + no config → warm none (opening a seed per project is
 *   costly, and picking one arbitrarily is worse than nothing — the user opts in);
 * - explicit config → warm exactly the listed tsconfigs that actually exist.
 * `configured` entries and enumerated paths are workspace-relative, POSIX-slashed.
 */
export function resolvePrewarmTargets(
  allTsconfigs: readonly string[],
  configured: readonly string[],
): string[] {
  const dirOf = (rel: string): string => {
    const slash = rel.lastIndexOf('/')
    return slash === -1 ? '' : rel.slice(0, slash)
  }
  const known = new Set(allTsconfigs)
  const chosen: string[] = []
  const seenDirs = new Set<string>()
  const add = (rel: string): void => {
    const dir = dirOf(rel)
    if (seenDirs.has(dir)) return
    seenDirs.add(dir)
    chosen.push(dir)
  }

  if (configured.length > 0) {
    for (const rel of configured) {
      const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '')
      if (known.has(norm)) add(norm)
    }
    return chosen
  }
  if (allTsconfigs.length === 1) {
    add(allTsconfigs[0] as string)
    return chosen
  }
  return chosen
}

/** Workspace-relative POSIX paths matching `include`, minus `exclude` (a findFiles adapter). */
export type FindTsconfigFiles = (
  include: string,
  exclude: string,
  maxResults: number,
) => Promise<string[]>

/** Every `tsconfig*.json` in the workspace, shallowest first. One pruned search rather than a
 *  per-directory readDirectory walk: N windows each walking 400 dirs over RPC at startup queued
 *  enough main-process IPC to stall explorer reads by hundreds of ms. */
export async function enumerateTsconfigs(find: FindTsconfigFiles): Promise<string[]> {
  let paths: string[]
  try {
    paths = await find(
      '**/tsconfig*.json',
      `**/{${[...PREWARM_SKIP_DIRS].join(',')}}/**`,
      PREWARM_MAX_TSCONFIGS,
    )
  } catch {
    return []
  }
  const depth = (p: string): number => p.split('/').length
  return paths
    .filter((p) => /^tsconfig(\..+)?\.json$/i.test(p.slice(p.lastIndexOf('/') + 1)))
    .sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
}

/** Breadth-first hunt for the first real TS/JS source file under `startDir` (an
 *  absolute path), skipping heavy dirs and loose config files, so the seed
 *  belongs to a real tsconfig project (not an inferred one). */
export async function findSeedFile(
  startDir: string,
  readDir: ReadDir,
): Promise<{ path: string; languageId: string } | undefined> {
  const queue: string[] = [startDir]
  let visited = 0
  while (queue.length > 0 && visited < PREWARM_MAX_DIRS) {
    const cur = queue.shift() as string
    visited++
    const entries = await readDir(cur)
    const subdirs: string[] = []
    for (const [name, type] of entries) {
      const full = `${cur}/${name}`
      if (type === FileType.File) {
        if (SEED_SKIP_FILE.test(name)) continue
        const languageId = LANGUAGE_BY_EXT[extname(name)]
        if (languageId) return { path: full, languageId }
      } else if (type === FileType.Directory && !PREWARM_SKIP_DIRS.has(name)) {
        subdirs.push(full)
      }
    }
    queue.push(...subdirs)
  }
  return undefined
}

/** Lowercased extension incl. the dot, or '' when none. */
function extname(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

/** The language-server id reported to the renderer for the status signal. Keyed
 *  so future language servers (markdown, …) can each report independently. */
const LANGUAGE_SERVER_ID = 'typescript'

/**
 * Bridge the LSP lifecycle state to two surfaces: (1) a status-bar item — a
 * spinner while the server comes up, then a persistent TypeScript entry whose
 * tooltip reports the server implementation + version (VSCode-style language
 * status), and (2) a renderer-side signal so navigation commands (Go to
 * Definition / References) can show progress instead of silently blocking
 * until the handshake completes.
 */
function registerStatusIndicator(context: ExtensionContext, client: LspClient): void {
  const item = window.createStatusBarItem(StatusBarAlignment.Right, 100)
  const spec = client.spec

  const apply = (state: LspServerState): void => {
    languages.setLanguageServerStatus(LANGUAGE_SERVER_ID, state)
    const content = statusBarContent(spec, state)
    item.text = content.text
    item.tooltip = content.tooltip
    item.showProgress = content.showProgress
    if (content.visible) item.show()
    else item.hide()
  }

  apply(client.state)
  context.subscriptions.push(item, client.onDidChangeState(apply))
}

function registerProviders(context: ExtensionContext, client: LspClient, log: TsLogger): void {
  const docSymTooLargeLogged = new Set<string>()
  context.subscriptions.push(
    languages.registerDefinitionProvider(TS_JS_LANGUAGES, {
      provideDefinition: forServerDocs((doc, position) =>
        client.provideDefinition(uriString(doc.uri), position),
      ),
    }),
    languages.registerReferenceProvider(TS_JS_LANGUAGES, {
      provideReferences: forServerDocs((doc, position, ctx: ReferenceContext) =>
        client.provideReferences(uriString(doc.uri), position, ctx.includeDeclaration),
      ),
    }),
    languages.registerImplementationProvider(TS_JS_LANGUAGES, {
      provideImplementation: forServerDocs((doc, position) =>
        client.provideImplementation(uriString(doc.uri), position),
      ),
    }),
    languages.registerTypeDefinitionProvider(TS_JS_LANGUAGES, {
      provideTypeDefinition: forServerDocs((doc, position) =>
        client.provideTypeDefinition(uriString(doc.uri), position),
      ),
    }),
    languages.registerHoverProvider(TS_JS_LANGUAGES, {
      provideHover: forServerDocs((doc, position) =>
        client.provideHover(uriString(doc.uri), position),
      ),
    }),
    languages.registerCompletionItemProvider(
      TS_JS_LANGUAGES,
      {
        provideCompletionItems: forServerDocs((doc, position, ctx: CompletionContext) =>
          client.provideCompletion(uriString(doc.uri), position, ctx),
        ),
        resolveCompletionItem: (item) => client.resolveCompletion(item),
      },
      ...COMPLETION_TRIGGER_CHARACTERS,
    ),
    languages.registerSignatureHelpProvider(
      TS_JS_LANGUAGES,
      {
        provideSignatureHelp: forServerDocs((doc, position, ctx: SignatureHelpContext) =>
          client.provideSignatureHelp(uriString(doc.uri), position, ctx),
        ),
      },
      {
        triggerCharacters: SIGNATURE_TRIGGER_CHARACTERS,
        retriggerCharacters: SIGNATURE_RETRIGGER_CHARACTERS,
      },
    ),
    languages.registerDocumentSymbolProvider(TS_JS_LANGUAGES, {
      provideDocumentSymbols: forServerDocs((doc) => {
        const uri = uriString(doc.uri)
        if (doc.getText().length > DOCUMENT_SYMBOL_CONTENT_LENGTH_LIMIT) {
          if (!docSymTooLargeLogged.has(uri)) {
            docSymTooLargeLogged.add(uri)
            log.info(`documentSymbol skipped for ${uri} (too large)`)
          }
          return null
        }
        return client.provideDocumentSymbols(uri)
      }),
    }),
    languages.registerRenameProvider(TS_JS_LANGUAGES, {
      provideRenameEdits: forServerDocs((doc, position, newName: string) =>
        client.provideRenameEdits(uriString(doc.uri), position, newName),
      ),
    }),
    languages.registerWorkspaceSymbolProvider({
      provideWorkspaceSymbols: (query, token) => client.provideWorkspaceSymbols(query, token),
    }),
  )

  // CodeLens (references count above symbols). Two-phase: provideCodeLenses
  // returns ranges, resolveCodeLens fills each lens's command lazily. The server
  // can ask for a refresh (workspace/codeLens/refresh); bridge that to Monaco via
  // onDidChangeCodeLenses so counts update after edits.
  const codeLensChange = new Emitter<void>()
  client.onCodeLensRefresh(() => codeLensChange.fire())
  context.subscriptions.push(
    { dispose: () => codeLensChange.dispose() },
    languages.registerCodeLensProvider(TS_JS_LANGUAGES, {
      onDidChangeCodeLenses: codeLensChange.event,
      provideCodeLenses: forServerDocs((doc) => client.provideCodeLenses(uriString(doc.uri))),
      resolveCodeLens: (lens) => client.resolveCodeLens(lens),
    }),
    languages.registerCodeActionsProvider(TS_JS_LANGUAGES, {
      provideCodeActions: forServerDocs((doc, range, context) =>
        client.provideCodeActions(uriString(doc.uri), range, context),
      ),
    }),
  )

  // Semantic tokens re-color TextMate's guesses with real type info from tsserver
  // (e.g. an uppercase property no longer shows as a type). Monaco's getLegend()
  // is synchronous, so we must know the server's legend before registering — it
  // arrives in the initialize response, hence the deferred registration.
  void client.getSemanticTokensLegend().then((legend) => {
    if (!legend) return
    const tooLargeLogged = new Set<string>()
    context.subscriptions.push(
      languages.registerDocumentSemanticTokensProvider(TS_JS_LANGUAGES, {
        legend,
        provideDocumentSemanticTokens: forServerDocs((doc) => {
          const uri = uriString(doc.uri)
          // VSCode's TS extension bails above CONTENT_LENGTH_LIMIT: whole-file
          // classification of a huge document stalls (or OOMs) tsserver for a
          // purely cosmetic feature.
          if (doc.getText().length > SEMANTIC_TOKENS_CONTENT_LENGTH_LIMIT) {
            if (!tooLargeLogged.has(uri)) {
              tooLargeLogged.add(uri)
              log.info(`semanticTokens skipped for ${uri} (too large)`)
            }
            return null
          }
          return client.provideDocumentSemanticTokens(uri)
        }),
      }),
    )
  })
}

function registerDocumentSync(context: ExtensionContext, client: LspClient): void {
  const open = (doc: TextDocument): void => {
    if (isServerBackedDocument(doc)) {
      // The host mirror mutates in place, so crash-restart replay and edits see
      // current text; passing the document itself preserves open-incarnation
      // identity across close/reopen version resets.
      void client.didOpen(uriString(doc.uri), doc)
    }
  }

  // Prime the server with documents already open when the plugin activates.
  for (const doc of workspace.textDocuments) open(doc)

  context.subscriptions.push(
    workspace.onDidOpenTextDocument((doc) => open(doc)),
    workspace.onDidChangeTextDocument((e) => {
      if (isServerBackedDocument(e.document)) {
        void client.didChange(uriString(e.document.uri), e.document, e.contentChanges)
      }
    }),
    workspace.onDidCloseTextDocument((doc) => {
      if (isServerBackedDocument(doc)) void client.didClose(uriString(doc.uri), doc)
    }),
  )
}
