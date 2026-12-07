/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for timelineCollapse — per-kind collapse defaults, override resolution, and the
 *  at-most-one-open rule for sub-agent cards.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { CollapseMode } from '../../../services/acp/session/acpChatViewStateCache.js'
import type {
  AcpChildItem,
  AcpMessage,
  AcpToolCall,
  TimelineItem,
} from '../../../services/acp/session/acpSession.js'
import {
  collectTimelineRows,
  defaultCollapsed,
  foldedAncestorKeys,
  isAutoRetryMessage,
  isChildItemVisible,
  isCollapsibleItem,
  isErrorMessage,
  isMessageRendered,
  isSubagentCard,
  isSubagentSlot,
  isUserAuthoredTurn,
  resolveCollapsed,
  subtreeCardKeys,
  visibleFocusKey,
  type CollapseState,
} from '../timelineCollapse.js'

function makeCall(overrides: Partial<AcpToolCall>): AcpToolCall {
  return {
    id: 't1',
    title: 'a tool call',
    kind: 'other',
    status: 'completed',
    text: '',
    blocks: [],
    diffs: [],
    ...overrides,
  }
}

function toolCallItem(call: AcpToolCall): TimelineItem {
  return { kind: 'toolCall', id: call.id, call } as TimelineItem
}

const collapseState = (
  mode: CollapseMode,
  overrides: ReadonlyArray<readonly [string, boolean]> = [],
  openSubagent: string | null = null,
) => ({ mode, overrides: new Map(overrides), openSubagent })

const agentResult = toolCallItem(
  makeCall({
    kind: 'edit',
    title: 'Saved Explore result: 20260829-sess-agent.md',
    diffs: [
      {
        path: '/repo/.claude/explore-results/20260829-sess-agent.md',
        oldText: '',
        newText: '# Explore subagent result\n',
      },
    ],
  }),
)

const createdSourceFile = toolCallItem(
  makeCall({
    kind: 'edit',
    title: 'Write newModule.ts',
    diffs: [{ path: '/repo/src/newModule.ts', oldText: '', newText: 'export const a = 1\n' }],
  }),
)

const trimmedEdit = toolCallItem(
  makeCall({
    kind: 'edit',
    title: 'Write newModule.ts',
    memoryTrimmed: true,
    diffs: [{ path: '/repo/src/newModule.ts', oldText: '', newText: '' }],
  }),
)

const ordinaryEdit = toolCallItem(
  makeCall({
    kind: 'edit',
    title: 'Edit foo.ts',
    diffs: [{ path: '/repo/src/foo.ts', oldText: 'a', newText: 'b' }],
  }),
)

// AskUserQuestion / elicitation-backed record: the question and the user's
// answer live in the body, so the card opens by default.
const questionCard = toolCallItem(
  makeCall({
    id: 'ask',
    title: 'Asking for your input',
    kind: 'other',
    requiresUserDecision: true,
  }),
)

// A sub-agent chain two levels deep, the shape the ancestor-walking helpers are
// tested against: a user message, then a Task card whose sub-agent timeline holds
// a message and a nested Task card. Every Task card is kind 'other', so it is
// folded under the default mode.
const childMessage = (id: string): AcpChildItem => ({
  kind: 'message',
  id,
  message: { id, role: 'agent', text: id, blocks: [], streaming: false },
})

const nestedTask = (id: string, children: readonly AcpChildItem[]): AcpChildItem => ({
  kind: 'toolCall',
  id,
  call: makeCall({ id, kind: 'other', children }),
})

const taskCard = makeCall({
  id: 'task',
  kind: 'other',
  children: [childMessage('sm1'), nestedTask('sub', [childMessage('sm2')])],
})

// Same shape as `childMessage`, but with content: an empty message draws no row
// at all, so the visible-row fixtures need one that does.
const visibleChild = (id: string): AcpChildItem => ({
  kind: 'message',
  id,
  message: { id, role: 'agent', text: id, blocks: [{ type: 'text', text: id }], streaming: false },
})

const subAgentTimeline: readonly TimelineItem[] = [
  {
    kind: 'message',
    id: 'u',
    message: { id: 'u', role: 'user', text: 'hi', blocks: [], streaming: false },
  },
  toolCallItem(taskCard),
]

const nestedKey = 't:task/t:sub/m:sm2'

const messageItem = (id: string, text: string): TimelineItem => ({
  kind: 'message',
  id,
  message: { id, role: 'agent', text, blocks: [{ type: 'text', text }], streaming: false },
})

describe('defaultCollapsed', () => {
  it('folds a sub-agent result document even though it is an edit card', () => {
    expect(defaultCollapsed(agentResult, 'default')).toBe(true)
  })

  it('folds a whole-file write of any file type', () => {
    expect(defaultCollapsed(createdSourceFile, 'default')).toBe(true)
  })

  it('keeps a memory-trimmed edit card expanded (blanked oldText is not a create)', () => {
    expect(defaultCollapsed(trimmedEdit, 'default')).toBe(false)
  })

  it('keeps an ordinary edit card expanded', () => {
    expect(defaultCollapsed(ordinaryEdit, 'default')).toBe(false)
  })

  it('keeps switch_mode expanded and folds read/search', () => {
    expect(defaultCollapsed(toolCallItem(makeCall({ kind: 'switch_mode' })), 'default')).toBe(false)
    expect(defaultCollapsed(toolCallItem(makeCall({ kind: 'read' })), 'default')).toBe(true)
    expect(defaultCollapsed(toolCallItem(makeCall({ kind: 'search' })), 'default')).toBe(true)
  })

  it('keeps a user-decision (question) card expanded under the smart fold modes', () => {
    expect(defaultCollapsed(questionCard, 'default')).toBe(false)
    expect(defaultCollapsed(questionCard, 'hideThinking')).toBe(false)
    expect(defaultCollapsed(questionCard, 'onlyMessage')).toBe(false)
  })

  it('lets the explicit modes win over the question card default too', () => {
    expect(defaultCollapsed(questionCard, 'collapsed')).toBe(true)
    expect(defaultCollapsed(questionCard, 'expanded')).toBe(false)
  })

  it('lets the explicit modes win over every per-kind default', () => {
    expect(defaultCollapsed(agentResult, 'expanded')).toBe(false)
    expect(defaultCollapsed(ordinaryEdit, 'collapsed')).toBe(true)
  })

  it('keeps the smart per-kind folding under hideThinking / onlyMessage', () => {
    expect(defaultCollapsed(agentResult, 'hideThinking')).toBe(true)
    expect(defaultCollapsed(ordinaryEdit, 'hideThinking')).toBe(false)
    expect(defaultCollapsed(agentResult, 'onlyMessage')).toBe(true)
    expect(defaultCollapsed(ordinaryEdit, 'onlyMessage')).toBe(false)
  })

  it('folds an error row in every mode, so raw provider text never floods an expanded view', () => {
    const errorRow = messageItem('err', 'API Error: 400 upstream: {"error":{"code":400}}')
    const modes: CollapseMode[] = [
      'default',
      'hideThinking',
      'onlyMessage',
      'expanded',
      'collapsed',
    ]
    for (const mode of modes) expect(defaultCollapsed(errorRow, mode)).toBe(true)
  })
})

describe('isErrorMessage', () => {
  it('recognises the renderer sentinel', () => {
    expect(
      isErrorMessage({
        id: 'e',
        role: 'agent',
        text: '[error] boom',
        blocks: [{ type: 'text', text: '[error] boom' }],
        streaming: false,
      }),
    ).toBe(true)
  })

  it('recognises an upstream envelope that arrives without the sentinel', () => {
    expect(
      isErrorMessage({
        id: 'e',
        role: 'agent',
        text: 'API Error: 400 upstream: {"error":{"code":400}}',
        blocks: [],
        streaming: false,
      }),
    ).toBe(true)
  })

  it('leaves an ordinary agent reply that merely mentions an API error alone', () => {
    expect(
      isErrorMessage({
        id: 'e',
        role: 'agent',
        text: 'The request failed with API Error: 400 earlier, but retrying worked.',
        blocks: [],
        streaming: false,
      }),
    ).toBe(false)
  })

  it('never treats a user message as an error', () => {
    expect(
      isErrorMessage({
        id: 'u',
        role: 'user',
        text: '[error] quoted from the log',
        blocks: [],
        streaming: false,
      }),
    ).toBe(false)
  })
})

describe('resolveCollapsed', () => {
  it('lets a per-item override win over the folded default', () => {
    const state = collapseState('default', [['t:t1', false]])
    expect(resolveCollapsed('t:t1', agentResult, state)).toBe(false)
  })

  it('falls back to the default when no override exists for the key', () => {
    const state = collapseState('default')
    expect(resolveCollapsed('t:t1', agentResult, state)).toBe(true)
  })

  it('keeps a manually folded question card folded', () => {
    expect(resolveCollapsed('t:ask', questionCard, collapseState('default'))).toBe(false)
    expect(
      resolveCollapsed('t:ask', questionCard, collapseState('default', [['t:ask', true]])),
    ).toBe(true)
  })
})

describe('isSubagentCard / isSubagentSlot', () => {
  it('counts a card the fork stamped as a sub-agent parent', () => {
    expect(isSubagentCard(toolCallItem(makeCall({ subagent: true })))).toBe(true)
  })

  it('counts a card that carries a sub-agent timeline without the stamp (replay)', () => {
    expect(isSubagentCard(toolCallItem(taskCard))).toBe(true)
  })

  it('ignores ordinary cards, including one with an empty child list', () => {
    expect(isSubagentCard(ordinaryEdit)).toBe(false)
    expect(isSubagentCard(toolCallItem(makeCall({ children: [] })))).toBe(false)
    expect(isSubagentCard(childMessage('sm1'))).toBe(false)
  })

  it('treats a nested card as content, never as a card of its own', () => {
    const nested = nestedTask('sub', [childMessage('sm2')])
    expect(isSubagentCard(nested)).toBe(true)
    expect(isSubagentSlot('t:task/t:sub', nested)).toBe(false)
    expect(isSubagentSlot('t:task', toolCallItem(taskCard))).toBe(true)
  })
})

describe('sub-agent exclusivity', () => {
  const item = toolCallItem(taskCard)

  it('keeps an undesignated sub-agent card folded whatever the mode says', () => {
    expect(resolveCollapsed('t:task', item, collapseState('default'))).toBe(true)
    expect(resolveCollapsed('t:task', item, collapseState('expanded'))).toBe(true)
    expect(resolveCollapsed('t:task', item, collapseState('collapsed'))).toBe(true)
  })

  it('opens the designated card — and only from the designation', () => {
    expect(resolveCollapsed('t:task', item, collapseState('default', [], 't:task'))).toBe(false)
    expect(resolveCollapsed('t:task', item, collapseState('expanded', [], 't:task'))).toBe(false)
  })

  it('lets a designation beat an explicit override', () => {
    // Nothing writes overrides for sub-agent slots any more; a stale one must not
    // be able to fold the card the user has open.
    expect(
      resolveCollapsed('t:task', item, collapseState('expanded', [['t:task', true]], 't:task')),
    ).toBe(false)
  })

  it('opens the same card under a different designation', () => {
    expect(resolveCollapsed('t:task', item, collapseState('default', [], 't:other'))).toBe(true)
  })

  it('leaves nested cards on the ordinary override / mode path', () => {
    const nested = nestedTask('sub', [childMessage('sm2')])
    const key = 't:task/t:sub'
    expect(resolveCollapsed(key, nested, collapseState('default', [], 't:task'))).toBe(true)
    expect(resolveCollapsed(key, nested, collapseState('default', [[key, false]], 't:task'))).toBe(
      false,
    )
  })
})

describe('foldedAncestorKeys', () => {
  it('lists every folded ancestor of a nested key, outermost first', () => {
    expect(foldedAncestorKeys(subAgentTimeline, nestedKey, collapseState('default'))).toEqual([
      't:task',
      't:task/t:sub',
    ])
  })

  it('skips ancestors that are already expanded', () => {
    // The Task card is opened by designating it, its nested card by an override —
    // the two mechanisms that can unfold anything on this path.
    const state = collapseState('default', [['t:task/t:sub', false]], 't:task')
    expect(foldedAncestorKeys(subAgentTimeline, nestedKey, state)).toEqual([])
  })

  it('reports the folded prefix that an explicit mode leaves standing', () => {
    const state = collapseState('collapsed', [], 't:task')
    expect(foldedAncestorKeys(subAgentTimeline, nestedKey, state)).toEqual(['t:task/t:sub'])
  })

  it('returns nothing for a top-level key — it has no ancestors to unfold', () => {
    expect(foldedAncestorKeys(subAgentTimeline, 't:task', collapseState('default'))).toEqual([])
  })

  // The target's own fold is not the caller's business: a folded card still
  // renders its header row, which is exactly where the reveal lands.
  it('leaves a folded target itself alone', () => {
    const state = collapseState('default', [], 't:task')
    expect(foldedAncestorKeys(subAgentTimeline, 't:task/t:sub', state)).toEqual([])
  })

  it('returns nothing when the key resolves to no item', () => {
    const state = collapseState('default')
    expect(foldedAncestorKeys(subAgentTimeline, 't:task/m:gone', state)).toEqual([])
    expect(foldedAncestorKeys(subAgentTimeline, 't:gone/m:sm1', state)).toEqual([])
  })
})

describe('visibleFocusKey', () => {
  it('converges a nested key onto its outermost folded ancestor', () => {
    expect(visibleFocusKey(subAgentTimeline, nestedKey, collapseState('default'))).toBe('t:task')
  })

  it('converges onto the folded ancestor nearest the key, not the outermost', () => {
    const state = collapseState('default', [], 't:task')
    expect(visibleFocusKey(subAgentTimeline, nestedKey, state)).toBe('t:task/t:sub')
  })

  it('keeps an unblocked nested key as-is', () => {
    const state = collapseState('default', [['t:task/t:sub', false]], 't:task')
    expect(visibleFocusKey(subAgentTimeline, nestedKey, state)).toBe(nestedKey)
  })

  it('keeps a stale key untouched — the caller decides what to do with it', () => {
    expect(visibleFocusKey(subAgentTimeline, 't:gone/m:sm1', collapseState('default'))).toBe(
      't:gone/m:sm1',
    )
  })
})

describe('subtreeCardKeys', () => {
  it('lists a card and its descendants in pre-order, with composite keys', () => {
    expect(subtreeCardKeys(subAgentTimeline, 't:task')).toEqual([
      't:task',
      't:task/m:sm1',
      't:task/t:sub',
      't:task/t:sub/m:sm2',
    ])
  })

  it('starts from a nested card when that is the target', () => {
    expect(subtreeCardKeys(subAgentTimeline, 't:task/t:sub')).toEqual([
      't:task/t:sub',
      't:task/t:sub/m:sm2',
    ])
  })

  it('returns just the card itself when it has no children', () => {
    expect(subtreeCardKeys(subAgentTimeline, 'm:u')).toEqual(['m:u'])
    expect(subtreeCardKeys(subAgentTimeline, 't:task/m:sm1')).toEqual(['t:task/m:sm1'])
  })

  it('returns nothing for keys that resolve to no item', () => {
    // PLAN_SLOT_KEY never resolves — the pinned plan bar is not a timeline item.
    expect(subtreeCardKeys(subAgentTimeline, 'p:plan')).toEqual([])
    expect(subtreeCardKeys(subAgentTimeline, 't:gone')).toEqual([])
    expect(subtreeCardKeys(subAgentTimeline, 't:task/m:gone')).toEqual([])
  })
})

describe('isCollapsibleItem', () => {
  const autoRetryTurn: TimelineItem = {
    kind: 'message',
    id: 'ar',
    message: {
      id: 'ar',
      role: 'user',
      text: '继续',
      blocks: [{ type: 'text', text: '继续' }],
      streaming: false,
      autoRetry: true,
    },
  }

  it('folds message and tool-call cards', () => {
    expect(isCollapsibleItem(agentResult)).toBe(true)
    expect(isCollapsibleItem(visibleChild('sm1'))).toBe(true)
  })

  it('leaves the single-line status cards out', () => {
    for (const kind of ['compaction', 'resurrection'] as const) {
      const item = { kind, id: kind, [kind]: {} } as unknown as TimelineItem
      expect(isCollapsibleItem(item)).toBe(false)
    }
    expect(isCollapsibleItem(autoRetryTurn)).toBe(false)
  })
})

describe('auto-retry turns', () => {
  const turn = (autoRetry?: true): Extract<TimelineItem, { kind: 'message' }> => ({
    kind: 'message',
    id: 'm1',
    message: {
      id: 'm1',
      role: 'user',
      text: '继续',
      blocks: [{ type: 'text', text: '继续' }],
      streaming: false,
      ...(autoRetry === true ? { autoRetry: true } : {}),
    },
  })

  it('recognises the recovery continuation on user messages only', () => {
    expect(isAutoRetryMessage(turn(true).message as AcpMessage)).toBe(true)
    expect(isAutoRetryMessage(turn().message as AcpMessage)).toBe(false)
    expect(
      isAutoRetryMessage({
        id: 'a1',
        role: 'agent',
        text: '继续',
        blocks: [],
        streaming: false,
      }),
    ).toBe(false)
  })

  it('does not treat a continuation as a user-authored turn', () => {
    expect(isUserAuthoredTurn(turn())).toBe(true)
    expect(isUserAuthoredTurn(turn(true))).toBe(false)
    expect(isUserAuthoredTurn(agentResult)).toBe(false)
  })
})

describe('isMessageRendered', () => {
  const message = (blocks: AcpMessage['blocks'], streaming: boolean): AcpMessage => ({
    id: 'm',
    role: 'agent',
    text: 'm',
    blocks,
    streaming,
  })
  const text: AcpMessage['blocks'] = [{ type: 'text', text: 'visible' }]

  it('drops a settled message with no visible content at any depth', () => {
    expect(isMessageRendered(message([], false), false)).toBe(false)
    expect(isMessageRendered(message([], false), true)).toBe(false)
  })

  it('keeps a streaming top-level card so its caret still shows', () => {
    expect(isMessageRendered(message([], true), false)).toBe(true)
  })

  it('has no such exception inside a sub-agent card — no caret is drawn there', () => {
    expect(isMessageRendered(message([], true), true)).toBe(false)
  })

  it('keeps user messages and any message with visible content', () => {
    expect(isMessageRendered({ ...message([], false), role: 'user' }, true)).toBe(true)
    expect(isMessageRendered(message(text, false), true)).toBe(true)
  })
})

describe('isChildItemVisible', () => {
  const thoughtChild: AcpChildItem = {
    kind: 'message',
    id: 'th',
    message: {
      id: 'th',
      role: 'thought',
      text: 'thinking',
      blocks: [{ type: 'text', text: 'thinking' }],
      streaming: false,
    },
  }
  const errorChild: AcpChildItem = {
    kind: 'message',
    id: 'err',
    message: {
      id: 'err',
      role: 'agent',
      text: '[error] boom',
      blocks: [{ type: 'text', text: '[error] boom' }],
      streaming: false,
    },
  }
  const tool = (id: string, overrides: Partial<AcpToolCall> = {}): AcpChildItem => ({
    kind: 'toolCall',
    id,
    call: makeCall({ id, ...overrides }),
  })

  it('hides thought children only under hideThinking', () => {
    expect(isChildItemVisible(thoughtChild, 'hideThinking')).toBe(false)
    expect(isChildItemVisible(thoughtChild, 'default')).toBe(true)
    expect(isChildItemVisible(tool('read', { kind: 'read' }), 'hideThinking')).toBe(true)
  })

  it('hides thoughts, ordinary tools and empty messages under onlyMessage', () => {
    const failed = tool('read', { kind: 'read', status: 'failed' })
    expect(isChildItemVisible(thoughtChild, 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(failed, 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(childMessage('empty'), 'onlyMessage')).toBe(false)
    expect(isChildItemVisible(visibleChild('sm'), 'onlyMessage')).toBe(true)
  })

  it('keeps key cards and sub-agent cards under onlyMessage', () => {
    expect(isChildItemVisible(tool('plan', { kind: 'switch_mode' }), 'onlyMessage')).toBe(true)
    expect(isChildItemVisible(tool('ask', { requiresUserDecision: true }), 'onlyMessage')).toBe(
      true,
    )
    expect(isChildItemVisible(nestedTask('sub', [visibleChild('deep')]), 'onlyMessage')).toBe(true)
    expect(isChildItemVisible(errorChild, 'onlyMessage')).toBe(true)
  })
})

describe('collectTimelineRows', () => {
  // A task card holding a rendered message, an empty one, and a nested task card
  // — every card folded unless an override says otherwise.
  const rowsTimeline: readonly TimelineItem[] = [
    {
      kind: 'message',
      id: 'u',
      message: {
        id: 'u',
        role: 'user',
        text: 'hi',
        blocks: [{ type: 'text', text: 'hi' }],
        streaming: false,
      },
    },
    toolCallItem(
      makeCall({
        id: 'task',
        kind: 'other',
        children: [
          visibleChild('sm1'),
          childMessage('sm2'),
          nestedTask('sub', [visibleChild('sm3')]),
        ],
      }),
    ),
    {
      kind: 'message',
      id: 'tail',
      message: {
        id: 'tail',
        role: 'agent',
        text: 'tail',
        blocks: [{ type: 'text', text: 'tail' }],
        streaming: false,
      },
    },
  ]
  const folded = collapseState('default')
  const keys = (state: CollapseState): string[] =>
    collectTimelineRows(rowsTimeline, state).map((row) => row.key)

  it('lists the top-level slots in order while every card stays folded', () => {
    expect(keys(folded)).toEqual(['m:u', 't:task', 'm:tail'])
    expect(collectTimelineRows(rowsTimeline, folded).every((row) => row.rendered)).toBe(true)
  })

  it('splices a folded card’s children in right after its own row', () => {
    // The task card itself opens by designation — a top-level sub-agent slot
    // reads the single-slot pointer, never an override. The nested card inside
    // it is an ordinary card, so that one takes an override.
    const state = collapseState('default', [['t:task/t:sub', false]], 't:task')
    expect(keys(state)).toEqual([
      'm:u',
      't:task',
      't:task/m:sm1',
      't:task/m:sm2',
      't:task/t:sub',
      't:task/t:sub/m:sm3',
      'm:tail',
    ])
  })

  it('reports the nesting depth of every row', () => {
    const state = collapseState('default', [], 't:task')
    expect(collectTimelineRows(rowsTimeline, state)).toEqual([
      { key: 'm:u', depth: 0, rendered: true },
      { key: 't:task', depth: 0, rendered: true },
      { key: 't:task/m:sm1', depth: 1, rendered: true },
      { key: 't:task/m:sm2', depth: 1, rendered: false },
      { key: 't:task/t:sub', depth: 1, rendered: true },
      { key: 'm:tail', depth: 0, rendered: true },
    ])
  })

  // The row stays in the sequence so it can hold the focus key; the flag is what
  // keeps the keyboard off it.
  it('keeps a child that draws nothing, flagged as not rendered', () => {
    const state = collapseState('default', [], 't:task')
    const row = collectTimelineRows(rowsTimeline, state).find((it) => it.key === 't:task/m:sm2')
    expect(row?.rendered).toBe(false)
  })

  it('flags a settled top-level message with no content too', () => {
    const state = collapseState('default')
    const blank: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'e',
        message: { id: 'e', role: 'agent', text: '', blocks: [], streaming: false },
      },
    ]
    expect(collectTimelineRows(blank, state)).toEqual([{ key: 'm:e', depth: 0, rendered: false }])
  })

  it('splices the pinned plan bar in after its anchor row', () => {
    const rows = collectTimelineRows(rowsTimeline, folded, { key: 'p:plan', afterKey: 'm:u' })
    expect(rows.map((row) => row.key)).toEqual(['m:u', 'p:plan', 't:task', 'm:tail'])
    expect(rows[1]).toEqual({ key: 'p:plan', depth: 0, rendered: true })
  })

  it('prepends the pinned row when the anchor is missing', () => {
    expect(keys(folded)).not.toContain('p:plan')
    const rows = collectTimelineRows(rowsTimeline, folded, { key: 'p:plan', afterKey: null })
    expect(rows.map((row) => row.key)).toEqual(['p:plan', 'm:u', 't:task', 'm:tail'])
    const stale = collectTimelineRows(rowsTimeline, folded, { key: 'p:plan', afterKey: 'm:gone' })
    expect(stale.map((row) => row.key)).toEqual(['p:plan', 'm:u', 't:task', 'm:tail'])
  })

  it('returns an empty sequence for an empty timeline', () => {
    expect(collectTimelineRows([], folded)).toEqual([])
  })

  it('skips nested items the onlyMessage mode hides', () => {
    const task = toolCallItem(
      makeCall({
        id: 'task',
        kind: 'other',
        children: [
          visibleChild('sm'),
          {
            kind: 'message',
            id: 'th',
            message: {
              id: 'th',
              role: 'thought',
              text: 'thinking',
              blocks: [{ type: 'text', text: 'thinking' }],
              streaming: false,
            },
          },
          { kind: 'toolCall', id: 'read', call: makeCall({ id: 'read', kind: 'read' }) },
          nestedTask('sub', [visibleChild('deep')]),
          { kind: 'toolCall', id: 'plan', call: makeCall({ id: 'plan', kind: 'switch_mode' }) },
          childMessage('empty'),
        ],
      }),
    )
    const state = collapseState('onlyMessage', [], 't:task')
    expect(collectTimelineRows([task], state).map((row) => row.key)).toEqual([
      't:task',
      't:task/m:sm',
      't:task/t:sub',
      't:task/t:plan',
    ])
  })
})
