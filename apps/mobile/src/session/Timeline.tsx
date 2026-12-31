import { parseAcpErrorText } from '@universe-editor/acp-view-model'
import type {
  MobileTimelineItem,
  MobileTimelineMessageItem,
  MobileTimelineNoticeItem,
  MobileTimelineToolCallItem,
} from '@universe-editor/mobile-protocol'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MarkdownView } from '../markdown/MarkdownView.js'
import type { MobileClient } from '../state/mobileClient.js'
import { strings } from '../strings.js'
import { MessageActionsButton } from './MessageActionsButton.js'
import { ErrorRow } from './ErrorRow.js'
import { AutoRetryRow } from './AutoRetryRow.js'
import { MessageAttachments } from './MessageAttachments.js'
import { MessageImages } from './MessageImages.js'
import {
  getHiddenActivity,
  getSubagentHiddenActivity,
  selectTimelineForDisplay,
  type SessionDisplayPreference,
} from './sessionDisplay.js'
import {
  readTimelineScroll,
  writeTimelineScroll,
  type StoredTimelineScroll,
} from './timelineScrollState.js'
import { TimelineActivity } from './TimelineActivity.js'
import { ToolCallGroup } from './ToolCallGroup.js'
import { ToolCallRow } from './ToolCallRow.js'

const INITIAL_VISIBLE_ITEMS = 200
const LOAD_EARLIER_BATCH = 200
const BOTTOM_THRESHOLD_PX = 80
/** sessionStorage writes are cheap but not free; scrolling fires per frame. */
const SCROLL_WRITE_THROTTLE_MS = 250
/** Give up restoring a pixel offset the content never grew tall enough to reach. */
const RESTORE_MAX_MS = 2000

export interface TimelineProps {
  readonly sessionKey: string
  readonly timeline: readonly MobileTimelineItem[]
  readonly displayMode: SessionDisplayPreference
  readonly truncated: boolean
  /** Agent is running and no permission / elicitation is waiting on the user. */
  readonly active?: boolean | undefined
  /** A permission / elicitation is waiting; sub-agent cards drop their activity row. */
  readonly awaitingDecision?: boolean | undefined
  /** Raw session status is `running`; gates the streaming caret like desktop. */
  readonly running?: boolean | undefined
  readonly client: Pick<
    MobileClient,
    | 'requestToolCallDetail'
    | 'fetchAttachmentBlob'
    | 'fetchMessageImageBlob'
    | 'fetchWorkspaceImageBlob'
    | 'serverNow'
  >
  /** The agent supports rewind, so user messages with an anchor offer it. */
  readonly rewindAvailable?: boolean | undefined
  /** Side tasks can be created from any message with text. */
  readonly sideTaskAvailable?: boolean | undefined
  readonly onOpenMessageActions?:
    | ((
        item: MobileTimelineMessageItem | MobileTimelineNoticeItem,
        element: HTMLDivElement,
      ) => void)
    | undefined
}

type TimelineGroup =
  | { readonly type: 'item'; readonly item: MobileTimelineItem }
  | { readonly type: 'tools'; readonly items: readonly MobileTimelineToolCallItem[] }

export function Timeline({
  sessionKey,
  timeline,
  displayMode,
  truncated,
  active = false,
  awaitingDecision = false,
  running = false,
  client,
  rewindAvailable = false,
  sideTaskAvailable = false,
  onOpenMessageActions,
}: TimelineProps) {
  const displayTimeline = useMemo(
    () => selectTimelineForDisplay(timeline, displayMode),
    [timeline, displayMode],
  )
  const timelineTail = timeline[timeline.length - 1]
  const activity = useMemo(
    () => getHiddenActivity(displayTimeline, timelineTail, displayMode, active),
    [displayTimeline, timelineTail, displayMode, active],
  )

  // Snapshot from the previous visit to this session (in-app navigation or a
  // page reload). Read once per mount: SessionPage is keyed by the route, so
  // leaving the page unmounts this component.
  const [saved] = useState(() => readTimelineScroll(sessionKey))
  const restorePending = saved !== undefined && !saved.atBottom && saved.displayMode === displayMode
  const [visibleCount, setVisibleCount] = useState(() =>
    restoredVisibleCount(saved, displayTimeline.length, displayMode),
  )
  const [showJump, setShowJump] = useState(() => restorePending)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const atBottomRef = useRef(saved?.atBottom ?? true)
  // Target pixel offset while the position is still being restored; scroll
  // events caused by the restore itself must not be persisted over it.
  const pendingRestoreRef = useRef<number | undefined>(
    restorePending ? saved?.scrollTop : undefined,
  )
  // Latest snapshot written, used to re-key when the session id flips from the
  // route's local ref key to the durable one (or back) within one visit.
  const latestSnapshotRef = useRef<StoredTimelineScroll | undefined>(undefined)
  const lastWriteRef = useRef(0)
  // The callbacks below are stable; their inputs ride on refs kept current at
  // render time.
  const sessionKeyRef = useRef(sessionKey)
  sessionKeyRef.current = sessionKey
  const displayModeRef = useRef(displayMode)
  displayModeRef.current = displayMode
  const displayLengthRef = useRef(displayTimeline.length)
  displayLengthRef.current = displayTimeline.length
  const visibleCountRef = useRef(visibleCount)
  visibleCountRef.current = visibleCount

  const persistScroll = useCallback((force: boolean = false): void => {
    const now = Date.now()
    if (!force && now - lastWriteRef.current < SCROLL_WRITE_THROTTLE_MS) return
    lastWriteRef.current = now
    const pending = pendingRestoreRef.current
    const element = scrollRef.current
    const snapshot: StoredTimelineScroll = {
      // While a restore is pending the live scrollTop is mid-flight (often 0 —
      // the content has not grown tall enough yet); persist the target so a
      // quick leave still keeps the intended position.
      scrollTop: pending ?? element?.scrollTop ?? latestSnapshotRef.current?.scrollTop ?? 0,
      atBottom: pending === undefined ? atBottomRef.current : false,
      visibleCount: visibleCountRef.current,
      displayLength: displayLengthRef.current,
      displayMode: displayModeRef.current,
      updatedAt: now,
    }
    latestSnapshotRef.current = snapshot
    writeTimelineScroll(sessionKeyRef.current, snapshot)
  }, [])

  // Only a display-mode switch resets the view. A sessionKey change is the same
  // conversation flipping from its route-local key to the durable id — resetting
  // there would yank the reader to the bottom mid-visit. A different session
  // remounts this component through SessionPage's route key.
  const previousDisplayModeRef = useRef(displayMode)
  useEffect(() => {
    if (previousDisplayModeRef.current === displayMode) return
    previousDisplayModeRef.current = displayMode
    pendingRestoreRef.current = undefined
    visibleCountRef.current = INITIAL_VISIBLE_ITEMS
    setVisibleCount(INITIAL_VISIBLE_ITEMS)
    atBottomRef.current = true
    setShowJump(false)
    persistScroll(true)
  }, [displayMode, persistScroll])

  // The route key flips to the durable id once the hub knows it. Carry the live
  // snapshot across so a later reload/reopen under that key still restores.
  const previousSessionKeyRef = useRef(sessionKey)
  useEffect(() => {
    if (previousSessionKeyRef.current === sessionKey) return
    previousSessionKeyRef.current = sessionKey
    const latest = latestSnapshotRef.current
    if (latest === undefined) return
    if (readTimelineScroll(sessionKey) !== undefined) return
    writeTimelineScroll(sessionKey, latest)
  }, [sessionKey])

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element === null || pendingRestoreRef.current === undefined) return
    let frame: number | undefined
    let stopped = false
    const startedAt = performance.now()
    const stop = (): void => {
      if (stopped) return
      stopped = true
      if (frame !== undefined) cancelAnimationFrame(frame)
      element.removeEventListener('wheel', cancelPending)
      element.removeEventListener('touchstart', cancelPending)
      element.removeEventListener('keydown', cancelPending)
    }
    const cancelPending = (): void => {
      pendingRestoreRef.current = undefined
      stop()
    }
    const attempt = (): void => {
      frame = undefined
      if (stopped) return
      const target = pendingRestoreRef.current
      if (target === undefined) {
        stop()
        return
      }
      // The timeline mounts before images/fonts settle, so the content may still
      // be shorter than the saved offset. Retry each frame for a short window
      // instead of clamping the reader to the current (wrong) bottom.
      const max = Math.max(0, element.scrollHeight - element.clientHeight)
      if (max >= target) {
        // The container animates scroll-behavior: smooth; a restore must land
        // immediately, before the first paint.
        const previousBehavior = element.style.scrollBehavior
        element.style.scrollBehavior = 'auto'
        element.scrollTop = target
        element.style.scrollBehavior = previousBehavior
        if (Math.abs(element.scrollTop - target) <= 1) {
          pendingRestoreRef.current = undefined
          stop()
          return
        }
      }
      if (performance.now() - startedAt < RESTORE_MAX_MS) {
        frame = requestAnimationFrame(attempt)
      } else {
        pendingRestoreRef.current = undefined
        stop()
      }
    }
    element.addEventListener('wheel', cancelPending, { passive: true })
    element.addEventListener('touchstart', cancelPending, { passive: true })
    element.addEventListener('keydown', cancelPending)
    attempt()
    return stop
  }, [])

  useEffect(() => {
    const element = scrollRef.current
    if (element === null) return
    if (atBottomRef.current) {
      element.scrollTop = element.scrollHeight
      setShowJump(false)
    } else {
      setShowJump(true)
    }
  }, [timeline, activity])

  // A page can be discarded without running React cleanups; flush on the last
  // reliable events as well as on unmount.
  useEffect(() => {
    const flush = (): void => persistScroll(true)
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      flush()
    }
  }, [persistScroll])

  const handleScroll = (): void => {
    const element = scrollRef.current
    if (element === null) return
    // Programmatic scroll events from an in-flight restore must not be taken as
    // the user's position; real input cancels the pending restore first (wheel /
    // touchstart / keydown), so by the time a user scroll arrives it is gone.
    if (pendingRestoreRef.current !== undefined) return
    const atBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD_PX
    atBottomRef.current = atBottom
    if (atBottom) setShowJump(false)
    persistScroll()
  }

  const jumpToLatest = (): void => {
    const element = scrollRef.current
    if (element === null) return
    pendingRestoreRef.current = undefined
    element.scrollTop = element.scrollHeight
    atBottomRef.current = true
    setShowJump(false)
    persistScroll(true)
  }

  const loadEarlier = (): void => {
    const next = visibleCountRef.current + LOAD_EARLIER_BATCH
    visibleCountRef.current = next
    setVisibleCount(next)
    persistScroll(true)
  }

  const visible = displayTimeline.slice(Math.max(0, displayTimeline.length - visibleCount))
  const groups = groupTimeline(visible, displayMode === 'full')

  return (
    <div className="timeline-wrap">
      <div
        className="timeline-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="session-timeline"
      >
        {displayTimeline.length > visibleCount && (
          <button type="button" className="timeline-load-earlier" onClick={loadEarlier}>
            {strings.loadEarlier}
          </button>
        )}
        {truncated && <div className="timeline-notice">{strings.sessionTruncated}</div>}
        {groups.map((group) =>
          group.type === 'tools' ? (
            <ToolCallGroup
              key={`tools:${group.items[0]?.id ?? ''}`}
              items={group.items}
              client={client}
            />
          ) : (
            <TimelineItem
              key={`${group.item.kind}:${group.item.id}`}
              item={group.item}
              client={client}
              displayMode={displayMode}
              awaitingDecision={awaitingDecision}
              running={running}
              rewindAvailable={rewindAvailable}
              sideTaskAvailable={sideTaskAvailable}
              onOpenMessageActions={onOpenMessageActions}
            />
          ),
        )}
        {activity !== null && <TimelineActivity activity={activity} client={client} />}
      </div>
      {showJump && (
        <button type="button" className="jump-button" onClick={jumpToLatest}>
          {strings.jumpToLatest}
        </button>
      )}
    </div>
  )
}

export function hasCopyableContent(item: MobileTimelineMessageItem): boolean {
  return (
    item.text.trim() !== '' || (item.images?.length ?? 0) > 0 || (item.attachments?.length ?? 0) > 0
  )
}

/**
 * Rebuild the "load earlier" window for a restored visit. Items that arrived
 * while the page was away shift the oldest rendered item downward; widening the
 * count by the same amount keeps that message rendered instead of dropping it
 * behind the load-earlier button.
 */
function restoredVisibleCount(
  saved: StoredTimelineScroll | undefined,
  displayLength: number,
  displayMode: SessionDisplayPreference,
): number {
  if (saved === undefined || saved.displayMode !== displayMode) return INITIAL_VISIBLE_ITEMS
  const arrived = Math.max(0, displayLength - saved.displayLength)
  return Math.max(INITIAL_VISIBLE_ITEMS, saved.visibleCount + arrived)
}

function groupTimeline(items: readonly MobileTimelineItem[], groupTools: boolean): TimelineGroup[] {
  const groups: TimelineGroup[] = []
  let pendingTools: MobileTimelineToolCallItem[] = []
  const flushTools = (): void => {
    if (pendingTools.length === 0) return
    groups.push({ type: 'tools', items: pendingTools })
    pendingTools = []
  }
  for (const item of items) {
    if (groupTools && item.kind === 'toolCall') {
      pendingTools.push(item)
      continue
    }
    flushTools()
    groups.push({ type: 'item', item })
  }
  flushTools()
  return groups
}

function TimelineItem({
  item,
  client,
  displayMode,
  awaitingDecision,
  running,
  rewindAvailable,
  sideTaskAvailable,
  onOpenMessageActions,
}: {
  readonly item: MobileTimelineItem
  readonly client: Pick<
    MobileClient,
    | 'requestToolCallDetail'
    | 'fetchAttachmentBlob'
    | 'fetchMessageImageBlob'
    | 'fetchWorkspaceImageBlob'
    | 'serverNow'
  >
  readonly displayMode: SessionDisplayPreference
  readonly awaitingDecision: boolean
  readonly running: boolean
  readonly rewindAvailable: boolean
  readonly sideTaskAvailable: boolean
  readonly onOpenMessageActions:
    | ((
        item: MobileTimelineMessageItem | MobileTimelineNoticeItem,
        element: HTMLDivElement,
      ) => void)
    | undefined
}) {
  switch (item.kind) {
    case 'message':
      return (
        <MessageItem
          item={item}
          client={client}
          running={running}
          rewindAvailable={rewindAvailable}
          sideTaskAvailable={sideTaskAvailable}
          onOpenMessageActions={onOpenMessageActions}
        />
      )
    case 'notice':
      return <NoticeItem item={item} onOpenMessageActions={onOpenMessageActions} />
    case 'toolCall':
      return (
        <ToolCallItem
          item={item}
          client={client}
          displayMode={displayMode}
          awaitingDecision={awaitingDecision}
        />
      )
  }
}

function ToolCallItem({
  item,
  client,
  displayMode,
  awaitingDecision,
}: {
  readonly item: MobileTimelineToolCallItem
  readonly client: Pick<MobileClient, 'requestToolCallDetail' | 'serverNow'>
  readonly displayMode: SessionDisplayPreference
  readonly awaitingDecision: boolean
}) {
  const activity = useMemo(
    () => getSubagentHiddenActivity(item, displayMode, awaitingDecision),
    [item, displayMode, awaitingDecision],
  )
  // Always a bare row (what a one-item group renders anyway), so the activity
  // line coming and going never remounts the row and drops its expansion.
  return (
    <ToolCallRow
      item={item}
      client={client}
      footer={
        activity !== null && (
          <TimelineActivity
            activity={activity}
            client={client}
            testId="session-subagent-activity"
            className="timeline-activity--subagent"
          />
        )
      }
    />
  )
}

function MessageItem({
  item,
  client,
  running,
  rewindAvailable,
  sideTaskAvailable,
  onOpenMessageActions,
}: {
  readonly item: MobileTimelineMessageItem
  readonly client: Pick<
    MobileClient,
    'fetchAttachmentBlob' | 'fetchMessageImageBlob' | 'fetchWorkspaceImageBlob'
  >
  readonly running: boolean
  readonly rewindAvailable: boolean
  readonly sideTaskAvailable: boolean
  readonly onOpenMessageActions:
    | ((
        item: MobileTimelineMessageItem | MobileTimelineNoticeItem,
        element: HTMLDivElement,
      ) => void)
    | undefined
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  if (item.memoryTrimmed === true) {
    return <div className="timeline-notice">{strings.memoryTrimmed}</div>
  }
  // The gateway streams its failure envelope as an ordinary agent chunk; give
  // it the compact row instead of a full Markdown card.
  const errorInfo = item.role === 'agent' ? parseAcpErrorText(item.text) : undefined
  if (errorInfo !== undefined) {
    const openActions = onOpenMessageActions
    return (
      <ErrorRow
        info={errorInfo}
        {...(openActions !== undefined && hasCopyableContent(item)
          ? { onActionsClick: (element: HTMLDivElement) => openActions(item, element) }
          : {})}
      />
    )
  }
  if (item.role === 'user') {
    if (item.autoRetry === true) {
      return <AutoRetryRow text={item.text} />
    }
    const showActions =
      onOpenMessageActions !== undefined &&
      (hasCopyableContent(item) ||
        item.canFork === true ||
        (item.messageId !== undefined && rewindAvailable) ||
        sideTaskAvailable)
    return (
      <div className="message message--user" data-testid="user-message" ref={rootRef}>
        {item.attachments !== undefined && item.attachments.length > 0 && (
          <MessageAttachments attachments={item.attachments} client={client} />
        )}
        {item.images !== undefined && item.images.length > 0 && (
          <MessageImages messageId={item.id} images={item.images} client={client} />
        )}
        {item.text !== '' && <p className="message__text">{item.text}</p>}
        {item.hasNonText === true && <p className="muted-note">{strings.messageNonText}</p>}
        {showActions && (
          <MessageActionsButton
            testId="user-message-actions"
            onClick={() => {
              if (rootRef.current !== null) onOpenMessageActions?.(item, rootRef.current)
            }}
          />
        )}
      </div>
    )
  }
  if (item.role === 'thought') {
    return <ThoughtItem item={item} client={client} running={running} />
  }
  const streaming = item.streaming && running
  const showActions = onOpenMessageActions !== undefined && !streaming && hasCopyableContent(item)
  return (
    <div className="message message--agent" data-testid="agent-message" ref={rootRef}>
      <MarkdownView
        text={item.text}
        testId="agent-markdown"
        imageLoader={client}
        streaming={streaming}
      />
      {item.images !== undefined && item.images.length > 0 && (
        <MessageImages messageId={item.id} images={item.images} client={client} />
      )}
      {item.hasNonText === true && <p className="muted-note">{strings.messageNonText}</p>}
      {streaming && <span className="streaming-cursor" aria-hidden="true" />}
      {showActions && (
        <MessageActionsButton
          testId="agent-message-actions"
          onClick={() => {
            if (rootRef.current !== null) onOpenMessageActions?.(item, rootRef.current)
          }}
        />
      )}
    </div>
  )
}

function ThoughtItem({
  item,
  client,
  running,
}: {
  readonly item: MobileTimelineMessageItem
  readonly client: Pick<MobileClient, 'fetchMessageImageBlob' | 'fetchWorkspaceImageBlob'>
  readonly running: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  return (
    <section className="thought" data-testid="thought-item">
      <button
        type="button"
        className="thought__header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="thought__title">{strings.thoughtTitle}</span>
        {item.streaming && running && <span className="streaming-cursor" aria-hidden="true" />}
        <span className="thought__chevron" aria-hidden="true">
          {expanded ? '▴' : '▾'}
        </span>
        <span className="visually-hidden">
          {expanded ? strings.thoughtCollapse : strings.thoughtExpand}
        </span>
      </button>
      {expanded && (
        <div className="thought__body">
          <MarkdownView
            text={item.text}
            imageLoader={client}
            streaming={item.streaming && running}
          />
          {item.images !== undefined && item.images.length > 0 && (
            <MessageImages messageId={item.id} images={item.images} client={client} />
          )}
        </div>
      )}
    </section>
  )
}

function NoticeItem({
  item,
  onOpenMessageActions,
}: {
  readonly item: MobileTimelineNoticeItem
  readonly onOpenMessageActions:
    | ((
        item: MobileTimelineMessageItem | MobileTimelineNoticeItem,
        element: HTMLDivElement,
      ) => void)
    | undefined
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const text = item.text ?? noticeText(item.noticeKind)
  const showActions =
    onOpenMessageActions !== undefined && item.canFork === true && item.forkAnchor !== undefined
  return (
    <div
      className={showActions ? 'timeline-notice timeline-notice--action' : 'timeline-notice'}
      data-testid="timeline-notice"
      ref={rootRef}
    >
      <span>{text}</span>
      {showActions && (
        <MessageActionsButton
          testId="compaction-notice-actions"
          label={strings.compactionActionsTitle}
          onClick={() => {
            if (rootRef.current !== null) onOpenMessageActions?.(item, rootRef.current)
          }}
        />
      )}
    </div>
  )
}

function noticeText(kind: MobileTimelineNoticeItem['noticeKind']): string {
  switch (kind) {
    case 'compaction':
      return strings.noticeCompaction
    case 'resurrection':
      return strings.noticeResurrection
  }
}
