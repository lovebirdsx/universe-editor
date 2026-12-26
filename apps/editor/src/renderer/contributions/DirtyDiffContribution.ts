/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  DirtyDiffContribution — VSCode-style "dirty diff" decorations. For the active
 *  file editor it diffs the current document against its HEAD revision and
 *  paints the change regions on three surfaces: coloured bars in the left gutter
 *  (green = added, blue = modified, red triangle = deleted), matching marks in
 *  the right overview ruler, and matching bars in the minimap gutter. Which
 *  surfaces are painted follows the `scm.diffDecorations` setting (VSCode parity).
 *  HEAD content comes from the owning SCM provider's
 *  `<providerId>.getHeadContent` contributed command (git / perforce); the diff
 *  itself runs in-renderer. When several providers own the file, the one the SCM
 *  view has selected wins (see resolveScmProviderId).
 *
 *  Clicking a gutter bar opens an inline peek (InlineDirtyDiffController) showing
 *  that change's HEAD ↔ current line diff plus Revert / Stage / Open Changes /
 *  navigation actions, mirroring VSCode's QuickDiffWidget.
 *
 *  HEAD content is cached per path (pre-split into diff lines) and only
 *  invalidated when the SCM model changes (commit / stage / discard); plain
 *  edits re-diff against the cached HEAD without hitting git. Re-diffs are
 *  driven through a 200ms ThrottledDelayer and skipped entirely when either
 *  side exceeds the 50MB model-sync limit — both VSCode parity (its
 *  quickDiffModel throttles the same way and gates on isTooLargeForSyncing).
 *--------------------------------------------------------------------------------------------*/

import {
  CommandsRegistry,
  Disposable,
  DisposableStore,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorService,
  ILoggerService,
  IThemeService,
  IWorkspaceService,
  ThrottledDelayer,
  autorun,
  type IContextKey,
  type ILogger,
  type URI,
  type IWorkbenchContribution,
} from '@universe-editor/platform'
import { dirtyDiffCommandId } from '@universe-editor/extensions-common'
import { OpenChangesAction } from '../actions/dirtyDiffActions.js'
import { FileEditorInput } from '../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { IDirtyDiffNavigationService } from '../services/scm/DirtyDiffNavigationService.js'
import { IScmDecorationsService, scmPathKey } from '../services/scm/ScmDecorationsService.js'
import { scmHostPath } from '../services/scm/scmHostPath.js'
import { currentRemoteAuthority } from '../services/remote/windowRemoteAuthority.js'
import {
  IScmService,
  resolveScmProviderId,
  resolveScmSourceControl,
} from '../services/extensions/ScmService.js'
import { scmViewState } from '../workbench/scm/scmViewState.js'
import { MonacoLoader, type monaco } from '../workbench/editor/monaco/MonacoLoader.js'
import { recordPerfPhase } from '../services/performance/perfPhases.js'
import { BoundedCache } from '../services/memory/boundedCache.js'
import { IMemoryPressureService } from '../services/memory/memoryPressureService.js'
import { MemoryPressureLevel } from '../services/memory/memoryPressureLevels.js'
import { normalizeColor } from '../services/themes/colorThemeData.js'
import { InlineDirtyDiffController } from '../workbench/scm/dirtyDiff/InlineDirtyDiffController.js'
import {
  DirtyDiffPeekRegistry,
  type IDirtyDiffPeekHost,
} from '../workbench/scm/dirtyDiff/DirtyDiffPeekRegistry.js'
import {
  DIRTY_DIFF_MINIMAP_COLOR_IDS,
  DIRTY_DIFF_OVERVIEW_RULER_COLOR_IDS,
  buildDirtyDiffDecorationSpec,
  computeDirtyDiffRegionsFromLines,
  computeScmHeadCacheInvalidation,
  resolveDirtyDiffDecorationsVisibility,
  toDiffLines,
  trimTrailingEmptyLine,
  type DirtyDiffDecorationColorsByKind,
  type DirtyDiffDecorationVisibility,
  type DirtyDiffDecorationsMode,
  type DirtyDiffKind,
  type DirtyDiffRegion,
  type ScmHeadCacheInvalidation,
  type ScmHeadSnapshot,
  type ScmProviderHeadState,
} from './dirtyDiff.js'

/** Context key VSCode names `dirtyDiffVisible`; gates the Esc close keybinding. */
export const DIRTY_DIFF_PEEK_VISIBLE = 'dirtyDiffPeekVisible'

/**
 * VSCode parity: its dirty diff refuses models over TextModel._MODEL_SYNC_LIMIT
 * (50 MB) on either side (`canComputeDirtyDiff` → `isTooLargeForSyncing`) and
 * shows no marks. Value in UTF-16 code units, same as `getValueLength()`.
 */
const MODEL_SYNC_LIMIT = 50 * 1024 * 1024

/** VSCode parity: DirtyDiffModel drives re-diffs through a 200ms ThrottledDelayer. */
const DIFF_DELAY_MS = 200

interface HeadContent {
  readonly text: string
  /** Pre-split diff shape, computed once per cache entry — the per-refresh hot path must not re-split a huge HEAD. */
  readonly lines: readonly string[]
}

/** In-flight HEAD fetch, tagged with the cache epoch and command mode so a
 *  baseline switch never reuses a fetch started under the previous mode. */
interface InflightHead {
  readonly epoch: number
  readonly mode: string
  promise: Promise<HeadContent | null>
}

/** Cache key for HEAD content: provider-slotted so a mid-flight fetch from the
 *  previously-selected provider lands in its own slot and never cross-talks. */
function headCacheKey(providerId: string | undefined, path: string): string {
  return `${providerId ?? ''}\n${path}`
}

/**
 * Entry and byte caps for the HEAD cache. Each entry is a whole file's HEAD text plus
 * its pre-split lines — two copies, so a single 10MB file costs ~40MB of UTF-16.
 * Entries were only ever dropped when the SCM snapshot moved, which on a repo nobody
 * commits to means never: the cache grew with every file the user opened.
 */
const MAX_HEAD_CACHE_ENTRIES = 32
const MAX_HEAD_CACHE_BYTES = 64 * 1024 * 1024

/** `null` marks "no HEAD revision" and costs nothing; only real content is charged. */
function measureHeadContent(head: HeadContent | null): number {
  if (!head) return 0
  let bytes = head.text.length * 2
  for (const line of head.lines) bytes += line.length * 2
  return bytes
}

/**
 * Fallback marks colors, used only when the active theme resolves nothing for the
 * registered ids (they always have registry defaults, so this is belt-and-braces).
 * Upper-case to match `normalizeColor`'s output.
 */
const FALLBACK_COLORS: Readonly<Record<DirtyDiffKind, string>> = {
  added: '#2EA043',
  modified: '#0C7D9D',
  deleted: '#C74E39',
}

const DIFF_DECORATIONS_SETTING = 'scm.diffDecorations'

export class DirtyDiffContribution
  extends Disposable
  implements IWorkbenchContribution, IDirtyDiffPeekHost
{
  private _decorations: monaco.editor.IEditorDecorationsCollection | undefined
  private _activeEditor: monaco.editor.IStandaloneCodeEditor | undefined
  private _activeResource: URI | undefined
  private _activePath: string | undefined
  private _controller: InlineDirtyDiffController | undefined
  private _regions: readonly DirtyDiffRegion[] = []
  private _headText = ''
  /** Concrete hex per kind, re-resolved on every theme change (see _resolveColors). */
  private _colors: DirtyDiffDecorationColorsByKind
  /** Which surfaces `scm.diffDecorations` currently enables. */
  private _visibility: DirtyDiffDecorationVisibility
  /** Set on gutter mousedown, consumed on the matching mouseup (VSCode parity). */
  private _mouseDownLine: number | undefined
  private readonly _peekVisible: IContextKey<boolean>

  private readonly _editorStore = this._register(new DisposableStore())
  private readonly _registryStore = this._register(new DisposableStore())
  /** VSCode parity: coalesce per-keystroke refreshes; a running diff never overlaps the next. */
  private readonly _diffDelayer = this._register(new ThrottledDelayer<void>(DIFF_DELAY_MS))
  private readonly _logger: ILogger
  /** Paths already reported as over the sync limit — log the skip once, not per keystroke. */
  private readonly _tooLargeLogged = new Set<string>()

  /** HEAD content per provider+path slot; null = no HEAD revision (new file). */
  private readonly _headCache = new BoundedCache<HeadContent | null>(
    measureHeadContent,
    MAX_HEAD_CACHE_ENTRIES,
    MAX_HEAD_CACHE_BYTES,
  )
  private readonly _inflight = new Map<string, InflightHead>()
  /** Bumped on every cache invalidation so an in-flight fetch started before
   *  it resolves without writing its stale content back into the cache. */
  private _headCacheEpoch = 0
  /** Monotonic refresh token: a refresh superseded by a newer one (or by an
   *  invalidation) must not render its stale diff. */
  private _refreshSeq = 0
  /** Last SCM snapshot (files + per-provider HEAD revisions), for HEAD-cache invalidation. */
  private _prevScmSnapshot: ScmHeadSnapshot | undefined

  constructor(
    @IEditorService editorService: IEditorService,
    @ICommandService private readonly _commandService: ICommandService,
    @IScmDecorationsService scmDecorationsService: IScmDecorationsService,
    @IDirtyDiffNavigationService private readonly _navigation: IDirtyDiffNavigationService,
    @IContextKeyService contextKeyService: IContextKeyService,
    @IScmService private readonly _scm: IScmService,
    @ILoggerService loggerService: ILoggerService,
    @IThemeService private readonly _themeService: IThemeService,
    @IConfigurationService private readonly _configurationService: IConfigurationService,
    @IWorkspaceService private readonly _workspace: IWorkspaceService,
    @IMemoryPressureService memoryPressure: IMemoryPressureService,
  ) {
    super()

    this._colors = this._resolveColors()
    this._visibility = this._resolveVisibility()

    // Registered here rather than by MemoryPressureContribution: the cache is private
    // to this class, and the caps above only bound the steady state — under real heap
    // pressure the HEAD text of the file being edited is worth giving up too, since
    // the next refresh re-fetches it in one round trip.
    this._register(
      memoryPressure.registerReleaser({
        id: 'dirtyDiff.headCache',
        release: (level) =>
          this._headCache.releaseTo(
            level === MemoryPressureLevel.Critical ? 0 : Math.floor(MAX_HEAD_CACHE_BYTES / 2),
          ),
      }),
    )

    this._logger = loggerService.createLogger({ id: 'dirtyDiff', name: 'Dirty Diff' })
    this._peekVisible = contextKeyService.createKey<boolean>(DIRTY_DIFF_PEEK_VISIBLE, false)
    DirtyDiffPeekRegistry.setHost(this)
    this._register({ dispose: () => DirtyDiffPeekRegistry.clearHost(this) })

    this._register(
      autorun((r) => {
        const active = editorService.activeEditor.read(r)
        if (active instanceof FileEditorInput) {
          this._bind(active)
        } else {
          this._clear()
        }
      }),
    )

    // SCM changed (a `git status` refresh) → some files' HEAD revision may differ
    // now. Invalidation is decided per provider from the reported HEAD commit
    // (computeScmHeadCacheInvalidation). Both the decorations and each provider's
    // headRevision are observed here so the decision re-runs when either lands:
    // resourceStates and headRevision are separate wire calls and may arrive a
    // tick apart (at most a momentary stale diff in between, final state correct).
    this._register(
      autorun((r) => {
        const snapshot = scmDecorationsService.decorations.read(r)
        const heads = new Map<number, ScmProviderHeadState>()
        for (const sc of this._scm.sourceControls.read(r)) {
          heads.set(sc.handle, {
            providerId: sc.id,
            headRevision: sc.headRevision.read(r),
            baselineHash: sc.baseline.read(r)?.hash,
          })
        }
        const prev = this._prevScmSnapshot
        this._prevScmSnapshot = { files: snapshot.files, heads }
        if (prev === undefined) return
        this._applyInvalidation(computeScmHeadCacheInvalidation(prev, this._prevScmSnapshot))
      }),
    )

    // Switching the SCM view's selected repo re-arbitrates which provider owns
    // the active file; old decorations stay until the new provider's HEAD is in,
    // so the gutter never flashes empty. The per-provider cache slots survive,
    // so switching back doesn't re-hit the extension host.
    this._register(
      autorun((r) => {
        scmViewState.selectedRepo.read(r)
        if (this._activePath) this._triggerRefresh()
      }),
    )

    // Provider registration also re-arbitrates: at startup the restored
    // selectedRepo can point at a provider whose source control doesn't exist
    // yet (extensions activate one by one), so arbitration falls back to the
    // longest-prefix owner until it registers. (Same trigger as blame; the
    // decorations observer above only fires once the provider has resources.)
    this._register(
      autorun((r) => {
        this._scm.sourceControls.read(r)
        if (this._activePath) this._triggerRefresh()
      }),
    )

    // The colors handed to monaco are concrete hex snapshots, so a theme switch
    // must re-resolve them AND re-apply the decorations. Monaco's own color-cache
    // invalidation only walks `getOverviewRulerDecorations()`, so a mark that is
    // minimap-only (scm.diffDecorations === 'minimap') would never be refreshed.
    this._register(
      this._themeService.onDidColorThemeChange(() => {
        this._colors = this._resolveColors()
        this._applyDecorations()
      }),
    )

    this._register(
      this._configurationService.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(DIFF_DECORATIONS_SETTING)) return
        this._visibility = this._resolveVisibility()
        this._applyDecorations()
      }),
    )

    this._register({ dispose: () => this._clear() })
  }

  /** Resolve the per-kind marks colors from the active theme (concrete hex, never a ThemeColor ref). */
  private _resolveColors(): DirtyDiffDecorationColorsByKind {
    const theme = this._themeService.getColorTheme()
    const forKind = (kind: DirtyDiffKind) => ({
      overviewRuler:
        normalizeColor(theme.getColor(DIRTY_DIFF_OVERVIEW_RULER_COLOR_IDS[kind])) ??
        FALLBACK_COLORS[kind],
      minimap:
        normalizeColor(theme.getColor(DIRTY_DIFF_MINIMAP_COLOR_IDS[kind])) ?? FALLBACK_COLORS[kind],
    })
    return { added: forKind('added'), modified: forKind('modified'), deleted: forKind('deleted') }
  }

  private _resolveVisibility(): DirtyDiffDecorationVisibility {
    return resolveDirtyDiffDecorationsVisibility(
      this._configurationService.get<DirtyDiffDecorationsMode>(DIFF_DECORATIONS_SETTING),
    )
  }

  private _bind(input: FileEditorInput): void {
    // Every downstream use of _activePath (provider arbitration, getHeadContent,
    // cache keys) speaks SCM-host paths, so an off-host editor (a local file in a
    // remote window) gets no dirty diff at all rather than a client path the
    // remote git would misread as its own.
    const hostPath = scmHostPath(input.resource, currentRemoteAuthority(this._workspace.current))
    if (hostPath === undefined) {
      this._clear()
      return
    }
    this._activeResource = input.resource
    this._activePath = hostPath
    // The new document's diff is async (throttled + a HEAD fetch), so drop the
    // previous file's regions right away: until `_render` publishes fresh ones,
    // any repaint (theme / setting change) would paint stale line numbers here.
    this._regions = []
    this._navigation.setState({ resource: input.resource, headContent: undefined, regions: [] })
    this._editorStore.clear()
    this._registryStore.clear()

    const attach = (): void => {
      this._editorStore.clear()
      const editor = FileEditorRegistry.get(input)
      this._activeEditor = editor
      this._decorations = editor?.createDecorationsCollection()
      this._controller = undefined
      if (!editor) return

      this._controller = this._editorStore.add(
        new InlineDirtyDiffController(editor, {
          onRevert: (region) => this._revert(region),
          onStage: (region) => void this._stage(region),
          onOpenChanges: () => void this._openChanges(),
          canRevert: () => this._activeBaselineHash() === undefined,
          canStage: () => this._activeProviderSupportsStage(),
        }),
      )

      const model = editor.getModel()
      if (model) {
        this._editorStore.add(model.onDidChangeContent(() => this._triggerRefresh()))
      }
      this._editorStore.add(editor.onMouseDown((e) => this._onMouseDown(e)))
      this._editorStore.add(editor.onMouseUp((e) => this._onMouseUp(e)))
      this._triggerRefresh()
    }

    attach()
    this._registryStore.add(
      FileEditorRegistry.onDidChange((changed) => {
        if (changed === input) attach()
      }),
    )
  }

  /**
   * Schedule a re-diff through the throttled delayer. A superseded trigger's
   * promise rejects with CancellationError — expected, swallowed.
   */
  private _triggerRefresh(): void {
    void this._diffDelayer.trigger(() => this._refreshNow()).catch(() => undefined)
  }

  private async _refreshNow(): Promise<void> {
    const editor = this._activeEditor
    const resource = this._activeResource
    const path = this._activePath
    if (!editor || !resource || !path) return
    const model = editor.getModel()
    if (!model) return

    // VSCode parity: no dirty diff at all when either side exceeds the model
    // sync limit — it never diffs what it wouldn't sync to a worker.
    if (model.getValueLength() > MODEL_SYNC_LIMIT) {
      this._skipTooLarge(resource, path, 'buffer')
      return
    }

    const refreshSeq = ++this._refreshSeq
    const epoch = this._headCacheEpoch
    const head = await this._getHead(path)
    if (
      refreshSeq !== this._refreshSeq ||
      epoch !== this._headCacheEpoch ||
      this._activeEditor !== editor ||
      this._activeResource !== resource ||
      this._activePath !== path
    )
      return
    const liveModel = editor.getModel()
    if (!liveModel) return
    // No HEAD revision means the file is outside the repo (not a workspace file)
    // or untracked / brand new — VSCode shows no dirty-diff marks for either.
    if (head === null) {
      this._headText = ''
      this._render(resource, null, [])
      this.closePeek()
      return
    }
    if (head.text.length > MODEL_SYNC_LIMIT) {
      this._skipTooLarge(resource, path, 'HEAD')
      return
    }
    this._headText = head.text
    const startedAt = performance.now()
    const { bufferLines, regions } = recordPerfPhase('dirtyDiff.compute', () => {
      const lines = trimTrailingEmptyLine(liveModel.getLinesContent())
      return { bufferLines: lines, regions: computeDirtyDiffRegionsFromLines(head.lines, lines) }
    })
    const elapsed = performance.now() - startedAt
    if (elapsed > 50) {
      this._logger.debug(
        `dirty diff for ${path}: ${bufferLines.length} lines, ${regions.length} regions in ${Math.round(elapsed)}ms`,
      )
    }
    this._render(resource, head.text, regions)
    if (this._controller?.isOpen) this._controller.refresh(regions, head.text)
  }

  private _skipTooLarge(resource: URI, path: string, side: 'buffer' | 'HEAD'): void {
    if (!this._tooLargeLogged.has(path)) {
      this._tooLargeLogged.add(path)
      this._logger.info(
        `dirty diff disabled for ${path}: ${side} exceeds the ${MODEL_SYNC_LIMIT / 1024 / 1024}MB sync limit (VSCode parity)`,
      )
    }
    this._headText = ''
    this._render(resource, null, [])
    this.closePeek()
  }

  private _resolveProviderId(path: string): string | undefined {
    return resolveScmProviderId(
      this._scm.sourceControls.get(),
      path,
      scmViewState.selectedRepo.get(),
    )
  }

  /** Active baseline commit hash of the source control owning `path`, if any. */
  private _baselineHashFor(path: string): string | undefined {
    return resolveScmSourceControl(
      this._scm.sourceControls.get(),
      path,
      scmViewState.selectedRepo.get(),
    )?.baseline.get()?.hash
  }

  private _activeBaselineHash(): string | undefined {
    const path = this._activePath
    return path ? this._baselineHashFor(path) : undefined
  }

  /** Drop the HEAD-cache slots for the given `scmPathKey`s (across all providers). */
  private _invalidateHeadCache(paths: ReadonlySet<string>): void {
    if (paths.size === 0) return
    this._headCacheEpoch++
    for (const key of [...this._headCache.keys()]) {
      const nl = key.indexOf('\n')
      if (nl !== -1 && paths.has(scmPathKey(key.slice(nl + 1)))) {
        this._headCache.delete(key)
      }
    }
    for (const key of [...this._inflight.keys()]) {
      const nl = key.indexOf('\n')
      if (nl !== -1 && paths.has(scmPathKey(key.slice(nl + 1)))) {
        this._inflight.delete(key)
      }
    }
  }

  /** Drop every HEAD-cache slot whose provider matches `providerId` (key prefix). */
  private _invalidateProviderHeadCache(providerId: string): void {
    this._headCacheEpoch++
    const prefix = `${providerId}\n`
    for (const key of [...this._headCache.keys()]) {
      if (key.startsWith(prefix)) this._headCache.delete(key)
    }
    for (const key of [...this._inflight.keys()]) {
      if (key.startsWith(prefix)) this._inflight.delete(key)
    }
  }

  private _applyInvalidation(decision: ScmHeadCacheInvalidation): void {
    if (decision.full) {
      this._logger.debug('scm changed → full HEAD-cache invalidation')
      this._headCache.clear()
      this._headCacheEpoch++
      this._inflight.clear()
      if (this._activePath) this._triggerRefresh()
      return
    }
    let activeAffected = false
    const activeProvider = this._activePath ? this._resolveProviderId(this._activePath) : undefined
    for (const providerId of decision.providerIds) {
      this._logger.debug(`scm HEAD moved → invalidate provider ${providerId}`)
      this._invalidateProviderHeadCache(providerId)
      if (activeProvider === providerId) activeAffected = true
    }
    if (decision.paths.size > 0) {
      this._logger.debug(`scm files changed → invalidate ${decision.paths.size} file(s)`)
      this._invalidateHeadCache(decision.paths)
      if (this._activePath && decision.paths.has(scmPathKey(this._activePath))) {
        activeAffected = true
      }
    }
    if (activeAffected && this._activePath) this._triggerRefresh()
  }

  private _getHead(path: string): Promise<HeadContent | null> {
    const providerId = this._resolveProviderId(path)
    const key = headCacheKey(providerId, path)
    if (this._headCache.has(key)) return Promise.resolve(this._headCache.get(key) ?? null)

    if (!providerId) {
      // No SCM provider owns this path — no baseline, no dirty-diff.
      this._headCache.set(key, null)
      return Promise.resolve(null)
    }

    // In baseline mode diff against the chosen commit; otherwise HEAD. Kept as a
    // separate provider capability so Session Changes' HEAD lookups are untouched.
    const baseline = this._baselineHashFor(path)
    const capability = baseline !== undefined ? 'getBaselineContent' : 'getHeadContent'
    const mode = baseline !== undefined ? `baseline:${baseline}` : 'head'
    const epoch = this._headCacheEpoch
    const existing = this._inflight.get(key)
    if (existing && existing.epoch === epoch && existing.mode === mode) return existing.promise

    const entry: InflightHead = { epoch, mode, promise: Promise.resolve(null) }
    const promise = this._commandService
      .executeCommand<string | null>(dirtyDiffCommandId(providerId, capability), path)
      .then((r) => {
        if (this._inflight.get(key) === entry) this._inflight.delete(key)
        // `undefined` = command not registered yet (extension host activating);
        // don't cache so a later edit retries. `null` = no HEAD revision; cache it.
        if (r === undefined) return null
        const head: HeadContent | null = r === null ? null : { text: r, lines: toDiffLines(r) }
        if (epoch === this._headCacheEpoch) this._headCache.set(key, head)
        return head
      })
      .catch(() => {
        if (this._inflight.get(key) === entry) this._inflight.delete(key)
        return null
      })
    entry.promise = promise
    this._inflight.set(key, entry)
    return promise
  }

  /**
   * Publish a fresh diff result: the only place that writes `_regions` alongside
   * the navigation state. Theme / setting changes re-paint through
   * {@link _applyDecorations} alone so they never disturb navigation.
   * (`_bind` / `_clear` also reset `_regions`, but only ever to empty.)
   */
  private _render(
    resource: URI,
    headContent: string | null,
    regions: readonly DirtyDiffRegion[],
  ): void {
    this._regions = regions
    this._navigation.setState({ resource, headContent, regions })
    this._applyDecorations()
  }

  /** Paint `_regions` with the current colors / visibility. Idempotent, no side effects. */
  private _applyDecorations(): void {
    const collection = this._decorations
    if (!collection) return
    const regions = this._regions
    const { gutter, overview, minimap } = this._visibility
    // `scm.diffDecorations: none` — nothing would be drawn, so don't materialise
    // an invisible whole-line decoration per region.
    if (regions.length === 0 || (!gutter && !overview && !minimap)) {
      collection.clear()
      return
    }
    const m = MonacoLoader.get()
    collection.set(
      regions.map((region) => {
        const spec = buildDirtyDiffDecorationSpec(
          region.kind,
          this._colors[region.kind],
          this._visibility,
        )
        return {
          range: new m.Range(region.startLine, 1, region.endLine, 1),
          options: {
            isWholeLine: spec.isWholeLine,
            ...(spec.linesDecorationsClassName !== undefined
              ? { linesDecorationsClassName: spec.linesDecorationsClassName }
              : {}),
            ...(spec.overviewRulerColor !== undefined
              ? {
                  overviewRuler: {
                    color: spec.overviewRulerColor,
                    position: m.editor.OverviewRulerLane.Left,
                  },
                }
              : {}),
            ...(spec.minimapColor !== undefined
              ? {
                  minimap: {
                    color: spec.minimapColor,
                    position: m.editor.MinimapPosition.Gutter,
                  },
                }
              : {}),
          },
        }
      }),
    )
  }

  private _onMouseDown(e: monaco.editor.IEditorMouseEvent): void {
    this._mouseDownLine = undefined
    const m = MonacoLoader.peek()
    if (!m) return
    const target = e.target
    if (target.type !== m.editor.MouseTargetType.GUTTER_LINE_DECORATIONS) return
    const el = target.element
    if (!el || el.className.indexOf('dirty-diff-gutter') < 0) return
    const line = target.position?.lineNumber
    if (line === undefined) return
    this._mouseDownLine = line
  }

  private _onMouseUp(e: monaco.editor.IEditorMouseEvent): void {
    const downLine = this._mouseDownLine
    this._mouseDownLine = undefined
    if (downLine === undefined) return
    const line = e.target.position?.lineNumber
    if (line === undefined || line !== downLine) return

    const index = this._regions.findIndex((r) => r.startLine <= line && r.endLine >= line)
    if (index === -1) return

    // Clicking the change whose peek is already open toggles it closed (VSCode).
    if (this._controller?.isOpen && this._controller.index === index) {
      this.closePeek()
      return
    }
    this._openPeekAtIndex(index)
  }

  private _openPeekAtIndex(index: number): boolean {
    if (!this._controller) return false
    this._controller.show(this._regions, index, this._headText)
    this._peekVisible.set(this._controller.isOpen)
    return this._controller.isOpen
  }

  // -- IDirtyDiffPeekHost (Esc keybinding / "show change" command / E2E probe) --

  /**
   * Open (or move) the peek to the change containing `line`; if none contains it,
   * the first change at or after `line`, else the last — mirroring VSCode's
   * "show change at cursor".
   */
  openAtLine(line: number): boolean {
    if (this._regions.length === 0) return false
    let index = this._regions.findIndex((r) => r.startLine <= line && r.endLine >= line)
    if (index === -1) index = this._regions.findIndex((r) => r.startLine >= line)
    if (index === -1) index = this._regions.length - 1
    return this._openPeekAtIndex(index)
  }

  closePeek(): void {
    this._controller?.close()
    this._peekVisible.set(false)
  }

  isPeekOpen(): boolean {
    return this._controller?.isOpen ?? false
  }

  getPeekPanelHeightPx(): number | undefined {
    return this._controller?.panelHeightPx
  }

  getPeekMaxHeightPx(): number | undefined {
    return this._controller?.maxHeightPx
  }

  resizePeekByPx(deltaPx: number): number | undefined {
    return this._controller?.resizeByPx(deltaPx)
  }

  /** Restore a region's current lines to their HEAD content — undoable model edit. */
  private _revert(region: DirtyDiffRegion): void {
    if (this._activeBaselineHash() !== undefined) return
    const editor = this._activeEditor
    const model = editor?.getModel()
    if (!editor || !model) return
    const m = MonacoLoader.get()

    const headLines =
      region.originalEndLine < region.originalStartLine
        ? []
        : this._headText
            .replace(/\r\n/g, '\n')
            .split('\n')
            .slice(region.originalStartLine - 1, region.originalEndLine)
    const replacement = headLines.join('\n')
    const lineCount = model.getLineCount()

    let range: monaco.Range
    let text: string
    if (region.kind === 'deleted') {
      // Re-insert the removed HEAD lines after the anchor line (or at the top of
      // the file when the deletion was the original first line).
      const atTop = region.originalStartLine === 1
      if (atTop) {
        range = new m.Range(1, 1, 1, 1)
        text = `${replacement}\n`
      } else {
        const anchor = region.startLine
        range = new m.Range(
          anchor,
          model.getLineMaxColumn(anchor),
          anchor,
          model.getLineMaxColumn(anchor),
        )
        text = `\n${replacement}`
      }
    } else if (region.endLine < lineCount) {
      range = new m.Range(region.startLine, 1, region.endLine + 1, 1)
      text = replacement === '' ? '' : `${replacement}\n`
    } else {
      range = new m.Range(
        region.startLine,
        1,
        region.endLine,
        model.getLineMaxColumn(region.endLine),
      )
      text = replacement
    }

    editor.pushUndoStop()
    editor.executeEdits('dirtyDiff.revert', [{ range, text, forceMoveMarkers: true }])
    editor.pushUndoStop()
    this.closePeek()
  }

  private async _stage(region: DirtyDiffRegion): Promise<void> {
    if (this._activeBaselineHash() !== undefined) return
    const path = this._activePath
    if (!path) return
    const providerId = this._resolveProviderId(path)
    if (!providerId) return
    // Persist edits to disk first: stage-hunk diffs the index against the
    // working-tree FILE, so unsaved buffer changes would be invisible to git.
    await this._commandService.executeCommand('workbench.action.files.save').catch(() => undefined)
    await this._commandService
      .executeCommand(
        dirtyDiffCommandId(providerId, 'stageChange'),
        path,
        region.startLine,
        region.endLine,
      )
      .catch(() => undefined)
    this.closePeek()
  }

  private async _openChanges(): Promise<void> {
    const resource = this._activeResource
    if (!resource) return
    await this._commandService
      .executeCommand(OpenChangesAction.ID, resource, { pinned: true })
      .catch(() => undefined)
  }

  /** Whether the SCM provider owning the active file implements per-hunk staging.
   *  Providers without a staging area (Perforce) don't register the command, so
   *  the Stage action is hidden. */
  private _activeProviderSupportsStage(): boolean {
    if (this._activeBaselineHash() !== undefined) return false
    const path = this._activePath
    if (!path) return false
    const providerId = this._resolveProviderId(path)
    if (!providerId) return false
    return CommandsRegistry.getCommand(dirtyDiffCommandId(providerId, 'stageChange')) !== undefined
  }

  private _clear(): void {
    this._diffDelayer.cancel()
    this._navigation.setState({ resource: undefined, headContent: undefined, regions: [] })
    this._regions = []
    this._headText = ''
    this._mouseDownLine = undefined
    this._peekVisible.set(false)
    this._editorStore.clear()
    this._registryStore.clear()
    this._decorations?.clear()
    this._decorations = undefined
    this._activeEditor = undefined
    this._activeResource = undefined
    this._activePath = undefined
    this._controller = undefined
  }
}
