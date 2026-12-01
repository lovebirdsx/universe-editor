/*---------------------------------------------------------------------------------------------
 *  Data sources for the changes review editor.
 *
 *  Session reviews reuse the change tracker's full baseline/current pair. SCM
 *  reviews hydrate each working-tree resource: baseline from the owning
 *  provider's `getHeadContent` (cached by HEAD + path), current from disk.
 *  Commit and Swarm reviews print both sides from the provider on demand. All
 *  funnel through `useReviewDiffs`, which diffs in small batches so a large
 *  change set does not freeze the renderer on first paint.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  FileSystemError,
  ICommandService,
  IFileService,
  IUriIdentityService,
  fsPathToWorkspaceUri,
  observableValue,
  type IObservable,
} from '@universe-editor/platform'
import {
  dirtyDiffCommandId,
  SwarmCommands,
  type ISourceControlResourceStateDto,
  type ShowCommitChangesPayload,
  type SwarmReviewDetailDto,
  type SwarmReviewFileDto,
} from '@universe-editor/extensions-common'
import { useObservable, useService } from '../useService.js'
import { useRemoteAuthority } from '../useRemoteAuthority.js'
import {
  IScmService,
  type IScmGroupModel,
  type IScmSourceControlModel,
} from '../../services/extensions/ScmService.js'
import { ISessionChangeTrackerService } from '../../services/acp/session/sessionChangeTracker.js'
import { probeIsBinary } from '../../services/files/binaryDetection.js'
import { ScmHeadContentCache } from '../../services/scm/scmHeadContentCache.js'
import { createConcurrencyLimiter } from '../../services/scm/concurrencyLimiter.js'
import { waitForCommand } from '../../services/swarm/swarmCommandReady.js'
import {
  latestSwarmComparison,
  latestSwarmSnapshot,
  planSwarmComparisonFiles,
  swarmFileUri,
  swarmGetFileContent,
  type SwarmComparison,
} from '../../services/swarm/swarmFileContent.js'
import type { ChangesReviewTarget } from '../../services/editor/ChangesReviewEditorInput.js'
import {
  buildReviewDiff,
  diffByteSize,
  estimateLineCount,
  MAX_DIFF_BYTES,
  ReviewRevisionAllocator,
} from './reviewDiff.js'
import { toSessionReviewFile } from './sessionReviewSource.js'
import {
  commitFileContentCommand,
  isNewFileStatus,
  isReviewableResource,
  reviewStatusOf,
  type CommitFileDiffContent,
} from './scmReviewSource.js'
import type { ReviewBadge, ReviewDiff, ReviewFile, ReviewStatus } from './reviewTypes.js'

export interface ChangesReviewState {
  readonly files: readonly ReviewFile[]
  readonly refreshing: boolean
  /** The session/group/provider behind the tab is no longer available. */
  readonly unavailable: boolean
  readonly error: string | null
  readonly refresh: () => void
}

const EMPTY_GROUPS: IObservable<readonly IScmGroupModel[]> = observableValue(
  'changesReview.emptyGroups',
  [],
)
const EMPTY_RESOURCES: IObservable<readonly ISourceControlResourceStateDto[]> = observableValue(
  'changesReview.emptyResources',
  [],
)
const EMPTY_HEAD: IObservable<string | undefined> = observableValue(
  'changesReview.emptyHead',
  undefined,
)

interface ComputedDiff {
  readonly revision: number
  readonly diff: ReviewDiff
}

/** Fill `diff` for ready files, one file per macrotask (small files first). */
function useReviewDiffs(files: readonly ReviewFile[]): readonly ReviewFile[] {
  const [computed, setComputed] = useState<ReadonlyMap<string, ComputedDiff>>(() => new Map())
  const computedRef = useRef(computed)
  computedRef.current = computed

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = new Map<string, ComputedDiff>()
    const jobs: ReviewFile[] = []
    for (const file of files) {
      const existing = computedRef.current.get(file.key)
      if (existing && existing.revision === file.revision) {
        next.set(file.key, existing)
      } else if (file.state === 'ready') {
        jobs.push(file)
      }
    }
    if (jobs.length === 0) return

    jobs.sort(
      (a, b) => estimateLineCount(a.baseline, a.current) - estimateLineCount(b.baseline, b.current),
    )
    let index = 0
    const step = (): void => {
      if (cancelled) return
      const file = jobs[index++]
      if (file) {
        next.set(file.key, {
          revision: file.revision,
          diff: buildReviewDiff(file.baseline, file.current),
        })
        setComputed(new Map(next))
      }
      if (index < jobs.length) timer = setTimeout(step, 0)
    }
    timer = setTimeout(step, 0)

    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [files])

  return useMemo(
    () =>
      files.map((file) => {
        const entry = computed.get(file.key)
        return entry && entry.revision === file.revision ? { ...file, diff: entry.diff } : file
      }),
    [files, computed],
  )
}

const noRefresh = (): void => undefined

interface StreamReviewContext {
  readonly signal: AbortSignal
  readonly isCurrent: () => boolean
  readonly allocator: ReviewRevisionAllocator
  readonly publish: (files: readonly ReviewFile[]) => void
}

function loadingReviewFile(
  identity: Pick<ReviewFile, 'key' | 'path' | 'displayPath' | 'dir' | 'uri' | 'status'>,
  target: ReviewFile['target'],
): ReviewFile {
  return {
    ...identity,
    badges: [],
    state: 'loading',
    detail: undefined,
    baseline: '',
    current: '',
    diff: undefined,
    refreshing: false,
    revision: 0,
    target,
  }
}

/**
 * Publish the loading file list immediately, then replace each entry as its
 * content arrives. Aborted or superseded generations stop publishing and stop
 * starting queued reads.
 */
async function streamReviewFiles(
  baseFiles: readonly ReviewFile[],
  fetchOne: (file: ReviewFile) => Promise<ReviewFile>,
  run: <T>(task: () => Promise<T>) => Promise<T>,
  ctx: StreamReviewContext,
): Promise<void> {
  const byKey = new Map(baseFiles.map((file) => [file.key, file]))
  const snapshot = (): readonly ReviewFile[] =>
    ctx.allocator.assignAll(baseFiles.map((base) => byKey.get(base.key)!))
  ctx.publish(snapshot())
  await Promise.all(
    baseFiles.map((base) =>
      run(async () => {
        // Queued reads must not start once the tab is gone.
        if (ctx.signal.aborted) return
        const loaded = await fetchOne(base)
        if (ctx.signal.aborted || !ctx.isCurrent()) return
        byKey.set(base.key, loaded)
        ctx.publish(snapshot())
      }),
    ),
  )
}

export function useSessionReviewFiles(sessionId: string): ChangesReviewState {
  const tracker = useService(ISessionChangeTrackerService)
  const uriIdentity = useService(IUriIdentityService)
  const changes = useObservable(tracker.changesFor(sessionId))
  const allocatorRef = useRef<ReviewRevisionAllocator | null>(null)
  allocatorRef.current ??= new ReviewRevisionAllocator()

  const baseFiles = useMemo(() => {
    const allocator = allocatorRef.current!
    return allocator.assignAll(
      changes.map((change) =>
        toSessionReviewFile(change, uriIdentity.getPathComparisonKey(change.path)),
      ),
    )
  }, [changes, uriIdentity])

  const files = useReviewDiffs(baseFiles)
  return { files, refreshing: false, unavailable: false, error: null, refresh: noRefresh }
}

interface ScmHydratedEntry {
  readonly file: ReviewFile
  readonly mtime: number
  readonly size: number
}

export function useScmReviewFiles(
  target: Extract<ChangesReviewTarget, { kind: 'scm' }>,
): ChangesReviewState {
  const scm = useService(IScmService)
  const fileService = useService(IFileService)
  const commands = useService(ICommandService)
  const uriIdentity = useService(IUriIdentityService)
  const authority = useRemoteAuthority()

  const sourceControls = useObservable(scm.sourceControls)
  const sourceControl = useMemo(
    () => findSourceControl(sourceControls, target, uriIdentity),
    [sourceControls, target, uriIdentity],
  )
  const groups = useObservable(sourceControl?.groups ?? EMPTY_GROUPS)
  const group = useMemo(
    () => groups.find((candidate) => candidate.id === target.groupId),
    [groups, target.groupId],
  )
  const resources = useObservable(group?.resources ?? EMPTY_RESOURCES)
  const headRevision = useObservable(sourceControl?.headRevision ?? EMPTY_HEAD)

  const previousRef = useRef(new Map<string, ScmHydratedEntry>())
  const allocatorRef = useRef<ReviewRevisionAllocator | null>(null)
  allocatorRef.current ??= new ReviewRevisionAllocator()
  const [refreshToken, setRefreshToken] = useState(0)
  const cache = useMemo(
    () =>
      new ScmHeadContentCache((providerId, path) =>
        commands.executeCommand<string | null | undefined>(
          dirtyDiffCommandId(providerId, 'getHeadContent'),
          path,
        ),
      ),
    [commands],
  )
  // A manual refresh re-fetches baselines too: providers without a HEAD
  // revision signal (Perforce) cannot invalidate the cache on their own, so a
  // `p4 sync` + refresh would otherwise keep showing the old have-revision.
  const refresh = useCallback(() => {
    previousRef.current.clear()
    cache.clear()
    setRefreshToken((token) => token + 1)
  }, [cache])

  const [state, setState] = useState<{
    readonly files: readonly ReviewFile[]
    readonly refreshing: boolean
    readonly unavailable: boolean
    readonly error: string | null
  }>({ files: [], refreshing: false, unavailable: false, error: null })

  const generationRef = useRef(0)

  useEffect(() => {
    if (!sourceControl || !group) {
      previousRef.current.clear()
      allocatorRef.current!.reset()
      setState({ files: [], refreshing: false, unavailable: true, error: null })
      return
    }

    const generation = ++generationRef.current
    let cancelled = false
    setState((previous) => ({ ...previous, refreshing: true }))

    const hydrate = async (): Promise<void> => {
      const previous = previousRef.current
      const entries = resources
        .filter(isReviewableResource)
        .map((resource) => ({
          resource,
          key: uriIdentity.getPathComparisonKey(resource.resourceUri),
          status: reviewStatusOf(resource.contextValue),
          displayPath: relativePathUnderRoot(
            uriIdentity,
            sourceControl.rootUri,
            resource.resourceUri,
          ),
        }))
        .sort((a, b) => a.displayPath.localeCompare(b.displayPath))

      const hydrated = await Promise.all(
        entries.map(async (entry): Promise<ScmHydratedEntry> => {
          const previousEntry = previous.get(entry.key)
          return hydrateEntry(entry, previousEntry, {
            providerId: target.providerId,
            groupId: target.groupId,
            headRevision,
            authority,
            cache,
            fileService,
          })
        }),
      )
      if (cancelled || generation !== generationRef.current) return

      const next = new Map<string, ScmHydratedEntry>()
      for (const entry of hydrated) next.set(entry.file.key, entry)
      previousRef.current = next
      setState({
        files: allocatorRef.current!.assignAll(hydrated.map((entry) => entry.file)),
        refreshing: false,
        unavailable: false,
        error: null,
      })
    }

    const timer = setTimeout(() => {
      hydrate().catch((error: unknown) => {
        if (cancelled || generation !== generationRef.current) return
        setState((previous) => ({
          ...previous,
          refreshing: false,
          error: error instanceof Error ? error.message : String(error),
        }))
      })
    }, 150)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    sourceControl,
    group,
    resources,
    headRevision,
    authority,
    cache,
    fileService,
    target.providerId,
    target.groupId,
    uriIdentity,
    refreshToken,
  ])

  const files = useReviewDiffs(state.files)
  return {
    files,
    refreshing: state.refreshing,
    unavailable: state.unavailable,
    error: state.error,
    refresh,
  }
}

export function useCommitReviewFiles(payload: ShowCommitChangesPayload): ChangesReviewState {
  const commands = useService(ICommandService)
  const uriIdentity = useService(IUriIdentityService)
  const authority = useRemoteAuthority()

  const [state, setState] = useState<{
    readonly files: readonly ReviewFile[]
    readonly refreshing: boolean
    readonly unavailable: boolean
    readonly error: string | null
  }>({ files: [], refreshing: false, unavailable: false, error: null })
  const [refreshToken, setRefreshToken] = useState(0)
  const refresh = useCallback(() => setRefreshToken((token) => token + 1), [])
  const allocatorRef = useRef<ReviewRevisionAllocator | null>(null)
  allocatorRef.current ??= new ReviewRevisionAllocator()

  const generationRef = useRef(0)

  useEffect(() => {
    const generation = ++generationRef.current
    const controller = new AbortController()
    setState((previous) => ({ ...previous, refreshing: true }))

    const command = commitFileContentCommand(payload.providerId)
    const run = createConcurrencyLimiter(4)

    const hydrate = async (): Promise<void> => {
      // A restored tab can mount before the extension registered its content command.
      const ready = await waitForCommand(command, controller.signal)
      if (controller.signal.aborted) return
      if (!ready) {
        setState({ files: [], refreshing: false, unavailable: true, error: null })
        return
      }

      const entries = payload.files
        .map((entry) => ({
          entry,
          key: uriIdentity.getPathComparisonKey(entry.resourcePath ?? entry.path),
          status: reviewStatusOf(entry.status.charAt(0)),
        }))
        .sort((a, b) => a.entry.path.localeCompare(b.entry.path))

      const baseFiles = entries.map(({ entry, key, status }) =>
        loadingReviewFile(
          {
            key,
            path: entry.resourcePath ?? entry.path,
            displayPath: entry.path,
            dir: dirnameOf(entry.path),
            uri: fsPathToWorkspaceUri(entry.resourcePath ?? entry.path, authority),
            status,
          },
          { kind: 'commit', entry, payload },
        ),
      )

      await streamReviewFiles(
        baseFiles,
        async (base): Promise<ReviewFile> => {
          if (base.target.kind !== 'commit') return base
          const { entry } = base.target
          try {
            const content = await commands.executeCommand<CommitFileDiffContent | undefined>(
              command,
              entry.args,
            )
            if (!content) {
              // undefined is a failed read, not an empty side (which is an object).
              return { ...base, state: 'unavailable' }
            }
            if (content.original.includes('\0') || content.modified.includes('\0')) {
              return { ...base, state: 'binary' }
            }
            if (diffByteSize(content.original, content.modified) > MAX_DIFF_BYTES) {
              return { ...base, state: 'too-large' }
            }
            return {
              ...base,
              state: 'ready',
              baseline: content.original,
              current: content.modified,
            }
          } catch (error) {
            return {
              ...base,
              state: 'error',
              detail: error instanceof Error ? error.message : String(error),
            }
          }
        },
        run,
        {
          signal: controller.signal,
          isCurrent: () => generation === generationRef.current,
          allocator: allocatorRef.current!,
          publish: (files) => {
            if (controller.signal.aborted || generation !== generationRef.current) return
            setState((previous) => ({ ...previous, files }))
          },
        },
      )
      if (controller.signal.aborted || generation !== generationRef.current) return
      setState((previous) => ({
        ...previous,
        refreshing: false,
        unavailable: false,
        error: null,
      }))
    }

    const timer = setTimeout(() => {
      hydrate().catch((error: unknown) => {
        if (controller.signal.aborted || generation !== generationRef.current) return
        setState((previous) => ({
          ...previous,
          refreshing: false,
          error: error instanceof Error ? error.message : String(error),
        }))
      })
    }, 0)

    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [payload, commands, uriIdentity, authority, refreshToken])

  const files = useReviewDiffs(state.files)
  return {
    files,
    refreshing: state.refreshing,
    unavailable: state.unavailable,
    error: state.error,
    refresh,
  }
}

export function useSwarmReviewFiles(
  target: Extract<ChangesReviewTarget, { kind: 'swarm' }>,
): ChangesReviewState {
  const commands = useService(ICommandService)

  const [state, setState] = useState<{
    readonly files: readonly ReviewFile[]
    readonly refreshing: boolean
    readonly unavailable: boolean
    readonly error: string | null
  }>({ files: [], refreshing: false, unavailable: false, error: null })
  const [refreshToken, setRefreshToken] = useState(0)
  const refresh = useCallback(() => setRefreshToken((token) => token + 1), [])
  const allocatorRef = useRef<ReviewRevisionAllocator | null>(null)
  allocatorRef.current ??= new ReviewRevisionAllocator()

  const generationRef = useRef(0)

  useEffect(() => {
    const generation = ++generationRef.current
    const controller = new AbortController()
    setState((previous) => ({ ...previous, refreshing: true }))
    const run = createConcurrencyLimiter(4)

    const describe = async (
      change: string,
      immutable: boolean,
    ): Promise<SwarmReviewFileDto[] | null> => {
      const result = await commands.executeCommand<SwarmReviewFileDto[]>(
        SwarmCommands.describeVersion,
        {
          change,
          // An immutable archive shelf can never change, so a forced refresh
          // must not pay for a re-fetch of it.
          ...(refreshToken > 0 && !immutable ? { force: true } : {}),
          ...(immutable ? { immutable: true } : {}),
        },
      )
      // undefined = the describe failed; distinguish it from a real empty list
      // so a failed describe doesn't render as "no changes".
      return result ?? null
    }

    const hydrate = async (): Promise<void> => {
      // The Swarm Changes entry point has no opinion on the version, so resolve
      // the latest version against the depot base (what that view shows).
      let comparison: SwarmComparison
      if (target.comparison) {
        comparison = target.comparison
      } else {
        const ready = await waitForCommand(SwarmCommands.getReview, controller.signal)
        if (!ready || controller.signal.aborted) {
          if (!controller.signal.aborted) {
            setState({ files: [], refreshing: false, unavailable: true, error: null })
          }
          return
        }
        const detail = await commands.executeCommand<SwarmReviewDetailDto | undefined>(
          SwarmCommands.getReview,
          { reviewId: target.reviewId, ...(refreshToken > 0 ? { force: true } : {}) },
          true,
        )
        if (controller.signal.aborted) return
        const snapshot = latestSwarmSnapshot(detail ?? null)
        if (!snapshot) {
          setState({ files: [], refreshing: false, unavailable: true, error: null })
          return
        }
        comparison = latestSwarmComparison(snapshot)
      }
      if (!comparison.rightChange) {
        setState({ files: [], refreshing: false, unavailable: true, error: null })
        return
      }

      const ready = await waitForCommand(SwarmCommands.describeVersion, controller.signal)
      if (!ready || controller.signal.aborted) {
        if (!controller.signal.aborted) {
          setState({ files: [], refreshing: false, unavailable: true, error: null })
        }
        return
      }

      // Comparing two versions needs BOTH file lists; only the depot-base case
      // can be read from the right list alone.
      const rightChange = comparison.rightChange
      const [rightDtos, leftDtos] = await Promise.all([
        describe(rightChange, comparison.rightImmutable),
        comparison.leftChange !== null
          ? describe(comparison.leftChange, comparison.leftImmutable)
          : Promise.resolve(null),
      ])
      if (controller.signal.aborted) return
      if (rightDtos === null || (comparison.leftChange !== null && leftDtos === null)) {
        setState({ files: [], refreshing: false, unavailable: true, error: null })
        return
      }

      const resolved = comparison
      const planned = planSwarmComparisonFiles(leftDtos, rightDtos, resolved).sort((a, b) =>
        a.file.path.localeCompare(b.file.path),
      )
      const baseFiles = planned.map(({ file: dto, sides }) =>
        loadingReviewFile(
          {
            key: dto.depotFile,
            path: dto.path,
            displayPath: dto.path,
            dir: dirnameOf(dto.path),
            uri: swarmFileUri(dto.path),
            status: reviewStatusOf(dto.status.charAt(0)),
          },
          { kind: 'swarm', reviewId: target.reviewId, file: dto, comparison: resolved, sides },
        ),
      )
      await streamReviewFiles(
        baseFiles,
        async (base): Promise<ReviewFile> => {
          if (base.target.kind !== 'swarm') return base
          const { file: dto, sides } = base.target
          try {
            const [left, right] = await Promise.all([
              swarmGetFileContent(
                commands,
                dto.depotFile,
                sides.originalRevision,
                sides.originalImmutable,
              ),
              swarmGetFileContent(
                commands,
                dto.depotFile,
                sides.modifiedRevision,
                sides.modifiedImmutable,
              ),
            ])
            const fetchError = left.error ?? right.error
            if (fetchError !== undefined) {
              return { ...base, state: 'error', detail: fetchError }
            }
            if (left.content.includes('\0') || right.content.includes('\0')) {
              return { ...base, state: 'binary' }
            }
            if (diffByteSize(left.content, right.content) > MAX_DIFF_BYTES) {
              return { ...base, state: 'too-large' }
            }
            return { ...base, state: 'ready', baseline: left.content, current: right.content }
          } catch (error) {
            return {
              ...base,
              state: 'error',
              detail: error instanceof Error ? error.message : String(error),
            }
          }
        },
        run,
        {
          signal: controller.signal,
          isCurrent: () => generation === generationRef.current,
          allocator: allocatorRef.current!,
          publish: (files) => {
            if (controller.signal.aborted || generation !== generationRef.current) return
            setState((previous) => ({
              ...previous,
              files,
              refreshing: true,
              unavailable: false,
              error: null,
            }))
          },
        },
      )
      if (controller.signal.aborted || generation !== generationRef.current) return
      setState((previous) => ({ ...previous, refreshing: false }))
    }

    hydrate().catch((error: unknown) => {
      if (controller.signal.aborted || generation !== generationRef.current) return
      setState((previous) => ({
        ...previous,
        refreshing: false,
        error: error instanceof Error ? error.message : String(error),
      }))
    })

    return () => controller.abort()
  }, [target, commands, refreshToken])

  const files = useReviewDiffs(state.files)
  return {
    files,
    refreshing: state.refreshing,
    unavailable: state.unavailable,
    error: state.error,
    refresh,
  }
}

function findSourceControl(
  sourceControls: readonly IScmSourceControlModel[],
  target: Extract<ChangesReviewTarget, { kind: 'scm' }>,
  uriIdentity: IUriIdentityService,
): IScmSourceControlModel | undefined {
  if (target.rootUri !== undefined) {
    // A restored/held-open tab names a specific repository. Silently falling
    // back to another repo of the same provider would label B's files as A's.
    const rootUri = target.rootUri
    return sourceControls.find(
      (sourceControl) =>
        sourceControl.id === target.providerId &&
        sourceControl.rootUri !== undefined &&
        uriIdentity.arePathsEqual(sourceControl.rootUri, rootUri),
    )
  }
  return sourceControls.find((sourceControl) => sourceControl.id === target.providerId)
}

function relativePathUnderRoot(
  uriIdentity: IUriIdentityService,
  root: string | undefined,
  path: string,
): string {
  if (root === undefined) return path
  return uriIdentity.relativePathUnder(root, path) ?? path
}

function dirnameOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index === -1 ? '' : path.slice(0, index)
}

interface HydrateInput {
  readonly resource: ISourceControlResourceStateDto
  readonly key: string
  readonly status: ReviewStatus
  readonly displayPath: string
}

interface HydrateDeps {
  readonly providerId: string
  readonly groupId: string
  readonly headRevision: string | undefined
  readonly authority: string | undefined
  readonly cache: ScmHeadContentCache
  readonly fileService: IFileService
}

async function hydrateEntry(
  entry: HydrateInput,
  previous: ScmHydratedEntry | undefined,
  deps: HydrateDeps,
): Promise<ScmHydratedEntry> {
  const uri = fsPathToWorkspaceUri(entry.resource.resourceUri, deps.authority)
  const target = {
    kind: 'scm' as const,
    resource: entry.resource,
    providerId: deps.providerId,
    groupId: deps.groupId,
  }

  const isNew = isNewFileStatus(entry.status)
  const isDeleted = entry.status === 'deleted'
  const badges: ReviewBadge[] = []
  let baseline = ''
  let state: ReviewFile['state'] = 'ready'
  let detail: string | undefined
  if (!isNew) {
    const head = await deps.cache.get(
      deps.providerId,
      entry.key,
      deps.headRevision,
      entry.resource.resourceUri,
    )
    // undefined = the provider command isn't registered yet (extension still
    // activating): the baseline is unknown, so surface it instead of diffing
    // against a fabricated empty side. null = the file genuinely has no HEAD.
    if (head === undefined) {
      badges.push('baseline-unavailable')
      state = 'unavailable'
      detail = 'HEAD baseline is unavailable.'
    } else {
      baseline = head ?? ''
    }
  }

  let current = ''
  let mtime = previous?.mtime ?? 0
  let size = previous?.size ?? 0

  if (!isDeleted && state === 'ready') {
    try {
      const stat = await deps.fileService.stat(uri)
      mtime = stat.mtime
      size = stat.size
      if (size > MAX_DIFF_BYTES) {
        state = 'too-large'
      } else if (
        previous &&
        previous.file.state === 'ready' &&
        previous.mtime === mtime &&
        previous.size === size
      ) {
        current = previous.file.current
      } else if ((await probeIsBinary(deps.fileService, uri)) === true) {
        state = 'binary'
      } else {
        current = await deps.fileService.readFileText(uri)
      }
    } catch (error) {
      if (error instanceof FileSystemError && error.code === 'ENOENT') {
        // The file is gone from disk but the resource is not marked deleted;
        // treat the working side as genuinely absent (matches the provider).
        current = ''
      } else {
        state = 'error'
        detail = error instanceof Error ? error.message : String(error)
      }
    }
  }

  const file: ReviewFile = {
    key: entry.key,
    path: entry.resource.resourceUri,
    displayPath: entry.displayPath,
    dir: dirnameOf(entry.displayPath),
    uri,
    status: entry.status,
    badges,
    state,
    detail,
    baseline,
    current,
    diff: undefined,
    refreshing: false,
    revision: 0,
    target,
  }
  return { file, mtime, size }
}
