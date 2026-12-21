/*---------------------------------------------------------------------------------------------
 *  Live resident budget: outside of a history replay there is no ingest gate,
 *  so a long-running turn can accumulate hundreds of tool cards each retaining
 *  up to 1MB of terminal output. Once the tally passes the budget, heavy
 *  content is trimmed in place (card shell kept, a message keeps its opening as
 *  a preview, marked `memoryTrimmed`), so the newest output always lands and the
 *  renderer cannot OOM. Releases follow the onlyMessage priority tiers:
 *  thoughts first, then ordinary tool bodies, then core content — within a
 *  tier the `[4KB, 0]` passes prefer large releases before small ones — and
 *  **user messages are never released** — the opening prompt is the anchor the
 *  whole conversation is read against and a rounding error next to the tool
 *  output that actually fills the budget. Budgets are injected small so the
 *  trim path is exercised cheaply, and are expressed in overhead-adjusted bytes
 *  (wire bytes × VIEW_MODEL_OVERHEAD_FACTOR).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoopTelemetryService } from '@universe-editor/platform'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { AcpSession, type AcpChildItem } from '../acpSession.js'
import { AcpResidentBudget } from '../acpResidentBudget.js'
import {
  MAX_ORPHAN_PARENT_ENTRIES,
  MAX_TOOL_CALL_PARENT_ENTRIES,
  MESSAGE_TRIM_PREVIEW_CHARS,
  USER_PROMPT_MEDIA_CAP,
  VIEW_MODEL_OVERHEAD_FACTOR,
  estimateUpdateCost,
} from '../acpContentLimits.js'
import type { PromptImage } from '../../promptImage.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'

const LIVE_BUDGET = 2048 * VIEW_MODEL_OVERHEAD_FACTOR

function createSession(
  liveIngestionBudget = LIVE_BUDGET,
  residentBudget = new AcpResidentBudget(Number.MAX_SAFE_INTEGER),
): AcpSession {
  return new AcpSession(
    's1',
    'codex',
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
    256 * 1024 * 1024,
    liveIngestionBudget,
    undefined,
    undefined,
    undefined,
    // A private budget per session: these tests deliberately drive the resident
    // tally over budget, which would reconcile against — and trim — any other
    // session sharing the process-wide default.
    residentBudget,
  )
}

function terminalToolCall(id: string, text: string, subagent = false): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: 'execute',
    kind: subagent ? 'think' : 'execute',
    status: 'in_progress',
    content: [],
    _meta: {
      terminal_output: { data: text },
      ...(subagent ? { claudeCode: { subagent: true } } : {}),
    },
  }
}

function agentTextChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function thoughtTextChunk(text: string): SessionUpdate {
  return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }
}

/** A sub-agent tool call, nested onto `parentId` via the claudeCode meta bag. */
function childToolCall(parentId: string, id: string, text: string): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: 'execute',
    kind: 'execute',
    status: 'in_progress',
    content: [],
    _meta: { terminal_output: { data: text }, claudeCode: { parentToolUseId: parentId } },
  }
}

/** A sub-agent text chunk, nested onto `parentId` via the claudeCode meta bag. */
function childTextChunk(parentId: string, text: string): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    _meta: { claudeCode: { parentToolUseId: parentId } },
  }
}

/** The child *messages* folded under one parent card, in order. */
function childMessagesOf(s: AcpSession, parentId: string) {
  const slot = s.timeline.get().find((it) => it.kind === 'toolCall' && it.id === parentId)
  const children = slot?.kind === 'toolCall' ? (slot.call.children ?? []) : []
  return children.flatMap((c) => (c.kind === 'message' ? [c.message] : []))
}

/** An edit tool call carrying a single diff — the shape a sub-agent result
 *  document arrives in (the fork fakes one so the saved file shows up). */
function editToolCall(id: string, path: string, newText: string): SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: `Saved Explore result: ${path}`,
    kind: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path, oldText: null, newText }],
  }
}

/**
 * The budget's red line: the tally the trim decrements must agree with a fresh walk of
 * what the session actually holds. The tally is what the shared budget reads, so a
 * traversal that measured one structure and released another would keep reporting a
 * number nobody could ever reconcile — the session reads as under budget while the heap
 * keeps growing.
 */
function expectTallyMatchesMeasurement(s: AcpSession): void {
  const priv = s as unknown as { _residentBytes: number; _measureResidentBytes(): number }
  expect(priv._residentBytes).toBe(priv._measureResidentBytes())
}

describe('AcpSession — live resident budget', () => {
  let session: AcpSession | undefined

  afterEach(() => {
    session?.dispose()
    session = undefined
    vi.restoreAllMocks()
  })

  it('trims the oldest heavy tool card once over budget, keeping the newest intact', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 800 chars → 1600 wire bytes → 4800 charged each. Two cards = 9600 > 6144
    // → the oldest is trimmed.
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))
    session.applyUpdate(terminalToolCall('tc-b', 'y'.repeat(800)))

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expect(calls[0]?.text).toBe('')
    expect(calls[0]?.blocks).toHaveLength(0)
    expect(calls[0]?.title).toBe('execute')
    expect(calls[1]?.memoryTrimmed).toBeUndefined()
    expect(calls[1]?.text).toBe('y'.repeat(800))

    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0])).toContain('s1')
    expect(String(warn.mock.calls[0]?.[0])).toContain('4800')
  })

  it('keeps the sub-agent marker on a trimmed card', () => {
    // Two core cards over budget: the older one is released while its marker
    // survives — dropping it would flip its glyph back mid-run.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800), true))
    session.applyUpdate(terminalToolCall('tc-b', 'y'.repeat(800), true))

    const calls = session.toolCalls.get()
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expect(calls[0]?.subagent).toBe(true)
    expect(calls[1]?.memoryTrimmed).toBeUndefined()
  })

  it('keeps a trimmed sub-agent card’s run anchor and tally', () => {
    // A sub-agent keeps working long after its spawn card settles on the wire, so the
    // anchor is what the header clock runs on: losing it in the trim would silence the
    // badge until the fork reports the span — on exactly the long runs this card is
    // oldest for.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800), true))
    session.applyUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-a',
      _meta: {
        '_universe/subagentTiming': { startedAtMs: 5_000 },
        '_universe/subagentStats': { model: 'gpt-5.5-codex', inputTokens: 10, outputTokens: 2 },
      },
    } as SessionUpdate)
    session.applyUpdate(terminalToolCall('tc-b', 'y'.repeat(800), true))

    const card = session.toolCalls.get()[0]!
    expect(card.memoryTrimmed).toBe(true)
    expect(card.subagentRunStartedAt).toBe(5_000)
    expect(card.subagentStats?.model).toBe('gpt-5.5-codex')
    expect(card.durationMs).toBeUndefined()
  })

  it('keeps trimming the oldest card until the tally is back under budget', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))
    session.applyUpdate(terminalToolCall('tc-b', 'y'.repeat(800)))
    session.applyUpdate(terminalToolCall('tc-c', 'z'.repeat(800)))

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(3)
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expect(calls[1]?.memoryTrimmed).toBe(true)
    expect(calls[2]?.memoryTrimmed).toBeUndefined()
    expect(calls[2]?.text).toBe('z'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('prefers trimming an ordinary card over an older core message', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 500 chars → 6000 charged on the agent message (onlyMessage core, tier 2);
    // the ordinary tool card behind it (4800, tier 1) pushes the tally to 10800
    // > 6144. The card is hidden by onlyMessage, so it goes first even though
    // it is newer — the reply stays readable.
    session.applyUpdate(agentTextChunk('a'.repeat(500)))
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const messages = session.messages.get()
    expect(messages).toHaveLength(1)
    expect(messages[0]?.memoryTrimmed).toBeUndefined()
    expect(messages[0]?.text).toBe('a'.repeat(500))

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('trims an old heavy core message to its opening, then still reaches the key card behind it', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Both are onlyMessage core (tier 2), so the older agent message goes
    // first. Its preview keeps 2400 of 6000 charged, so the release (3600) does
    // not cover the overrun on its own and the sub-agent card behind it goes
    // too: the tally a trim decrements must be what it actually freed, not what
    // the message held.
    session.applyUpdate(agentTextChunk('a'.repeat(500)))
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800), true))

    const messages = session.messages.get()
    expect(messages).toHaveLength(1)
    expect(messages[0]?.memoryTrimmed).toBe(true)
    // The opening survives: the notice explaining the release is the renderer's
    // job, never the message's own text.
    expect(messages[0]?.text).toBe('a'.repeat(MESSAGE_TRIM_PREVIEW_CHARS))
    expect(messages[0]?.blocks).toEqual([
      { type: 'text', text: 'a'.repeat(MESSAGE_TRIM_PREVIEW_CHARS) },
    ])

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('releases the heavy card behind a short message rather than the message itself', () => {
    // 300 chars → 3600 charged: under the release floor, so on its own it is not
    // worth releasing. The card behind it (4800) is what pushes the tally over
    // 6144, and it is what goes — the early message stays readable instead of
    // being traded for a few hundred bytes.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(agentTextChunk('a'.repeat(300)))
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const messages = session.messages.get()
    expect(messages[0]?.memoryTrimmed).toBeUndefined()
    expect(messages[0]?.text).toBe('a'.repeat(300))

    const calls = session.toolCalls.get()
    expect(calls[0]?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('releases surrounding content before the user prompt that opened the session', () => {
    // The prompt sits at the head of the timeline, so oldest-first reached it
    // before anything else. It is the anchor the whole conversation is read
    // against: the cards behind it go instead.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    void session.sendPrompt('hello')
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))
    session.applyUpdate(terminalToolCall('tc-b', 'y'.repeat(800)))

    const messages = session.messages.get()
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.memoryTrimmed).toBeUndefined()
    expect(messages[0]?.text).toContain('hello')

    const calls = session.toolCalls.get()
    expect(calls[0]?.memoryTrimmed).toBe(true)
    // The newest output always survives — that is the point of trimming at all.
    expect(calls[1]?.memoryTrimmed).toBeUndefined()
    expect(calls[1]?.text).toBe('y'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('releases a small thought before a larger ordinary card (tier beats the release floor)', () => {
    // Budget 7200: thought 220 chars → 2640 charged, ordinary card → 4800, total
    // 7440. Trimming the thought to its 200-char preview frees 240 and lands
    // exactly on budget. The thought is under the 4 KiB floor and the card is
    // above it, but tier 0 outranks tier 1 regardless of size.
    session = createSession(7200)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(thoughtTextChunk('t'.repeat(220)))
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const thought = session.messages.get().find((m) => m.role === 'thought')
    expect(thought?.memoryTrimmed).toBe(true)
    expect(thought?.text).toBe('t'.repeat(MESSAGE_TRIM_PREVIEW_CHARS))
    const call = session.toolCalls.get()[0]
    expect(call?.memoryTrimmed).toBeUndefined()
    expect(call?.text).toBe('x'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('keeps onlyMessage core cards while trimming a newer ordinary card', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Both 4800: the sub-agent card is onlyMessage core (tier 2), the ordinary
    // card is hidden by onlyMessage (tier 1), so the newer ordinary card goes.
    session.applyUpdate(terminalToolCall('tc-key', 'k'.repeat(800), true))
    session.applyUpdate(terminalToolCall('tc-ordinary', 'o'.repeat(800)))

    const calls = session.toolCalls.get()
    expect(calls[0]?.memoryTrimmed).toBeUndefined()
    expect(calls[0]?.text).toBe('k'.repeat(800))
    expect(calls[1]?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('keeps requiresUserDecision on a trimmed question card', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const question: SessionUpdate = {
      sessionUpdate: 'tool_call',
      toolCallId: 'q-1',
      title: 'AskUserQuestion',
      kind: 'other',
      status: 'in_progress',
      content: [],
      _meta: {
        terminal_output: { data: 'q'.repeat(800) },
        claudeCode: { toolName: 'AskUserQuestion' },
      },
    }
    // The question card and the sub-agent card are both core (tier 2); the
    // older question card is released but must remain in the onlyMessage set.
    session.applyUpdate(question)
    session.applyUpdate(terminalToolCall('tc-key', 'k'.repeat(800), true))

    const card = session.toolCalls.get()[0]!
    expect(card.memoryTrimmed).toBe(true)
    expect(card.requiresUserDecision).toBe(true)
    expect(card.text).toBe('')
    expectTallyMatchesMeasurement(session)
  })

  it('releases an orphan thought before a timeline ordinary card', () => {
    session = createSession(7200)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 't'.repeat(220) },
      _meta: { claudeCode: { parentToolUseId: 'ghost' } },
    } as SessionUpdate)
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const stashed = (
      session as unknown as { _orphanChildren: Map<string, readonly AcpChildItem[]> }
    )._orphanChildren.get('ghost')
    const thought = stashed?.[0]
    expect(thought?.kind).toBe('message')
    if (thought?.kind !== 'message') throw new Error('expected the orphan thought item')
    expect(thought.message.memoryTrimmed).toBe(true)
    const call = session.toolCalls.get()[0]
    expect(call?.memoryTrimmed).toBeUndefined()
    expect(call?.text).toBe('x'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('trims a timeline unit before a same-tier orphan stash', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Both ordinary tool cards (tier 1), 4800 each; the timeline unit goes first.
    session.applyUpdate(childToolCall('ghost', 'orphan-child', 'c'.repeat(800)))
    session.applyUpdate(terminalToolCall('tc-live', 'l'.repeat(800)))

    const live = session.toolCalls.get().find((c) => c.id === 'tc-live')
    expect(live?.memoryTrimmed).toBe(true)

    session.applyUpdate(terminalToolCall('ghost', 'p'))
    const parent = session.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'ghost')
    expect(parent?.kind).toBe('toolCall')
    if (parent?.kind !== 'toolCall') throw new Error('expected the adopted parent slot')
    const child = parent.call.children?.[0]
    expect(child?.kind).toBe('toolCall')
    if (child?.kind !== 'toolCall') throw new Error('expected the adopted orphan child')
    expect(child.call.memoryTrimmed).toBeUndefined()
    expect(child.call.text).toBe('c'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('does not trim anything while the live tally is under budget', () => {
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.memoryTrimmed).toBeUndefined()
    expect(calls[0]?.text).toBe('x'.repeat(800))
    expect(warn).not.toHaveBeenCalled()
  })

  it('charges replayed history to the same resident tally and trims lower-priority content first', () => {
    // A resumed transcript is resident content exactly like live output. The
    // tally used to ignore it, so a session restored from a huge history
    // reported ~0 bytes while holding all of it — several such sessions in one
    // window is what filled the V8 cage.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.beginHistoryReplay()
    // 500 chars → 6000 charged, under the 6144 budget on its own.
    session.applyUpdate(agentTextChunk('a'.repeat(500)))
    expect(session.messages.get()[0]?.memoryTrimmed).toBeUndefined()
    // A live ordinary card on top pushes the total over — it is the only
    // non-core content, so it goes while the replayed reply stays intact.
    session.endHistoryReplay()
    session.applyUpdate(terminalToolCall('tc-a', 'x'.repeat(800)))

    const messages = session.messages.get()
    expect(messages[0]?.memoryTrimmed).toBeUndefined()
    expect(messages[0]?.text).toBe('a'.repeat(500))
    expect(session.toolCalls.get()[0]?.memoryTrimmed).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('trims sub-agent children so their charged bytes are actually released', () => {
    // Sub-agent content arrives as its own updates (charged to the budget) but
    // is retained nested on the parent card. If the trim measured or released
    // only the parent, the loop would keep re-picking a card it believes it
    // freed — the tally would never come back under budget. The ordinary child
    // card is tier 1 while the parent (a sub-agent card) is tier 2, so the
    // child body goes while the parent shell stays intact.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('parent', 'p'.repeat(100)))
    session.applyUpdate(childToolCall('parent', 'child', 'c'.repeat(800)))
    session.applyUpdate(terminalToolCall('newest', 'n'.repeat(800)))

    const slot = session.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'parent')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected the parent tool-call slot')
    expect(slot.call.memoryTrimmed).toBeUndefined()
    expect(slot.call.text).toBe('p'.repeat(100))
    // The child shell survives (the card still renders) but its heavy text is gone.
    const child = slot.call.children?.[0]
    expect(child?.kind).toBe('toolCall')
    if (child?.kind !== 'toolCall') throw new Error('expected a nested tool-call child')
    expect(child.call.memoryTrimmed).toBe(true)
    expect(child.call.text).toBe('')

    const newest = session.toolCalls.get().find((c) => c.id === 'newest')
    expect(newest?.memoryTrimmed).toBeUndefined()
    expect(newest?.text).toBe('n'.repeat(800))
    expectTallyMatchesMeasurement(session)
  })

  it('opens a fresh message when a streaming thought was trimmed', () => {
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 600 chars → 7200 charged, over the 6144 budget on arrival: the active
    // thought is trimmed immediately and sealed, despite being the newest item.
    session.applyUpdate(thoughtTextChunk('t'.repeat(600)))
    const first = session.messages.get()[0]
    expect(first?.memoryTrimmed).toBe(true)
    expect(first?.streaming).toBe(false)
    expect(first?.text).toBe('t'.repeat(MESSAGE_TRIM_PREVIEW_CHARS))

    // The next chunk must open a fresh message instead of merging into the
    // truncated preview (which would drop the trimmed notice).
    session.applyUpdate(thoughtTextChunk('u'.repeat(100)))
    const messages = session.messages.get()
    expect(messages).toHaveLength(2)
    expect(messages[0]?.memoryTrimmed).toBe(true)
    expect(messages[0]?.text).toBe('t'.repeat(MESSAGE_TRIM_PREVIEW_CHARS))
    expect(messages[1]?.role).toBe('thought')
    expect(messages[1]?.text).toBe('u'.repeat(100))
    expect(messages[1]?.streaming).toBe(true)
    expectTallyMatchesMeasurement(session)
  })

  it('releases a child thought before a larger ordinary child tool card', () => {
    session = createSession(7800)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Parent 600 (core tier 2), child thought 2640 (tier 0, under the 4 KiB
    // floor), child ordinary tool 4800 (tier 1): total 8040 > 7800. Trimming
    // the thought to its preview frees 240 and lands exactly on budget; the
    // larger ordinary child card stays intact.
    session.applyUpdate(terminalToolCall('parent', 'p'.repeat(100)))
    session.applyUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 't'.repeat(220) },
      _meta: { claudeCode: { parentToolUseId: 'parent' } },
    } as SessionUpdate)
    session.applyUpdate(childToolCall('parent', 'child', 'c'.repeat(800)))

    const slot = session.timeline.get().find((it) => it.kind === 'toolCall' && it.id === 'parent')
    expect(slot?.kind).toBe('toolCall')
    if (slot?.kind !== 'toolCall') throw new Error('expected the parent tool-call slot')
    const children = slot.call.children ?? []
    const thought = children.find((c) => c.kind === 'message')
    expect(thought?.kind).toBe('message')
    if (thought?.kind !== 'message') throw new Error('expected the child thought slot')
    expect(thought.message.memoryTrimmed).toBe(true)
    expect(thought.message.text).toBe('t'.repeat(MESSAGE_TRIM_PREVIEW_CHARS))
    const childTool = children.find((c) => c.kind === 'toolCall')
    expect(childTool?.kind).toBe('toolCall')
    if (childTool?.kind !== 'toolCall') throw new Error('expected the child tool slot')
    expect(childTool.call.memoryTrimmed).toBeUndefined()
    expect(childTool.call.text).toBe('c'.repeat(800))
    expect(slot.call.memoryTrimmed).toBeUndefined()
    expectTallyMatchesMeasurement(session)
  })

  it('drops the live flag from a trimmed sub-agent message', () => {
    // The stream the flag described is gone with the text. Keeping it would leave
    // the message advertising a growing tail that no longer exists, and — because
    // `live` also gates fence highlighting — permanently uncoloured.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // 100 chars → 600 charged for the card, 4800 for the child message (block +
    // text copy); the 450-char top-level message adds 5400 → 10800 > 6144. All
    // three are core (tier 2); the child message is the first above the release
    // floor, so it is left holding its preview while the shells stay intact.
    session.applyUpdate(terminalToolCall('parent', 'p'.repeat(100)))
    session.applyUpdate(childTextChunk('parent', 'sub '.repeat(100)))
    expect(childMessagesOf(session, 'parent')[0]?.live).toBe(true)

    session.applyUpdate(agentTextChunk('x'.repeat(450)))

    const child = childMessagesOf(session, 'parent')[0]
    expect(child?.memoryTrimmed).toBe(true)
    expect(child?.live).toBeUndefined()
    expect(child?.text).toBe('sub '.repeat(100).slice(0, MESSAGE_TRIM_PREVIEW_CHARS))
  })

  it('keeps a trimmed result card’s diff path and back-link while releasing both text sides', () => {
    // The path costs nothing (it was never charged to the budget) but the card's
    // affordances read it — a sub-agent result document keyed off the diff path
    // would otherwise lose its header preview button the moment it is trimmed.
    // The spawn back-link must survive for the same reason: it is what puts the
    // jump button on the originating Explore card.
    session = createSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate({
      ...editToolCall('tc-doc', '.claude/explore-results/2026-doc.md', 'd'.repeat(1200)),
      _meta: { '_universe/exploreResultOf': 'toolu_task' },
    } as SessionUpdate)
    session.applyUpdate(terminalToolCall('tc-newest', 'n'.repeat(800)))

    const doc = session.toolCalls.get().find((c) => c.id === 'tc-doc')
    expect(doc?.memoryTrimmed).toBe(true)
    expect(doc?.exploreResultOf).toBe('toolu_task')
    expect(doc?.diffs).toHaveLength(1)
    expect(doc?.diffs[0]?.path).toBe('.claude/explore-results/2026-doc.md')
    expect(doc?.diffs[0]?.oldText).toBe('')
    expect(doc?.diffs[0]?.newText).toBe('')
  })

  it('charges the transient rawOutput copy codex ships alongside terminal output', () => {
    // codex sends a command's output twice: once as _meta.terminal_output (kept)
    // and again as rawOutput.formatted_output (never read). The replay gate —
    // which bounds a peak — must count both; the resident tally must count only
    // the kept copy, since rawOutput is decoded and dropped, so no trim could
    // ever release bytes charged from it.
    const text = 'x'.repeat(400)
    const withRawOutput: SessionUpdate = {
      ...(terminalToolCall('tc', text) as object),
      rawOutput: { formatted_output: text, exit_code: 0 },
    } as SessionUpdate
    const plain = estimateUpdateCost(terminalToolCall('tc', text))
    const withExtra = estimateUpdateCost(withRawOutput)

    expect(withExtra.retained).toBe(plain.retained)
    expect(withExtra.transient).toBeGreaterThan(plain.transient)
  })

  it('never trims sibling cards over transient bytes (rawOutput) the cards cannot release', () => {
    // Regression for the phantom-bytes asymmetry: an update whose cost is
    // dominated by rawOutput must not push the resident tally over budget —
    // the previous estimator charged rawOutput to the resident tally while no
    // trim path could release it, so the trim loop stripped every card in the
    // session and the tally still reported over budget.
    session = createSession()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('tc-a', 'a'.repeat(100)))
    const bigRawOutput: SessionUpdate = {
      ...(terminalToolCall('tc-b', 'b'.repeat(100)) as object),
      // Way beyond the injected budget if it were ever charged as resident.
      rawOutput: { formatted_output: 'r'.repeat(100_000), exit_code: 0 },
    } as SessionUpdate
    session.applyUpdate(bigRawOutput)

    const calls = session.toolCalls.get()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.memoryTrimmed).toBeUndefined()
    expect(calls[1]?.memoryTrimmed).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('AcpSession — tool-call parent index bound', () => {
  let session: AcpSession | undefined

  afterEach(() => {
    session?.dispose()
    session = undefined
    vi.restoreAllMocks()
  })

  /** A late update that drops `parentToolUseId` — it re-attaches to the parent
   *  card only if the session still remembers the link. */
  function lateUpdate(id: string): SessionUpdate {
    return { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }
  }

  it('remembers recent parent links and evicts the oldest beyond the cap', () => {
    // The index has no end-of-life signal (a PostToolUse update can land long
    // after its card settled), so it is bounded FIFO rather than pruned. It
    // used to grow for the life of the session with nothing ever capping it.
    session = createSession(Number.MAX_SAFE_INTEGER)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(terminalToolCall('parent', 'p'))
    for (let i = 0; i < MAX_TOOL_CALL_PARENT_ENTRIES + 1; i++) {
      session.applyUpdate(childToolCall('parent', `child-${i}`, 'c'))
    }

    const parentSlot = (): { children?: readonly unknown[] } | undefined => {
      const slot = session?.timeline
        .get()
        .find((it) => it.kind === 'toolCall' && it.id === 'parent')
      return slot?.kind === 'toolCall' ? slot.call : undefined
    }
    const childrenBefore = parentSlot()?.children?.length ?? 0

    // The newest link survives: a late update still routes under the parent.
    session.applyUpdate(lateUpdate(`child-${MAX_TOOL_CALL_PARENT_ENTRIES}`))
    expect(parentSlot()?.children?.length).toBe(childrenBefore)

    // The oldest link was evicted, so its late update can no longer resolve a
    // parent — it surfaces at the top level instead of nesting.
    session.applyUpdate(lateUpdate('child-0'))
    expect(session.toolCalls.get().some((c) => c.id === 'child-0')).toBe(true)
    expect(parentSlot()?.children?.length).toBe(childrenBefore)
  })
})

describe('AcpSession — accounting gaps', () => {
  let session: AcpSession | undefined

  afterEach(() => {
    session?.dispose()
    session = undefined
    vi.restoreAllMocks()
  })

  /** A prompt image big enough to matter, shaped like what the prompt UI builds. */
  function promptImage(id: string, dataBase64: string): PromptImage {
    return { id, mimeType: 'image/png', dataBase64, byteSize: dataBase64.length }
  }

  it('charges a locally appended user message, so its images reach the trimmer', async () => {
    // `applyUpdate` charges as it ingests; a message the user sends never passes
    // through it. Without an explicit charge, a session where the user attached a
    // screenshot every turn grew with nothing watching it — and because the trim can
    // only release what it measured, it could not have reclaimed those bytes either.
    const budget = new AcpResidentBudget(Number.MAX_SAFE_INTEGER)
    session = createSession(Number.MAX_SAFE_INTEGER, budget)
    const before = budget.totalBytes()

    void session.sendPrompt('look', undefined, undefined, [promptImage('i1', 'A'.repeat(40000))])

    expect(budget.totalBytes()).toBeGreaterThan(before)
  })

  it('keeps a charged user message resident even when that leaves the tally over', async () => {
    // The prompt is the anchor the conversation is read against and a rounding
    // error next to the tool output that fills a real budget, so the budget
    // gives way rather than releasing it. What must still hold is the agreement
    // between the tally and a fresh walk: the bytes it cannot reclaim have to be
    // visible to it, not phantom.
    const budget = new AcpResidentBudget(0)
    session = createSession(Number.MAX_SAFE_INTEGER, budget)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    void session.sendPrompt('look', undefined, undefined, [promptImage('i1', 'A'.repeat(40000))])

    const [message] = session.messages.get()
    expect(message?.memoryTrimmed).toBeUndefined()
    expect(message?.text).toContain('look')
    expectTallyMatchesMeasurement(session)
    expect(budget.totalBytes()).toBeGreaterThan(0)
  })

  it('caps an oversized user attachment instead of blanking a legitimate one', async () => {
    const budget = new AcpResidentBudget(Number.MAX_SAFE_INTEGER)
    session = createSession(Number.MAX_SAFE_INTEGER, budget)

    void session.sendPrompt('look', undefined, undefined, [
      promptImage('small', 'A'.repeat(3 * 1024 * 1024)),
      promptImage('huge', 'B'.repeat(USER_PROMPT_MEDIA_CAP + 1)),
    ])

    const blocks = session.messages.get()[0]?.blocks ?? []
    const media = blocks.filter((b) => b.type === 'image')
    // A 3MB screenshot is what the prompt UI lets the user attach on purpose —
    // blanking it would be a visible regression, so only the 8MB+ one is dropped.
    expect(media[0]?.type === 'image' && media[0].data.length).toBe(3 * 1024 * 1024)
    expect(media[1]?.type === 'image' && media[1].data).toBe('')
    expect(media[1]?.type === 'image' && media[1]._meta?.['universe-editor/truncated']).toBe(true)
  })

  it('charges, measures and releases children stashed for a parent that never landed', () => {
    // Orphans live off-timeline, so a measure that walked only the timeline reported
    // 0 for megabytes the trimmer could actually have freed — and the `freed === 0`
    // branch then latched that wrong number in. Release must walk the same stash.
    const budget = new AcpResidentBudget(0)
    session = createSession(Number.MAX_SAFE_INTEGER, budget)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    session.applyUpdate(childToolCall('ghost', 'c1', 'c'.repeat(800)))
    expect(session.timeline.get()).toHaveLength(0)

    // Adopting the parent later is the only way to see the stashed child — and it
    // must arrive already trimmed, which only happens if the orphan stash was both
    // charged and walked by the release traversal.
    session.applyUpdate(terminalToolCall('ghost', 'p'))
    const adopted = session.toolCalls.get().find((c) => c.id === 'ghost')
    const child = adopted?.children?.[0]
    expect(child?.kind).toBe('toolCall')
    if (child?.kind !== 'toolCall') throw new Error('expected an adopted tool-call child')
    expect(child.call.memoryTrimmed).toBe(true)
    expect(child.call.text).toBe('')
    expect(budget.totalBytes()).toBe(0)
    expectTallyMatchesMeasurement(session)
  })

  it('evicts the oldest orphan parents and gives their bytes back', () => {
    const budget = new AcpResidentBudget(Number.MAX_SAFE_INTEGER)
    session = createSession(Number.MAX_SAFE_INTEGER, budget)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    // The first orphan is far larger than every later one, so once the cap starts
    // evicting, losing it must outweigh each new small arrival.
    session.applyUpdate(childToolCall('ghost0', 'c0', 'x'.repeat(40000)))
    const peak = budget.totalBytes()
    for (let i = 1; i <= MAX_ORPHAN_PARENT_ENTRIES + 2; i++) {
      session.applyUpdate(childToolCall(`ghost${i}`, `c${i}`, 'y'.repeat(20)))
    }
    expect(budget.totalBytes()).toBeLessThan(peak)
    // Eviction charges the same bytes it releases, so the tally stays reconcilable.
    expectTallyMatchesMeasurement(session)

    // Children live on the timeline slot, not the toolCalls lane — read there.
    const adopted = (id: string): readonly unknown[] | undefined => {
      const slot = session?.timeline.get().find((it) => it.kind === 'toolCall' && it.id === id)
      return slot?.kind === 'toolCall' ? slot.call.children : undefined
    }

    // The evicted parent's children are gone for good...
    session.applyUpdate(terminalToolCall('ghost0', 'p'))
    expect(adopted('ghost0')).toBeUndefined()

    // ...while a recent one is still there to be adopted.
    const newest = `ghost${MAX_ORPHAN_PARENT_ENTRIES + 2}`
    session.applyUpdate(terminalToolCall(newest, 'p'))
    expect(adopted(newest)).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  })
})
