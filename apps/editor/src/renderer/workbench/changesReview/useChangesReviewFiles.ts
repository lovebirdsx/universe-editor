/*---------------------------------------------------------------------------------------------
 *  Data sources for the changes review editor.
 *
 *  Session reviews reuse the change tracker's full baseline/current pair. SCM
 *  reviews hydrate each working-tree resource: baseline from the owning
 *  provider's `getHeadContent` (cached by HEAD + path), current from disk. Both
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
  type ISourceControlResourceStateDto,
  type ShowCommitChangesPayload,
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
import type { ChangesReviewTarget } from '../../services/editor/ChangesReviewEditorInput.js'
import {
  buildReviewDiff,
  diffByteSize,
  diffFingerprint,
  estimateLineCount,
  MAX_DIFF_BYTES,
} from './reviewDiff.js'
import { toSessionReviewFile } from './sessionReviewSource.js'
import { isNewFileStatus, isReviewableResource, reviewStatusOf } from './scmReviewSource.js'
import { commitFileContentCommand, type CommitFileDiffContent } from './commitReviewSource.js'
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

export function useSessionReviewFiles(sessionId: string): ChangesReviewState {
  const tracker = useService(ISessionChangeTrackerService)
  const uriIdentity = useService(IUriIdentityService)
  const changes = useObservable(tracker.changesFor(sessionId))
  const revisionsRef = useRef(new Map<string, { fingerprint: string; revision: number }>())

  const baseFiles = useMemo(() => {
    const revisions = new Map<string, { fingerprint: string; revision: number }>()
    const files = changes.map((change) => {
      const key = uriIdentity.getPathComparisonKey(change.path)
      const fingerprint = `${diffFingerprint(change.baseline, change.current)}:${change.hasTexts}`
      const previous = revisionsRef.current.get(key)
      const revision =
        previous?.fingerprint === fingerprint ? previous.revision : (previous?.revision ?? 0) + 1
      revisions.set(key, { fingerprint, revision })
      return { ...toSessionReviewFile(change, key), revision }
    })
    revisionsRef.current = revisions
    return files
  }, [changes, uriIdentity])

  const files = useReviewDiffs(baseFiles)
  return { files, refreshing: false, unavailable: false, error: null, refresh: noRefresh }
}

interface ScmHydratedEntry {
  readonly file: ReviewFile
  readonly fingerprint: string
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
    () => findSourceControl(sourceControls, target),
    [sourceControls, target],
  )
  const groups = useObservable(sourceControl?.groups ?? EMPTY_GROUPS)
  const group = useMemo(
    () => groups.find((candidate) => candidate.id === target.groupId),
    [groups, target.groupId],
  )
  const resources = useObservable(group?.resources ?? EMPTY_RESOURCES)
  const headRevision = useObservable(sourceControl?.headRevision ?? EMPTY_HEAD)

  const previousRef = useRef(new Map<string, ScmHydratedEntry>())
  const [refreshToken, setRefreshToken] = useState(0)
  const refresh = useCallback(() => {
    previousRef.current.clear()
    setRefreshToken((token) => token + 1)
  }, [])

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
        files: [...next.values()].map((entry) => entry.file),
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

  const generationRef = useRef(0)

  useEffect(() => {
    const generation = ++generationRef.current
    let cancelled = false
    setState((previous) => ({ ...previous, refreshing: true }))

    const command = commitFileContentCommand(payload.providerId)
    const run = createConcurrencyLimiter(4)

    const hydrate = async (): Promise<void> => {
      const entries = payload.files
        .map((entry) => ({
          entry,
          key: uriIdentity.getPathComparisonKey(entry.resourcePath ?? entry.path),
          status: reviewStatusOf(entry.status.charAt(0)),
        }))
        .sort((a, b) => a.entry.path.localeCompare(b.entry.path))

      const files = await Promise.all(
        entries.map(({ entry, key, status }) =>
          run(async (): Promise<ReviewFile> => {
            const displayPath = entry.path
            const base: ReviewFile = {
              key,
              path: entry.resourcePath ?? entry.path,
              displayPath,
              dir: dirnameOf(displayPath),
              uri: fsPathToWorkspaceUri(entry.resourcePath ?? entry.path, authority),
              status,
              badges: [],
              state: 'loading',
              detail: undefined,
              baseline: '',
              current: '',
              diff: undefined,
              refreshing: false,
              revision: 0,
              target: { kind: 'commit', entry, payload },
            }
            try {
              const content = await commands.executeCommand<CommitFileDiffContent | undefined>(
                command,
                entry.args,
              )
              if (!content) {
                return { ...base, badges: ['baseline-unavailable'], state: 'unavailable' }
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
          }),
        ),
      )
      if (cancelled || generation !== generationRef.current) return
      setState({ files, refreshing: false, unavailable: false, error: null })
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
    }, 0)

    return () => {
      cancelled = true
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

function findSourceControl(
  sourceControls: readonly IScmSourceControlModel[],
  target: Extract<ChangesReviewTarget, { kind: 'scm' }>,
): IScmSourceControlModel | undefined {
  return (
    sourceControls.find(
      (sourceControl) =>
        sourceControl.id === target.providerId &&
        (target.rootUri === undefined || sourceControl.rootUri === target.rootUri),
    ) ?? sourceControls.find((sourceControl) => sourceControl.id === target.providerId)
  )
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
  if (!isNew) {
    const head = await deps.cache.get(
      deps.providerId,
      entry.key,
      deps.headRevision,
      entry.resource.resourceUri,
    )
    if (head === undefined) badges.push('baseline-unavailable')
    else baseline = head ?? ''
  }

  let current = ''
  let state: ReviewFile['state'] = 'ready'
  let detail: string | undefined
  let mtime = previous?.mtime ?? 0
  let size = previous?.size ?? 0

  if (!isDeleted) {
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
        current = ''
      } else {
        state = 'error'
        detail = error instanceof Error ? error.message : String(error)
      }
    }
  }

  const fingerprint = `${diffFingerprint(baseline, current)}:${state}`
  const revision =
    previous && previous.fingerprint === fingerprint
      ? previous.file.revision
      : (previous?.file.revision ?? 0) + 1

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
    revision,
    target,
  }
  return { file, fingerprint, mtime, size }
}
