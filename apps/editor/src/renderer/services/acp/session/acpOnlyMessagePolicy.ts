/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure onlyMessage / collapse predicates shared by the session view model
 *  (trim priority + replay degradation) and the workbench timeline. Kept free of
 *  workbench imports so the service layer can depend on it without a cycle.
 *--------------------------------------------------------------------------------------------*/

import { parseAcpErrorText } from '@universe-editor/acp-view-model'
import type { CollapseMode } from './acpChatViewStateCache.js'
import type { AcpChildItem, AcpMessage } from './acpSessionModel.js'
import { hasVisibleMessageContent } from './acpSessionContent.js'

export interface ToolCallKeepShape {
  readonly kind?: string | null | undefined
  readonly subagent?: boolean | null | undefined
  readonly children?: readonly unknown[] | null | undefined
  readonly requiresUserDecision?: boolean | null | undefined
}

/** 0 = thought, 1 = ordinary tool card, 2 = onlyMessage-visible content. */
export type TrimTier = 0 | 1 | 2

export const TRIM_TIERS: readonly TrimTier[] = [0, 1, 2]

/**
 * The fork stamps `subagent` on the spawning tool call, but a call that only
 * carries children counts too — history replay of an older session may omit the
 * stamp, and children are what actually fold inside the card.
 */
export function isSubagentCall(call: ToolCallKeepShape): boolean {
  return call.subagent === true || (call.children?.length ?? 0) > 0
}

/** Cards `onlyMessage` keeps regardless of kind — the same set at every depth. */
export function isAlwaysKeptToolCall(call: ToolCallKeepShape): boolean {
  return isSubagentCall(call) || call.kind === 'switch_mode' || call.requiresUserDecision === true
}

/**
 * Whether a message draws a row at all — the two render sites drop a settled
 * message with no visible content (an agent's empty/whitespace thought
 * turn-marker). Mirrors them exactly: a top-level card keeps a streaming first
 * frame so the caret shows before its first chunk lands, whereas a `nested`
 * sub-agent message has no caret frame to keep.
 */
export function isMessageRendered(message: AcpMessage, nested: boolean): boolean {
  if (message.role === 'user') return true
  if (hasVisibleMessageContent(message.blocks)) return true
  return !nested && message.streaming
}

export function isErrorMessage(message: AcpMessage): boolean {
  if (message.role !== 'agent') return false
  return (
    message.text.trimStart().startsWith('[error]') || parseAcpErrorText(message.text) !== undefined
  )
}

/** Whether `mode` removes any card *inside* a sub-agent timeline. */
export function hidesNestedContent(mode: CollapseMode): boolean {
  return mode === 'hideThinking' || mode === 'onlyMessage'
}

/**
 * Whether a sub-agent child draws a row under `mode` — the nesting-depth half of
 * the display policy. Shared by rendering, keyboard rows, outline, and focus
 * convergence so none of them can drift; the top-level equivalent is
 * `selectTimelineForDisplay` in timelineDisplay.ts.
 */
export function isChildItemVisible(item: AcpChildItem, mode: CollapseMode): boolean {
  switch (mode) {
    case 'default':
    case 'collapsed':
    case 'expanded':
      return true
    case 'hideThinking':
      return item.kind !== 'message' || item.message.role !== 'thought'
    case 'onlyMessage':
      if (item.kind === 'message') {
        if (item.message.role === 'thought') return false
        if (isErrorMessage(item.message)) return true
        // No caret is drawn inside a sub-agent card, so a streaming first frame
        // gets no exception here (see isMessageRendered).
        return isMessageRendered(item.message, true)
      }
      return isAlwaysKeptToolCall(item.call)
  }
}

/** Trim priority of a message; undefined means it is never released (user anchor). */
export function messageTrimTier(message: Pick<AcpMessage, 'role'>): TrimTier | undefined {
  if (message.role === 'thought') return 0
  if (message.role === 'user') return undefined
  return 2
}

/** Trim priority of a tool card body; tier 2 is exactly the onlyMessage keep-set. */
export function toolCallTrimTier(call: ToolCallKeepShape): TrimTier {
  return isAlwaysKeptToolCall(call) ? 2 : 1
}

export function childItemTrimTier(item: AcpChildItem): TrimTier | undefined {
  return item.kind === 'message' ? messageTrimTier(item.message) : toolCallTrimTier(item.call)
}
