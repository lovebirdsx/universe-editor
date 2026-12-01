/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SwarmReviewEditor — main-area tab showing one Swarm review: header (state
 *  badge, author, participants + votes), description, a version selector, and the
 *  changed-file list for the selected version. Clicking a file opens its diff
 *  (P3). Review-level + inline comments arrive in P3/P4. All wire logic is behind
 *  ICommandService. State is cached in swarmReviewDetailCache for instant reopen.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileDiff, RefreshCw } from 'lucide-react'
import {
  ICommandService,
  IConfigurationService,
  IDialogService,
  IEditorGroupsService,
  IEditorService,
  IInstantiationService,
  ILoggerService,
  INotificationService,
  IOpenerService,
  IStorageService,
  IUriIdentityService,
  IWorkspaceService,
  StorageScope,
  type IEditorInput,
  localize,
} from '@universe-editor/platform'
import { Button, IconButton, Spinner, cx } from '@universe-editor/workbench-ui'
import {
  SwarmCommands,
  type SwarmAddCommentRequest,
  type SwarmCommentDto,
  type SwarmDescribeVersionRequest,
  type SwarmGetReviewRequest,
  type SwarmListCommentsRequest,
  type SwarmObliterateReviewRequest,
  type SwarmReviewDetailDto,
  type SwarmReviewDto,
  type SwarmReviewFileDto,
  type SwarmTransitionRequest,
  type SwarmUpdateReviewRequest,
  type SwarmVoteRequest,
} from '@universe-editor/extensions-common'
import { useObservable, useService } from '../useService.js'
import { SwarmReviewEditorInput } from '../../services/editor/SwarmReviewEditorInput.js'
import type { OpenTarget } from '../../services/editor/openTarget.js'
import type { OpenTargetServices } from '../../services/editor/openWithTarget.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { openSwarmFileDiff } from '../../services/swarm/openSwarmFileDiff.js'
import { type SwarmComparison } from '../../services/swarm/swarmFileContent.js'
import { openChangesReview } from '../changesReview/openChangesReview.js'
import { applySwarmReviewToLocal } from '../../services/swarm/swarmApplyToLocal.js'
import { resolveReviewStream } from '../../services/swarm/swarmApplyPlan.js'
import { waitForCommand } from '../../services/swarm/swarmCommandReady.js'
import { buildSwarmReviewUrl } from '../../services/swarm/swarmReviewUrl.js'
import {
  swarmReviewDetailCache,
  swarmReviewFilesViewState,
  fingerprintSwarmVersions,
  getSwarmReviewEditorState,
  updateSwarmReviewEditorState,
  notifyReviewMutated,
  type SwarmReviewFilesViewMode,
} from '../../services/swarm/swarmViewState.js'
import { swarmIgnoreStore } from '../../services/swarm/swarmIgnoreStore.js'
import { SwarmReviewFiles } from './SwarmReviewFiles.js'
import styles from './SwarmReviewEditor.module.css'

const FILES_VIEW_MODE_STORAGE_KEY = 'swarm.reviewFiles.viewMode'
const REVIEW_REFRESH_INTERVAL_MS = 60_000

/** When off, the open review no longer re-fetches on the minute timer; the
 *  title-bar manual refresh button is unaffected. */
const AUTO_REFRESH_CONFIG_KEY = 'perforce.swarm.autoRefresh.enabled'

const STATE_CLASS: Record<string, string | undefined> = {
  needsReview: styles['stateNeedsReview'],
  needsRevision: styles['stateNeedsRevision'],
  approved: styles['stateApproved'],
  rejected: styles['stateRejected'],
  archived: styles['stateArchived'],
}

/** Transition state keys that irreversibly commit the shelved change. */
function isCommitTransition(state: string): boolean {
  return state.includes('commit')
}

export function SwarmReviewEditor({ input }: { input: IEditorInput }) {
  const commands = useService(ICommandService)
  const configuration = useService(IConfigurationService)
  const dialog = useService(IDialogService)
  const editorService = useService(IEditorService)
  const groups = useService(IEditorGroupsService)
  const inst = useService(IInstantiationService)
  const aux = useService(IAuxiliaryEditorWindowService)
  const loggerService = useService(ILoggerService)
  const logger = useMemo(
    () => loggerService.createLogger({ id: 'swarmReview', name: 'Swarm Review' }),
    [loggerService],
  )
  const notifications = useService(INotificationService)
  const opener = useService(IOpenerService)
  const storage = useService(IStorageService)
  const uriIdentity = useService(IUriIdentityService)
  const workspaceService = useService(IWorkspaceService)
  const targets = useMemo<OpenTargetServices>(
    () => ({ groups, inst, uriIdentity, aux }),
    [groups, inst, uriIdentity, aux],
  )
  const reviewId = input instanceof SwarmReviewEditorInput ? input.reviewId : ''
  const filesViewMode = useObservable(swarmReviewFilesViewState.viewMode)

  const [detail, setDetail] = useState<SwarmReviewDetailDto | null>(
    swarmReviewDetailCache.get(reviewId) ?? null,
  )
  // Restore the per-review editor UI state (version selectors, draft, scroll)
  // captured when this tab was last active — survives the unmount that happens
  // whenever the tab is deactivated. In-memory only (not across restarts). Read
  // once at mount (useRef) so our own scroll writes don't churn the restore.
  const savedStateRef = useRef(getSwarmReviewEditorState(reviewId))
  const savedState = savedStateRef.current
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [files, setFiles] = useState<SwarmReviewFileDto[] | null>(null)
  // Version identity is the INDEX into detail.versions, never the rev number:
  // re-shelving an unapproved review appends entries that all report the same
  // rev (it only increments on approve), so keying on `version` collapses
  // distinct versions into the first entry (select stuck on the oldest shelf).
  const [selectedVersionIdx, setSelectedVersionIdx] = useState<number | null>(
    savedState?.selectedVersionIdx ??
      (detail && detail.versions.length > 0 ? detail.versions.length - 1 : null),
  )
  /** The base version INDEX to compare against (left side); null = the version before it. */
  const [compareVersionIdx, setCompareVersionIdx] = useState<number | null>(
    savedState?.compareVersionIdx ?? null,
  )
  // The versions-list fingerprint the current selection was made against. A
  // re-shelve appends a version and changes the fingerprint — a restored or
  // long-held selection then points at a superseded version and must jump to
  // the latest (compare resets to the depot base).
  const selectionFingerprintRef = useRef(
    savedState?.versionsFingerprint ?? (detail ? fingerprintSwarmVersions(detail.versions) : null),
  )
  const [comments, setComments] = useState<SwarmCommentDto[] | null>(null)
  const [commentDraft, setCommentDraft] = useState(savedState?.commentDraft ?? '')
  const loadAbortRef = useRef<AbortController | null>(null)
  const detailRef = useRef(detail)
  const commentsRef = useRef(comments)
  const commentsLoadRef = useRef(0)
  const consumedFilesRefreshRef = useRef(0)
  /** The archive-shelf change whose file list is already loaded — lets refresh
   *  ticks skip re-describing an immutable snapshot entirely. */
  const loadedImmutableChangeRef = useRef<string | null>(null)
  const filesViewModeRestoredRef = useRef(false)
  const [filesRefreshGeneration, setFilesRefreshGeneration] = useState(0)
  const [ignored, setIgnored] = useState(() => swarmIgnoreStore.isIgnored(reviewId))
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(
    () => configuration.get<boolean>(AUTO_REFRESH_CONFIG_KEY) ?? true,
  )

  useEffect(() => {
    const sub = configuration.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(AUTO_REFRESH_CONFIG_KEY)) {
        setAutoRefreshEnabled(configuration.get<boolean>(AUTO_REFRESH_CONFIG_KEY) ?? true)
      }
    })
    return () => sub.dispose()
  }, [configuration])

  const reviewUrl = buildSwarmReviewUrl(configuration.get<string>('perforce.swarm.url'), reviewId)

  useEffect(() => {
    detailRef.current = detail
  }, [detail])

  useEffect(() => {
    commentsRef.current = comments
  }, [comments])

  // Persist the per-review editor UI state so it survives the unmount that
  // happens whenever this tab is deactivated (in-memory, keyed by review id).
  useEffect(() => {
    if (!reviewId) return
    updateSwarmReviewEditorState(reviewId, { selectedVersionIdx })
  }, [reviewId, selectedVersionIdx])

  useEffect(() => {
    if (!reviewId) return
    updateSwarmReviewEditorState(reviewId, { compareVersionIdx })
  }, [reviewId, compareVersionIdx])

  useEffect(() => {
    if (!reviewId) return
    updateSwarmReviewEditorState(reviewId, { commentDraft })
  }, [reviewId, commentDraft])

  const load = useCallback(
    // Restore/auto loads are silent; user-triggered refreshes keep the toast +
    // error-state path (silent hides the host's UI and rethrows the marker).
    (force = false, silent = true) => {
      if (!reviewId) return
      loadAbortRef.current?.abort()
      const controller = new AbortController()
      loadAbortRef.current = controller
      setLoading(true)
      setError(null)
      void (async () => {
        const ready = await waitForCommand(SwarmCommands.getReview, controller.signal)
        if (controller.signal.aborted) return
        if (!ready) {
          if (!detailRef.current) {
            setError(
              localize(
                'swarm.commands.unavailable',
                'Swarm is unavailable. Check the Perforce extension and connection.',
              ),
            )
          }
          return
        }
        const r = await commands.executeCommand<SwarmReviewDetailDto | undefined>(
          SwarmCommands.getReview,
          (force ? { reviewId, force: true } : { reviewId }) satisfies SwarmGetReviewRequest,
          silent,
        )
        if (controller.signal.aborted) return
        if (!r) {
          if (!detailRef.current) {
            setError(
              localize('swarm.review.unavailable', 'Review #{0} is unavailable.', { 0: reviewId }),
            )
          }
          return
        }
        detailRef.current = r
        setDetail(r)
        swarmReviewDetailCache.set(reviewId, r)
        const latestIdx = r.versions.length > 0 ? r.versions.length - 1 : null
        const fp = fingerprintSwarmVersions(r.versions)
        if (fp !== selectionFingerprintRef.current) {
          // The review was re-shelved since this selection was made — the
          // remembered indexes name superseded versions, so follow the latest.
          setSelectedVersionIdx(latestIdx)
          setCompareVersionIdx(null)
        } else {
          setSelectedVersionIdx((current) => {
            if (current === null) return latestIdx
            return current < r.versions.length ? current : latestIdx
          })
          setCompareVersionIdx((current) =>
            current === null || current < r.versions.length ? current : null,
          )
        }
        selectionFingerprintRef.current = fp
        updateSwarmReviewEditorState(reviewId, { versionsFingerprint: fp })
      })()
        .catch((e: unknown) => {
          if (!controller.signal.aborted && !detailRef.current) {
            setError(e instanceof Error ? e.message : String(e))
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false)
        })
    },
    [commands, reviewId],
  )

  const vote = useCallback(
    (value: 'up' | 'down' | 'clear') => {
      if (!reviewId || busy) return
      setBusy(true)
      const req: SwarmVoteRequest = { reviewId, vote: value }
      const selectedEntry =
        selectedVersionIdx === null ? null : detail?.versions[selectedVersionIdx]
      if (selectedEntry) req.version = selectedEntry.version
      void commands
        .executeCommand(SwarmCommands.vote, req)
        .then(() => {
          notifyReviewMutated(reviewId)
          load(true, false)
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setBusy(false))
    },
    [commands, reviewId, detail, selectedVersionIdx, busy, load],
  )

  const transition = useCallback(
    async (state: string, label: string) => {
      if (!reviewId || busy) return
      const commit = isCommitTransition(state)
      if (commit) {
        const res = await dialog.confirm({
          type: 'warning',
          message: localize('swarm.commit.confirm', 'Approve and commit review #{0}?', {
            0: reviewId,
          }),
          detail: localize(
            'swarm.commit.detail',
            'This submits the shelved change to the depot. This action cannot be undone.',
          ),
          primaryButton: label,
        })
        if (!res.confirmed) return
      }
      setBusy(true)
      const req: SwarmTransitionRequest = { reviewId, state }
      if (commit) req.commit = true
      void commands
        .executeCommand(SwarmCommands.transition, req)
        .then(() => {
          notifyReviewMutated(reviewId)
          load(true, false)
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setBusy(false))
    },
    [commands, dialog, reviewId, busy, load],
  )

  const updateReview = useCallback(() => {
    if (!reviewId || busy) return
    setBusy(true)
    const req: SwarmUpdateReviewRequest = { reviewId }
    void commands
      .executeCommand(SwarmCommands.updateReview, req)
      .then((ok) => {
        if (ok) {
          notifyReviewMutated(reviewId)
          load(true, false)
          setFilesRefreshGeneration((value) => value + 1)
        }
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }, [commands, reviewId, busy, load])

  const obliterateReview = useCallback(async () => {
    if (!reviewId || busy) return
    const result = await dialog.confirm({
      type: 'warning',
      message: localize('swarm.obliterate.confirm', 'Obliterate review #{0}?', { 0: reviewId }),
      detail: localize(
        'swarm.obliterate.detail',
        'This permanently discards the review. This action cannot be undone.',
      ),
      primaryButton: localize('swarm.obliterate.button', 'Obliterate Review'),
    })
    if (!result.confirmed) return
    setBusy(true)
    try {
      const succeeded = await commands.executeCommand<boolean>(SwarmCommands.obliterateReview, {
        reviewId,
      } satisfies SwarmObliterateReviewRequest)
      if (succeeded) {
        swarmReviewDetailCache.delete(reviewId)
        notifyReviewMutated(reviewId)
        editorService.closeEditor(input.id)
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [busy, commands, dialog, editorService, input.id, reviewId])

  useEffect(() => {
    void swarmIgnoreStore.attach(storage)
    const sub = swarmIgnoreStore.onDidChange(() => setIgnored(swarmIgnoreStore.isIgnored(reviewId)))
    return () => sub.dispose()
  }, [storage, reviewId])

  // Ignore / unignore this review — moves it out of "Needs My Action" into the
  // Ignored group in the sidebar. Pure client state (swarmIgnoreStore, shared
  // with the list view); the snapshot lets the Ignored group render even if the
  // dashboard later stops returning this review.
  const toggleIgnore = useCallback(() => {
    if (!reviewId) return
    if (swarmIgnoreStore.isIgnored(reviewId)) {
      swarmIgnoreStore.unignore(reviewId)
      return
    }
    const d = detailRef.current
    const snapshot: SwarmReviewDto = {
      id: reviewId,
      state: d?.state ?? 'needsReview',
      stateLabel: d?.stateLabel ?? '',
      author: d?.author ?? '',
      description: (d?.description ?? '').split('\n')[0] ?? '',
      upVotes: d?.participants.filter((p) => p.vote > 0).length ?? 0,
      downVotes: d?.participants.filter((p) => p.vote < 0).length ?? 0,
      commentCount: d?.commentCount ?? 0,
      openTaskCount: d?.openTaskCount ?? 0,
      testStatus: d?.testStatus ?? 'none',
      updated: d?.updated ?? Date.now(),
    }
    swarmIgnoreStore.ignore(snapshot)
  }, [reviewId])

  const changeForVersion = useCallback(
    (versionIdx: number | null): string | null => {
      if (versionIdx === null) return null
      const entry = detail?.versions[versionIdx]
      return entry?.archiveChange ?? entry?.change ?? null
    },
    [detail],
  )

  // A version backed by an archive shelf is a content-addressed snapshot: its
  // diff content can be cached forever (unlike the author's re-shelvable CL).
  const immutableForVersion = useCallback(
    (versionIdx: number | null): boolean => {
      if (versionIdx === null) return false
      return detail?.versions[versionIdx]?.archiveChange !== undefined
    },
    [detail],
  )

  // The comparison shared by the single-file diff opener and the continuous
  // review tab. Left defaults to the depot base (0), matching the file list,
  // which is computed as "shelf vs depot base"; the Compare dropdown picks an
  // earlier version for a version diff. REV numbers are for display + comment
  // anchoring only (0 = depot base); identity flows through the changes.
  const comparison = useMemo<SwarmComparison | null>(() => {
    const rightChange = changeForVersion(selectedVersionIdx)
    if (rightChange === null) return null
    return {
      rightChange,
      rightRev:
        selectedVersionIdx === null
          ? null
          : (detail?.versions[selectedVersionIdx]?.version ?? null),
      rightImmutable: immutableForVersion(selectedVersionIdx),
      leftChange: compareVersionIdx === null ? null : changeForVersion(compareVersionIdx),
      leftVersion:
        compareVersionIdx === null ? 0 : (detail?.versions[compareVersionIdx]?.version ?? 0),
      leftImmutable: immutableForVersion(compareVersionIdx),
    }
  }, [detail, changeForVersion, selectedVersionIdx, compareVersionIdx, immutableForVersion])

  // Load the selected version's files. Use the immutable archive shelf (via
  // changeForVersion), not the author's raw changelist: the latter can be
  // re-shelved / emptied after the version was recorded, which would make the
  // file list drift or come back empty (see the diff data-source rule).
  const selectedChange = useMemo(
    () => changeForVersion(selectedVersionIdx),
    [changeForVersion, selectedVersionIdx],
  )
  const selectedStream = useMemo(
    () => resolveReviewStream(detail, selectedVersionIdx),
    [detail, selectedVersionIdx],
  )

  // Apply the selected version's files to the workspace via `p4 unshelve -f`
  // (host-side command). The immutable archive snapshot (selectedChange) is the
  // source, so a re-shelved author changelist can't drift what gets applied.
  // The confirm/plan/send/toast flow is shared with the Reviews view's context
  // menu entry (swarmApplyToLocal.ts).
  const applyToLocal = useCallback(() => {
    const change = selectedChange
    const versionFiles = files
    if (!reviewId || busy || !change || !versionFiles?.length) return
    return applySwarmReviewToLocal(
      {
        reviewId,
        change,
        files: versionFiles,
        ...(selectedStream !== undefined ? { stream: selectedStream } : {}),
      },
      {
        commands,
        dialog,
        notifications,
        storage,
        uriIdentity,
        workspaceService,
        onError: setError,
      },
    )
  }, [
    busy,
    commands,
    dialog,
    files,
    notifications,
    reviewId,
    selectedChange,
    selectedStream,
    storage,
    uriIdentity,
    workspaceService,
  ])

  // Open a file's diff between the compare (left) and selected (right) versions.
  // Both sides are p4 snapshots at their version's backing change, so line numbers
  // stay aligned with Swarm's inline-comment coordinates. The routing / tab-reuse
  // mechanics are shared with the Swarm Changes sidebar view.
  const openFileDiff = useCallback(
    async (file: SwarmReviewFileDto, openTarget: OpenTarget = 'default') => {
      if (!detail || !comparison) return
      await openSwarmFileDiff(
        {
          reviewId: detail.id,
          file,
          comparison,
          openTarget,
        },
        {
          commands,
          editorService,
          inst,
          logger,
          notifications,
          onError: setError,
          targets,
        },
      )
    },
    [commands, editorService, inst, detail, comparison, logger, notifications, targets],
  )

  // Continuous review of the currently selected comparison (selected version vs
  // the compare base / depot base).
  const reviewChanges = useCallback(() => {
    if (!detail || !comparison) return
    openChangesReview({ kind: 'swarm', reviewId: detail.id, comparison }, { editorService })
  }, [detail, comparison, editorService])

  const loadComments = useCallback(
    (signal?: AbortSignal, force = false, silent = true) => {
      if (!reviewId) return
      const request = ++commentsLoadRef.current
      void (async () => {
        const ready = await waitForCommand(SwarmCommands.listComments, signal)
        if (!ready || signal?.aborted) {
          if (!signal?.aborted) setComments([])
          return
        }
        const result = await commands.executeCommand<SwarmCommentDto[]>(
          SwarmCommands.listComments,
          {
            reviewId,
            ...(force ? { force: true } : {}),
          } satisfies SwarmListCommentsRequest,
          silent,
        )
        if (!signal?.aborted && request === commentsLoadRef.current) setComments(result ?? [])
      })().catch(() => {
        if (
          !signal?.aborted &&
          request === commentsLoadRef.current &&
          commentsRef.current === null
        ) {
          setComments([])
        }
      })
    },
    [commands, reviewId],
  )

  const addComment = useCallback(() => {
    const body = commentDraft.trim()
    if (!reviewId || !body || busy) return
    setBusy(true)
    const req: SwarmAddCommentRequest = { reviewId, body }
    void commands
      .executeCommand(SwarmCommands.addComment, req)
      .then(() => {
        setCommentDraft('')
        loadComments(undefined, true, false)
        load(true, false)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }, [commands, reviewId, commentDraft, busy, loadComments, load])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!detail) return
    const controller = new AbortController()
    loadComments(controller.signal)
    return () => controller.abort()
  }, [detail, loadComments])

  useEffect(() => () => loadAbortRef.current?.abort(), [])

  const refresh = useCallback(
    // The minute timer is background noise and stays silent; the refresh button
    // is a user action and keeps the toast/error path.
    (manual = true) => {
      setFilesRefreshGeneration((value) => value + 1)
      load(true, !manual)
      loadComments(undefined, true, !manual)
    },
    [load, loadComments],
  )

  useEffect(() => {
    if (!autoRefreshEnabled) return
    const timer = setInterval(() => refresh(false), REVIEW_REFRESH_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [refresh, autoRefreshEnabled])

  useEffect(() => {
    let active = true
    void storage
      .get<SwarmReviewFilesViewMode>(FILES_VIEW_MODE_STORAGE_KEY, StorageScope.GLOBAL)
      .then((stored) => {
        if (!active) return
        if (stored === 'list' || stored === 'tree') swarmReviewFilesViewState.setViewMode(stored)
        filesViewModeRestoredRef.current = true
      })
    return () => {
      active = false
    }
  }, [storage])

  useEffect(() => {
    if (!filesViewModeRestoredRef.current) return
    void storage.set(FILES_VIEW_MODE_STORAGE_KEY, filesViewMode, StorageScope.GLOBAL)
  }, [filesViewMode, storage])

  // An archive shelf is a permanent snapshot: describe it once, cache forever,
  // and never force-refresh it. Only a version that falls back to the author's
  // (re-shelvable) changelist stays on the short-TTL + force path — otherwise the
  // minute-interval refresh would re-run `p4 describe -S -s` every tick and churn
  // the file list even though the archived snapshot can't have changed.
  const selectedChangeImmutable = useMemo(
    () => immutableForVersion(selectedVersionIdx),
    [immutableForVersion, selectedVersionIdx],
  )
  useEffect(() => {
    if (!selectedChange) {
      setFiles(null)
      return
    }
    // An already-loaded archive shelf can't change: skip the whole round-trip on
    // subsequent refresh ticks so the file list never re-renders needlessly.
    if (selectedChangeImmutable && loadedImmutableChangeRef.current === selectedChange) {
      if (filesRefreshGeneration > consumedFilesRefreshRef.current) {
        consumedFilesRefreshRef.current = filesRefreshGeneration
      }
      return
    }
    const force =
      !selectedChangeImmutable && filesRefreshGeneration > consumedFilesRefreshRef.current
    if (filesRefreshGeneration > consumedFilesRefreshRef.current) {
      consumedFilesRefreshRef.current = filesRefreshGeneration
    }
    const controller = new AbortController()
    void (async () => {
      const ready = await waitForCommand(SwarmCommands.describeVersion, controller.signal)
      if (!ready || controller.signal.aborted) {
        if (!controller.signal.aborted) setFiles((current) => current ?? [])
        return
      }
      const result = await commands.executeCommand<SwarmReviewFileDto[]>(
        SwarmCommands.describeVersion,
        {
          change: selectedChange,
          ...(force ? { force: true } : {}),
          ...(selectedChangeImmutable ? { immutable: true } : {}),
        } satisfies SwarmDescribeVersionRequest,
      )
      if (controller.signal.aborted) return
      if (selectedChangeImmutable) loadedImmutableChangeRef.current = selectedChange
      setFiles(result ?? [])
    })().catch(() => {
      if (!controller.signal.aborted) setFiles((current) => current ?? [])
    })
    return () => controller.abort()
  }, [commands, selectedChange, selectedChangeImmutable, filesRefreshGeneration])

  if (error) {
    return (
      <div className={styles['container']} data-testid="swarm-review-editor">
        <div className={styles['error']}>{error}</div>
        <Button size="sm" variant="secondary" onClick={() => refresh()}>
          {localize('common.refresh', 'Refresh')}
        </Button>
      </div>
    )
  }

  if (!detail) {
    return (
      <div className={styles['container']} data-testid="swarm-review-editor">
        <div className={styles['message']}>
          {loading ? <Spinner /> : localize('swarm.loading', 'Loading…')}
        </div>
      </div>
    )
  }

  return (
    <div className={styles['container']} data-testid="swarm-review-editor">
      <div className={styles['header']}>
        <div className={styles['titleRow']}>
          <a
            className={styles['titleLink']}
            href={reviewUrl}
            onClick={(event) => {
              event.preventDefault()
              if (reviewUrl) void opener.open(reviewUrl, { fromUserGesture: true })
            }}
          >
            Review #{detail.id}
          </a>
          <span className={cx(styles['badge'], STATE_CLASS[detail.state])}>
            {detail.stateLabel}
          </span>
          <span className={styles['author']}>{detail.author}</span>
          <span className={styles['spacer']} />
          {(loading || busy) && <Spinner />}
          <IconButton
            label={localize('changesReview.open', 'Review Changes')}
            disabled={loading || busy || selectedVersionIdx === null}
            onClick={reviewChanges}
            data-testid="swarm-review-review-changes"
          >
            <FileDiff size={14} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={localize('swarm.review.refresh', 'Refresh review')}
            disabled={loading || busy}
            onClick={() => refresh()}
            data-testid="swarm-review-refresh"
          >
            <RefreshCw
              size={14}
              strokeWidth={1.75}
              className={loading ? styles['refreshing'] : undefined}
            />
          </IconButton>
        </div>
        <div className={styles['actions']}>
          <Button size="sm" variant="ghost" busy={busy} onClick={() => vote('up')}>
            <span className={styles['voteUp']}>↑</span>
            {localize('swarm.vote.up', 'Vote Up')}
          </Button>
          <Button size="sm" variant="ghost" busy={busy} onClick={() => vote('down')}>
            <span className={styles['voteDown']}>↓</span>
            {localize('swarm.vote.down', 'Vote Down')}
          </Button>
          <Button size="sm" variant="ghost" busy={busy} onClick={() => vote('clear')}>
            {localize('swarm.vote.clear', 'Clear Vote')}
          </Button>
          <span className={styles['spacer']} />
          {detail.state === 'needsRevision' && (
            <Button size="sm" variant="secondary" busy={busy} onClick={updateReview}>
              {localize('swarm.updateReview', 'Update Review')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            busy={busy}
            onClick={() => void applyToLocal()}
            data-testid="swarm-review-apply"
          >
            {localize('swarm.applyToLocal', 'Apply to Local')}
          </Button>
          {detail.transitions.map((t) => (
            <Button
              key={t.state}
              size="sm"
              variant={t.state.startsWith('approved') ? 'primary' : 'secondary'}
              busy={busy}
              onClick={() => void transition(t.state, t.label)}
            >
              {t.label}
            </Button>
          ))}
          <Button
            size="sm"
            variant="ghost"
            busy={busy}
            onClick={toggleIgnore}
            data-testid="swarm-review-ignore"
          >
            {ignored
              ? localize('swarm.unignore.button', 'Unignore')
              : localize('swarm.ignore.button', 'Ignore')}
          </Button>
          <Button
            className={styles['dangerAction']}
            size="sm"
            variant="secondary"
            busy={busy}
            onClick={() => void obliterateReview()}
          >
            {localize('swarm.obliterate.button', 'Obliterate Review')}
          </Button>
        </div>
        {detail.participants.length > 0 && (
          <div className={styles['participants']}>
            {detail.participants.map((p) => (
              <span
                key={p.user}
                className={cx(styles['participant'], p.required && styles['required'])}
              >
                {p.vote > 0 && <span className={styles['voteUp']}>↑</span>}
                {p.vote < 0 && <span className={styles['voteDown']}>↓</span>}
                {p.user}
                {p.required ? '*' : ''}
              </span>
            ))}
          </div>
        )}
        {detail.description && <div className={styles['description']}>{detail.description}</div>}
      </div>

      {detail.versions.length > 0 && (
        <div className={styles['versionRow']}>
          <span>{localize('swarm.compare', 'Compare')}</span>
          <select
            className={styles['select']}
            value={compareVersionIdx ?? ''}
            onChange={(e) => setCompareVersionIdx(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">{localize('swarm.baseVersion', '(base)')}</option>
            {detail.versions.map((v, idx) => (
              <option key={idx} value={idx}>
                v{v.version} ({v.change}){v.pending ? '' : ' ✓'}
              </option>
            ))}
          </select>
          <span>⇄</span>
          <select
            className={styles['select']}
            value={selectedVersionIdx ?? ''}
            onChange={(e) => setSelectedVersionIdx(Number(e.target.value))}
          >
            {detail.versions.map((v, idx) => (
              <option key={idx} value={idx}>
                v{v.version} ({v.change}){v.pending ? '' : ' ✓'}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className={styles['body']}>
        <div className={styles['fileList']}>
          {files === null && (
            <div className={styles['message']}>
              <Spinner />
            </div>
          )}
          {files?.length === 0 && (
            <div className={styles['message']}>
              {localize('swarm.noFiles', 'No files in this version.')}
            </div>
          )}
          {files && files.length > 0 && (
            <SwarmReviewFiles
              files={files}
              viewMode={filesViewMode}
              onViewModeChange={(mode) => swarmReviewFilesViewState.setViewMode(mode)}
              onOpenFile={(file, target) => void openFileDiff(file, target)}
              initialScrollTop={savedState?.filesScrollTop}
              onScrollTopChange={(scrollTop) =>
                updateSwarmReviewEditorState(reviewId, { filesScrollTop: scrollTop })
              }
            />
          )}
        </div>

        <div className={styles['commentPanel']}>
          <div className={styles['commentHeader']}>
            {localize('swarm.comments', 'Comments')}
            {comments && comments.length > 0 ? ` (${comments.length})` : ''}
          </div>
          <div className={styles['commentList']}>
            {comments === null && <Spinner />}
            {comments?.length === 0 && (
              <div className={styles['message']}>
                {localize('swarm.noComments', 'No comments yet.')}
              </div>
            )}
            {comments
              ?.filter((c) => !c.context?.file)
              .map((c) => (
                <div key={c.id} className={styles['comment']}>
                  <div className={styles['commentMeta']}>
                    <span className={styles['commentAuthor']}>{c.author}</span>
                    {c.taskState !== 'comment' && (
                      <span className={styles['taskBadge']}>{c.taskState}</span>
                    )}
                  </div>
                  <div className={styles['commentBody']}>{c.body}</div>
                </div>
              ))}
          </div>
          <div className={styles['commentCompose']}>
            <textarea
              className={styles['commentInput']}
              value={commentDraft}
              placeholder={localize('swarm.addComment', 'Add a comment…')}
              onChange={(e) => setCommentDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  addComment()
                }
              }}
            />
            <Button
              size="sm"
              variant="primary"
              busy={busy}
              disabled={!commentDraft.trim()}
              onClick={addComment}
            >
              {localize('swarm.comment', 'Comment')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
