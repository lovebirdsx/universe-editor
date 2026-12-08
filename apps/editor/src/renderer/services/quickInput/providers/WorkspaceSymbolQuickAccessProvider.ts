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
  type EditorInput,
} from '@universe-editor/platform'
import { FileEditorInput } from '../../editor/FileEditorInput.js'
import { openInLockAwareGroup } from '../../editor/openInLockAwareGroup.js'
import { FileEditorRegistry } from '../../editor/FileEditorRegistry.js'
import { revealSelectionInInput } from '../../editor/revealEditorPosition.js'
import { canCloneEditorInputForSplit } from '../../editor/cloneEditorInput.js'
import { ensureSideGroup } from '../../editor/openToSide.js'
import { IWindowFocusService } from '../../windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../windows/auxiliaryEditorWindowService.js'
import { resolveOpenTarget, type OpenTarget } from '../../editor/openTarget.js'
import { ILanguageFeaturesService } from '../../languageFeatures/LanguageFeaturesService.js'
import {
  workspaceSymbolsToEntries,
  type WorkspaceSymbolEntry,
} from '../../languageFeatures/typescript/lspMonacoConvert.js'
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
  /** Workspace-relative path shown as the item description. */
  readonly description: string
}

function tsEntryToUnified(
  entry: WorkspaceSymbolEntry,
  root: URI | undefined,
  uriIdentity: IUriIdentityService,
): UnifiedWorkspaceSymbol {
  const uri = URI.parse(entry.uri.toString())
  return {
    name: entry.name,
    // workspaceSymbolsToEntries already maps kind to Monaco 0-based.
    iconKind: entry.kind,
    uri,
    lineNumber: entry.range.startLineNumber,
    column: entry.range.startColumn,
    description: relativePath(root, uri, uriIdentity),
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

    const render = (entries: readonly WorkspaceSymbolEntry[], query: string): void => {
      byId.clear()
      const merged = entries.map((e) => tsEntryToUnified(e, root, this._uriIdentity))
      // Fuzzy-score against the name and re-sort by relevance (each server's own
      // ranking mixes poorly across providers), reusing the matched ranges as
      // highlights. Mirrors VSCode's symbols quick access.
      const ranked = merged
        .map((symbol) => {
          const res = fuzzyScore(symbol.name, query)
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
      render(cached, '')
    }

    const refresh = (): void => {
      if (disposed || !monacoNs) return
      const ns = monacoNs
      const query = currentValue.trim()
      cancelInFlight()
      if (!query) {
        showCachedResults()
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
          `workspace symbol query "${query}" → ${flat.length} results in ${Date.now() - startedAt}ms`,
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
        render(flat, query)
      }
      if (outstanding === 0) {
        finishQuery([])
        render([], query)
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
              `${WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS}ms for "${query}"; dropping its results`,
          )
          perProvider.cancel()
          finish([])
        }, WORKSPACE_SYMBOL_PROVIDER_TIMEOUT_MS)
        providerTimers.push(timer)
        void p
          .provideWorkspaceSymbols(query, perProvider.token)
          .then((symbols) => finish(workspaceSymbolsToEntries(symbols, ns)))
          .catch(() => finish([]))
      })
    }

    const scheduleRefresh = (): void => {
      if (disposed) return
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(refresh, WORKSPACE_SYMBOL_DEBOUNCE_MS)
    }

    const openSymbol = async (
      symbol: UnifiedWorkspaceSymbol,
      target: OpenTarget,
    ): Promise<void> => {
      const uri = symbol.uri
      const revealSymbol = (input: EditorInput): void => {
        void revealSelectionInInput(input, {
          startLineNumber: symbol.lineNumber,
          startColumn: symbol.column,
        })
      }
      if (target === 'newWindow') {
        const opened = await this._openSymbolInNewWindow(uri)
        if (opened) {
          revealSymbol(opened)
          return
        }
        // Fall back to the in-window open when the auxiliary window failed.
      }
      if (target === 'side') {
        const side = ensureSideGroup(this._groups)
        const existing = side.editors.find(
          (editor): editor is FileEditorInput =>
            editor instanceof FileEditorInput && this._uriIdentity.isEqual(editor.resource, uri),
        )
        if (existing) {
          side.setActive(existing)
          this._windowFocus.focusGroup(side)
          revealSymbol(existing)
          return
        }
        const input = this._instantiation.createInstance(FileEditorInput, uri)
        // ensureSideGroup activated the side group; the lock-aware helper keeps
        // a locked group from swallowing the open. When routed elsewhere it may
        // dedupe to a tab that already owns this file and dispose `input`.
        const opened = openInLockAwareGroup(this._groups, input, {
          activate: true,
          pinned: true,
        })
        revealSymbol(opened)
        return
      }
      let input: FileEditorInput | undefined
      for (const group of this._groups.groups) {
        for (const editor of group.editors) {
          if (
            editor instanceof FileEditorInput &&
            this._uriIdentity.isEqual(editor.resource, uri)
          ) {
            this._groups.activateGroup(group)
            group.setActive(editor)
            this._windowFocus.focusGroup(group)
            input = editor
            break
          }
        }
        if (input) break
      }
      if (!input) {
        input = this._instantiation.createInstance(FileEditorInput, uri)
        openInLockAwareGroup(this._groups, input, { activate: true, pinned: true })
      }
      revealSymbol(input)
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
        if (symbol) void openSymbol(symbol, target)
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

  /** Open the symbol's file in an auxiliary editor window. Reuses the open tab's
   *  input as a copy when it can be cloned; otherwise opens a fresh input.
   *  Returns undefined when the window could not take the editor. */
  private async _openSymbolInNewWindow(uri: URI): Promise<EditorInput | undefined> {
    for (const group of this._groups.groups) {
      for (const editor of group.editors) {
        if (editor instanceof FileEditorInput && this._uriIdentity.isEqual(editor.resource, uri)) {
          try {
            const result = await this._auxWindows.openEditorInNewWindow(editor, {
              mode: canCloneEditorInputForSplit(editor) ? 'copy' : 'move',
              source: group,
              preferOtherDisplayMaximized: true,
              reuseExisting: true,
            })
            if (result.ok) return result.editor
          } catch {
            // fall through to the caller's in-window fallback
          }
          return undefined
        }
      }
    }
    const input = this._instantiation.createInstance(FileEditorInput, uri)
    try {
      const result = await this._auxWindows.openEditorInNewWindow(input, {
        mode: 'open',
        pinned: true,
        preferOtherDisplayMaximized: true,
        reuseExisting: true,
      })
      if (result.ok) return result.editor
    } catch {
      // fall through to cleanup + caller fallback
    }
    if (!input.isDisposed) input.dispose()
    return undefined
  }
}
