/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Generic Monaco-provider factories whose bodies are serviced by a plugin in the
 *  extension host, addressed by a host-allocated `handle`. Each provider call is
 *  `monacoPositionToLsp` → `extHostLanguages.$provideXxx(handle, …)` → `xxxToMonaco`.
 *  LSP types cross the wire verbatim; all conversion lives in lspMonacoConvert.ts.
 *  MainThreadLanguages picks the right factory per LanguageProviderType.
 *--------------------------------------------------------------------------------------------*/

import type { IExtHostLanguages, ISemanticTokensLegend } from '@universe-editor/extensions-common'
import { setParentOfDisposable } from '@universe-editor/platform'
import type { DisposableStore, Event } from '@universe-editor/platform'
import { isDiffModelScheme } from '../../workbench/editor/diffModelUri.js'
import { MonacoLoader, type monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { DiffEditorRegistry } from '../editor/DiffEditorRegistry.js'
import { DocumentMirrorTracking } from '../extensions/DocumentMirrorTracking.js'
import { PendingDocumentSync } from '../extensions/PendingDocumentSync.js'
import { isFileSystemScheme } from '../files/fileSystemScheme.js'
import type { IWorkspaceSymbolProvider } from './LanguageFeaturesService.js'
import {
  applyResolvedCompletion,
  codeActionsToMonaco,
  codeLensesToMonaco,
  completionListToMonaco,
  definitionToMonaco,
  documentHighlightsToMonaco,
  documentLinksToMonaco,
  documentSymbolsToMonaco,
  foldingRangesToMonaco,
  hoverToMonaco,
  inlayHintsToMonaco,
  locationsToMonaco,
  monacoPositionToLsp,
  monacoRangeToLsp,
  resolvedCodeLensToMonaco,
  resolvedDocumentLinkToMonaco,
  resolvedInlayHintToMonaco,
  selectionRangesToMonaco,
  semanticTokensToMonaco,
  signatureHelpToMonaco,
  textEditsToMonaco,
  workspaceEditToMonaco,
  type MonacoCodeLens,
  type MonacoCompletionItem,
  type MonacoDocumentLink,
  type MonacoInlayHint,
} from './typescript/lspMonacoConvert.js'

async function querySymbolLocations<T, R>(
  model: monaco.editor.ITextModel,
  token: monaco.CancellationToken,
  extHost: IExtHostLanguages,
  query: () => Promise<T>,
  convert: (result: T, monacoNs: typeof monaco) => R,
): Promise<R | []> {
  const scheme = model.uri.scheme
  if (token.isCancellationRequested || model.isDisposed() || isDiffModelScheme(scheme)) return []
  const version = model.getVersionId()
  const language = model.getLanguageId()
  const mirror = isFileSystemScheme(scheme)
    ? DocumentMirrorTracking.prepareQuery(model, version, extHost)
    : undefined
  if (mirror === null) return []
  // A live Diff pane must have a mirror; on-demand previews can still use the host's fallback.
  if (
    mirror === undefined &&
    isFileSystemScheme(scheme) &&
    DiffEditorRegistry.hasModifiedModel(model)
  )
    return []

  if (mirror?.sync) {
    let listener: monaco.IDisposable | undefined
    try {
      // Stop waiting on cancellation, not the shared open/change in flight.
      await Promise.race([
        mirror.sync,
        new Promise<void>((resolve) => {
          listener = token.onCancellationRequested(() => resolve())
        }),
      ])
    } catch {
      return []
    } finally {
      listener?.dispose()
    }
  }

  const isCurrent = () =>
    !token.isCancellationRequested &&
    !model.isDisposed() &&
    model.getVersionId() === version &&
    model.getLanguageId() === language &&
    (mirror?.isCurrent() ?? true)

  if (!isCurrent()) return []
  try {
    const result = await query()
    return isCurrent() ? convert(result, MonacoLoader.get()) : []
  } catch (error) {
    if (!isCurrent()) return []
    throw error
  }
}

export function createDefinitionProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.DefinitionProvider {
  return {
    provideDefinition: (model, position, token) =>
      querySymbolLocations(
        model,
        token,
        extHost,
        () => extHost.$provideDefinition(handle, model.uri, monacoPositionToLsp(position)),
        definitionToMonaco,
      ),
  }
}

export function createImplementationProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.ImplementationProvider {
  return {
    provideImplementation: (model, position, token) =>
      querySymbolLocations(
        model,
        token,
        extHost,
        () => extHost.$provideImplementation(handle, model.uri, monacoPositionToLsp(position)),
        definitionToMonaco,
      ),
  }
}

export function createTypeDefinitionProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.TypeDefinitionProvider {
  return {
    provideTypeDefinition: (model, position, token) =>
      querySymbolLocations(
        model,
        token,
        extHost,
        () => extHost.$provideTypeDefinition(handle, model.uri, monacoPositionToLsp(position)),
        definitionToMonaco,
      ),
  }
}

export function createReferenceProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.ReferenceProvider {
  return {
    provideReferences: (model, position, context, token) =>
      querySymbolLocations(
        model,
        token,
        extHost,
        () =>
          extHost.$provideReferences(handle, model.uri, monacoPositionToLsp(position), {
            includeDeclaration: context.includeDeclaration,
          }),
        locationsToMonaco,
      ),
  }
}

export function createHoverProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.HoverProvider {
  return {
    provideHover: async (model, position) =>
      hoverToMonaco(
        await extHost.$provideHover(handle, model.uri, monacoPositionToLsp(position)),
      ) ?? undefined,
  }
}

export function createCompletionProxy(
  handle: number,
  extHost: IExtHostLanguages,
  triggerCharacters: readonly string[],
): monaco.languages.CompletionItemProvider {
  return {
    triggerCharacters: [...triggerCharacters],
    provideCompletionItems: async (model, position, context) => {
      const monacoNs = MonacoLoader.get()
      // Completion fires immediately on a trigger char, ahead of the debounced
      // document sync; flush the just-typed text to the host first or the
      // language service parses a stale line (e.g. no `#` yet → no headers).
      await PendingDocumentSync.flush(model.uri.toString())
      const word = model.getWordUntilPosition(position)
      const defaultRange: monaco.IRange = {
        startLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endLineNumber: position.lineNumber,
        endColumn: word.endColumn,
      }
      const result = await extHost.$provideCompletion(
        handle,
        model.uri,
        monacoPositionToLsp(position),
        {
          // Monaco CompletionTriggerKind (0-based) → LSP (1-based).
          triggerKind: (context.triggerKind + 1) as 1 | 2 | 3,
          ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
        },
      )
      return completionListToMonaco(result, defaultRange, monacoNs)
    },
    resolveCompletionItem: async (item) => {
      const monacoItem = item as MonacoCompletionItem
      if (!monacoItem._lspItem) return item
      const resolved = await extHost.$resolveCompletionItem(handle, monacoItem._lspItem)
      return applyResolvedCompletion(monacoItem, resolved)
    },
  }
}

export function createSignatureHelpProxy(
  handle: number,
  extHost: IExtHostLanguages,
  triggerCharacters: readonly string[],
  retriggerCharacters: readonly string[],
): monaco.languages.SignatureHelpProvider {
  return {
    signatureHelpTriggerCharacters: [...triggerCharacters],
    signatureHelpRetriggerCharacters: [...retriggerCharacters],
    provideSignatureHelp: async (model, position, _token, context) =>
      signatureHelpToMonaco(
        await extHost.$provideSignatureHelp(handle, model.uri, monacoPositionToLsp(position), {
          // Monaco and LSP SignatureHelpTriggerKind share the same 1/2/3 values.
          triggerKind: context.triggerKind as 1 | 2 | 3,
          ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
          isRetrigger: context.isRetrigger,
        }),
      ),
  }
}

const PULL_CACHE_MAX_URIS = 8

/** 同实例、同版本的消费者共享符号/lens 请求，避免重复解码大帧；空结果和失败不缓存。 */
function createVersionedPullCache<T>(isEmpty: (value: T) => boolean) {
  // 预览切走后模型可能释放，重建又从版本 1 开始；同 URI 还须校验实例身份。
  const cache = new Map<string, { modelId: string; versionId: number; promise: Promise<T> }>()
  const pull = (model: monaco.editor.ITextModel, run: () => Promise<T>): Promise<T> => {
    const key = model.uri.toString()
    const modelId = model.id
    const versionId = model.getVersionId()
    const hit = cache.get(key)
    if (hit && hit.modelId === modelId && hit.versionId === versionId) {
      cache.delete(key)
      cache.set(key, hit)
      return hit.promise
    }
    const promise = run()
    cache.delete(key)
    cache.set(key, { modelId, versionId, promise })
    promise.then(
      (value) => {
        if (isEmpty(value) && cache.get(key)?.promise === promise) cache.delete(key)
      },
      () => {
        if (cache.get(key)?.promise === promise) cache.delete(key)
      },
    )
    if (cache.size > PULL_CACHE_MAX_URIS) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    return promise
  }
  return { pull, clear: () => cache.clear() }
}

export function createDocumentSymbolProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.DocumentSymbolProvider {
  const cache = createVersionedPullCache<monaco.languages.DocumentSymbol[]>((v) => v.length === 0)
  return {
    provideDocumentSymbols: (model) =>
      cache.pull(model, async () => {
        // Symbols are pulled automatically (outline / breadcrumbs / sticky scroll), so
        // this runs in lockstep with the document mirror's own 200ms debounce — and on
        // the isolated-preview path (the preview acquired the source model itself) the
        // tracker subscribes to onDidChangeContent BEFORE DocumentSyncContribution, so
        // the pull leaves first and an LS with a URI-keyed cache of the old text answers
        // with the stale tree. That non-empty tree then gets cached under the NEW model
        // version and is republished forever. Flush first, like completion and code
        // action; and do NOT catch: a swallowed failure returns symbols for the stale
        // mirror, which caches exactly the same way.
        await PendingDocumentSync.flush(model.uri.toString())
        return documentSymbolsToMonaco(await extHost.$provideDocumentSymbols(handle, model.uri))
      }),
  }
}

export function createRenameProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.RenameProvider {
  return {
    provideRenameEdits: async (model, position, newName) =>
      workspaceEditToMonaco(
        await extHost.$provideRenameEdits(
          handle,
          model.uri,
          monacoPositionToLsp(position),
          newName,
        ),
        MonacoLoader.get(),
      ),
  }
}

export function createWorkspaceSymbolProxy(
  handle: number,
  extHost: IExtHostLanguages,
): IWorkspaceSymbolProvider {
  return {
    provideWorkspaceSymbols: (query, token) => {
      // The RPC layer can't carry a CancellationToken, so cancellation rides a
      // side channel: the host cancels the in-flight query for this handle.
      const sub = token.onCancellationRequested(() => {
        extHost.$cancelWorkspaceSymbols(handle)
      })
      return extHost.$provideWorkspaceSymbols(handle, query).finally(() => sub.dispose())
    },
  }
}

export function createFoldingRangeProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.FoldingRangeProvider {
  return {
    provideFoldingRanges: async (model) =>
      foldingRangesToMonaco(
        await extHost.$provideFoldingRanges(handle, model.uri),
        MonacoLoader.get(),
      ),
  }
}

export function createDocumentLinkProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.LinkProvider {
  return {
    provideLinks: async (model) =>
      documentLinksToMonaco(
        await extHost.$provideDocumentLinks(handle, model.uri),
        MonacoLoader.get(),
      ),
    resolveLink: async (link) => {
      const monacoLink = link as MonacoDocumentLink
      if (!monacoLink._lspLink) return link
      return resolvedDocumentLinkToMonaco(
        await extHost.$resolveDocumentLink(handle, monacoLink._lspLink),
        link,
        MonacoLoader.get(),
      )
    },
  }
}

export function createDocumentHighlightProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.DocumentHighlightProvider {
  return {
    provideDocumentHighlights: async (model, position) =>
      documentHighlightsToMonaco(
        await extHost.$provideDocumentHighlights(handle, model.uri, monacoPositionToLsp(position)),
      ),
  }
}

export function createSelectionRangeProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.SelectionRangeProvider {
  return {
    provideSelectionRanges: async (model, positions) =>
      selectionRangesToMonaco(
        await extHost.$provideSelectionRanges(
          handle,
          model.uri,
          positions.map(monacoPositionToLsp),
        ),
      ),
  }
}

export function createCodeActionProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.CodeActionProvider {
  return {
    provideCodeActions: async (model, range, context, token) => {
      const version = model.getVersionId()
      const isStale = () =>
        token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version
      if (isStale()) return null
      await PendingDocumentSync.flush(model.uri.toString())
      if (isStale()) return null
      const actions = await extHost.$provideCodeActions(
        handle,
        model.uri,
        monacoRangeToLsp(range),
        {
          ...(context.only ? { only: [context.only] } : {}),
        },
      )
      return isStale() ? null : codeActionsToMonaco(actions, MonacoLoader.get())
    },
  }
}

export function createDocumentFormattingProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.DocumentFormattingEditProvider {
  return {
    provideDocumentFormattingEdits: async (model, options) =>
      textEditsToMonaco(
        await extHost.$provideDocumentFormattingEdits(handle, model.uri, {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
        }),
      ),
  }
}

export function createDocumentRangeFormattingProxy(
  handle: number,
  extHost: IExtHostLanguages,
): monaco.languages.DocumentRangeFormattingEditProvider {
  return {
    provideDocumentRangeFormattingEdits: async (model, range, options) =>
      textEditsToMonaco(
        await extHost.$provideDocumentRangeFormattingEdits(
          handle,
          model.uri,
          monacoRangeToLsp(range),
          { tabSize: options.tabSize, insertSpaces: options.insertSpaces },
        ),
      ),
  }
}

export function createOnTypeFormattingProxy(
  handle: number,
  extHost: IExtHostLanguages,
  triggerCharacters: readonly string[],
): monaco.languages.OnTypeFormattingEditProvider {
  return {
    autoFormatTriggerCharacters: [...triggerCharacters],
    provideOnTypeFormattingEdits: async (model, position, ch, options) =>
      textEditsToMonaco(
        await extHost.$provideOnTypeFormattingEdits(
          handle,
          model.uri,
          monacoPositionToLsp(position),
          ch,
          { tabSize: options.tabSize, insertSpaces: options.insertSpaces },
        ),
      ),
  }
}

export function createDocumentSemanticTokensProxy(
  handle: number,
  extHost: IExtHostLanguages,
  legend: ISemanticTokensLegend,
  onDidChange: Event<void>,
  store: DisposableStore,
): monaco.languages.DocumentSemanticTokensProvider {
  // Monaco's ModelSemanticColoring stores each subscription in a plain array
  // (no DisposableStore parent), so the leak tracker flags every one as an
  // orphan root; anchoring them under the provider store keeps the root chain
  // reachable to a singleton while Monaco still owns the real dispose.
  const parentedOnDidChange: Event<void> = (listener, thisArgs?, disposables?) => {
    const subscription = onDidChange(listener, thisArgs, disposables)
    setParentOfDisposable(subscription, store)
    return subscription
  }
  return {
    // Monaco's DocumentSemanticTokensProvider exposes `onDidChange` (typed
    // `IEvent<void>`); its semantic-tokens controller re-requests the document's
    // tokens on any fire. Same server-driven refresh wiring as CodeLens.
    onDidChange: parentedOnDidChange,
    getLegend: () => ({
      tokenTypes: [...legend.tokenTypes],
      tokenModifiers: [...legend.tokenModifiers],
    }),
    provideDocumentSemanticTokens: async (model) =>
      semanticTokensToMonaco(await extHost.$provideDocumentSemanticTokens(handle, model.uri)),
    // Monaco requires the method; the token stream carries no server-side handle
    // to release (tsserver full-tokens have no lifecycle), so this is a no-op.
    releaseDocumentSemanticTokens: () => undefined,
  }
}

export function createDocumentRangeSemanticTokensProxy(
  handle: number,
  extHost: IExtHostLanguages,
  legend: ISemanticTokensLegend,
): monaco.languages.DocumentRangeSemanticTokensProvider {
  return {
    getLegend: () => ({
      tokenTypes: [...legend.tokenTypes],
      tokenModifiers: [...legend.tokenModifiers],
    }),
    provideDocumentRangeSemanticTokens: async (model, range) =>
      semanticTokensToMonaco(
        await extHost.$provideDocumentRangeSemanticTokens(
          handle,
          model.uri,
          monacoRangeToLsp(range),
        ),
      ),
  }
}

export function createCodeLensProxy(
  handle: number,
  extHost: IExtHostLanguages,
  onDidChange: Event<void>,
  store: DisposableStore,
): monaco.languages.CodeLensProvider {
  // Monaco types onDidChange as IEvent<this> (the listener receives the provider),
  // but its CodeLens controller ignores the argument and just re-requests on any
  // fire, so a value-less Event drives the refresh correctly. Cast through unknown
  // since the two Event shapes don't structurally overlap.
  const onDidChangeCodeLenses = onDidChange as unknown as NonNullable<
    monaco.languages.CodeLensProvider['onDidChange']
  >
  const cache = createVersionedPullCache<monaco.languages.CodeLensList>(
    (v) => v.lenses.length === 0,
  )
  // The host fires onDidChange when lens data (e.g. reference counts) changed
  // without a document edit — the version key alone would serve stale lenses.
  store.add(onDidChange(() => cache.clear()))
  return {
    onDidChange: onDidChangeCodeLenses,
    provideCodeLenses: (model) =>
      cache.pull(model, async () =>
        codeLensesToMonaco(await extHost.$provideCodeLenses(handle, model.uri), MonacoLoader.get()),
      ),
    resolveCodeLens: async (_model, codeLens) => {
      const monacoLens = codeLens as MonacoCodeLens
      if (!monacoLens._lspLens) return codeLens
      return resolvedCodeLensToMonaco(
        await extHost.$resolveCodeLens(handle, monacoLens._lspLens),
        codeLens,
        MonacoLoader.get(),
      )
    },
  }
}

export function createInlayHintsProxy(
  handle: number,
  extHost: IExtHostLanguages,
  onDidChange: Event<void>,
  supportsResolve: boolean,
): monaco.languages.InlayHintsProvider {
  const provider: monaco.languages.InlayHintsProvider = {
    onDidChangeInlayHints: onDidChange,
    provideInlayHints: async (model, range) =>
      inlayHintsToMonaco(
        await extHost.$provideInlayHints(handle, model.uri, monacoRangeToLsp(range)),
        MonacoLoader.get(),
      ),
  }
  // Only attach resolveInlayHint when the extension provider implements it —
  // otherwise Monaco would round-trip every visible hint for nothing.
  if (supportsResolve) {
    provider.resolveInlayHint = async (hint) => {
      const monacoHint = hint as MonacoInlayHint
      if (monacoHint._resolveCacheId === undefined || monacoHint._resolveIndex === undefined) {
        return hint
      }
      return resolvedInlayHintToMonaco(
        await extHost.$resolveInlayHint(
          handle,
          monacoHint._resolveCacheId,
          monacoHint._resolveIndex,
        ),
        hint,
        MonacoLoader.get(),
      )
    }
  }
  return provider
}
