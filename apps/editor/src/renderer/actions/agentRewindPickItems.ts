/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Quick-pick item builder for the rewind / fork message pickers. Only user
 *  turns carrying an agent-side `messageId` can be used as anchors; auto-retry
 *  "continue" turns are deliberately excluded (they have no user-authored text
 *  to edit-and-retry), and a fork may not target the first user turn because
 *  there is no predecessor to slice at.
 *--------------------------------------------------------------------------------------------*/

import { localize, type IQuickPickItem } from '@universe-editor/platform'
import type { AcpCompaction, TimelineItem } from '../services/acp/session/acpSession.js'
import type { AcpMessage } from '../services/acp/session/acpSessionService.js'

export interface RewindPickItem extends IQuickPickItem {
  readonly messageId?: string
  readonly afterCompaction?: string
  readonly fromTip?: true
}

export const FORK_TIP_ITEM_ID = 'acp.fork.picker.tip'

const MAX_LABEL_CODE_POINTS = 120

/** Collapse a user turn into one line so a multi-line prompt cannot inflate the picker row. */
export function summarizeMessageText(text: string): string {
  const normalized = text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
  if (normalized.length === 0) {
    return localize('agent.rewind.picker.emptyMessage', '(empty message)')
  }
  const codePoints = Array.from(normalized)
  if (codePoints.length <= MAX_LABEL_CODE_POINTS) return normalized
  return `${codePoints.slice(0, MAX_LABEL_CODE_POINTS).join('')}…`
}

/**
 * Build the picker rows for a session's timeline.
 *
 * Rewind lists every usable user turn (rewinding to the first turn is valid —
 * it truncates the whole conversation). Fork adds a leading "from the end" row,
 * omits the first user turn (`session/fork` slices before the anchor, so the
 * first turn has no predecessor and the agent must refuse it), and — when the
 * timeline is supplied — lists each successful compaction card as a fork-after-
 * compaction entry in its timeline position.
 */
export function buildRewindPickItems(
  messages: readonly AcpMessage[],
  mode: 'rewind' | 'fork',
  timeline: readonly TimelineItem[] = [],
): RewindPickItem[] {
  const entries: RewindPickItem[] = []
  if (mode === 'fork') {
    entries.push({
      id: FORK_TIP_ITEM_ID,
      label: localize('agent.fork.picker.tip', 'From the end of the conversation (full history)'),
      description: localize(
        'agent.fork.picker.tipDescription',
        'Keeps every message, including the last turn',
      ),
      fromTip: true,
    })
  }

  const firstUserId = messages.find(
    (message) => message.role === 'user' && message.autoRetry !== true,
  )?.id
  let ordinal = 0
  const pushMessage = (message: AcpMessage): void => {
    if (message.role !== 'user' || message.autoRetry === true) return
    const messageId = message.messageId
    if (messageId === undefined || messageId.length === 0) return
    if (mode === 'fork' && message.id === firstUserId) return
    ordinal++
    entries.push({
      id: `msg:${messageId}`,
      leadingLabel: String(ordinal),
      label: summarizeMessageText(message.text),
      messageId,
    })
  }
  if (mode === 'rewind') {
    for (const message of messages) pushMessage(message)
    return entries
  }

  const byId = new Map(messages.map((message) => [message.id, message]))
  const seen = new Set<string>()
  for (const item of timeline) {
    if (item.kind === 'message') {
      const message = byId.get(item.message.id)
      if (message !== undefined) {
        seen.add(message.id)
        pushMessage(message)
      }
    } else if (
      item.kind === 'compaction' &&
      item.compaction.phase === 'success' &&
      item.compaction.forkAnchor !== undefined
    ) {
      entries.push(compactionEntry(item.compaction, item.compaction.forkAnchor))
    }
  }
  for (const message of messages) {
    if (!seen.has(message.id)) pushMessage(message)
  }
  return entries
}

function compactionEntry(compaction: AcpCompaction, anchor: string): RewindPickItem {
  const tokenChange =
    compaction.preTokens !== undefined && compaction.postTokens !== undefined
      ? localize('agent.fork.picker.compactionTokens', '{pre} → {post} tokens', {
          pre: formatPickerTokens(compaction.preTokens),
          post: formatPickerTokens(compaction.postTokens),
        })
      : undefined
  return {
    id: `compaction:${anchor}`,
    label: localize('agent.fork.picker.compaction', 'After compaction'),
    description:
      tokenChange !== undefined
        ? `${tokenChange} · ${localize('agent.fork.picker.compactionDescription', 'Keeps the compacted context up to here')}`
        : localize(
            'agent.fork.picker.compactionDescription',
            'Keeps the compacted context up to here',
          ),
    afterCompaction: anchor,
  }
}

function formatPickerTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
