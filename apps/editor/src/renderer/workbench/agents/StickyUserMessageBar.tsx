/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  StickyUserMessageBar — pins the latest user message above the chat scroll,
 *  mirroring StickyPlanBar. The message stays in the timeline as part of the
 *  history; this bar is the always-visible copy so the active request never
 *  scrolls out of view. Expanded (the default) it shows the full content;
 *  collapsed it shows the first line. Returns null until a user message exists.
 *
 *  Collapse is driven by ChatScroll's shared override store through the widget
 *  handle (isSlotCollapsed / toggleSlotCollapse / onDidChangeCollapse), so the
 *  chevron, Alt+F on the focused bar, and Ctrl+Alt+F mode cycles all agree and
 *  persist via AcpChatViewStateCache. Without a handle (standalone tests) it
 *  falls back to local state.
 *--------------------------------------------------------------------------------------------*/

import {
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react'
import {
  ICommandService,
  IConfigurationService,
  IContextKeyService,
} from '@universe-editor/platform'
import { useObservable, useOptionalService, useService } from '../useService.js'
import type { IAcpSession, TimelineItem } from '../../services/acp/session/acpSessionService.js'
import { IAcpChatWidgetService } from '../../services/acp/session/acpChatWidgetService.js'
import { resolveChatContextTarget } from '../../services/acp/chatContextTarget.js'
import {
  CollapsibleSlot,
  dispatchKeyboardContextMenu,
  isContextMenuKey,
  isKeyboardContextMenu,
  isKeyupContextMenuSupplement,
} from '@universe-editor/workbench-ui'
import { MessageContent } from './MessageContent.js'
import { useAcpRichMarkdownEnabled } from './richPrompt/useAcpRichMarkdownEnabled.js'
import { describeAcpChatSlot } from './chatContextSlot.js'
import { SelectionContextChips, useSelectionContextReveal } from './SelectionContextChips.js'
import { roleIcon } from './timelineIcons.js'
import { AgentChatContextMenu, type AgentChatContextMenuState } from './AgentChatContextMenu.js'
import { SessionContextPills } from './SessionContextPills.js'
import { itemSlotKey } from './stickyScroll.js'
import { isUserAuthoredTurn } from './timelineCollapse.js'
import { QueuedPromptIndicator } from './QueuedPromptIndicator.js'
import { useQueuedPromptMessageIds } from './useQueuedPromptMessageIds.js'
import type { WidgetHandle } from './ChatBody.js'
import styles from './agents.module.css'

const SUMMARY_MAX = 80

function clampLine(text: string): string {
  const firstLine = text.split('\n', 1)[0]?.trim() ?? ''
  return firstLine.length > SUMMARY_MAX ? `${firstLine.slice(0, SUMMARY_MAX)}…` : firstLine
}

function firstUserItem(
  timeline: readonly TimelineItem[],
): (TimelineItem & { kind: 'message' }) | undefined {
  for (let i = 0; i < timeline.length; i++) {
    const it = timeline[i]
    if (it !== undefined && isUserAuthoredTurn(it)) return it as TimelineItem & { kind: 'message' }
  }
  return undefined
}

export function StickyUserMessageBar({
  session,
  handleRef,
  onFocusSlot,
  rootRef,
}: {
  session: IAcpSession
  handleRef?: MutableRefObject<WidgetHandle>
  onFocusSlot?: (key: string) => void
  /** Lets the chat's link-hints host collect anchors from this pinned bar (it
   *  renders outside the scroll container that owns the hint surface). */
  rootRef?: MutableRefObject<HTMLUListElement | null>
}) {
  const timeline = useObservable(session.timeline)
  const queuedPromptMessageIds = useQueuedPromptMessageIds(session)
  const [menu, setMenu] = useState<AgentChatContextMenuState | null>(null)
  const commandService = useService(ICommandService)
  const contextKeyService = useService(IContextKeyService)
  const widgetService = useService(IAcpChatWidgetService)
  const config = useOptionalService(IConfigurationService)
  const richMarkdown = useAcpRichMarkdownEnabled(config)
  const revealSelection = useSelectionContextReveal()

  const item = firstUserItem(timeline)
  const slotKey = item ? itemSlotKey(item) : null

  // Keyboard focus (Alt+A/E/J/K) can land on this bar — it renders the first user
  // message, which is part of the navigation sequence but lives outside the scroll
  // container, so it tracks the focused key through the widget handle. Collapse
  // resolves through the same handle into ChatScroll's shared override store, so
  // Alt+F and Ctrl+Alt+F fold this bar like any in-list slot.
  const [focused, setFocused] = useState(false)
  const [sharedCollapsed, setSharedCollapsed] = useState<boolean | null>(null)
  const [localCollapsed, setLocalCollapsed] = useState(false)
  useEffect(() => {
    const handle = handleRef?.current
    if (!handle || slotKey === null) return
    const syncFocus = (): void => setFocused(handle.getFocusedKey() === slotKey)
    const syncCollapse = (): void => setSharedCollapsed(handle.isSlotCollapsed(slotKey))
    syncFocus()
    syncCollapse()
    const focusSub = handle.onDidChangeFocusedKey(syncFocus)
    const collapseSub = handle.onDidChangeCollapse(syncCollapse)
    return () => {
      focusSub.dispose()
      collapseSub.dispose()
    }
  }, [handleRef, slotKey])
  const collapsed = sharedCollapsed ?? localCollapsed

  if (!item) return null

  const message = item.message
  const queued = message.messageId !== undefined && queuedPromptMessageIds.has(message.messageId)

  const toggle = (): void => {
    const handle = handleRef?.current
    if (handle && slotKey !== null) handle.toggleSlotCollapse(slotKey)
    else setLocalCollapsed((v) => !v)
  }

  const handleContextMenu = (e: ReactMouseEvent): void => {
    // No Tree hosts the guard against Chromium's keyup supplement — swallow it
    // here, or the same ContextMenu keystroke re-opens the menu anchored on the
    // focus holder instead of the row.
    if (isKeyupContextMenuSupplement(e)) return
    // Read the selection before anything moves focus (see below). The event's
    // document owns the selection — this bar can live in an auxiliary window.
    const hasSelection = !!e.currentTarget.ownerDocument.defaultView?.getSelection()?.toString()
    e.preventDefault()
    if (slotKey !== null) {
      onFocusSlot?.(slotKey)
      // Mirror ChatBody, which focuses its scroll container on right-click: menu
      // items gated on `acpChatFocused` (Copy Message, the card collapse rows)
      // are ANDed with ACP_NAV_WHEN via the action's precondition, so without
      // this they silently vanish when DOM focus happened to sit outside the
      // chat. Focusing the container does not scroll.
      handleRef?.current.focusTimeline()
    }
    widgetService.setHasSelection(hasSelection)
    // Gates "Quote Selection to Input": a read-only foreign preview has no
    // writable prompt to quote into.
    widgetService.setReadOnly(session.readOnly)
    // Mirrors ChatBody's context menu: gates "New Side Task".
    widgetService.setForkSupported(!session.readOnly && session.forkSupported.get())
    widgetService.setRewindSupported(!session.readOnly && session.rewindSupported.get())
    // Same gate, for the "View Report" menu item.
    widgetService.setSessionAutomation(session.automation !== undefined)
    // The bar *is* a card (the first user message, rendered outside the scroll
    // container) — describe it exactly like ChatBody does, from the same item
    // shape, so the two hosts can't offer different menu items.
    const slot = describeAcpChatSlot(
      item,
      slotKey ?? '',
      handleRef?.current.isSlotCollapsed(slotKey ?? '') ?? collapsed,
    )
    widgetService.setSlotTarget(slot)
    const target = resolveChatContextTarget(e.target as HTMLElement)
    widgetService.setContextTarget(target?.kind)
    setMenu({
      x: e.clientX,
      y: e.clientY,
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
      keyboard: isKeyboardContextMenu(e),
      ...(target !== undefined ? { contextTag: target.kind } : {}),
    })
  }

  // The bar lives outside ChatBody's scroll container, so ChatBody's own
  // ContextMenu-key handler never sees a keystroke aimed here — raise the menu
  // on the bar itself, anchored at its bottom-left like any timeline row.
  const handleKeyDown = (e: ReactKeyboardEvent): void => {
    if (!isContextMenuKey(e) || e.repeat) return
    e.preventDefault()
    e.stopPropagation()
    dispatchKeyboardContextMenu(e.currentTarget as HTMLElement, true)
  }

  return (
    <ul
      ref={rootRef}
      className={styles['stickyUserBar']}
      data-testid="acp-user-bar"
      data-timeline-key={slotKey ?? undefined}
      onKeyDown={handleKeyDown}
      onContextMenu={handleContextMenu}
    >
      <CollapsibleSlot
        as="li"
        icon={roleIcon('user')}
        kindLabel="user"
        summary={clampLine(message.text)}
        collapsed={collapsed}
        onToggle={toggle}
        headerClassName={styles['stickyUserBarHeader']}
        // The scope badge sits right after the role icon on the header row so
        // it never claims its own vertical line; it renders null for a
        // root/unknown cwd, in which case the header layout is unchanged.
        interactiveHeaderSuffix={<SessionContextPills session={session} />}
        rootProps={{
          // The focus ring goes on the card (inset by the bar's 12px padding),
          // not the full-width <ul> — a ring at the chat edge gets painted over
          // by the workbench boundary sash. Matches in-list TimelineSlot focus.
          className: `${styles['planCard'] ?? ''}${focused ? ` ${styles['timelineSlotFocused']}` : ''}`,
          'data-testid': 'acp-user-bar-card',
        }}
      >
        <div className={styles['userMessageContent']}>
          <SelectionContextChips
            contexts={message.selectionContexts ?? []}
            onReveal={revealSelection}
          />
          <MessageContent blocks={message.blocks} variant={richMarkdown ? 'markdown' : 'plain'} />
          {queued && <QueuedPromptIndicator />}
        </div>
      </CollapsibleSlot>
      {menu && (
        <AgentChatContextMenu
          state={menu}
          commandService={commandService}
          contextKeyService={contextKeyService}
          onClose={() => {
            setMenu(null)
            widgetService.setHasSelection(false)
            widgetService.setReadOnly(false)
            widgetService.setForkSupported(false)
            widgetService.setRewindSupported(false)
            widgetService.setSessionAutomation(false)
            widgetService.setContextTarget(undefined)
            widgetService.setSlotTarget(undefined)
          }}
        />
      )}
    </ul>
  )
}
