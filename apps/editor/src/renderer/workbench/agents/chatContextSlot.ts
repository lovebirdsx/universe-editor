/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Timeline context-menu slot resolution — the *write* side of "which card was
 *  right-clicked". Both menu hosts (ChatBody's scroll container and the sticky
 *  user-message bar) go through here, so the DOM key lookup and the card shape
 *  the menu `when` clauses read can never drift between them.
 *
 *  The read side (menu arg validation) lives in chatContextTarget.ts.
 *--------------------------------------------------------------------------------------------*/

import { isElementLike } from '@universe-editor/workbench-ui'
import type { AcpChatSlot } from '../../services/acp/chatContextTarget.js'
import type { AcpChildItem, TimelineItem } from '../../services/acp/session/acpSession.js'
import { isPreviewablePath } from '../../services/resourcePreview/resourcePreviewSupport.js'
import { PROMPT_SURFACE_SELECTOR } from './acpPromptSurface.js'
import { createdFilePath } from './toolCallDisplay.js'
import { isAutoRetryMessage } from './timelineCollapse.js'

/** The prompt input's root element (PromptInput's `<form>`): DOM focus inside it
 *  means the session input is the focused surface, anything else inside the chat
 *  counts as the timeline. */
export { PROMPT_SURFACE_SELECTOR }

/**
 * Which chat surface owns the focus event. Uses the shared shape check because
 * ChatBody also runs inside auxiliary windows, whose elements come from another
 * realm and fail the main realm's `instanceof Element`.
 */
export function focusSurfaceFromEvent(
  target: EventTarget | null,
): 'prompt' | 'timeline' | undefined {
  if (!isElementLike(target)) return undefined
  return target.closest(PROMPT_SURFACE_SELECTOR) ? 'prompt' : 'timeline'
}

/**
 * The deepest card under the pointer. `data-sticky-key` wins over
 * `data-timeline-key`: a sub-agent child carries only the former, while a
 * top-level slot carries both with the same value. The returned key may be
 * composite (`t:parent/t:child`) — every consumer resolves it through
 * `findByStickyKey`, which walks the segments.
 */
export function slotKeyFromEvent(target: EventTarget | null): string | undefined {
  if (!isElementLike(target)) return undefined
  const el = target.closest('[data-sticky-key], [data-timeline-key]')
  if (!el) return undefined
  return el.getAttribute('data-sticky-key') ?? el.getAttribute('data-timeline-key') ?? undefined
}

/**
 * Describe the card behind `slotKey` in the shape the timeline menu's `when`
 * clauses gate on. `undefined` when the key resolves to nothing — a stale key
 * (the card was trimmed out mid-stream) or the plan bar's pseudo key — and the
 * caller must then treat the click as "not on a card".
 *
 * Takes the resolved item rather than the timeline because the sticky bar only
 * holds its own message, not the whole timeline; the caller resolves the item
 * with `findByStickyKey` (ChatBody) or already has it (the bar).
 *
 * `collapsed` is passed in by the caller so both hosts read the one shared
 * override store (the widget's `isSlotCollapsed`) instead of a local fallback.
 */
export function describeAcpChatSlot(
  item: TimelineItem | AcpChildItem | undefined,
  slotKey: string,
  collapsed: boolean,
): AcpChatSlot | undefined {
  if (item === undefined) return undefined
  const message = item.kind === 'message' ? item.message : undefined
  const autoRetry = message !== undefined && isAutoRetryMessage(message)
  // A message or tool call folds; compaction / resurrection / auto-retry are
  // single-line status cards with no body to fold. The auto-retry row also has
  // no capturable body, so it must not offer whole-message image capture.
  const card = (item.kind === 'message' && !autoRetry) || item.kind === 'toolCall'
  const call = item.kind === 'toolCall' ? item.call : undefined
  const messageId =
    message !== undefined && message.role === 'user' && !autoRetry ? message.messageId : undefined
  const compactionAnchor =
    item.kind === 'compaction' && item.compaction.phase === 'success'
      ? item.compaction.forkAnchor
      : undefined
  // Only a whole-file write (Write / add file) has a read affordance of its own.
  // Same rule as the card header's inline button, reached from the path instead
  // of the resolved URI: only the basename decides, so the two agree even when a
  // remote workspace would resolve the path to another scheme.
  const createdPath = call !== undefined ? createdFilePath(call) : undefined
  return {
    slotKey,
    messageId,
    compactionAnchor,
    card,
    message: item.kind === 'message' && !autoRetry,
    collapsed: card ? collapsed : false,
    userMessage: messageId !== undefined,
    subAgent: call !== undefined && (call.children?.length ?? 0) > 0,
    nested: slotKey.includes('/'),
    createdFile:
      createdPath === undefined ? undefined : isPreviewablePath(createdPath) ? 'preview' : 'open',
  }
}
