/*---------------------------------------------------------------------------------------------
 *  ChangesReviewEditor — the multi-file review tab. Renders a session's changes,
 *  one SCM group's changes, a commit's changes or one Swarm review's files as a
 *  continuous GitHub-PR-style file list; each file section folds unchanged
 *  regions by default. Data comes from the matching use*ReviewFiles hook and
 *  refreshes with the underlying source.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  ICommandService,
  IEditorGroupsService,
  IEditorService,
  IInstantiationService,
  ILoggerService,
  INotificationService,
  IUriIdentityService,
  Severity,
  localize,
  type IEditorInput,
} from '@universe-editor/platform'
import type { ShowCommitChangesPayload } from '@universe-editor/extensions-common'
import { useService } from '../useService.js'
import { EditorGroupContext } from '../editor/EditorGroupContext.js'
import {
  ChangesReviewEditorInput,
  type ChangesReviewTarget,
} from '../../services/editor/ChangesReviewEditorInput.js'
import { ChangesReviewFocusRegistry } from '../../services/editor/ChangesReviewFocusRegistry.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { scmRowCommandArgs } from '../../services/scm/scmRowCommands.js'
import { openSwarmFileDiff } from '../../services/swarm/openSwarmFileDiff.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import type { OpenTargetServices } from '../../services/editor/openWithTarget.js'
import { ChangesReviewHeader } from './ChangesReviewHeader.js'
import { ReviewFileBlock } from './ReviewFileBlock.js'
import {
  useCommitReviewFiles,
  useScmReviewFiles,
  useSessionReviewFiles,
  useSwarmReviewFiles,
  type ChangesReviewState,
} from './useChangesReviewFiles.js'
import {
  expandedGapsFor,
  getChangesReviewViewState,
  saveChangesReviewViewState,
  withExpandedGaps,
} from './changesReviewViewState.js'
import type { ReviewFile, ReviewStats } from './reviewTypes.js'
import styles from './ChangesReview.module.css'

export function ChangesReviewEditor({ input }: { input: IEditorInput }) {
  const reviewInput = input instanceof ChangesReviewEditorInput ? input : undefined
  if (!reviewInput) {
    return (
      <div className={styles['view']} data-testid="changes-review">
        <div className={styles['empty']}>
          {localize('changesReview.unavailableTarget', 'This review is no longer available.')}
        </div>
      </div>
    )
  }
  const target = reviewInput.target
  if (target.kind === 'session') {
    return <SessionReviewBody input={reviewInput} sessionId={target.sessionId} />
  }
  if (target.kind === 'scm') {
    return <ScmReviewBody input={reviewInput} target={target} />
  }
  if (target.kind === 'swarm') {
    return <SwarmReviewBody input={reviewInput} target={target} />
  }
  return <CommitReviewBody input={reviewInput} payload={target.payload} />
}

function SessionReviewBody({
  input,
  sessionId,
}: {
  readonly input: ChangesReviewEditorInput
  readonly sessionId: string
}) {
  const state = useSessionReviewFiles(sessionId)
  return (
    <ChangesReviewView
      input={input}
      title={localize('changesReview.title.session', 'Session Changes')}
      subtitle={sessionId}
      state={state}
      canRefresh={false}
      unavailableMessage={localize(
        'changesReview.sessionUnavailable',
        'This session is no longer available.',
      )}
      emptyMessage={localize(
        'changesReview.empty.session',
        'This session has not modified any files.',
      )}
    />
  )
}

function ScmReviewBody({
  input,
  target,
}: {
  readonly input: ChangesReviewEditorInput
  readonly target: Extract<ChangesReviewTarget, { kind: 'scm' }>
}) {
  const state = useScmReviewFiles(target)
  return (
    <ChangesReviewView
      input={input}
      title={localize('changesReview.title.scm', 'Changes')}
      subtitle={`${target.providerId} / ${target.groupId}`}
      state={state}
      canRefresh
      unavailableMessage={localize(
        'changesReview.providerUnavailable',
        'Source control changes are currently unavailable.',
      )}
      emptyMessage={localize('changesReview.empty.scm', 'There are no changes to review.')}
    />
  )
}

function SwarmReviewBody({
  input,
  target,
}: {
  readonly input: ChangesReviewEditorInput
  readonly target: Extract<ChangesReviewTarget, { kind: 'swarm' }>
}) {
  const state = useSwarmReviewFiles(target)
  const commands = useService(ICommandService)
  const editorService = useService(IEditorService)
  const inst = useService(IInstantiationService)
  const groups = useService(IEditorGroupsService)
  const loggerService = useService(ILoggerService)
  const logger = useMemo(
    () => loggerService.createLogger({ id: 'changesReview.swarm', name: 'Changes Review (Swarm)' }),
    [loggerService],
  )
  const notifications = useService(INotificationService)
  const uriIdentity = useService(IUriIdentityService)
  const aux = useService(IAuxiliaryEditorWindowService)
  const targets = useMemo<OpenTargetServices>(
    () => ({ groups, inst, uriIdentity, aux }),
    [groups, inst, uriIdentity, aux],
  )

  // Swarm diffs are opened through the shared single-file path; the review view
  // itself stays free of Swarm-only services.
  const openDiff = useCallback(
    (file: ReviewFile) => {
      if (file.target.kind !== 'swarm') return
      const { reviewId, file: swarmFile, comparison, sides } = file.target
      void openSwarmFileDiff(
        {
          reviewId,
          file: swarmFile,
          comparison,
          sides,
        },
        {
          commands,
          editorService,
          inst,
          logger,
          notifications,
          onError: (message) => notifications.notify({ severity: Severity.Error, message }),
          targets,
        },
      )
    },
    [commands, editorService, inst, logger, notifications, targets],
  )

  return (
    <ChangesReviewView
      input={input}
      title={localize('changesReview.title.swarm', 'Swarm Review')}
      subtitle={localize('changesReview.subtitle.swarm', 'Review #{0}', {
        0: target.reviewId,
      })}
      state={state}
      canRefresh
      openFileDiff={openDiff}
      unavailableMessage={localize(
        'changesReview.swarmUnavailable',
        'This Swarm review is no longer available.',
      )}
      emptyMessage={localize('changesReview.empty.swarm', 'This review has no changed files.')}
    />
  )
}

function CommitReviewBody({
  input,
  payload,
}: {
  readonly input: ChangesReviewEditorInput
  readonly payload: ShowCommitChangesPayload
}) {
  const state = useCommitReviewFiles(payload)
  return (
    <ChangesReviewView
      input={input}
      title={localize('changesReview.title.commit', 'Commit Changes')}
      subtitle={payload.commitRef}
      state={state}
      canRefresh={false}
      unavailableMessage={localize(
        'changesReview.commitUnavailable',
        'This commit is no longer available.',
      )}
      emptyMessage={localize('changesReview.empty.commit', 'This commit has no changes.')}
    />
  )
}

interface ChangesReviewViewProps {
  readonly input: ChangesReviewEditorInput
  readonly title: string
  readonly subtitle: string
  readonly state: ChangesReviewState
  readonly canRefresh: boolean
  readonly unavailableMessage: string
  readonly emptyMessage: string
  /** Overrides the default single-file diff opener (Swarm routes through
   *  openSwarmFileDiff with its own services). */
  readonly openFileDiff?: (file: ReviewFile) => void
}

function ChangesReviewView({
  input,
  title,
  subtitle,
  state,
  canRefresh,
  unavailableMessage,
  emptyMessage,
  openFileDiff,
}: ChangesReviewViewProps) {
  const inst = useService(IInstantiationService)
  const editorService = useService(IEditorService)
  const commands = useService(ICommandService)
  const group = useContext(EditorGroupContext)
  const rootRef = useRef<HTMLDivElement>(null)

  // Kept outside React so switching tabs away and back restores the fold state.
  const [viewSnapshot, setViewSnapshot] = useState(() => getChangesReviewViewState(input.id))

  useEffect(() => {
    saveChangesReviewViewState(input.id, viewSnapshot)
  }, [input.id, viewSnapshot])

  useEffect(() => {
    setViewSnapshot(getChangesReviewViewState(input.id))
  }, [input.id])

  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    const registration = ChangesReviewFocusRegistry.register(input.id, () => element.focus(), {
      groupId: group?.id,
      ownerDocument: element.ownerDocument,
    })
    return () => registration.dispose()
  }, [input.id, group?.id])

  const stats = useMemo<ReviewStats>(() => {
    let additions = 0
    let deletions = 0
    for (const file of state.files) {
      if (file.diff) {
        additions += file.diff.stats.additions
        deletions += file.diff.stats.deletions
      }
    }
    return { additions, deletions }
  }, [state.files])

  const pendingCount = state.files.filter(
    (file) => file.state === 'ready' && file.diff === undefined,
  ).length

  const failedCount = state.files.filter(
    (file) => file.state === 'error' || file.state === 'unavailable',
  ).length

  const message =
    state.error ??
    (failedCount > 0
      ? localize('changesReview.partialError', '{count} files could not be fully loaded.', {
          count: failedCount,
        })
      : null)

  const onToggleExpandAll = useCallback(() => {
    setViewSnapshot((previous) => ({
      ...previous,
      expandAll: !previous.expandAll,
      // Folding every region discards the per-file gap overrides.
      expandedGaps: previous.expandAll ? new Map() : previous.expandedGaps,
    }))
  }, [])

  const filesCollapsed =
    state.files.length > 0 && state.files.every((file) => viewSnapshot.collapsedFiles.has(file.key))

  const onToggleFilesCollapsed = useCallback(() => {
    setViewSnapshot((previous) => {
      const allCollapsed =
        state.files.length > 0 && state.files.every((file) => previous.collapsedFiles.has(file.key))
      return {
        ...previous,
        collapsedFiles: allCollapsed
          ? new Set<string>()
          : new Set(state.files.map((file) => file.key)),
      }
    })
  }, [state.files])

  const onToggleFileCollapsed = useCallback((fileKey: string) => {
    setViewSnapshot((previous) => {
      const collapsedFiles = new Set(previous.collapsedFiles)
      if (collapsedFiles.has(fileKey)) collapsedFiles.delete(fileKey)
      else collapsedFiles.add(fileKey)
      return { ...previous, collapsedFiles }
    })
  }, [])

  const onToggleGap = useCallback((fileKey: string, revision: number, gapId: string) => {
    setViewSnapshot((previous) => {
      const ids = new Set(expandedGapsFor(previous, fileKey, revision))
      if (ids.has(gapId)) ids.delete(gapId)
      else ids.add(gapId)
      return withExpandedGaps(previous, fileKey, revision, ids)
    })
  }, [])

  const openDiff = useCallback(
    (file: ReviewFile) => {
      if (openFileDiff) {
        openFileDiff(file)
        return
      }
      if (file.target.kind === 'session') {
        const change = file.target.change
        // Released texts have no content; a diff would be a saveable empty buffer.
        if (!change.hasTexts) return
        const diffInput = inst.createInstance(
          DiffEditorInput,
          change.uri,
          change.baseline,
          change.current,
          undefined,
          change.uri,
          true,
        )
        diffInput.setTracksSessionChanges(true)
        void editorService.openEditor(diffInput, { pinned: true })
        return
      }
      if (file.target.kind === 'commit') {
        const { payload, entry } = file.target
        void commands.executeCommand(payload.openExternalCommand, entry.args)
        return
      }
      if (file.target.kind !== 'scm') return
      const command = file.target.resource.command
      if (!command) return
      void commands.executeCommand(command.command, ...scmRowCommandArgs(file.target.resource))
    },
    [openFileDiff, commands, editorService, inst],
  )

  const showEmpty = state.unavailable || (!state.refreshing && state.files.length === 0)

  return (
    <div className={styles['view']} tabIndex={-1} ref={rootRef} data-testid="changes-review">
      <ChangesReviewHeader
        title={title}
        subtitle={subtitle}
        fileCount={state.files.length}
        stats={stats}
        pendingCount={pendingCount}
        expandAll={viewSnapshot.expandAll}
        onToggleExpandAll={onToggleExpandAll}
        filesCollapsed={filesCollapsed}
        onToggleFilesCollapsed={onToggleFilesCollapsed}
        refreshing={state.refreshing}
        onRefresh={canRefresh ? state.refresh : undefined}
        message={message}
      />
      <div className={styles['body']}>
        {showEmpty ? (
          <div className={styles['empty']} data-testid="changes-review-empty">
            {state.unavailable ? unavailableMessage : emptyMessage}
          </div>
        ) : (
          state.files.map((file) => (
            <ReviewFileBlock
              key={file.key}
              file={file}
              collapsed={viewSnapshot.collapsedFiles.has(file.key)}
              onToggleCollapsed={() => onToggleFileCollapsed(file.key)}
              expandedAll={viewSnapshot.expandAll}
              expandedGapIds={expandedGapsFor(viewSnapshot, file.key, file.revision)}
              onToggleGap={(gapId) => onToggleGap(file.key, file.revision, gapId)}
              onOpenDiff={openDiff}
            />
          ))
        )}
      </div>
    </div>
  )
}
