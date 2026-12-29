/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SessionListBody — the pure list rendering behind the Sessions view. Click
 *  behavior flips the active session (resuming if necessary); the tab is opened
 *  by AgentsActiveSessionSyncContribution's activeSession autorun for a
 *  *switch*, but a session that is already open needs revealing instead (see
 *  revealSessionChat) — the autorun deliberately bails when the tab lives in
 *  another group rather than duplicating it. The optional `onPick` callback
 *  fires afterwards so callers can collapse themselves.
 *--------------------------------------------------------------------------------------------*/

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  localize,
  derived,
  observableValue,
  IDialogService,
  IConfigurationService,
  IWorkspaceService,
  IEditorGroupsService,
  IInstantiationService,
  IUriIdentityService,
  ICommandService,
  IHostService,
  REMOTE_SCHEME,
  isWslAuthority,
} from '@universe-editor/platform'
import {
  X,
  Trash2,
  GitBranch,
  Pencil,
  MoreHorizontal,
  Pin,
  PinOff,
  Zap,
  Loader2,
} from 'lucide-react'
import {
  Button,
  IconButton,
  Input,
  LoadingPlaceholder,
  fuzzyMatchField,
  isKeyboardContextMenu,
  isKeyupContextMenuSupplement,
  scoreFuzzyMatch,
  useFlatListNavigation,
  useScrollRestore,
  type IFlatListActivateOptions,
  type IFlatListRowProps,
} from '@universe-editor/workbench-ui'
import { useObservable, useService } from '../useService.js'
import { useViewFocusable } from '../useViewFocusable.js'
import { recallViewRow, rememberViewRow } from '../viewFocusMemory.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { resolveOpenTarget, type OpenTarget } from '../../services/editor/openTarget.js'
import {
  openSessionInNewWindow,
  openSessionInRightSplit,
} from '../../actions/agentSessionActions.js'
import { useSessionDisplayStatus } from './useSessionStatus.js'
import { relativeTime } from '../../relativeTime.js'
import {
  IAcpSessionService,
  type IAcpSession,
} from '../../services/acp/session/acpSessionService.js'
import { IAcpSessionAutoRenameService } from '../../services/acp/session/acpSessionAutoRenameService.js'
import {
  IAcpSessionHistoryService,
  isDescendantOrEqual,
  isForeignWorkspaceSession,
  isTranscriptlessEmptyRow,
  sideTaskChildCounts,
  type AcpSessionHistoryEntry,
  type SessionHistoryScope,
} from '../../services/acp/session/acpSessionHistory.js'
import { IAcpSessionFilterService } from '../../services/acp/session/acpSessionFilterService.js'
import { statusBucketFor } from '../../services/acp/session/acpSessionFilterService.js'
import {
  computeSessionDisplayStatus,
  isResidentLive,
  type AcpSessionDisplayStatus,
} from '../../services/acp/session/acpSessionStatus.js'
import { revealSessionEditorTab } from '../../services/acp/session/revealSessionEditorTab.js'
import { revealSessionChat } from '../../services/acp/session/revealSessionChat.js'
import {
  confirmSessionRemoval,
  deleteSessionPlan,
  planSessionRemoval,
} from '../../services/acp/session/sessionRemoval.js'
import { IAcpChatWidgetService } from '../../services/acp/session/acpChatWidgetService.js'
import {
  ForkAgentSessionAction,
  RewindAgentSessionAction,
} from '../../actions/agentRewindActions.js'
import { ViewTriggerReportAction } from '../../actions/triggerActions.js'
import { AgentIcon } from './agentIcon.js'
import { SessionStatusGlyph, sessionStatusLabel } from './sessionStatusIcon.js'
import { automationVerdictLabel } from './automationLabels.js'
import { SideTaskCountBadge } from './SideTaskCountBadge.js'
import { pathTail, shortenScopeLabel } from './scopeLabel.js'
import {
  SessionRowContextMenu,
  type SessionRowContextMenuState,
  type SessionRowMenuItem,
} from './SessionRowContextMenu.js'
import { useSessionTimer, formatRunningTime } from './useSessionTimer.js'
import { formatCny } from './SessionCostIndicator.js'
import { findLabel } from './ConfigOptionsBar.js'
import { useUsdToCnyRate } from './useExchangeRate.js'
import { useForeignSessionStats, type ForeignSessionStat } from './useForeignSessionStats.js'
import styles from './agents.module.css'

function scoreSession(entry: AcpSessionHistoryEntry, query: string): number {
  const titleScore = scoreFuzzyMatch(entry.title, query)
  if (titleScore >= 0) return 10_000 + titleScore
  return fuzzyMatchField(entry.agentId, query) ? 0 : -1
}

function filterSessions(
  entries: readonly AcpSessionHistoryEntry[],
  query: string,
): readonly AcpSessionHistoryEntry[] {
  const q = query.trim()
  if (!q) return entries
  return entries
    .map((entry, index) => ({ entry, index, score: scoreSession(entry, q) }))
    .filter((s) => s.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((s) => s.entry)
}

const FALLBACK_RATE = 7.2
const NEVER_HYDRATING = observableValue<boolean>('acp.hydratingFallback', false)

const HISTORY_SCOPE_KEY = 'acp.sessions.historyScope'

function readHistoryScope(config: IConfigurationService): SessionHistoryScope {
  const raw = config.get<string>(HISTORY_SCOPE_KEY)
  return raw === 'workspace' || raw === 'worktree' || raw === 'all' ? raw : 'worktree'
}

/**
 * What to show in the per-row scope chip and its full-path tooltip:
 *  - `all`: the session cwd.
 *  - a subdirectory of the open folder: the folded relative path (title = full cwd).
 *  - `worktree`: the git branch, falling back to the cwd's last segment.
 *  - `workspace`: nothing (the list is already a single workspace).
 */
function scopeChip(
  entry: AcpSessionHistoryEntry,
  scope: SessionHistoryScope,
  subPath: string | undefined,
): { label: string; title: string } | undefined {
  if (scope === 'all') {
    if (!entry.cwd) return undefined
    return { label: entry.cwd, title: entry.cwd }
  }
  if (subPath !== undefined && entry.cwd !== undefined) {
    return { label: shortenScopeLabel(subPath), title: entry.cwd }
  }
  if (scope === 'worktree') {
    if (entry.cwd)
      return {
        label: pathTail(entry.cwd),
        title: entry.branch ? `${entry.cwd} [${entry.branch}]` : entry.cwd,
      }
    if (entry.branch) return { label: entry.branch, title: entry.branch }
  }
  return undefined
}

function LiveSessionTimer({ session }: { session: IAcpSession }) {
  const ms = useSessionTimer(session)
  if (ms === 0) return null
  return <span className={styles['sessionRowTimer']}>{formatRunningTime(ms)}</span>
}

const QUIET_SESSION_STATUSES: ReadonlySet<AcpSessionDisplayStatus> = new Set(['idle', 'closed'])

const SESSION_STATUS_TONES: Record<AcpSessionDisplayStatus, string | undefined> = {
  running: styles['sessionRowStatusActive'],
  connecting: undefined,
  idle: undefined,
  ask: styles['sessionRowStatusAsk'],
  background: styles['sessionRowStatusActive'],
  errored: styles['sessionRowStatusError'],
  dormant: styles['sessionRowStatusDormant'],
  closed: undefined,
}

/**
 * Live-only status glyph in the row's metadata line. Idle and closed rows stay
 * unmarked — this list is persistent, so a resting marker on every row is noise.
 * The subscription lives here because flipping status does not change the
 * sessions array identity. The derived status is used so background tasks that
 * outlive the prompt RPC still read as work in progress.
 */
function LiveSessionStatus({ session }: { session: IAcpSession }) {
  const status = useSessionDisplayStatus(session)
  if (QUIET_SESSION_STATUSES.has(status)) return null
  return (
    <SessionStatusGlyph
      status={status}
      label={sessionStatusLabel(status)}
      className={SESSION_STATUS_TONES[status]}
    />
  )
}

function LiveSessionCost({ session, rate }: { session: IAcpSession; rate: number }) {
  const usage = useObservable(session.usage)
  const totalUsd = usage?.cost?.amount
  if (usage == null || totalUsd == null || totalUsd <= 0) return null
  const estimated = usage.costEstimated === true
  return (
    <span className={styles['sessionRowCost']}>
      {estimated ? '≈' : ''}¥{formatCny(totalUsd * rate)}
    </span>
  )
}

function LiveSessionModel({ session }: { session: IAcpSession }) {
  const configOptions = useObservable(session.configOptions)
  const modelOption = configOptions.find((o) => o.category === 'model')
  if (!modelOption) return null
  const label =
    modelOption.type === 'select'
      ? findLabel(modelOption.options, modelOption.currentValue)
      : modelOption.currentValue
  if (!label) return null
  return <span className={styles['sessionRowModel']}>{label}</span>
}

function LiveSessionEffort({ session }: { session: IAcpSession }) {
  const configOptions = useObservable(session.configOptions)
  const effortOption = configOptions.find((o) => o.category === 'thought_level')
  if (!effortOption) return null
  const label =
    effortOption.type === 'select'
      ? findLabel(effortOption.options, effortOption.currentValue)
      : effortOption.currentValue
  if (!label) return null
  return <span className={styles['sessionRowEffort']}>{label}</span>
}

function formatModelId(id: string): string {
  return id.replace(/^claude-/, '').replace(/-\d{8}$/, '')
}

export interface SessionListBodyProps {
  /** Suppress the inline "no sessions" line — popovers render their own. */
  hideEmptyState?: boolean
  /**
   * Stable key identifying the hosting view; when set, the row list's scroll
   * position is saved on unmount and restored on remount through
   * ScrollStateCache (survives sidebar container switches, not a window reload).
   * The popover variant omits it — it re-mounts fresh on every open.
   */
  scrollStateKey?: string
  /**
   * View id to register the row list against, so `LayoutService.focusView` and
   * the `focusedView` context key reach it. Only the sidebar host passes one —
   * the popover is not a view and already owns its own listbox.
   */
  viewId?: string
  /**
   * Called after a row is picked. Popover variant uses this to dismiss itself.
   * The list still drives session activation + editor open; this hook is
   * fire-and-forget.
   */
  onPick?: (entry: AcpSessionHistoryEntry) => void
}

function SessionRow({
  entry,
  liveSession,
  isActive,
  isPending,
  isAutoRenaming,
  onActivate,
  onRemove,
  onRename,
  onOpenMenu,
  onTogglePin,
  onOpenReport,
  onContextMenu,
  rowProps,
  rate,
  scope,
  isForeign,
  foreignStat,
  subPath,
  sideTaskCount,
}: {
  entry: AcpSessionHistoryEntry
  liveSession: IAcpSession | undefined
  isActive: boolean
  /** True for the optimistic row of a session still in its background handshake. */
  isPending: boolean
  /** True while the AI conversation-title request for this row is in flight. */
  isAutoRenaming: boolean
  onActivate: () => void
  onRemove: () => void
  onRename: (() => void) | undefined
  onOpenMenu: (anchor: { x: number; y: number }) => void
  onTogglePin: () => void
  /** Opens the trigger-run report; absent for sessions no trigger started. */
  onOpenReport: (() => void) | undefined
  onContextMenu: (e: ReactMouseEvent) => void
  /** Identity + ARIA + focus-on-click from useFlatListNavigation. */
  rowProps: IFlatListRowProps
  rate: number
  scope: SessionHistoryScope
  isForeign: boolean
  foreignStat: ForeignSessionStat | undefined
  subPath: string | undefined
  /** Direct side tasks forked off this session; 0 hides the hint. */
  sideTaskCount: number
}) {
  const isRunning = liveSession !== undefined
  // Foreign rows are rebuilt by the hydrate sweep without duration/cost; fall
  // back to the values read from the owning worktree's own storage bucket.
  const historyMs = entry.accumulatedRunningMs ?? foreignStat?.accumulatedRunningMs ?? 0
  const historyUsage = entry.usage ?? foreignStat?.usage
  const historyCostUsd = historyUsage?.cost?.amount
  const historyCostEstimated = historyUsage?.costEstimated === true
  // Foreign rows carry no configOptions on the rebuilt entry — fall back to the
  // owning worktree bucket (foreignStat) the same way duration/cost do.
  const historyConfigOptions = entry.configOptions ?? foreignStat?.configOptions
  const historyConfigLabels = entry.configLabels ?? foreignStat?.configLabels
  // Prefer the persisted friendly label; fall back to the raw value (model is
  // shortened, effort is shown verbatim). Config ids match the ACP protocol:
  // `model` (Claude + Codex), `reasoning_effort` (Codex) / `effort` (Claude).
  const historyModelLabel =
    historyConfigLabels?.['model'] ??
    ((historyConfigOptions?.['model'] ?? historyUsage?.models?.[0]?.model)
      ? formatModelId((historyConfigOptions?.['model'] ?? historyUsage?.models?.[0]?.model)!)
      : undefined)
  const historyEffortLabel =
    historyConfigLabels?.['reasoning_effort'] ??
    historyConfigLabels?.['effort'] ??
    historyConfigOptions?.['reasoning_effort'] ??
    historyConfigOptions?.['effort']
  const chip = scopeChip(entry, scope, subPath)
  const isArchived = entry.archived === true
  const isPinned = entry.pinned === true
  // Hover tooltip: the full first user prompt when it was recorded (new rows),
  // otherwise the row's display title. The recorded firstPrompt survives an
  // AI/manual rename, which is exactly when the tooltip is most useful.
  const rowTooltip =
    entry.firstPrompt ?? foreignStat?.firstPrompt ?? foreignStat?.title ?? entry.title
  const moreLabel = localize('acp.sessions.moreActions', 'More actions…')
  const pinLabel = isPinned
    ? localize('acp.sessions.unpin', 'Unpin session')
    : localize('acp.sessions.pin', 'Pin session')
  const automationLabel =
    entry.automation !== undefined
      ? localize('acp.sessions.automationBadge', 'Started by trigger {name} · {key}', {
          name: entry.automation.triggerName,
          key: entry.automation.eventKey,
        })
      : undefined
  const verdictLabel = automationVerdictLabel(entry.automation?.verdict)
  return (
    <li
      {...rowProps}
      className={styles['sessionRow']}
      data-active={isActive ? 'true' : 'false'}
      data-running={isRunning ? 'true' : 'false'}
      data-foreign={isForeign ? 'true' : 'false'}
      data-archived={isArchived ? 'true' : 'false'}
      data-pending={isPending ? 'true' : 'false'}
      data-testid={`session-row-${entry.id}`}
      data-tooltip={rowTooltip}
      onClick={(e) => {
        rowProps.onClick(e)
        onActivate()
      }}
      onContextMenu={onContextMenu}
    >
      <div className={styles['sessionRowTitle']}>
        <span className={styles['sessionRowLabelLine']}>
          <AgentIcon agentId={entry.agentId} size={14} className={styles['sessionRowAgentIcon']} />
          <span className={styles['sessionRowLabel']}>{foreignStat?.title ?? entry.title}</span>
          {isAutoRenaming ? (
            <Loader2
              size={12}
              strokeWidth={1.75}
              className={`${styles['spin']} ${styles['sessionRowAutoRename']}`}
              aria-label={localize('acp.sessions.autoRenaming', 'Generating title…')}
              data-testid={`session-row-${entry.id}-auto-renaming`}
            />
          ) : null}
          <SideTaskCountBadge
            count={sideTaskCount}
            testId={`session-row-${entry.id}-side-task-count`}
          />
          {automationLabel !== undefined && onOpenReport !== undefined ? (
            <button
              type="button"
              className={styles['sessionRowAutomation']}
              data-testid={`session-row-${entry.id}-automation`}
              aria-label={automationLabel}
              data-tooltip={automationLabel}
              onClick={(e) => {
                e.stopPropagation()
                onOpenReport()
              }}
            >
              <Zap size={12} strokeWidth={2} />
            </button>
          ) : null}
          {isPinned ? (
            <Pin
              size={12}
              strokeWidth={1.75}
              className={styles['sessionRowPin']}
              aria-label={localize('acp.sessions.pinned', 'Pinned')}
            />
          ) : null}
        </span>
        {entry.automation !== undefined &&
        (verdictLabel !== undefined || entry.automation.summary !== undefined) ? (
          <span
            className={styles['sessionRowAutomationSummary']}
            data-testid={`session-row-${entry.id}-automation-summary`}
          >
            {verdictLabel !== undefined ? (
              <span className={styles['sessionRowAutomationVerdict']}>{verdictLabel}</span>
            ) : null}
            {entry.automation.summary !== undefined ? entry.automation.summary : null}
          </span>
        ) : null}
        <span className={styles['sessionRowMeta']}>
          {liveSession !== undefined ? <LiveSessionStatus session={liveSession} /> : null}
          <span className={styles['sessionRowTime']}>{relativeTime(entry.lastUsedAt)}</span>
          {liveSession !== undefined ? (
            <LiveSessionModel session={liveSession} />
          ) : historyModelLabel ? (
            <span className={styles['sessionRowModel']}>{historyModelLabel}</span>
          ) : null}
          {liveSession !== undefined ? (
            <LiveSessionEffort session={liveSession} />
          ) : historyEffortLabel ? (
            <span className={styles['sessionRowEffort']}>{historyEffortLabel}</span>
          ) : null}
          {liveSession !== undefined ? (
            <LiveSessionTimer session={liveSession} />
          ) : historyMs > 0 ? (
            <span className={styles['sessionRowTimer']}>{formatRunningTime(historyMs)}</span>
          ) : null}
          {liveSession !== undefined ? (
            <LiveSessionCost session={liveSession} rate={rate} />
          ) : historyCostUsd != null && historyCostUsd > 0 ? (
            <span className={styles['sessionRowCost']}>
              {historyCostEstimated ? '≈' : ''}¥{formatCny(historyCostUsd * rate)}
            </span>
          ) : null}
          {chip ? (
            <span className={styles['sessionRowScopeGroup']} data-tooltip={chip.title}>
              {isForeign ? (
                <GitBranch
                  size={12}
                  strokeWidth={1.75}
                  className={styles['sessionRowForeignIcon']}
                  aria-label={localize(
                    'acp.sessions.foreignWorktree',
                    'Belongs to another worktree',
                  )}
                />
              ) : null}
              <span className={styles['sessionRowScope']}>{'‎' + chip.label}</span>
            </span>
          ) : null}
        </span>
      </div>
      {/* Archive/Pin/Rename are history-row flags — meaningless on the
          optimistic pending row (nothing persisted yet), so hidden there. */}
      {!isPending ? (
        <button
          type="button"
          className={styles['sessionMore']}
          onClick={(e) => {
            e.stopPropagation()
            const rect = e.currentTarget.getBoundingClientRect()
            onOpenMenu({ x: rect.left, y: rect.bottom })
          }}
          aria-label={moreLabel}
          data-tooltip={moreLabel}
        >
          <MoreHorizontal size={13} strokeWidth={1.75} />
        </button>
      ) : null}
      {!isPending ? (
        <button
          type="button"
          className={styles['sessionPin']}
          onClick={(e) => {
            e.stopPropagation()
            onTogglePin()
          }}
          aria-label={pinLabel}
          data-tooltip={pinLabel}
        >
          {isPinned ? (
            <PinOff size={13} strokeWidth={1.75} />
          ) : (
            <Pin size={13} strokeWidth={1.75} />
          )}
        </button>
      ) : null}
      {onRename && !isPending ? (
        <button
          type="button"
          className={styles['sessionRename']}
          onClick={(e) => {
            e.stopPropagation()
            onRename()
          }}
          aria-label={localize('acp.sessions.rename', 'Rename session')}
        >
          <Pencil size={13} strokeWidth={1.75} />
        </button>
      ) : null}
      <button
        type="button"
        className={styles['sessionDelete']}
        onClick={(e) => {
          e.stopPropagation()
          onRemove()
        }}
        aria-label={localize('acp.sessions.remove', 'Remove session')}
      >
        <Trash2 size={13} strokeWidth={1.75} />
      </button>
    </li>
  )
}

export function SessionListBody({
  hideEmptyState,
  scrollStateKey,
  viewId,
  onPick,
}: SessionListBodyProps) {
  const service = useService(IAcpSessionService)
  const history = useService(IAcpSessionHistoryService)
  const autoRenameService = useService(IAcpSessionAutoRenameService)
  const filterService = useService(IAcpSessionFilterService)
  const config = useService(IConfigurationService)
  const workspace = useService(IWorkspaceService)
  const uriIdentity = useService(IUriIdentityService)
  const dialogService = useService(IDialogService)
  const groups = useService(IEditorGroupsService)
  const instantiation = useService(IInstantiationService)
  const widgets = useService(IAcpChatWidgetService)
  const windowFocus = useService(IWindowFocusService)
  const auxWindows = useService(IAuxiliaryEditorWindowService)
  const commandService = useService(ICommandService)
  const host = useService(IHostService)
  const entries = useObservable(history.entries)
  const autoRenaming = useObservable(autoRenameService.pending)
  // Count from the full snapshot: `visible` has already dropped the side-task
  // rows themselves, so counting there would always yield zero.
  const sideTaskCounts = useMemo(() => sideTaskChildCounts(entries), [entries])
  // Subscribe to sessions so the running indicator re-renders; the value also
  // feeds the optimistic pending rows below.
  const sessions = useObservable(service.sessions)
  const activeId = useObservable(service.activeSessionId)
  const hydrating = useObservable(service.hydrating ?? NEVER_HYDRATING)

  const [menu, setMenu] = useState<SessionRowContextMenuState | null>(null)

  const searchOpen = useObservable(filterService.searchOpen)
  const query = useObservable(filterService.query)
  const sortMode = useObservable(filterService.sortMode)
  const excludedAgents = useObservable(filterService.excludedAgentIds)
  const excludedStatuses = useObservable(filterService.excludedStatuses)
  const showArchived = useObservable(filterService.showArchived)
  const sourceFilter = useObservable(filterService.sourceFilter)

  // The config service exposes an Event, not an observable — mirror the scope
  // into local state so the list re-renders (and re-filters) when it changes.
  const [scope, setScope] = useState<SessionHistoryScope>(() => readHistoryScope(config))
  useEffect(() => {
    const d = config.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(HISTORY_SCOPE_KEY)) setScope(readHistoryScope(config))
    })
    return () => d.dispose()
  }, [config])

  // cwd 可能是远端 POSIX 路径；authority 才是跨主机判据（对齐 AcpSessionService._currentAuthority）。
  const folder = workspace.current?.folder
  const currentCwd = folder?.fsPath
  const currentAuthority =
    folder && folder.scheme === REMOTE_SCHEME ? folder.authority || undefined : undefined

  const scrollRef = useRef<HTMLUListElement | null>(null)
  useScrollRestore(
    scrollStateKey,
    useCallback(() => scrollRef.current, []),
  )
  useViewFocusable(
    viewId,
    useCallback(() => scrollRef.current, []),
  )

  // Optimistic rows for sessions still in their background handshake. The
  // durable history row is keyed by the agent-issued sessionIdOnAgent, which
  // only exists after session/new returns — so without these the freshly
  // created session is invisible here for the whole handshake (codex: 10s+).
  // Guards: not closed, not a read-only foreign preview, no agent id yet (an
  // attached session already has its history row), and no history row under
  // the local id (a resume-in-progress shares the durable id with its row).
  // The handshake lands `_history.add` and `attachConnection` in one sync
  // block, so by the next render guard 3 has dropped the pending row exactly
  // as the history row appears — they never coexist, never both vanish.
  const pendingEntries = useMemo(() => {
    const now = Date.now()
    const pending: AcpSessionHistoryEntry[] = []
    for (let i = sessions.length - 1; i >= 0; i--) {
      const s = sessions[i]!
      if (s.status.get() === 'closed') continue
      if (s.readOnly) continue
      if (s.sessionIdOnAgent.get() !== undefined) continue
      // A resume-in-progress shares the durable id with its history row.
      if (entries.some((e) => e.id === s.id)) continue
      pending.push({
        id: s.id,
        agentId: s.agentId,
        sessionIdOnAgent: '',
        title: s.title,
        ...(currentCwd !== undefined ? { cwd: currentCwd } : {}),
        createdAt: now,
        lastUsedAt: now,
      })
    }
    return pending
  }, [sessions, entries, currentCwd])

  const pendingIds = useMemo(() => new Set(pendingEntries.map((e) => e.id)), [pendingEntries])

  const merged = useMemo(
    () => (pendingEntries.length > 0 ? [...pendingEntries, ...entries] : entries),
    [pendingEntries, entries],
  )

  // In `workspace` scope keep only rows whose cwd is the open folder or a
  // subdirectory of it, so narrowing applies instantly without waiting for the
  // next replace-mode hydrate. `worktree`/`all` trust the hydrate sweep's
  // scoping (which already bounds what the bucket contains).
  const scoped = useMemo(() => {
    if (scope !== 'workspace' || currentCwd === undefined) return merged
    return merged.filter(
      (e) => e.cwd === undefined || isDescendantOrEqual(uriIdentity, currentCwd, e.cwd),
    )
  }, [merged, scope, currentCwd, uriIdentity])

  const filtered = useMemo(() => filterSessions(scoped, query), [scoped, query])

  // Resident-live sessions by local and agent-issued id, so the visibility gate
  // below can tell a live empty session from a leftover dead row in one lookup.
  // Derived from the per-session observables: the sessions array stays the same
  // reference when a session attaches and gains its agent id, so a render-only
  // memo over it would miss the durable id.
  const liveIds = useObservable(
    useMemo(
      () =>
        derived((r) => {
          const ids = new Set<string>()
          for (const s of service.sessions.read(r)) {
            if (!isResidentLive(s, r)) continue
            ids.add(s.id)
            const durable = s.sessionIdOnAgent.read(r)
            if (durable !== undefined) ids.add(durable)
          }
          return ids
        }),
      [service],
    ),
  )

  // Apply the archived-visibility gate, the funnel-menu filters (agent +
  // status) and the chosen sort. Status is derived from the live session when
  // one exists; a non-live history row has no live status and counts as
  // `completed`. Archived rows are hidden unless the filter popover's
  // "Archived" toggle is on. When a search query is active the fuzzy-score
  // order from `filterSessions` wins over everything — pinned rows must not
  // outrank a better match. Otherwise rows sort into three bands: pinned
  // first, plain rows next, archived last; each band keeps the sortMode order.
  const visible = useMemo(() => {
    const archKept = showArchived ? filtered : filtered.filter((e) => e.archived !== true)
    const kept = archKept.filter((entry) => {
      // Side tasks belong to their parent session (child rows) and are reached
      // through the parent chat's side-tasks popover — never listed here, not
      // even under the Archived toggle.
      if (entry.sideTaskOf !== undefined) return false
      // A transcriptless empty row with no resident-live session behind it is
      // only a leftover from a close/restart (closeSession and load prune them;
      // this is the last line of defense) — never list it. The live empty
      // session's row stays visible while the user is composing in it.
      if (isTranscriptlessEmptyRow(entry) && !liveIds.has(entry.id)) return false
      if (excludedAgents.has(entry.agentId)) return false
      if (sourceFilter === 'manual' && entry.automation !== undefined) return false
      if (sourceFilter === 'trigger' && entry.automation === undefined) return false
      if (excludedStatuses.size > 0) {
        const live = service.getById(entry.id)
        const bucket =
          live && !live.readOnly ? statusBucketFor(computeSessionDisplayStatus(live)) : 'completed'
        if (excludedStatuses.has(bucket)) return false
      }
      return true
    })
    if (query.trim().length > 0) return kept
    // Pending rows rank above everything (band -1) — a just-created session
    // belongs at the top. Once attached, its history row sorts by lastUsedAt
    // and lands in the same top position, so the swap is position-continuous.
    const rank = (e: AcpSessionHistoryEntry) =>
      pendingIds.has(e.id) ? -1 : e.archived === true ? 2 : e.pinned === true ? 0 : 1
    const sorted = [...kept]
    sorted.sort((a, b) => {
      const band = rank(a) - rank(b)
      if (band !== 0) return band
      return sortMode === 'created' ? b.createdAt - a.createdAt : b.lastUsedAt - a.lastUsedAt
    })
    return sorted
  }, [
    filtered,
    showArchived,
    excludedAgents,
    excludedStatuses,
    sourceFilter,
    sortMode,
    query,
    service,
    liveIds,
    pendingIds,
  ])

  const exchangeRate = useUsdToCnyRate()
  const rate = exchangeRate?.rate ?? FALLBACK_RATE

  // Opening a row, shared by the pointer path (click) and the keyboard one
  // (Enter/Space) so the two can never drift apart. Ctrl/Meta+Enter opens the
  // session beside the active group; Alt+Enter moves it into a new window.
  const activateEntry = useCallback(
    (entry: AcpSessionHistoryEntry, target: OpenTarget = 'default') => {
      const fresh = service.getById(entry.id)
      const openLive = (session: IAcpSession): void => {
        service.setActive(session.id)
        // Asleep: activate instantly off the resident instance and bring its
        // process back in the background (the recovery bar reports progress).
        // Falling through to resumeSession would build a second session for the
        // same durable id.
        if (session.isDormant.get()) void session.ensureAwake()
        if (target === 'side') {
          openSessionInRightSplit(groups, instantiation, session)
          return
        }
        if (target === 'newWindow') {
          void openSessionInNewWindow(groups, instantiation, auxWindows, session).then((ok) => {
            if (!ok) {
              revealSessionChat(
                { groups, inst: instantiation, widgets, windowFocus },
                session.id,
                session,
              )
            }
          })
          return
        }
        // Switching the active session is not enough to see it: the tab may sit
        // in another group, and the activeSession autorun bails in exactly that
        // case (it must not duplicate the tab). Reveal it ourselves, then hand
        // the chat input the focus.
        revealSessionChat(
          { groups, inst: instantiation, widgets, windowFocus },
          session.id,
          session,
        )
      }
      const openHistoryEntry = (): void => {
        if (target === 'side') {
          openSessionInRightSplit(groups, instantiation, entry)
          return
        }
        if (target === 'newWindow') {
          void openSessionInNewWindow(groups, instantiation, auxWindows, entry).then((ok) => {
            if (!ok) {
              revealSessionEditorTab(groups, instantiation, entry.id, entry, windowFocus)
            }
          })
          return
        }
        revealSessionEditorTab(groups, instantiation, entry.id, entry, windowFocus)
      }
      // Exclude read-only previews: a live read-only session must not be set
      // active; opening it re-opens its (read-only) tab via the foreign branch
      // below.
      const liveNow = fresh && !fresh.readOnly && isResidentLive(fresh) ? fresh : undefined
      if (liveNow) {
        openLive(liveNow)
      } else if (isForeignWorkspaceSession(entry, currentCwd, currentAuthority, uriIdentity)) {
        // Foreign worktree / cross-host: don't resume (would spawn the agent
        // against another worktree or host behind this window's UI). Open a
        // read-only preview tab; the user activates from there. A subdirectory
        // row is the same workspace, so it falls through to resumeSession below.
        openHistoryEntry()
      } else if (target === 'default') {
        service.resumeSession(entry.id).catch(() => {
          // resumeSession publishes its own notification.
        })
      } else {
        // Resume first, then land the chat in the requested group/window; a
        // failed resume keeps the existing notification path and opens nothing.
        void service
          .resumeSession(entry.id)
          .then(() => {
            const session = service.getById(entry.id)
            if (session) openLive(session)
            else openHistoryEntry()
          })
          .catch(() => {
            // resumeSession publishes its own notification.
          })
      }
      onPick?.(entry)
    },
    [
      service,
      currentCwd,
      currentAuthority,
      uriIdentity,
      groups,
      instantiation,
      widgets,
      windowFocus,
      auxWindows,
      onPick,
    ],
  )

  // The keyboard cursor. Deliberately separate from `activeId`: the active
  // session is which chat is open, this is which row the arrows are on, and
  // moving the cursor must not resume anything.
  const [focusedIndex, setFocusedIndex] = useState(-1)
  // Filtering / archiving / a search query all shorten `visible`, which would
  // otherwise leave the cursor pointing past the end (and `aria-selected` on a
  // row that is no longer there).
  const clampedFocusedIndex = focusedIndex >= visible.length ? -1 : focusedIndex

  // Deleting/archiving the cursor row makes `visible` shrink under it. Like the
  // tree's focus recovery, hand the cursor to the row that slid into its seat
  // instead of clamping it away (which sent the next arrow key to row 0). Only
  // user-initiated removals set this; filtering still drops the cursor as before.
  const filterKey = `${query}\0${showArchived ? 1 : 0}\0${sourceFilter}\0${[...excludedAgents].sort().join('\0')}\0${[...excludedStatuses].sort().join('\0')}`
  const pendingCursorRef = useRef<{
    readonly id: string
    readonly index: number
    readonly filterKey: string
  } | null>(null)
  // Read the live list at arm time: with a confirmation dialog the render-time
  // index may be stale by the time the delete actually starts.
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  useLayoutEffect(() => {
    const pending = pendingCursorRef.current
    if (pending === null) return
    // A filter change while an async delete is in flight is a layout change:
    // the cursor is dropped, not moved to the seat of a row the user removed.
    if (pending.filterKey !== filterKey) {
      pendingCursorRef.current = null
      return
    }
    if (visible.some((entry) => entry.id === pending.id)) return
    pendingCursorRef.current = null
    setFocusedIndex(visible.length === 0 ? -1 : Math.min(pending.index, visible.length - 1))
  }, [visible, filterKey])
  const onFocusChange = useCallback(
    (index: number) => {
      // A cursor move requested by the user or the pointer wins over a removal
      // whose async tail has not landed yet.
      pendingCursorRef.current = null
      setFocusedIndex(index)
      if (viewId === undefined) return
      const id = visibleRef.current[index]?.id
      if (id !== undefined) rememberViewRow(viewId, id)
    },
    [viewId],
  )
  const clampedFocusedIndexRef = useRef(clampedFocusedIndex)
  clampedFocusedIndexRef.current = clampedFocusedIndex
  const filterKeyRef = useRef(filterKey)
  filterKeyRef.current = filterKey
  const rememberRemoval = useCallback((id: string) => {
    const index = visibleRef.current.findIndex((entry) => entry.id === id)
    if (index >= 0 && index === clampedFocusedIndexRef.current) {
      pendingCursorRef.current = { id, index, filterKey: filterKeyRef.current }
    }
  }, [])

  const getItemKey = useCallback((index: number) => visible[index]?.id ?? '', [visible])
  const getContainer = useCallback(() => scrollRef.current, [])
  const rememberedSessionId = viewId === undefined ? undefined : recallViewRow(viewId)
  const landingIndex =
    rememberedSessionId === undefined
      ? -1
      : visible.findIndex((entry) => entry.id === rememberedSessionId)

  const nav = useFlatListNavigation({
    count: visible.length,
    focusedIndex: clampedFocusedIndex,
    onFocusChange,
    getItemKey,
    getContainer,
    ...(landingIndex >= 0 ? { landingIndex } : {}),
    ariaLabel: localize('acp.sessions.list', 'Sessions'),
    modifierActivation: true,
    // Enter/Space open the row under the cursor — the keyboard counterpart of a
    // click. Space is not a lighter "preview" here: a session has only one way
    // to open, so both keys take the same path.
    onActivate: useCallback(
      (index: number, opts: IFlatListActivateOptions) => {
        const entry = visible[index]
        if (!entry) return
        activateEntry(entry, resolveOpenTarget(opts.modifiers))
      },
      [visible, activateEntry],
    ),
    onRowKeyDown: useCallback(
      (e: ReactKeyboardEvent, index: number) => {
        const entry = visible[index]
        if (!entry) return
        // Del archives an unarchived row; Shift+Del restores an archived one
        // (mirrors VSCode's agentSessions viewer keys). Other combinations are
        // no-ops so a stray Shift+Del can't archive and vice versa.
        const isArchived = entry.archived === true
        if (e.key !== 'Delete' || e.shiftKey !== isArchived) return
        if (pendingIds.has(entry.id)) return
        // Archiving with the archived band hidden removes the row.
        if (!isArchived && !showArchived) rememberRemoval(entry.id)
        e.preventDefault()
        e.stopPropagation()
        void commandService.executeCommand(
          isArchived
            ? 'workbench.action.agent.unarchiveSession'
            : 'workbench.action.agent.archiveSession',
          { sessionId: entry.id },
        )
      },
      [visible, pendingIds, commandService, showArchived, rememberRemoval],
    ),
  })

  // Foreign (other-worktree) rows lose their duration/cost in the hydrate merge;
  // backfill them from each owning worktree's own storage bucket.
  const foreignStats = useForeignSessionStats(visible, currentCwd)

  // Reconcile authoritative foreign titles back into this bucket. A foreign
  // session's title in the current bucket is only a hydrate cache; if the owning
  // workspace set an AI title after our once-per-cwd hydrate ran (or the session
  // JSONL was deleted so `session/list` can no longer report it), that cache is
  // stuck on the first user message. `useForeignSessionStats` reads the real
  // title from the owning bucket; write it back (title-only — never flag
  // `aiTitle`, so a later hydrate can still update it) so the tab label + window
  // title, which read `history.entries`, self-heal too.
  useEffect(() => {
    for (const e of entries) {
      const authoritative = foreignStats.get(e.id)?.title
      if (authoritative !== undefined && authoritative !== e.title) {
        history.updateInfo(e.id, { title: authoritative })
      }
    }
  }, [entries, foreignStats, history])

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      filterService.closeSearch()
    }
  }

  if (merged.length === 0) {
    if (hydrating) {
      return <LoadingPlaceholder label={localize('acp.sessions.loading', 'Loading sessions…')} />
    }
    if (hideEmptyState) return null
    return (
      <div className={styles['emptyChat']} data-testid="acp-sessions-empty">
        <p>{localize('acp.sessions.empty', 'No sessions yet.')}</p>
        <div className={styles['emptyActions']}>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void commandService.executeCommand('workbench.action.agent.newSession')}
            data-testid="acp-empty-new-session"
          >
            {localize('acp.newSession', 'New session')}
          </Button>
          <Button
            size="sm"
            onClick={() =>
              void commandService.executeCommand('workbench.action.agent.newSessionWithScope')
            }
            data-testid="acp-empty-new-session-scope"
          >
            {localize('acp.newSession.withScope', 'New session in…')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles['sessionListBody']}>
      {searchOpen ? (
        <div className={styles['sessionFindWidget']} role="search">
          <Input
            autoFocus
            value={query}
            onChange={(e) => filterService.setQuery(e.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder={localize('acp.sessions.search', 'Search sessions')}
            className={styles['sessionFindInput']}
            data-testid="acp-session-search-input"
          />
          <IconButton
            label={localize('acp.sessions.searchClose', 'Close search')}
            onClick={() => filterService.closeSearch()}
          >
            <X size={14} strokeWidth={1.75} />
          </IconButton>
        </div>
      ) : null}
      {visible.length === 0 ? (
        <p className={styles['empty']}>
          {localize('acp.sessions.noMatch', 'No matching sessions.')}
        </p>
      ) : (
        <ul {...nav.containerProps} className={styles['sessionRows']} ref={scrollRef}>
          {visible.map((entry, index) => {
            const isPending = pendingIds.has(entry.id)
            const live = service.getById(entry.id)
            // A read-only foreign preview is a live AcpSession instance but must
            // not light up the running indicator / timer / "active" styling — it
            // is a viewer, not the working session. A dormant session IS live:
            // the idle reaper only stopped its process, so it keeps its badges
            // (model / effort / timer / cost) rather than degrading to the plain
            // history row.
            const liveSession = live && !live.readOnly && isResidentLive(live) ? live : undefined
            const isActive = liveSession !== undefined && liveSession.id === activeId
            const isForeign = isForeignWorkspaceSession(
              entry,
              currentCwd,
              currentAuthority,
              uriIdentity,
            )
            const rel =
              entry.cwd !== undefined && currentCwd !== undefined
                ? uriIdentity.relativePathUnder(currentCwd, entry.cwd)
                : null
            const subPath = rel !== null && rel !== '' ? rel : undefined
            const onRename =
              isForeign || isPending
                ? undefined
                : () => {
                    void commandService.executeCommand('workbench.action.agent.renameSession', {
                      sessionId: entry.id,
                    })
                  }
            const onAutoRename =
              isForeign || isPending
                ? undefined
                : () => {
                    void commandService.executeCommand('workbench.action.agent.autoRenameSession', {
                      sessionId: entry.id,
                    })
                  }
            const isAutoRenaming = autoRenaming.has(entry.id)
            const onReveal = () => {
              void commandService.executeCommand('workbench.action.agent.revealSessionInOS', {
                sessionId: entry.id,
              })
            }
            const onCopyPath = () => {
              void commandService.executeCommand('workbench.action.agent.copySessionPath', {
                sessionId: entry.id,
              })
            }
            const onToggleArchive = isPending
              ? () => {}
              : () => {
                  // With the archived band hidden, archiving removes the row.
                  if (entry.archived !== true && !showArchived) {
                    rememberRemoval(entry.id)
                  }
                  void commandService.executeCommand(
                    entry.archived === true
                      ? 'workbench.action.agent.unarchiveSession'
                      : 'workbench.action.agent.archiveSession',
                    { sessionId: entry.id },
                  )
                }
            const onTogglePin = isPending
              ? () => {}
              : () => {
                  void commandService.executeCommand(
                    entry.pinned === true
                      ? 'workbench.action.agent.unpinSession'
                      : 'workbench.action.agent.pinSession',
                    { sessionId: entry.id },
                  )
                }
            const onOpenReport =
              entry.automation !== undefined
                ? () => {
                    void commandService.executeCommand(ViewTriggerReportAction.ID, {
                      sessionId: entry.id,
                    })
                  }
                : undefined
            const onRemove = () => {
              void (async () => {
                // Snapshot the subtree before the confirmation dialog: it can
                // outlive the row set this click was based on.
                const plan = planSessionRemoval(service, history, entry.id)
                let confirmed: boolean
                try {
                  confirmed = await confirmSessionRemoval(plan, dialogService, config)
                } catch (err) {
                  console.warn('[acp] delete confirmation failed', err)
                  return
                }
                if (!confirmed) return
                rememberRemoval(entry.id)
                await deleteSessionPlan(plan, service, history, groups)
              })()
            }
            // A live session has no transcriptPath on its history row until the
            // next hydrate sweep, but the reveal action resolves it on demand —
            // so only a history-only row without a path stays disabled.
            const hasTranscript =
              liveSession !== undefined ||
              (entry.transcriptPath !== undefined &&
                entry.transcriptPath !== null &&
                entry.transcriptPath.length > 0)
            // A remote session's transcript lives on the agent host; only a WSL
            // authority viewed from a Windows client can be revealed locally.
            // Pending rows (no authority yet) fall through to the runtime check.
            const revealUnsupported =
              entry.authority !== undefined &&
              (!isWslAuthority(entry.authority) || host.platform !== 'win32')
            const openRowMenu = (x: number, y: number, keyboard: boolean) => {
              const items: SessionRowMenuItem[] = []
              if (!isPending) {
                items.push({
                  kind: 'item',
                  id: entry.pinned === true ? 'unpin' : 'pin',
                  icon: entry.pinned === true ? 'pin-off' : 'pin',
                  label:
                    entry.pinned === true
                      ? localize('acp.sessions.unpinMenu', 'Unpin Session')
                      : localize('acp.sessions.pinMenu', 'Pin Session'),
                  run: onTogglePin,
                })
                items.push({
                  kind: 'item',
                  id: entry.archived === true ? 'unarchive' : 'archive',
                  icon: entry.archived === true ? 'archive-restore' : 'archive',
                  label:
                    entry.archived === true
                      ? localize('acp.sessions.unarchiveMenu', 'Unarchive Session')
                      : localize('acp.sessions.archiveMenu', 'Archive Session'),
                  run: onToggleArchive,
                })
                if (onRename) {
                  items.push({
                    kind: 'item',
                    id: 'rename',
                    icon: 'edit',
                    label: localize('acp.sessions.renameMenu', 'Rename Session'),
                    run: onRename,
                  })
                }
                if (onAutoRename) {
                  items.push({
                    kind: 'item',
                    id: 'auto-rename',
                    icon: 'sparkle',
                    label: localize('acp.sessions.autoRenameMenu', 'Auto Rename Session'),
                    disabled: isAutoRenaming,
                    run: onAutoRename,
                  })
                }
                if (onOpenReport !== undefined) {
                  items.push({
                    kind: 'item',
                    id: 'view-report',
                    icon: 'open-preview',
                    label: localize('acp.sessions.viewReport', 'View Report'),
                    run: onOpenReport,
                  })
                }
                // A history-only row has no local message list; forking it from
                // the tip is still valid (session/fork reads the durable
                // transcript). Rewind needs a resident session to preview and
                // acknowledge the truncation, so it stays hidden until opened.
                const canFork =
                  !isPending &&
                  !isForeign &&
                  live?.readOnly !== true &&
                  (liveSession === undefined || liveSession.forkSupported.get())
                if (canFork) {
                  items.push({
                    kind: 'item',
                    id: 'fork',
                    icon: 'checkout',
                    label: localize('acp.sessions.forkMenu', 'Fork Session…'),
                    run: () => {
                      void commandService.executeCommand(
                        ForkAgentSessionAction.ID,
                        liveSession === undefined
                          ? { sessionId: entry.id, fromTip: true }
                          : { sessionId: entry.id },
                      )
                    },
                  })
                }
                const canRewind =
                  !isPending &&
                  !isForeign &&
                  liveSession !== undefined &&
                  liveSession.rewindSupported.get()
                if (canRewind) {
                  items.push({
                    kind: 'item',
                    id: 'rewind',
                    icon: 'discard',
                    label: localize('acp.sessions.rewindMenu', 'Rewind Session…'),
                    run: () => {
                      void commandService.executeCommand(RewindAgentSessionAction.ID, {
                        sessionId: entry.id,
                      })
                    },
                  })
                }
                items.push({
                  kind: 'item',
                  id: 'reveal',
                  icon: 'reveal',
                  label: localize('acp.sessions.revealTranscript', 'Open Session Location'),
                  disabled: !hasTranscript || revealUnsupported,
                  run: onReveal,
                })
                items.push({
                  kind: 'item',
                  id: 'copy-path',
                  icon: 'copy',
                  label: localize('acp.sessions.copyTranscriptPath', 'Copy Session File Path'),
                  // `revealUnsupported` deliberately plays no part here: a remote
                  // session's raw host path is exactly what this copies.
                  disabled: !hasTranscript,
                  run: onCopyPath,
                })
                items.push({ kind: 'separator' })
              }
              items.push({
                kind: 'item',
                id: 'remove',
                icon: 'trash',
                label: localize('acp.sessions.removeMenu', 'Delete Session'),
                danger: true,
                run: onRemove,
              })
              setMenu({
                x,
                y,
                sessionId: entry.id,
                items,
                keyboard,
              })
            }
            const openContextMenu = (e: ReactMouseEvent) => {
              e.preventDefault()
              e.stopPropagation()
              // The row is its own container, so there is no Tree to host the
              // guard against Chromium's keyup supplement — swallow it here.
              if (isKeyupContextMenuSupplement(e)) return
              openRowMenu(e.clientX, e.clientY, isKeyboardContextMenu(e))
            }
            return (
              <SessionRow
                key={entry.id}
                entry={entry}
                liveSession={liveSession}
                isActive={isActive}
                isPending={isPending}
                isAutoRenaming={isAutoRenaming}
                rate={rate}
                scope={scope}
                isForeign={isForeign}
                foreignStat={foreignStats.get(entry.id)}
                subPath={subPath}
                sideTaskCount={sideTaskCounts.get(entry.id) ?? 0}
                onRename={onRename}
                onOpenMenu={(anchor) => openRowMenu(anchor.x, anchor.y, false)}
                onTogglePin={onTogglePin}
                onOpenReport={onOpenReport}
                onContextMenu={openContextMenu}
                rowProps={nav.getRowProps(index)}
                onActivate={() => activateEntry(entry)}
                onRemove={onRemove}
              />
            )
          })}
        </ul>
      )}
      {menu ? <SessionRowContextMenu state={menu} onClose={() => setMenu(null)} /> : null}
    </div>
  )
}
