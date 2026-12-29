/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Default quick access (no prefix): Go to File. With a workspace open it warms
 *  the full file list once when the picker opens (reusing the @-mention file
 *  cache) and then filters it in-memory on every keystroke — no per-keystroke
 *  disk walk. Large listings score in time-sliced chunks off the input event,
 *  and every completed scan narrows the candidate pool for the next extending
 *  keystroke (fuzzy matches are subsequence-based, so extending the query can
 *  only shrink the match set) — huge workspaces stay responsive too. When the
 *  warm-up walk could not see the whole tree (listing truncated at the cache
 *  cap), each keystroke additionally runs a scored main-process search and
 *  merges the hits, so files outside the cached subset remain findable.
 *  Open editors and views interleave by recency at the head of the empty-query
 *  list — the target the user just worked in (file OR view) outranks everything
 *  else, mirroring Ctrl+Tab's MRU. Both kinds also join fuzzy matching while
 *  typing; fuzzy-equal view rows keep their MRU order rather than falling back
 *  to alphabetical. While typing, files the user recently opened get their own
 *  top "Recently Opened" section (open/closed editors and recent files, in MRU
 *  order) above the ordinary fuzzy results — mirroring VSCode's history fast
 *  picks. History matches are stricter than file search: contiguous characters,
 *  and label-only unless the query contains a path separator. A recent item
 *  that only matches loosely stays findable in the ordinary section. With no
 *  workspace the picker falls back to the recent files list. Mirrors VSCode's
 *  file quick access, whose cached-listing fast path is what keeps typing
 *  responsive on large trees.
 *
 *  Identity: two notions, because the two places they are used have opposite
 *  cost budgets. The small collections (open editors, views, recent files, the
 *  rows a keystroke finally publishes) are keyed by
 *  `IUriIdentityService.getComparisonKey`, so one file written two ways — the
 *  Explorer folds the Windows drive letter, URIs persisted by older builds did
 *  not — collapses to one row. The per-keystroke scan over the cached listing
 *  instead indexes by `entry.relPath`: the listing is built as
 *  `URI.joinPath(root, relPath)`, so the relative path IS its identity in that
 *  pool, and comparing it costs one string hash per entry where a comparison
 *  key would cost a parse plus a normalize on every one of up to 100k entries.
 *--------------------------------------------------------------------------------------------*/

import {
  CancellationTokenSource,
  EditorRegistry,
  GroupDirection,
  IContextKeyService,
  IEditorGroupsService,
  IEditorResolverService,
  IFileSearchService,
  IFileService,
  IInstantiationService,
  ILayoutService,
  ILoggerService,
  IUriIdentityService,
  IViewDescriptorService,
  IWorkspaceService,
  URI,
  createNamedLogger,
  localize,
  toDisposable,
  type ILogger,
  type IQuickAccessProvider,
  type IQuickAccessProviderRunOptions,
  type IQuickPick,
  type IQuickPickItem,
  type IQuickPickSeparator,
  type QuickPickInput,
  type EditorInput,
  type IEditorGroup,
} from '@universe-editor/platform'
import { compareByScoreThenPath, scoreFuzzyMatch } from '@universe-editor/workbench-ui'
import { recordPerfPhase, recordPerfPhaseAsync } from '../../performance/perfPhases.js'
import { isFileSystemUri } from '../../files/fileSystemScheme.js'
import { IRecentFilesService, type IRecentFile } from '../../recentFiles/recentFilesService.js'
import { IExcludeService } from '../../exclude/ExcludeService.js'
import {
  loadWorkspaceFiles,
  peekWorkspaceFiles,
  focusScopeForMention,
  type MentionFileEntry,
  type MentionFileFilter,
} from '../../acp/mentionFileSearch.js'
import { IFocusScopeService } from '../../focus/FocusScopeService.js'
import { yieldToMain } from '../../scheduling/yieldToMain.js'
import {
  decodeEditorPickId,
  decodeViewPickId,
  encodeEditorPickId,
  encodeViewPickId,
  IRecentTargetsService,
  type RecentTarget,
} from '../../editor/RecentTargetsService.js'
import { IClosedEditorsService } from '../../editor/ClosedEditorsService.js'
import { activateGroupAndFocus } from '../../editor/activateGroupAndFocus.js'
import {
  canCloneEditorInputForSplit,
  cloneEditorInputForSplit,
} from '../../editor/cloneEditorInput.js'
import { ensureSideGroup } from '../../editor/openToSide.js'
import { openInLockAwareGroup } from '../../editor/openInLockAwareGroup.js'
import { IWindowFocusService } from '../../windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../windows/auxiliaryEditorWindowService.js'
import { AcpSessionEditorInput } from '../../acp/session/acpSessionEditorInput.js'
import { resourceIconId } from '../quickPickResourceIcon.js'
import { createViewPickItem } from '../viewQuickPick.js'
import { resolveOpenTarget, type OpenTarget } from '../../editor/openTarget.js'

const GO_TO_FILE_MAX_RESULTS = 512
// Above this pool size the per-keystroke scan leaves the input event and runs
// in time-sliced chunks: scoring a 100k-entry listing costs 100-200ms, which as
// a synchronous onDidChangeValue reaction blocks every quick-open keystroke
// (measured on a 4.3M-file workspace via the interaction perf collect spec).
const SYNC_FILTER_LIMIT = 5_000
const CHUNK_BUDGET_MS = 8
// Mid-scan row-compaction bound: rows dropped by a compaction rank below the
// kept top slice under a static comparator, so the final top results are
// unaffected — this only bounds the final sort.
const COMPACT_ROWS_AT = 8_192
// 击键 → 搜索的停顿闸门（对齐 VSCode TYPING_SEARCH_DELAY）：大池分块扫描与主进程
// 兜底搜索都等这个停顿才启动，连续击键时只有停顿后的最终 pattern 真正花费 CPU/IO。
// 取代原先只包住兜底搜索的 FALLBACK_DEBOUNCE_MS——只有一个闸门，两个延迟不会叠加；
// 小池同步过滤、空输入 MRU 与"预热未落地"的兜底分支都不受它影响（零延迟）。
export const SEARCH_DEBOUNCE_MS = 200

/** A scored filter hit: either an open-editor pick or a file listing entry. */
interface ScoredRow {
  readonly score: number
  readonly path: string
  readonly pick?: IQuickPickItem
  readonly entry?: MentionFileEntry
  /** Set only on view rows: index within `getRecentViews()`. Tie-breaker when
   *  two view rows score equally so MRU order survives the fuzzy sort. */
  readonly viewRank?: number
  /** MRU position in the "Recently Opened" section; undefined means an ordinary
   *  fuzzy result. Recent rows always rank above ordinary ones, and among
   *  themselves keep the recency order they were seeded with. */
  readonly recentRank?: number
}

/** Fuzzy-row comparator. Recent rows form the top section, in MRU order; the
 *  ordinary section keeps score first, then view MRU, then the standard path
 *  comparator. */
function compareScoredRows(a: ScoredRow, b: ScoredRow): number {
  if (a.recentRank !== undefined || b.recentRank !== undefined) {
    if (a.recentRank === undefined) return 1
    if (b.recentRank === undefined) return -1
    if (a.recentRank !== b.recentRank) return a.recentRank - b.recentRank
  }
  if (a.score !== b.score) return b.score - a.score
  if (a.viewRank !== undefined && b.viewRank !== undefined) return a.viewRank - b.viewRank
  return compareByScoreThenPath(a.score, b.score, a.path, b.path)
}

/** 绝对路径显示：file: 用 fsPath 折 Windows 盘符，非 file:（远端资源）用其 path 段。 */
function displayPath(uri: URI): string {
  return uri.scheme === 'file' ? uri.fsPath : uri.path
}

/** Whether a pick id names a virtual target rather than a resource. Those ids
 *  are opaque (`editor::` / `view::`) and must be compared verbatim — parsing
 *  one yields a bogus URI with a `editor:` / `view:` scheme. */
function isVirtualPickId(id: string): boolean {
  return decodeEditorPickId(id) !== undefined || decodeViewPickId(id) !== undefined
}

/** Dedup key for a pick id: the platform's resource identity for real
 *  resources, the raw id for virtual targets. */
function identityKey(identity: IUriIdentityService, id: string): string {
  return isVirtualPickId(id) ? id : identity.getComparisonKey(URI.parse(id))
}

/** An open editor or a view as a pick candidate: the pick itself plus the
 *  strings the fuzzy scorer matches against (label + path, mirroring file
 *  entries). */
interface EditorPickCandidate {
  readonly pick: IQuickPickItem
  readonly name: string
  readonly path: string
  /** Resource identity of `pick.id` (see {@link identityKey}). */
  readonly key: string
  /** Workspace-relative path — set only on candidates whose resource lives
   *  under the workspace root. The per-keystroke scan indexes the cached
   *  listing by `entry.relPath`, so this is what lets an open editor suppress
   *  its own listing row without touching the URI on the hot path. */
  readonly poolRelPath?: string
  /** Index within `IRecentTargetsService.getRecentViews()` — set only on view
   *  candidates. Used as the tie-breaker when two view rows score equally in a
   *  fuzzy match so the picker keeps the MRU order the tracker produced. */
  readonly viewRank?: number
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\')
}

/** Whitespace-split query pieces, with backslashes folded to `/` so Windows
 *  path-shaped input matches the listing's separators. */
function queryPieces(pattern: string): string[] {
  return pattern
    .trim()
    .replace(/\\/g, '/')
    .split(/\s+/)
    .filter((piece) => piece.length > 0)
}

/**
 * Score a file against the query. Whitespace splits the query into pieces that
 * must all match; a basename hit outranks a path-only hit (the +2000 tier). This
 * mirrors the ranking the previous main-process search used, so results order the
 * same way now that filtering happens in the renderer over the cached listing.
 */
function scoreFileMatch(basename: string, relativePath: string, pattern: string): number {
  const pieces = queryPieces(pattern)
  if (pieces.length === 0) return -1

  let total = 0
  for (const piece of pieces) {
    const basenameScore = scoreFuzzyMatch(basename, piece)
    const pathScore = scoreFuzzyMatch(relativePath, piece)
    const score = Math.max(
      basenameScore >= 0 ? basenameScore + 2000 : -1,
      pathScore >= 0 ? pathScore : -1,
    )
    if (score < 0) return -1
    total += score
  }
  return total
}

/** Contiguous (substring) scoring. `scoreFuzzyMatch` is subsequence-based, so a
 *  long target can score negative even though it contains the piece verbatim —
 *  the `Math.max` keeps a genuine contiguous hit alive. */
function scoreContiguousMatch(text: string, piece: string): number {
  if (!text.toLowerCase().includes(piece.toLowerCase())) return -1
  return Math.max(1, scoreFuzzyMatch(text, piece))
}

/**
 * Strict matcher for the "Recently Opened" section, mirroring VSCode's history
 * picks: every query piece must match contiguously, and without a path
 * separator only the label (basename) is considered. Recent items that fail
 * here still fall back to the ordinary fuzzy section.
 */
function scoreRecentMatch(name: string, path: string, pattern: string): number {
  const pieces = queryPieces(pattern)
  if (pieces.length === 0) return -1
  const pathAware = pieces.some((piece) => piece.includes('/'))

  let total = 0
  for (const piece of pieces) {
    const nameScore = scoreContiguousMatch(name, piece)
    if (!pathAware) {
      if (nameScore < 0) return -1
      total += nameScore
      continue
    }
    const pathScore = scoreContiguousMatch(path, piece)
    const score = Math.max(nameScore >= 0 ? nameScore + 2000 : -1, pathScore)
    if (score < 0) return -1
    total += score
  }
  return total
}

const RECENT_SECTION_ID = 'quickOpen.recentlyOpened'
const OTHER_SECTION_ID = 'quickOpen.otherResults'

function recentSectionSeparator(): IQuickPickSeparator {
  return {
    type: 'separator',
    id: RECENT_SECTION_ID,
    label: localize('quickInput.goToFile.recentlyOpened', 'Recently Opened'),
  }
}

function otherSectionSeparator(): IQuickPickSeparator {
  return {
    type: 'separator',
    id: OTHER_SECTION_ID,
    label: localize('quickInput.goToFile.otherResults', 'Other Results'),
  }
}

function entryToPick(entry: MentionFileEntry): IQuickPickItem {
  const resource = URI.parse(entry.uri)
  return {
    id: entry.uri,
    label: entry.name,
    description: entry.relPath,
    iconId: resourceIconId(resource),
  }
}

/**
 * Identity key of a recency-ordered target — the key `_buildEditorCandidates` /
 * `_buildViewCandidates` gave the same target, so the empty-query list can
 * re-emit the candidate in MRU order without rebuilding the pick. A
 * `closedEditor` slot carries the id of the editor that occupied it, which is
 * exactly the resource URI a closed-editor candidate is keyed by.
 */
function recentTargetKey(identity: IUriIdentityService, target: RecentTarget): string {
  switch (target.kind) {
    case 'editor': {
      const resource = target.editor.resource
      return resource
        ? identity.getComparisonKey(resource)
        : encodeEditorPickId(target.group.id, target.editor.id)
    }
    case 'view':
      return encodeViewPickId(target.descriptor.id)
    case 'closedEditor':
      return identity.getComparisonKey(URI.parse(target.editorId))
  }
}

export class FileQuickAccessProvider implements IQuickAccessProvider {
  private readonly _logger: ILogger

  constructor(
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IFileSearchService private readonly _fileSearch: IFileSearchService,
    @IEditorGroupsService private readonly _groups: IEditorGroupsService,
    @IRecentFilesService private readonly _recentFiles: IRecentFilesService,
    @IExcludeService private readonly _exclude: IExcludeService,
    @IUriIdentityService private readonly _uriIdentity: IUriIdentityService,
    @IEditorResolverService private readonly _editorResolver: IEditorResolverService,
    @IFileService private readonly _fileService: IFileService,
    @IRecentTargetsService private readonly _recentTargets: IRecentTargetsService,
    @IClosedEditorsService private readonly _closedEditors: IClosedEditorsService,
    @IViewDescriptorService private readonly _viewDescriptors: IViewDescriptorService,
    @ILayoutService private readonly _layout: ILayoutService,
    @IInstantiationService private readonly _inst: IInstantiationService,
    @IWindowFocusService private readonly _windowFocus: IWindowFocusService,
    @IContextKeyService private readonly _contextKeys: IContextKeyService,
    @ILoggerService loggerService: ILoggerService,
    @IFocusScopeService private readonly _focus: IFocusScopeService,
    @IAuxiliaryEditorWindowService
    private readonly _auxWindows: IAuxiliaryEditorWindowService,
  ) {
    this._logger = createNamedLogger(loggerService, { id: 'quickOpen', name: 'Quick Open' })
  }

  provide(picker: IQuickPick<IQuickPickItem>, options: IQuickAccessProviderRunOptions): void {
    const root = this._workspace.current?.folder
    if (root) this._provideWorkspace(picker, options, root)
    else this._provideRecentOnly(picker, options)
  }

  /** Relative path of `uri` under `root`, or undefined when it is not inside
   *  the workspace (or IS the workspace root). Unlike {@link _relativePath}
   *  this never falls back to the absolute path — it is an index, not a label. */
  private _relativePathUnderRoot(root: URI, uri: URI): string | undefined {
    const rel = this._uriIdentity.relativePath(root, uri)
    return rel === null || rel === '' ? undefined : rel
  }

  /** Description of a resource row: workspace-relative when the file lives
   *  inside the workspace, else the absolute path. */
  private _relativePath(root: URI, uri: URI): string {
    return this._relativePathUnderRoot(root, uri) ?? displayPath(uri)
  }

  private _editorPickDescription(root: URI | undefined, resource: URI): string | undefined {
    return resource.scheme === 'file'
      ? root
        ? this._relativePath(root, resource)
        : resource.fsPath
      : undefined
  }

  private _createFilePick(root: URI, uri: URI, labelOverride?: string): IQuickPickItem {
    const rel = this._relativePath(root, uri)
    const label = labelOverride ?? rel.split(/[/\\]/).at(-1) ?? displayPath(uri)
    return { id: uri.toString(), label, description: rel, iconId: resourceIconId(uri) }
  }

  /** Snapshot the currently open editors (all types, MRU order) as pick
   *  candidates, followed by recently closed editors that can be restored with
   *  their exact type (same path as Reopen Closed Editor). Filesystem-backed
   *  editors reuse the resource URI as pick id so they dedupe against file
   *  entries and activate through `_open`; virtual editors (sessions, previews,
   *  Settings, Welcome, terminals…) get an encoded (groupId, editorId) id that
   *  `_acceptPick` resolves to a live activation — parsing a virtual URI as a
   *  file row would route sessions through the copy path and leave preview
   *  rows unable to open to the side. */
  private _buildEditorCandidates(root: URI | undefined): EditorPickCandidate[] {
    const out: EditorPickCandidate[] = []
    const seen = new Set<string>()
    // Views are switch targets too, but they are built separately
    // (`_buildViewCandidates`) so only the editor half seeds the empty query.
    for (const target of this._recentTargets.getRecentTargets()) {
      if (target.kind !== 'editor') continue
      const { editor, group } = target
      const resource = editor.resource
      const id =
        resource && isFileSystemUri(resource)
          ? resource.toString()
          : encodeEditorPickId(group.id, editor.id)
      const key = resource ? this._uriIdentity.getComparisonKey(resource) : id
      if (seen.has(key)) continue
      seen.add(key)
      const iconId = editor.getIconId?.() ?? (resource ? resourceIconId(resource) : undefined)
      const description = resource ? this._editorPickDescription(root, resource) : undefined
      const poolRelPath = resource && root ? this._relativePathUnderRoot(root, resource) : undefined
      out.push({
        pick: {
          id,
          label: editor.label,
          ...(description ? { description } : {}),
          ...(iconId ? { iconId } : {}),
        },
        name: editor.label,
        path: description ?? editor.label,
        key,
        ...(poolRelPath !== undefined ? { poolRelPath } : {}),
      })
    }
    // Recently closed editors stay listed so a closed custom/image/preview tab
    // can be picked again; `_open` restores them with their exact typeId.
    // Entries whose type has no deserialize hook (terminals…) are unrestorable
    // and skipped. The pick id is the resource URI, so a closed entry sharing
    // a resource with an open editor collapses into that editor's pick — the
    // closed-first restore in `_open` still reopens the closed type.
    for (const entry of this._closedEditors.getClosedEditors()) {
      const key = this._uriIdentity.getComparisonKey(entry.resource)
      if (seen.has(key)) continue
      if (!EditorRegistry.getProvider(entry.typeId)?.deserialize) continue
      seen.add(key)
      const description = this._editorPickDescription(root, entry.resource)
      const iconId = resourceIconId(entry.resource)
      const poolRelPath = root ? this._relativePathUnderRoot(root, entry.resource) : undefined
      out.push({
        pick: {
          id: entry.resource.toString(),
          label: entry.label,
          ...(description ? { description } : {}),
          ...(iconId ? { iconId } : {}),
        },
        name: entry.label,
        path: description ?? entry.label,
        key,
        ...(poolRelPath !== undefined ? { poolRelPath } : {}),
      })
    }
    return out
  }

  /** Visible views (MRU order) as pick candidates. Matched against the view name
   *  and its container label, so "term" finds Terminal and "panel" is not
   *  required to know which container a view lives in. Each candidate carries
   *  its MRU index so fuzzy-equal view rows keep the recency order. */
  private _buildViewCandidates(): EditorPickCandidate[] {
    return this._recentTargets.getRecentViews().map((descriptor, index) => {
      const pick = createViewPickItem(descriptor, this._viewDescriptors)
      return {
        pick,
        name: pick.label,
        path: pick.description ?? pick.label,
        key: pick.id,
        viewRank: index,
      }
    })
  }

  /** Recently opened files (persisted MRU, newest first) as filter candidates.
   *  Open/closed editors win over the plain file row for the same resource, so
   *  their restore/closed-first semantics survive. Registering the workspace
   *  relative path lets the listing scan skip the duplicate row at string-hash
   *  cost. */
  private _buildRecentFileCandidates(
    root: URI,
    recent: readonly IRecentFile[],
    editorCandidateKeys: ReadonlySet<string>,
    poolRelPathByPickId: Map<string, string>,
  ): EditorPickCandidate[] {
    const out: EditorPickCandidate[] = []
    const seen = new Set(editorCandidateKeys)
    for (const file of recent) {
      const key = this._uriIdentity.getComparisonKey(file.uri)
      if (seen.has(key)) continue
      seen.add(key)
      const pick = this._createFilePick(root, file.uri, file.name)
      const poolRelPath = this._relativePathUnderRoot(root, file.uri)
      if (poolRelPath !== undefined) poolRelPathByPickId.set(pick.id, poolRelPath)
      out.push({
        pick,
        name: file.name,
        path: pick.description ?? file.name,
        key,
        ...(poolRelPath !== undefined ? { poolRelPath } : {}),
      })
    }
    return out
  }

  /** Activate the editor if already open in any group, else open it via the
   *  editor resolver so contributed custom editors (e.g. the PDF viewer) win over
   *  the plain text editor — mirroring how the Explorer opens files. Virtual
   *  (non-file) resources never reach the resolver: it would fall back to a
   *  FileEditorInput that renders empty and is labelled by the URI basename
   *  (e.g. a session guid) — they either restore from the closed stack, activate
   *  an already-open tab, or do nothing. `target` mirrors the modifier gesture:
   *  side uses the group to the right of the active one; newWindow uses an
   *  auxiliary editor window (copying files, moving sessions). */
  private _open(
    uri: URI,
    label: string,
    opts: { addRecent: boolean; pinned: boolean; target: OpenTarget },
  ): void {
    if (opts.addRecent) this._recentFiles.add(uri, label)
    if (opts.target === 'newWindow') {
      void this._openInNewWindow(uri, opts.pinned).catch((err) => {
        this._logger.warn(`file quick open: new window failed: ${String(err)}`)
        this._openInDefaultGroup(uri, opts.pinned)
      })
      return
    }
    if (opts.target === 'side') {
      const target = this._groups.openTargetGroup
      const side = this._groups.findGroup({ direction: GroupDirection.Right }, target)
      if (side) {
        for (const editor of side.editors) {
          if (editor.resource && this._uriIdentity.isEqual(editor.resource, uri)) {
            activateGroupAndFocus(side, this._focusContext(), editor)
            return
          }
        }
      }
      // Consume a just-closed editor before creating the split: a virtual
      // resource that can neither restore nor resolve must not leave an empty
      // group behind (ensureSideGroup deliberately never reclaims one).
      const restored = this._takeClosedEditorInput(uri)
      if (restored) {
        const target = side ?? ensureSideGroup(this._groups)
        target.openEditor(restored, { activate: true, pinned: true })
        activateGroupAndFocus(target, this._focusContext(), restored)
        return
      }
      if (!isFileSystemUri(uri)) {
        this._logger.debug(`file quick open: skipping non-filesystem resource ${uri.toString()}`)
        return
      }
      ensureSideGroup(this._groups)
      // ensureSideGroup activated the side group, so the resolver's
      // activeGroupForOpen routes the new editor there.
      this._openThroughResolver(uri, true, false)
      return
    }
    this._openInDefaultGroup(uri, opts.pinned)
  }

  private _openInDefaultGroup(uri: URI, pinned: boolean): void {
    // Closed-first: a just-closed editor (custom/image/preview) is restored with
    // its exact type even when another editor of the same file is still open —
    // otherwise the surviving text tab would "intercept" the pick and the closed
    // image/custom tab could never be brought back through quick open.
    if (this._restoreClosed(uri, undefined, pinned)) return
    const found = this._findOpenEditor(uri)
    if (found) {
      activateGroupAndFocus(found.group, this._focusContext(), found.editor)
      return
    }
    this._openThroughResolver(uri, pinned)
  }

  /** Open a picked file URI in a new auxiliary window. Files are copied when
   *  already open (both tabs stay); a just-closed editor is restored with its
   *  exact type first, preserving the default path's closed-first rule. */
  private async _openInNewWindow(uri: URI, pinned: boolean): Promise<void> {
    const restored = this._takeClosedEditorInput(uri)
    if (restored) {
      const result = await this._auxWindows.openEditorInNewWindow(restored, {
        mode: 'open',
        pinned,
        preferOtherDisplayMaximized: true,
        reuseExisting: true,
      })
      if (result.ok) return
      // The closed entry was already consumed; land it in the open target group
      // so the pick still opens the exact editor type.
      if (!restored.isDisposed) {
        const group = this._groups.openTargetGroup
        group.openEditor(restored, { activate: true, pinned })
        activateGroupAndFocus(group, this._focusContext(), restored)
      }
      return
    }

    const found = this._findOpenEditor(uri)
    if (found) {
      const result = await this._auxWindows.openEditorInNewWindow(found.editor, {
        mode: canCloneEditorInputForSplit(found.editor) ? 'copy' : 'move',
        source: found.group,
        preferOtherDisplayMaximized: true,
        reuseExisting: true,
      })
      if (result.ok) return
      activateGroupAndFocus(found.group, this._focusContext(), found.editor)
      return
    }

    if (!isFileSystemUri(uri)) {
      this._logger.debug(`file quick open: skipping non-filesystem resource ${uri.toString()}`)
      return
    }
    const input = this._editorResolver.createEditorInput(uri)
    const result = await this._auxWindows.openEditorInNewWindow(input, {
      mode: 'open',
      pinned,
      preferOtherDisplayMaximized: true,
      reuseExisting: true,
    })
    if (result.ok) return
    if (!input.isDisposed && !this._groups.groups.some((group) => group.contains(input))) {
      const group = this._groups.openTargetGroup
      group.openEditor(input, { activate: true, pinned })
      activateGroupAndFocus(group, this._focusContext(), input)
    }
  }

  private _findOpenEditor(uri: URI): { group: IEditorGroup; editor: EditorInput } | undefined {
    const preferred = this._groups.openTargetGroup
    const ordered = [preferred, ...this._groups.groups.filter((group) => group !== preferred)]
    for (const group of ordered) {
      for (const editor of group.editors) {
        if (editor.resource && this._uriIdentity.isEqual(editor.resource, uri)) {
          return { group, editor }
        }
      }
    }
    return undefined
  }

  private _focusContext(): {
    groups: IEditorGroupsService
    contextKeyService: IContextKeyService
    windowFocus: IWindowFocusService
  } {
    return {
      groups: this._groups,
      contextKeyService: this._contextKeys,
      windowFocus: this._windowFocus,
    }
  }

  private _openThroughResolver(uri: URI, pinned: boolean, revealIfOpened?: boolean): void {
    if (!isFileSystemUri(uri)) {
      this._logger.debug(`file quick open: skipping non-filesystem resource ${uri.toString()}`)
      return
    }
    void this._editorResolver.openEditor(uri, {
      pinned,
      ...(revealIfOpened !== undefined ? { revealIfOpened } : {}),
    })
  }

  /** Consume a just-closed editor from the stack and deserialize its exact type.
   *  Returns undefined when nothing restorable matches (or deserialize fails). */
  private _takeClosedEditorInput(uri: URI): EditorInput | undefined {
    const closed = this._closedEditors.takeMostRecentMatching(uri)
    if (!closed) return undefined
    return (
      this._inst.invokeFunction((accessor) =>
        EditorRegistry.deserialize(closed.typeId, closed.serializedData, accessor),
      ) ?? undefined
    )
  }

  /** Restore a just-closed editor with its exact typeId via the closed-editors
   *  stack (same deserialize path as Reopen Closed Editor) instead of
   *  re-guessing the type through the resolver — the resolver can pick the
   *  wrong type for equal-priority custom editors and cannot handle virtual
   *  resources (markdown-preview:…) at all. Returns false when nothing
   *  restorable matches, or when deserialize fails (the consumed entry is then
   *  dropped, mirroring ReopenClosedEditorAction).
   *  The restored editor lands in the CURRENT open target group (or the side
   *  group): stack entries persist across restarts, so `closed.groupId` can
   *  point at whichever group hosted the file long ago — quick open opens where
   *  the user last worked; replaying the recorded position is Reopen Closed
   *  Editor's (Ctrl+Shift+T) job, not quick open's. */
  private _restoreClosed(
    uri: URI,
    targetGroup: IEditorGroup | undefined,
    pinned: boolean,
  ): boolean {
    const input = this._takeClosedEditorInput(uri)
    if (!input) return false
    const group = targetGroup ?? this._groups.openTargetGroup
    group.openEditor(input, { activate: true, pinned })
    // No explicit editor: the open above made `input` the group's active editor,
    // so the helper focuses it without an extra setActive round trip.
    activateGroupAndFocus(group, this._focusContext())
    return true
  }

  private _acceptPick(
    pick: IQuickPickItem | undefined,
    opts: { addRecent: boolean; pinned: boolean; target: OpenTarget },
  ): void {
    if (!pick) return
    const viewId = decodeViewPickId(pick.id)
    if (viewId !== undefined) {
      // focusView 负责完整揭示（容器、宿主 part、折叠状态），并为命令来源请求
      // 把主窗口带到前台，这里不要再补一次聚焦。
      void this._layout.focusView(viewId, { source: 'command' })
      return
    }
    const decoded = decodeEditorPickId(pick.id)
    if (decoded) {
      const recorded = this._groups.getGroup(decoded.groupId)
      const recordedEditor = recorded?.editors.find((e) => e.id === decoded.editorId)
      if (recorded && recordedEditor) {
        this._revealDecodedEditor(recorded, recordedEditor, opts.target)
        return
      }
      // The tab may have moved to another group while the picker was open.
      for (const group of this._groups.groups) {
        const editor = group.editors.find((e) => e.id === decoded.editorId)
        if (editor) {
          this._revealDecodedEditor(group, editor, opts.target)
          return
        }
      }
      return
    }
    this._open(URI.parse(pick.id), pick.label, opts)
  }

  /** An already-open editor row in the MRU head list. `side` moves it into the
   *  side group (copying only inputs that can be cloned safely); `newWindow`
   *  follows the same file-copy / session-move rule as the file rows. */
  private _revealDecodedEditor(group: IEditorGroup, editor: EditorInput, target: OpenTarget): void {
    if (target === 'default') {
      activateGroupAndFocus(group, this._focusContext(), editor)
      return
    }
    if (target === 'side') {
      const side = ensureSideGroup(this._groups)
      if (side === group) {
        activateGroupAndFocus(group, this._focusContext(), editor)
        return
      }
      // Sessions are globally unique tabs; never clone one into a second group.
      if (editor.typeId !== AcpSessionEditorInput.TYPE_ID && canCloneEditorInputForSplit(editor)) {
        const clone = this._inst.invokeFunction((accessor) =>
          cloneEditorInputForSplit(editor, accessor),
        )
        if (clone) {
          openInLockAwareGroup(this._groups, clone, { activate: true, pinned: true }, side)
          // A locked side group reroutes the open; focus the group that actually
          // received the clone, not the requested-but-locked one.
          const host = this._groups.groups.find((g) => g.editors.includes(clone)) ?? side
          activateGroupAndFocus(host, this._focusContext(), clone)
          return
        }
      }
      this._groups.moveEditor(editor, side, group)
      activateGroupAndFocus(side, this._focusContext(), editor)
      return
    }
    const mode: 'move' | 'copy' =
      editor.typeId === AcpSessionEditorInput.TYPE_ID || !canCloneEditorInputForSplit(editor)
        ? 'move'
        : 'copy'
    void this._auxWindows
      .openEditorInNewWindow(editor, {
        mode,
        source: group,
        preferOtherDisplayMaximized: true,
        reuseExisting: true,
      })
      .then((result) => {
        if (!result.ok) activateGroupAndFocus(group, this._focusContext(), editor)
      })
      .catch((err) => {
        this._logger.warn(`file quick open: new window failed: ${String(err)}`)
        activateGroupAndFocus(group, this._focusContext(), editor)
      })
  }

  private _provideWorkspace(
    picker: IQuickPick<IQuickPickItem>,
    options: IQuickAccessProviderRunOptions,
    root: URI,
  ): void {
    const { disposables, token } = options
    picker.filterExternally = true
    picker.itemNavigation = true
    picker.placeholder = localize('quickInput.goToFile.placeholder', 'Go to File…')

    const focus = focusScopeForMention(this._focus)
    const filter: MentionFileFilter = {
      dirNames: this._exclude.getDirNameIgnores(),
      excludeGlobs: this._exclude.getSearchExcludeGlobs(),
      useIgnoreFiles: this._exclude.getUseIgnoreFiles(),
      // Opening the picker is a user gesture: a truncated walk may warm the disk
      // listing that the per-keystroke fallback searches.
      warmListing: true,
    }

    // Open editors (all types), views, and the slots of just-closed editors
    // interleave by recency at the head of the empty-query list — the target the
    // user just worked in outranks everything else, mirroring Ctrl+Tab's MRU.
    // All kinds also participate in fuzzy matching while typing; fuzzy-equal view
    // rows keep their MRU order rather than falling back to alphabetical.
    const editorCandidates = this._buildEditorCandidates(root)
    const viewCandidates = this._buildViewCandidates()
    const matchCandidates = [...editorCandidates, ...viewCandidates]

    // Index candidates by identity key so the empty-query list below can re-emit
    // them in `getRecentTargets()` recency order without rebuilding the pick.
    const candidateByKey = new Map<string, IQuickPickItem>()
    // Listing-relative path per resource-backed candidate, keyed by pick id. The
    // per-keystroke scan indexes the cached listing by `entry.relPath`, so this
    // map is how an open editor suppresses its own listing row at string-hash
    // cost instead of a URI parse per entry.
    const poolRelPathByPickId = new Map<string, string>()
    for (const c of matchCandidates) {
      candidateByKey.set(c.key, c.pick)
      if (c.poolRelPath !== undefined) poolRelPathByPickId.set(c.pick.id, c.poolRelPath)
    }

    // Recency ranking for the filtered list: the same order the empty-query head
    // uses (open editors / recently closed slots / recent files, views excluded),
    // so typing only filters this order instead of introducing a second recency
    // notion. Views keep their existing `viewRank` tie-breaker.
    const editorCandidateKeys = new Set(editorCandidates.map((c) => c.key))
    const recentRankByKey = new Map<string, number>()
    const seedRecentRank = (key: string): void => {
      if (!editorCandidateKeys.has(key) || recentRankByKey.has(key)) return
      recentRankByKey.set(key, recentRankByKey.size)
    }
    for (const target of this._recentTargets.getRecentTargets({
      includeClosedEditors: true,
    })) {
      if (target.kind === 'view') continue
      seedRecentRank(recentTargetKey(this._uriIdentity, target))
    }
    for (const c of editorCandidates) seedRecentRank(c.key)

    // Recently opened files that are not already open/closed editor candidates.
    // They join the filter candidates themselves so files outside the workspace
    // (or outside a truncated cached listing) remain findable while typing.
    let recentFileCandidates: readonly EditorPickCandidate[] = []

    const emptyQueryItems = (): IQuickPickItem[] => {
      const headKeys = new Set<string>()
      const head: IQuickPickItem[] = []
      for (const target of this._recentTargets.getRecentTargets({
        includeClosedEditors: true,
      })) {
        const key = recentTargetKey(this._uriIdentity, target)
        if (headKeys.has(key)) continue
        const pick = candidateByKey.get(key)
        if (!pick) continue
        headKeys.add(key)
        head.push(pick)
      }
      // Candidates the MRU did not surface (restorable closed editors whose slot
      // fell out of the bounded history, say) keep their relative order after the
      // interleaved head, before the recent files.
      for (const c of matchCandidates) {
        if (!headKeys.has(c.key)) head.push(c.pick)
      }
      return [...head, ...recentFileCandidates.map((c) => c.pick)].slice(0, GO_TO_FILE_MAX_RESULTS)
    }
    // The cached full file listing (loaded once when the picker opens). Filtering
    // then runs in-memory on every keystroke — no per-keystroke disk walk.
    let allFiles: readonly MentionFileEntry[] | undefined
    // False when the warm-up walk stopped early (MAX_FILES / timeout): the pool
    // is an arbitrary subset of the workspace, so in-memory filtering alone
    // would permanently hide every file outside it.
    let listingComplete = true
    let seq = 0
    // The last fully-scanned pattern and the entries it matched. A keystroke
    // that extends that pattern only rescans this (usually far smaller) match
    // set — subsequence matching guarantees extending the query can only shrink
    // it. Reset whenever a fresh listing lands.
    let lastCompleted: { pattern: string; entries: readonly MentionFileEntry[] } | undefined

    // Match open editors, recently closed slots, recent files and views. Rows
    // that satisfy the stricter recency matcher form the top section (MRU order);
    // everything else — including recent items that only match loosely — falls
    // into the ordinary fuzzy section. Only *matched* candidates suppress their
    // listing row: an open editor that does not match the query must not hide its
    // file. The editor row has to win, not the listing row: `_acceptPick` routes
    // it through `_restoreClosed` / the resolver, which is what preserves a
    // custom editor type (markdown preview, PDF) that a plain file row would lose.
    const matchCandidateRows = (
      pattern: string,
    ): { recentRows: ScoredRow[]; otherRows: ScoredRow[]; excludedRelPaths: Set<string> } => {
      const recentRows: ScoredRow[] = []
      const otherRows: ScoredRow[] = []
      const excludedRelPaths = new Set<string>()
      const consider = (cand: EditorPickCandidate): void => {
        const rank = recentRankByKey.get(cand.key)
        if (rank !== undefined) {
          const recentScore = scoreRecentMatch(cand.name, cand.path, pattern)
          if (recentScore >= 0) {
            recentRows.push({
              pick: cand.pick,
              score: recentScore,
              path: cand.path,
              recentRank: rank,
              ...(cand.viewRank !== undefined ? { viewRank: cand.viewRank } : {}),
            })
            if (cand.poolRelPath !== undefined) excludedRelPaths.add(cand.poolRelPath)
            return
          }
        }
        const score = scoreFileMatch(cand.name, cand.path, pattern)
        if (score < 0) return
        otherRows.push({
          pick: cand.pick,
          score,
          path: cand.path,
          ...(cand.viewRank !== undefined ? { viewRank: cand.viewRank } : {}),
        })
        if (cand.poolRelPath !== undefined) excludedRelPaths.add(cand.poolRelPath)
      }
      for (const cand of editorCandidates) consider(cand)
      for (const cand of recentFileCandidates) consider(cand)
      for (const cand of viewCandidates) consider(cand)
      return { recentRows, otherRows, excludedRelPaths }
    }

    const candidateRows = (pattern: string): ScoredRow[] => {
      const { recentRows, otherRows } = matchCandidateRows(pattern)
      return [...recentRows, ...otherRows]
    }

    // In-memory fuzzy filter over the candidate pool. Whitespace-separated pieces
    // must all match; a basename hit outranks a path hit; results are capped at 512.
    // Small pools filter synchronously inside the keystroke (zero added latency);
    // large pools scan in time-sliced chunks so the input event returns instantly.
    const sortRows = (rows: ScoredRow[]): void => {
      rows.sort(compareScoredRows)
    }
    const rowPick = (row: ScoredRow): IQuickPickItem => row.pick ?? entryToPick(row.entry!)
    const rowIdentity = (row: ScoredRow): string => (row.entry ? row.entry.uri : row.pick!.id)
    // Emit the two sections in display order. Returns selectable rows only once
    // (the 512 budget excludes separators); an exact-path pick stays above both
    // sections and is removed from them so it cannot appear twice.
    const finalizeRows = (
      rows: readonly ScoredRow[],
      exactPick?: IQuickPickItem,
    ): QuickPickInput<IQuickPickItem>[] => {
      const exactKey = exactPick ? identityKey(this._uriIdentity, exactPick.id) : undefined
      const all =
        exactKey === undefined
          ? [...rows]
          : rows.filter((row) => identityKey(this._uriIdentity, rowIdentity(row)) !== exactKey)
      all.sort(compareScoredRows)

      const budget = GO_TO_FILE_MAX_RESULTS - (exactPick ? 1 : 0)
      const recent: ScoredRow[] = []
      const other: ScoredRow[] = []
      for (const row of all) {
        if (row.recentRank !== undefined) {
          if (recent.length < budget) recent.push(row)
        } else if (recent.length + other.length < budget) {
          other.push(row)
        }
      }

      const out: QuickPickInput<IQuickPickItem>[] = []
      if (exactPick) out.push(exactPick)
      if (recent.length > 0) {
        out.push(recentSectionSeparator(), ...recent.map(rowPick))
      }
      if (other.length > 0) {
        if (recent.length > 0) out.push(otherSectionSeparator())
        out.push(...other.map(rowPick))
      }
      return out
    }
    // Score `pool` from index `from` into rows/matched; stops once past
    // `deadline` (checked every 1024 entries). Returns the resume index.
    // `excludedRelPaths` is a plain string set on purpose: this runs over up to
    // 100k entries per keystroke, and a comparison key per entry would mean a
    // URI parse plus a path normalize on every one of them. The listing is built
    // as `URI.joinPath(root, relPath)`, so the relative path already IS the
    // entry's identity here. Known gap: a difference in *path* case (not the
    // drive letter) between an editor's resource and the walk's relPath does not
    // fold. Closing it would mean precomputing a key on every MentionFileEntry,
    // which the listing cache cannot afford.
    const scanPool = (
      pool: readonly MentionFileEntry[],
      from: number,
      pattern: string,
      excludedRelPaths: ReadonlySet<string>,
      rows: ScoredRow[],
      matched: MentionFileEntry[],
      deadline?: number,
    ): number => {
      for (let i = from; i < pool.length; i++) {
        if (deadline !== undefined && (i & 1023) === 1023 && performance.now() > deadline) return i
        const entry = pool[i]!
        if (excludedRelPaths.has(entry.relPath)) continue
        const score = scoreFileMatch(entry.name, entry.relPath, pattern)
        if (score >= 0) {
          matched.push(entry)
          rows.push({ score, path: entry.relPath, entry })
        }
      }
      return pool.length
    }
    const candidatePool = (pattern: string): readonly MentionFileEntry[] =>
      lastCompleted && pattern.startsWith(lastCompleted.pattern)
        ? lastCompleted.entries
        : (allFiles ?? [])

    const filterPoolSync = (pattern: string, pool: readonly MentionFileEntry[]): ScoredRow[] => {
      const { recentRows, otherRows, excludedRelPaths } = matchCandidateRows(pattern)
      const rows = [...recentRows, ...otherRows]
      const matched: MentionFileEntry[] = []
      scanPool(pool, 0, pattern, excludedRelPaths, rows, matched)
      lastCompleted = { pattern, entries: matched }
      return rows
    }

    // Chunked scan for large pools: abandons itself (returns undefined) when a
    // newer keystroke bumps `seq` or the picker is dismissed.
    const filterPoolChunked = async (
      pattern: string,
      pool: readonly MentionFileEntry[],
      mySeq: number,
    ): Promise<ScoredRow[] | undefined> => {
      const { recentRows, otherRows, excludedRelPaths } = matchCandidateRows(pattern)
      const rows = [...recentRows, ...otherRows]
      const matched: MentionFileEntry[] = []
      let next = scanPool(
        pool,
        0,
        pattern,
        excludedRelPaths,
        rows,
        matched,
        performance.now() + CHUNK_BUDGET_MS,
      )
      while (next < pool.length) {
        if (rows.length > COMPACT_ROWS_AT) {
          sortRows(rows)
          rows.length = GO_TO_FILE_MAX_RESULTS
        }
        await yieldToMain()
        if (mySeq !== seq || token.isCancellationRequested) return undefined
        next = scanPool(
          pool,
          next,
          pattern,
          excludedRelPaths,
          rows,
          matched,
          performance.now() + CHUNK_BUDGET_MS,
        )
      }
      lastCompleted = { pattern, entries: matched }
      return rows
    }

    // Truncated-listing fallback: when the warm-up walk could not see the whole
    // tree, every keystroke also runs a scored main-process search (globally
    // top-K over the full walk, cancelled by the next keystroke) and merges the
    // hits — cached-pool results stay instant, files outside the cache become
    // findable again. Complete listings never pay this walk.
    let fallbackCts: CancellationTokenSource | undefined
    let searchTimer: ReturnType<typeof setTimeout> | undefined
    let localRows: ScoredRow[] | undefined
    let fallbackRows: ScoredRow[] | undefined
    let fallbackPending = false
    disposables.add(
      toDisposable(() => {
        fallbackCts?.dispose(true)
        if (searchTimer !== undefined) clearTimeout(searchTimer)
      }),
    )

    // Rows backing the currently published list, plus the exact-path pick that
    // outranks both sections. Keeping them lets a late exact-path probe republish
    // without having to thread separator-aware arrays through the call chain.
    let renderedRows: readonly ScoredRow[] = []
    let exactPick: IQuickPickItem | undefined

    const publishRows = (rows: readonly ScoredRow[], mySeq: number): void => {
      if (mySeq !== seq || token.isCancellationRequested) return
      renderedRows = rows
      picker.items = finalizeRows(rows, exactPick)
    }

    const renderMerged = (pattern: string, mySeq: number): void => {
      if (mySeq !== seq || token.isCancellationRequested || localRows === undefined) return
      let rows = localRows
      if (fallbackRows !== undefined && fallbackRows.length > 0) {
        // A row answers to two key spaces at once: the listing-relative path the
        // scan uses, and the resource URI its pick id carries. Fallback rows
        // always have the former; a local editor row only has one when its file
        // is inside the workspace (see `poolRelPathByPickId`), and with a
        // truncated listing the local rows are editor/view rows only — the cache
        // dropped the walk whole — so keying on the path alone would let an
        // editor on a file outside the workspace land twice.
        const rowKeys = (row: ScoredRow): string[] => {
          if (row.entry) return [`r:${row.entry.relPath}`, `u:${row.entry.uri}`]
          const pick = row.pick!
          const poolRelPath = poolRelPathByPickId.get(pick.id)
          return poolRelPath === undefined ? [`u:${pick.id}`] : [`r:${poolRelPath}`, `u:${pick.id}`]
        }
        const seen = new Set(rows.flatMap(rowKeys))
        rows = [...rows, ...fallbackRows.filter((r) => rowKeys(r).every((k) => !seen.has(k)))]
      }
      publishRows(rows, mySeq)
      picker.busy = fallbackPending
      void prependExactPathMatch(pattern, mySeq)
    }

    // 兜底搜索只在停顿闸门（runSearch 入口）过去之后才被调用，这里直接启动。
    // busy 由闸门调度时就点亮：合并结果尚不完整，进度条如实反映。
    const runFallbackSearch = (pattern: string, mySeq: number): void => {
      if (listingComplete) return
      fallbackPending = true
      const cts = new CancellationTokenSource(token)
      fallbackCts = cts
      void this._fileSearch
        .search(
          {
            root,
            pattern,
            maxResults: GO_TO_FILE_MAX_RESULTS,
            excludes: filter.excludeGlobs ?? [],
            ignore: filter.dirNames,
            useIgnoreFiles: this._exclude.getUseIgnoreFiles(),
            // An explicitly empty scanPaths is "focused on nothing yet" —
            // forward it as [] rather than dropping it into a full-tree scan.
            ...(focus.scanPaths !== undefined ? { scanPaths: focus.scanPaths } : {}),
            rootFilesInScope: focus.rootFilesInScope,
          },
          cts.token,
        )
        .then((complete) => {
          if (mySeq !== seq || token.isCancellationRequested) return
          const hits = 'results' in complete ? complete.results : []
          fallbackRows = hits.map((m) => ({
            score: m.score,
            path: m.relativePath,
            entry: { uri: m.resource.toString(), relPath: m.relativePath, name: m.basename },
          }))
        })
        .catch(() => undefined)
        .then(() => {
          if (mySeq !== seq) return
          fallbackPending = false
          renderMerged(pattern, mySeq)
        })
    }

    // When the query looks like a path (contains a separator), probe the exact
    // file so `foo/bar.ts` opens even if it's outside the cached listing (mirrors
    // the previous includeExactPathMatches behaviour). The probe outranks both
    // sections; `finalizeRows` removes the duplicate row it would otherwise leave
    // behind.
    const prependExactPathMatch = async (pattern: string, mySeq: number): Promise<void> => {
      if (!hasPathSeparator(pattern)) return
      const normalized = pattern.replace(/\\/g, '/')
      const target =
        normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)
          ? URI.file(normalized)
          : URI.joinPath(root, normalized)
      const exists = await this._fileService.exists(target).catch(() => false)
      if (!exists || mySeq !== seq || token.isCancellationRequested) return
      // The typed path and the row it duplicates need not be spelled the same
      // (the probe keeps the user's casing, the listing keeps the root's), so
      // `finalizeRows` matches on resource identity rather than on the id string.
      // Off the keystroke path — this runs after the exists() round-trip.
      exactPick = this._createFilePick(root, target)
      picker.items = finalizeRows(renderedRows, exactPick)
    }

    // 真正执行一次搜索：窄池 → 兜底搜索 → 同步/分块过滤。被 runSearch 在停顿
    // 闸门过去之后（贵路径）或立即（便宜路径）调用。
    const runSearchNow = (pattern: string, mySeq: number): void => {
      const pool = candidatePool(pattern)
      runFallbackSearch(pattern, mySeq)
      if (pool.length <= SYNC_FILTER_LIMIT) {
        localRows = recordPerfPhase('quickOpen.filterFiles', () => filterPoolSync(pattern, pool))
        renderMerged(pattern, mySeq)
        return
      }
      picker.busy = true
      void recordPerfPhaseAsync('quickOpen.filterFiles', () =>
        filterPoolChunked(pattern, pool, mySeq),
      ).then((rows) => {
        if (rows === undefined || mySeq !== seq || token.isCancellationRequested) return
        localRows = rows
        renderMerged(pattern, mySeq)
      })
    }

    const runSearch = (value: string): void => {
      // Emitter 是快照派发（VSCode parity）：前缀翻转的这次击键里，本监听器可能在
      // controller 已 dispose 本 provider 之后仍被本次 fire 调用。disposeActiveProvider
      // 先 cancel 再 dispose，所以 token 已 cancelled 意味着再写 picker 会覆盖新激活
      // provider 刚设置的状态（如重新输入 '>' 时命令列表被文件结果覆盖）。
      if (token.isCancellationRequested) return
      const mySeq = ++seq
      fallbackCts?.dispose(true)
      fallbackCts = undefined
      if (searchTimer !== undefined) {
        clearTimeout(searchTimer)
        searchTimer = undefined
      }
      localRows = undefined
      fallbackRows = undefined
      fallbackPending = false
      renderedRows = []
      exactPick = undefined
      const pattern = value.trim()
      if (pattern.length === 0) {
        picker.busy = false
        picker.items = emptyQueryItems()
        return
      }
      if (allFiles === undefined) {
        // Listing not warmed yet: keep the spinner, but don't leave the user
        // staring at it — editor hits filter instantly, and a path-shaped query
        // is probed with a single stat (the warm-up below re-runs the current
        // query once files land, superseding these interim results).
        picker.busy = true
        publishRows(candidateRows(pattern), mySeq)
        void prependExactPathMatch(pattern, mySeq)
        return
      }
      // 便宜路径零延迟：同步内存过滤是微秒级，是这个 picker 的核心体验。注意
      // 防抖窗内不更新 lastCompleted，所以窗内后续击键仍走贵判定（只重置计时器）；
      // 停顿后扫描完成才写入窄池——"输入→停顿→收窄→继续输入"时后续扩展字符落回
      // 同步快路径，这正是收窄机制与防抖互补的地方。
      const pool = candidatePool(pattern)
      if (listingComplete && pool.length <= SYNC_FILTER_LIMIT) {
        runSearchNow(pattern, mySeq)
        return
      }
      // 贵路径（大池分块扫描 / 需要主进程兜底搜索）：输入停顿后才启动。busy 在
      // 等待期就点亮；先把列表换成当前 query 的同步 editor 命中——等的是防抖窗，
      // 不能让按回车的用户打开一个不属于当前 query 的上轮项（面板的
      // filterExternally 不过滤，残留行可被直接接受）。editor 命中为空也不退回
      // 上轮结果：input 列表按"这份清单就是这个 query 的现状"理解，静默拖旧
      // 结果比显示空更误导。
      picker.busy = true
      publishRows(candidateRows(pattern), mySeq)
      searchTimer = setTimeout(() => {
        searchTimer = undefined
        if (mySeq !== seq || token.isCancellationRequested) return
        runSearchNow(pattern, mySeq)
      }, SEARCH_DEBOUNCE_MS)
    }

    disposables.add(picker.onDidChangeValue(runSearch))
    disposables.add(
      picker.onDidAccept((items) => {
        const pick = items[0]
        const target = resolveOpenTarget(picker.keyMods)
        picker.hide()
        this._acceptPick(pick, { addRecent: true, pinned: true, target })
      }),
    )
    disposables.add(toDisposable(() => seq++))

    // Editor picks are available synchronously — seed them before the async
    // recent-files list lands.
    if (picker.value.trim().length === 0) picker.items = emptyQueryItems()

    // Warm the full listing once (watcher-invalidated cache shared with
    // @-mention). Seed from the previous listing first — even a stale one beats
    // an empty picker — then revalidate in the background and re-run the
    // current query when fresh files land, so an early keystroke isn't lost.
    const cachedListing = peekWorkspaceFiles(root, filter, focus)
    allFiles = cachedListing?.entries
    listingComplete = cachedListing?.complete ?? true
    if (picker.value.trim().length > 0) {
      if (allFiles === undefined) picker.busy = true
      else runSearch(picker.value)
    }
    void loadWorkspaceFiles(root, this._fileSearch, filter, token, focus)
      .then((listing) => {
        if (token.isCancellationRequested) return
        allFiles = listing.entries
        listingComplete = listing.complete
        // The fresh listing may contain files the stale scan never saw — the
        // narrowing pool must not survive it.
        lastCompleted = undefined
        if (picker.value.trim().length > 0) runSearch(picker.value)
      })
      // Closing the picker cancels the walk — rejection is the normal path.
      .catch(() => undefined)

    void this._recentFiles
      .getAll()
      .then((recent) => {
        if (token.isCancellationRequested) return
        // Show all recent files (in-workspace shown by relative path, others by
        // full fsPath) so this picker fully subsumes "Open Recent File…". The
        // same candidates also participate in filtering, so recents outside the
        // workspace or outside a truncated listing stay findable by name.
        const candidates = this._buildRecentFileCandidates(
          root,
          recent,
          editorCandidateKeys,
          poolRelPathByPickId,
        )
        for (const cand of candidates) {
          recentRankByKey.set(cand.key, recentRankByKey.size)
        }
        recentFileCandidates = candidates
        if (picker.value.trim().length === 0) {
          picker.items = emptyQueryItems()
        } else if (candidates.length > 0) {
          // Ranks changed after the first filter pass; re-run the live query so
          // the just-arrived recents join the top section.
          runSearch(picker.value)
        }
      })
      .catch(() => undefined)
  }

  private _provideRecentOnly(
    picker: IQuickPick<IQuickPickItem>,
    options: IQuickAccessProviderRunOptions,
  ): void {
    const { disposables, token } = options
    picker.matchOnDescription = true
    // Keep the provider order (editors → views by MRU → recent files) rather
    // than letting the panel re-sort alphabetically. fuzzyKeepOrder still filters
    // as the user types but skips the score/MRU sort, so view recency survives.
    picker.filterMode = 'fuzzyKeepOrder'
    picker.placeholder = localize('quickInput.openRecentFile.placeholder', 'Open Recent File…')

    const editorCandidates = this._buildEditorCandidates(undefined)
    // Panel-side filtering here (no `filterExternally`), so views are part of the
    // item list rather than appearing only once a query is typed. Harmless with
    // no workspace open: the list is short, and views are then the main thing
    // worth switching to. Editors and views interleave by recency (mirroring the
    // workspace branch), then recent files follow.
    const viewCandidates = this._buildViewCandidates()
    const headPickByKey = new Map<string, IQuickPickItem>()
    for (const c of [...editorCandidates, ...viewCandidates]) headPickByKey.set(c.key, c.pick)

    const interleavedHead = (): IQuickPickItem[] => {
      const seen = new Set<string>()
      const out: IQuickPickItem[] = []
      for (const target of this._recentTargets.getRecentTargets({
        includeClosedEditors: true,
      })) {
        const key = recentTargetKey(this._uriIdentity, target)
        if (seen.has(key)) continue
        const pick = headPickByKey.get(key)
        if (!pick) continue
        seen.add(key)
        out.push(pick)
      }
      for (const [key, pick] of headPickByKey) {
        if (!seen.has(key)) out.push(pick)
      }
      return out
    }

    disposables.add(
      picker.onDidAccept((items) => {
        const pick = items[0]
        const target = resolveOpenTarget(picker.keyMods)
        picker.hide()
        this._acceptPick(pick, { addRecent: false, pinned: false, target })
      }),
    )

    void this._recentFiles.getAll().then((all) => {
      if (token.isCancellationRequested) return
      const headKeys = new Set(headPickByKey.keys())
      const recentPicks = all
        .map((f) => ({
          id: f.uri.toString(),
          label: f.name,
          description: displayPath(f.uri),
          iconId: resourceIconId(f.uri),
        }))
        .filter((it) => !headKeys.has(identityKey(this._uriIdentity, it.id)))
      picker.items = [...interleavedHead(), ...recentPicks]
    })
  }
}
