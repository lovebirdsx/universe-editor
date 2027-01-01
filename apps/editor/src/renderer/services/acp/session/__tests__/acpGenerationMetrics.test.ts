import { describe, expect, it } from 'vitest'
import { GenerationSegmentTracker, SPEED_WINDOW_MS } from '../acpGenerationMetrics.js'

describe('GenerationSegmentTracker', () => {
  it('measures segment duration between first and last chunk and excludes pre-first time from genMs', () => {
    const tracker = new GenerationSegmentTracker(1000, undefined, undefined, 1000)
    tracker.addChunk(1500, 'thought', '你好') // 2 tokens
    tracker.addChunk(2500, 'agent', 'abcdefgh') // 2 tokens
    const metrics = tracker.finish(false)
    expect(metrics).toEqual({
      ttftMs: 500,
      genMs: 1000,
      estimatedTokens: 4,
      tokensPerSecond: 4,
    })
  })

  it('sums thought and content tokens into one segment', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'thought', 'abcd') // 1
    tracker.addChunk(400, 'agent', 'abcdefgh') // 2
    expect(tracker.finish(false)?.estimatedTokens).toBe(3)
  })

  it('omits speed when the segment is too short to measure', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'agent', 'hello world')
    tracker.addChunk(150, 'agent', ' more')
    const metrics = tracker.finish(false)
    expect(metrics?.estimatedTokens).toBeGreaterThan(0)
    expect(metrics?.tokensPerSecond).toBeUndefined()
  })

  it('returns undefined for a segment with no text tokens', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'agent', '')
    expect(tracker.finish(false)).toBeUndefined()
  })

  it('flags partial segments', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'agent', 'abcdefgh')
    tracker.addChunk(600, 'agent', 'abcdefgh')
    expect(tracker.finish(true)?.partial).toBe(true)
  })

  it('reports live speed only after enough span, and drops to undefined once the window goes quiet', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(1000, 'agent', 'abcdefgh') // 2 tokens
    expect(tracker.speedAt(1200)).toBeUndefined()
    expect(tracker.speedAt(1400)).toBeCloseTo(2 / 0.4)
    tracker.addChunk(2000, 'agent', 'abcdefgh')
    expect(tracker.speedAt(2100)).toBeCloseTo(4 / 1.1)
    expect(tracker.speedAt(2000 + SPEED_WINDOW_MS + 1)).toBeUndefined()
  })

  it('tracks the active and last assistant-side message across thought and agent messages', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'thought', 'x')
    expect(tracker.attachMessage('m1', 'thought')).toBeUndefined()
    expect(tracker.activeMessageId).toBe('m1')
    expect(tracker.lastAssistantMessageId).toBe('m1')
    tracker.addChunk(200, 'agent', 'y')
    expect(tracker.attachMessage('m2', 'agent')).toBe('m1')
    expect(tracker.activeMessageId).toBe('m2')
    expect(tracker.lastAssistantMessageId).toBe('m2')
    expect(tracker.lastAssistantRole).toBe('agent')
  })

  it('keeps a pure-thought segment attached to its thought message', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'thought', 'abcdefgh')
    tracker.attachMessage('t1', 'thought')
    tracker.addChunk(600, 'thought', 'abcdefgh')
    expect(tracker.lastAssistantMessageId).toBe('t1')
    expect(tracker.lastAssistantRole).toBe('thought')
    expect(tracker.finish(false)?.tokensPerSecond).toBe(8)
  })

  it('omits ttft for segments without a prompt anchor and applies one only when provided', () => {
    const tracker = new GenerationSegmentTracker(0)
    tracker.addChunk(100, 'agent', 'abcdefgh')
    tracker.addChunk(600, 'agent', 'abcdefgh')
    const metrics = tracker.finish(false)
    expect(metrics?.ttftMs).toBeUndefined()
    expect(metrics?.genMs).toBe(500)

    const timed = new GenerationSegmentTracker(0, undefined, undefined, 50)
    timed.addChunk(100, 'agent', 'abcdefgh')
    timed.addChunk(600, 'agent', 'abcdefgh')
    expect(timed.finish(false)?.ttftMs).toBe(50)
  })

  it('renames its user anchor when the prompt id is re-anchored', () => {
    const tracker = new GenerationSegmentTracker(0, 'm', 'old')
    tracker.renameUserAnchor('old', 'new')
    expect(tracker.userAnchor).toBe('new')
    tracker.renameUserAnchor('other', 'ignored')
    expect(tracker.userAnchor).toBe('new')
  })
})
