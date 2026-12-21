/*---------------------------------------------------------------------------------------------
 *  Replay ingestion budget: while a session replays its history (session/load
 *  or rewind), the resident cost of the replayed updates is tallied in UTF-16
 *  bytes. Past the budget the remaining updates are dropped instead of swelling
 *  the timeline (a restored multi-GB history was enough to OOM the renderer),
 *  and a system notice marks the truncation when the replay ends.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoopTelemetryService } from '@universe-editor/platform'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { AcpSession, replayHistoryOverflowNotice } from '../acpSession.js'
import { AcpResidentBudget } from '../acpResidentBudget.js'
import { REPLAY_INGESTION_BUDGET, VIEW_MODEL_OVERHEAD_FACTOR } from '../acpContentLimits.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'

// 4 KiB of wire content — small enough to overflow quickly; each text chunk
// costs 2× its character count in UTF-16 bytes (block + derived `text` copy),
// then the view-model overhead factor on top.
const TEST_BUDGET = 4096 * VIEW_MODEL_OVERHEAD_FACTOR

function createSession(replayIngestionBudget = TEST_BUDGET): AcpSession {
  return new AcpSession(
    's1',
    'claude-code',
    't',
    new NoopTelemetryService(),
    undefined,
    'default',
    undefined,
    undefined,
    new StubSessionChangeTracker(),
    undefined,
    false,
    undefined,
    undefined,
    false,
    replayIngestionBudget,
    undefined,
    undefined,
    undefined,
    undefined,
    // Private budget: replayed content is charged to the resident tally, which
    // must not reconcile against the process-wide default mid-test.
    new AcpResidentBudget(Number.MAX_SAFE_INTEGER),
  )
}

function agentTextChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function thoughtTextChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
}

function ordinaryToolCall(id: string, text: string): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: 'execute',
    kind: 'execute',
    status: 'in_progress',
    content: [],
    _meta: { terminal_output: { data: text } },
  }
}

function expectTallyMatchesMeasurement(s: AcpSession): void {
  const priv = s as unknown as { _residentBytes: number; _measureResidentBytes(): number }
  expect(priv._residentBytes).toBe(priv._measureResidentBytes())
}

describe('AcpSession — replay ingestion budget', () => {
  let session: AcpSession | undefined

  afterEach(() => {
    session?.dispose()
    session = undefined
    vi.restoreAllMocks()
  })

  it('exports a 256MB default budget', () => {
    expect(REPLAY_INGESTION_BUDGET).toBe(256 * 1024 * 1024)
  })

  it('drops replayed updates past the budget, warns with the tally, and marks the truncation', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    // 600 chars → 2400 wire bytes → 7200 charged: within the 12288 budget.
    session.applyUpdate(agentTextChunk('a'.repeat(600)))
    expect(session.messages.get()).toHaveLength(1)

    // 7200 + 7200 crosses the budget: this update and everything after it must
    // not land on the timeline.
    session.applyUpdate(agentTextChunk('b'.repeat(600)))
    session.applyUpdate(agentTextChunk('c'.repeat(50)))
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Edit',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'd'.repeat(50) } }],
    })
    expect(session.messages.get()).toHaveLength(1)
    expect(session.toolCalls.get()).toHaveLength(0)
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0]?.[0])).toContain('14400')

    session.endHistoryReplay()
    const messages = session.messages.get()
    expect(messages).toHaveLength(2)
    expect(messages[1]?.role).toBe('agent')
    expect(messages[1]?.text).toBe(replayHistoryOverflowNotice())
  })

  it('keeps counting dropped updates without warning twice', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    session.applyUpdate(agentTextChunk('a'.repeat(600)))
    session.applyUpdate(agentTextChunk('b'.repeat(600)))
    session.applyUpdate(agentTextChunk('c'.repeat(600)))
    expect(warn).toHaveBeenCalledOnce()
    expect(session.messages.get()).toHaveLength(1)
  })

  it('a replay within the budget keeps every update and adds no notice', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    session.applyUpdate(agentTextChunk('a'.repeat(100)))
    session.applyUpdate(agentTextChunk('b'.repeat(100)))
    session.endHistoryReplay()

    expect(warn).not.toHaveBeenCalled()
    const messages = session.messages.get()
    expect(messages).toHaveLength(1)
    expect(messages[0]?.text).toBe('a'.repeat(100) + 'b'.repeat(100))
  })

  it('degrades past a non-core overrun: drops thoughts, slims ordinary cards, keeps loading core', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    // 600 chars → 7200 charged core, within the 12288 budget.
    session.applyUpdate(agentTextChunk('a'.repeat(600)))
    // The thought (7200) pushes the total to 14400 > 12288: degraded, dropped.
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    // Another thought after degradation is also dropped without adding a message.
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    // An ordinary tool card becomes a slim shell instead of taking full content.
    session.applyUpdate(ordinaryToolCall('tc-1', 'x'.repeat(300)))
    // Core content still loads while the core ledger stays within budget.
    session.applyUpdate(agentTextChunk('b'.repeat(300)))
    session.endHistoryReplay()

    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0]?.[0])).toContain('dropping thoughts')
    expect(session.messages.get().some((m) => m.role === 'thought')).toBe(false)
    expect(session.messages.get().map((m) => m.text)).toEqual(['a'.repeat(600), 'b'.repeat(300)])

    const card = session.toolCalls.get()[0]
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.text).toBe('')
    expect(card?.blocks).toEqual([])
    expect(card?.status).toBe('in_progress')
    expect(session.messages.get().at(-1)?.text).not.toBe(replayHistoryOverflowNotice())
    expectTallyMatchesMeasurement(session)
  })

  it('drops core updates only once the core ledger itself exceeds the budget', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    // Two thoughts (7200 each) degrade the replay while the core ledger is 0.
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    // Core 7200 fits, core 14400 overflows → overflow notice at replay end.
    session.applyUpdate(agentTextChunk('a'.repeat(600)))
    session.applyUpdate(agentTextChunk('b'.repeat(600)))
    session.applyUpdate(agentTextChunk('c'.repeat(100)))
    session.endHistoryReplay()

    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[1]?.[0])).toContain('28800')
    const messages = session.messages.get()
    // The first thought (7200) fit before degradation and stayed; core `a`
    // (7200) still loaded; core `b` (14400 core total) overflowed and was dropped.
    expect(messages.some((m) => m.role === 'thought' && m.text === 't'.repeat(600))).toBe(true)
    expect(messages.find((m) => m.text === 'a'.repeat(600))?.role).toBe('agent')
    expect(messages.some((m) => m.text === 'b'.repeat(600))).toBe(false)
    expect(messages.at(-1)?.text).toBe(replayHistoryOverflowNotice())
  })

  it('slims a tool card shell: keeps affordances, drops text/blocks/rawInput, keeps diff paths', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))

    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-doc',
      title: 'Edit',
      kind: 'edit',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'x'.repeat(400) } },
        { type: 'diff', path: 'src/a.ts', oldText: 'o'.repeat(100), newText: 'n'.repeat(100) },
      ],
      rawInput: { command: 'secret' },
      locations: [{ path: 'src/a.ts', line: 3 }],
      _meta: { terminal_output: { data: 'raw '.repeat(100) } },
    } as SessionUpdate)
    session.endHistoryReplay()

    const card = session.toolCalls.get().find((c) => c.id === 'tc-doc')
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.title).toBe('Edit')
    expect(card?.kind).toBe('edit')
    expect(card?.status).toBe('completed')
    expect(card?.text).toBe('')
    expect(card?.blocks).toEqual([])
    expect(card?.rawInput).toBeUndefined()
    expect(card?.locations).toEqual([{ path: 'src/a.ts', line: 3 }])
    expect(card?.diffs).toHaveLength(1)
    expect(card?.diffs[0]?.path).toBe('src/a.ts')
    expect(card?.diffs[0]?.oldText).toBe('')
    expect(card?.diffs[0]?.newText).toBe('')
    expectTallyMatchesMeasurement(session)
  })

  it('replaces an already-resident ordinary card with a slim shell and keeps the tally exact', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()

    // Loads fully before the replay is over budget (600 chars → 3600 charged).
    session.applyUpdate(ordinaryToolCall('tc-existing', 'x'.repeat(600)))
    expect(session.toolCalls.get()[0]?.text).toBe('x'.repeat(600))
    expect(session.toolCalls.get()[0]?.memoryTrimmed).toBeUndefined()

    // Two thoughts degrade the replay; the existing card is slimmed on its next update.
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-existing',
      status: 'completed',
    })
    session.endHistoryReplay()

    const card = session.toolCalls.get().find((c) => c.id === 'tc-existing')
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.text).toBe('')
    expect(card?.blocks).toEqual([])
    expect(card?.status).toBe('completed')
    expectTallyMatchesMeasurement(session)
  })

  it('keeps a slim card when a later status update lands during degradation', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.applyUpdate(ordinaryToolCall('tc-1', 'x'.repeat(300)))
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
    })
    session.endHistoryReplay()

    const card = session.toolCalls.get()[0]
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.status).toBe('completed')
    expectTallyMatchesMeasurement(session)
  })

  it('upgrades a slim card to core when a later update marks it a key card', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.applyUpdate(ordinaryToolCall('tc-1', 'x'.repeat(300)))
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      _meta: { claudeCode: { subagent: true } },
    })
    session.endHistoryReplay()

    const card = session.toolCalls.get()[0]
    expect(card?.subagent).toBe(true)
    expect(card?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('does not slim or drop a compaction tool call during degradation', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmp-1',
      title: 'Compact conversation',
      kind: 'think',
      status: 'in_progress',
      content: [],
    })
    session.endHistoryReplay()

    expect(session.toolCalls.get()).toHaveLength(0)
    expect(session.timeline.get().some((it) => it.kind === 'compaction')).toBe(true)
  })

  it('treats a question first arriving as tool_call_update as core and marks requiresUserDecision', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))

    // First sighting is a tool_call_update (Claude v2 snapshot), not tool_call.
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'q-1',
      title: 'AskUserQuestion',
      kind: 'other',
      content: [{ type: 'content', content: { type: 'text', text: 'pick one' } }],
      _meta: { claudeCode: { toolName: 'AskUserQuestion' } },
    } as SessionUpdate)
    // A later meta-less update must stay core and keep the marker.
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'q-1',
      status: 'completed',
    })
    session.endHistoryReplay()

    const card = session.toolCalls.get().find((c) => c.id === 'q-1')
    expect(card?.requiresUserDecision).toBe(true)
    expect(card?.status).toBe('completed')
    expect(card?.memoryTrimmed).toBeUndefined()
    expect(card?.text).toContain('pick one')
  })

  it('keeps a core child message while slimming an ordinary child tool card', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))

    // Sub-agent parent is core and loads; its ordinary child tool is slimmed,
    // while a child reply stays intact.
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'parent',
      title: 'Agent',
      kind: 'think',
      status: 'in_progress',
      content: [],
      _meta: { claudeCode: { subagent: true } },
    } as SessionUpdate)
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'child-tool',
      title: 'execute',
      kind: 'execute',
      status: 'in_progress',
      content: [],
      _meta: {
        terminal_output: { data: 'x'.repeat(300) },
        claudeCode: { parentToolUseId: 'parent' },
      },
    } as SessionUpdate)
    session.applyUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'child reply' },
      _meta: { claudeCode: { parentToolUseId: 'parent' } },
    } as SessionUpdate)
    session.endHistoryReplay()

    const slot = session.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'parent')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected parent slot')
    const childTool = slot.call.children?.find((c) => c.id === 'child-tool')
    expect(childTool?.kind).toBe('toolCall')
    if (childTool?.kind !== 'toolCall') throw new Error('expected child tool slot')
    expect(childTool.call.memoryTrimmed).toBe(true)
    expect(childTool.call.text).toBe('')
    const childMessage = slot.call.children?.find((c) => c.id !== 'child-tool')
    expect(childMessage?.kind).toBe('message')
    if (childMessage?.kind !== 'message') throw new Error('expected child message slot')
    expect(childMessage.message.text).toBe('child reply')
    expect(childMessage.message.memoryTrimmed).toBeUndefined()
    expectTallyMatchesMeasurement(session)
  })

  it('carries existing diff paths into a slim tool_call_update', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-doc',
      title: 'Edit',
      kind: 'edit',
      status: 'in_progress',
      content: [{ type: 'diff', path: 'src/a.ts', oldText: null, newText: 'new' }],
    } as SessionUpdate)
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-doc',
      status: 'completed',
    })
    session.endHistoryReplay()

    const card = session.toolCalls.get().find((c) => c.id === 'tc-doc')
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.status).toBe('completed')
    expect(card?.diffs).toEqual([{ path: 'src/a.ts', oldText: '', newText: '' }])
  })

  it('slims an unabsorbed legacy compaction card like any ordinary tool card', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    // No native compaction slot exists to absorb this Claude compact call, so
    // it stays a legacy card (onlyMessage hides ordinary cards) and is slimmed.
    session.applyUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'compact-legacy',
      title: 'Compact',
      kind: 'think',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'failed: context too small' } }],
      _meta: { claudeCode: { toolName: 'compact' } },
    } as SessionUpdate)
    session.endHistoryReplay()

    const card = session.toolCalls.get().find((c) => c.id === 'compact-legacy')
    expect(card?.memoryTrimmed).toBe(true)
    expect(card?.text).toBe('')
    expect(session.timeline.get().some((it) => it.kind === 'compaction')).toBe(false)
  })

  it('resets degradation state on the next replay', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    session.applyUpdate(thoughtTextChunk('u'.repeat(600)))
    session.endHistoryReplay()

    session.beginHistoryReplay()
    session.applyUpdate(thoughtTextChunk('v'.repeat(100)))
    session.endHistoryReplay()

    const thoughts = session.messages.get().filter((m) => m.role === 'thought')
    expect(thoughts.some((m) => m.text === 'v'.repeat(100))).toBe(true)
  })

  it('live (non-replay) updates are budgeted separately and not dropped', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Live budget uses the 256MB default here, so this lands untrimmed.
    session.applyUpdate(agentTextChunk('a'.repeat(TEST_BUDGET * 4)))
    expect(session.messages.get()).toHaveLength(1)
    // No replay ever ran, so no replay-overflow notice either.
    session.endHistoryReplay()
    expect(session.messages.get()).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  })
})
