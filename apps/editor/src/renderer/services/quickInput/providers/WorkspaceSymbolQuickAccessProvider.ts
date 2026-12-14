/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Workspace symbol quick access ('#'): aggregates workspace symbols from the
 *  registered language feature providers (TS/JS, markdown, …). Mirrors VSCode's
 *  workbench.action.showAllSymbols behavior:
 *    - no live search on an empty query — a match-all query on a large project
 *      returns tens of thousands of symbols and stalls the server's serialized
 *      request queue; instead the empty query shows the previous search's
 *      cached results (VSCode parity: the first open shows nothing, reopening
 *      after a search shows its results);
 *    - the filter pre-fills with the selection / word under the cursor
 *      (defaultFilterValue), so opening with a caret on a symbol searches it;
 *    - keystrokes debounce, and each new query cancels the in-flight one — the
 *      cancellation rides a token all the way into the language server.
 *--------------------------------------------------------------------------------------------*/

import {
  CancellationTokenSource,
  IEditorGroupsService,
  IInstantiationService,
  ILoggerService,
  IUriIdentityService,
  IWorkspaceService,
  URI,
  localize,
  toDisposable,
  type ILogger,
  type IQuickAccessProvider,
  type IQuickAccessProviderRunOptions,
  type IQuickItemHighlight,
  type IQuickPick,
  type IQuickPickItem,
} from '@universe-editor/platform'
import { FileEditorInput } from '../../editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../editor/FileEditorRegistry.js'
import { openSymbolLocation } from '../../editor/openSymbolLocation.js'
import { IWindowFocusService } from '../../windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../windows/auxiliaryEditorWindowService.js'
import { resolveOpenTarget } from '../../editor/openTarget.js'
import { ILanguageFeaturesService } from '../../languageFeatures/LanguageFeaturesService.js'
import {
  workspaceSymbolsToEntries,
  type WorkspaceSymbolEntry,
} from '../../languageFeatures/typescript/lspMonacoConvert.js'
import {
  entryMatchesContainer,
  entryNameMatchesFullQuery,
  symbolQueryForProviders,
  type ProviderSymbolQuery,
} from '../../languageFeatures/symbolReference.js'
import { symbolIconId } from '../../../workbench/symbols/symbolIcon.js'
import { MonacoLoader } from '../../../workbench/editor/monaco/MonacoLoader.js'
import { fuzzyScore } from '@universe-editor/workbench-ui'

type MonacoNamespace = Awaited<ReturnType<typeof MonacoLoader.ensureInitialized>>

const MAX_RESULTS = 512
const WORKSPACE_SYMBOL_DEBOUNCE_MS = 150
/**
 * Per-provider budget for one query. Workspace-symbol providers are independent
 * and unequal: TS/JS answers from an in-memory tsserver in milliseconds, while a
 * provider that scans the workspace tree can take minutes on a giant depot (or
 * never finish). Without a per-provider deadline one such provider keeps the
 * picker busy forever — the spinner never stops and, before results were merged
 * incrementally, the fast providers' symbols never even rendered.
 */
export const WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS = 5_000
/** A longer selection makes a poor symbol filter (VSCode caps at 1024). */
const MAX_FILTER_LENGTH = 1024

function relativePath(root: URI | undefined, uri: URI, uriIdentity: IUriIdentityService): string {
  // 资源显示走 path 段；file: 用 fsPath 折 Windows 盘符，非 file:（远端）无本机路径。
  const abs = uri.scheme === 'file' ? uri.fsPath : uri.path
  if (!root || root.scheme !== uri.scheme || root.authority !== uri.authority) return abs
  return uriIdentity.relativePathUnder(root.path, uri.path) ?? abs
}

/** A workspace symbol from any language server, normalized for the picker. */
interface UnifiedWorkspaceSymbol {
  readonly name: string
  /** Monaco 0-based SymbolKind, for `symbol-kind-<n>` icon resolution. */
  readonly iconKind: number
  readonly uri: URI
  readonly lineNumber: number
  readonly column: number
  /** `Container · workspace-relative path`, or just the path when uncontained. */
  readonly description: string
}

function tsEntryToUnified(
  entry: WorkspaceSymbolEntry,
  root: URI | undefined,
  uriIdentity: IUriIdentityService,
): UnifiedWorkspaceSymbol {
  const uri = URI.parse(entry.uri.toString())
  const path = relativePath(root, uri, uriIdentity)
  return {
    name: entry.name,
    // workspaceSymbolsToEntries already maps kind to Monaco 0-based.
    iconKind: entry.kind,
    uri,
    lineNumber: entry.range.startLineNumber,
    column: entry.range.startColumn,
    description: entry.containerName ? `${entry.containerName} · ${path}` : path,
  }
}

/**
 * Results of the last settled query, reused for the empty query (VSCode
 * parity). Module-scoped because the controller instantiates the provider
 * per open, and the reuse must span picker sessions.
 */
let lastResults: { root: URI; entries: readonly WorkspaceSymbolEntry[] } | undefined

export function _resetLastResultsForTests(): void {
  lastResults = undefined
}

export class WorkspaceSymbolQuickAccessProvider implements IQuickAccessProvider {
  private readonly _logger: ILogger

  constructor(
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IEditorGroupsService private readonly _groups: IEditorGroupsService,
    @IInstantiationService private readonly _instantiation: IInstantiationService,
    @ILanguageFeaturesService private readonly _langFeatures: ILanguageFeaturesService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IWindowFocusService private readonly _windowFocus: IWindowFocusService,
    @IAuxiliaryEditorWindowService
    private readonly _auxWindows: IAuxiliaryEditorWindowService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    this._logger = loggerService.createLogger({
      id: 'workspaceSymbolQuickAccess',
      name: 'Workspace Symbol Quick Access',
    })
  }

  /**
   * Prefill the filter with the selection / word under the cursor (VSCode's
   * getSelectionSearchString): opening the picker on a symbol searches it
   * immediately instead of presenting an empty list.
   */
  get defaultFilterValue(): string | undefined {
    const input = this._groups.activeGroup?.activeEditor
    if (!(input instanceof FileEditorInput)) return undefined
    const editor = FileEditorRegistry.get(input)
    const model = editor?.getModel()
    const selection = editor?.getSelection()
    if (!editor || !model || !selection) return undefined
    if (!selection.isEmpty()) {
      if (selection.startLineNumber !== selection.endLineNumber) return undefined
      const text = model.getValueInRange(selection)
      return text.length <= MAX_FILTER_LENGTH ? text : undefined
    }
    return model.getWordAtPosition(selection.getPosition())?.word
  }

  provide(picker: IQuickPick<IQuickPickItem>, options: IQuickAccessProviderRunOptions): void {
    const { disposables, token, prefix } = options
    picker.filterExternally = true
    picker.placeholder = localize(
      'quickInput.showAllSymbols.placeholder',
      'Go to Symbol in Workspace…',
    )

    const root = this._workspace.current?.folder
    /** Pick id → symbol, so onDidAccept can recover the target location. */
    const byId = new Map<string, UnifiedWorkspaceSymbol>()
    let currentValue = picker.value.slice(prefix.length)
    let seq = 0
    let debounce: ReturnType<typeof setTimeout> | undefined
    /** The in-flight query; cancelled by the next keystroke / empty query / hide. */
    let queryCts: CancellationTokenSource | undefined
    /** Per-provider deadline timers of the in-flight query, cleared with it. */
    const providerTimers: ReturnType<typeof setTimeout>[] = []

    const render = (
      entries: readonly WorkspaceSymbolEntry[],
      request: ProviderSymbolQuery,
    ): void => {
      byId.clear()
      // Providers are queried by the last segment only (tsserver's navto returns
      // nothing for a dotted query), so re-apply the qualifier here.
      const scoped =
        request.container.length === 0
          ? entries
          : entries.filter(
              (e) =>
                entryMatchesContainer(e, request.container) ||
                entryNameMatchesFullQuery(e, request.full),
            )
      const merged = scoped.map((e) => tsEntryToUnified(e, root, this._uriIdentity))
      // Fuzzy-score against the name and re-sort by relevance (each server's own
      // ranking mixes poorly across providers), reusing the matched ranges as
      // highlights. Mirrors VSCode's symbols quick access.
      const ranked = merged
        .map((symbol) => {
          const res = fuzzyScore(symbol.name, request.filterText)
          return res ? { symbol, score: res.score, matches: res.matches } : undefined
        })
        .filter(
          (
            x,
          ): x is {
            symbol: UnifiedWorkspaceSymbol
            score: number
            matches: readonly IQuickItemHighlight[]
          } => x !== undefined,
        )
        .sort((a, b) => b.score - a.score)
      picker.items = ranked.slice(0, MAX_RESULTS).map((entry, i) => {
        const id = String(i)
        byId.set(id, entry.symbol)
        const languageId = entry.symbol.uri.path.endsWith('.md') ? 'markdown' : undefined
        return {
          id,
          label: entry.symbol.name,
          iconId: symbolIconId(entry.symbol.iconKind, languageId),
          description: entry.symbol.description,
          highlights: { label: entry.matches },
        }
      })
    }

    // Workspace symbols come from whatever providers the language plugins have
    // registered; each activates lazily on opening a file of its language.
    let wsProviders: ReturnType<ILanguageFeaturesService['getWorkspaceSymbolProviders']> = []
    let monacoNs: MonacoNamespace | undefined
    let disposed = false

    const cancelInFlight = (): void => {
      for (const timer of providerTimers) clearTimeout(timer)
      providerTimers.length = 0
      queryCts?.cancel()
      queryCts?.dispose()
      queryCts = undefined
    }

    // No live match-all on an empty query (VSCode parity): show the previous
    // search's cached results for this workspace instead — the first open
    // (nothing cached) renders an empty list.
    const showCachedResults = (): void => {
      seq++
      picker.busy = false
      const cached =
        lastResults && root && this._uriIdentity.isEqual(lastResults.root, root)
          ? lastResults.entries
          : []
      render(cached, symbolQueryForProviders(''))
    }

    const refresh = (): void => {
      if (disposed || !monacoNs) return
      const ns = monacoNs
      const rawQuery = currentValue.trim()
      cancelInFlight()
      if (!rawQuery) {
        showCachedResults()
        return
      }
      const request = symbolQueryForProviders(rawQuery)
      // A trailing separator (`Foo.`) has no name segment to search for. Keep the
      // list empty rather than send an empty query, which tsserver treats as
      // match-all; the next typed character starts a real query.
      if (request.query === '') {
        seq++
        picker.busy = false
        render([], request)
        return
      }
      const mySeq = ++seq
      const startedAt = Date.now()
      picker.busy = true
      const source = (queryCts = new CancellationTokenSource(token))
      const isStale = (): boolean =>
        source.token.isCancellationRequested || mySeq !== seq || disposed
      // Merge per-provider: each provider renders as soon as IT answers, so a slow
      // one can no longer hide the fast ones' symbols. Providers are also given a
      // deadline each — on expiry the provider is cancelled and treated as empty,
      // otherwise a provider that never settles pins the spinner up forever.
      const collected: WorkspaceSymbolEntry[][] = wsProviders.map(() => [])
      let outstanding = wsProviders.length
      /** All providers answered (or timed out): stop the spinner, cache, release. */
      const finishQuery = (flat: readonly WorkspaceSymbolEntry[]): void => {
        picker.busy = false
        this._logger.debug(
          `workspace symbol query "${rawQuery}" → ${request.query} → ${flat.length} results in ${Date.now() - startedAt}ms`,
        )
        // Cache the raw results so a later empty query can reuse them.
        if (root) lastResults = { root, entries: [...flat] }
        // Release the parent-token subscription now rather than waiting for the
        // next keystroke / teardown (a short-lived session could otherwise
        // outlive its last query's subscription).
        if (queryCts === source) queryCts = undefined
        source.dispose()
      }
      const settleOne = (index: number, entries: readonly WorkspaceSymbolEntry[]): void => {
        if (isStale()) return
        collected[index] = [...entries]
        outstanding--
        const flat = collected.flat()
        if (outstanding === 0) finishQuery(flat)
        render(flat, request)
      }
      if (outstanding === 0) {
        finishQuery([])
        render([], request)
        return
      }
      wsProviders.forEach((p, index) => {
        // Per-provider deadline: cancelling on expiry stops the provider's own
        // work (the token rides all the way into the language server) instead of
        // just abandoning a promise that keeps running in the extension host.
        const perProvider = new CancellationTokenSource(source.token)
        let done = false
        // `finish` reads `timer` and the deadline callback calls `finish`; the cycle
        // is fine because neither runs before this synchronous block completes.
        const finish = (entries: readonly WorkspaceSymbolEntry[]): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          perProvider.dispose()
          settleOne(index, entries)
        }
        const timer = setTimeout(() => {
          if (done || isStale()) return
          this._logger.warn(
            `workspace symbol provider #${index} exceeded ` +
              `${WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS}ms for "${request.query}"; dropping its results`,
          )
          perProvider.cancel()
          finish([])
        }, WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS)
        providerTimers.push(timer)
        void p
          .provideWorkspaceSymbols(request.query, perProvider.token)
          .then((symbols) => finish(workspaceSymbolsToEntries(symbols, ns)))
          .catch(() => finish([]))
      })
    }

    const scheduleRefresh = (): void => {
      if (disposed) return
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(refresh, WORKSPACE_SYMBOL_DEBOUNCE_MS)
    }

    disposables.add(
      picker.onDidChangeValue((value) => {
        if (disposed) return
        currentValue = value.slice(prefix.length)
        scheduleRefresh()
      }),
    )
    disposables.add(
      picker.onDidAccept((items) => {
        const symbol = items[0] ? byId.get(items[0].id) : undefined
        const target = resolveOpenTarget(picker.keyMods)
        picker.hide()
        if (symbol) {
          void openSymbolLocation(
            {
              groups: this._groups,
              instantiation: this._instantiation,
              uriIdentity: this._uriIdentity,
              windowFocus: this._windowFocus,
              auxWindows: this._auxWindows,
            },
            { uri: symbol.uri, lineNumber: symbol.lineNumber, column: symbol.column },
            target,
          )
        }
      }),
    )
    disposables.add(
      toDisposable(() => {
        disposed = true
        seq++
        cancelInFlight()
        if (debounce) clearTimeout(debounce)
      }),
    )

    void MonacoLoader.ensureInitialized().then((ns) => {
      if (disposed || token.isCancellationRequested) return
      monacoNs = ns
      wsProviders = this._langFeatures.getWorkspaceSymbolProviders()
      // Programmatic value writes don't fire onDidChangeValue, so the '#' prefix
      // prefill (controller-side) never reaches the listener above — re-read the
      // live value now that an initial query can actually run.
      currentValue = picker.value.slice(prefix.length)
      // No match-all on open: a prefilled filter (defaultFilterValue) kicks off
      // an initial query; an empty input reuses the previous search's results.
      if (currentValue.trim()) scheduleRefresh()
      else showCachedResults()
    })
  }
}
