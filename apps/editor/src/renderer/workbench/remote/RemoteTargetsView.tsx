/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  RemoteTargetsView — the single "Targets" view of the Remote Explorer
 *  container. Merges the former SSH Targets / WSL Targets / Connections / Recent
 *  views into one tree: two collapsible groups (SSH always, WSL data-driven),
 *  each target row showing its live connection state, and its recent remote
 *  workspaces as indented child rows. Left-click / Enter runs the row's primary
 *  action (connect / open folder / retry per state; recent rows open in the
 *  current window, ctrl/cmd+click in a new one); hover reveals the same
 *  actions as floating buttons; right-click opens the RemoteExplorerContext menu.
 *  This view owns the explorer's mount-triggered refresh (it is the only view,
 *  so data is fetched exactly once per container open).
 *
 *  Rendering goes through the shared `Tree`, so the view inherits the same
 *  keyboard model as Explorer / Search / SCM (arrows, Home/End, Page, Enter,
 *  ContextMenu key) instead of maintaining its own. Collapse state lives in the
 *  TreeModel; the row components are pure presentation.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen, Play, Plug, RefreshCw, Square, X } from 'lucide-react'
import {
  ICommandService,
  INotificationService,
  IWorkspaceService,
  isWslAuthority,
  localize,
} from '@universe-editor/platform'
import {
  ErrorPlaceholder,
  IconButton,
  LoadingPlaceholder,
  seedTreeFocusCursor,
  Tree,
  TreeModel,
  useOwnedTreeModel,
  type ITreeFocusSource,
  type ITreeRowRenderContext,
} from '@universe-editor/workbench-ui'
import { useEventValue, useObservable, useOptionalService, useService } from '../useService.js'
import {
  IPendingActivityService,
  isPendingActivityCancelled,
  notifyActionError,
  pendingItemSurface,
} from '../../services/pending/pendingActivityService.js'
import { usePendingActivity } from '../pending/usePendingActivity.js'
import { useViewFocusable } from '../useViewFocusable.js'
import { IRemoteExplorerService } from '../../services/remote/RemoteExplorerService.js'
import {
  CloseConnectionAction,
  ConnectToHostAction,
  ConnectToWslAction,
  OpenFolderOnHostAction,
  RemoveManualHostAction,
  ResumeConnectionAction,
  RetryConnectionAction,
  StopRemoteServerAction,
} from '../../actions/remoteActions.js'
import {
  OpenWorkspaceInCurrentWindowAction,
  OpenWorkspaceInNewWindowAction,
  RemoveRecentWorkspaceAction,
} from '../../actions/workspaceActions.js'
import { workspaceFullLabel } from '../../services/workspace/workspaceLabel.js'
import { buildRemoteTree, type RemoteTreeTarget } from './remoteTree.js'
import {
  buildRemoteTreeSnapshot,
  collectSnapshotIds,
  createRemoteTreeDataSource,
  type IRemoteTreeSnapshot,
  type RemoteNode,
} from './remoteTreeDataSource.js'
import {
  RemoteRow,
  REMOTE_ROW_INDENT_BASE,
  REMOTE_ROW_INDENT_WIDTH,
  type RemoteRowProps,
} from './RemoteRow.js'
import { RemoteContextMenu, type RemoteMenuState } from './RemoteContextMenu.js'
import { remoteRowPrimaryAction } from './remoteRowActions.js'
import { useRemoteRowMenu } from './useRemoteRowMenu.js'
import styles from './RemoteExplorer.module.css'

export const REMOTE_TARGETS_VIEW_ID = 'workbench.view.remote.targets'

const GROUP_LABELS = {
  ssh: localize('remote.group.ssh', 'SSH'),
  wsl: localize('remote.group.wsl', 'WSL'),
} as const

/** Row test ids kept stable across the tree migration (e2e + unit selectors). */
const ROW_TEST_IDS = {
  target: 'remote-target-row',
  recent: 'remote-recent-row',
} as const

export function RemoteTargetsView() {
  const explorer = useService(IRemoteExplorerService)
  const workspace = useService(IWorkspaceService)
  const commands = useService(ICommandService)
  const notification = useOptionalService(INotificationService)
  const pendingActivity = useOptionalService(IPendingActivityService)
  const sshTargets = useObservable(explorer.sshTargets)
  const wslDistros = useObservable(explorer.wslDistros)
  const connections = useObservable(explorer.connections)
  const ignoredAuthorities = useObservable(explorer.ignoredAuthorities)
  const recents = useEventValue(
    workspace.onDidChangeRecent,
    useCallback(() => workspace.recent, [workspace]),
  )
  const { menu, openMenu, closeMenu } = useRemoteRowMenu()
  const [showLoadingPlaceholder, setShowLoadingPlaceholder] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const hasCachedContent = sshTargets.length > 0 || wslDistros.length > 0 || recents.length > 0

  // The view only mounts while visible, so refreshing on mount is "refresh on open".
  // Show the placeholder only when the refresh is slow and there is nothing cached
  // to keep on screen; fast refreshes and background revalidates leave rows put.
  useEffect(() => {
    let alive = true
    setShowLoadingPlaceholder(false)
    setLoadError(null)
    const loadingTimer = setTimeout(() => {
      if (alive) setShowLoadingPlaceholder(true)
    }, 150)
    void explorer.refresh().then(
      () => {
        if (!alive) return
        clearTimeout(loadingTimer)
        setShowLoadingPlaceholder(false)
      },
      (err: unknown) => {
        if (!alive) return
        clearTimeout(loadingTimer)
        setShowLoadingPlaceholder(false)
        const cached =
          explorer.sshTargets.get().length > 0 ||
          explorer.wslDistros.get().length > 0 ||
          workspace.recent.length > 0
        if (cached) {
          if (notification) {
            notifyActionError(
              notification,
              localize('remote.targets.loadFailed', 'Unable to load remote targets'),
              err,
            )
          }
          return
        }
        setLoadError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => {
      alive = false
      clearTimeout(loadingTimer)
    }
  }, [explorer, notification, retryNonce, workspace])

  const emptySshMessage = localize(
    'remote.targets.empty',
    'No SSH targets. Add one or use an SSH config.',
  )

  const snapshot = useMemo(
    () =>
      buildRemoteTreeSnapshot(
        buildRemoteTree({
          sshTargets,
          wslDistros,
          connections,
          recents,
          ignoredAuthorities,
        }),
        emptySshMessage,
      ),
    [sshTargets, wslDistros, connections, recents, ignoredAuthorities, emptySshMessage],
  )

  // The data source reads the latest snapshot through a ref so the model built
  // once at mount keeps serving fresh data after every refresh.
  const snapshotRef = useRef<IRemoteTreeSnapshot>(snapshot)
  snapshotRef.current = snapshot

  // useOwnedTreeModel, not useMemo: a bare memo + cleanup dispose() is disposed
  // by StrictMode's mount dry-run and the dead instance reused on remount, which
  // silently stops the tree updating (dev-only, never in production builds).
  const model = useOwnedTreeModel(
    () =>
      new TreeModel<RemoteNode>({
        dataSource: createRemoteTreeDataSource(() => snapshotRef.current),
        // Everything starts open — the pre-tree view rendered every level.
        defaultExpanded: () => true,
      }),
  )

  const prevNodeIdsRef = useRef<ReadonlySet<string>>(new Set())

  useEffect(() => {
    // A retried connection or a finished refresh only adds or relabels rows;
    // dropped ones (a removed recent workspace, a forgotten host) need their
    // cached state pruned and the cursor moved off them, or the next ArrowDown
    // would land back on the first row.
    const nextIds = collectSnapshotIds(snapshot)
    const gone = [...prevNodeIdsRef.current].filter((id) => !nextIds.has(id))
    prevNodeIdsRef.current = nextIds
    model.invalidateNodes(gone)
  }, [snapshot, model])

  const treeRef = useRef<HTMLDivElement>(null)
  useViewFocusable(
    REMOTE_TARGETS_VIEW_ID,
    useCallback(() => treeRef.current, []),
  )

  // Focus landing without a (still-visible) focused row selects the first, so
  // the arrows have somewhere to start — the same onFocus seeding every other
  // tree view does. The visibility check matters because refresh() does not
  // clear `_focused`: an id from a previous snapshot must not pass for a live
  // cursor when the host it named has since disappeared.
  const onTreeFocus = useCallback(
    (source: ITreeFocusSource) => {
      const visible = model.getVisibleNodes()
      const focusedId = model.focused
      if (focusedId != null && visible.some((n) => n.id === focusedId)) return
      const first = visible[0]
      if (first) seedTreeFocusCursor(model, first.id, source)
    },
    [model],
  )

  const runRemoteAction = useCallback(
    (command: string, surfaceId: string, label: string, ...args: unknown[]): void => {
      const execute = (): Promise<unknown> => commands.executeCommand(command, ...args)
      const reportFailure = (error: unknown): void => {
        if (isPendingActivityCancelled(error) || !notification) return
        notifyActionError(notification, label, error)
      }
      if (pendingActivity) {
        // These actions already mount their own status-bar progress; escalating
        // the pending surface too would add a second, duplicate status-bar entry.
        const ownsProgress = COMMANDS_WITH_OWN_PROGRESS.has(command)
        void pendingActivity
          .run(
            {
              key: `remote:${command}:${surfaceId}`,
              surfaces: [surfaceId],
              label,
              delayMs: 0,
              ...(ownsProgress ? {} : { escalateAfterMs: 1000 }),
            },
            execute,
          )
          .catch(reportFailure)
        return
      }
      void execute().catch(reportFailure)
    },
    [commands, notification, pendingActivity],
  )

  const runPrimaryAction = useCallback(
    (node: RemoteNode, modifiers: { ctrlKey: boolean; metaKey: boolean }) => {
      if (node.kind === 'target') {
        const primary = remoteRowPrimaryAction(node.target.state, node.target.ignored === true)
        if (primary !== null) {
          runRemoteAction(
            primary,
            pendingItemSurface('remoteTarget', node.target.authority),
            localize('remote.target.connecting', 'Connecting to {0}…', {
              0: node.target.label,
            }),
            node.target.authority,
          )
        }
        return
      }
      if (node.kind === 'recent') {
        const id =
          modifiers.ctrlKey || modifiers.metaKey
            ? OpenWorkspaceInNewWindowAction.ID
            : OpenWorkspaceInCurrentWindowAction.ID
        runRemoteAction(
          id,
          pendingItemSurface('remoteRecent', node.recent.folder.toString()),
          localize('remote.recent.opening', 'Opening {0}…', { 0: node.recent.label }),
          node.recent.folder.toString(),
        )
      }
    },
    [runRemoteAction],
  )

  const menuTargetFor = useCallback((node: RemoteNode): RemoteMenuState['target'] | null => {
    if (node.kind === 'target') {
      return {
        kind: node.target.kind,
        state: node.target.state,
        ignored: node.target.ignored === true,
        manual: node.target.manual,
        arg: node.target.authority,
      }
    }
    if (node.kind === 'recent') {
      return {
        kind: 'recent',
        state: undefined,
        ignored: false,
        manual: false,
        arg: node.recent.folder.toString(),
      }
    }
    return null
  }, [])

  const renderRow = useCallback(
    (ctx: ITreeRowRenderContext<RemoteNode>) => {
      const node = ctx.node.element
      const chevron = ctx.node.hasChildren
        ? { expanded: ctx.node.expanded, onToggle: ctx.onToggle }
        : undefined
      const shared = {
        rowKey: ctx.node.id,
        indentPadding: ctx.indentPadding,
        selected: ctx.isSelected,
        focused: ctx.isFocused,
        style: ctx.style,
        ...(chevron ? { chevron, ariaExpanded: ctx.node.expanded } : {}),
      }
      const menuTarget = menuTargetFor(node)
      const onContextMenu = menuTarget ? openMenu(menuTarget) : undefined

      switch (node.kind) {
        case 'group': {
          const label = GROUP_LABELS[node.group.id]
          return (
            <RemoteRow
              {...shared}
              testId={`remote-group-row-${node.group.id}`}
              label={label}
              tooltip={label}
              emphasized
              onClick={ctx.onClickRow}
            />
          )
        }
        case 'empty':
          return (
            <RemoteRow
              {...shared}
              testId={`remote-group-empty-${node.groupId}`}
              label={node.message}
              tooltip={node.message}
              inert
            />
          )
        case 'target': {
          const surfaceId = pendingItemSurface('remoteTarget', node.target.authority)
          return (
            <PendingRemoteRow
              {...shared}
              surfaceId={surfaceId}
              testId={ROW_TEST_IDS.target}
              dot={node.target.state}
              ignored={node.target.ignored === true}
              label={node.target.label}
              tooltip={targetTooltip(node.target)}
              description={
                node.target.isDefault ? localize('remote.wsl.default', 'default') : undefined
              }
              onClick={ctx.onClickRow}
              onContextMenu={onContextMenu}
              actions={
                <TargetActions
                  target={node.target}
                  onRun={(command, label) =>
                    runRemoteAction(command, surfaceId, label, node.target.authority)
                  }
                />
              }
            />
          )
        }
        case 'recent': {
          const surfaceId = pendingItemSurface('remoteRecent', node.recent.folder.toString())
          return (
            <PendingRemoteRow
              {...shared}
              surfaceId={surfaceId}
              testId={ROW_TEST_IDS.recent}
              label={node.recent.label}
              tooltip={workspaceFullLabel(node.recent.folder)}
              description={node.recent.description}
              truncateDescription
              onClick={ctx.onClickRow}
              onContextMenu={onContextMenu}
              actions={
                <IconButton
                  label={localize('remote.recent.remove', 'Remove from Recent')}
                  onClick={() =>
                    runRemoteAction(
                      RemoveRecentWorkspaceAction.ID,
                      surfaceId,
                      localize('remote.recent.removing', 'Removing {0}…', {
                        0: node.recent.label,
                      }),
                      node.recent.folder.toString(),
                    )
                  }
                >
                  <X size={14} strokeWidth={1.75} />
                </IconButton>
              }
            />
          )
        }
      }
    },
    [menuTargetFor, openMenu, runRemoteAction],
  )

  return (
    <div className={styles['viewWrapper']} data-testid="remote-targets-view">
      {!hasCachedContent && showLoadingPlaceholder ? (
        <LoadingPlaceholder label={localize('remote.targets.loading', 'Loading remote targets…')} />
      ) : !hasCachedContent && loadError !== null ? (
        <ErrorPlaceholder
          title={localize('remote.targets.loadFailed', 'Unable to load remote targets')}
          detail={loadError}
          onRetry={() => setRetryNonce((n) => n + 1)}
        />
      ) : (
        <Tree<RemoteNode>
          model={model}
          rootRef={treeRef}
          scrollStateKey="remoteTargets"
          className={styles['view'] ?? ''}
          ariaLabel={localize('remote.targets.ariaLabel', 'Remote targets')}
          indentBase={REMOTE_ROW_INDENT_BASE}
          indentWidth={REMOTE_ROW_INDENT_WIDTH}
          renderRow={renderRow}
          onActivate={(node, _opts) => runPrimaryAction(node.element, NO_MODIFIERS)}
          onFocus={onTreeFocus}
          // Every row is an action target; expansion stays on Left/Right and the
          // chevron, so Enter on a target connects instead of merely folding it.
          activateNonLeafOnEnter
        />
      )}
      {menu && <RemoteContextMenu state={menu} onClose={closeMenu} />}
    </div>
  )
}

function PendingRemoteRow({
  surfaceId,
  ...props
}: RemoteRowProps & { readonly surfaceId: string }) {
  const pending = usePendingActivity(surfaceId)
  return <RemoteRow {...props} busy={pending !== undefined} />
}

const NO_MODIFIERS = { ctrlKey: false, metaKey: false } as const

const COMMANDS_WITH_OWN_PROGRESS: ReadonlySet<string> = new Set([
  ConnectToHostAction.ID,
  ConnectToWslAction.ID,
  OpenFolderOnHostAction.ID,
  ResumeConnectionAction.ID,
  OpenWorkspaceInCurrentWindowAction.ID,
])

function targetTooltip(target: RemoteTreeTarget): string {
  if (target.ignored === true) {
    return localize('remote.target.ignoredTooltip', '{label} (paused — host ignored)', {
      label: target.label,
    })
  }
  if (target.state === 'failed' && target.errorMessage !== undefined) {
    return localize('remote.target.failedTooltip', '{label} (connection failed)\n{error}', {
      label: target.label,
      error: target.errorMessage,
    })
  }
  return target.isRunning
    ? localize('remote.wsl.runningTooltip', '{name} (running)', { name: target.label })
    : target.label
}

function TargetActions({
  target,
  onRun,
}: {
  target: RemoteTreeTarget
  onRun: (command: string, label: string) => void
}) {
  const connected = target.state === 'connected'
  const failed = target.state === 'failed'
  const reconnecting = target.state === 'reconnecting'
  const ignored = target.ignored === true
  const resumeLabel = localize('remote.connection.resume', 'Resume Connection')
  const openFolderLabel = localize('remote.target.openFolder', 'Open Folder on Host...')
  const retryLabel = localize('remote.connection.retry', 'Retry Connection')
  const connectLabel = isWslAuthority(target.authority)
    ? localize('remote.wsl.connect', 'Connect to WSL...')
    : localize('remote.target.connect', 'Connect to Host...')
  const closeLabel = localize('remote.connection.close', 'Close Connection')
  const stopLabel = localize('remote.connection.stopServer', 'Stop Remote Server')
  const forgetLabel = localize('remote.target.forget', 'Forget')

  return (
    <>
      {ignored && (
        <IconButton
          label={resumeLabel}
          onClick={() => onRun(ResumeConnectionAction.ID, resumeLabel)}
        >
          <Play size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {connected && !ignored && (
        <IconButton
          label={openFolderLabel}
          onClick={() => onRun(OpenFolderOnHostAction.ID, openFolderLabel)}
        >
          <FolderOpen size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {failed && !ignored && (
        <IconButton label={retryLabel} onClick={() => onRun(RetryConnectionAction.ID, retryLabel)}>
          <RefreshCw size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {!connected && !failed && !reconnecting && !ignored && (
        <IconButton
          label={connectLabel}
          onClick={() => onRun(ConnectToHostAction.ID, connectLabel)}
        >
          <Plug size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {!ignored && (connected || reconnecting || failed) && (
        <IconButton label={closeLabel} onClick={() => onRun(CloseConnectionAction.ID, closeLabel)}>
          <X size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {connected && !ignored && (
        <IconButton label={stopLabel} onClick={() => onRun(StopRemoteServerAction.ID, stopLabel)}>
          <Square size={14} strokeWidth={1.75} />
        </IconButton>
      )}
      {target.manual && (
        <IconButton
          label={forgetLabel}
          onClick={() => onRun(RemoveManualHostAction.ID, forgetLabel)}
        >
          <X size={14} strokeWidth={1.75} />
        </IconButton>
      )}
    </>
  )
}
