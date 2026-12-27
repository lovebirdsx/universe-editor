/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Monaco loader — lazy-loads the monaco-editor package on demand to keep the
 *  initial renderer bundle small. Workers are loaded in parallel via Vite's
 *  `?worker` suffix (separate chunks, instantiated under blob: URLs in dev).
 *--------------------------------------------------------------------------------------------*/

import type * as monaco from 'monaco-editor'
import {
  Emitter,
  mark,
  NullLogger,
  type Event,
  type IDisposable,
  type ILogger,
} from '@universe-editor/platform'
import { getCurrentLocale } from '../../../../shared/i18n/availableLocales.js'
import { bridgeAllMonacoActions } from './monacoActionsBridge.js'
import { initializeEditorKeybindingContext } from './editorKeybindingContext.js'
import {
  initHoverDelegateGuard,
  trackEditorDisposeForHoverGuard,
  type IMonacoInstantiationServiceLike,
} from './monacoHoverDelegateGuard.js'
import {
  MONACO_LAYOUT_SERVICE_ID,
  monacoWorkbenchLayoutService,
} from './monacoWorkbenchLayoutService.js'
import { applyMonacoNls } from './monacoNlsBootstrap.js'
import { initMonacoErrorRouting } from './monacoErrorRouting.js'
import { registerLogLanguage } from '../../panel/output/monacoLogLanguage.js'
import { registerMarkdownFrontmatterHighlight } from './monacoMarkdownFrontmatter.js'
import { registerTsxLanguage } from './monacoTsxLanguage.js'
import { PerfMarks } from '../../../../shared/perf/marks.js'

export type { monaco }

/** The resource-open request monaco hands a code-editor open handler. */
export interface ICodeEditorOpenInput {
  readonly resource: monaco.Uri
  readonly options?: {
    readonly selection?: monaco.IRange | monaco.IPosition
    /** Set by monaco's link/definition gestures; workbench owns the destination. */
    readonly openTarget?: 'side' | 'newWindow'
  }
}

/**
 * A handler for `ICodeEditorService.openCodeEditor`. Returning a non-null editor
 * tells monaco the open succeeded *and which editor now shows the target* — the
 * references peek compares this against the source editor to decide whether to
 * stay (same editor) or close the peek and follow to the new file (different
 * editor). Returning null falls through to monaco's default handler.
 */
export type CodeEditorOpenHandler = (
  input: ICodeEditorOpenInput,
  source: monaco.editor.ICodeEditor | null,
  sideBySide?: boolean,
) => Promise<monaco.editor.ICodeEditor | null>

interface MonacoCodeEditorService {
  getFocusedCodeEditor(): monaco.editor.ICodeEditor | null
  registerCodeEditorOpenHandler(handler: CodeEditorOpenHandler): IDisposable
}

/** A read-only view of one of monaco's internal `LanguageFeatureRegistry`s. */
export interface MonacoLanguageFeatureRegistry<T> {
  register(selector: unknown, provider: T): IDisposable
  ordered(model: monaco.editor.ITextModel): readonly T[]
}

/**
 * The subset of monaco's internal `ILanguageFeaturesService` the workbench
 * touches: the paste registry (markdown paste-to-link) plus the registries the
 * E2E probe reads to exercise providers that aren't mirrored on our own
 * LanguageFeaturesService.
 */
export interface MonacoLanguageFeaturesService {
  readonly documentPasteEditProvider: MonacoLanguageFeatureRegistry<unknown>
  readonly documentDropEditProvider: MonacoLanguageFeatureRegistry<unknown>
  readonly linkProvider: MonacoLanguageFeatureRegistry<monaco.languages.LinkProvider>
  readonly hoverProvider: MonacoLanguageFeatureRegistry<monaco.languages.HoverProvider>
  readonly completionProvider: MonacoLanguageFeatureRegistry<monaco.languages.CompletionItemProvider>
  readonly referenceProvider: MonacoLanguageFeatureRegistry<monaco.languages.ReferenceProvider>
  readonly documentSemanticTokensProvider: MonacoLanguageFeatureRegistry<monaco.languages.DocumentSemanticTokensProvider>
  readonly codeLensProvider: MonacoLanguageFeatureRegistry<monaco.languages.CodeLensProvider>
  readonly codeActionProvider: MonacoLanguageFeatureRegistry<monaco.languages.CodeActionProvider>
}

/**
 * The slice of monaco's internal list/tree widget API the peek keyboard bridge
 * needs. `AsyncDataTree` (the peek's `ReferencesTree`) wraps the focus and
 * collapse controller in `tree`; the same methods do not exist on the outer
 * wrapper.
 */
export interface MonacoTreeNode {
  readonly collapsible?: boolean
  readonly collapsed?: boolean
}

export interface MonacoTreeInternals {
  getFocus(): unknown[]
  setSelection(items: unknown[], browserEvent?: unknown): void
  focusNext(count?: number, loop?: boolean, browserEvent?: unknown): void
  focusPrevious(count?: number, loop?: boolean, browserEvent?: unknown): void
  focusFirst?(browserEvent?: unknown): void
  focusLast?(browserEvent?: unknown): void
  /** Collapse the focused node, or step out to its parent when already collapsed. */
  onLeftArrow?(e: KeyboardEvent): void
  /** Expand the focused node, or step into its first child when already expanded. */
  onRightArrow?(e: KeyboardEvent): void
}

export interface MonacoListWidget {
  getFocus(): unknown[]
  setSelection(items: unknown[], browserEvent?: unknown): void
  onDidChangeFocus(listener: () => void): { dispose(): void }
  reveal(location: unknown, relativeTop?: number): void
  getHTMLElement(): HTMLElement
  /** Present on `AsyncDataTree` (which `ReferencesTree` extends). */
  readonly tree?: MonacoTreeInternals
  /** `AsyncDataTree` reads a node's collapsible/collapsed state by element. */
  getNode?(element: unknown): MonacoTreeNode | undefined
  collapse?(element: unknown, recursive?: boolean): unknown
  expand?(element: unknown, recursive?: boolean): unknown
}

export interface MonacoListService {
  readonly lastFocusedList: MonacoListWidget | undefined
}

let _monaco: typeof monaco | undefined
let _monacoPromise: Promise<typeof monaco> | undefined
let _getCodeEditorService: (() => MonacoCodeEditorService) | undefined
let _logger: ILogger = new NullLogger()

// Fires once monaco's EditorActions have been mirrored into CommandsRegistry by
// bridgeAllMonacoActions(). Those commands register lazily (only when monaco
// loads), so anything that depends on them existing — e.g. re-applying VSCode/
// user keybindings bound to monaco command ids — waits on this signal.
// Subscribing does NOT force a monaco load.
const _onDidBridgeActions = new Emitter<void>()
let _actionsBridged = false

type JsonSchemas = NonNullable<monaco.json.DiagnosticsOptions['schemas']>

let _extraSchemas: JsonSchemas = []

// Monaco standalone keys overrideServices by the service-id *string* the
// decorator was created with; IBulkEditService = createDecorator('IWorkspaceEditService'),
// ITextModelService = createDecorator('textModelService').
const BULK_EDIT_SERVICE_ID = 'IWorkspaceEditService'
const TEXT_MODEL_SERVICE_ID = 'textModelService'
let _overrideServices: monaco.editor.IEditorOverrideServices = {
  // Standalone's ILayoutService mounts hovers / context views inside the
  // active editor's overflow:hidden container (clipping find-widget tooltips
  // at the editor edge); vscode mounts them on the workbench container. Point
  // monaco at our window-sized root the same way (see
  // monacoWorkbenchLayoutService).
  [MONACO_LAYOUT_SERVICE_ID]: monacoWorkbenchLayoutService,
}

const BASE_JSON_DIAGNOSTICS: Omit<monaco.json.DiagnosticsOptions, 'schemas'> = {
  validate: true,
  allowComments: true,
  trailingCommas: 'ignore',
  // Surface schema violations (e.g. an unknown command id in keybindings.json)
  // as warnings rather than red errors, and keep JSONC comments quiet.
  schemaValidation: 'warning',
  schemaRequest: 'ignore',
  comments: 'ignore',
}

function pushJsonDiagnostics(): void {
  if (!_monaco) return
  _logger.debug(
    `applying ${_extraSchemas.length} JSON schema(s) to Monaco diagnostics: ${_extraSchemas
      .map((s) => `${s.uri} → [${s.fileMatch?.join(', ') ?? ''}]`)
      .join('; ')}`,
  )
  _monaco.json.jsonDefaults.setDiagnosticsOptions({
    ...BASE_JSON_DIAGNOSTICS,
    schemas: _extraSchemas,
  })
}

function disableLanguageDiagnostics(): void {
  if (!_monaco) return

  // JSON is the exception: we keep diagnostics ON so settings.json /
  // keybindings.json get schema validation (e.g. unknown command ids surface
  // as warnings). Everything else stays off — TS/JS/CSS/HTML validation is the
  // real memory hog and we don't need it.
  //
  // documentSymbols stays OFF on the built-in worker: the JSON outline /
  // breadcrumbs / "Go to Symbol in File" flow through the workbench
  // OutlineService, which only enumerates providers registered with
  // ILanguageFeaturesService. JsonLanguageFeaturesContribution registers one
  // such provider (delegating to this same worker via monaco.json.getWorker),
  // so it forwards to Monaco itself — enabling the flag here too would register
  // a second provider and double every symbol in Ctrl+Shift+O.
  const { jsonDefaults } = _monaco.json
  jsonDefaults.setModeConfiguration({
    ...jsonDefaults.modeConfiguration,
    diagnostics: true,
    documentSymbols: false,
  })
  pushJsonDiagnostics()

  const tsDiagnosticsOptions: monaco.typescript.DiagnosticsOptions = {
    noSemanticValidation: true,
    noSyntaxValidation: true,
    noSuggestionDiagnostics: true,
    onlyVisible: false,
  }
  const { javascriptDefaults, typescriptDefaults } = _monaco.typescript
  for (const defaults of [typescriptDefaults, javascriptDefaults]) {
    defaults.setDiagnosticsOptions(tsDiagnosticsOptions)
    // The TS/JS language features are served by the typescript-language-server
    // (real tsserver, cross-file aware) spawned inside the built-in
    // `extensions/typescript` plugin. Turn off every built-in ts-worker feature
    // we now own so suggestions / hovers / outline don't double up; what's left
    // (formatting, highlights, code actions, inlay hints) the LSP layer doesn't
    // provide yet.
    defaults.setModeConfiguration({
      ...defaults.modeConfiguration,
      diagnostics: false,
      completionItems: false,
      hovers: false,
      signatureHelp: false,
      definitions: false,
      references: false,
      documentSymbols: false,
      rename: false,
    })
  }

  const { cssDefaults, lessDefaults, scssDefaults } = _monaco.css
  for (const defaults of [cssDefaults, lessDefaults, scssDefaults]) {
    defaults.setOptions({ ...defaults.options, validate: false })
    defaults.setModeConfiguration({ ...defaults.modeConfiguration, diagnostics: false })
  }

  const { handlebarDefaults, htmlDefaults, razorDefaults } = _monaco.html
  for (const defaults of [htmlDefaults, handlebarDefaults, razorDefaults]) {
    defaults.setModeConfiguration({ ...defaults.modeConfiguration, diagnostics: false })
  }
}

async function loadMonaco(): Promise<typeof monaco> {
  if (_monaco) return _monaco
  if (!_monacoPromise) {
    _monacoPromise = (async () => {
      applyMonacoNls(getCurrentLocale())
      // Pre-warm the action-bridge chunk CONCURRENTLY with the barrel load
      // below (pure fetch; the bridge's own import then hits the module
      // cache). Enumeration must still wait until the barrel has resolved:
      // EditorActions are registered by contrib modules DURING barrel
      // evaluation, so bridging concurrently saw an empty registry and
      // editor.action.* commands silently no-op'd everywhere. The bridge
      // stays awaited before publishing: fire-and-forget left a window
      // where a freshly mounted editor silently ignored editor.action.*
      // commands (executeCommand no-ops on unknown ids), which showed up
      // as a ~40% flake when a command ran right after the first editor
      // opened. Failure there only means the shortcuts editor shows fewer
      // entries, the editor itself still works.
      void import('monaco-editor/esm/vs/editor/browser/editorExtensions.js').catch(
        (err: unknown) => {
          _logger.error('monaco action-bridge chunk failed to preload', err)
        },
      )
      const [monacoMod, EditorWorker, JsonWorker, TsWorker, CssWorker, HtmlWorker] =
        await Promise.all([
          import('monaco-editor'),
          import('monaco-editor/esm/vs/editor/editor.worker?worker'),
          import('monaco-editor/esm/vs/language/json/json.worker?worker'),
          import('monaco-editor/esm/vs/language/typescript/ts.worker?worker'),
          import('monaco-editor/esm/vs/language/css/css.worker?worker'),
          import('monaco-editor/esm/vs/language/html/html.worker?worker'),
        ])
      ;(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
        getWorker(_workerId, label) {
          if (label === 'json') return new JsonWorker.default()
          if (label === 'typescript' || label === 'javascript') return new TsWorker.default()
          if (label === 'css' || label === 'scss' || label === 'less')
            return new CssWorker.default()
          if (label === 'html' || label === 'handlebars' || label === 'razor') {
            return new HtmlWorker.default()
          }
          return new EditorWorker.default()
        },
      }
      // Lock our override services (FileTextModelService / FileBulkEditService)
      // in *before* we publish `_monaco`. Monaco applies overrides only while each
      // target service is still an unresolved SyncDescriptor (the IBulkEditService /
      // ITextModelService defaults are Eager singletons), and the very first
      // `StandaloneServices.get()` silently inits with an empty override set —
      // permanently wedging Monaco's defaults (the references peek then throws
      // "Model not found" for unopened files; drop/paste-to-link loses its snippet
      // bulk-edit service). The startup plan mounts the workbench before Monaco
      // finishes loading, so consumers already sit on `MonacoLoader.get()`. If we
      // published `_monaco` before this `await import` resolved, one of them could
      // touch a monaco API in the await window and trigger that first empty-override
      // init, dropping our overrides. Keep `_monaco` undefined (so `get()` throws
      // and no consumer can touch Monaco) until initialize() has locked the
      // overrides in — `initialize()` must run after the barrel is evaluated, so
      // this `await import` + initialize + publish sequence, with no consumer-
      // reachable API touched in between, is the tightest correct ordering.
      // editor.create()'s own initialize(overrides) is then a no-op.
      // Route monaco's swallowed errors (provider rejections etc.) into the
      // workbench's onUnexpectedError before anything can hit its default
      // handler — that default rethrows a synthetic copy whose name is plain
      // 'Error', defeating the global benign-error filtering (e.g.
      // IpcChannelDisposedError during an extension-host relaunch).
      await initMonacoErrorRouting()
      _logger.debug('monaco unexpected-error handler routed to workbench')
      const [{ StandaloneServices }, { ICodeEditorService }, { workbenchCodeEditorService }] =
        await Promise.all([
          import('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'),
          import('monaco-editor/esm/vs/editor/browser/services/codeEditorService.js'),
          import('./monacoWorkbenchCodeEditorService.js'),
        ])
      _overrideServices.codeEditorService = workbenchCodeEditorService
      StandaloneServices.initialize(_overrideServices)
      // Diff editors install the global hover-delegate factory with a closure
      // over their per-widget child IInstantiationService; once the widget is
      // disposed the factory dangles and every later context menu crashes (see
      // monacoHoverDelegateGuard). Capture the never-disposed root here so a
      // tracked editor's dispose can reseat the factory onto it.
      const { IInstantiationService } =
        await import('monaco-editor/esm/vs/platform/instantiation/common/instantiation.js')
      await Promise.all([
        initHoverDelegateGuard(
          StandaloneServices.get<IMonacoInstantiationServiceLike>(IInstantiationService),
        ),
        initializeEditorKeybindingContext(),
      ])
      _getCodeEditorService = () =>
        StandaloneServices.get<MonacoCodeEditorService>(ICodeEditorService)
      _monaco = monacoMod
      registerLogLanguage(monacoMod)
      // `.tsx` is its own language id (monaco ships no tsx mode) — must run
      // before TextMateService.initialize so the tsx grammar factory registers
      // last and wins over the Monarch fallback (see monacoTsxLanguage).
      registerTsxLanguage(monacoMod, _logger)
      // The global active theme is owned by the Monaco theme bridge
      // (services/themes/monacoThemeBridge.ts): it defineTheme+setThemes the
      // workbench ColorThemeData as soon as Monaco resolves, and re-applies on
      // every theme change. Nothing here touches setTheme anymore.
      disableLanguageDiagnostics()
      // JSON 是唯一没有 basic-languages Monarch 语法的常见语言：它的着色 tokenizer 只在
      // onLanguage('json')（创建 json model 时）通过 setupMode 注册，而 Markdown 内嵌代码块
      // 走的是 onLanguageEncountered/getOrCreate，二者错配会导致 ```json 块不着色。
      // 主动建一个 json model 触发 onLanguage，把 tokens provider 提前注册上。
      monacoMod.editor.createModel('', 'json').dispose()
      // Replace the built-in markdown tokens-provider factory with a
      // frontmatter-aware clone so the leading `---` YAML block highlights
      // keys/values. Must run before any markdown model is tokenized; it's cheap
      // (registers a lazy factory, no import yet) so we do it inline here.
      registerMarkdownFrontmatterHighlight(monacoMod)
      // Mirror every monaco-internal EditorAction + core command into our
      // CommandsRegistry / KeybindingsRegistry so the Keyboard Shortcuts
      // editor can list and rebind them. The barrel above has resolved, so
      // all contrib modules have registered their actions; the chunk was
      // pre-warmed at kick-off, so this await adds no critical-path time.
      // Fire the waiters regardless of outcome (see the kick-off comment) so
      // MonacoKeybindingSyncContribution.reload /
      // MonacoDefaultKeybindingOverrideContribution._sync run against whatever
      // did register instead of hanging forever.
      await bridgeAllMonacoActions().catch((err: unknown) => {
        _logger.error('bridgeAllMonacoActions failed', err)
      })
      _actionsBridged = true
      _onDidBridgeActions.fire()
      mark(PerfMarks.rendererDidInitializeMonaco)
      return monacoMod
    })()
  }
  return _monacoPromise
}

export const MonacoLoader = {
  ensureInitialized(): Promise<typeof monaco> {
    return loadMonaco()
  },
  get(): typeof monaco {
    if (!_monaco) {
      throw new Error('[MonacoLoader] not initialized; call ensureInitialized() first')
    }
    return _monaco
  },
  /** Like `get()` but returns undefined instead of throwing when monaco hasn't loaded yet. */
  peek(): typeof monaco | undefined {
    return _monaco
  },
  /** Read the focused editor without starting Monaco when no editor has loaded. */
  getFocusedCodeEditor(): monaco.editor.ICodeEditor | undefined {
    return _getCodeEditorService?.().getFocusedCodeEditor() ?? undefined
  },
  /** True once monaco's EditorActions have been mirrored into CommandsRegistry. */
  get actionsBridged(): boolean {
    return _actionsBridged
  },
  /** Fires once after the monaco action bridge completes. Does not force a load. */
  onDidBridgeActions: _onDidBridgeActions.event as Event<void>,
  /**
   * Replace the JSON schemas Monaco's JSON language service uses. Bridges that
   * derive schemas from platform registries call this whenever the source data
   * changes. Pass an empty array to clear.
   */
  setJsonSchemas(schemas: JsonSchemas): void {
    _extraSchemas = schemas
    if (!_monaco) {
      _logger.trace(`setJsonSchemas: Monaco not loaded yet, stored ${schemas.length} schema(s)`)
    }
    pushJsonDiagnostics()
  },
  /**
   * Register the IBulkEditService override (our cross-file rename writer) used by
   * every `editor.create` call. Must be called before the first editor is
   * created — Monaco's standalone services lock in overrides on first init only.
   */
  setBulkEditService(service: object): void {
    _overrideServices = { ..._overrideServices, [BULK_EDIT_SERVICE_ID]: service }
  },
  /**
   * Register the ITextModelService override (resolves references to files the
   * user hasn't opened by reading them from disk) used by every `editor.create`
   * call. The standalone default rejects with "Model not found" for any
   * unopened resource, breaking the references peek tree. Must be called before
   * the first editor is created — overrides lock in on first init only.
   */
  setTextModelService(service: object): void {
    _overrideServices = { ..._overrideServices, [TEXT_MODEL_SERVICE_ID]: service }
  },
  /** The shared override-services object threaded into all `editor.create` calls. */
  getOverrideServices(): monaco.editor.IEditorOverrideServices {
    return _overrideServices
  },

  /**
   * Track an editor so its dispose reseats monaco's global hover-delegate
   * factory onto the never-disposed root IInstantiationService (diff editors
   * otherwise leave it dangling on a disposed child — right-clicking any
   * editor afterwards throws "InstantiationService has been disposed"; see
   * monacoHoverDelegateGuard). Wire every `editor.create` / `createDiffEditor`
   * result through this; keep the returned disposable with the editor's
   * teardown.
   */
  trackEditorDispose(editor: { onDidDispose(cb: () => void): IDisposable }): IDisposable {
    return trackEditorDisposeForHoverGuard(editor)
  },

  /**
   * Register a cross-file open handler on monaco's resolved ICodeEditorService.
   * Handlers are tried before monaco's standalone default (which can only move
   * the cursor within the already-open model), so this is how "Go to Definition /
   * References" navigates to another file and how the references peek follows the
   * user to the target editor. Resolves after monaco has initialized.
   */
  async registerCodeEditorOpenHandler(handler: CodeEditorOpenHandler): Promise<IDisposable> {
    await loadMonaco()
    return _getCodeEditorService!().registerCodeEditorOpenHandler(handler)
  },

  /**
   * Resolve the effective `IBulkEditService` monaco resolves — our override
   * (FileBulkEditService) once locked in. This is the exact instance monaco's
   * drop/paste-to-link controller calls with `apply(edit, { editor })`, so the
   * E2E probe can exercise the real drop execution path (snippet insert +
   * placeholder selection) end to end. Resolves after monaco has initialized.
   */
  async getBulkEditService(): Promise<{
    apply(
      edit: unknown,
      opts?: { editor?: monaco.editor.ICodeEditor },
    ): Promise<{ isApplied: boolean }>
  }> {
    await loadMonaco()
    const [{ StandaloneServices }, { IBulkEditService }] = await Promise.all([
      import('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'),
      import('monaco-editor/esm/vs/editor/browser/services/bulkEditService.js'),
    ])
    return StandaloneServices.get<{
      apply(
        edit: unknown,
        opts?: { editor?: monaco.editor.ICodeEditor },
      ): Promise<{ isApplied: boolean }>
    }>(IBulkEditService)
  },

  /**
   * Resolve monaco's standalone ICommandService so the workbench can invoke
   * monaco-internal commands that have no public `monaco.*` API — notably the
   * references-peek `openReference` (PeekNavigationContribution drives keyboard
   * Enter through it). Resolves after monaco has initialized.
   */
  async getCommandService(): Promise<{
    executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T>
  }> {
    await loadMonaco()
    const [{ StandaloneServices }, { ICommandService }] = await Promise.all([
      import('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'),
      import('monaco-editor/esm/vs/platform/commands/common/commands.js'),
    ])
    return StandaloneServices.get<{
      executeCommand<T = unknown>(id: string, ...args: unknown[]): Promise<T>
    }>(ICommandService)
  },

  /**
   * Resolve monaco's internal `ILanguageFeaturesService`. Needed for the
   * `documentPasteEditProvider` / `documentDropEditProvider` registries (the
   * markdown paste-to-link and drop-to-link enhancements have no public
   * `monaco.languages.*` API), and read by the E2E probe to exercise link /
   * hover / completion / reference providers through the same registries
   * Monaco's own features use. Resolves after monaco has initialized.
   */
  async getLanguageFeaturesService(): Promise<MonacoLanguageFeaturesService> {
    await loadMonaco()
    const [{ StandaloneServices }, { ILanguageFeaturesService }] = await Promise.all([
      import('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'),
      import('monaco-editor/esm/vs/editor/common/services/languageFeatures.js'),
    ])
    return StandaloneServices.get<MonacoLanguageFeaturesService>(ILanguageFeaturesService)
  },

  /**
   * Resolve monaco's standalone IListService. We reach `lastFocusedList` to
   * mirror keyboard focus onto the selection inside the references peek so arrow
   * keys preview the focused reference (PeekNavigationContribution); standalone
   * monaco lacks the workbench list keybindings that normally do this. Resolves
   * after monaco has initialized.
   */
  async getListService(): Promise<MonacoListService> {
    await loadMonaco()
    const [{ StandaloneServices }, { IListService }] = await Promise.all([
      import('monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'),
      import('monaco-editor/esm/vs/platform/list/browser/listService.js'),
    ])
    return StandaloneServices.get<MonacoListService>(IListService)
  },
}

export function setMonacoLoaderLogger(logger: ILogger): void {
  _logger = logger
}
