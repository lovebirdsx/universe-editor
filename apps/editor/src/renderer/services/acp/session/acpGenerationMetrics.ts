/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Generation-segment throughput tracker. A segment is one contiguous run of
 *  agent/thought streaming chunks between tool calls; it measures chunk arrival
 *  times (not render times) and estimates tokens from character counts, so both
 *  Claude and Codex get the same numbers without protocol extensions.
 *--------------------------------------------------------------------------------------------*/

import { estimateTokensFromText } from '../../../../shared/ai/tokenEstimate.js'
import type { AcpMessageMetrics, AcpMessageRole } from './acpSessionModel.js'

/** Live speed averages over this trailing window of chunk arrivals. */
export const SPEED_WINDOW_MS = 2000
/** Need at least this much observed stream time before a live speed is meaningful. */
const MIN_SPEED_SPAN_MS = 300
/** A finished segment shorter than this is too noisy to quote a tokens/s figure. */
const MIN_FINAL_GEN_MS = 250

interface ChunkSample {
  readonly at: number
  readonly tokens: number
}

export type GenerationMessageRole = Extract<AcpMessageRole, 'agent' | 'thought'>

export class GenerationSegmentTracker {
  private readonly _samples: ChunkSample[] = []
  private _estimatedTokens = 0
  private _firstChunkAt: number | undefined
  private _lastChunkAt: number | undefined
  private _activeMessageId: string | undefined
  private _lastAssistantMessageId: string | undefined
  private _lastAssistantRole: GenerationMessageRole | undefined
  private _userAnchor: string | undefined
  private readonly _promptSentAt: number | undefined
  /**
   * Last activity just before this segment started (previous child tool call/
   * update or card creation). Used only for consolidated bursts: some gateways
   * deliver a sub-agent thought as one full block with no streamed deltas, so
   * the chunk-arrival span is zero; fall back to the elapsed time since that
   * boundary as the generation duration.
   */
  private readonly _priorActivityAt: number | undefined

  constructor(
    readonly startedAt: number,
    readonly model?: string,
    userAnchor?: string,
    promptSentAt?: number,
    priorActivityAt?: number,
  ) {
    this._userAnchor = userAnchor
    this._promptSentAt = promptSentAt
    this._priorActivityAt = priorActivityAt
  }

  get userAnchor(): string | undefined {
    return this._userAnchor
  }

  renameUserAnchor(oldId: string, newId: string): void {
    if (this._userAnchor === oldId) this._userAnchor = newId
  }

  /** Message currently receiving chunks in this segment (thought or agent). */
  get activeMessageId(): string | undefined {
    return this._activeMessageId
  }

  /** Last assistant-side message seen in this segment; settled metrics attach here. */
  get lastAssistantMessageId(): string | undefined {
    return this._lastAssistantMessageId
  }

  get lastAssistantRole(): GenerationMessageRole | undefined {
    return this._lastAssistantRole
  }

  get hasChunks(): boolean {
    return this._firstChunkAt !== undefined
  }

  /**
   * Point the tracker at the message that now receives chunks. Both thought and
   * agent messages count as assistant-side: a pure-thought segment settles onto
   * its thought card. Returns the previously active message id when it changed,
   * so the caller can clear that message's live speed.
   */
  attachMessage(id: string, role: GenerationMessageRole): string | undefined {
    const previous = this._activeMessageId
    this._activeMessageId = id
    this._lastAssistantMessageId = id
    this._lastAssistantRole = role
    return previous !== undefined && previous !== id ? previous : undefined
  }

  clearActiveMessage(id?: string): void {
    if (id !== undefined && this._activeMessageId !== id) return
    this._activeMessageId = undefined
  }

  addChunk(at: number, role: GenerationMessageRole, text: string): number {
    const tokens = estimateTokensFromText(text)
    void role
    if (this._firstChunkAt === undefined) this._firstChunkAt = at
    this._lastChunkAt = at
    this._estimatedTokens += tokens
    if (tokens > 0) {
      this._samples.push({ at, tokens })
      this._prune(at - SPEED_WINDOW_MS)
    }
    return tokens
  }

  /** Trailing-window speed for the live indicator; undefined while the window is empty or too short. */
  speedAt(now: number): number | undefined {
    const first = this._firstChunkAt
    if (first === undefined) return undefined
    const burstSpan = this._burstSpan()
    if (burstSpan !== undefined) {
      if (this._estimatedTokens <= 0) return undefined
      return this._estimatedTokens / (burstSpan / 1000)
    }
    const cutoff = now - SPEED_WINDOW_MS
    this._prune(cutoff)
    let tokens = 0
    for (const s of this._samples) tokens += s.tokens
    if (tokens <= 0) return undefined
    const span = now - Math.max(cutoff, first)
    if (span < MIN_SPEED_SPAN_MS) return undefined
    return tokens / (span / 1000)
  }

  finish(partial: boolean): AcpMessageMetrics | undefined {
    const first = this._firstChunkAt
    const last = this._lastChunkAt
    if (first === undefined || last === undefined || this._estimatedTokens <= 0) return undefined
    const genMs = this._burstSpan() ?? Math.max(0, last - first)
    const tokensPerSecond =
      genMs >= MIN_FINAL_GEN_MS ? this._estimatedTokens / (genMs / 1000) : undefined
    return {
      ...(this._promptSentAt !== undefined
        ? { ttftMs: Math.max(0, first - this._promptSentAt) }
        : {}),
      genMs,
      estimatedTokens: Math.round(this._estimatedTokens),
      ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      ...(partial ? { partial: true as const } : {}),
    }
  }

  /**
   * Duration estimate for a single-arrival burst (all chunks at the same
   * instant) when a prior activity boundary is known. Returns undefined for
   * real streaming spans, where first→last is the measured duration.
   */
  private _burstSpan(): number | undefined {
    const first = this._firstChunkAt
    const last = this._lastChunkAt
    const prior = this._priorActivityAt
    if (first === undefined || last === undefined || prior === undefined) return undefined
    if (last > first || prior >= first) return undefined
    return Math.max(first - prior, MIN_SPEED_SPAN_MS)
  }

  private _prune(cutoff: number): void {
    let drop = 0
    while (drop < this._samples.length && this._samples[drop]!.at < cutoff) drop++
    if (drop > 0) this._samples.splice(0, drop)
  }
}
