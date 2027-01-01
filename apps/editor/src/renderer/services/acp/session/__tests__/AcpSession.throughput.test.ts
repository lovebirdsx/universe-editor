import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoopTelemetryService } from '@universe-editor/platform'
import type { InitializeResponse, SessionUpdate } from '@agentclientprotocol/sdk'
import { AcpSession } from '../acpSession.js'
import type { AcpToolCall, IAcpSessionInitState } from '../acpSessionModel.js'
import type { IAcpClientConnection } from '../../acpClientService.js'
import { InMemoryAcpSessionThroughputStore } from '../acpSessionThroughputStore.js'
import { StubSessionChangeTracker } from './stubSessionChangeTracker.js'

function createSession(opts?: {
  initState?: IAcpSessionInitState
  store?: InMemoryAcpSessionThroughputStore
}): AcpSession {
  return new AcpSession(
    's1',
    'claude-code',
    't',
    new NoopTelemetryService(),
    opts?.initState,
    'default',
    undefined,
    undefined,
    new StubSessionChangeTracker(),
    undefined,
    false,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    false,
    undefined,
    undefined,
    undefined,
    opts?.store,
  )
}

function attachStubConnection(
  session: AcpSession,
  sessionId = 'agent-sid',
  handlers?: {
    extMethod?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
    prompt?: (params: unknown) => Promise<unknown>
    cancel?: (params: unknown) => Promise<unknown>
  },
): void {
  const controller = new AbortController()
  const conn = {
    initializeResult: Promise.resolve({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      authMethods: [],
    } as unknown as InitializeResponse),
    conn: {
      signal: controller.signal,
      extMethod: handlers?.extMethod ?? (async () => ({ canRewind: true })),
      prompt: handlers?.prompt ?? (async () => ({ stopReason: 'end_turn' })),
      cancel: handlers?.cancel ?? (async () => ({})),
    },
    attachSession: () => {},
    dispose: () => controller.abort(),
  } as unknown as IAcpClientConnection
  session.attachConnection(conn, sessionId)
}

const agentChunk = (text: string, messageId?: string, parentToolUseId?: string): SessionUpdate =>
  ({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(messageId !== undefined ? { messageId } : {}),
    ...(parentToolUseId !== undefined ? { _meta: { claudeCode: { parentToolUseId } } } : {}),
  }) as SessionUpdate

const thoughtChunk = (text: string, messageId?: string, parentToolUseId?: string): SessionUpdate =>
  ({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text },
    ...(messageId !== undefined ? { messageId } : {}),
    ...(parentToolUseId !== undefined ? { _meta: { claudeCode: { parentToolUseId } } } : {}),
  }) as SessionUpdate

const userChunk = (text: string, messageId: string): SessionUpdate =>
  ({
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text },
    messageId,
  }) as SessionUpdate

const toolCall = (
  id: string,
  opts?: { parentToolUseId?: string; subagent?: boolean; status?: string },
): SessionUpdate =>
  ({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: opts?.subagent === true ? 'Task' : 'execute',
    kind: opts?.subagent === true ? 'think' : 'execute',
    status: opts?.status ?? 'in_progress',
    content: [],
    ...(opts?.parentToolUseId !== undefined
      ? { _meta: { claudeCode: { parentToolUseId: opts.parentToolUseId } } }
      : opts?.subagent === true
        ? { _meta: { claudeCode: { subagent: true } } }
        : {}),
  }) as SessionUpdate

function findTimelineCall(session: AcpSession, id: string) {
  for (const slot of session.timeline.get()) {
    if (slot.kind !== 'toolCall') continue
    const found = findCallInTree(slot.call, id)
    if (found !== undefined) return found
  }
  return undefined
}

function findCallInTree(call: AcpToolCall, id: string): AcpToolCall | undefined {
  if (call.id === id) return call
  for (const child of call.children ?? []) {
    if (child.kind !== 'toolCall') continue
    const found = findCallInTree(child.call, id)
    if (found !== undefined) return found
  }
  return undefined
}

const toolCallUpdate = (
  id: string,
  opts?: { status?: string; subagent?: boolean; parentToolUseId?: string },
): SessionUpdate =>
  ({
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    ...(opts?.status !== undefined ? { status: opts.status } : {}),
    ...(opts?.subagent === true ? { _meta: { claudeCode: { subagent: true } } } : {}),
    ...(opts?.parentToolUseId !== undefined
      ? { _meta: { claudeCode: { parentToolUseId: opts.parentToolUseId } } }
      : {}),
  }) as SessionUpdate

describe('AcpSession — generation throughput', () => {
  let session: AcpSession | undefined

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    session?.dispose()
    session = undefined
    vi.useRealTimers()
  })

  it('settles a unified thought + content segment into the last assistant message', () => {
    session = createSession()
    vi.setSystemTime(10_000)
    session.applyUpdate(thoughtChunk('你好', 'w-thought')) // 2 tokens
    vi.setSystemTime(11_000)
    session.applyUpdate(agentChunk('abcdefgh', 'w-agent')) // 2 tokens
    vi.setSystemTime(12_000)
    session.applyUpdate(toolCall('tc1'))

    const messages = session.messages.get()
    const agent = messages.find((m) => m.role === 'agent')
    const thought = messages.find((m) => m.role === 'thought')
    expect(agent?.metrics).toEqual({
      genMs: 1000,
      estimatedTokens: 4,
      tokensPerSecond: 4,
    })
    expect(agent?.wireMessageId).toBe('w-agent')
    expect(thought?.metrics).toBeUndefined()
    expect(thought?.wireMessageId).toBe('w-thought')
    expect(session.generationStats.get()).toEqual([
      { model: 'unknown', genMs: 1000, estimatedTokens: 4 },
    ])
    expect(session.generationSpeed.get()).toBeUndefined()
  })

  it('settles a pure-thought segment onto the thought message', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(thoughtChunk('abcdefgh', 'w-t1'))
    vi.setSystemTime(500)
    session.applyUpdate(thoughtChunk('abcdefgh', 'w-t1'))
    session.applyUpdate(toolCall('tc1'))

    const thought = session.messages.get().find((m) => m.role === 'thought')
    expect(thought?.metrics).toEqual({
      genMs: 500,
      estimatedTokens: 4,
      tokensPerSecond: 8,
    })
    expect(session.messages.get().filter((m) => m.metrics !== undefined)).toHaveLength(1)
  })

  it('splits messages when the wire messageId changes', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(agentChunk('abcdefgh', 'w-a1'))
    vi.setSystemTime(500)
    session.applyUpdate(agentChunk('abcdefgh', 'w-a2'))

    const agents = session.messages.get().filter((m) => m.role === 'agent')
    expect(agents.map((m) => m.wireMessageId)).toEqual(['w-a1', 'w-a2'])
  })

  it('publishes live speed on the active message and moves it on message switch', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(thoughtChunk('abcdefgh', 'w-thought'))
    vi.advanceTimersByTime(500)
    session.applyUpdate(thoughtChunk('abcdefgh', 'w-thought'))
    vi.advanceTimersByTime(500)
    expect(session.generationSpeed.get()).toBeCloseTo(4)

    const thought = session.messages.get().find((m) => m.role === 'thought')!
    expect(session.getGenerationLiveSpeed(thought.id).get()).toBeCloseTo(4)

    session.applyUpdate(agentChunk('abcdefgh', 'w-agent'))
    expect(session.getGenerationLiveSpeed(thought.id).get()).toBeUndefined()
    const agent = session.messages.get().find((m) => m.role === 'agent')!
    vi.advanceTimersByTime(1000)
    expect(session.getGenerationLiveSpeed(agent.id).get()).toBeGreaterThan(0)

    session.applyUpdate(toolCall('tc1'))
    expect(session.generationSpeed.get()).toBeUndefined()
    expect(session.getGenerationLiveSpeed(agent.id).get()).toBeUndefined()
    expect(session.messages.get().find((m) => m.role === 'agent')?.metrics?.tokensPerSecond).toBe(6)
    expect(session.messages.get().find((m) => m.role === 'thought')?.metrics).toBeUndefined()
  })

  it('ignores replayed chunks and keeps restored snapshots out of the recorder', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.beginHistoryReplay()
    session.applyUpdate(agentChunk('abcdefgh', 'w-replay'))
    vi.setSystemTime(1000)
    session.applyUpdate(agentChunk('abcdefgh', 'w-replay'))
    vi.setSystemTime(2000)
    session.applyUpdate(toolCall('tc1'))
    expect(session.messages.get().find((m) => m.role === 'agent')?.metrics).toBeUndefined()
    expect(session.generationStats.get()).toEqual([])
    session.endHistoryReplay()
  })

  it('opens a fresh segment after a tool call', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(agentChunk('abcdefgh', 'w-1'))
    vi.setSystemTime(500)
    session.applyUpdate(agentChunk('abcdefgh', 'w-1'))
    vi.setSystemTime(700)
    session.applyUpdate(toolCall('tc1'))
    vi.setSystemTime(1000)
    session.applyUpdate(agentChunk('abcdefgh', 'w-2'))
    vi.setSystemTime(1500)
    session.applyUpdate(agentChunk('abcdefgh', 'w-2'))
    vi.setSystemTime(2000)
    session.applyUpdate(toolCall('tc2'))

    const agents = session.messages.get().filter((m) => m.role === 'agent')
    expect(agents).toHaveLength(2)
    expect(agents[0]?.metrics?.tokensPerSecond).toBe(8)
    expect(agents[1]?.metrics?.tokensPerSecond).toBe(8)
    expect(session.generationStats.get()).toEqual([
      { model: 'unknown', genMs: 1000, estimatedTokens: 8 },
    ])
  })

  it('tracks sub-agent segments independently and aggregates them on the card', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(toolCall('task1', { subagent: true }))

    session.applyUpdate(thoughtChunk('abcdefgh', 'sub-t', 'task1'))
    vi.advanceTimersByTime(500)
    session.applyUpdate(agentChunk('abcdefgh', 'sub-a', 'task1'))
    vi.advanceTimersByTime(500)

    expect(session.generationSpeed.get()).toBeUndefined()
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeCloseTo(4)
    const subAgentMessage = findTimelineCall(session, 'task1')?.children?.find(
      (c) => c.kind === 'message' && c.message.role === 'agent',
    )
    expect(subAgentMessage).toBeDefined()
    const messageId = subAgentMessage?.kind === 'message' ? subAgentMessage.message.id : ''
    expect(session.getGenerationLiveSpeed(messageId).get()).toBeCloseTo(4)

    // A child tool call seals this sub-agent segment.
    session.applyUpdate(toolCall('sub-tool', { parentToolUseId: 'task1' }))
    const call = findTimelineCall(session, 'task1')!
    expect(call.throughput).toEqual({ genMs: 500, estimatedTokens: 4 })
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeUndefined()
    expect(call.children?.find((c) => c.kind === 'message' && c.id === messageId)).toMatchObject({
      message: { metrics: { genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 } },
    })
    expect(session.generationStats.get()).toEqual([])

    // Second segment in the same sub-agent accumulates into the card totals.
    vi.advanceTimersByTime(1000)
    session.applyUpdate(agentChunk('abcdefgh', 'sub-b', 'task1'))
    vi.advanceTimersByTime(500)
    session.applyUpdate(agentChunk('abcdefgh', 'sub-b', 'task1'))
    session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))
    const settled = findTimelineCall(session, 'task1')!
    expect(settled.throughput).toEqual({ genMs: 1000, estimatedTokens: 8 })
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeUndefined()
    expect(session.generationSpeed.get()).toBeUndefined()
  })

  it('estimates a consolidated sub-agent thought burst from the prior activity boundary', () => {
    session = createSession()
    vi.setSystemTime(1000)
    session.applyUpdate(toolCall('task1', { subagent: true }))
    vi.setSystemTime(3000)
    // A single full thought block (no streamed deltas): duration falls back to
    // the gap since the card was created.
    session.applyUpdate(thoughtChunk('abcdefghijkl', 'sub-t1', 'task1')) // 3 tokens

    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeCloseTo(1.5)
    const thought = findTimelineCall(session, 'task1')?.children?.find(
      (c) => c.kind === 'message' && c.message.role === 'thought',
    )
    const thoughtId = thought?.kind === 'message' ? thought.message.id : ''
    expect(session.getGenerationLiveSpeed(thoughtId).get()).toBeCloseTo(1.5)

    // Live burst estimate stays stable across ticks instead of decaying.
    vi.advanceTimersByTime(1000)
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeCloseTo(1.5)

    // The child tool call arriving right away seals the segment with a real
    // speed, so the card keeps a value after the live observable clears.
    vi.setSystemTime(4100)
    session.applyUpdate(toolCall('sub-1', { parentToolUseId: 'task1' }))
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeUndefined()
    const call = findTimelineCall(session, 'task1')!
    expect(call.throughput).toEqual({ genMs: 2000, estimatedTokens: 3 })
    expect(call.children?.find((c) => c.kind === 'message' && c.id === thoughtId)).toMatchObject({
      message: { metrics: { genMs: 2000, estimatedTokens: 3, tokensPerSecond: 1.5 } },
    })
    expect(session.generationStats.get()).toEqual([])
  })

  it('uses child tool completion as the boundary for the next sub-agent burst', () => {
    session = createSession()
    vi.setSystemTime(0)
    session.applyUpdate(toolCall('task1', { subagent: true }))
    vi.setSystemTime(1000)
    session.applyUpdate(thoughtChunk('abcdefgh', 'sub-t1', 'task1')) // 2 tokens over 1s
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeCloseTo(2)

    vi.setSystemTime(1100)
    session.applyUpdate(toolCall('sub-1', { parentToolUseId: 'task1' }))
    vi.setSystemTime(2500)
    session.applyUpdate(toolCallUpdate('sub-1', { status: 'completed', parentToolUseId: 'task1' }))

    vi.setSystemTime(3500)
    session.applyUpdate(thoughtChunk('abcdefgh', 'sub-t2', 'task1')) // 2 tokens over 1s
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeCloseTo(2)
    vi.setSystemTime(3600)
    session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))

    const call = findTimelineCall(session, 'task1')!
    expect(call.throughput).toEqual({ genMs: 2000, estimatedTokens: 4 })
    expect(session.getSubagentGenerationLiveSpeed('task1').get()).toBeUndefined()
    expect(session.generationStats.get()).toEqual([])
  })

  describe('persistence and replay restoration', () => {
    it('persists settled metrics and per-model stats and restores them after replay', () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-persist')
      vi.setSystemTime(1000)
      session.applyUpdate(userChunk('hello', 'u1'))
      vi.setSystemTime(2000)
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(3000)
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(3500)
      session.applyUpdate(toolCall('tc1'))

      const snapshot = store.getSnapshot('sid-persist')
      expect(snapshot?.messages).toHaveLength(1)
      const persisted = snapshot!
      expect(snapshot?.messages[0]).toMatchObject({
        role: 'agent',
        wireMessageId: 'w1',
        userAnchor: 'u1',
        metrics: { genMs: 1000, estimatedTokens: 4, tokensPerSecond: 4 },
      })
      expect(snapshot?.modelStats).toEqual([{ model: 'unknown', genMs: 1000, estimatedTokens: 4 }])
      const storeBeforeReplay = JSON.stringify(store.getSnapshot('sid-persist'))

      session.close()
      session = undefined

      session = createSession({ store, initState: { throughput: persisted } })
      attachStubConnection(session, 'sid-persist')
      expect(session.generationStats.get()).toEqual(persisted.modelStats)
      session.beginHistoryReplay()
      session.applyUpdate(userChunk('hello', 'u1'))
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      session.applyUpdate(toolCall('tc1'))
      session.endHistoryReplay()

      const restored = session.messages.get().find((m) => m.role === 'agent')
      expect(restored?.metrics).toEqual({
        genMs: 1000,
        estimatedTokens: 4,
        tokensPerSecond: 4,
      })
      expect(session.generationStats.get()).toEqual([
        { model: 'unknown', genMs: 1000, estimatedTokens: 4 },
      ])
      expect(JSON.stringify(store.getSnapshot('sid-persist'))).toBe(storeBeforeReplay)
    })

    it('restores sub-agent child metrics and card totals by parent tool call id', () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-sub')
      vi.setSystemTime(0)
      session.applyUpdate(toolCall('task1', { subagent: true }))
      session.applyUpdate(agentChunk('abcdefgh', 'sub-w1', 'task1'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'sub-w1', 'task1'))
      vi.setSystemTime(1000)
      session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))
      const snapshot = store.getSnapshot('sid-sub')!
      expect(snapshot.subagents).toEqual([
        { parentToolCallId: 'task1', genMs: 500, estimatedTokens: 4 },
      ])
      expect(snapshot.messages[0]).toMatchObject({
        scopeParentToolCallId: 'task1',
        role: 'agent',
        wireMessageId: 'sub-w1',
      })
      session.close()
      session = undefined

      session = createSession({ store, initState: { throughput: snapshot } })
      attachStubConnection(session, 'sid-sub')
      session.beginHistoryReplay()
      session.applyUpdate(toolCall('task1', { subagent: true }))
      session.applyUpdate(agentChunk('abcdefgh', 'sub-w1', 'task1'))
      session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))
      session.endHistoryReplay()

      const call = findTimelineCall(session, 'task1')
      expect(call?.throughput).toEqual({ genMs: 500, estimatedTokens: 4 })
      const child = call?.children?.find(
        (c) => c.kind === 'message' && c.message.wireMessageId === 'sub-w1',
      )
      expect(child?.kind === 'message' ? child.message.metrics?.tokensPerSecond : undefined).toBe(8)
    })

    it('does not bind ambiguous duplicate anchors or invent messages for unmatched records', () => {
      const store = new InMemoryAcpSessionThroughputStore()
      const snapshot = {
        modelStats: [],
        messages: [
          {
            role: 'agent' as const,
            wireMessageId: 'dup',
            metrics: { genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 },
          },
          {
            role: 'agent' as const,
            wireMessageId: 'missing',
            metrics: { genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 },
          },
        ],
        subagents: [],
      }
      session = createSession({ store, initState: { throughput: snapshot } })
      session.beginHistoryReplay()
      session.applyUpdate(agentChunk('abcdefgh', 'dup'))
      session.applyUpdate(toolCall('sep'))
      session.applyUpdate(agentChunk('abcdefgh', 'dup'))
      session.endHistoryReplay()

      const agents = session.messages.get().filter((m) => m.role === 'agent')
      expect(agents).toHaveLength(2)
      expect(agents.every((m) => m.metrics === undefined)).toBe(true)
    })
  })

  describe('code review regressions', () => {
    it('restores metrics when thought and answer share one wire message id', () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-same-id')
      vi.setSystemTime(0)
      session.applyUpdate(thoughtChunk('abcdefgh', 'w-shared'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'w-shared'))
      vi.setSystemTime(1000)
      session.applyUpdate(toolCall('tc1'))

      const snapshot = store.getSnapshot('sid-same-id')!
      expect(snapshot.messages).toHaveLength(1)
      expect(snapshot.messages[0]).toMatchObject({ role: 'agent', wireMessageId: 'w-shared' })
      session.close()
      session = undefined

      session = createSession({ store, initState: { throughput: snapshot } })
      attachStubConnection(session, 'sid-same-id')
      session.beginHistoryReplay()
      session.applyUpdate(thoughtChunk('abcdefgh', 'w-shared'))
      session.applyUpdate(agentChunk('abcdefgh', 'w-shared'))
      session.applyUpdate(toolCall('tc1'))
      session.endHistoryReplay()

      const messages = session.messages.get()
      expect(messages.find((m) => m.role === 'agent')?.metrics?.tokensPerSecond).toBe(8)
      expect(messages.find((m) => m.role === 'thought')?.metrics).toBeUndefined()
    })

    it('restores sub-agent metrics when thought and answer share one wire message id', () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-sub-same-id')
      vi.setSystemTime(0)
      session.applyUpdate(toolCall('task1', { subagent: true }))
      session.applyUpdate(thoughtChunk('abcdefgh', 'sub-shared', 'task1'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'sub-shared', 'task1'))
      vi.setSystemTime(1000)
      session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))

      const snapshot = store.getSnapshot('sid-sub-same-id')!
      expect(snapshot.messages).toHaveLength(1)
      expect(snapshot.messages[0]).toMatchObject({
        scopeParentToolCallId: 'task1',
        role: 'agent',
        wireMessageId: 'sub-shared',
      })
      session.close()
      session = undefined

      session = createSession({ store, initState: { throughput: snapshot } })
      attachStubConnection(session, 'sid-sub-same-id')
      session.beginHistoryReplay()
      session.applyUpdate(toolCall('task1', { subagent: true }))
      session.applyUpdate(thoughtChunk('abcdefgh', 'sub-shared', 'task1'))
      session.applyUpdate(agentChunk('abcdefgh', 'sub-shared', 'task1'))
      session.applyUpdate(toolCallUpdate('task1', { status: 'completed', subagent: true }))
      session.endHistoryReplay()

      const children = findTimelineCall(session, 'task1')?.children ?? []
      const agent = children.find((c) => c.kind === 'message' && c.message.role === 'agent')
      const thought = children.find((c) => c.kind === 'message' && c.message.role === 'thought')
      expect(agent?.kind === 'message' ? agent.message.metrics?.tokensPerSecond : undefined).toBe(8)
      expect(thought?.kind === 'message' ? thought.message.metrics : undefined).toBeUndefined()
    })

    it('measures ttft only on the first segment after a prompt dispatch', async () => {
      session = createSession()
      attachStubConnection(session, 'sid-ttft', {
        prompt: () => new Promise(() => {}),
      })
      vi.setSystemTime(1000)
      void session.sendPrompt('hello')
      await Promise.resolve()
      await Promise.resolve()
      vi.setSystemTime(1300)
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(1800)
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(1900)
      session.applyUpdate(toolCall('tc1'))
      const first = session.messages.get().find((m) => m.wireMessageId === 'w1')
      expect(first?.metrics).toEqual({
        ttftMs: 300,
        genMs: 500,
        estimatedTokens: 4,
        tokensPerSecond: 8,
      })

      vi.setSystemTime(2000)
      session.applyUpdate(agentChunk('abcdefgh', 'w2'))
      vi.setSystemTime(2500)
      session.applyUpdate(agentChunk('abcdefgh', 'w2'))
      session.applyUpdate(toolCall('tc2'))
      const second = session.messages.get().find((m) => m.wireMessageId === 'w2')
      expect(second?.metrics).toEqual({
        genMs: 500,
        estimatedTokens: 4,
        tokensPerSecond: 8,
      })
      await session.close()
    })

    it('settles the active segment when a steering prompt is sent', async () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-steer', {
        prompt: () => new Promise(() => {}),
      })
      vi.setSystemTime(0)
      session.applyUpdate(userChunk('first', 'u1'))
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'w1'))
      void session.sendPrompt('steer')
      await Promise.resolve()
      await Promise.resolve()

      let snapshot = store.getSnapshot('sid-steer')!
      expect(snapshot.messages).toHaveLength(1)
      expect(snapshot.messages[0]).toMatchObject({
        role: 'agent',
        wireMessageId: 'w1',
        userAnchor: 'u1',
      })
      const first = session.messages.get().find((m) => m.wireMessageId === 'w1')
      expect(first?.metrics).toEqual({
        genMs: 500,
        estimatedTokens: 4,
        tokensPerSecond: 8,
      })

      vi.setSystemTime(1000)
      session.applyUpdate(agentChunk('abcdefgh', 'w2'))
      vi.setSystemTime(1500)
      session.applyUpdate(agentChunk('abcdefgh', 'w2'))
      session.applyUpdate(toolCall('tc2'))
      snapshot = store.getSnapshot('sid-steer')!
      expect(snapshot.messages).toHaveLength(2)
      expect(snapshot.messages[1]).toMatchObject({ role: 'agent', wireMessageId: 'w2' })
      expect(snapshot.messages[1]?.userAnchor).toBeDefined()
      expect(snapshot.messages[1]?.userAnchor).not.toBe('u1')
      await session.close()
    })

    it('marks an autonomous segment partial when the background turn tears down', () => {
      session = createSession()
      vi.setSystemTime(0)
      session.applyBackgroundActivity({ backgroundTasks: 0, autonomousTurn: true })
      session.applyUpdate(agentChunk('abcdefgh', 'w-auto'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'w-auto'))
      ;(session as unknown as { _resetBackgroundActivity(): void })._resetBackgroundActivity()
      const metrics = session.messages.get().find((m) => m.role === 'agent')?.metrics
      expect(metrics).toMatchObject({
        genMs: 500,
        estimatedTokens: 4,
        tokensPerSecond: 8,
        partial: true,
      })
    })

    it('attributes segments to the resolved model reported by usage metadata', () => {
      session = createSession()
      vi.setSystemTime(0)
      session.applyUpdate({
        sessionUpdate: 'usage_update',
        used: 10,
        size: 1000,
        _meta: { '_claude/model': 'claude-opus-4-8[1m]' },
      } as unknown as SessionUpdate)
      session.applyUpdate(agentChunk('abcdefgh', 'w-model'))
      vi.setSystemTime(500)
      session.applyUpdate(agentChunk('abcdefgh', 'w-model'))
      session.applyUpdate(toolCall('tc1'))
      expect(session.generationStats.get()).toEqual([
        { model: 'claude-opus-4-8[1m]', genMs: 500, estimatedTokens: 4 },
      ])
    })

    function seedTwoTurns(target: AcpSession): void {
      vi.setSystemTime(0)
      target.applyUpdate(userChunk('one', 'u1'))
      target.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(500)
      target.applyUpdate(agentChunk('abcdefgh', 'w1'))
      vi.setSystemTime(1000)
      target.applyUpdate(toolCall('tc1'))
      target.applyUpdate(userChunk('two', 'u2'))
      target.applyUpdate(agentChunk('abcdefgh', 'w2'))
      vi.setSystemTime(1500)
      target.applyUpdate(agentChunk('abcdefgh', 'w2'))
      vi.setSystemTime(2000)
      target.applyUpdate(toolCall('tc2'))
    }

    it('prunes truncated turn metrics on rewind after the agent confirms it', async () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-rewind', {
        extMethod: async () => {
          session!.applyUpdate(userChunk('one', 'u1'))
          session!.applyUpdate(agentChunk('abcdefgh', 'w1'))
          session!.applyUpdate(toolCall('tc1'))
          return { canRewind: true }
        },
      })
      seedTwoTurns(session)
      expect(store.getSnapshot('sid-rewind')?.messages).toHaveLength(2)
      const result = await session.rewindTo('u2')
      expect(result).toEqual({ canRewind: true })
      expect(store.getSnapshot('sid-rewind')?.messages.map((m) => m.wireMessageId)).toEqual(['w1'])
      expect(session.messages.get().find((m) => m.wireMessageId === 'w1')?.metrics).toEqual({
        genMs: 500,
        estimatedTokens: 4,
        tokensPerSecond: 8,
      })
    })

    it('keeps persisted metrics when the agent refuses the rewind', async () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-refuse', {
        extMethod: async () => ({ canRewind: false }),
      })
      seedTwoTurns(session)
      const before = JSON.stringify(store.getSnapshot('sid-refuse'))
      const result = await session.rewindTo('u2')
      expect(result).toEqual({ canRewind: false })
      expect(JSON.stringify(store.getSnapshot('sid-refuse'))).toBe(before)
    })

    it('keeps persisted metrics when the rewind RPC throws', async () => {
      const store = new InMemoryAcpSessionThroughputStore()
      session = createSession({ store })
      attachStubConnection(session, 'sid-fail', {
        extMethod: async () => {
          throw new Error('rewind exploded')
        },
      })
      seedTwoTurns(session)
      const before = JSON.stringify(store.getSnapshot('sid-fail'))
      await expect(session.rewindTo('u2')).rejects.toThrow('rewind exploded')
      expect(JSON.stringify(store.getSnapshot('sid-fail'))).toBe(before)
    })
  })
})
