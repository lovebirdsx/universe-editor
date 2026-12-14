/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Data sources behind the `#`-context popover. Each provider normalizes one
 *  PromptContextRefKind into ContextSuggestionItem[]; the popover owns keystroke
 *  debounce, grouping and rendering — these are headless query() calls.
 *--------------------------------------------------------------------------------------------*/

import type {
  IChatContextItemDto,
  ISourceControlResourceStateDto,
} from '@universe-editor/extensions-common'
import {
  CancellationToken,
  IEditorGroupsService,
  IUriIdentityService,
  IWorkspaceService,
  REMOTE_SCHEME,
  URI,
  fsPathToWorkspaceUri,
  localize,
} from '@universe-editor/platform'
import { fuzzyScore } from '@universe-editor/workbench-ui'
import type { SupportedLocale } from '../../../shared/i18n/availableLocales.js'
import { IDocsService } from '../../../shared/ipc/docsService.js'
import { FileEditorInput } from '../editor/FileEditorInput.js'
import { resolveDocsLocale } from '../editor/docRegistry.js'
import { MonacoLoader } from '../../workbench/editor/monaco/MonacoLoader.js'
import { symbolIconId } from '../../workbench/symbols/symbolIcon.js'
import { IScmService } from '../extensions/ScmService.js'
import { IChatContextService } from '../extensions/ChatContextService.js'
import { ILanguageFeaturesService } from '../languageFeatures/LanguageFeaturesService.js'
import {
  workspaceSymbolsToEntries,
  type WorkspaceSymbolEntry,
} from '../languageFeatures/typescript/lspMonacoConvert.js'
import {
  entryMatchesContainer,
  entryNameMatchesFullQuery,
  symbolQueryForProviders,
  type ProviderSymbolQuery,
} from '../languageFeatures/symbolReference.js'
import { resourceIconId } from '../quickInput/quickPickResourceIcon.js'
import { badgeLetter } from '../scm/ScmDecorationsService.js'
import type { PromptContextRefKind } from './promptContextRef.js'

export interface ContextSuggestionItem {
  readonly kind: PromptContextRefKind
  readonly label: string
  readonly uri: string
  readonly description: string
  readonly iconId: string
  readonly meta?: {
    readonly line?: number
    readonly column?: number
    readonly symbolKind?: number
    readonly scmStatus?: string
    /** `docs`: native fs path of the locale directory, forwarded to the agent. */
    readonly dirPath?: string
    /** `chatContext`: which extension provider to resolve this entry against. */
    readonly chatContextHandle?: number
  }
}

const MAX_RESULTS = 50

// Only surface symbols worth navigating to — the container-level declarations a
// user references with `#`. Local variables/constants/fields/properties/enum
// members and other fine-grained kinds are dropped as noise, matching VSCode
// Copilot's `#` symbol picker. Values are Monaco 0-based SymbolKind (see
// symbolIcon.ts): Module/Namespace/Package/Class/Method/Constructor/Enum/
// Interface/Function/Struct/Event.
const NAVIGABLE_SYMBOL_KINDS = new Set<number>([1, 2, 3, 4, 5, 8, 9, 10, 11, 22, 23])
// Markdown headings ride in as SymbolKind.String (14) with a markdown uri.
const STRING_SYMBOL_KIND = 14
// Headings longer than this are skipped — a long prose heading is a poor pill
// and clutters the list (VSCode omits them too).
const MAX_MARKDOWN_HEADING_LENGTH = 60

function isMarkdownUri(uri: URI): boolean {
  return uri.path.endsWith('.md')
}

/** Whether a workspace symbol is worth offering as a `#` reference. */
function isNavigableSymbol(entry: WorkspaceSymbolEntry): boolean {
  const uri = URI.parse(entry.uri.toString())
  if (entry.kind === STRING_SYMBOL_KIND && isMarkdownUri(uri)) {
    return entry.name.length <= MAX_MARKDOWN_HEADING_LENGTH
  }
  return NAVIGABLE_SYMBOL_KINDS.has(entry.kind)
}

function relativePath(root: URI | undefined, uri: URI, uriIdentity: IUriIdentityService): string {
  // 资源显示走 path 段；file: 用 fsPath 折 Windows 盘符，非 file:（远端）无本机路径。
  const abs = uri.scheme === 'file' ? uri.fsPath : uri.path
  if (!root || root.scheme !== uri.scheme || root.authority !== uri.authority) return abs
  return uriIdentity.relativePathUnder(root.path, uri.path) ?? abs
}

function toItem(
  entry: WorkspaceSymbolEntry,
  root: URI | undefined,
  uriIdentity: IUriIdentityService,
): ContextSuggestionItem {
  const uri = URI.parse(entry.uri.toString())
  const line = entry.range.startLineNumber
  const column = entry.range.startColumn
  const languageId = uri.path.endsWith('.md') ? 'markdown' : undefined
  const path = `${relativePath(root, uri, uriIdentity)}:${line}`
  return {
    kind: 'symbol',
    label: entry.name,
    uri: uri.toString(),
    description: entry.containerName ? `${entry.containerName} · ${path}` : path,
    iconId: symbolIconId(entry.kind, languageId),
    meta: { line, column, symbolKind: entry.kind },
  }
}

/**
 * Workspace symbol source for the `#` panel's "符号" group. Fuzzy ranking
 * mirrors the quick access provider, minus the quick-pick UI: callers own
 * keystroke debounce. Empty queries are a no-op (same rule as the quick
 * access: a match-all navto saturates the language server on large projects).
 */
export class WorkspaceSymbolContextProvider {
  constructor(
    @ILanguageFeaturesService private readonly _langFeatures: ILanguageFeaturesService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
  ) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    const root = this._workspace.current?.folder
    const trimmed = query.trim()
    if (!trimmed) return []
    const request = symbolQueryForProviders(trimmed)
    // Trailing separator (`Foo.`): nothing to search yet. An empty provider query
    // is match-all on tsserver, so do not send it.
    if (request.query === '') return []
    const flat = await this._fetchEntries(request.query)
    return this._rank(flat, request, root)
  }

  private async _fetchEntries(query: string): Promise<readonly WorkspaceSymbolEntry[]> {
    const ns = await MonacoLoader.ensureInitialized()
    const providers = this._langFeatures.getWorkspaceSymbolProviders()
    const perProvider = await Promise.all(
      providers.map((p) =>
        p
          .provideWorkspaceSymbols(query, CancellationToken.None)
          .then((symbols) => workspaceSymbolsToEntries(symbols, ns))
          .catch(() => [] as WorkspaceSymbolEntry[]),
      ),
    )
    return perProvider.flat()
  }

  private _rank(
    entries: readonly WorkspaceSymbolEntry[],
    request: ProviderSymbolQuery,
    root: URI | undefined,
  ): readonly ContextSuggestionItem[] {
    return entries
      .filter(isNavigableSymbol)
      .filter(
        (entry) =>
          request.container.length === 0 ||
          entryMatchesContainer(entry, request.container) ||
          entryNameMatchesFullQuery(entry, request.full),
      )
      .map((entry) => {
        const res = fuzzyScore(entry.name, request.filterText)
        return res ? { entry, score: res.score } : undefined
      })
      .filter((x): x is { entry: WorkspaceSymbolEntry; score: number } => x !== undefined)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RESULTS)
      .map((x) => toItem(x.entry, root, this._uriIdentity))
  }
}

function toScmItem(
  res: ISourceControlResourceStateDto,
  root: URI | undefined,
  uriIdentity: IUriIdentityService,
  authority: string | undefined,
): ContextSuggestionItem {
  const uri = fsPathToWorkspaceUri(res.resourceUri, authority)
  const letter = badgeLetter(res.contextValue ?? 'M')
  return {
    kind: 'scmChange',
    label: relativePath(root, uri, uriIdentity),
    uri: uri.toString(),
    description: letter,
    // File-type icon (matching VSCode Copilot's `#` picker); the status letter
    // rides along in `description`/`meta` for the row's trailing column.
    iconId: resourceIconId(uri),
    meta: { scmStatus: letter },
  }
}

/** Empty query: alphabetical by label. Non-empty: fuzzy-ranked, non-matches dropped. */
function rankItems(
  items: readonly ContextSuggestionItem[],
  query: string,
): readonly ContextSuggestionItem[] {
  if (!query) {
    return [...items]
      .sort((a, b) => a.label.localeCompare(b.label) || a.uri.localeCompare(b.uri))
      .slice(0, MAX_RESULTS)
  }
  return items
    .map((item) => {
      const res = fuzzyScore(item.label, query)
      return res ? { item, score: res.score } : undefined
    })
    .filter((x): x is { item: ContextSuggestionItem; score: number } => x !== undefined)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS)
    .map((x) => x.item)
}

/**
 * Local Git changes source for the `#` panel's "本地修改" group. Folds every
 * source control's working-tree resources into one path-deduped list — a
 * later group (working tree) overrides an earlier one (staged) for the same
 * path, matching ScmDecorationsService's precedence.
 */
export class ScmChangeContextProvider {
  constructor(
    @IScmService private readonly _scm: IScmService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
  ) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    return rankItems(this._collect(), query.trim())
  }

  private _collect(): readonly ContextSuggestionItem[] {
    const folder = this._workspace.current?.folder
    const authority =
      folder && folder.scheme === REMOTE_SCHEME ? folder.authority || undefined : undefined
    const byPath = new Map<string, ContextSuggestionItem>()
    for (const sc of this._scm.sourceControls.get()) {
      const root =
        sc.rootUri !== undefined ? fsPathToWorkspaceUri(sc.rootUri, authority) : undefined
      for (const group of sc.groups.get()) {
        for (const res of group.resources.get()) {
          byPath.set(res.resourceUri, toScmItem(res, root, this._uriIdentity, authority))
        }
      }
    }
    return [...byPath.values()]
  }
}

function toOpenEditorItem(
  uri: URI,
  root: URI | undefined,
  uriIdentity: IUriIdentityService,
): ContextSuggestionItem {
  const rel = relativePath(root, uri, uriIdentity)
  return {
    kind: 'openEditor',
    label: rel,
    uri: uri.toString(),
    description: rel,
    iconId: resourceIconId(uri),
  }
}

/**
 * Open-editors source for the `#` panel's "打开的编辑器" group. Enumerates every
 * FileEditorInput across every editor group, deduped by URI comparison key
 * (the same tab open in two split groups counts once).
 */
export class OpenEditorContextProvider {
  constructor(
    @IEditorGroupsService private readonly _groups: IEditorGroupsService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
  ) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    return rankItems(this._collect(), query.trim())
  }

  private _collect(): readonly ContextSuggestionItem[] {
    const root = this._workspace.current?.folder
    const seen = new Set<string>()
    const items: ContextSuggestionItem[] = []
    for (const group of this._groups.groups) {
      for (const editor of group.editors) {
        if (!(editor instanceof FileEditorInput)) continue
        const key = this._uriIdentity.getComparisonKey(editor.resource)
        if (seen.has(key)) continue
        seen.add(key)
        items.push(toOpenEditorItem(editor.resource, root, this._uriIdentity))
      }
    }
    return items
  }
}

// Query substrings that surface the docs entries — a progressive prefix of
// any of these (typed char by char) keeps matching as the user types.
const DOCS_MATCH_KEYWORDS = [
  'docs',
  'doc',
  '文档',
  '帮助',
  '使用',
  '编辑器',
  'extension',
  '扩展',
  '插件',
]

function matchesDocsQuery(query: string): boolean {
  const q = query.toLowerCase()
  return DOCS_MATCH_KEYWORDS.some((k) => k.toLowerCase().includes(q))
}

/** 本机路径：docs 目录随应用安装/用户数据存在于本地，不随远端工作区变化。 */
function joinLocale(root: string, locale: SupportedLocale): string {
  return URI.joinPath(URI.file(root), locale).fsPath
}

function toDocsItem(
  root: string,
  localeDir: string | undefined,
  label: string,
): ContextSuggestionItem {
  // Point at the locale subdirectory that actually holds translated docs (never
  // the parent root, whose sibling locale dirs may be empty) so the agent reads
  // the guide in one hop instead of probing an untranslated locale first.
  const target = localeDir ?? root
  const description = localize('acp.contextRef.docs.description', 'Located at {path}', {
    path: target,
  })
  return {
    kind: 'docs',
    label,
    uri: URI.file(target).toString(),
    description,
    iconId: 'docs',
    meta: { dirPath: target },
  }
}

/**
 * Built-in documentation source for the `#` panel's "文档" group. Unlike the
 * other providers this surfaces whole-guide entry points (not per-file
 * results): one item per doc category (user guide / extension-author guide),
 * shown when the query is empty or looks like it's asking for docs/help.
 */
export class DocsContextProvider {
  constructor(@IDocsService private readonly _docs: IDocsService) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    const trimmed = query.trim()
    if (trimmed && !matchesDocsQuery(trimmed)) return []
    const items: ContextSuggestionItem[] = []
    const userRoot = await this._docs.getDocsRoot('user')
    const userLocale = resolveDocsLocale('user')
    if (userLocale) {
      items.push(
        toDocsItem(
          userRoot,
          joinLocale(userRoot, userLocale),
          localize('acp.contextRef.docs.label', 'Editor User Guide'),
        ),
      )
    }
    const extDevRoot = await this._docs.getDocsRoot('extensionDev')
    const extDevLocale = resolveDocsLocale('extensionDev')
    if (extDevLocale) {
      items.push(
        toDocsItem(
          extDevRoot,
          joinLocale(extDevRoot, extDevLocale),
          localize('acp.contextRef.extensionDevDocs.label', 'Extension Development Guide'),
        ),
      )
    }
    return items
  }
}

// Same progressive-prefix trick as DOCS_MATCH_KEYWORDS.
const COMMIT_MATCH_KEYWORDS = ['commit', 'commits', 'git log', '提交', '历史', 'commit记录']

function matchesCommitQuery(query: string): boolean {
  const q = query.toLowerCase()
  return COMMIT_MATCH_KEYWORDS.some((k) => k.toLowerCase().includes(q))
}

function toCommitPickerItem(): ContextSuggestionItem {
  return {
    kind: 'commit',
    label: localize('acp.contextRef.commit.label', 'Git Commit…'),
    uri: '',
    description: localize('acp.contextRef.commit.description', 'Pick a commit from history'),
    iconId: 'git-commit',
  }
}

/**
 * Git-history source for the `#` panel's "提交" group. Like DocsContextProvider
 * this surfaces a single entry point rather than per-commit results — picking
 * it opens a follow-up QuickPick (see commitRefPicker.ts) that lists the
 * currently-selected repo's commit history.
 */
export class CommitContextProvider {
  constructor(@IScmService private readonly _scm: IScmService) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    if (this._scm.sourceControls.get().length === 0) return []
    const trimmed = query.trim()
    if (trimmed && !matchesCommitQuery(trimmed)) return []
    return [toCommitPickerItem()]
  }
}

/**
 * Raw substring match, not fuzzy scoring: extension providers contribute a
 * handful of *entry points* (one per registered provider), so there is nothing
 * to rank — a query either names one or it doesn't. A provider's own label is
 * matched too, so `#perforce` finds a provider that only declares `cl`/`swarm`
 * keywords.
 */
function matchesProviderQuery(keywords: readonly string[], label: string, query: string): boolean {
  if (!query) return true
  const q = query.toLowerCase()
  return label.toLowerCase().includes(q) || keywords.some((k) => k.toLowerCase().includes(q))
}

/**
 * Entry points contributed by extensions (`chat.registerChatContextProvider`)
 * for the `#` panel. Two-step by design: this surfaces one row per provider and
 * the *provider* runs its own picker when the row is accepted — the candidate
 * space (changelists, reviews, …) never reaches the renderer, so an extension
 * with thousands of candidates costs one row here.
 */
export class ExtensionContextProvider {
  constructor(@IChatContextService private readonly _chatContext: IChatContextService) {}

  async query(query: string): Promise<readonly ContextSuggestionItem[]> {
    const trimmed = query.trim()
    return this._chatContext
      .getProviders()
      .filter(({ provider }) => matchesProviderQuery(provider.keywords, provider.label, trimmed))
      .map(({ handle, provider }) => ({
        kind: 'chatContext' as const,
        label: provider.label,
        // Extension entries name no resource of their own — the same reason they
        // are exempt from the session-directory scope filter in PromptInput.
        uri: '',
        description: provider.description ?? '',
        iconId: provider.iconId ?? '',
        meta: { chatContextHandle: handle },
      }))
  }

  /**
   * Run the provider's own picker host-side; undefined when the user cancelled.
   * `sessionDir` scopes a provider whose candidates span the workspace (see
   * `ChatContextResolveContext`).
   */
  resolve(
    handle: number,
    query: string,
    sessionDir?: string,
  ): Promise<IChatContextItemDto | undefined> {
    return this._chatContext.resolveItem(
      handle,
      query,
      sessionDir !== undefined ? { sessionDir } : undefined,
    )
  }
}
