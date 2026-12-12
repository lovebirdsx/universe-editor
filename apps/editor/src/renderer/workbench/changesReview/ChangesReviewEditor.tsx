import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileDiff,
  FoldVertical,
  RefreshCw,
  UnfoldVertical,
} from 'lucide-react'
import {
  CommandsRegistry,
  Event,
  ICommandService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  IFileService,
  IInstantiationService,
  ILoggerService,
  INotificationService,
  IUriIdentityService,
  IWorkspaceService,
  Severity,
  URI,
  fsPathToWorkspaceUri,
  localize,
  observableValue,
  waitForCommand,
  type IEditorInput,
  type IObservable,
} from '@universe-editor/platform'
import {
  MAX_REVIEW_CONTENT_BYTES,
  SwarmCommands,
  classifyChangeTextPair,
  commitFileDiffContentCommand,
  mergeChangeContentSides,
  type ChangeSideContent,
  type CommitFileDiffContent,
  type ISourceControlResourceStateDto,
  type ScmChangeContentRequest,
  type ScmChangeContentResult,
  type SwarmDescribeVersionRequest,
  type SwarmGetReviewRequest,
  type SwarmReviewDetailDto,
  type SwarmReviewFileDto,
} from '@universe-editor/extensions-common'
import { Spinner, cx, findRowElement } from '@universe-editor/workbench-ui'
import { useEventValue, useObservable, useOptionalService } from '../useService.js'
import { useRemoteAuthority } from '../useRemoteAuthority.js'
import { EditorGroupContext } from '../editor/EditorGroupContext.js'
import { FileIcon } from '../files/fileIconTheme.js'
import { basenameOfPath } from '../files/resourceInfo.js'
import { languageForResource } from '../files/resourceLanguage.js'
import { MonacoLoader } from '../editor/monaco/MonacoLoader.js'
import {
  IScmService,
  type IScmGroupModel,
  type IScmSourceControlModel,
} from '../../services/extensions/ScmService.js'
import {
  ISessionChangeTrackerService,
  createTrackedSessionDiffInput,
  type SessionFileChange,
} from '../../services/acp/session/sessionChangeTracker.js'
import { IAcpSessionService } from '../../services/acp/session/acpSessionService.js'
import {
  latestSwarmComparison,
  latestSwarmSnapshot,
  openSwarmFileDiff,
  planSwarmComparisonFiles,
  swarmFileUri,
  swarmGetFileContent,
  type SwarmComparison,
  type SwarmPlannedFile,
} from '../../services/swarm/openSwarmFileDiff.js'
import { scmRowCommandArgs } from '../../services/scm/scmRowCommands.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import {
  ChangesReviewEditorInput,
  ChangesReviewViewRegistry,
  type ChangesReviewNavigationDirection,
  type ChangesReviewTarget,
} from '../../services/editor/ChangesReviewEditorInput.js'
import {
  AUTO_COLLAPSE_FILE_COUNT,
  collectReviewHunks,
  escapeHtmlText,
  extractDiffLines,
  findAdjacentReviewHunk,
  gapsForFile,
  getReviewSnapshot,
  getReviewViewState,
  isUnchangedDiff,
  runReviewStream,
  saveReviewViewState,
  splitColorizedHtml,
  withGapExpansion,
  type ChangesReviewState,
  type GapExpansion,
  type ReviewBadge,
  type ReviewFile,
  type ReviewFileMetadata,
  type ReviewHunk,
  type ReviewLine,
  type ReviewLoadReason,
  type ReviewPlan,
  type ReviewPlanUnavailable,
  type ReviewSegment,
  type ReviewSnapshot,
  type ReviewStats,
  type ReviewStatus,
  type ReviewStreamUpdate,
} from '../../services/changesReview/changesReviewModel.js'
import styles from './ChangesReview.module.css'

const EMPTY_FILES: readonly ReviewFile[] = []
const ZERO_STATS: ReviewStats = { additions: 0, deletions: 0 }
const EMPTY_SESSION: IObservable<readonly SessionFileChange[]> = observableValue('cr.session', [])
const EMPTY_SCS: IObservable<readonly IScmSourceControlModel[]> = observableValue('cr.scs', [])
const EMPTY_GROUPS: IObservable<readonly IScmGroupModel[]> = observableValue('cr.groups', [])
const EMPTY_RESOURCES: IObservable<readonly ISourceControlResourceStateDto[]> = observableValue(
  'cr.resources',
  [],
)
const EMPTY_HEAD: IObservable<string | undefined> = observableValue('cr.head', undefined)

const SCM_LIVE_DEBOUNCE_MS = 150
const PARTIAL_GAP_LINES = 10
const HIGHLIGHT_MARGIN = '600px 0px'

const STATUS_BY_LETTER: Readonly<Record<string, ReviewStatus>> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  U: 'conflicted',
  '?': 'untracked',
}

const STATUS_LETTER: Record<ReviewStatus, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  conflicted: 'U',
  untracked: '?',
}

function dirnameOfPath(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index === -1 ? '' : path.slice(0, index)
}

function reviewStatusOfLetter(letter: string): ReviewStatus {
  return STATUS_BY_LETTER[letter] ?? 'modified'
}

function scmResourceKey(resource: ISourceControlResourceStateDto, groupId: string): string {
  return resource.noHostFile ? `${groupId}:${resource.resourceUri}` : resource.resourceUri
}

function scmResourceStatus(resource: ISourceControlResourceStateDto): ReviewStatus {
  const ctx = resource.contextValue
  if (ctx === 'S') {
    const arg = resource.command?.arguments?.[0]
    const action =
      typeof arg === 'object' && arg !== null && 'action' in arg
        ? (arg as { action?: unknown }).action
        : undefined
    if (action === 'move/add') return 'renamed'
    if (action === 'add' || action === 'branch' || action === 'import') {
      return 'added'
    }
    if (action === 'delete' || action === 'move/delete' || action === 'purge') return 'deleted'
    return 'modified'
  }
  if (ctx === 'RA') return 'added'
  if (ctx === 'RD') return 'deleted'
  if (ctx === 'RM') return 'modified'
  if (resource.decorations?.tooltip === 'Move (add)') return 'renamed'
  if (resource.decorations?.tooltip === 'Purge') return 'deleted'
  return reviewStatusOfLetter(ctx ?? '')
}

function scmDisplayPath(
  resource: ISourceControlResourceStateDto,
  rootUri: string | undefined,
  uriIdentity: IUriIdentityService | undefined,
): string {
  if (resource.noHostFile) return resource.resourceUri.replace(/^\/\//, '')
  const rel =
    rootUri !== undefined && uriIdentity !== undefined
      ? (uriIdentity.relativePathUnder(rootUri, resource.resourceUri) ?? resource.resourceUri)
      : resource.resourceUri
  const arg = resource.command?.arguments?.[0]
  const orig =
    typeof arg === 'object' && arg !== null && 'origPath' in arg
      ? (arg as { origPath?: unknown }).origPath
      : undefined
  return typeof orig === 'string' && orig.length > 0 ? `${orig} → ${rel}` : rel
}

async function refreshScmProvider(
  commands: ICommandService,
  providerId: string,
  rootUri: string | undefined,
): Promise<void> {
  try {
    const command = `${providerId}.refresh`
    if (CommandsRegistry.getCommand(command) === undefined) return
    if (providerId === 'git') {
      await commands.executeCommand(command, {
        ...(rootUri !== undefined ? { rootUri } : {}),
        fetch: false,
      })
      return
    }
    await (rootUri !== undefined
      ? commands.executeCommand(command, { rootUri })
      : commands.executeCommand(command))
  } catch {
    // Best effort: review still reads whatever the provider currently exposes.
  }
}

async function fetchSwarmSide(
  commands: ICommandService,
  depotFile: string,
  revision: string | null,
  immutable: boolean,
): Promise<ChangeSideContent> {
  if (!revision) return { kind: 'missing' }
  const res = await swarmGetFileContent(
    commands,
    depotFile,
    revision,
    immutable,
    SwarmCommands.getFileContent,
    MAX_REVIEW_CONTENT_BYTES,
  )
  if (res.tooLarge === true) return { kind: 'too-large' }
  if (res.binary === true) return { kind: 'binary' }
  if (res.error !== undefined) return { kind: 'unavailable', reason: res.error }
  return { kind: 'text', text: res.content }
}

type AsyncState = { readonly kind: 'loading'; readonly subtitle: string } | ReviewStreamUpdate

function useChangesReviewSource(
  target: ChangesReviewTarget,
  cacheKey: string,
): { readonly state: ChangesReviewState; readonly openFileDiff: (file: ReviewFile) => void } {
  const commands = useOptionalService(ICommandService)
  const uriIdentity = useOptionalService(IUriIdentityService)
  const workspace = useOptionalService(IWorkspaceService)
  const acpSessions = useOptionalService(IAcpSessionService)
  const tracker = useOptionalService(ISessionChangeTrackerService)
  const fileService = useOptionalService(IFileService)
  const editorService = useOptionalService(IEditorService)
  const editorResolver = useOptionalService(IEditorResolverService)
  const scm = useOptionalService(IScmService)
  const inst = useOptionalService(IInstantiationService)
  const groups = useOptionalService(IEditorGroupsService)
  const loggerService = useOptionalService(ILoggerService)
  const notifications = useOptionalService(INotificationService)
  const aux = useOptionalService(IAuxiliaryEditorWindowService)
  const authority = useRemoteAuthority()

  const sessionChanges = useObservable(
    target.kind === 'session' && tracker ? tracker.changesFor(target.sessionId) : EMPTY_SESSION,
  )
  const getSessionRoot = useCallback(
    () =>
      target.kind === 'session'
        ? (acpSessions?.getById(target.sessionId)?.cwd ?? workspace?.current?.folder.path ?? '')
        : '',
    [target, acpSessions, workspace],
  )
  const sessionRoot = useEventValue(
    target.kind === 'session' && workspace ? workspace.onDidChangeWorkspace : Event.None,
    getSessionRoot,
  )

  const sourceControls = useObservable(
    target.kind === 'scm' && scm ? scm.sourceControls : EMPTY_SCS,
  )
  const sourceControl = useMemo(() => {
    if (target.kind !== 'scm') return undefined
    if (target.rootUri !== undefined) {
      return sourceControls.find(
        (sc) =>
          sc.id === target.providerId &&
          sc.rootUri !== undefined &&
          (uriIdentity
            ? uriIdentity.arePathsEqual(sc.rootUri, target.rootUri!)
            : sc.rootUri === target.rootUri),
      )
    }
    return sourceControls.find((sc) => sc.id === target.providerId)
  }, [target, sourceControls, uriIdentity])
  const scmGroups = useObservable(sourceControl?.groups ?? EMPTY_GROUPS)
  const scmGroup = useMemo(
    () => (target.kind === 'scm' ? scmGroups.find((g) => g.id === target.groupId) : undefined),
    [target, scmGroups],
  )
  const scmResources = useObservable(scmGroup?.resources ?? EMPTY_RESOURCES)
  const scmHead = useObservable(sourceControl?.headRevision ?? EMPTY_HEAD)

  const snapshotRef = useRef<ReviewSnapshot | null>(null)
  snapshotRef.current ??= getReviewSnapshot(cacheKey)
  const snapshot = snapshotRef.current

  type SwarmResolved = {
    readonly comparison: SwarmComparison
    readonly planned: ReadonlyMap<string, SwarmPlannedFile>
  }
  const swarmResolvedRef = useRef<SwarmResolved | null>(
    (snapshot.meta as SwarmResolved | undefined) ?? null,
  )

  const defaultSubtitle =
    target.kind === 'session'
      ? target.sessionId
      : target.kind === 'commit'
        ? target.payload.commitRef
        : target.kind === 'swarm'
          ? localize('changesReview.subtitle.swarm', 'Review #{0}', { 0: target.reviewId })
          : `${target.providerId} / ${target.groupId}`

  const loadPlan = useCallback(
    async ({
      reason,
    }: {
      readonly signal: AbortSignal
      readonly reason: ReviewLoadReason
    }): Promise<ReviewPlan> => {
      if (target.kind === 'session') {
        const byKey = new Map<string, SessionFileChange>()
        const entries: ReviewFileMetadata[] = sessionChanges.map((change) => {
          const key = uriIdentity ? uriIdentity.getPathComparisonKey(change.path) : change.path
          byKey.set(key, change)
          const displayPath =
            sessionRoot.length > 0 && uriIdentity
              ? (uriIdentity.relativePathUnder(sessionRoot, change.uri.path) ?? change.path)
              : change.path
          const badges: ReviewBadge[] = []
          if (change.origin === 'watched') badges.push('inferred')
          if (change.status === 'degraded') badges.push('degraded')
          if (change.baselineSource === 'none') badges.push('baseline-unavailable')
          return {
            key,
            uri: change.uri,
            path: change.path,
            displayPath,
            dir: dirnameOfPath(displayPath),
            status: change.status === 'degraded' ? 'modified' : change.status,
            badges,
          }
        })
        return {
          kind: 'ready',
          subtitle: target.sessionId,
          emptyMessage: localize(
            'changesReview.empty.session',
            'This session has not modified any files.',
          ),
          entries,
          fetchContent: async (entry) => {
            const change = byKey.get(entry.key)
            if (!change) return { kind: 'unavailable' }
            if (!change.hasTexts) {
              return {
                kind: 'unavailable',
                reason: localize('changesReview.unavailable', 'Contents are not available.'),
              }
            }
            return classifyChangeTextPair(change.baseline, change.current)
          },
        }
      }

      if (target.kind === 'scm') {
        void scmHead
        const unavailable = (): ReviewPlanUnavailable => ({
          kind: 'unavailable',
          subtitle: defaultSubtitle,
          message: localize(
            'changesReview.providerUnavailable',
            'Source control changes are currently unavailable.',
          ),
        })
        if (!commands || !sourceControl || !scmGroup) return unavailable()
        if (reason === 'manual')
          await refreshScmProvider(commands, target.providerId, target.rootUri)
        const command = `${target.providerId}.getChangeContent`
        if (!(await waitForCommand(command))) return { ...unavailable(), retryOnCommand: command }
        const byKey = new Map<string, ISourceControlResourceStateDto>()
        const entries: ReviewFileMetadata[] = []
        for (const resource of scmResources) {
          if (resource.resourceUri.length === 0) continue
          const key = scmResourceKey(resource, target.groupId)
          const displayPath = scmDisplayPath(resource, sourceControl.rootUri, uriIdentity)
          byKey.set(key, resource)
          entries.push({
            key,
            uri: resource.noHostFile
              ? URI.from({
                  scheme: 'changes-review',
                  path: displayPath.startsWith('/') ? displayPath : `/${displayPath}`,
                })
              : fsPathToWorkspaceUri(resource.resourceUri, authority),
            path: resource.resourceUri,
            displayPath,
            dir: dirnameOfPath(displayPath),
            status: scmResourceStatus(resource),
            badges: [],
          })
        }
        entries.sort((a, b) => a.displayPath.localeCompare(b.displayPath))
        return {
          kind: 'ready',
          subtitle: defaultSubtitle,
          emptyMessage: localize('changesReview.empty.scm', 'There are no changes to review.'),
          entries,
          fetchContent: async (entry) => {
            const resource = byKey.get(entry.key)
            if (!resource) return { kind: 'unavailable' }
            const req: ScmChangeContentRequest = {
              groupId: target.groupId,
              resourceUri: resource.resourceUri,
              ...(target.rootUri !== undefined ? { rootUri: target.rootUri } : {}),
            }
            return (
              (await commands.executeCommand<ScmChangeContentResult | null | undefined>(
                command,
                req,
              )) ?? {
                kind: 'unavailable',
              }
            )
          },
        }
      }

      if (target.kind === 'commit') {
        const { payload } = target
        const command = commitFileDiffContentCommand(payload.providerId)
        if (!commands || !(await waitForCommand(command))) {
          return {
            kind: 'unavailable',
            subtitle: payload.commitRef,
            message: localize(
              'changesReview.commitUnavailable',
              'This commit is no longer available.',
            ),
            retryOnCommand: command,
          }
        }
        const sorted = [...payload.files].sort((a, b) => a.path.localeCompare(b.path))
        const byKey = new Map(sorted.map((entry) => [entry.path, entry] as const))
        return {
          kind: 'ready',
          subtitle: payload.commitRef,
          emptyMessage: localize('changesReview.empty.commit', 'This commit has no changes.'),
          entries: sorted.map((entry) => {
            const path = entry.resourcePath ?? entry.path
            return {
              key: entry.path,
              uri: fsPathToWorkspaceUri(path, authority),
              path,
              displayPath: entry.path,
              dir: dirnameOfPath(entry.path),
              status: reviewStatusOfLetter(entry.status.charAt(0)),
              badges: [],
            }
          }),
          fetchContent: async (entry) => {
            const fileEntry = byKey.get(entry.key)
            if (!fileEntry) return { kind: 'unavailable' }
            return (
              (await commands.executeCommand<CommitFileDiffContent | undefined>(
                command,
                fileEntry.args,
              )) ?? {
                kind: 'unavailable',
              }
            )
          },
        }
      }

      // Swarm
      const unavailable = (): ReviewPlanUnavailable => ({
        kind: 'unavailable',
        subtitle: defaultSubtitle,
        message: localize(
          'changesReview.swarmUnavailable',
          'This Swarm review is no longer available.',
        ),
      })
      if (!commands) return unavailable()
      let resolved = target.comparison
      if (resolved === null) {
        if (!(await waitForCommand(SwarmCommands.getReview))) {
          return { ...unavailable(), retryOnCommand: SwarmCommands.getReview }
        }
        const detail = await commands.executeCommand<SwarmReviewDetailDto | undefined>(
          SwarmCommands.getReview,
          {
            reviewId: target.reviewId,
            ...(reason === 'manual' ? { force: true } : {}),
          } satisfies SwarmGetReviewRequest,
          true,
        )
        const snap = latestSwarmSnapshot(detail ?? null)
        if (!snap) return unavailable()
        resolved = latestSwarmComparison(snap)
      }
      if (!resolved.rightChange) return unavailable()
      if (!(await waitForCommand(SwarmCommands.describeVersion))) {
        return { ...unavailable(), retryOnCommand: SwarmCommands.describeVersion }
      }
      const describe = async (change: string, immutable: boolean) =>
        (await commands.executeCommand<SwarmReviewFileDto[] | null>(SwarmCommands.describeVersion, {
          change,
          ...(reason === 'manual' && !immutable ? { force: true } : {}),
          ...(immutable ? { immutable: true } : {}),
        } satisfies SwarmDescribeVersionRequest)) ?? null
      const [rightDtos, leftDtos] = await Promise.all([
        describe(resolved.rightChange, resolved.rightImmutable),
        resolved.leftChange !== null
          ? describe(resolved.leftChange, resolved.leftImmutable)
          : Promise.resolve(null),
      ])
      if (rightDtos === null || (resolved.leftChange !== null && leftDtos === null)) {
        return {
          kind: 'error',
          subtitle: defaultSubtitle,
          message: localize(
            'changesReview.swarm.describeError',
            'Failed to read Swarm version file list.',
          ),
        }
      }
      const planned = planSwarmComparisonFiles(leftDtos, rightDtos, resolved)
      const byKey = new Map(planned.map((entry) => [entry.file.depotFile, entry] as const))
      const swarmResolved = { comparison: resolved, planned: byKey }
      swarmResolvedRef.current = swarmResolved
      snapshot.meta = swarmResolved
      return {
        kind: 'ready',
        subtitle: defaultSubtitle,
        emptyMessage: localize('changesReview.empty.swarm', 'This review has no changed files.'),
        entries: planned.map(({ file }) => ({
          key: file.depotFile,
          uri: swarmFileUri(file.path),
          path: file.path,
          displayPath: file.path,
          dir: dirnameOfPath(file.path),
          status: reviewStatusOfLetter(file.status.charAt(0)),
          badges: [],
        })),
        fetchContent: async (entry) => {
          const item = byKey.get(entry.key)
          if (!item) return { kind: 'unavailable' }
          const [left, right] = await Promise.all([
            fetchSwarmSide(
              commands,
              item.file.depotFile,
              item.sides.originalRevision,
              item.sides.originalImmutable,
            ),
            fetchSwarmSide(
              commands,
              item.file.depotFile,
              item.sides.modifiedRevision,
              item.sides.modifiedImmutable,
            ),
          ])
          return mergeChangeContentSides(left, right)
        },
      }
    },
    [
      target,
      defaultSubtitle,
      sessionChanges,
      sessionRoot,
      sourceControl,
      scmGroup,
      scmResources,
      scmHead,
      commands,
      uriIdentity,
      authority,
      snapshot,
    ],
  )

  const [asyncState, setAsyncState] = useState<AsyncState>(
    () => snapshot.update ?? { kind: 'loading', subtitle: defaultSubtitle },
  )
  const [reloadToken, setReloadToken] = useState(0)
  const reasonRef = useRef<ReviewLoadReason>(snapshot.update !== undefined ? 'live' : 'initial')
  const hasPublishedRef = useRef(snapshot.update !== undefined)
  const generationRef = useRef(0)

  const refresh = useCallback(() => {
    reasonRef.current = 'manual'
    setReloadToken((n) => n + 1)
  }, [])

  const debounceMs = target.kind === 'scm' ? SCM_LIVE_DEBOUNCE_MS : 0
  useEffect(() => {
    const generation = ++generationRef.current
    const controller = new AbortController()
    const reason = reasonRef.current
    reasonRef.current = 'live'
    const isCurrent = () => !controller.signal.aborted && generation === generationRef.current

    const start = (): void => {
      setAsyncState((prev) => (prev.kind === 'ready' ? { ...prev, refreshing: true } : prev))
      void runReviewStream(loadPlan, {
        reason,
        signal: controller.signal,
        snapshot,
        onUpdate: (update) => {
          if (!isCurrent()) return
          hasPublishedRef.current = true
          if (update.kind === 'ready') {
            snapshot.previousFiles = new Map(update.files.map((f) => [f.key, f] as const))
            snapshot.update = { ...update, refreshing: false }
          }
          setAsyncState(update)
        },
      }).catch((err: unknown) => {
        if (!isCurrent()) return
        hasPublishedRef.current = true
        setAsyncState({
          kind: 'error',
          subtitle: defaultSubtitle,
          message: err instanceof Error ? err.message : String(err),
        })
      })
    }

    if (reason === 'live' && debounceMs > 0 && hasPublishedRef.current) {
      const timer = setTimeout(start, debounceMs)
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    }
    start()
    return () => controller.abort()
  }, [loadPlan, defaultSubtitle, debounceMs, reloadToken, snapshot])

  const retryOnCommand = asyncState.kind === 'unavailable' ? asyncState.retryOnCommand : undefined
  useEffect(() => {
    if (retryOnCommand === undefined) return
    let disposed = false
    const onChanged = (): void => {
      if (disposed || CommandsRegistry.getCommand(retryOnCommand) === undefined) return
      disposed = true
      sub.dispose()
      refresh()
    }
    const sub = CommandsRegistry.onDidChangeCommands(onChanged)
    onChanged()
    return () => {
      disposed = true
      sub.dispose()
    }
  }, [retryOnCommand, refresh])

  const openFileDiff = useCallback(
    (file: ReviewFile) => {
      if (target.kind === 'session') {
        const change = sessionChanges.find(
          (c) => (uriIdentity ? uriIdentity.getPathComparisonKey(c.path) : c.path) === file.key,
        )
        if (
          !change ||
          change.status === 'added' ||
          !change.hasTexts ||
          !fileService ||
          !editorService
        ) {
          void editorResolver?.openEditor(file.uri, { pinned: true })
          return
        }
        void editorService.openEditor(createTrackedSessionDiffInput(change, fileService), {
          pinned: true,
        })
        return
      }
      if (target.kind === 'scm') {
        const resource = scmResources.find((r) => scmResourceKey(r, target.groupId) === file.key)
        if (resource?.command && commands) {
          void commands.executeCommand(resource.command.command, ...scmRowCommandArgs(resource))
          return
        }
        void editorResolver?.openEditor(file.uri, { pinned: true })
        return
      }
      if (target.kind === 'commit') {
        const entry = target.payload.files.find((c) => c.path === file.key)
        if (entry && commands)
          void commands.executeCommand(target.payload.openExternalCommand, entry.args)
        return
      }
      const resolved = swarmResolvedRef.current
      const planned = resolved?.planned.get(file.key)
      if (
        !resolved ||
        !planned ||
        !commands ||
        !editorService ||
        !inst ||
        !groups ||
        !loggerService ||
        !notifications ||
        !uriIdentity ||
        !aux
      ) {
        return
      }
      void openSwarmFileDiff(
        {
          reviewId: target.reviewId,
          file: planned.file,
          comparison: resolved.comparison,
          sides: planned.sides,
        },
        {
          commands,
          editorService,
          inst,
          logger: loggerService.createLogger({
            id: 'changesReview.swarm',
            name: 'Changes Review (Swarm)',
          }),
          notifications,
          onError: (message) => notifications.notify({ severity: Severity.Error, message }),
          targets: { groups, inst, uriIdentity, aux },
        },
      )
    },
    [
      target,
      sessionChanges,
      scmResources,
      commands,
      uriIdentity,
      fileService,
      editorService,
      editorResolver,
      inst,
      groups,
      loggerService,
      notifications,
      aux,
    ],
  )

  const onRefresh = target.kind === 'session' ? undefined : refresh
  const state: ChangesReviewState =
    asyncState.kind === 'loading'
      ? { phase: 'loading', subtitle: asyncState.subtitle, onRefresh }
      : asyncState.kind === 'ready'
        ? {
            phase: 'ready',
            subtitle: asyncState.subtitle,
            files: asyncState.files,
            stats: asyncState.stats,
            refreshing: asyncState.refreshing,
            message: asyncState.message,
            emptyMessage: asyncState.emptyMessage,
            onRefresh,
          }
        : {
            phase: asyncState.kind,
            subtitle: asyncState.subtitle,
            message: asyncState.message,
            onRefresh,
          }

  return { state, openFileDiff }
}

export function ChangesReviewEditor({ input }: { input: IEditorInput }) {
  if (!(input instanceof ChangesReviewEditorInput)) {
    return (
      <div className={styles['view']} data-testid="changes-review">
        <div className={styles['empty']}>
          {localize('changesReview.unavailableTarget', 'This review is no longer available.')}
        </div>
      </div>
    )
  }
  return <ChangesReviewView key={input.id} input={input} />
}

function ChangesReviewView({ input }: { readonly input: ChangesReviewEditorInput }) {
  const { state, openFileDiff } = useChangesReviewSource(input.target, input.id)
  const group = useContext(EditorGroupContext)
  const rootRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [viewState, setViewState] = useState(() => getReviewViewState(input.id, group?.id))
  const [activeHunk, setActiveHunk] = useState<{
    readonly hunk: ReviewHunk
    readonly seq: number
  } | null>(null)

  const readyFiles = state.phase === 'ready' ? state.files : EMPTY_FILES
  const hunks = useMemo(() => collectReviewHunks(readyFiles), [readyFiles])

  useEffect(() => {
    if (viewState.autoCollapsed || readyFiles.length < AUTO_COLLAPSE_FILE_COUNT) return
    setViewState((prev) =>
      prev.autoCollapsed
        ? prev
        : { ...prev, autoCollapsed: true, collapsedFiles: new Set(readyFiles.map((f) => f.key)) },
    )
  }, [readyFiles, viewState.autoCollapsed])

  const navigate = useCallback(
    (direction: ChangesReviewNavigationDirection): boolean => {
      const target = findAdjacentReviewHunk(
        hunks,
        activeHunk
          ? {
              fileKey: activeHunk.hunk.fileKey,
              anchor: activeHunk.hunk.anchor,
              sortLine: activeHunk.hunk.sortLine,
            }
          : undefined,
        direction,
      )
      if (!target) return false
      setViewState((prev) => {
        if (!prev.collapsedFiles.has(target.fileKey)) return prev
        const collapsedFiles = new Set(prev.collapsedFiles)
        collapsedFiles.delete(target.fileKey)
        return { ...prev, collapsedFiles }
      })
      setActiveHunk((prev) => ({ hunk: target, seq: (prev?.seq ?? 0) + 1 }))
      return true
    },
    [hunks, activeHunk],
  )

  const navigateRef = useRef(navigate)
  navigateRef.current = navigate

  useEffect(() => {
    saveReviewViewState(input.id, viewState, group?.id)
  }, [input.id, group?.id, viewState])

  // Layout effect: EditorGroupView's activation focus also runs in a layout
  // effect. Child layout effects run first, so the registry is populated before
  // the first ChangesReviewEditorInput.focus() on open; a passive registration
  // missed that call and dropped focus to the group body.
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    const reg = ChangesReviewViewRegistry.register(
      input.id,
      { focus: () => el.focus(), navigate: (d) => navigateRef.current(d) },
      { groupId: group?.id, ownerDocument: el.ownerDocument },
    )
    return () => reg.dispose()
  }, [input.id, group?.id])

  useLayoutEffect(() => {
    if (!activeHunk || !bodyRef.current) return
    const block = findRowElement(bodyRef.current, 'data-file-key', activeHunk.hunk.fileKey)
    if (!block) return
    const prevVis = block.style.contentVisibility
    block.style.contentVisibility = 'visible'
    try {
      void block.offsetHeight
      const target = findRowElement(block, 'data-hunk-anchor', activeHunk.hunk.anchor) ?? block
      target.scrollIntoView({ block: 'center', inline: 'nearest' })
    } finally {
      block.style.contentVisibility = prevVis
    }
  }, [activeHunk])

  const filesCollapsed =
    readyFiles.length > 0 && readyFiles.every((file) => viewState.collapsedFiles.has(file.key))

  const onToggleFilesCollapsed = useCallback(() => {
    setViewState((prev) => {
      const allCollapsed =
        readyFiles.length > 0 && readyFiles.every((f) => prev.collapsedFiles.has(f.key))
      return {
        ...prev,
        collapsedFiles: allCollapsed ? new Set() : new Set(readyFiles.map((f) => f.key)),
      }
    })
  }, [readyFiles])

  const onToggleExpandAll = useCallback(() => {
    setViewState((prev) => ({
      ...prev,
      expandAll: !prev.expandAll,
      gaps: prev.expandAll ? new Map() : prev.gaps,
    }))
  }, [])

  const onToggleFileCollapsed = useCallback((fileKey: string) => {
    setViewState((prev) => {
      const collapsedFiles = new Set(prev.collapsedFiles)
      if (collapsedFiles.has(fileKey)) collapsedFiles.delete(fileKey)
      else collapsedFiles.add(fileKey)
      return { ...prev, collapsedFiles }
    })
  }, [])

  const onExpandGap = useCallback(
    (fileKey: string, revision: number, gapId: string, expansion: GapExpansion) => {
      setViewState((prev) => withGapExpansion(prev, fileKey, revision, gapId, expansion))
    },
    [],
  )

  return (
    <div className={styles['view']} tabIndex={-1} ref={rootRef} data-testid="changes-review">
      <ChangesReviewHeader
        title={input.getName()}
        subtitle={state.subtitle}
        fileCount={readyFiles.length}
        stats={state.phase === 'ready' ? state.stats : ZERO_STATS}
        expandAll={viewState.expandAll}
        onToggleExpandAll={onToggleExpandAll}
        filesCollapsed={filesCollapsed}
        onToggleFilesCollapsed={onToggleFilesCollapsed}
        busy={state.phase === 'ready' ? state.refreshing : false}
        onRefresh={state.onRefresh}
        canNavigate={hunks.length > 0}
        onNavigate={navigate}
        message={state.phase === 'ready' ? state.message : null}
      />
      <div className={styles['body']} ref={bodyRef}>
        {state.phase === 'loading' ? (
          <div className={styles['empty']} data-testid="changes-review-loading">
            <Spinner size={16} /> {localize('changesReview.loading', 'Loading…')}
          </div>
        ) : state.phase !== 'ready' ? (
          <div className={styles['empty']} data-testid="changes-review-empty">
            {state.message}
          </div>
        ) : state.files.length === 0 ? (
          <div className={styles['empty']} data-testid="changes-review-empty">
            {state.emptyMessage}
          </div>
        ) : (
          state.files.map((file) => (
            <ReviewFileBlock
              key={file.key}
              file={file}
              collapsed={viewState.collapsedFiles.has(file.key)}
              onToggleCollapsed={onToggleFileCollapsed}
              expandedAll={viewState.expandAll}
              gapStates={gapsForFile(viewState, file.key, file.revision)}
              onExpandGap={onExpandGap}
              onOpenDiff={openFileDiff}
              activeHunkAnchor={
                activeHunk !== null && activeHunk.hunk.fileKey === file.key
                  ? activeHunk.hunk.anchor
                  : undefined
              }
            />
          ))
        )}
      </div>
    </div>
  )
}

interface ChangesReviewHeaderProps {
  readonly title: string
  readonly subtitle: string
  readonly fileCount: number
  readonly stats: ReviewStats
  readonly expandAll: boolean
  readonly onToggleExpandAll: () => void
  readonly filesCollapsed: boolean
  readonly onToggleFilesCollapsed: () => void
  readonly busy: boolean
  readonly onRefresh: (() => void) | undefined
  readonly canNavigate: boolean
  readonly onNavigate: (direction: ChangesReviewNavigationDirection) => void
  readonly message: string | null
}

function ChangesReviewHeader({
  title,
  subtitle,
  fileCount,
  stats,
  expandAll,
  onToggleExpandAll,
  filesCollapsed,
  onToggleFilesCollapsed,
  busy,
  onRefresh,
  canNavigate,
  onNavigate,
  message,
}: ChangesReviewHeaderProps) {
  const prevLabel = localize('changesReview.previousChange', 'Previous change')
  const nextLabel = localize('changesReview.nextChange', 'Next change')
  const refreshLabel = localize('changesReview.refresh', 'Refresh')
  const toggleFilesLabel = filesCollapsed
    ? localize('changesReview.expandAllFiles', 'Expand all files')
    : localize('changesReview.collapseAllFiles', 'Collapse all files')
  const toggleExpandLabel = expandAll
    ? localize('changesReview.collapseAll', 'Collapse unchanged regions')
    : localize('changesReview.expandAll', 'Expand all unchanged regions')

  return (
    <header className={styles['header']} data-testid="changes-review-header">
      <div className={styles['headerMain']}>
        <span className={styles['title']}>{title}</span>
        <span className={styles['subtitle']} data-tooltip={subtitle}>
          {subtitle}
        </span>
        <span className={styles['summary']}>
          <span>{localize('changesReview.files', '{count} files', { count: fileCount })}</span>
          <span className={styles['additions']}>+{stats.additions}</span>
          <span className={styles['deletions']}>−{stats.deletions}</span>
        </span>
      </div>
      <div className={styles['headerActions']}>
        {onRefresh !== undefined && (
          <span
            className={styles['refreshSpinner']}
            data-testid="changes-review-busy"
            data-busy={busy ? 'true' : undefined}
            aria-hidden="true"
          >
            {busy ? <Spinner size={16} /> : null}
          </span>
        )}
        <button
          type="button"
          className={styles['headerButton']}
          data-testid="changes-review-previous-change"
          data-tooltip={prevLabel}
          aria-label={prevLabel}
          disabled={!canNavigate}
          onClick={() => onNavigate('previous')}
        >
          <ArrowUp size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles['headerButton']}
          data-testid="changes-review-next-change"
          data-tooltip={nextLabel}
          aria-label={nextLabel}
          disabled={!canNavigate}
          onClick={() => onNavigate('next')}
        >
          <ArrowDown size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles['headerButton']}
          data-testid="changes-review-toggle-files"
          data-tooltip={toggleFilesLabel}
          aria-label={toggleFilesLabel}
          aria-pressed={filesCollapsed}
          onClick={onToggleFilesCollapsed}
        >
          {filesCollapsed ? (
            <ChevronsUpDown size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronsDownUp size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className={cx(styles['headerButton'], expandAll && styles['headerButtonActive'])}
          data-testid="changes-review-expand-all"
          data-tooltip={toggleExpandLabel}
          aria-label={toggleExpandLabel}
          aria-pressed={expandAll}
          onClick={onToggleExpandAll}
        >
          {expandAll ? (
            <FoldVertical size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <UnfoldVertical size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        {onRefresh && (
          <button
            type="button"
            className={styles['headerButton']}
            data-testid="changes-review-refresh"
            data-tooltip={refreshLabel}
            aria-label={refreshLabel}
            onClick={onRefresh}
          >
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
      </div>
      {message !== null && (
        <div className={styles['headerMessage']} role="status">
          {message}
        </div>
      )}
    </header>
  )
}

interface LineHighlights {
  readonly revision: number
  readonly baseline: readonly string[]
  readonly current: readonly string[]
}

function useLineHighlights(file: ReviewFile, enabled: boolean): LineHighlights | null {
  const [highlights, setHighlights] = useState<LineHighlights | null>(null)
  const diff = file.state === 'ready' ? file.diff : undefined
  const ready = enabled && diff !== undefined && diff.segments.length > 0

  useEffect(() => {
    if (!ready || !diff) {
      setHighlights(null)
      return
    }
    const languageId = languageForResource(file.uri)
    if (languageId === 'plaintext') return
    let cancelled = false
    void (async () => {
      try {
        const monacoNs = await MonacoLoader.ensureInitialized()
        if (cancelled) return
        const { baseline, current } = extractDiffLines(diff)
        const colorizeSide = async (lines: readonly string[]): Promise<string[]> =>
          lines.length === 0
            ? []
            : splitColorizedHtml(
                await monacoNs.editor.colorize(lines.join('\n'), languageId, { tabSize: 2 }),
                lines,
              )
        const [baselineHtml, currentHtml] = await Promise.all([
          colorizeSide(baseline),
          colorizeSide(current),
        ])
        if (!cancelled)
          setHighlights({ revision: file.revision, baseline: baselineHtml, current: currentHtml })
      } catch {
        // Best-effort: fall back to plain text on tokenizer failure.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [ready, diff, file.revision, file.uri])

  return highlights?.revision === file.revision ? highlights : null
}

function statusLabel(status: ReviewStatus): string {
  switch (status) {
    case 'added':
      return localize('changesReview.status.added', 'Added')
    case 'modified':
      return localize('changesReview.status.modified', 'Modified')
    case 'deleted':
      return localize('changesReview.status.deleted', 'Deleted')
    case 'renamed':
      return localize('changesReview.status.renamed', 'Renamed')
    case 'copied':
      return localize('changesReview.status.copied', 'Copied')
    case 'conflicted':
      return localize('changesReview.status.conflicted', 'Conflicted')
    case 'untracked':
      return localize('changesReview.status.untracked', 'Untracked')
  }
}

function badgeLabel(badge: ReviewBadge): string {
  if (badge === 'inferred') return localize('changesReview.inferred', 'inferred')
  if (badge === 'degraded') return localize('changesReview.degraded', 'degraded')
  return localize('changesReview.noBaseline', 'no baseline')
}

function fileNotice(file: ReviewFile): string | undefined {
  switch (file.state) {
    case 'loading':
      return localize('changesReview.loading', 'Loading…')
    case 'binary':
      return localize('changesReview.binary', 'Binary file — no text diff.')
    case 'too-large':
      return localize(
        'changesReview.tooLarge',
        'File is too large to diff here. Open the file diff instead.',
      )
    case 'error':
      return file.detail ?? localize('changesReview.error', 'Failed to read this file.')
    case 'unavailable':
      return file.detail ?? localize('changesReview.unavailable', 'Contents are not available.')
    case 'ready':
      return undefined
  }
}

function DiffLineRow({ line, html }: { line: ReviewLine; html: string | undefined }) {
  const cls =
    line.kind === 'add'
      ? styles['lineAdd']
      : line.kind === 'del'
        ? styles['lineDel']
        : styles['lineCtx']
  const content =
    html !== undefined && html.length > 0
      ? html
      : line.text.length > 0
        ? escapeHtmlText(line.text)
        : ' '
  return (
    <div className={cx(styles['line'], cls)}>
      <span className={styles['lineNo']}>{line.kind === 'add' ? '' : line.oldLine}</span>
      <span className={styles['lineNo']}>{line.kind === 'del' ? '' : line.newLine}</span>
      <span className={styles['lineSign']}>
        {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
      </span>
      <span className={styles['lineText']} dangerouslySetInnerHTML={{ __html: content }} />
    </div>
  )
}

function SegmentRows({
  segment,
  expanded,
  revealed,
  edge,
  onExpandGap,
  highlights,
}: {
  readonly segment: ReviewSegment
  readonly expanded: boolean
  readonly revealed: number
  readonly edge: 'start' | 'end' | undefined
  readonly onExpandGap: (id: string, expansion: GapExpansion) => void
  readonly highlights: LineHighlights | null
}) {
  const renderLine = (line: ReviewLine, index: number) => {
    const html = highlights
      ? line.kind === 'del'
        ? highlights.baseline[line.oldLine - 1]
        : highlights.current[line.newLine - 1]
      : undefined
    return (
      <DiffLineRow
        key={`${line.kind === 'add' ? 'n' : line.oldLine}-${line.kind === 'del' ? 'n' : line.newLine}-${index}`}
        line={line}
        html={html}
      />
    )
  }

  if (segment.kind === 'hunk' || expanded) return <>{segment.lines.map(renderLine)}</>

  const total = segment.lines.length
  const top = edge === 'start' ? 0 : Math.min(revealed, total)
  const bottom = edge === 'end' ? 0 : Math.min(revealed, total - top)
  const remaining = total - top - bottom
  const canPartial = remaining > PARTIAL_GAP_LINES * (edge === undefined ? 2 : 1)
  const partialLabel =
    edge === 'start'
      ? localize('changesReview.expandLinesFromStart', 'Expand {count} lines from the start', {
          count: PARTIAL_GAP_LINES,
        })
      : edge === 'end'
        ? localize('changesReview.expandLinesToEnd', 'Expand {count} lines to the end', {
            count: PARTIAL_GAP_LINES,
          })
        : localize('changesReview.expandLinesAboveBelow', 'Expand {count} lines above and below', {
            count: PARTIAL_GAP_LINES,
          })

  return (
    <>
      {segment.lines.slice(0, top).map(renderLine)}
      {remaining > 0 && (
        <div className={styles['gapRow']}>
          <button
            type="button"
            className={styles['gapAction']}
            data-testid="changes-review-gap"
            onClick={() => onExpandGap(segment.id, 'all')}
          >
            {localize('changesReview.expandLines', 'Expand {count} lines', { count: remaining })}
          </button>
          {canPartial && (
            <button
              type="button"
              className={styles['gapAction']}
              data-testid="changes-review-gap-partial"
              onClick={() => onExpandGap(segment.id, revealed + PARTIAL_GAP_LINES)}
            >
              {partialLabel}
            </button>
          )}
        </div>
      )}
      {segment.lines.slice(total - bottom).map((line, i) => renderLine(line, total - bottom + i))}
    </>
  )
}

const ReviewFileBlock = memo(function ReviewFileBlock({
  file,
  collapsed,
  onToggleCollapsed,
  expandedAll,
  gapStates,
  onExpandGap,
  onOpenDiff,
  activeHunkAnchor,
}: {
  readonly file: ReviewFile
  readonly collapsed: boolean
  readonly onToggleCollapsed: (fileKey: string) => void
  readonly expandedAll: boolean
  readonly gapStates: ReadonlyMap<string, GapExpansion>
  readonly onExpandGap: (
    fileKey: string,
    revision: number,
    gapId: string,
    expansion: GapExpansion,
  ) => void
  readonly onOpenDiff: (file: ReviewFile) => void
  readonly activeHunkAnchor: string | undefined
}) {
  const [nearViewport, setNearViewport] = useState(false)
  const blockRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (nearViewport) return
    const el = blockRef.current
    const doc = el?.ownerDocument
    const Observer = doc?.defaultView?.IntersectionObserver
    if (!el || !Observer || (doc?.documentElement?.clientHeight ?? 0) === 0) {
      setNearViewport(true)
      return
    }
    let disposed = false
    const observer = new Observer(
      (entries) => {
        if (disposed || !entries.some((e) => e.isIntersecting)) return
        observer.disconnect()
        setNearViewport(true)
      },
      { rootMargin: HIGHLIGHT_MARGIN },
    )
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [nearViewport])

  const highlights = useLineHighlights(file, !collapsed && nearViewport)
  const handleToggle = useCallback(() => onToggleCollapsed(file.key), [onToggleCollapsed, file.key])
  const handleExpandGap = useCallback(
    (gapId: string, expansion: GapExpansion) =>
      onExpandGap(file.key, file.revision, gapId, expansion),
    [onExpandGap, file.key, file.revision],
  )
  const handleOpenDiff = useCallback(() => onOpenDiff(file), [onOpenDiff, file])

  const diff = file.state === 'ready' ? file.diff : undefined
  const notice = fileNotice(file)
  const openDiffLabel = localize('changesReview.openFileDiff', 'Open file diff')

  return (
    <section
      className={styles['fileBlock']}
      data-testid="changes-review-file"
      data-file-key={file.key}
      ref={blockRef}
    >
      <header className={styles['fileHeader']}>
        <button
          type="button"
          className={styles['fileChevron']}
          aria-expanded={!collapsed}
          aria-label={
            collapsed
              ? localize('changesReview.expandFile', 'Expand file')
              : localize('changesReview.collapseFile', 'Collapse file')
          }
          onClick={handleToggle}
        >
          {collapsed ? (
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>
        <FileIcon
          resource={file.uri}
          className={styles['fileIcon']}
          isDirectory={false}
          size={16}
        />
        <span className={styles['filePath']} data-tooltip={file.path}>
          <span className={styles['fileName']}>{basenameOfPath(file.displayPath)}</span>
          {file.dir.length > 0 && <span className={styles['fileDir']}>{file.dir}</span>}
        </span>
        {file.badges.map((badge) => (
          <span key={badge} className={styles['badge']}>
            {badgeLabel(badge)}
          </span>
        ))}
        <span
          className={styles['statusLetter']}
          data-status={STATUS_LETTER[file.status]}
          data-tooltip={statusLabel(file.status)}
        >
          {STATUS_LETTER[file.status]}
        </span>
        <span className={styles['fileStats']}>
          {diff !== undefined && (
            <>
              <span className={styles['additions']}>+{diff.stats.additions}</span>
              <span className={styles['deletions']}>−{diff.stats.deletions}</span>
            </>
          )}
        </span>
        <button
          type="button"
          className={styles['fileAction']}
          data-testid="changes-review-open-diff"
          data-tooltip={openDiffLabel}
          aria-label={openDiffLabel}
          disabled={
            file.state === 'loading' || file.state === 'unavailable' || file.state === 'error'
          }
          onClick={handleOpenDiff}
        >
          <FileDiff size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>
      {!collapsed &&
        (diff === undefined ? (
          <div className={styles['fileNotice']}>{notice}</div>
        ) : isUnchangedDiff(diff) ? (
          <div className={styles['fileNotice']}>
            {localize('changesReview.noTextDiff', 'No text differences.')}
          </div>
        ) : (
          <div className={styles['diffBody']}>
            <div className={styles['diffContent']}>
              {diff.segments.map((segment, index) => {
                if (segment.kind === 'gap') {
                  const gapState = gapStates.get(segment.id)
                  const edge =
                    index === 0 ? 'start' : index === diff.segments.length - 1 ? 'end' : undefined
                  return (
                    <SegmentRows
                      key={segment.id}
                      segment={segment}
                      expanded={expandedAll || gapState === 'all'}
                      revealed={typeof gapState === 'number' ? gapState : 0}
                      edge={edge}
                      onExpandGap={handleExpandGap}
                      highlights={highlights}
                    />
                  )
                }
                const active = segment.hunk.anchor === activeHunkAnchor
                return (
                  <div
                    key={`h-${index}`}
                    className={cx(styles['hunk'], active && styles['hunkActive'])}
                    data-hunk-anchor={segment.hunk.anchor}
                    data-hunk-active={active ? 'true' : undefined}
                  >
                    <SegmentRows
                      segment={segment}
                      expanded
                      revealed={0}
                      edge={undefined}
                      onExpandGap={handleExpandGap}
                      highlights={highlights}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        ))}
    </section>
  )
})
