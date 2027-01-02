/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ChatBody — the Copilot-style stack rendered inside the session editor
 *  (AcpSessionEditor). Session-level config switches live inside PromptInput's
 *  action row to keep the bottom bar compact.
 *
 *  ChatScroll renders one unified timeline of message / tool_call / plan slots
 *  in arrival order — the canonical view-model is `session.timeline`. Each
 *  streaming agent / thought message shows a blinking caret until the chunk
 *  stream is flushed.
 *
 *  Keyboard navigation: ChatBody registers itself as an AcpChatWidget on
 *  mount. The widget service drives the `acpChatFocused` contextKey from
 *  focusin/focusout on this container, so Alt+J / Alt+K target whichever
 *  ChatBody currently holds DOM focus. Ctrl+Alt+I toggles between this chat's
 *  timeline and its prompt input.
 *--------------------------------------------------------------------------------------------*/

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from 'react'
import { useVirtualizer, type Virtualizer, type VirtualItem } from '@tanstack/react-virtual'
import { Loader2 } from 'lucide-react'
import {
  autorun,
  createNamedLogger,
  derived,
  Emitter,
  Event,
  IConfigurationService,
  ICommandService,
  IContextKeyService,
  ILoggerService,
  localize,
  URI,
} from '@universe-editor/platform'
import { parseAcpErrorText } from '@universe-editor/acp-view-model'
import { useObservable, useOptionalService, useService } from '../useService.js'
import {
  IAcpSessionService,
  type IAcpSession,
  type TimelineItem,
} from '../../services/acp/session/acpSessionService.js'
import {
  firstLineSummary,
  memoryTrimmedNotice,
  timelineItemToText,
} from '../../services/acp/session/acpSession.js'
import { isTurnInFlight } from '../../services/acp/session/acpSessionStatus.js'
import { IAcpAgentRegistry } from '../../services/acp/acpAgentRegistry.js'
import { IAcpSessionHistoryService } from '../../services/acp/session/acpSessionHistory.js'
import { resolveChatContextTarget } from '../../services/acp/chatContextTarget.js'
import {
  IAcpChatWidgetService,
  type AcpChatWidget,
  type AcpFocusTimelineOptions,
  type AcpSubagentMoveDirection,
  type AcpTimelineLevelDirection,
  type AcpTimelineMoveDirection,
  type AcpTimelineScrollTarget,
} from '../../services/acp/session/acpChatWidgetService.js'
import {
  AcpChatViewStateCache,
  type AcpChatAnchor,
  type AcpChatViewState,
} from '../../services/acp/session/acpChatViewStateCache.js'
import {
  CollapsibleSlot,
  cancelOwnerFrame,
  dispatchKeyboardContextMenu,
  findRowElement,
  getOwnerResizeObserver,
  isContextMenuKey,
  isHTMLElementLike,
  isKeyboardContextMenu,
  isKeyupContextMenuSupplement,
  requestOwnerFrame,
  useVimSurface,
  useVimSurfaceKey,
  useVimSurfaceKeymap,
  writeClipboardText,
  type IVimKeymapEntry,
  type OwnerFrame,
} from '@universe-editor/workbench-ui'
import { MessageContent } from './MessageContent.js'
import { MessageThroughputBadge } from './MessageThroughputBadge.js'
import { AcpErrorRow } from './AcpErrorRow.js'
import { AcpAutoRetryRow } from './AcpAutoRetryRow.js'
import { describeAcpChatSlot, focusSurfaceFromEvent, slotKeyFromEvent } from './chatContextSlot.js'
import { useCardVim } from './cardVim/useCardVim.js'
import { CHAT_CARD_VIM_SURFACE_KEYMAP } from '../../services/vim/vimSurfaceKeymaps.js'
import { LinkHintsOverlay } from '../markdown/linkHints/LinkHintsOverlay.js'
import { useMarkdownLinkHintsHost } from '../markdown/linkHints/useMarkdownLinkHintsHost.js'
import {
  MermaidOverlayAutoFocusProvider,
  MermaidViewStateScope,
} from '../markdown/mermaidViewStateContext.js'
import { PermissionCard } from './PermissionCard.js'
import { ElicitationCard } from './ElicitationCard.js'
import { RecoveryBar } from './RecoveryBar.js'
import { StickyPlanBar } from './StickyPlanBar.js'
import { StickyUserMessageBar } from './StickyUserMessageBar.js'
import { SessionContextPills } from './SessionContextPills.js'
import { TriggerReportChip } from './TriggerReportChip.js'
import { SideTasksBar, SideTaskQuoteBar, SideTaskParentBar } from './SideTasksBar.js'
import { PromptInput } from './PromptInput.js'
import { ForeignSessionFooter } from './ForeignSessionPreview.js'
import { ForkTipFooter } from './ForkTipFooter.js'
import { ToolCallCard } from './ToolCallCard.js'
import { CompactionCard } from './CompactionCard.js'
import { ResurrectionCard } from './ResurrectionCard.js'
import { roleIcon } from './timelineIcons.js'
import { TimelineHiddenActivity } from './TimelineHiddenActivity.js'
import { UserMessageItem } from './UserMessageItem.js'
import { useQueuedPromptMessageIds } from './useQueuedPromptMessageIds.js'
import { AgentChatContextMenu, type AgentChatContextMenuState } from './AgentChatContextMenu.js'
import { StickyScrollOverlay } from './StickyScrollOverlay.js'
import {
  buildStickyKey,
  findByStickyKey,
  itemSlotKey,
  PLAN_SLOT_KEY,
  STICKY_HEADER_SELECTOR,
} from './stickyScroll.js'
import { buildExploreResultLinks, exploreResultPropsFor } from './exploreResultLinks.js'
import {
  AcpSessionOutlineRegistry,
  type IAcpSessionOutlineController,
} from '../../services/acp/session/acpSessionOutlineRegistry.js'
import { ISessionBookmarkService } from '../../services/acp/session/sessionBookmarkService.js'
import {
  collectTimelineRows,
  foldedAncestorKeys,
  isAutoRetryMessage,
  isCollapsibleItem,
  isMessageRendered,
  isSubagentSlot,
  isUserAuthoredTurn,
  resolveCollapsed,
  type CollapseState,
} from './timelineCollapse.js'
import {
  convergeDisplayFocusKey,
  filterChildItemsForDisplay,
  getHiddenActivity,
  isStickyKeyHiddenByDisplayMode,
  selectTimelineForDisplay,
  selectTimelineForOutline,
} from './timelineDisplay.js'
import { ContentExpansionProvider, type ContentExpansionStore } from './chatContentExpansion.js'
import { estimateWrappedLinesUpTo } from './contentOverflow.js'
import { shouldAdjustTimelineScrollOnSizeChange } from './timelineVirtualScroll.js'
import { isVerticalScrollWheel } from './timelineViewportFollow.js'
import {
  CHAT_VIRTUALIZATION_CONTENT_BUDGET,
  estimateTimelineContentVolume,
  resolveTimelineVirtualization,
} from './timelineContentVolume.js'
import {
  adjacentSubagentFromCardIndex,
  currentSubagentIndex,
  topLevelSubagentCards,
} from './subagentNavigation.js'
import { SubagentNavBar } from './SubagentNavBar.js'
import { ChatFindWidget } from './ChatFindWidget.js'
import { useChatFind } from './useChatFind.js'
import { useAcpTimelineFollowSelection } from './useAcpTimelineFollowSelection.js'
import { useTimelineViewportFollow } from './useTimelineViewportFollow.js'
import { useEditorGroup, useEditorPresentationId } from '../editor/EditorGroupContext.js'
import { isEditorActivationPreservingFocus } from '../editor/editorTabsFocus.js'
import styles from './agents.module.css'

type FocusSource = 'explicit' | 'auto' | 'viewport'
type SelectionSyncSource = Exclude<FocusSource, 'viewport'>

// The keyboard-selected slot is session-level state: every mounted chat
// surface of the same session (the same session opened in two split groups, …)
// mirrors the same selection, so the outline — backed by the *last-registered*
// instance's controller — surfaces selection moves driven from any surface.
// Publishers fire after their local state updates; subscribers ignore echoes by
// comparing against their own value. Viewport-follow selections stay local to
// their own surface: two splits can be scrolled to different cards.
const selectionSyncEmitter = new Emitter<{
  readonly sessionId: string
  readonly key: string | null
  readonly source: SelectionSyncSource
}>()

const STICK_THRESHOLD_PX = 32
// Layout widths are subpixel in Chromium; only a real column resize should count.
const LAYOUT_WIDTH_EPSILON_PX = 0.5

// The chat timeline is a `list` Vim surface, and lists swallow printable keys.
// Bind `f` / `F` per-surface (not in the shared default keymap) so only the
// chat gets link hints; Explorer / settings / graph lists keep their current
// "unsupported key" behaviour.
const CHAT_LINK_HINTS_KEYMAP: readonly IVimKeymapEntry[] = [
  { id: 'list.showLinkHints', keys: ['f'], command: 'list.showLinkHints', surfaces: ['list'] },
  {
    id: 'list.showLinkHintsToSide',
    keys: ['F'],
    command: 'list.showLinkHintsToSide',
    surfaces: ['list'],
  },
]

export interface WidgetHandle {
  move: (direction: AcpTimelineMoveDirection) => void
  moveLevel: (direction: AcpTimelineLevelDirection) => void
  /** Move between top-level sub-agent cards without changing their collapse state. */
  moveSubagent: (direction: AcpSubagentMoveDirection) => void
  scrollTimeline: (target: AcpTimelineScrollTarget) => void
  /** Pull keyboard focus into this widget. Returns whether focus actually landed
   *  so callers (Alt+T → focusEditorInput) can fall back when there's no target. */
  focus: () => boolean
  /** Pull keyboard focus onto the timeline scroll container — the surface the
   *  message-card selection and Alt+J/K navigation live on. */
  focusTimeline: (options?: AcpFocusTimelineOptions) => boolean
  /** Open the config bar entry at `index` (Alt+<n>). False when no such entry. */
  activateConfigEntry: (index: number) => boolean
  jumpToPlan: () => void
  toggleCollapse: () => void
  cycleCollapseMode: () => void
  getFocusedText: () => string | undefined
  setFocusedKey: (key: string | null) => void
  /** Current keyboard-focused slot key, plus a change signal — lets slots rendered
   *  outside the scroll container (the sticky first-user-message bar) track focus. */
  getFocusedKey: () => string | null
  onDidChangeFocusedKey: Event<void>
  /** Collapse state of an out-of-list slot, resolved through ChatScroll's shared
   *  override store so Alt+F / chevron / Ctrl+Alt+F fold the sticky first-user
   *  bar exactly like an in-list slot. */
  isSlotCollapsed: (key: string) => boolean
  /** Expand a folded card for a capture and return the exact restore callback. */
  expandSlotTemporarily: (key: string) => () => void
  onDidChangeCollapse: Event<void>
  toggleSlotCollapse: (key: string) => void
  /** Deterministic collapse write for a context-menu command naming a card (and,
   *  for "Card and Children", its whole sub-agent subtree): the menu row states
   *  the end result, so this sets rather than flips. One call = one state update
   *  = one render = one persist. */
  setSlotCollapsed: (overrides: ReadonlyMap<string, boolean>) => void
  popoverSelectNext: () => void
  popoverSelectPrev: () => void
  popoverAccept: () => void
  popoverHide: () => void
  /** Undo/redo the last attached prompt images (keyboard routed via Action2). */
  undoPromptImage: () => boolean
  redoPromptImage: () => boolean
  openFind: () => void
  closeFind: () => void
  findNext: () => void
  findPrev: () => void
  /** Enter single-card Vim on the keyboard-focused card (`n` Normal, `s` Flash, `v` / `V` Visual). */
  enterCardVim: (mode: 'normal' | 'jump' | 'visual' | 'visual-line') => boolean
  /** Leave single-card Vim back to the timeline list surface. */
  exitCardVim: () => void
  isCardVimActive: () => boolean
  /** Active Visual selection text (empty when no card Vim selection). */
  getCardVimSelectedText: () => string
}

const noop = (): void => {}

/** Exposes ChatScroll's keyboard-focused slot key to slots rendered outside the
 *  scroll container (StickyUserMessageBar). */
interface FocusedKeyBridge {
  key: string | null
  emitter: Emitter<void>
}

/** Exposes ChatScroll's collapse store to slots rendered outside the scroll
 *  container (StickyUserMessageBar). Owned next to FocusedKeyBridge for the same
 *  reason: the bar's subscription effect runs before ChatScroll's handle-binding
 *  effect, so the bridge must exist before either mounts. ChatScroll swaps in the
 *  real `resolve` during render; events only fire after mount. */
interface CollapseBridge {
  resolve: (key: string) => boolean
  emitter: Emitter<void>
}

/** One-way route into StickyPlanBar's self-owned collapse state. The plan lives
 *  on `session.plan`, outside the timeline, so ChatScroll's shared override
 *  store can't reach it; Alt+F (toggle) and Alt+H/L (idempotent set) on the
 *  focused plan bar go through here.
 *  Assigned during the bar's render (same pattern as the bridges above). */
export interface PlanBridge {
  toggle: () => void
  setCollapsed: (collapsed: boolean) => void
}

// Never a module-level singleton: child effects write real methods onto the
// ref's value, so two mounted sessions share one object and the last-mutating
// chat hijacks every routed command (focusInput / timeline nav / find / popover)
// of the other. Each ChatSessionBody owns its own placeholder instead.
function createNoopHandle(): WidgetHandle {
  return {
    move: noop,
    moveLevel: noop,
    moveSubagent: noop,
    scrollTimeline: noop,
    focus: () => false,
    focusTimeline: () => false,
    activateConfigEntry: () => false,
    jumpToPlan: noop,
    toggleCollapse: noop,
    cycleCollapseMode: noop,
    getFocusedText: () => undefined,
    setFocusedKey: noop,
    getFocusedKey: () => null,
    onDidChangeFocusedKey: Event.None,
    isSlotCollapsed: () => false,
    expandSlotTemporarily: () => noop,
    onDidChangeCollapse: Event.None,
    toggleSlotCollapse: noop,
    setSlotCollapsed: noop,
    popoverSelectNext: noop,
    popoverSelectPrev: noop,
    popoverAccept: noop,
    popoverHide: noop,
    undoPromptImage: () => false,
    redoPromptImage: () => false,
    openFind: noop,
    closeFind: noop,
    findNext: noop,
    findPrev: noop,
    enterCardVim: () => false,
    exitCardVim: noop,
    isCardVimActive: () => false,
    getCardVimSelectedText: () => '',
  }
}

export function ChatBody({
  session,
  autoFocus,
  readOnly,
}: {
  session?: IAcpSession
  autoFocus?: boolean
  readOnly?: boolean
}) {
  const service = useService(IAcpSessionService)
  const registry = useService(IAcpAgentRegistry)
  const active = useObservable(service.activeSession)
  const target = session ?? active

  if (!target) {
    return <EmptyChat onCreate={() => void service.createSession(registry.defaultAgentId())} />
  }

  return (
    <ChatSessionBody
      session={target}
      {...(autoFocus !== undefined ? { autoFocus } : {})}
      {...(readOnly !== undefined ? { readOnly } : {})}
    />
  )
}

function useMermaidViewState(sessionId: string) {
  const group = useEditorGroup()
  // Keep-alive tabs stay mounted while another editor is active; pin the
  // presentation to this slot's own editor id instead of the group's active one.
  const ownEditorId = useEditorPresentationId()
  const editorId = ownEditorId ?? group?.activeEditor?.id
  // Reading state belongs to this editor presentation, not just the session:
  // two split groups showing the same session have different viewports and
  // must not share an expanded modal.
  const presentationKey =
    group === null || editorId === undefined ? undefined : `${group.id}:${editorId}`
  const store = useMemo(
    () =>
      presentationKey === undefined
        ? undefined
        : AcpChatViewStateCache.mermaidViewState(sessionId, presentationKey),
    [presentationKey, sessionId],
  )
  return { store, presentationKey }
}

function ChatSessionBody({
  session,
  autoFocus,
  readOnly,
}: {
  session: IAcpSession
  autoFocus?: boolean
  readOnly?: boolean
}) {
  const widgetService = useService(IAcpChatWidgetService)
  const history = useService(IAcpSessionHistoryService)
  // Null outside an editor group — only the editor host restores focus.
  const group = useEditorGroup()
  const { store: mermaidStore } = useMermaidViewState(session.id)
  const timeline = useObservable(session.timeline)
  // The sticky bar pins the first user-authored message; until one exists the
  // session is "blank" and the cwd pill docks above the prompt input instead (it
  // shares the sticky bar's header row once the bar appears — see PromptInput).
  const hasFirstUserMessage = timeline.some(isUserAuthoredTurn)
  const isReplayingHistory = useObservable(session.isReplayingHistory)
  const hasTimelineContent = hasRenderableTimelineContent(timeline)
  const containerRef = useRef<HTMLDivElement | null>(null)
  // Lifted out of ChatScroll so the floating sub-agent pill can listen to the
  // real scroll element without subscribing to the timeline itself.
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  // The pinned first-user bar renders outside ChatScroll's scroll container;
  // its ref lets the chat link-hints host include its links and focus.
  const stickyUserBarRef = useRef<HTMLUListElement | null>(null)
  const handleRef = useRef<WidgetHandle>(createNoopHandle())
  const widgetRef = useRef<AcpChatWidget | null>(null)
  // Set by the mount-restore effect when the frozen promptAutoFocus was
  // suppressed only by a cached expanded viewer that never actually mounted.
  // Driving PromptInput through its own effect (rather than an imperative
  // focus call) keeps the focus alive across StrictMode's effect rehearsal.
  // Scoped to the session so an in-place session swap does not inherit it.
  const [promptFocusFallbackSession, setPromptFocusFallbackSession] = useState<string | null>(null)
  // Focus decisions this chat makes once per mount, re-pointed during render when
  // the session changes (EditorGroupView reuses this component across session tabs
  // — `<Component input={active} />` has no key) so both flags belong to the
  // session on screen. The surface itself is *not* cached here: it flips on every
  // focus move, and reads go straight to AcpChatViewStateCache.
  const mountFocusRef = useRef<{
    sessionId: string
    promptAutoFocus: boolean
    restored: boolean
  } | null>(null)
  if (mountFocusRef.current?.sessionId !== session.id) {
    mountFocusRef.current = {
      sessionId: session.id,
      // Frozen at mount: PromptInput re-focuses its editor whenever the
      // `autoFocus` prop flips to true, so recomputing this from the live surface
      // would drag focus back into the input the moment the user moves on to it
      // (tabbing to the send button, which sits inside the prompt form).
      promptAutoFocus:
        autoFocus === true &&
        // Vim tab-strip h/l activates the session while keeping DOM focus on the
        // tab; pulling it into the prompt here would turn the next h/l into an
        // editor motion. Enter/Escape from the strip focuses the prompt via the
        // editor input's own focus().
        !isEditorActivationPreservingFocus(group) &&
        mermaidStore?.hasExpandedView() !== true &&
        (AcpChatViewStateCache.loadFocusSurface(session.id) ?? 'prompt') !== 'timeline',
      restored: false,
    }
  }
  // One-shot plain lookup, deliberately NOT an entries subscription: a session's
  // sideTaskOf flag is fixed at fork time and the row precedes the resume, so it
  // never flips while this chat is mounted — subscribing would re-render the
  // whole chat on every history touch.
  const chatSid = useObservable(session.sessionIdOnAgent) ?? session.id
  const isSideTask = history.get(chatSid)?.sideTaskOf !== undefined

  // Owned here rather than assigned by ChatScroll: StickyUserMessageBar mounts
  // BEFORE ChatScroll, so a ChatScroll-assigned handle method would still be the
  // NOOP default when the bar subscribes. The emitter follows the activeSlotRef
  // pattern — never disposed (a StrictMode dry-run cleanup would kill it), GC
  // reclaims it with the component.
  const focusBridgeRef = useRef<FocusedKeyBridge | null>(null)
  if (focusBridgeRef.current === null) {
    focusBridgeRef.current = { key: null, emitter: new Emitter<void>() }
  }
  const focusBridge = focusBridgeRef.current
  handleRef.current.getFocusedKey = () => focusBridge.key
  handleRef.current.onDidChangeFocusedKey = focusBridge.emitter.event

  // Same pattern as focusBridge: the bar resolves collapse through ChatScroll's
  // shared override store, but subscribes before ChatScroll binds its handle.
  const collapseBridgeRef = useRef<CollapseBridge | null>(null)
  if (collapseBridgeRef.current === null) {
    collapseBridgeRef.current = { resolve: () => false, emitter: new Emitter<void>() }
  }
  const collapseBridge = collapseBridgeRef.current
  handleRef.current.isSlotCollapsed = (key) => collapseBridge.resolve(key)
  handleRef.current.onDidChangeCollapse = collapseBridge.emitter.event

  // Same pattern again for the pinned plan bar: its collapse state is its own
  // (planCollapsedCache), and Alt+F reaches it through this bridge.
  const planBridgeRef = useRef<PlanBridge | null>(null)
  if (planBridgeRef.current === null) {
    planBridgeRef.current = { toggle: noop, setCollapsed: noop }
  }
  const planBridge = planBridgeRef.current

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const widget: AcpChatWidget = {
      sessionId: session.id,
      container,
      moveTimeline: (d) => handleRef.current.move(d),
      moveTimelineLevel: (d) => handleRef.current.moveLevel(d),
      moveSubagent: (d) => handleRef.current.moveSubagent(d),
      scrollTimeline: (t) => handleRef.current.scrollTimeline(t),
      focusInput: () => handleRef.current.focus(),
      focusTimeline: (options) => handleRef.current.focusTimeline(options),
      activateConfigEntry: (index) => handleRef.current.activateConfigEntry(index),
      // Read through to the cache rather than snapshotting at mount: an explicit
      // "focus the input" (deep link / session switcher) records the surface
      // while this chat is still mounting and must win here.
      getFocusSurface: () => AcpChatViewStateCache.loadFocusSurface(session.id) ?? 'prompt',
      jumpToPlan: () => handleRef.current.jumpToPlan(),
      toggleCollapse: () => handleRef.current.toggleCollapse(),
      isSlotCollapsed: (key) => handleRef.current.isSlotCollapsed(key),
      expandSlotTemporarily: (key) => handleRef.current.expandSlotTemporarily(key),
      setSlotCollapsed: (overrides) => handleRef.current.setSlotCollapsed(overrides),
      cycleCollapseMode: () => handleRef.current.cycleCollapseMode(),
      getFocusedText: () => handleRef.current.getFocusedText(),
      popoverSelectNext: () => handleRef.current.popoverSelectNext(),
      popoverSelectPrev: () => handleRef.current.popoverSelectPrev(),
      popoverAccept: () => handleRef.current.popoverAccept(),
      popoverHide: () => handleRef.current.popoverHide(),
      undoPromptImage: () => handleRef.current.undoPromptImage(),
      redoPromptImage: () => handleRef.current.redoPromptImage(),
      openFind: () => handleRef.current.openFind(),
      closeFind: () => handleRef.current.closeFind(),
      findNext: () => handleRef.current.findNext(),
      findPrev: () => handleRef.current.findPrev(),
      enterCardVim: (mode) => handleRef.current.enterCardVim(mode),
      exitCardVim: () => handleRef.current.exitCardVim(),
      isCardVimActive: () => handleRef.current.isCardVimActive(),
      getCardVimSelectedText: () => handleRef.current.getCardVimSelectedText(),
    }
    widgetRef.current = widget
    const sub = widgetService.register(widget)
    return () => {
      sub.dispose()
      widgetRef.current = null
    }
  }, [widgetService, session.id])

  // Remember which surface inside the chat holds keyboard focus, so re-activating
  // the session editor restores the user's own surface (a message card) instead of
  // dropping them into the prompt input. Written on every focus move rather than in
  // persist(): an editor-tab switch renders the *new* ChatBody before the outgoing
  // instance's unmount flush runs, and the new instance reads this value during
  // render.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const onFocusIn = (e: FocusEvent): void => {
      // Anything inside the prompt form (input, config bar, send button) is the
      // prompt surface; the rest of the chat is the timeline.
      const surface = focusSurfaceFromEvent(e.target)
      if (surface !== undefined) {
        AcpChatViewStateCache.setFocusSurface(session.id, surface)
      }
    }
    container.addEventListener('focusin', onFocusIn)
    return () => container.removeEventListener('focusin', onFocusIn)
  }, [session.id])

  // PromptInput reports its popover open/closed state up so the widget service
  // can flip `acpPromptPopupVisible` for the focused widget (gates the suggestion
  // navigation commands). Keyed on the widget identity, like focus tracking.
  const handlePopoverOpenChange = useCallback(
    (open: boolean) => {
      const widget = widgetRef.current
      if (widget) widgetService.setPopoverOpen(widget, open)
    },
    [widgetService],
  )

  // Image undo availability follows the same plumbing: PromptInput pushes
  // {canUndo, canRedo} after every image/text change, and the service flips the
  // keys for the focused widget. The Ctrl+Z / Ctrl+Y bindings gate on them, so
  // when no image is undoable Monaco's own undo/redo keeps the key.
  const handleImageUndoStateChange = useCallback(
    (state: { canUndo: boolean; canRedo: boolean }) => {
      const widget = widgetRef.current
      if (widget) widgetService.setImageUndoState(widget, state)
    },
    [widgetService],
  )

  // Same plumbing for the in-session find widget: ChatScroll reports open/closed
  // up so the service flips `acpChatFindVisible` for the focused widget (gates
  // the F3 / Shift+F3 / Escape find-navigation commands).
  const handleFindVisibleChange = useCallback(
    (open: boolean) => {
      const widget = widgetRef.current
      if (widget) widgetService.setFindVisible(widget, open)
    },
    [widgetService],
  )

  // Push the session's turn-running flag up so the service flips
  // `acpChatTurnRunning` for the focused widget (gates the Esc cancel binding).
  // Registered as a plain autorun — it must fire for the initial state too, and
  // status changes are rare enough that re-render indirection is unnecessary.
  useEffect(() => {
    const widget = widgetRef.current
    if (!widget) return
    const sub = autorun((reader) => {
      // Feeds the `acpChatTurnRunning` key that gates shift+esc. It must span
      // background tasks the settled turn left behind, or the key goes dark
      // while the agent is still working and the shortcut stops reaching the
      // Stop button it is documented to mirror.
      widgetService.setTurnRunning(widget, isTurnInFlight(session, reader))
    })
    return () => sub.dispose()
  }, [widgetService, session])

  // A resumed session is registered (so getById hits and we render here) before
  // session/load replays its history — the timeline is transiently empty. Show a
  // loading placeholder rather than flashing the empty-session hint; the replay
  // flag clears once history lands. Freshly-created sessions never set it, so
  // their empty timeline still renders the hint immediately.
  //
  // The placeholder is rendered INSIDE the `acp-chat` container (not as an early
  // return that replaces it) so `containerRef` stays attached and the widget
  // registration effect above keeps running. An early return here mounts a div
  // without the ref, so the effect saw `containerRef.current === null` and never
  // registered the widget; since its deps don't include `isReplayingHistory`, it
  // never re-ran once the replay finished either, leaving `lastFocusedWidget`
  // undefined forever — Ctrl+Alt+I and all timeline-nav commands went dead for
  // resumed sessions (regression from 50d30bd8).
  const replaying = isReplayingHistory && !hasTimelineContent

  // Restore the remembered surface once the chat is on screen. The editor-group
  // focus pass (EditorGroupView → focusEditorInput) can't do it on a tab switch:
  // it runs as a layout effect, i.e. before this subtree's passive effects have
  // registered the widget, so focusSession() finds nothing and gives up. The
  // `replaying` guard must stay ahead of the one-shot: a resuming session mounts
  // the loading placeholder first, whose handle is still the noop.
  useEffect(() => {
    if (replaying) return
    const state = mountFocusRef.current
    // One-shot per session: re-firing on later re-renders would fight every
    // deliberate focus move the user makes afterwards.
    if (!state || state.restored) return
    state.restored = true
    // The tab strip still owns the keyboard (Vim h/l just activated this tab):
    // restoring the timeline here would steal it back and break the next h/l.
    // Enter/Escape from the strip reaches focusSession() once the widget exists.
    if (isEditorActivationPreservingFocus(group)) return
    // A restored expanded Mermaid viewer owns the keyboard once it is actually
    // on screen; focusing the prompt/timeline here would fight its focus trap.
    if (mermaidStore?.hasMountedExpandedView() === true) return
    // Only a host that owns keyboard focus for this chat restores it: the
    // session editor (autoFocus / readOnly) does, a read-only foreign one does
    // not.
    if (autoFocus !== true && readOnly !== true) return
    // Focus must not be yanked into a group the user isn't working in — at startup
    // every group mounts its active editor, but only one of them is active.
    if (group?.isActive !== true) return
    // Re-read the surface: an explicit "focus the input" recorded while this chat
    // was mounting must win over the surface remembered from last time.
    const surface = AcpChatViewStateCache.loadFocusSurface(session.id) ?? 'prompt'
    if (readOnly === true || surface === 'timeline') {
      handleRef.current.focusTimeline()
      return
    }
    // PromptInput's own mount autoFocus handles the normal path, but it is
    // suppressed when the cache expects an expanded Mermaid viewer. If that
    // viewer never actually mounted (stale/trimmed content), claim the input
    // here instead of leaving focus on the group body.
    if (state.promptAutoFocus) return
    setPromptFocusFallbackSession(session.id)
  }, [session.id, autoFocus, readOnly, group, mermaidStore, replaying])

  const chatClassName = hasTimelineContent
    ? styles['chat']
    : `${styles['chat']} ${styles['chatEmptySession']}`
  return (
    <div
      ref={containerRef}
      className={chatClassName}
      data-testid="acp-chat"
      data-readonly={readOnly ? 'true' : 'false'}
      data-side-task={isSideTask ? 'true' : undefined}
    >
      {replaying ? (
        <div className={styles['sessionLoading']} data-testid="acp-session-replaying">
          <div className={styles['sessionLoadingHeader']}>
            <Loader2 size={20} strokeWidth={1.75} className={styles['spin']} aria-hidden="true" />
            <p className={styles['sessionLoadingMessage']}>
              {localize('acp.session.resuming', 'Resuming agent session...')}
            </p>
          </div>
        </div>
      ) : (
        <>
          <StickyUserMessageBar
            key={`user:${session.id}`}
            session={session}
            handleRef={handleRef}
            rootRef={stickyUserBarRef}
            onFocusSlot={(key) => handleRef.current.setFocusedKey(key)}
          />
          <div className={styles['sideTaskChips']}>
            <SubagentNavBar
              key={`subagentNav:${session.id}`}
              session={session}
              scrollContainerRef={scrollContainerRef}
              handleRef={handleRef}
            />
            <TriggerReportChip key={`report:${session.id}`} session={session} />
            <SideTaskParentBar key={`parent:${session.id}`} session={session} />
            <SideTaskQuoteBar key={`quote:${session.id}`} session={session} />
            <SideTasksBar key={`sideTasks:${session.id}`} session={session} />
          </div>
          <StickyPlanBar
            key={`plan:${session.id}`}
            session={session}
            handleRef={handleRef}
            onFocusSlot={(key) => handleRef.current.setFocusedKey(key)}
            planBridge={planBridge}
          />
          <MermaidOverlayAutoFocusProvider value={!isEditorActivationPreservingFocus(group)}>
            <ChatScroll
              key={session.id}
              session={session}
              handleRef={handleRef}
              focusBridge={focusBridge}
              collapseBridge={collapseBridge}
              planBridge={planBridge}
              scrollContainerRef={scrollContainerRef}
              stickyUserBarRef={stickyUserBarRef}
              onFindVisibleChange={handleFindVisibleChange}
              readOnly={readOnly ?? false}
              isSideTask={isSideTask}
            />
          </MermaidOverlayAutoFocusProvider>
          {readOnly ? (
            <ReadOnlyChatFooter session={session} />
          ) : (
            <>
              <PermissionCard session={session} />
              <ElicitationCard key={`elicitation:${session.id}`} session={session} />
              <SessionConnectingBar key={`connecting:${session.id}`} session={session} />
              <RecoveryBar key={`recovery:${session.id}`} session={session} />
              <PromptInput
                key={`prompt:${session.id}`}
                session={session}
                isSideTask={isSideTask}
                handleRef={handleRef}
                onPopoverOpenChange={handlePopoverOpenChange}
                onImageUndoStateChange={handleImageUndoStateChange}
                // Don't claim the input on mount when the user's last focus in this
                // session was on the timeline — the restore effect above hands focus
                // to the timeline instead, and a mount auto-focus would fight it.
                {...(autoFocus !== undefined
                  ? {
                      autoFocus:
                        mountFocusRef.current?.promptAutoFocus === true ||
                        promptFocusFallbackSession === session.id,
                    }
                  : {})}
                // The cwd pill docks above the input only while the session has
                // no first user message to pin; once the sticky bar exists it
                // hosts the pill inside its header row instead.
                topAccessory={
                  hasFirstUserMessage ? undefined : <SessionContextPills session={session} />
                }
              />
            </>
          )}
        </>
      )}
    </div>
  )
}

function SessionConnectingBar({ session }: { session: IAcpSession }) {
  const status = useObservable(session.status)
  const recoveryState = useObservable(session.recoveryState)
  const isReplayingHistory = useObservable(session.isReplayingHistory)
  if (status !== 'connecting' || recoveryState !== undefined || isReplayingHistory) return null
  return (
    <section
      className={styles['sessionConnectingBar']}
      data-testid="acp-session-connecting"
      role="status"
    >
      <Loader2 size={14} strokeWidth={1.75} className={styles['spin']} aria-hidden="true" />
      <span>{localize('acp.session.connecting', 'Connecting to agent…')}</span>
    </section>
  )
}

/**
 * Footer for a read-only foreign-session view: looks the history entry up by the
 * session's durable id and renders the "open in its own context" actions in
 * place of the prompt input.
 */
function ReadOnlyChatFooter({ session }: { session: IAcpSession }) {
  const history = useService(IAcpSessionHistoryService)
  useObservable(history.entries)
  const sid = useObservable(session.sessionIdOnAgent) ?? session.id
  const entry = history.get(sid)
  if (!entry) return null
  return <ForeignSessionFooter entry={entry} />
}

function ChatScroll({
  session,
  handleRef,
  focusBridge,
  collapseBridge,
  planBridge,
  scrollContainerRef,
  stickyUserBarRef,
  onFindVisibleChange,
  readOnly,
  isSideTask,
}: {
  session: IAcpSession
  handleRef: MutableRefObject<WidgetHandle>
  focusBridge: FocusedKeyBridge
  collapseBridge: CollapseBridge
  planBridge: PlanBridge
  scrollContainerRef: MutableRefObject<HTMLDivElement | null>
  stickyUserBarRef: MutableRefObject<HTMLUListElement | null>
  onFindVisibleChange: (open: boolean) => void
  readOnly: boolean
  isSideTask: boolean
}) {
  const { store: mermaidStore, presentationKey } = useMermaidViewState(session.id)
  const timeline = useObservable(session.timeline)
  const status = useObservable(session.status)
  const queuedPromptMessageIds = useQueuedPromptMessageIds(session)
  const isRunning = status === 'running'
  // Durable id once the agent issued one. The persisted scroll state is keyed by
  // it (not the per-instance local id) so a close → resume from the Sessions
  // list — and an editor restart, where the rebuilt session's id IS the durable
  // id — lands on the same entry. Subscribed so the key flips when attach
  // completes; persist() re-reads the ref-free value on every write.
  const durableSessionId = useObservable(session.sessionIdOnAgent)
  const viewKey = durableSessionId ?? session.id
  // The pinned plan bar is a navigation stop (inserted into the move sequence
  // right after the first user message) but lives outside the timeline; only
  // its presence matters here, so the ref is what the handle closures read.
  const hasPlan = useObservable(session.plan).length > 0
  const planKeyRef = useRef<string | null>(null)
  planKeyRef.current = hasPlan ? PLAN_SLOT_KEY : null
  // Local ref for the callbacks below (exhaustive-deps treats useRef values as
  // stable) while the same element is mirrored to the parent's scrollContainerRef
  // for the floating sub-agent pill.
  const containerRef = useRef<HTMLDivElement | null>(null)
  const setContainerRef = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el
      scrollContainerRef.current = el
    },
    [scrollContainerRef],
  )

  // Link hints over the visible timeline. The container is also the Vim `list`
  // surface, so `f` / `F` are routed below through a per-surface keymap. The
  // pinned first-user bar lives outside this scroll container but joins the same
  // hint pass so its links are reachable too.
  const extraLinkHintRoots = useMemo<readonly MutableRefObject<HTMLElement | null>[]>(
    () => [stickyUserBarRef],
    [stickyUserBarRef],
  )
  const { linkHints } = useMarkdownLinkHintsHost({
    rootRef: containerRef,
    extraRootRefs: extraLinkHintRoots,
    registryUri: URI.parse(`universe:/chat/${session.id}`),
    contentSignature: tailContentSignature(timeline),
  })
  const linkHintsRef = useRef(linkHints)
  linkHintsRef.current = linkHints
  // While hints are showing, auto-follow would scroll the links out from under
  // their labels (and the scroll event would dismiss them); observers read this
  // ref instead of re-binding when hint mode toggles.
  const linkHintsActiveRef = useRef(false)
  linkHintsActiveRef.current = linkHints.active

  const saved = AcpChatViewStateCache.load(viewKey)
  const stickRef = useRef(saved?.stuck ?? true)
  // A wheel-up sets this before the browser applies the scroll, so the 32px
  // re-arm threshold in handleScroll cannot keep following during smooth scroll.
  const upwardIntentRef = useRef(false)
  const lastScrollTopRef = useRef<number | null>(null)
  const bottomRafRef = useRef<OwnerFrame | undefined>(undefined)
  const cancelBottomPin = useCallback(() => {
    if (bottomRafRef.current !== undefined) {
      cancelOwnerFrame(bottomRafRef.current)
      bottomRafRef.current = undefined
    }
  }, [])
  // True while we are re-applying a restored scrollTop as content settles, so
  // the programmatic scrolls it triggers don't get mistaken for the user
  // scrolling (which would corrupt `stuck` / overwrite the saved position).
  const restoringRef = useRef(false)
  // True while the stuck-restore window is re-pinning the view to the bottom each
  // frame. Unlike restoringRef this does NOT gate handleScroll: a real outside
  // scroll during the window must still flip `stuck` to false so the pin aborts.
  const pinningRef = useRef(false)
  // The one sub-agent card allowed to be open (see `resolveCollapsed`): opening
  // a second one closes this one. Kept next to the rest of the view state so a
  // tab round-trip keeps the card you were reading unfolded.
  const [openSubagentKey, setOpenSubagentKey] = useState<string | null>(
    () => saved?.collapse?.openSubagent ?? null,
  )
  const openSubagentRef = useRef<string | null>(null)
  openSubagentRef.current = openSubagentKey

  const mode = useObservable(session.collapseMode)
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(saved?.collapse?.overrides ?? []),
  )
  const collapse: CollapseState = useMemo(
    () => ({ mode, overrides, openSubagent: openSubagentKey }),
    [mode, overrides, openSubagentKey],
  )
  const collapseRef = useRef(collapse)
  collapseRef.current = collapse

  const filteredTimeline = useMemo(() => selectTimelineForDisplay(timeline, mode), [timeline, mode])
  const displayKeys = useMemo(() => new Set(filteredTimeline.map(itemSlotKey)), [filteredTimeline])

  const [focusedKey, setFocusedKey] = useState<string | null>(() => {
    const restored = saved?.focusedKey ?? null
    // The plan bar lives outside the timeline and is always visible; a hidden
    // slot otherwise converges to the nearest visible neighbour or a folded
    // ancestor before anything tries to reveal it.
    if (restored === null || restored === PLAN_SLOT_KEY) return restored
    return convergeDisplayFocusKey(timeline, filteredTimeline, displayKeys, restored, collapse)
  })
  const focusedKeyRef = useRef<string | null>(null)
  focusedKeyRef.current = focusedKey
  const [menu, setMenu] = useState<AgentChatContextMenuState | null>(null)
  const commandService = useService(ICommandService)
  const contextKeyService = useService(IContextKeyService)
  const widgetService = useService(IAcpChatWidgetService)

  // Numbered session bookmarks for this session: slotKey → bookmark digit. Re-read
  // whenever the store's revision bumps (toggle / clear / session close / load) so
  // the gutter badges repaint. Keyed on the top-level slot key, matching itemSlotKey.
  const bookmarkService = useService(ISessionBookmarkService)
  useObservable(bookmarkService.revision)
  const bookmarkedSlots = bookmarkService.bookmarksForSession(session.id)

  // Signals the Outline view that the active slot may have changed — fired from
  // handleScroll (viewport moved) and from the focusedKey effect below (keyboard
  // selection moved), so the outline highlight tracks whichever the user drives.
  //
  // The emitter is lazily (re)created and NOT disposed in an effect cleanup: React
  // StrictMode's dev mount→cleanup→mount dry-run would otherwise dispose it, and
  // the re-mount keeps the same ref — so every later fire() lands on a dead emitter
  // and the outline highlight never moves (works in a prod build, dead under
  // `pnpm dev`). It holds no OS resource; GC reclaims it, and OutlineService
  // disposes its own subscription on detach.
  const activeSlotRef = useRef<Emitter<void> | null>(null)
  if (activeSlotRef.current === null) activeSlotRef.current = new Emitter<void>()

  // Inner content-expansion (a long user message past its clamp, an execute
  // tool call's terminal output). Separate from the outer per-slot `overrides`
  // and persisted the same way so it survives an unmount → remount cycle.
  const [contentExpandedKeys, setContentExpandedKeys] = useState<ReadonlySet<string>>(
    () => new Set(saved?.contentExpandedKeys ?? []),
  )
  const contentExpandedRef = useRef(contentExpandedKeys)
  contentExpandedRef.current = contentExpandedKeys
  const contentExpansion: ContentExpansionStore = useMemo(
    () => ({
      expandedKeys: contentExpandedKeys,
      toggle: (key: string) =>
        setContentExpandedKeys((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        }),
    }),
    [contentExpandedKeys],
  )

  // When mode changes from outside (e.g. toggle button), clear per-item overrides.
  // "All collapsed" folds the sub-agent cards too — the designation survives the
  // fold in `mutedOpenSubagent` so cycling on to another mode hands the card
  // you were reading back instead of silently forgetting it. A card the user
  // opens while in `collapsed` wins over that memory (the state is non-null when
  // we leave).
  //
  // Both halves of that memory are state, not refs: they move together with the
  // updates above, so a render React discards (a transition, a suspended tree)
  // rolls them back instead of leaving the designation advanced past the mode.
  const [prevMode, setPrevMode] = useState(mode)
  const [mutedOpenSubagent, setMutedOpenSubagent] = useState<string | null>(null)
  if (prevMode !== mode) {
    setPrevMode(mode)
    setOverrides(new Map())
    if (mode === 'collapsed') {
      setMutedOpenSubagent(openSubagentKey)
      setOpenSubagentKey(null)
    } else if (prevMode === 'collapsed') {
      setOpenSubagentKey(openSubagentKey ?? mutedOpenSubagent)
    }
  }

  // Virtualize past the item-count threshold OR the content budget so short
  // conversations keep the plain DOM list (cheaper, and what the tests exercise).
  // The scroll element is the same chatBody container in both modes, so
  // bottom-pin / restore that drive `containerRef.scrollTop` need no branching —
  // only keyboard reveal does.
  const configService = useService(IConfigurationService)
  const threshold = configService.get<number>('workbench.chat.virtualizationThreshold')!
  const followSelectionOnScroll = useAcpTimelineFollowSelection(configService)

  // In-session find. While the find bar is open we force the plain <ol> (below)
  // so the whole session is in the DOM — the TreeWalker, scrollIntoView reveal
  // and highlight ranges then cover messages that virtualization would unmount.
  // Only slots the display mode keeps are searched: a hidden row has no DOM to
  // highlight, and the find bar's count should match what the user can see.
  const firstUserIdx = filteredTimeline.findIndex(isUserAuthoredTurn)
  const displayTimeline = useMemo(
    () =>
      firstUserIdx >= 0
        ? [...filteredTimeline.slice(0, firstUserIdx), ...filteredTimeline.slice(firstUserIdx + 1)]
        : filteredTimeline,
    [filteredTimeline, firstUserIdx],
  )
  const tailSignature = tailContentSignature(displayTimeline)
  const find = useChatFind(
    containerRef,
    `${mode}:${displayTimeline.length}:${tailSignature}`,
    onFindVisibleChange,
  )

  // Single-card Vim: the timeline stays a `list` surface, and entering a card
  // registers an `editor` surface over the same container. The two `enabled`
  // gates are mutually exclusive, so a keystroke is owned by exactly one.
  const cardVim = useCardVim({
    sessionId: session.id,
    containerRef,
    linkHintsActive: linkHints.active,
    findVisible: find.visible,
    getFocusedKey: () => focusedKeyRef.current,
    ensureFocusedKey: () => {
      if (focusedKeyRef.current !== null) return focusedKeyRef.current
      // No explicit focus yet: land on the newest card the user can see.
      const rows = containerRef.current?.querySelectorAll<HTMLElement>('[data-timeline-key]')
      const last = rows?.[rows.length - 1]
      return last?.getAttribute('data-timeline-key') ?? null
    },
    isSlotCollapsed: (key) => handleRef.current.isSlotCollapsed(key),
    expandSlot: (key) => handleRef.current.setSlotCollapsed(new Map([[key, false]])),
    onRequestContextMenu: (anchor) => {
      openChatContextMenu({
        x: anchor.clientX,
        y: anchor.clientY,
        hasSelection: anchor.selectedText.length > 0,
        targetElement: anchor.targetElement,
        key: anchor.cardKey,
        keyboard: true,
      })
      return true
    },
  })

  // Publish card Vim through the widget handle the same way `getFocusedKey` is
  // published: assigned during render, so commands mounted before the first
  // effect still reach a live controller.
  handleRef.current.enterCardVim = (mode) => cardVim.enterCardVim(mode)
  handleRef.current.exitCardVim = () => cardVim.exitCardVim()
  handleRef.current.isCardVimActive = () => cardVim.active
  handleRef.current.getCardVimSelectedText = () => cardVim.getSelectedText()

  // Shared by the mouse right-click path and card Vim's `m` / ContextMenu key:
  // open the chat context menu at a client point and push every per-menu context
  // key the rows gate on.
  const openChatContextMenu = (options: {
    x: number
    y: number
    hasSelection: boolean
    targetElement: HTMLElement | null
    key: string | null
    keyboard: boolean
  }): void => {
    widgetService.setHasSelection(options.hasSelection)
    // Read-only foreign previews hide the rows that write back to the session
    // (New Side Task / Quote Selection).
    widgetService.setReadOnly(readOnly)
    widgetService.setForkSupported(!readOnly && session.forkSupported.get())
    widgetService.setRewindSupported(!readOnly && session.rewindSupported.get())
    widgetService.setSessionAutomation(session.automation !== undefined)
    const slot =
      options.key !== null
        ? describeAcpChatSlot(
            findByStickyKey(timelineRef.current, options.key),
            options.key,
            handleRef.current.isSlotCollapsed(options.key),
          )
        : undefined
    widgetService.setSlotTarget(slot)
    const target =
      options.targetElement !== null ? resolveChatContextTarget(options.targetElement) : undefined
    widgetService.setContextTarget(target?.kind)
    cardVim.notifyContextMenuOpened()
    setMenu({
      x: options.x,
      y: options.y,
      args: [
        {
          sessionId: session.id,
          ...(slot !== undefined ? { slotKey: slot.slotKey } : {}),
          ...(slot?.messageId !== undefined ? { messageId: slot.messageId } : {}),
          ...(slot?.compactionAnchor !== undefined
            ? { afterCompaction: slot.compactionAnchor }
            : {}),
          ...(target ? { target } : {}),
        },
      ],
      keyboard: options.keyboard,
      ...(target !== undefined ? { contextTag: target.kind } : {}),
    })
  }

  // Bare Vim keys: the same widget entry points Alt+J/K, Alt+H/L and Alt+A/E
  // drive, so the two key layers cannot diverge. The prompt input lives outside
  // this container (and is editable), so it never activates this surface.
  // Ctrl+J/K/H/L stay global (toggle panel / chord leader / replace / select-line).
  const vimSurfaceKey = useVimSurfaceKey('list', `chat:${session.id}`)
  useVimSurfaceKeymap(vimSurfaceKey, [...CHAT_LINK_HINTS_KEYMAP, ...CHAT_CARD_VIM_SURFACE_KEYMAP])
  useVimSurface({
    id: vimSurfaceKey,
    kind: 'list',
    focus: 'within',
    getElement: () => containerRef.current,
    getSurfaceKey: () => vimSurfaceKey,
    defaultMode: 'normal',
    // While hints own the keyboard the surface must yield so letters reach the
    // link-hint document-capture filter (same contract as the reader surface).
    // Card Vim takes over the same keys once a card is entered.
    enabled: !linkHints.active && !cardVim.active,
    actions: {
      move: (direction, count) => {
        if (direction === 'left') {
          handleRef.current.moveLevel('out')
          return
        }
        if (direction === 'right') {
          handleRef.current.moveLevel('in')
          return
        }
        const step = direction === 'down' ? 'next' : 'prev'
        for (let i = 0; i < Math.max(1, count); i++) handleRef.current.move(step)
      },
      first: () => handleRef.current.move('first'),
      last: () => handleRef.current.move('last'),
      page: (direction, count) => {
        const target = direction === 'down' ? 'pageDown' : 'pageUp'
        for (let i = 0; i < Math.max(1, count); i++) handleRef.current.scrollTimeline(target)
      },
      scrollViewport: (direction, count) => {
        const target = direction === 'down' ? 'down' : 'up'
        for (let i = 0; i < Math.max(1, count); i++) handleRef.current.scrollTimeline(target)
      },
      // Deterministic fold state for z o / z c; Enter / o toggle like Alt+C.
      expand: () => {
        const key = handleRef.current.getFocusedKey()
        if (key !== null) handleRef.current.setSlotCollapsed(new Map([[key, false]]))
      },
      collapse: () => {
        const key = handleRef.current.getFocusedKey()
        if (key !== null) handleRef.current.setSlotCollapsed(new Map([[key, true]]))
      },
      toggle: () => handleRef.current.toggleCollapse(),
      activate: () => handleRef.current.toggleCollapse(),
      contextMenu: () => {
        const container = containerRef.current
        if (!container) return
        const key = focusedKeyRef.current
        const row =
          key !== null
            ? (findRowElement(container, 'data-timeline-key', key) ??
              findRowElement(container, 'data-sticky-key', key))
            : null
        dispatchKeyboardContextMenu(row ?? container, row !== null)
      },
      copy: () => {
        const text = handleRef.current.getFocusedText()
        if (text) void writeClipboardText(text)
      },
      showLinkHints: (target) => linkHintsRef.current.show(target),
    },
  })

  const contentVolume = useMemo(
    () => estimateTimelineContentVolume(displayTimeline),
    [displayTimeline],
  )
  // One-way latch for the content budget: once this surface's rendered volume
  // crosses it, stay virtual even if the body later shrinks (a collapse-mode
  // change or a live trim). Flipping back would rebuild every row into the plain
  // <ol> at once mid-session — the scroll jump this estimate exists to avoid.
  // The item-count condition keeps its existing unlatched semantics.
  const contentHeavyRef = useRef(false)
  if (contentVolume.volume >= CHAT_VIRTUALIZATION_CONTENT_BUDGET) contentHeavyRef.current = true
  const { virtualize, reason: virtualizationReason } = resolveTimelineVirtualization({
    itemCount: displayTimeline.length,
    itemThreshold: threshold,
    contentHeavy: contentHeavyRef.current,
    findOpen: find.visible,
  })
  // Let persist()/the restore effect read the live mode without re-binding to it.
  const virtualizeRef = useRef(virtualize)
  virtualizeRef.current = virtualize

  // One line per decision change (not per render, not per streaming chunk) — the
  // numbers are what answers "why did this short chat virtualize?" in a report.
  const loggerService = useOptionalService(ILoggerService)
  const virtualizeLogger = useMemo(
    () =>
      createNamedLogger(loggerService, {
        id: 'acp.chatVirtualization',
        name: 'ACP Chat Virtualization',
      }),
    [loggerService],
  )
  const lastVirtualizationRef = useRef<string | null>(null)
  useEffect(() => {
    const signature = `${virtualize}:${virtualizationReason}`
    if (lastVirtualizationRef.current === signature) return
    lastVirtualizationRef.current = signature
    virtualizeLogger.debug(
      `[acp-virtual] virtualize=${virtualize} reason=${virtualizationReason} items=${displayTimeline.length} chars=${contentVolume.chars} markdownBlocks=${contentVolume.markdownBlocks} volume=${contentVolume.volume}`,
    )
  }, [virtualize, virtualizationReason, displayTimeline.length, contentVolume, virtualizeLogger])

  // Spawn card id → its synthetic Explore result card. Derived per timeline
  // update; each slot receives only its own two primitive strings, so memoized
  // rows don't re-render just because the index object was rebuilt.
  const exploreResultLinks = useMemo(() => buildExploreResultLinks(timeline), [timeline])

  // Keep the timeline reachable from the keyboard handle without re-binding it on
  // every render (the ref read is cheap; capturing `timeline` would re-allocate
  // the closure each render).
  const timelineRef = useRef(timeline)
  timelineRef.current = timeline
  const filteredTimelineRef = useRef(filteredTimeline)
  filteredTimelineRef.current = filteredTimeline
  const displayKeysRef = useRef(displayKeys)
  displayKeysRef.current = displayKeys
  const displayTimelineRef = useRef(displayTimeline)
  displayTimelineRef.current = displayTimeline

  // A thought or tool slot the mode hides can still be the one streaming at the
  // tail. Without a visible row the chat looks idle, so the list gets a light
  // activity line — but never while a permission / elicitation card is waiting
  // for the user, where the agent is blocked rather than working.
  const pendingPermission = useObservable(session.pendingPermission)
  const pendingElicitation = useObservable(session.pendingElicitation)
  const awaitingDecision = pendingPermission !== undefined || pendingElicitation !== undefined
  const timelineTail = timeline[timeline.length - 1]
  const hiddenActivity = useMemo(
    () => getHiddenActivity(filteredTimeline, timelineTail, mode, isRunning && !awaitingDecision),
    [filteredTimeline, timelineTail, mode, isRunning, awaitingDecision],
  )

  // Render-phase hookup (like timelineRef above) so the sticky first-user bar —
  // mounted before this component's effects — resolves collapse from the same
  // override store that drives in-list slots.
  collapseBridge.resolve = (key) => {
    const item = findByStickyKey(timelineRef.current, key)
    return item ? resolveCollapsed(key, item, collapseRef.current) : false
  }

  const hasTimelineContent = hasRenderableTimelineContent(timeline)

  // Feed the previously measured row heights back into a freshly mounted
  // virtualizer (A). Without this the remounted instance falls back to
  // estimateRow for every row, so its total size — and therefore the scrollbar
  // and the meaning of any restored scrollTop — disagrees with what the user
  // last saw. Sizes are keyed by slotKey, so they re-attach to the right rows
  // even if streaming appended new items while this session was unmounted; the
  // start/end/index/lane fields are placeholders the virtualizer recomputes
  // immediately (it only reads key + size from this seed).
  const initialMeasurementsCache = useMemo<VirtualItem[]>(
    () =>
      (saved?.measurements ?? []).map((m) => ({
        index: 0,
        start: 0,
        size: m.size,
        end: m.size,
        key: m.key,
        lane: 0,
      })),
    // saved is read once at mount; recomputing on later renders would be wrong.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  // Track which rows have actually been mounted+measured (vs. still carrying an
  // estimateRow guess). `virtualizer.measurementsCache` mixes both — every row
  // up to `count` is in it, but off-screen rows hold the coarse estimate. Saving
  // that blend would persist estimates as if they were truth, so the next mount
  // locks them into itemSizeCache and the coordinate system drifts a little each
  // time (the "switch back twice → snaps to the top" bug). Seed from the saved
  // keys: those were real measurements last time.
  const measuredKeysRef = useRef<Set<string>>(
    new Set((saved?.measurements ?? []).map((m) => m.key)),
  )

  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: virtualize ? displayTimeline.length : 0,
    getScrollElement: () => containerRef.current,
    initialMeasurementsCache,
    initialOffset: saved && !saved.stuck ? saved.scrollTop : 0,
    // Stable, content-derived estimate. It must NOT vary as other rows get
    // measured: a moving estimate shifts every not-yet-measured row's offset on
    // each measurement, so a streaming tail would make the whole list — and any
    // position you've scrolled to — jitter. Same item → same height here; the
    // virtualizer overrides each row with its real measured size once mounted.
    estimateSize: (i) => {
      const item = displayTimeline[i]
      return estimateRow(item, item ? resolveCollapsed(slotKey(item), item, collapse) : false)
    },
    // Stable per-row identity so measured heights are cached by slot key, not by
    // index — appending / re-slicing the tail during streaming no longer shifts
    // every cached measurement onto the wrong row.
    getItemKey: (i) => {
      const item = displayTimeline[i]
      return item ? slotKey(item) : i
    },
    overscan: 8,
  })
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)
  virtualizerRef.current = virtualizer

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustTimelineScrollOnSizeChange
    return () => {
      if (
        virtualizer.shouldAdjustScrollPositionOnItemSizeChange ===
        shouldAdjustTimelineScrollOnSizeChange
      ) {
        virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
      }
    }
  }, [virtualizer])

  // measureElement, but also remember the row's slotKey as genuinely measured so
  // persist() can tell real heights from estimates. The virtualizer reads the
  // index off data-index; we read data-slot-key (set on the same node) to record
  // the key, then delegate.
  const measureElement = useCallback((node: Element | null) => {
    if (node) {
      const key = node.getAttribute('data-slot-key')
      if (key) measuredKeysRef.current.add(key)
    }
    virtualizerRef.current?.measureElement(node)
  }, [])

  const persist = useCallback(() => {
    const el = containerRef.current
    // Final flush on unmount: by the time React runs this cleanup it has already
    // torn the scroll container out of the tree — the host ref reads null (and a
    // detached node would report scrollTop 0). Either way reading the live DOM
    // here would clobber the position handleScroll already saved. Only trust the
    // DOM while the container is still connected; otherwise keep the saved value.
    //
    // Also read the pre-attach local-id entry when the durable key has none: a
    // fresh session can be scrolled before attach, and the durable key only
    // exists from then on.
    const prev =
      AcpChatViewStateCache.load(viewKey) ??
      (viewKey !== session.id ? AcpChatViewStateCache.load(session.id) : undefined)
    // Never synthesize a "top, stuck" snapshot for an unknown session: an
    // unmount after hydration could otherwise write {scrollTop: 0, stuck: true}
    // over the persisted row this feature exists to keep.
    if (!(el?.isConnected ?? false) && prev === undefined) return
    // While a restore is still converging (its RAF window hasn't ended), the live
    // scrollTop/anchor are mid-flight — not where the user left the view. A quick
    // switch-back-and-away unmounts during this window; capturing now would write
    // the half-restored position back over the correct saved one, and the next
    // restore lands on it → the view creeps to the top across repeated switches.
    // Keep the saved position untouched in that case (collapse/focus still update).
    const restoring = restoringRef.current
    const connected = el?.isConnected ?? false
    const canReadDom = connected && !restoring
    const scrollTop = canReadDom && el ? el.scrollTop : (prev?.scrollTop ?? 0)
    // Anchor (B): the slot at the top of the viewport + the offset into it. On
    // restore we re-resolve the slot's offset in the *current* coordinate system,
    // so a position survives the estimate→measured height shift that a raw
    // scrollTop cannot. Only computable while connected and virtualizing; keep
    // the previous anchor otherwise so an unmount flush never wipes it.
    const vz = virtualizerRef.current
    let anchor: AcpChatAnchor | undefined =
      canReadDom && el && virtualizeRef.current && vz ? captureAnchor(el) : prev?.anchor
    // Enrich a fresh capture with the wire id / display index. The slot key alone
    // is a per-AcpSession counter for messages (`m:12`) and can point at a
    // different row once resumed history replays; the user message's wire id
    // survives that.
    if (canReadDom && anchor !== undefined) {
      const captured = anchor
      const list = displayTimelineRef.current
      const index = list.findIndex((it) => slotKey(it) === captured.key)
      if (index >= 0) {
        const item = list[index]
        anchor = {
          ...captured,
          index,
          ...(item?.kind === 'message' && item.message.messageId !== undefined
            ? { wireId: item.message.messageId }
            : {}),
        }
      }
    }
    const stuck = canReadDom ? stickRef.current : (prev?.stuck ?? stickRef.current)
    // Measurements (A): the real per-row heights, captured before unmount and
    // replayed via initialMeasurementsCache. Persist ONLY rows that were actually
    // mounted+measured (measuredKeysRef) — measurementsCache also holds estimate
    // values for off-screen rows, and persisting those would poison the next
    // mount's itemSizeCache. Keep the previous snapshot if nothing real measured
    // yet (e.g. plain-list mode).
    const measured =
      vz && vz.measurementsCache && vz.measurementsCache.length > 0
        ? vz.measurementsCache
            .filter((m) => measuredKeysRef.current.has(String(m.key)))
            .map((m) => ({ key: String(m.key), size: m.size }))
        : []
    const measurements = measured.length > 0 ? measured : prev?.measurements
    const next: AcpChatViewState = {
      scrollTop,
      stuck,
      focusedKey: focusedKeyRef.current,
      collapse: {
        mode: collapseRef.current.mode,
        overrides: [...collapseRef.current.overrides],
        openSubagent: openSubagentRef.current,
      },
    }
    if (anchor) next.anchor = anchor
    if (measurements) next.measurements = measurements
    if (contentExpandedRef.current.size > 0) {
      next.contentExpandedKeys = [...contentExpandedRef.current]
    }
    AcpChatViewStateCache.save(viewKey, next)
  }, [session.id, viewKey])

  // Persist whenever the overrides change (Alt+F / chevron) or the open sub-agent
  // card moves (chevron on a card header).
  useEffect(() => {
    persist()
  }, [overrides, openSubagentKey, persist])

  // Persist whenever inner content-expansion changes (Expand/Collapse buttons).
  useEffect(() => {
    persist()
  }, [contentExpandedKeys, persist])

  const focusSourceRef = useRef<FocusSource>('auto')
  const selectFocusRef = useRef<(key: string | null, source: FocusSource) => void>(() => {})
  const follow = useTimelineViewportFollow({
    enabled: followSelectionOnScroll,
    paused: cardVim.active,
    containerRef,
    onFollow: (key) => {
      if (!displayKeysRef.current.has(key)) return
      if (focusedKeyRef.current === key) return
      selectFocusRef.current(key, 'viewport')
    },
  })
  // Single write point for focusedKey: explicit selections also lock the
  // viewport-follow gate until the next confirmed manual scroll.
  const selectFocus = useCallback(
    (key: string | null, source: FocusSource): void => {
      if (source === 'explicit') follow.lock()
      focusSourceRef.current = source
      setFocusedKey(key)
      focusedKeyRef.current = key
      persist()
    },
    [follow, persist],
  )
  selectFocusRef.current = selectFocus

  const handleScroll = () => {
    if (restoringRef.current) return
    const el = containerRef.current
    if (!el) return
    const scrollTop = el.scrollTop
    const previousTop = lastScrollTopRef.current
    lastScrollTopRef.current = scrollTop
    if (upwardIntentRef.current && previousTop !== null && scrollTop > previousTop + 0.5) {
      upwardIntentRef.current = false
    }
    const distance = el.scrollHeight - el.clientHeight - scrollTop
    const stick = !upwardIntentRef.current && distance <= STICK_THRESHOLD_PX
    stickRef.current = stick
    if (!stick) cancelBottomPin()
    persist()
    // Let the Outline view retrack the active slot as the viewport moves.
    activeSlotRef.current?.fire()
    // Card Vim's overlay is viewport-clipped: keep its cursor/labels pinned to
    // the card content while the timeline scrolls.
    cardVim.syncViewport()
    follow.handleScroll()
  }

  // A wheel-up is the user explicitly leaving the bottom: detach before the
  // browser applies the scroll and cancel any pending bottom-pin frame, so a
  // streaming chunk landing around the same frame cannot snap the view back.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onWheel = (event: WheelEvent): void => {
      if (!isVerticalScrollWheel(event)) return
      if (event.deltaY > 0) {
        upwardIntentRef.current = false
        return
      }
      if (el.scrollHeight <= el.clientHeight) return
      upwardIntentRef.current = true
      if (!stickRef.current) return
      stickRef.current = false
      cancelBottomPin()
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => el.removeEventListener('wheel', onWheel)
  }, [cancelBottomPin])

  const handleClick = (e: ReactMouseEvent) => {
    const key = slotKeyFromEvent(e.target)
    if (!key) return
    focusSlot(key)
  }

  // Set the focused slot and pull keyboard focus into the scroll container so
  // Alt+J/K — gated on the `acpChatFocused` contextKey, which the widget service
  // drives off focusin — fire without the user first clicking the input. focusin
  // bubbles up to the registered ChatBody container. preventScroll keeps the
  // click position put.
  const focusSlot = (key: string): void => {
    selectFocus(key, 'explicit')
    containerRef.current?.focus({ preventScroll: true })
  }

  const handleContextMenu = (e: ReactMouseEvent) => {
    // No Tree hosts the guard against Chromium's keyup supplement — swallow it
    // here, or the same ContextMenu keystroke re-anchors the menu onto the
    // focus holder instead of the focused slot.
    if (isKeyupContextMenuSupplement(e)) return
    // Read the selection *before* anything moves focus: focusing the scroll
    // container can drop the DOM selection the plain "Copy" item exists for.
    // Use the event's document, not the active workbench document: the pointer
    // can right-click an auxiliary window before focus has moved there.
    const hasSelection = !!e.currentTarget.ownerDocument.defaultView?.getSelection()?.toString()
    const key = slotKeyFromEvent(e.target)
    if (key) focusSlot(key)
    e.preventDefault()
    openChatContextMenu({
      x: e.clientX,
      y: e.clientY,
      hasSelection,
      targetElement: isHTMLElementLike(e.target) ? e.target : null,
      key: key ?? null,
      keyboard: isKeyboardContextMenu(e),
    })
  }

  // ContextMenu key / Shift+F10: synthesize the menu on the keyboard-focused
  // slot (bottom-left of its card). Falls back to the container top-left when
  // no slot is focused, the focused row is currently unmounted, or the focused
  // key lives outside the scroll container (sticky user / plan bar — the bar
  // sits right above, so the container corner is still adjacent). The synthetic
  // event bubbles into handleContextMenu above — the same path a right-click
  // takes — and its keyboard mark opens the menu with the first row highlighted.
  const handleKeyDown = (e: ReactKeyboardEvent) => {
    if (!isContextMenuKey(e) || e.repeat) return
    e.preventDefault()
    e.stopPropagation()
    const container = e.currentTarget as HTMLElement
    const key = focusedKeyRef.current
    const row =
      key !== null
        ? (findRowElement(container, 'data-timeline-key', key) ??
          findRowElement(container, 'data-sticky-key', key))
        : null
    dispatchKeyboardContextMenu(row ?? container, row !== null)
  }

  // Pin to the very bottom. A single `scrollTop = scrollHeight` lands short in
  // virtual mode: the tail rows are still estimate-sized when we jump, then
  // mount and measure taller on a later frame, growing scrollHeight past where
  // we landed — the cause of "Alt+E needs several presses to reach the end".
  // Re-pin across frames until scrollHeight stops growing. Always assigning
  // scrollTop = scrollHeight (never scrollToIndex) keeps the motion monotonic —
  // it only ever moves toward the bottom, so it never overshoots and flickers.
  // The stop() of whichever hand-driven scroll loop currently owns scrollTop
  // (bottom-pin on remount / anchor restore / outline jump). They all fight the
  // estimate→measured shift by setting scrollTop each frame, so only one may run
  // at a time — a new loop calls this first to tear the previous one down.
  const activeScrollStopRef = useRef<(() => void) | undefined>(undefined)
  const scrollToBottomStable = useCallback(
    (origin: 'auto' | 'user' = 'auto') => {
      const el = containerRef.current
      if (!el) return
      cancelBottomPin()
      let tries = 0
      let lastHeight = -1
      const step = (): void => {
        bottomRafRef.current = undefined
        if (!el.isConnected || !stickRef.current) return
        const before = el.scrollTop
        el.scrollTop = el.scrollHeight
        if (el.scrollTop !== before) {
          if (origin === 'user') follow.noteUserScrollCommand()
          else follow.noteProgrammaticScroll()
        }
        if (el.scrollHeight !== lastHeight && tries++ < 10) {
          lastHeight = el.scrollHeight
          bottomRafRef.current = requestOwnerFrame(el, step)
        }
      }
      step()
    },
    [cancelBottomPin, follow],
  )

  // Stop any in-flight auto-pin / convergence scroll as soon as hint mode opens,
  // before the next frame can move scrollTop and dismiss the labels.
  useLayoutEffect(() => {
    if (!linkHints.active) return
    cancelBottomPin()
    activeScrollStopRef.current?.()
  }, [cancelBottomPin, linkHints.active])

  // A narrower column reflows every wrapped line, so the content grows without
  // any new content arriving. Chasing the bottom here would yank the reader —
  // and in virtual mode the taller rows are measured across several observer
  // cycles, so skipping a single callback is not enough: drop the stick so no
  // later growth callback pins either. The next real user scroll to the bottom
  // re-arms it through handleScroll.
  const dropStickForLayoutReflow = useCallback(() => {
    cancelBottomPin()
    if (pinningRef.current) activeScrollStopRef.current?.()
    if (restoringRef.current || !stickRef.current) return
    stickRef.current = false
    // The unmount flush falls back to the saved `stuck` when the node is already
    // detached, so a tab switch right after the reflow would restore bottom-pinned.
    persist()
  }, [cancelBottomPin, persist])

  // Drive scrollTop by hand across a short RAF window, re-running `applyOnce` every
  // frame until it converges or the user scrolls. This is the shared engine behind
  // two callers that both fight the estimate→measured coordinate shift: the restore
  // effect (align a saved anchor) and handleStickyJump (reveal an outline target).
  // As rows above the target measure their real height the target drifts, and each
  // frame `applyOnce` pulls it back onto the exact spot. While it runs we suppress
  // the virtualizer's own size-change correction (it independently nudges the offset
  // and the two would creep against each other) and set restoringRef so handleScroll
  // / the ResizeObserver treat the mid-flight position as not-yet-settled. Any real
  // user scroll input aborts immediately and lets the new position stand.
  const runScrollConvergence = useCallback(
    (
      applyOnce: () => void,
      options?: {
        /**
         * Keep the convergence window alive while this returns true. The restore
         * loop uses it to ride out a history replay (`session/load`), which can
         * stream rows for far longer than the default 600ms window; the caller
         * still gets a 600ms settle tail once it turns false.
         */
        keepAlive?: () => boolean
        /** Hard cap so a wedged replay cannot keep the loop alive forever. */
        maxDurationMs?: number
      },
    ) => {
      const el = containerRef.current
      if (!el) return
      activeScrollStopRef.current?.()
      restoringRef.current = true
      const vz0 = virtualizerRef.current
      if (vz0) vz0.shouldAdjustScrollPositionOnItemSizeChange = () => false

      follow.noteProgrammaticScroll()
      applyOnce()

      let rafId: OwnerFrame | undefined
      const startedAt = performance.now()
      const maxDurationMs = options?.maxDurationMs ?? Number.POSITIVE_INFINITY
      // Sliding deadline: keepAlive() pushes it out every frame; once the caller
      // stops asking, the remaining 600ms is the settle window.
      let deadline = startedAt + 600
      const stop = (): void => {
        if (!restoringRef.current) return
        restoringRef.current = false
        if (activeScrollStopRef.current === stop) activeScrollStopRef.current = undefined
        const vz = virtualizerRef.current
        if (vz) {
          vz.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustTimelineScrollOnSizeChange
        }
        cancelOwnerFrame(rafId)
        el.removeEventListener('wheel', stop)
        el.removeEventListener('pointerdown', stop)
        el.removeEventListener('keydown', stop)
      }
      const tick = (): void => {
        rafId = undefined
        if (!restoringRef.current) return
        if (!el.isConnected) {
          stop()
          return
        }
        const now = performance.now()
        if (options?.keepAlive?.() === true) deadline = now + 600
        if (now >= deadline || now - startedAt >= maxDurationMs) {
          stop()
          return
        }
        follow.noteProgrammaticScroll()
        applyOnce()
        rafId = requestOwnerFrame(el, tick)
      }
      rafId = requestOwnerFrame(el, tick)
      el.addEventListener('wheel', stop, { passive: true })
      el.addEventListener('pointerdown', stop)
      el.addEventListener('keydown', stop)
      activeScrollStopRef.current = stop
      return stop
    },
    [follow],
  )

  // Restore a non-stuck scroll position saved before this session was unmounted
  // (tab switch / session switch). Two things make a raw scrollTop unreliable in
  // virtual mode: content grows asynchronously (Monaco colorizes, images decode),
  // and — the dominant effect — the rows ABOVE the anchor are mostly unmeasured
  // after a remount, so the virtualizer places them with estimateRow. Those
  // estimates run systematically short, so getOffsetForIndex(anchor) returns a
  // too-small start and the position creeps toward the top, collapsing to 0 after
  // a couple of round trips.
  //
  // The fix anchors against the real DOM rect, which is independent of the
  // estimate coordinate system: bring the anchored row into the DOM via the
  // (approximate) estimated offset, then read its actual position and align it so
  // its top sits `offset` px above the viewport top. A RAF loop re-aligns every
  // frame for a short window — as rows above measure (estimate → real) the row
  // drifts down and the next frame pulls it back, converging on the exact spot.
  // Plain-list mode (below the threshold) has no virtualizer to anchor against and
  // uses the raw scrollTop, reliable there since the full <ol> never re-estimates.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    // Stuck (pinned to bottom) on remount: the bottom-pin effect is keyed on
    // timeline length / tail signature, which are unchanged across a tab switch,
    // so it does not re-fire. With `.timelineVirtual { flex: none }` the spacer
    // honours its full getTotalSize() height, so the initialOffset of 0 leaves the
    // view at the top instead of (previously) a collapsed-short container that
    // happened to sit near the end. A single re-pin is not enough either: in
    // virtual mode rows mount/unmount as we jump, re-measure, and shift the total
    // by up to ~1000px for several frames, and the virtualizer's own size-change
    // adjustment can pull the offset back up. Pin to the bottom every frame for a
    // short window so the view rides the total to its settled value, aborting on
    // the first real user scroll input.
    if (!saved || saved.stuck) {
      activeScrollStopRef.current?.()
      pinningRef.current = true
      stickRef.current = true
      const vz0 = virtualizerRef.current
      if (vz0) vz0.shouldAdjustScrollPositionOnItemSizeChange = () => false
      let rafId: OwnerFrame | undefined
      let lastPinnedTop = -1
      const startedAt = performance.now()
      const stop = (): void => {
        if (!pinningRef.current) return
        pinningRef.current = false
        if (activeScrollStopRef.current === stop) activeScrollStopRef.current = undefined
        const vz = virtualizerRef.current
        if (vz) {
          vz.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustTimelineScrollOnSizeChange
        }
        cancelOwnerFrame(rafId)
        el.removeEventListener('wheel', stop)
        el.removeEventListener('pointerdown', stop)
        el.removeEventListener('keydown', stop)
      }
      const tick = (): void => {
        rafId = undefined
        if (!pinningRef.current) return
        // Distinguish the two reasons scrollTop sits below the bottom:
        //  - content grew (rows mounted/measured): the browser keeps scrollTop where
        //    we pinned it last frame while scrollHeight rose → keep pinning.
        //  - an outside scroll (user wheel / programmatic set) pulled scrollTop UP
        //    from where we pinned it → stop and let the new position stand.
        if (lastPinnedTop >= 0 && el.scrollTop < lastPinnedTop - 4) {
          stop()
          return
        }
        follow.noteProgrammaticScroll()
        el.scrollTop = el.scrollHeight
        lastPinnedTop = el.scrollTop
        if (performance.now() - startedAt < 600) rafId = requestOwnerFrame(el, tick)
        else stop()
      }
      follow.noteProgrammaticScroll()
      el.scrollTop = el.scrollHeight
      lastPinnedTop = el.scrollTop
      rafId = requestOwnerFrame(el, tick)
      el.addEventListener('wheel', stop, { passive: true })
      el.addEventListener('pointerdown', stop)
      el.addEventListener('keydown', stop)
      activeScrollStopRef.current = stop
      return stop
    }

    const anchor = saved.anchor

    const applyOnce = (): void => {
      const vz = virtualizerRef.current
      if (anchor && virtualizeRef.current && vz) {
        const list = displayTimelineRef.current
        // Resolve the anchored row in the CURRENT timeline first. Message slot
        // keys restart per AcpSession, so after a resume + replay `m:12` may name
        // a different row; for user messages the wire id (messageId) is the
        // durable identity. Tool-call / compaction keys are already durable, and
        // agent messages have no wire id — best-effort via key/index for those.
        let index = -1
        let key: string | undefined
        if (anchor.wireId !== undefined) {
          index = list.findIndex(
            (it) => it.kind === 'message' && it.message.messageId === anchor.wireId,
          )
          if (index >= 0) {
            const item = list[index]
            if (item) key = slotKey(item)
          }
        } else {
          index = list.findIndex((it) => slotKey(it) === anchor.key)
          if (index >= 0) key = anchor.key
        }
        // Authoritative path: the anchored row is in the DOM — align by its real
        // rect, immune to estimated heights above it.
        const node =
          key === undefined
            ? null
            : el.querySelector<HTMLElement>(`[data-slot-key="${cssEscape(key)}"]`)
        if (node) {
          const relTop = node.getBoundingClientRect().top - el.getBoundingClientRect().top
          const max = Math.max(0, el.scrollHeight - el.clientHeight)
          const next = Math.max(0, Math.min(el.scrollTop + relTop + anchor.offset, max))
          if (Math.abs(el.scrollTop - next) > 0.5) el.scrollTop = next
          return
        }
        // Not mounted yet: ask the virtualizer to scroll the row's index into view
        // (recomputes its range and mounts the row), so a later frame can take the
        // DOM path above. scrollToIndex is reliable here where a hand-set scrollTop
        // against the estimate coordinate system is not.
        if (index >= 0) {
          vz.scrollToIndex(index, { align: 'start' })
          return
        }
        // Neither the wire id nor the slot key resolves (the message left the
        // replay, or this anchor predates wire ids): fall back to the captured
        // display index, then to the raw pixel offset.
        if (anchor.index !== undefined && anchor.index < list.length) {
          vz.scrollToIndex(Math.max(0, anchor.index), { align: 'start' })
          return
        }
      }
      if (el.scrollTop !== saved.scrollTop) el.scrollTop = saved.scrollTop
    }

    // A resumed session mounts this chat mid-replay (the first replayed row
    // replaces the spinner), and `session/load` can stream for far longer than
    // the default 600ms window. Keep re-aligning while the replay flag is set so
    // an anchored row that only appears later still gets its exact landing; the
    // hard cap bounds a wedged replay. Any real user scroll input still aborts.
    return runScrollConvergence(applyOnce, {
      keepAlive: () => session.isReplayingHistory.get(),
      maxDurationMs: 5 * 60_000,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Persist on unmount as a final flush; session.id is stable for this instance
  // because ChatBody keys ChatScroll by it.
  useEffect(() => {
    return () => {
      cancelBottomPin()
      persist()
    }
  }, [cancelBottomPin, persist])

  // Re-pin on slot count AND on the tail's content size so streaming chunks
  // that grow within an existing slot (i.e. text appended to the last agent
  // message) still scroll into view. `status` is a dependency too: the
  // ForkTipFooter mounts on whichever status flip settles the turn (running →
  // idle, or errored → the idle reaper's 'closed' + dormant seal) OUTSIDE the
  // observed timeline element, so neither the content-growth observer nor the
  // tail signature (already settled by the last chunk) sees the ~30px it adds —
  // without this the footer sits half below the fold at turn end. The activity
  // line is likewise a sibling of the observed timeline element.
  useEffect(() => {
    if (restoringRef.current) return
    if (linkHints.active) return
    if (!stickRef.current) return
    scrollToBottomStable()
  }, [
    displayTimeline.length,
    tailSignature,
    hiddenActivity,
    status,
    scrollToBottomStable,
    linkHints.active,
  ])

  // Re-pin when chatBody clientHeight shrinks (e.g. PermissionCard /
  // ElicitationCard appears, or the PromptInput textarea grows via
  // field-sizing:content). The
  // timeline-length effect above only fires on new messages; it cannot see the
  // chatBody losing height to sibling flex items. Without this, the last messages
  // scroll out of view behind the newly-tall siblings whenever stuck === true.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let prevHeight = el.clientHeight
    // Border box, not clientWidth/content-box: the scrollbar appearing shrinks the
    // content box by ~8px and must NOT read as a layout reflow (that would stop
    // the follow as soon as the chat first becomes scrollable).
    let prevWidth = el.getBoundingClientRect().width
    const ResizeObserverCtor = getOwnerResizeObserver(el)
    const observer = ResizeObserverCtor
      ? new ResizeObserverCtor(() => {
          const width = el.getBoundingClientRect().width
          const widthShrank = width < prevWidth - LAYOUT_WIDTH_EPSILON_PX
          prevWidth = width
          const h = el.clientHeight
          if (widthShrank) {
            prevHeight = h
            if (!linkHintsActiveRef.current) dropStickForLayoutReflow()
            return
          }
          if (h < prevHeight && stickRef.current && !linkHintsActiveRef.current) {
            scrollToBottomStable()
          }
          prevHeight = h
        })
      : null
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [scrollToBottomStable, dropStickForLayoutReflow])

  // Re-pin when the scroll CONTENT grows asynchronously without a corresponding
  // timeline mutation — the tailContentSignature effect above only catches growth
  // it can predict from the model (text/diff length), but a card can grow after
  // the fact when its body settles: an image / resource decodes, Monaco colorizes,
  // an inline diff streams in, a sub-agent card expands. Those leave the model —
  // and the signature — unchanged, so the last card would sit half below the fold
  // until the next slot bumps timeline.length. Observing the content element's box
  // catches all of them regardless of which field grew (the class of bug the Edit
  // card's diff first surfaced). Re-bound when the content element is replaced
  // (virtualization toggle) or first appears.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const content = container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')
    if (!content) return
    let prevHeight = content.getBoundingClientRect().height
    // Read the SCROLL CONTAINER's border-box width: the content element's own
    // width shrinks when the scrollbar appears, which must not count as reflow.
    let prevWidth = container.getBoundingClientRect().width
    const ResizeObserverCtor = getOwnerResizeObserver(content)
    const observer = ResizeObserverCtor
      ? new ResizeObserverCtor(() => {
          // A narrowing column reflows every wrapped line taller — layout, not
          // content. The first callback often still sees the old height (virtual
          // rows are re-measured across later cycles), hence the width check here
          // rather than inferring reflow from the height delta.
          const width = container.getBoundingClientRect().width
          const widthShrank = width < prevWidth - LAYOUT_WIDTH_EPSILON_PX
          prevWidth = width
          const h = content.getBoundingClientRect().height
          if (widthShrank) {
            // Re-base so the deferred measurement growth compares against the
            // post-reflow height, then stop following the bottom.
            prevHeight = h
            if (!linkHintsActiveRef.current) dropStickForLayoutReflow()
            return
          }
          // Only chase growth, and only while pinned — a shrink or an out-of-view
          // change must not yank a user who has scrolled up. restoringRef guards the
          // restore window, which drives scrollTop by hand.
          if (
            h > prevHeight &&
            stickRef.current &&
            !restoringRef.current &&
            !linkHintsActiveRef.current
          ) {
            scrollToBottomStable()
          }
          prevHeight = h
        })
      : null
    observer?.observe(content)
    return () => observer?.disconnect()
  }, [virtualize, hasTimelineContent, scrollToBottomStable, dropStickForLayoutReflow])

  // Writes a per-item collapse override. Idempotent on purpose: the keyboard's
  // Alt+H/L already know the state they want, so they never read the resolved
  // value back — a lagging collapse ref can't flip them the wrong way.
  const applyCollapse = useCallback((key: string, collapsed: boolean) => {
    setOverrides((prev) => {
      const next = new Map(prev)
      next.set(key, collapsed)
      return next
    })
  }, [])

  // Deterministic fold write for one card — the shared path behind Alt+H/L and
  // the context menu's "Collapse Card" rows, both of which know the state they
  // want instead of flipping. A top-level sub-agent card's fold state *is* the
  // single-slot designation, not an override: opening one closes whichever card
  // held it before, and an override written for it would be ignored on read.
  const setCardCollapsed = useCallback(
    (key: string, collapsed: boolean) => {
      const item = findByStickyKey(timelineRef.current, key)
      if (item === undefined) return
      if (isSubagentSlot(key, item)) {
        setOpenSubagentKey((prev) => (collapsed ? (prev === key ? null : prev) : key))
        return
      }
      applyCollapse(key, collapsed)
    },
    [applyCollapse],
  )

  // Stable across renders (reads refs only) so passing it to the memoized
  // TimelineSlot does not bust memo. Toggles the fold state of one card.
  const handleToggleCollapse = useCallback(
    (key: string) => {
      // The pinned plan bar owns its collapse state (it has no timeline item
      // for the override store to key on) — route through its bridge.
      if (key === PLAN_SLOT_KEY) {
        planBridge.toggle()
        return
      }
      const item = findByStickyKey(timelineRef.current, key)
      if (!item) return
      setCardCollapsed(key, !resolveCollapsed(key, item, collapseRef.current))
    },
    [planBridge, setCardCollapsed],
  )

  // Jump to a (possibly nested) card's top — from its pinned sticky header or from
  // an Outline row click. In virtual mode the target row may be unmounted and its
  // position is only an estimate until it (and the rows above it) measure their real
  // height, so a single scrollToIndex lands off by the estimate error and needs a
  // second click to settle. Run the shared convergence loop instead: each frame
  // aligns by the target's real DOM rect once it mounts, pulling it onto the exact
  // top as the estimate→measured shift resolves — accurate on the first click.
  const handleStickyJump = useCallback(
    (key: string) => {
      const container = containerRef.current
      if (!container) return
      // A user-driven jump: drop bottom-stick so the scroll lands (and stays) where
      // we put it. runScrollConvergence tears down any in-flight restore/pin loop.
      stickRef.current = false
      // Fall back to the top-level card for the virtualizer (it only indexes
      // top-level rows); the DOM alignment below still targets the full nested key.
      const topKey = key.split('/')[0] ?? key
      const applyOnce = (): void => {
        const node = container.querySelector<HTMLElement>(`[data-sticky-key="${cssEscape(key)}"]`)
        if (node) {
          const relTop = node.getBoundingClientRect().top - container.getBoundingClientRect().top
          // Land the card a little BELOW the viewport top rather than flush against
          // it. Sticky scroll pins any card whose top has reached scrollTop
          // (top <= scrollTop < bottom), so a flush landing pins the target onto
          // itself — the real card (and its bookmark badge) then hides behind the
          // sticky header overlay. Offsetting down by one header height keeps the
          // target unpinned and its top visible just under any ancestor headers.
          const offset = stickyRevealOffset(node)
          const max = Math.max(0, container.scrollHeight - container.clientHeight)
          const next = Math.max(0, Math.min(container.scrollTop + relTop - offset, max))
          if (Math.abs(container.scrollTop - next) > 0.5) container.scrollTop = next
          return
        }
        // Not mounted yet: bring the top-level row into the DOM via the virtualizer
        // so a later frame can take the rect-aligned path above.
        const idx = displayTimelineRef.current.findIndex((it) => slotKey(it) === topKey)
        if (idx >= 0) virtualizerRef.current?.scrollToIndex(idx, { align: 'start' })
      }
      runScrollConvergence(applyOnce)
    },
    [runScrollConvergence],
  )

  // Expose this timeline to the Outline view (full-screen session editor only):
  // it reads `timeline` to build the symbol tree and calls back to scroll/focus.
  // Mirrors MarkdownPreviewRegistry — OutlineService reaches a non-Monaco host
  // through a controller handle rather than injecting an ACP service. Filtering
  // here as well keeps rows the mode hides out of the tree: they have no DOM,
  // so clicking one could not reveal it.
  const outlineTimeline = useMemo(
    () =>
      derived((reader) =>
        selectTimelineForOutline(session.timeline.read(reader), session.collapseMode.read(reader)),
      ),
    [session],
  )
  useEffect(() => {
    const activeEmitter = (activeSlotRef.current ??= new Emitter<void>())
    const controller: IAcpSessionOutlineController = {
      timeline: outlineTimeline,
      // Clicking an outline row selects the matching session item (so its
      // highlight and the outline's stay in lockstep), then scrolls it in. A
      // folded card does not mount its body, so a nested target has no DOM to land
      // on — unfold its blocking ancestors first (the outline equivalent of
      // clicking a symbol inside a folded region in a code editor).
      scrollToKey: (key) => {
        // A bookmark can point at a slot the display mode now hides (no DOM to
        // land on). Stay a no-op instead of writing a dangling focus and
        // dropping bottom-stick for a jump that cannot happen.
        const top = key.split('/')[0] ?? key
        if (!displayKeysRef.current.has(top)) return
        if (isStickyKeyHiddenByDisplayMode(timelineRef.current, key, collapseRef.current.mode)) {
          return
        }
        const folded = foldedAncestorKeys(timelineRef.current, key, collapseRef.current)
        if (folded.length > 0) {
          // A folded sub-agent card on the chain opens by designation (an
          // override would be ignored) — which folds the previously open card,
          // exactly as clicking its header would.
          const subagent = folded.find((ancestor) => {
            const item = findByStickyKey(timelineRef.current, ancestor)
            return item !== undefined && isSubagentSlot(ancestor, item)
          })
          if (subagent !== undefined) setOpenSubagentKey(subagent)
          const rest = subagent === undefined ? folded : folded.filter((k) => k !== subagent)
          if (rest.length > 0) {
            setOverrides((prev) => {
              const next = new Map(prev)
              for (const ancestor of rest) next.set(ancestor, false)
              return next
            })
          }
        }
        selectFocus(key, 'explicit')
        handleStickyJump(key)
      },
      // The keyboard-selected slot is the active one; fall back to the slot at the
      // top of the viewport when nothing is selected (VSCode follow-cursor style).
      getActiveKey: () => {
        if (focusedKeyRef.current !== null) return focusedKeyRef.current
        const el = containerRef.current
        return el ? captureAnchor(el)?.key : undefined
      },
      focus: () => containerRef.current?.focus({ preventScroll: true }),
      isVisible: () => {
        const container = containerRef.current
        if (container === null) return false
        const slot = container.closest('[data-editor-slot]')
        if (slot === null) return true
        return slot.getAttribute('data-slot-visible') !== 'false' && !slot.hasAttribute('hidden')
      },
      onDidChangeActive: activeEmitter.event,
    }
    AcpSessionOutlineRegistry.register(session.id, controller)
    return () => AcpSessionOutlineRegistry.unregister(session.id, controller)
  }, [session.id, outlineTimeline, handleStickyJump, selectFocus])

  // Retrack the outline's active symbol when the keyboard selection moves
  // (Alt+Up/Down/Home/End), the other half of getActiveKey's signal. Also push
  // the key through the bridge so the sticky first-user bar tracks focus.
  useEffect(() => {
    focusBridge.key = focusedKey
    focusBridge.emitter.fire()
    activeSlotRef.current?.fire()
    const source = focusSourceRef.current
    if (source !== 'viewport') {
      selectionSyncEmitter.fire({
        sessionId: session.id,
        key: focusedKey,
        source: source === 'explicit' ? 'explicit' : 'auto',
      })
    }
  }, [focusedKey, focusBridge, session.id])

  // Another mounted surface of the same session moved its selection (widget
  // command routed to it, click, …) — mirror it so this surface's highlight and
  // its outline controller stay on the same slot. Explicit syncs lock this
  // surface's viewport-follow gate too; viewport-follow selections never get here.
  useEffect(() => {
    const sub = selectionSyncEmitter.event(({ sessionId, key, source }) => {
      if (sessionId !== session.id) return
      if (focusedKeyRef.current === key) {
        if (source === 'explicit') follow.lock()
        return
      }
      selectFocus(key, source === 'explicit' ? 'explicit' : 'auto')
    })
    return () => sub.dispose()
  }, [session.id, selectFocus, follow])

  // Notify out-of-list slots (the sticky first-user bar) when any collapse state
  // changes — per-item override (Alt+F / chevron) or a mode cycle (Ctrl+Alt+F).
  useEffect(() => {
    collapseBridge.emitter.fire()
  }, [collapse, collapseBridge])

  // Display/fold convergence: when a mode change or a new turn hides the slot
  // holding keyboard focus — or a card folds while focus sits inside it, or
  // another surface of the same session syncs a slot this surface hides — pull
  // the focus to the nearest still-visible key instead of leaving it on a slot
  // with no DOM. The plan bar lives outside the timeline and is always visible.
  useEffect(() => {
    const key = focusedKeyRef.current
    if (key === null || key === PLAN_SLOT_KEY) return
    const visible = convergeDisplayFocusKey(
      timelineRef.current,
      filteredTimeline,
      displayKeys,
      key,
      collapse,
    )
    if (visible !== key) selectFocus(visible, 'auto')
  }, [collapse, displayKeys, filteredTimeline, focusedKey, selectFocus])

  // Ctrl+Alt+I from the prompt input lands here while the timeline is pinned to
  // the bottom — where the newest reply starts above the viewport. Align that
  // row's top just below the sticky header (the same landing as a jump) so the
  // answer is read from its first line. The resulting scroll event updates
  // stick/persist, so no explicit state write is needed.
  const revealLastItemStart = useCallback(
    (el: HTMLDivElement) => {
      const list = displayTimelineRef.current
      let index = -1
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i]
        if (
          item !== undefined &&
          (item.kind !== 'message' || isMessageRendered(item.message, false))
        ) {
          index = i
          break
        }
      }
      const item = index === -1 ? undefined : list[index]
      if (item === undefined) return
      const node = el.querySelector<HTMLElement>(`[data-sticky-key="${cssEscape(slotKey(item))}"]`)
      if (node) {
        const relTop = node.getBoundingClientRect().top - el.getBoundingClientRect().top
        const max = Math.max(0, el.scrollHeight - el.clientHeight)
        follow.noteProgrammaticScroll()
        el.scrollTop = Math.max(0, Math.min(el.scrollTop + relTop - stickyRevealOffset(node), max))
        return
      }
      // Not mounted yet (unreachable while pinned to the bottom, since the newest
      // row is on screen) — fall back to the virtualizer's own alignment.
      follow.noteProgrammaticScroll()
      virtualizerRef.current?.scrollToIndex(index, { align: 'start' })
    },
    [follow],
  )

  // The timeline's keyboard surface: the tabIndex={-1} scroll container Alt+J/K
  // drive and message cards are selected on. Keyboard navigation, the read-only
  // Alt+T fallback and the cross-tab focus restore all funnel through here.
  // popoverHide dismisses any prompt suggestion popup left open (it ignores
  // blur), so the stale acpPromptPopupVisible key can't keep capturing
  // arrows/Enter — a no-op when no popup is open.
  const focusTimeline = useCallback(
    (options?: AcpFocusTimelineOptions): boolean => {
      const el = containerRef.current
      if (!el) return false
      el.focus({ preventScroll: true })
      handleRef.current.popoverHide()
      if (options?.revealLastItem === true && stickRef.current) {
        activeScrollStopRef.current?.()
        revealLastItemStart(el)
      }
      return true
    },
    [handleRef, revealLastItemStart],
  )

  useEffect(() => {
    const handle = handleRef.current
    // Shared tail of every focus move: set the key, reveal it, persist. Prefers
    // the live DOM node (also covers sub-agent items inside their parent's
    // virtual row); falls back to the virtualizer for unmounted top-level rows
    // in virtual mode, which indexes displayTimeline by top-level segment.
    const focusAndReveal = (key: string): void => {
      selectFocus(key, 'explicit')
      focusTimeline()
      const container = containerRef.current
      const el = container?.querySelector<HTMLElement>(
        `[data-timeline-key="${cssEscape(key)}"], [data-sticky-key="${cssEscape(key)}"]`,
      )
      follow.noteProgrammaticScroll()
      if (el) {
        el.scrollIntoView({ block: 'nearest' })
      } else {
        const topSegment = key.split('/')[0] ?? key
        const displayIndex = displayTimelineRef.current.findIndex(
          (it) => slotKey(it) === topSegment,
        )
        if (displayIndex !== -1) {
          virtualizerRef.current?.scrollToIndex(displayIndex, { align: 'center' })
        }
      }
      persist()
    }
    handle.move = (direction) => {
      // A user-driven move owns scrollTop from here on: tear down an in-flight
      // restore/pin loop (it can now stay alive through a long replay), or its
      // next frame would drag the view back to the saved position.
      activeScrollStopRef.current?.()
      // Navigate the filtered top-level timeline, not displayTimeline: the first
      // user message is sliced out of displayTimeline because the sticky bar
      // above the scroll container renders it — but it must stay keyboard-
      // reachable — and slots the current display mode hides must not be stops.
      const full = timelineRef.current
      const list = filteredTimelineRef.current
      const collapse = collapseRef.current
      const current = focusedKeyRef.current
      // Visible-row navigation, the same shape as the Explorer tree: a step off
      // an expanded card lands on its first child, and a step past its last child
      // continues at the next top-level item. A focus hidden by a fold or by the
      // display mode converges to its nearest visible neighbour first; a key with
      // no row left at all restarts the walk — `next` from the top, `prev` from
      // the newest row. The Explorer sends both to index 0; a chat's tail is the
      // useful end here. The pinned plan bar renders outside the scroll container
      // too, so it joins the sequence right after the first user message — the
      // visual stacking order of the bars above the container.
      const firstUser = list.find(isUserAuthoredTurn)
      const rows = collectTimelineRows(
        list,
        collapse,
        planKeyRef.current === null
          ? undefined
          : {
              key: PLAN_SLOT_KEY,
              afterKey: firstUser === undefined ? null : itemSlotKey(firstUser),
            },
      )
      if (rows.length === 0) return
      const visible =
        current === null
          ? null
          : current === PLAN_SLOT_KEY
            ? PLAN_SLOT_KEY
            : convergeDisplayFocusKey(full, list, displayKeysRef.current, current, collapse)
      const anchor = visible === null ? -1 : rows.findIndex((row) => row.key === visible)
      // Walk from a position to the first row the user can actually see: the
      // anchor may be a card that stopped drawing (a message that settled empty
      // while focused), which must not turn a step into a jump to the far end.
      const renderedFrom = (start: number, delta: 1 | -1): number => {
        for (let i = start; i >= 0 && i < rows.length; i += delta) {
          if (rows[i]?.rendered === true) return i
        }
        return -1
      }
      const lastRendered = renderedFrom(rows.length - 1, -1)
      let nextIndex: number
      if (direction === 'first') {
        nextIndex = renderedFrom(0, 1)
      } else if (direction === 'last') {
        nextIndex = lastRendered
      } else if (anchor === -1) {
        nextIndex = direction === 'next' ? renderedFrom(0, 1) : lastRendered
      } else if (direction === 'next') {
        nextIndex = renderedFrom(anchor + 1, 1)
      } else {
        nextIndex = renderedFrom(anchor - 1, -1)
      }
      const next = rows[nextIndex]
      if (next === undefined) return
      const topLevel = next.depth === 0
      // 'last' on a top-level row means "follow the newest content from here on";
      // a nested target (an expanded sub-agent's child) only reveals, since
      // sticking the whole chat to its bottom would scroll the sub-timeline away.
      stickRef.current = topLevel && direction === 'last'
      const container = containerRef.current
      const topSegment = next.key.split('/')[0] ?? next.key
      const displayIndex = displayTimelineRef.current.findIndex((it) => slotKey(it) === topSegment)
      // The first user message and the plan bar live in the always-visible bars
      // above the container (displayIndex === -1); revealing one means scrolling
      // to top, which is where the first row sits by definition anyway.
      if (displayIndex === -1 || (topLevel && direction === 'first')) {
        selectFocus(next.key, 'explicit')
        focusTimeline()
        follow.noteProgrammaticScroll()
        if (container) container.scrollTop = 0
        persist()
        return
      }
      if (topLevel && direction === 'last') {
        upwardIntentRef.current = false
        selectFocus(next.key, 'explicit')
        focusTimeline()
        scrollToBottomStable()
        persist()
        return
      }
      focusAndReveal(next.key)
    }
    handle.moveLevel = (direction) => {
      activeScrollStopRef.current?.()
      const raw = focusedKeyRef.current
      if (raw === null) return
      // The plan bar keeps its fold state outside the override store — fold and
      // unfold it through its bridge, like the chevron and Alt+F do.
      if (raw === PLAN_SLOT_KEY) {
        planBridge.setCollapsed(direction === 'out')
        return
      }
      const current = convergeDisplayFocusKey(
        timelineRef.current,
        filteredTimelineRef.current,
        displayKeysRef.current,
        raw,
        collapseRef.current,
      )
      if (current === null) return
      if (current !== raw) selectFocus(current, 'explicit')
      const item = findByStickyKey(timelineRef.current, current)
      if (!item) return
      const collapsible = isCollapsibleItem(item)
      const collapsed = resolveCollapsed(current, item, collapseRef.current)
      if (direction === 'out') {
        // Fold the card itself first, step out to the parent only once it is
        // already folded — the Explorer's Left arrow. Every ancestor is expanded
        // while focus sits inside it (folding one converges the focus), so the
        // parent row is mounted and the reveal lands on live DOM.
        if (collapsible && !collapsed) {
          setCardCollapsed(current, true)
          return
        }
        if (!current.includes('/')) return
        stickRef.current = false
        focusAndReveal(parentKeyOf(current))
        return
      }
      // Unfold in place first, so a folded card can be reopened from the keyboard
      // (a long message has no children to step into, yet Alt+H folds it). Only
      // then does the next Alt+L descend into the first child.
      if (collapsible && collapsed) {
        setCardCollapsed(current, false)
        return
      }
      if (item.kind !== 'toolCall') return
      // The first child that draws a row — skipping a settled empty sub message
      // and any thought the display mode hides — would leave the focus ring
      // nowhere.
      const first = filterChildItemsForDisplay(
        item.call.children ?? [],
        collapseRef.current.mode,
      ).find((child) => child.kind !== 'message' || isMessageRendered(child.message, true))
      if (first === undefined) return
      stickRef.current = false
      focusAndReveal(buildStickyKey(current, first))
    }
    // Jump between top-level sub-agent cards. The current position comes from the
    // shared resolver — the focused card while visible, else the viewport anchor —
    // so the pill's counter and this command cannot disagree after a manual
    // scroll. Sub-agent cards survive every display mode, but the list is still
    // the filtered one so its indexes match the rows on screen. The reveal goes
    // through handleStickyJump so an unmounted virtual row converges onto the
    // real header instead of a rough estimate.
    handle.moveSubagent = (direction) => {
      const list = filteredTimelineRef.current
      const cards = topLevelSubagentCards(list)
      const currentIndex = currentSubagentIndex(
        cards,
        list,
        focusedKeyRef.current,
        containerRef.current,
      )
      // currentIndex is a position in `cards`; adjacentSubagentFromCardIndex
      // translates it into a timeline walk so the two cannot be mixed up.
      const target = adjacentSubagentFromCardIndex(cards, currentIndex, direction)
      if (!target) return
      selectFocus(target.key, 'explicit')
      focusTimeline()
      handleStickyJump(target.key)
      persist()
    }
    handle.scrollTimeline = (target) => {
      const el = containerRef.current
      if (!el) return
      // Explicit scroll command: the user's target wins over an in-flight restore.
      activeScrollStopRef.current?.()
      cancelBottomPin()
      if (target === 'bottom') {
        upwardIntentRef.current = false
        stickRef.current = true
        scrollToBottomStable('user')
        return
      }
      // Setting scrollTop dispatches onScroll → handleScroll recomputes
      // stickRef and persists, so stick state stays correct without manual work.
      const before = el.scrollTop
      switch (target) {
        case 'up':
          el.scrollTop -= 48
          break
        case 'down':
          el.scrollTop += 48
          break
        case 'top':
          el.scrollTop = 0
          break
        case 'pageUp':
          el.scrollTop -= el.clientHeight
          break
        case 'pageDown':
          el.scrollTop += el.clientHeight
          break
      }
      // A command that could not move the viewport (already at the edge) must
      // not count as a manual scroll and unlock an explicit selection.
      if (el.scrollTop !== before) {
        upwardIntentRef.current = target === 'up' || target === 'top' || target === 'pageUp'
        follow.noteUserScrollCommand()
      }
    }
    handle.toggleCollapse = () => {
      const key = focusedKeyRef.current
      if (key !== null) handleToggleCollapse(key)
    }
    handle.toggleSlotCollapse = (key) => handleToggleCollapse(key)
    // Deterministic counterpart used by the context menu: those rows state the
    // end result ("Collapse Card"), so they write it instead of flipping. No
    // PLAN_SLOT_KEY branch — the plan bar raises no context menu, so no command
    // can name it (its collapse goes through the chevron / Alt+F).
    handle.setSlotCollapsed = (next) => {
      if (next.size === 0) return
      // A top-level sub-agent card in the batch is routed to the designation
      // instead (see `setCardCollapsed`); the rest fold in one state update, so
      // "Collapse Card and Children" still costs one render and one persist.
      const pending = new Map<string, boolean>()
      for (const [key, collapsed] of next) {
        const item = findByStickyKey(timelineRef.current, key)
        if (item !== undefined && isSubagentSlot(key, item)) {
          setCardCollapsed(key, collapsed)
          continue
        }
        pending.set(key, collapsed)
      }
      if (pending.size === 0) return
      setOverrides((prev) => {
        const merged = new Map(prev)
        for (const [key, collapsed] of pending) merged.set(key, collapsed)
        return merged
      })
    }
    handle.cycleCollapseMode = () => {
      session.cycleCollapseMode()
    }
    handle.expandSlotTemporarily = (key) => {
      const item = findByStickyKey(timelineRef.current, key)
      if (item === undefined || !resolveCollapsed(key, item, collapseRef.current)) return noop
      const previousOverride = collapseRef.current.overrides.get(key)
      setOverrides((prev) => {
        const next = new Map(prev)
        next.set(key, false)
        return next
      })
      return () => {
        setOverrides((prev) => {
          const next = new Map(prev)
          if (previousOverride === undefined) next.delete(key)
          else next.set(key, previousOverride)
          return next
        })
      }
    }
    handle.getFocusedText = () => {
      const key = focusedKeyRef.current
      if (!key) return undefined
      if (key === PLAN_SLOT_KEY) {
        const entries = session.plan.get()
        return entries.length > 0 ? entries.map((e) => e.content).join('\n') : undefined
      }
      const item = findByStickyKey(timelineRef.current, key)
      return item ? timelineItemToText(item) : undefined
    }
    handle.setFocusedKey = (key) => {
      selectFocus(key, 'explicit')
    }
    handle.jumpToPlan = () => {
      // Explicit jump: stop any restore/pin loop before writing scrollTop.
      activeScrollStopRef.current?.()
      // Prefer the pinned plan bar: while the agent works, the plan lives on
      // `session.plan` and never reaches the timeline, so the bar is the only
      // place to focus. The bar is pinned above the scroll container — showing
      // it just means scrolling to the top.
      if (planKeyRef.current !== null) {
        stickRef.current = false
        selectFocus(PLAN_SLOT_KEY, 'explicit')
        focusTimeline()
        const container = containerRef.current
        follow.noteProgrammaticScroll()
        if (container) container.scrollTop = 0
        persist()
        return
      }
      const list = displayTimelineRef.current
      // The agent's plan reaches the timeline as an ExitPlanMode tool call
      // (kind 'switch_mode'). Jump to the most recent one — re-entering plan
      // mode appends a fresh card, and the latest is what the user means.
      let targetIndex = -1
      for (let i = list.length - 1; i >= 0; i--) {
        const it = list[i]
        if (it && it.kind === 'toolCall' && it.call.kind === 'switch_mode') {
          targetIndex = i
          break
        }
      }
      if (targetIndex < 0) return
      const item = list[targetIndex]
      if (!item) return
      const nextKey = slotKey(item)
      stickRef.current = false
      selectFocus(nextKey, 'explicit')
      focusTimeline()
      const container = containerRef.current
      const el = container?.querySelector<HTMLElement>(
        `[data-timeline-key="${cssEscape(nextKey)}"]`,
      )
      follow.noteProgrammaticScroll()
      if (el) {
        el.scrollIntoView({ block: 'nearest' })
      } else {
        virtualizerRef.current?.scrollToIndex(targetIndex, { align: 'center' })
      }
      persist()
    }
    return () => {
      handle.move = noop
      handle.moveLevel = noop
      handle.moveSubagent = noop
      handle.scrollTimeline = noop
      handle.jumpToPlan = noop
      handle.toggleCollapse = noop
      handle.toggleSlotCollapse = noop
      handle.setSlotCollapsed = noop
      handle.expandSlotTemporarily = () => noop
      handle.cycleCollapseMode = noop
      handle.getFocusedText = () => undefined
      handle.setFocusedKey = noop
    }
  }, [
    handleRef,
    setCardCollapsed,
    planBridge,
    focusTimeline,
    handleStickyJump,
    handleToggleCollapse,
    follow,
    persist,
    scrollToBottomStable,
    cancelBottomPin,
    selectFocus,
    session,
  ])

  // Find commands bind separately: the callbacks come from useChatFind and are
  // stable, so this effect only re-runs if one identity actually changes — it
  // doesn't share the timeline-navigation effect's dependency churn.
  const { open: openFind, close: closeFind, next: nextFind, prev: prevFind } = find
  useEffect(() => {
    const handle = handleRef.current
    handle.openFind = openFind
    handle.findNext = nextFind
    handle.findPrev = prevFind
    // The widget's timeline entry point (focus restore + the read-only Alt+T
    // fallback) is owned here because the scroll container ref lives in this
    // component.
    handle.focusTimeline = focusTimeline
    // Closing returns keyboard focus to the scroll container so subsequent
    // Alt+J/K keep working without a click (the input had stolen focus).
    handle.closeFind = () => {
      closeFind()
      focusTimeline()
    }
    // Read-only foreign sessions render no PromptInput, so nothing else claims
    // `handle.focus`. Point Alt+T (focusInput) at the scroll container — the same
    // tabIndex={-1} host that Alt+J/K keyboard navigation uses — so focus leaves
    // the terminal and lands on the (browsable) message list instead of nowhere.
    if (readOnly) handle.focus = focusTimeline
    return () => {
      handle.openFind = noop
      handle.closeFind = noop
      handle.findNext = noop
      handle.findPrev = noop
      handle.focusTimeline = () => false
      if (readOnly) handle.focus = () => false
    }
  }, [handleRef, focusTimeline, openFind, closeFind, nextFind, prevFind, readOnly])

  return (
    <ContentExpansionProvider value={contentExpansion}>
      <div
        ref={setContainerRef}
        className={styles['chatBody']}
        data-virtualized={virtualize ? 'true' : undefined}
        tabIndex={-1}
        onScroll={handleScroll}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onContextMenu={handleContextMenu}
      >
        {find.visible && (
          <ChatFindWidget
            query={find.query}
            count={find.count}
            currentIndex={find.currentIndex}
            onQueryChange={find.setQuery}
            onNext={find.next}
            onPrev={find.prev}
            onClose={() => handleRef.current.closeFind()}
          />
        )}
        <LinkHintsOverlay linkHints={linkHints} />
        <StickyScrollOverlay
          containerRef={containerRef}
          timeline={displayTimeline}
          collapse={collapse}
          onToggleCollapse={handleToggleCollapse}
          onJumpTo={handleStickyJump}
          revision={`${mode}:${virtualize}:${displayTimeline.length}:${tailSignature}`}
        />
        {!hasTimelineContent ? (
          // Side-task chats start blank on purpose (the fork baseline stays
          // agent-side context) — the generic empty-session onboarding panel
          // (new/resume/choose-agent, keyboard cheatsheet) would be noise
          // there, so the child stays a clean canvas with just the quote chip.
          isSideTask ? null : (
            <EmptySessionHint />
          )
        ) : virtualize ? (
          <div
            className={styles['timelineVirtual']}
            data-testid="acp-timeline"
            style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
          >
            {virtualizer.getVirtualItems().map((vi) => {
              const item = displayTimeline[vi.index]
              if (item === undefined) return null
              const key = slotKey(item)
              const slotRunning = isRunning && item.kind === 'message' && item.message.streaming
              const slotActivitySuppressed = awaitingDecision && item.kind === 'toolCall'
              const slotQueued =
                item.kind === 'message' &&
                item.message.role === 'user' &&
                item.message.messageId !== undefined &&
                queuedPromptMessageIds.has(item.message.messageId)
              return (
                <div
                  key={key}
                  ref={measureElement}
                  data-index={vi.index}
                  data-slot-key={key}
                  className={styles['timelineRow']}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vi.start}px)`,
                  }}
                >
                  <MermaidViewStateScope
                    store={mermaidStore}
                    segment={`view:${presentationKey ?? 'none'}:slot:${key}`}
                  >
                    <TimelineSlot
                      slotKey={key}
                      item={item}
                      session={session}
                      sessionRunning={slotRunning}
                      activitySuppressed={slotActivitySuppressed}
                      queued={slotQueued}
                      isFocused={key === focusedKey}
                      focusedKey={focusedKey}
                      {...bookmarkProp(bookmarkedSlots, key)}
                      {...exploreResultPropsFor(exploreResultLinks, item)}
                      collapsed={resolveCollapsed(key, item, collapse)}
                      collapse={collapse}
                      onToggleCollapse={handleToggleCollapse}
                    />
                  </MermaidViewStateScope>
                </div>
              )
            })}
          </div>
        ) : (
          <ol className={styles['timeline']} data-testid="acp-timeline">
            {displayTimeline.map((item) => {
              const key = slotKey(item)
              // Derive a per-slot running flag: only a streaming message's caret cares
              // about it, so settled slots get a constant `false` and a session
              // start/stop no longer invalidates every memoized slot.
              const slotRunning = isRunning && item.kind === 'message' && item.message.streaming
              const slotActivitySuppressed = awaitingDecision && item.kind === 'toolCall'
              const slotQueued =
                item.kind === 'message' &&
                item.message.role === 'user' &&
                item.message.messageId !== undefined &&
                queuedPromptMessageIds.has(item.message.messageId)
              return (
                <MermaidViewStateScope
                  key={key}
                  store={mermaidStore}
                  segment={`view:${presentationKey ?? 'none'}:slot:${key}`}
                >
                  <TimelineSlot
                    slotKey={key}
                    item={item}
                    session={session}
                    sessionRunning={slotRunning}
                    activitySuppressed={slotActivitySuppressed}
                    queued={slotQueued}
                    isFocused={key === focusedKey}
                    focusedKey={focusedKey}
                    {...bookmarkProp(bookmarkedSlots, key)}
                    {...exploreResultPropsFor(exploreResultLinks, item)}
                    collapsed={resolveCollapsed(key, item, collapse)}
                    collapse={collapse}
                    onToggleCollapse={handleToggleCollapse}
                  />
                </MermaidViewStateScope>
              )
            })}
          </ol>
        )}
        {hiddenActivity !== null && <TimelineHiddenActivity activity={hiddenActivity} />}
        {hasTimelineContent && !readOnly && <ForkTipFooter session={session} />}
        {menu && (
          <AgentChatContextMenu
            state={menu}
            commandService={commandService}
            contextKeyService={contextKeyService}
            onClose={() => {
              setMenu(null)
              widgetService.setHasSelection(false)
              widgetService.setForkSupported(false)
              widgetService.setRewindSupported(false)
              widgetService.setSessionAutomation(false)
              widgetService.setContextTarget(undefined)
              widgetService.setSlotTarget(undefined)
              widgetService.setReadOnly(false)
              // Card Vim keeps its Visual state across the menu: re-assert the
              // preserved Range and hand the keyboard back so `y` / `Esc` still
              // work. A menu action that exited card Vim already made this a
              // no-op.
              cardVim.notifyContextMenuClosed(true)
            }}
          />
        )}
      </div>
    </ContentExpansionProvider>
  )
}

function EmptySessionHint() {
  return (
    <section className={styles['emptySessionHint']} data-testid="acp-empty-session-hint">
      <div className={styles['emptyHintHeader']}>
        <h2 className={styles['emptyHintTitle']}>
          {localize('acp.emptySession.title', 'This session is empty')}
        </h2>
        <p className={styles['emptyHintText']}>
          {localize('acp.emptySession.text', 'Ask below to get started.')}
        </p>
      </div>
      <div className={styles['emptyHintSection']}>
        <div className={styles['emptyHintSectionTitle']}>
          {localize('acp.emptySession.keyboard', 'Keyboard')}
        </div>
        <div className={styles['emptyHintGrid']}>
          <HintItem keys={['/']} label={localize('acp.emptySession.commands', 'Commands')} />
          <HintItem keys={['@']} label={localize('acp.emptySession.mentions', 'Mention files')} />
          <HintItem keys={['#']} label={localize('acp.emptySession.context', 'Add context')} />
          <HintItem
            keys={['Ctrl+Alt+I']}
            label={localize('acp.emptySession.toggleFocus', 'Toggle input / timeline focus')}
          />
          <HintItem
            keys={['Alt+Up/Down']}
            label={localize('acp.emptySession.nextPrevious', 'Next / previous item')}
          />
          <HintItem
            keys={['Alt+Home/End']}
            label={localize('acp.emptySession.topBottom', 'Top / bottom')}
          />
          <HintItem
            keys={['Ctrl+Alt+F']}
            label={localize('acp.emptySession.collapse', 'Cycle collapse')}
          />
        </div>
      </div>
    </section>
  )
}

function HintItem({ keys, label }: { keys: readonly string[]; label: string }) {
  return (
    <div className={styles['emptyHintItem']}>
      <span className={styles['emptyHintKeys']}>
        {keys.map((key) => (
          <kbd key={key} className={styles['emptyHintKey']}>
            {key}
          </kbd>
        ))}
      </span>
      <span className={styles['emptyHintLabel']}>{label}</span>
    </div>
  )
}

const TimelineSlot = memo(function TimelineSlot({
  slotKey: key,
  item,
  session,
  sessionRunning,
  activitySuppressed,
  queued,
  isFocused,
  bookmark,
  exploreResultKey,
  exploreResultPath,
  collapsed,
  collapse,
  onToggleCollapse,
  focusedKey,
}: {
  slotKey: string
  item: TimelineItem
  session: IAcpSession
  sessionRunning: boolean
  /** A permission / elicitation prompt owns the footer; sub-agent cards drop
   *  their activity line so it never competes with the decision. */
  activitySuppressed: boolean
  /** True for a user prompt still waiting in the connection's pre-attach queue. */
  queued: boolean
  isFocused: boolean
  bookmark?: number
  /** Slot key + report path of the synthetic Explore result linked to this
   *  (spawn) card; absent for every other slot. */
  exploreResultKey?: string
  exploreResultPath?: string
  collapsed: boolean
  collapse: CollapseState
  onToggleCollapse: (key: string) => void
  /** Live keyboard-focused key — a tool call forwards it into its sub-agent
   *  subtree so the focused child renders the focus ring. */
  focusedKey: string | null
}) {
  const focusedClass = isFocused ? ` ${styles['timelineSlotFocused']}` : ''
  const badge =
    bookmark !== undefined ? (
      <span data-testid="acp-bookmark-badge" data-bookmark-slot={bookmark}>
        {bookmark}
      </span>
    ) : undefined
  switch (item.kind) {
    case 'message': {
      const m = item.message
      // Drop settled messages that render no visible content (e.g. an agent's
      // empty/whitespace thought turn-marker). User messages and the streaming
      // first frame — which shows the caret before its first chunk lands — stay.
      if (!isMessageRendered(m, false)) {
        return null
      }
      // Recovery's automatic continuation is a system event, not a user bubble:
      // one status line, with the sent text behind a tooltip.
      if (isAutoRetryMessage(m)) {
        return (
          <AcpAutoRetryRow
            text={m.text}
            slotKey={key}
            isFocused={isFocused}
            {...(bookmark !== undefined ? { bookmark } : {})}
          />
        )
      }
      // An upstream gateway streams its error envelope as an ordinary agent
      // chunk; render it as a compact row instead of a full Markdown card.
      const errorInfo = m.role === 'agent' ? parseAcpErrorText(m.text) : undefined
      if (errorInfo !== undefined) {
        return (
          <AcpErrorRow
            info={errorInfo}
            messageId={m.id}
            slotKey={key}
            collapsed={collapsed}
            onToggle={() => onToggleCollapse(key)}
            session={session}
            isFocused={isFocused}
            {...(bookmark !== undefined ? { bookmark } : {})}
          />
        )
      }
      const showCaret = sessionRunning && m.streaming && !collapsed
      const isUser = m.role === 'user'
      const className = styles['messageItem'] + focusedClass
      const showThroughput =
        m.role !== 'user' && (m.streaming === true || m.metrics?.tokensPerSecond !== undefined)
      return (
        <CollapsibleSlot
          icon={roleIcon(m.role)}
          kindLabel={m.role}
          summary={firstLineSummary(m.text)}
          {...(badge !== undefined ? { badge } : {})}
          {...(showThroughput
            ? { headerTrailing: <MessageThroughputBadge message={m} session={session} /> }
            : {})}
          collapsed={collapsed}
          onToggle={() => onToggleCollapse(key)}
          rootProps={{
            className,
            'data-role': m.role,
            'data-testid': `acp-message-${m.role}`,
            'data-timeline-key': key,
            'data-sticky-key': key,
            'data-sticky-depth': '0',
          }}
        >
          {/* The body below is the surviving preview, not the whole message: say
           *  so, or a reader scrolling back takes a clamped old reply for the
           *  complete one. Rendered ahead of the content so the caveat is read
           *  before the text it applies to. */}
          {m.memoryTrimmed === true && (
            <div className={styles['memoryTrimmedNotice']} data-testid="acp-message-memory-trimmed">
              {memoryTrimmedNotice()}
            </div>
          )}
          {isUser ? (
            <UserMessageItem
              blocks={m.blocks}
              contentKey={`msg:${key}`}
              session={session}
              queued={queued}
              {...(m.messageId !== undefined ? { messageId: m.messageId } : {})}
              {...(m.selectionContexts !== undefined
                ? { selectionContexts: m.selectionContexts }
                : {})}
            />
          ) : (
            <MessageContent blocks={m.blocks} streaming={m.streaming} />
          )}
          {showCaret && (
            <span className={styles['streamingCaret']} aria-hidden="true" data-testid="acp-caret">
              ▍
            </span>
          )}
        </CollapsibleSlot>
      )
    }
    case 'toolCall':
      return (
        <ToolCallCard
          call={item.call}
          session={session}
          dataTimelineKey={key}
          dataStickyKey={key}
          dataStickyDepth={0}
          collapsed={collapsed}
          onToggleCollapse={() => onToggleCollapse(key)}
          subtreeCollapse={{
            stickyKey: key,
            depth: 0,
            collapse,
            toggle: onToggleCollapse,
            focusedKey,
            activitySuppressed,
          }}
          {...(badge !== undefined ? { badge } : {})}
          {...(isFocused ? { extraClassName: styles['timelineSlotFocused'] ?? '' } : {})}
          {...(exploreResultKey !== undefined ? { exploreResultKey } : {})}
          {...(exploreResultPath !== undefined ? { exploreResultPath } : {})}
        />
      )
    case 'compaction':
      return (
        <CompactionCard
          compaction={item.compaction}
          session={session}
          dataTimelineKey={key}
          dataStickyKey={key}
        />
      )
    case 'resurrection':
      return (
        <ResurrectionCard
          resurrection={item.resurrection}
          dataTimelineKey={key}
          dataStickyKey={key}
        />
      )
  }
})

function slotKey(item: TimelineItem): string {
  return itemSlotKey(item)
}

// Build the optional `bookmark` prop without tripping exactOptionalPropertyTypes:
// return an empty object when unbookmarked rather than `{ bookmark: undefined }`.
function bookmarkProp(
  bookmarks: ReadonlyMap<string, number>,
  key: string,
): { bookmark: number } | Record<string, never> {
  const slot = bookmarks.get(key)
  return slot === undefined ? {} : { bookmark: slot }
}

// Capture the slot at the top of the viewport plus how far into it we've
// scrolled. Captured from the live DOM — NOT the virtualizer's coordinate
// system — so it stays consistent with the restore path, which also aligns by
// getBoundingClientRect. getVirtualItemForOffset would pick the row spanning
// scrollTop in the estimate coordinate space; when the rows above hold estimate
// heights that differ from reality, that row is not the one actually at the top
// of the viewport, and the captured offset drifts a little every remount until
// the position collapses to the top. Walking the mounted rows top-to-bottom and
// taking the first one still (partially) visible avoids that entirely. `offset`
// is how far the row's top sits above the container's top edge (>= 0), the exact
// quantity the restore effect adds back.
function captureAnchor(el: HTMLElement): AcpChatAnchor | undefined {
  const containerTop = el.getBoundingClientRect().top
  const rows = el.querySelectorAll<HTMLElement>('[data-slot-key]')
  for (const row of rows) {
    const key = row.getAttribute('data-slot-key')
    if (!key) continue
    const rect = row.getBoundingClientRect()
    const top = rect.top - containerTop
    const bottom = rect.bottom - containerTop
    if (bottom <= 0) continue // entirely scrolled above the viewport
    return { key, offset: Math.max(0, -top) }
  }
  return undefined
}

// Stable first-paint height estimate, derived from the row's content AND how it
// renders. It must not shift as sibling rows get measured (a moving estimate
// jitters the list), but until a row is measured this value drives
// getTotalSize() — i.e. the scrollbar thumb. The dominant error source is row
// kinds with a CAPPED height: a `default`/`thought`-collapsed card is compact
// regardless of body length, and a USER message body is clamped to a fixed
// max-height (160px, internal scroll) so a long prompt never grows the row.
// Estimating those as if they expanded with content made the scrollbar balloon
// as they scrolled in and measured far shorter — the "scrollbar longer up top,
// shrinks scrolling down" bug. Constants are fitted to measured real heights:
// collapsed ≈ 190px, user-clamped ≈ 224px, free-growing ≈ base + lines × 21.
const ESTIMATE_WRAP_COLS = 90
const ESTIMATE_COLLAPSED = 190
const ESTIMATE_USER_MAX = 224
// Row estimates are height-capped (user 224 / toolCall 3000 / message 4000), so
// line counting can stop well past the tallest cap instead of scanning huge
// bodies to the end.
const ESTIMATE_MAX_LINES = 200

function estimateLineCount(text: string): number {
  // CJK-aware wrap estimate: wide characters count two columns, matching how
  // they render — raw char counts halve the line count for CJK-heavy sessions,
  // understating every unmeasured row and inflating scroll corrections.
  return estimateWrappedLinesUpTo(text, ESTIMATE_WRAP_COLS, ESTIMATE_MAX_LINES)
}

function estimateRow(item: TimelineItem | undefined, collapsed: boolean): number {
  if (item === undefined) return 64
  if (collapsed) return ESTIMATE_COLLAPSED
  switch (item.kind) {
    case 'message': {
      const lines = estimateLineCount(item.message.text)
      const free = 60 + lines * 21
      // A compact auto-retry status row, not a user bubble.
      if (isAutoRetryMessage(item.message)) return 40
      // User prompts are clamped to a fixed max-height and scroll internally, so
      // their row height saturates instead of growing with the body.
      if (item.message.role === 'user') return Math.min(free, ESTIMATE_USER_MAX)
      return Math.min(free, 4000)
    }
    case 'toolCall': {
      const lines = estimateLineCount(item.call.text)
      return Math.min(78 + lines * 20, 3000)
    }
    case 'compaction':
      // A single-line status card — fixed, compact height.
      return 44
    case 'resurrection':
      // Same single-line status card shape as compaction.
      return 44
  }
}

export function tailContentSignature(timeline: readonly TimelineItem[]): number {
  const last = timeline[timeline.length - 1]
  if (!last) return 0
  switch (last.kind) {
    case 'message':
      return last.message.text.length
    case 'toolCall':
      return (
        last.call.text.length +
        last.call.status.length +
        // Diffs carry the edit card's bulk (the InlineDiffPreview body) and are
        // deliberately NOT part of call.text — so an edit whose diff streams in
        // via a tool_call_update that leaves text/status unchanged would keep the
        // same signature, and the bottom-pin effect would not re-fire, leaving the
        // freshly-grown diff below the fold ("only half the Edit card shows").
        last.call.diffs.reduce((n, d) => n + d.oldText.length + d.newText.length, 0) +
        (last.call.children?.reduce(
          (n, c) => n + (c.kind === 'message' ? c.message.text.length : c.call.text.length),
          0,
        ) ?? 0)
      )
    case 'compaction':
      // Replaced in place on the running → success/failed transition, so the tail
      // grows without a length change; fold phase (+ reason) into the signature so
      // the bottom-pin effect re-fires when the card settles.
      return last.compaction.phase.length + (last.compaction.reason?.length ?? 0)
    case 'resurrection':
      // Same settle-in-place semantics as compaction (see above).
      return last.resurrection.phase.length + (last.resurrection.reason?.length ?? 0)
  }
}

function hasRenderableTimelineContent(timeline: readonly TimelineItem[]): boolean {
  return timeline.some((item) => {
    if (item.kind === 'toolCall') return true
    if (item.kind === 'compaction') return true
    if (item.kind === 'resurrection') return true
    return isMessageRendered(item.message, false)
  })
}

// `t:p/m:c` → `t:p`; multi-level composites drop their last segment.
function parentKeyOf(key: string): string {
  return key.slice(0, key.lastIndexOf('/'))
}

// Escape a string for use inside a CSS attribute selector. Timeline keys are
// shaped `m:<uuid>` / `t:<uuid>` / `p:plan` — colons are valid in CSS
// attribute *values* but escaping defensively guards against future id shapes.
function cssEscape(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS
  return css?.escape ? css.escape(value) : value.replace(/["\\]/g, '\\$&')
}

// Vertical gap (px) left above a jump target so its top edge — and its bookmark
// badge — sits clearly below the sticky header, not flush against it.
const STICKY_REVEAL_GAP = 8

// How far above a jump target to land the scroll so sticky scroll does not pin
// the target onto itself (which would hide the real card behind the overlay).
// One header height clears the self-pin threshold (top <= scrollTop); ancestors,
// whose tops sit higher still, keep pinning above the revealed card.
function stickyRevealOffset(node: HTMLElement): number {
  const header = node.querySelector<HTMLElement>(STICKY_HEADER_SELECTOR)
  const headerHeight = header?.getBoundingClientRect().height ?? 0
  return headerHeight + STICKY_REVEAL_GAP
}

function EmptyChat({ onCreate }: { onCreate: () => void }) {
  return (
    <div className={styles['emptyChat']}>
      <p>{localize('acp.empty', 'No active agent session.')}</p>
      <button type="button" className={styles['sendButton']} onClick={onCreate}>
        {localize('acp.newSession', 'New session')}
      </button>
    </div>
  )
}
