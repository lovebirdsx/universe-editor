/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  buildRewindPickItems tests — anchor eligibility, the fork-only tip row and
 *  first-turn exclusion, ordinal labels, and single-line summaries.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { AcpMessage } from '../../services/acp/session/acpSessionService.js'
import type { TimelineItem } from '../../services/acp/session/acpSession.js'
import {
  buildRewindPickItems,
  FORK_TIP_ITEM_ID,
  summarizeMessageText,
  type RewindPickItem,
} from '../agentRewindPickItems.js'

function compactionItem(
  id: string,
  overrides: Partial<{
    phase: 'running' | 'success' | 'failed'
    forkAnchor: string | undefined
    preTokens: number
    postTokens: number
  }> = {},
): TimelineItem {
  return {
    kind: 'compaction',
    id,
    compaction: {
      phase: overrides.phase ?? 'success',
      ...(overrides.forkAnchor !== undefined ? { forkAnchor: overrides.forkAnchor } : {}),
      ...(overrides.preTokens !== undefined ? { preTokens: overrides.preTokens } : {}),
      ...(overrides.postTokens !== undefined ? { postTokens: overrides.postTokens } : {}),
    },
  } as unknown as TimelineItem
}

function message(overrides: Partial<AcpMessage> & { id: string }): AcpMessage {
  return {
    role: 'user',
    text: `text-${overrides.id}`,
    blocks: [],
    streaming: false,
    ...overrides,
  }
}

function items(...args: Parameters<typeof buildRewindPickItems>): RewindPickItem[] {
  return buildRewindPickItems(...args)
}

describe('buildRewindPickItems', () => {
  it('lists only user turns that carry a messageId and are not auto-retries', () => {
    const picked = items(
      [
        message({ id: 'm0', role: 'agent', messageId: 'agent-id' }),
        message({ id: 'm1', messageId: 'u1' }),
        message({ id: 'm2' }),
        message({ id: 'm3', messageId: 'u3', autoRetry: true }),
        message({ id: 'm4', messageId: 'u4' }),
      ],
      'rewind',
    )
    expect(picked.map((item) => item.messageId)).toEqual(['u1', 'u4'])
    expect(picked.map((item) => item.leadingLabel)).toEqual(['1', '2'])
    expect(picked.map((item) => item.label)).toEqual(['text-m1', 'text-m4'])
  })

  it('keeps the first user turn for rewind', () => {
    const picked = items([message({ id: 'm1', messageId: 'u1' })], 'rewind')
    expect(picked.map((item) => item.messageId)).toEqual(['u1'])
  })

  it('prefixes the fork list with the tip row and skips the first user turn', () => {
    const picked = items(
      [
        message({ id: 'm1', messageId: 'u1' }),
        message({ id: 'm2', messageId: 'u2' }),
        message({ id: 'm3', messageId: 'u3' }),
      ],
      'fork',
    )
    expect(picked[0]?.id).toBe(FORK_TIP_ITEM_ID)
    expect(picked[0]?.fromTip).toBe(true)
    expect(picked.map((item) => item.messageId)).toEqual([undefined, 'u2', 'u3'])
    expect(picked.slice(1).map((item) => item.leadingLabel)).toEqual(['1', '2'])
  })

  it('does not skip a later turn when the first user turn is not eligible', () => {
    const picked = items([message({ id: 'm1' }), message({ id: 'm2', messageId: 'u2' })], 'fork')
    expect(picked.map((item) => item.messageId)).toEqual([undefined, 'u2'])
  })

  it('treats the first authored turn as the first turn when a continuation comes first', () => {
    const picked = items(
      [
        message({ id: 'm1', messageId: 'u1', autoRetry: true }),
        message({ id: 'm2', messageId: 'u2' }),
        message({ id: 'm3', messageId: 'u3' }),
      ],
      'fork',
    )
    expect(picked.map((item) => item.messageId)).toEqual([undefined, 'u3'])
  })

  it('returns an empty list when there is nothing to rewind to', () => {
    expect(items([message({ id: 'm1' })], 'rewind')).toEqual([])
  })

  it('interleaves successful compaction entries in fork timeline order', () => {
    const messages = [
      message({ id: 'm1', messageId: 'u1' }),
      message({ id: 'm2', messageId: 'u2', text: 'second turn' }),
      message({ id: 'm3', messageId: 'u3', text: 'third turn' }),
      message({ id: 'm4', messageId: 'u4', text: 'fourth turn' }),
    ]
    const timeline = [
      { kind: 'message', id: 'm1', message: messages[0] },
      { kind: 'message', id: 'm2', message: messages[1] },
      compactionItem('c1', { forkAnchor: 'anchor-1', preTokens: 120_000, postTokens: 12_000 }),
      { kind: 'message', id: 'm3', message: messages[2] },
      compactionItem('c2', { phase: 'failed', forkAnchor: 'anchor-failed' }),
      compactionItem('c3', { phase: 'success' }),
      { kind: 'message', id: 'm4', message: messages[3] },
    ] as unknown as readonly TimelineItem[]

    const picked = items(messages, 'fork', timeline)

    expect(picked.map((item) => item.id)).toEqual([
      FORK_TIP_ITEM_ID,
      'msg:u2',
      'compaction:anchor-1',
      'msg:u3',
      'msg:u4',
    ])
    const compaction = picked.find((item) => item.id === 'compaction:anchor-1')
    expect(compaction?.afterCompaction).toBe('anchor-1')
    expect(compaction?.description).toContain('120.0k → 12.0k tokens')
  })

  it('ignores compaction entries in rewind mode', () => {
    const messages = [message({ id: 'm1', messageId: 'u1' })]
    const timeline = [
      { kind: 'message', id: 'm1', message: messages[0] },
      compactionItem('c1', { forkAnchor: 'anchor-1' }),
    ] as unknown as readonly TimelineItem[]
    expect(items(messages, 'rewind', timeline).map((item) => item.id)).toEqual(['msg:u1'])
  })
})

describe('summarizeMessageText', () => {
  it('collapses whitespace and control characters into one line', () => {
    expect(summarizeMessageText('  first\n\nsecond\t\tthird  ')).toBe('first second third')
  })

  it('falls back to a placeholder for empty text', () => {
    expect(summarizeMessageText(' \n\t ')).toBe('(empty message)')
  })

  it('truncates by code point and appends an ellipsis', () => {
    const summary = summarizeMessageText('😀'.repeat(121))
    expect(Array.from(summary)).toHaveLength(121)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('leaves a 120-code-point summary untouched', () => {
    const text = 'a'.repeat(120)
    expect(summarizeMessageText(text)).toBe(text)
  })
})
