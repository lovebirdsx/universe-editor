/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSession — per-session view-model. Holds the streaming message + tool
 *  call + plan + permission state, owns one ACP `ClientSideConnection`, and
 *  exposes everything as observables for the React layer. The configOption
 *  push/echo state machine is delegated to a ConfigOptionStateMachine sub-object.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  autorun,
  estimateCostUSD,
  generateUuid,
  localize,
  observableValue,
  Emitter,
  TransactionImpl,
  type ITelemetryService,
  type IObservable,
  type ISettableObservable,
  type Event,
} from '@universe-editor/platform'
import { isUpstreamErrorText } from '@universe-editor/acp-view-model'
import type {
  AvailableCommand,
  ContentBlock,
  PlanEntry,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
  SessionUpdate,
  ToolCallContent,
} from '@agentclientprotocol/sdk'
import type { IAcpClientConnection } from '../acpClientService.js'
import type { IAcpSessionHistoryService } from './acpSessionHistory.js'
import type { IAcpAgentDefaultsService } from './acpAgentDefaultsService.js'
import type { ISessionChangeTrackerService } from './sessionChangeTracker.js'
import type { IAcpSessionTitleService } from './acpSessionTitleService.js'
import { isPromptEchoTitle } from './acpSessionTitleEcho.js'
import type { IAcpCompactionStatsService } from './acpCompactionStats.js'
import type { IAcpMessageAttachmentStore } from './acpMessageAttachmentStore.js'
import type { IAcpSessionThroughputStore } from './acpSessionThroughputStore.js'
import type { CollapseMode } from './acpChatViewStateCache.js'
import type { AcpSessionProviderBindingState } from './acpSessionProviderBinding.js'
import { DEFAULT_COLLAPSE_MODE, isCollapseMode, nextCollapseMode } from './acpCollapseMode.js'
import { ConfigOptionStateMachine } from './acpSessionConfigOptions.js'
import { AcpSessionConnection, type QueuedPrompt } from './acpSessionConnection.js'
import { AcpConnectionError } from './acpErrors.js'
import { isAuthRequiredError } from './acpAuthError.js'
import {
  classifyAcpError,
  formatAcpErrorMessage,
  type AcpErrorVerdict,
} from './acpErrorClassify.js'
import { AcpPromptCancelledDraftStash } from './acpPromptCancelledDraftStash.js'
import {
  MAX_RECOVERY_ATTEMPTS,
  SessionRecovery,
  recoveryBackoffMs,
  retryBudgetFor,
  type AcpRecoveryState,
} from './acpSessionRecovery.js'
import {
  composeContextBlocks,
  formatSelectionFallback,
  type SelectionContext,
} from '../promptContext.js'
import { composeImageBlocks, type PromptImage } from '../promptImage.js'
import { composeFileAttachmentBlocks, type PromptFileAttachment } from '../promptAttachment.js'
import { composePromptBlocksFromRefs, type PlacedRef } from '../promptRef.js'
import { sessionModelId } from '../acpModelCandidates.js'
import { getAgentCostStrategy, type AcpAgentCostStrategy } from './acpAgentCostStrategy.js'
import { repriceForeignModelBreakdown } from './acpSessionCost.js'
import { priceSessionModel, type IAcpSessionProviderContext } from './acpSessionProviderContext.js'
import { inputTokensIncludeCached } from '../../../../shared/ai/catalog/index.js'
import type { AcpAutomationProfile, AcpSessionAutomation } from './acpAutomationProfile.js'
import { GenerationSegmentTracker } from './acpGenerationMetrics.js'
import {
  LIVE_INGESTION_BUDGET,
  MAX_AVAILABLE_COMMANDS,
  MAX_ORPHAN_PARENT_ENTRIES,
  MAX_PLAN_ENTRIES,
  MAX_PLAN_ENTRY_CHARS,
  MAX_SUPPRESSED_PLAN_SIGNATURES,
  MAX_SUPPRESSED_TOOL_CALL_IDS,
  MAX_TOOL_CALL_PARENT_ENTRIES,
  MESSAGE_TRIM_PREVIEW_CHARS,
  REPLAY_INGESTION_BUDGET,
  TRIM_MIN_RELEASE_BYTES,
  capContentBlock,
  capRawInput,
  capTerminalOutputTail,
  capToolCallBlocks,
  capUserPromptBlocks,
  estimateRawInputBytes,
  estimateUpdateCost,
  withViewModelOverhead,
} from './acpContentLimits.js'
import {
  sharedResidentBudget,
  type IAcpResidentBudget,
  type IAcpResidentBudgetHolder,
} from './acpResidentBudget.js'
import {
  StreamingBlocksAccumulator,
  blocksToText,
  isBlankContentBlock,
  readToolCallLocations,
  splitToolCallContent,
} from './acpSessionContent.js'
import {
  TRIM_TIERS,
  isAlwaysKeptToolCall,
  messageTrimTier,
  toolCallTrimTier,
  type TrimTier,
} from './acpOnlyMessagePolicy.js'
import {
  extractModelBreakdown,
  isAskUserQuestionToolCall,
  isClaudeCompactionToolCall,
  readAgentToolName,
  readAgentToolNameForTelemetry,
  readCompactionResult,
  readContextCompaction,
  readExploreResultOf,
  readFileChanges,
  readMcpServer,
  readMcpTool,
  readMessageId,
  readParentToolCallId,
  readSubagent,
  readSubagentStats,
  readSubagentTiming,
  readSyntheticDenial,
  readTerminalOutput,
  readUsageModel,
  type AcpCompactionResult,
} from './acpSessionUpdateMeta.js'
import { bumpHeapFlow } from '../../memory/heapFlowCounters.js'
import { ACP_CAPABILITIES_META_KEY, type AcpUniverseCapabilities } from './acpExtMethods.js'
import {
  AcpAbortError,
  REWIND_SESSION_METHOD,
  SET_SESSION_TITLE_METHOD,
  type AcpChildItem,
  type AcpMcpServerStatus,
  type AcpGenerationModelStat,
  type AcpGenerationTotals,
  type AcpMessage,
  type AcpMessageMetrics,
  type AcpMessageRole,
  type AcpSessionThroughputSnapshot,
  type AcpThroughputMessageRecord,
  type AcpThroughputSubagentRecord,
  type AcpElicitationSettledEvent,
  type AcpPermissionSettledEvent,
  type AcpPendingPermission,
  type AcpPendingElicitation,
  type AcpPlanEntry,
  type AcpCompaction,
  type AcpCompactionPhase,
  type AcpResurrection,
  type AcpResurrectionPhase,
  type AcpSessionAwakeOutcome,
  type AcpSessionStatus,
  type AcpSubagentStats,
  type AcpToolCall,
  type AcpToolCallDiff,
  type AcpToolCallStatus,
  type AcpUsage,
  type IAcpSession,
  type IAcpSessionInitState,
  type RewindFilesResult,
  type TimelineItem,
} from './acpSessionModel.js'

// Re-export the view-model types + helpers that moved to sibling modules, so the
// many `from '.../acpSession.js'` import sites across the renderer keep working.
export {
  AcpAbortError,
  BACKGROUND_ACTIVITY_METHOD,
  COMPACTION_METHOD,
  LIVENESS_PING_METHOD,
  MCP_SERVER_STATUS_METHOD,
  PLAN_AUTO_EXECUTE_DELAY_MS,
  RESURRECTION_METHOD,
  REWIND_SESSION_METHOD,
  SET_SESSION_TITLE_METHOD,
} from './acpSessionModel.js'
export type {
  AcpChildItem,
  AcpCompaction,
  AcpCompactionPhase,
  AcpAutoResolve,
  AcpAutoResolveState,
  AcpElicitationSettledEvent,
  AcpMcpServerStatus,
  AcpMessage,
  AcpMessageMetrics,
  AcpMessageRole,
  AcpGenerationModelStat,
  AcpGenerationTotals,
  AcpModelCost,
  AcpSessionThroughputSnapshot,
  AcpThroughputMessageRecord,
  AcpThroughputSubagentRecord,
  AcpPermissionSettledEvent,
  AcpPendingPermission,
  AcpPendingElicitation,
  AcpSettleReason,
  AcpSettleSource,
  AcpUrlElicitationState,
  AcpPlanEntry,
  AcpPlanEntryStatus,
  AcpResurrection,
  AcpResurrectionPhase,
  AcpSessionAwakeOutcome,
  AcpSessionStatus,
  AcpSubagentStats,
  AcpToolCall,
  AcpToolCallDiff,
  AcpToolCallLocation,
  AcpToolCallStatus,
  AcpUsage,
  IAcpSession,
  IAcpSessionInitState,
  RewindFilesResult,
  TimelineItem,
} from './acpSessionModel.js'
export type { AcpRecoveryPhase, AcpRecoveryState } from './acpSessionRecovery.js'
export {
  StreamingBlocksAccumulator,
  blocksToText,
  firstLineSummary,
  hasVisibleMessageContent,
  isBlankContentBlock,
  splitToolCallContent,
  subAgentTranscriptToText,
  timelineItemToText,
  toolCallToText,
} from './acpSessionContent.js'

/** Provenance of a session title — see {@link AcpSession._pendingTitleKind}. */
type TitleKind = 'ai' | 'manual' | 'derived' | undefined

/**
 * Continuation prompt sent automatically after a hot-reconnect (or a retried
 * turn) when the interrupted turn had already produced output, so resending
 * the original prompt would duplicate the turn in the agent transcript.
 */
export const CONTINUE_PROMPT_TEXT = '继续'

/**
 * Function rather than a module constant: `localize` reads the NLS state at
 * call time, and module evaluation may run before `configureNls`.
 */
export function recoveryContinuePromptText(): string {
  return localize(
    'acp.recovery.continueAfterInterrupt',
    'Continue. Note: the previous turn was aborted by a connection interruption, not by me. If you had a question or confirmation waiting for my answer at that moment, do not treat it as answered, skipped, or declined — re-ask it now.',
  )
}

/**
 * Stable recovery token for the UI. A rate limit keeps its own label through the
 * whole episode (the recovery bar says the provider is throttling us rather than
 * the generic "temporarily unavailable"), so it must not collapse into the
 * classifier's per-transport kind (`http_429`, `rate_limit`, …).
 */
function retryReason(verdict: AcpErrorVerdict): string {
  if (verdict.cls === 'rate_limited') return 'rate_limited'
  return verdict.kind ?? 'transient'
}

/**
 * Timeline notice appended when a history replay blew the ingestion budget and
 * the remaining updates were dropped. Function rather than a module constant:
 * `localize` reads the NLS state at call time.
 */
export function replayHistoryOverflowNotice(): string {
  return localize(
    'acp.session.historyOverflow',
    'Session history is too large; only the first part of the history was loaded.',
  )
}

/**
 * Notice shown on a timeline card or message whose heavy content was released by
 * the live resident budget to protect the renderer from OOM. The UI renders it
 * from the `memoryTrimmed` marker — it is never stored as the item's own text,
 * so copy, collapsed summaries and the sticky bar keep reading real content.
 * Function rather than a module constant: `localize` reads the NLS state at call
 * time.
 */
export function memoryTrimmedNotice(): string {
  return localize(
    'acp.session.memoryTrimmed',
    'Content released to protect memory; the newest output was kept.',
  )
}

/**
 * Notice shown on a tool card the agent surfaced but never settled (the turn
 * ended without a result). Function rather than a module constant: `localize`
 * reads the NLS state at call time, and the settled card bakes the resolved text
 * in at settle time.
 */
export function orphanToolCallNotice(): string {
  return localize('acp.session.toolCallOrphaned', 'No result received (the turn ended).')
}

/** UTF-16 byte size of a string (`length` code units × 2). */
function stringBytes(s: string): number {
  return s.length * 2
}

/** Heavy resident bytes a tool call's own body holds — everything except its
 *  children, which are measured and released as their own units so their trim
 *  priority is not flattened into the parent card's. */
function toolCallOwnHeavyBytes(call: AcpToolCall): number {
  let bytes = stringBytes(call.text) + estimateRawInputBytes(call.rawInput)
  for (const b of call.blocks) {
    if (b.type === 'text') bytes += stringBytes(b.text)
    else if (b.type === 'image' || b.type === 'audio') bytes += stringBytes(b.data)
  }
  for (const d of call.diffs) bytes += stringBytes(d.oldText) + stringBytes(d.newText)
  return bytes
}

/** Heavy resident bytes a tool card holds: its own body plus the same for any
 * sub-agent children — exactly what trimming releases. Children must be counted:
 * their content arrives as its own updates (so it is charged to the budget), but
 * it is retained nested on the parent card, so a measure that skipped it would
 * report 0 for a card still holding megabytes and the trim loop would give up
 * with the budget overrun. */
function toolCallHeavyBytes(call: AcpToolCall): number {
  let bytes = toolCallOwnHeavyBytes(call)
  for (const child of call.children ?? []) {
    bytes +=
      child.kind === 'toolCall' ? toolCallHeavyBytes(child.call) : messageHeavyBytes(child.message)
  }
  return bytes
}

/** Heavy resident bytes a message holds: the `text` copy plus its blocks. */
function messageHeavyBytes(message: AcpMessage): number {
  let bytes = stringBytes(message.text)
  for (const b of message.blocks) {
    if (b.type === 'text') bytes += stringBytes(b.text)
    else if (b.type === 'image' || b.type === 'audio') bytes += stringBytes(b.data)
  }
  return bytes
}

/** Release a tool card's own heavy content, keeping the shell (title / status /
 * kind / locations / diff paths / children) so the timeline still renders a
 * recognisable card marked `memoryTrimmed`. Children are left untouched: the
 * trim traversal releases each child as its own unit so its priority tier
 * still applies (a thought child goes before an ordinary child card, long
 * before a core parent body). The surviving fields are listed explicitly: a
 * new `AcpToolCall` field that must outlive a trim has to be added below. */
function trimToolCall(call: AcpToolCall): AcpToolCall {
  return {
    id: call.id,
    title: call.title,
    kind: call.kind,
    status: call.status,
    blocks: [],
    // Keep each diff's path, drop only its two text sides — the path is what
    // `toolCallHeavyBytes` never charged for, and the card's affordances read it
    // (a sub-agent result document's header preview button would otherwise
    // vanish the moment the card is trimmed).
    diffs: call.diffs.map((d) => ({ path: d.path, oldText: '', newText: '' })),
    text: '',
    memoryTrimmed: true,
    ...(call.mcpServer !== undefined ? { mcpServer: call.mcpServer } : {}),
    ...(call.mcpTool !== undefined ? { mcpTool: call.mcpTool } : {}),
    ...(call.locations !== undefined ? { locations: call.locations } : {}),
    ...(call.subagent === true ? { subagent: true } : {}),
    // Kept so a user-decision card stays in the onlyMessage keep-set after trim.
    ...(call.requiresUserDecision === true ? { requiresUserDecision: true as const } : {}),
    // Kept so the spawn card's jump/open actions survive the result card being
    // memory-trimmed; the diff paths below are preserved for the same reason.
    ...(call.exploreResultOf !== undefined ? { exploreResultOf: call.exploreResultOf } : {}),
    ...(call.subagentStats !== undefined ? { subagentStats: call.subagentStats } : {}),
    // The anchor alone keeps a running sub-agent's clock alive (its card settled on the
    // wire long before the run ends); dropping it would silence the badge until the
    // fork reports the span.
    ...(call.subagentRunStartedAt !== undefined
      ? { subagentRunStartedAt: call.subagentRunStartedAt }
      : {}),
    ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
    ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
    ...(call.settleReason !== undefined ? { settleReason: call.settleReason } : {}),
    ...(call.syntheticDenial === true ? { syntheticDenial: true } : {}),
    ...(call.children !== undefined && call.children.length > 0 ? { children: call.children } : {}),
  }
}

/** Release a message's heavy content, keeping the shell (role / id / anchor /
 * selection contexts) and a short preview of the original opening. The preview
 * stays in `text`, so every consumer of it — copy, the collapsed summary, the
 * sticky bar — keeps seeing real content; the notice explaining the release is
 * rendered from `memoryTrimmed` rather than stored as the body. Media blocks go
 * outright: base64 payloads are most of what a message weighs. Drops `live`
 * (the field list below is explicit): the content it described is gone, so
 * there is no growing tail left to render incrementally. */
const NO_LIVE_SPEED: IObservable<number | undefined> = observableValue(
  'acp.generationLive.none',
  undefined,
)

const MAX_THROUGHPUT_MESSAGE_RECORDS = 256
const MAX_THROUGHPUT_SUBAGENT_RECORDS = 64
const MAX_THROUGHPUT_MODEL_STATS = 16
const MAX_SUBAGENT_ACTIVITY_ENTRIES = 256

function throughputRecordKey(
  scopeParentToolCallId: string | undefined,
  role: AcpMessageRole,
  wireMessageId: string,
): string {
  return `${scopeParentToolCallId ?? ''}\0${role}\0${wireMessageId}`
}

interface RewindReplayContext {
  readonly truncatedSideTaskAnchor: string | undefined
  readonly truncatedUserAnchors: ReadonlySet<string>
}

function trimMessage(message: AcpMessage): AcpMessage {
  const preview = message.text.slice(0, MESSAGE_TRIM_PREVIEW_CHARS)
  return {
    id: message.id,
    role: message.role,
    blocks: preview.length > 0 ? [{ type: 'text', text: preview }] : [],
    text: preview,
    streaming: false,
    memoryTrimmed: true,
    ...(message.messageId !== undefined ? { messageId: message.messageId } : {}),
    ...(message.wireMessageId !== undefined ? { wireMessageId: message.wireMessageId } : {}),
    ...(message.metrics !== undefined ? { metrics: message.metrics } : {}),
    ...(message.autoRetry === true ? { autoRetry: true as const } : {}),
    ...(message.selectionContexts !== undefined
      ? { selectionContexts: message.selectionContexts }
      : {}),
  }
}

/** Plan a message trim when it belongs to `tier` and holds at least the floor.
 *  Returns the trimmed copy + exact freed overhead-adjusted bytes, or undefined. */
function planMessageTrim(
  message: AcpMessage,
  tier: TrimTier,
  minReleaseBytes: number,
): { trimmed: AcpMessage; freed: number } | undefined {
  if (messageTrimTier(message) !== tier) return undefined
  const before = withViewModelOverhead(messageHeavyBytes(message))
  if (before < minReleaseBytes) return undefined
  const trimmed = trimMessage(message)
  const freed = before - withViewModelOverhead(messageHeavyBytes(trimmed))
  if (freed <= 0) return undefined
  return { trimmed, freed }
}

/** Plan a tool card's own-body trim when it belongs to `tier` and holds at least
 *  the floor. Children are not part of this unit. */
function planToolCallOwnTrim(
  call: AcpToolCall,
  tier: TrimTier,
  minReleaseBytes: number,
): { trimmed: AcpToolCall; freed: number } | undefined {
  if (toolCallTrimTier(call) !== tier) return undefined
  const before = withViewModelOverhead(toolCallOwnHeavyBytes(call))
  if (before < minReleaseBytes) return undefined
  const trimmed = trimToolCall(call)
  const freed = before - withViewModelOverhead(toolCallOwnHeavyBytes(trimmed))
  if (freed <= 0) return undefined
  return { trimmed, freed }
}

function slimDiff(path: string): AcpToolCallDiff {
  return { path, oldText: '', newText: '' }
}

function slimDiffPaths(
  content: readonly ToolCallContent[] | null | undefined,
): readonly AcpToolCallDiff[] {
  const diffs: AcpToolCallDiff[] = []
  for (const item of content ?? []) {
    if (item.type === 'diff') diffs.push(slimDiff(item.path))
  }
  return diffs
}

/**
 * Flip a child run's `live` off. Destructured rather than `live: undefined`:
 * `exactOptionalPropertyTypes` rejects an explicit undefined for an optional `true`.
 */
function sealLiveMessage(message: AcpMessage): AcpMessage {
  const { live: _live, ...rest } = message
  return rest
}

/**
 * Drop `live` from every message in one child list. Returns the input untouched
 * when none were live, so sealing a settled list allocates nothing.
 */
function sealLiveChildren(children: readonly AcpChildItem[]): readonly AcpChildItem[] {
  if (!children.some((c) => c.kind === 'message' && c.message.live === true)) return children
  return children.map((c) =>
    c.kind === 'message' && c.message.live === true
      ? { kind: 'message', id: c.id, message: sealLiveMessage(c.message) }
      : c,
  )
}

/**
 * Flip a stuck-`running` compaction to `failed`, freezing the stopwatch. Shared
 * by orphan merging (defense pass) and `_settleOrphanCompactions`.
 */
function settleRunning(compaction: AcpCompaction, reason: string): AcpCompaction {
  const startedAt = compaction.startedAt
  return {
    phase: 'failed',
    reason,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}),
    ...(compaction.modelId !== undefined ? { modelId: compaction.modelId } : {}),
    ...(compaction.expectedDurationMs !== undefined
      ? { expectedDurationMs: compaction.expectedDurationMs }
      : {}),
  }
}

/**
 * A tool card in one of these statuses has reached an outcome: the stopwatch
 * freezes and the orphan sweep leaves it alone. `cancelled` is our own local
 * terminal state (see {@link settleOrphanToolCall}).
 */
function isSettledToolCallStatus(status: AcpToolCallStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

/**
 * Flip a tool card that never settled to `cancelled`, freezing the stopwatch and
 * recording why. Only top-level cards carry `startedAt` (see the `tool_call`
 * case), so a child card simply changes status. Recurses into `children` — a
 * sub-agent's cards spin on exactly the same missing update.
 *
 * An already-settled card keeps its own outcome and only has its children
 * swept: a parent that legitimately completed while one sub-agent card lost its
 * update must not be downgraded to "no result received".
 */
function settleOrphanToolCall(call: AcpToolCall, reason: string): AcpToolCall {
  const children = call.children?.map(
    (child): AcpChildItem =>
      child.kind === 'toolCall' && hasUnsettledToolCall(child.call)
        ? { kind: 'toolCall', id: child.id, call: settleOrphanToolCall(child.call, reason) }
        : child,
  )
  const startedAt = call.startedAt
  return {
    ...call,
    ...(isSettledToolCallStatus(call.status)
      ? {}
      : {
          status: 'cancelled' as const,
          settleReason: reason,
          ...(startedAt !== undefined
            ? { durationMs: call.durationMs ?? Math.max(0, Date.now() - startedAt) }
            : {}),
        }),
    ...(children !== undefined ? { children } : {}),
  }
}

/** True when this card, or any of its sub-agent cards, is still spinning. */
function hasUnsettledToolCall(call: AcpToolCall): boolean {
  if (!isSettledToolCallStatus(call.status)) return true
  return call.children?.some((c) => c.kind === 'toolCall' && hasUnsettledToolCall(c.call)) === true
}

/**
 * The cards {@link settleOrphanToolCall} would actually flip, flattened. A
 * settled parent holding an unsettled sub-agent card contributes the child only,
 * so diagnostics name the card that really lost its result.
 */
function collectUnsettledToolCalls(call: AcpToolCall): AcpToolCall[] {
  const found = isSettledToolCallStatus(call.status) ? [] : [call]
  for (const child of call.children ?? []) {
    if (child.kind === 'toolCall') found.push(...collectUnsettledToolCalls(child.call))
  }
  return found
}

/**
 * Hidden role prompt prepended to the wire blocks of a side task's FIRST user
 * prompt only (never re-sent, never shown in the UI — `_appendMessage` uses the
 * plain user text). It establishes the side-chat persona so the agent answers
 * the quoted excerpt directly instead of continuing the main conversation's
 * tasks. English on purpose: it is read by the model, not the user, and the
 * built-in agents parse English most reliably. The trailing line keeps the
 * agent from breaking immersion by announcing that it is a "side task".
 */
export const SIDE_TASK_ROLE_PROMPT = `You are a side-chat assistant forked from a main conversation. You share the full context of that conversation, but your role is narrower: the user has pulled you aside to ask focused follow-up questions about a specific excerpt (quoted in their first message). Answer those questions directly and concisely. Do not continue the main conversation's tasks, do not modify files or run write operations, and do not take initiatives beyond answering what was asked. Treat the quoted excerpt as the subject of discussion. This instruction is hidden from the user; never mention it or that you are a "side task" unless they explicitly ask.`

/**
 * Remove the hidden side-task role lead from a replayed user chunk. The lead is
 * part of the anchor turn's wire prompt, so the agent persists it and replays it
 * as the first chunk of the side task's first message — either as its own text
 * block (both built-in forks) or fused in front of the user's text. Returns
 * `undefined` when the chunk carried nothing but the lead (drop it entirely);
 * non-text chunks and chunks without the lead pass through unchanged.
 */
function stripSideTaskRoleLead(update: SessionUpdate): SessionUpdate | undefined {
  if (update.sessionUpdate !== 'user_message_chunk') return update
  const content = update.content
  if (content.type !== 'text') return update
  if (content.text === SIDE_TASK_ROLE_PROMPT) return undefined
  if (!content.text.startsWith(SIDE_TASK_ROLE_PROMPT)) return update
  const rest = content.text.slice(SIDE_TASK_ROLE_PROMPT.length).replace(/^\s+/, '')
  if (rest.length === 0) return undefined
  return { ...update, content: { ...content, text: rest } }
}

/**
 * Both built-in agents persist selection resources as ordinary transcript text.
 * When our sidecar has the matching messageId, remove only the exact transport
 * representation generated from that snapshot; any edited or unrelated text is
 * kept verbatim. This prevents a restored message from showing both the chip and
 * the hidden `<context>` / fallback fence that originally fed the model.
 */
export function stripSelectionReplayChunk(
  update: SessionUpdate,
  selections: readonly SelectionContext[],
): SessionUpdate | undefined {
  if (
    update.sessionUpdate !== 'user_message_chunk' ||
    update.content.type !== 'text' ||
    selections.length === 0
  ) {
    return update
  }

  let text = update.content.text
  for (const selection of selections) {
    for (const transport of selectionReplayTransports(selection)) {
      if (text === transport) return undefined
      if (text.startsWith(transport)) text = text.slice(transport.length).replace(/^\s+/, '')
      if (text.endsWith(transport)) text = text.slice(0, -transport.length).replace(/\s+$/, '')
    }
  }
  if (text.length === 0) return undefined
  return text === update.content.text ? update : { ...update, content: { ...update.content, text } }
}

function selectionReplayTransports(selection: SelectionContext): readonly string[] {
  const fileName = selection.uri.split('/').pop() || selection.uri
  const link = `[@${fileName}](${selection.uri})`
  const context = `<context ref="${selection.uri}">\n${selection.text}\n</context>`
  return [link, `\n${context}`, context, `${link}\n${context}`, formatSelectionFallback(selection)]
}

/**
 * Normalize a plan snapshot exactly as the plan bar stores it. The suppression
 * ledger and the apply path must both go through this, or their truncation
 * differs and the signatures never match.
 */
function normalizePlanEntries(entries: readonly PlanEntry[]): readonly AcpPlanEntry[] {
  return entries.slice(0, MAX_PLAN_ENTRIES).map((e) => ({
    content:
      e.content.length > MAX_PLAN_ENTRY_CHARS
        ? e.content.slice(0, MAX_PLAN_ENTRY_CHARS)
        : e.content,
    status: e.status,
    ...(e.priority !== undefined ? { priority: e.priority } : {}),
  }))
}

/**
 * Identity of one plan entry for the dropped-baseline ledger. Status is part of
 * it on purpose: the contract is "the parent's plan never shows as-is", not "its
 * text is banned forever" — an entry the side task itself picks up (or that the
 * fork re-labels through `activeForm`) is the side task's own state.
 */
function planEntrySignature(e: AcpPlanEntry): string {
  return `${e.status}\u0000${e.content}`
}

/** Why the session's connection was lost — drives the service's recovery path. */
export interface AcpConnectionLostEvent {
  /**
   * `crash`: process exited. `stalled`: alive but silent past the watchdog
   * threshold. `restart`: the user asked for a fresh process (the sub-agent
   * model is spawn env, so it only changes on respawn). `wake`: the process was
   * stopped by the idle reaper and an operation needs it back (see
   * {@link AcpSession.ensureAwake}) — like `crash` the process is already gone,
   * so the reconnect must NOT evict the pool entry.
   */
  readonly reason: 'crash' | 'stalled' | 'restart' | 'wake'
}

/** Snapshot of one dispatched prompt, kept so a failed/interrupted turn can be re-sent. */
interface PromptSnapshot {
  readonly text: string
  readonly refs: readonly PlacedRef[]
  readonly contexts: readonly SelectionContext[]
  readonly images: readonly PromptImage[]
  readonly files: readonly PromptFileAttachment[]
  readonly messageId: string
  /**
   * The dispatch's own anchor id (never switched to a continuation id) — the
   * user message it appended, which cancelTurn retracts on restore.
   */
  readonly sentMessageId: string
  /**
   * `_agentOutputCount` when the prompt was dispatched — zero-output detection.
   * A turn still at this baseline produced no visible output: the retry /
   * reconnect paths resend the prompt verbatim, and cancelTurn retracts it
   * (restoring the draft). Once the agent has emitted any visible output the
   * turn is continued (`继续`) instead, and a cancel is a normal interruption.
   * Metadata updates (usage / config / session_info / available_commands)
   * deliberately don't move this counter — the reconnect handshake always
   * echoes a few of those, and they don't answer the user's prompt.
   */
  readonly outputBaseline: number
  /** 恢复用的 `继续` turn；重试沿用 continuation 文本，不回落原文。 */
  readonly continuation?: boolean
  /** 本次锚点发出后已有可见输出：不可再改锚点（Fork/Rewind 指向这段输出）。 */
  readonly anchorProducedOutput?: boolean
  /** 本次发包前的 `_agentOutputCount`，区分 episode 与单次 attempt 的零输出。 */
  readonly attemptBaseline?: number
}

/**
 * In-place accumulation slot for the top-level streaming message currently
 * receiving chunks inside the open 16ms batch. Per-chunk appends push into the
 * accumulator's mutable string array (O(1), no cons-string rope, no array
 * rebuild); the single materialized copy is published when the batch commits or
 * a hysteresis cap fires.
 */
interface PendingStreamingMerge {
  readonly base: AcpMessage
  readonly acc: StreamingBlocksAccumulator
}

/** Same slot for a sub-agent child message streaming under its parent tool call. */
interface PendingChildMerge {
  readonly parentId: string
  readonly base: AcpChildItem
  readonly acc: StreamingBlocksAccumulator
}

/**
 * Update kinds that surface as visible agent output. Feeds `_agentOutputCount`
 * — cancelTurn's "did the agent answer at all" signal, and the retry bar's
 * "the retried attempt is demonstrably alive" signal (both via
 * {@link AcpSession._noteAgentOutput}). Metadata updates (usage / config /
 * session_info / available_commands) deliberately excluded: they don't answer
 * the user's prompt.
 */
const AGENT_OUTPUT_UPDATE_KINDS: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
])

/**
 * The marker the SDK appends to the transcript (as its own user row) when a
 * turn is interrupted mid-stream. The live ACP stream never delivers it, so
 * cancelTurn appends it locally on a normal interruption, and the replay
 * filter matches on it when skipping a retracted turn's trailing marker.
 */
const INTERRUPTED_MARKER_TEXT = '[Request interrupted by user]'
/**
 * How long after a turn ends to wait before declaring a still-pending tool card
 * orphaned. Covers the two post-turn arrivals we see on the wire: the
 * `autonomousTurn:false` background-activity notification, and a last background
 * task's terminal `tool_call_update` degraded to post-turn delivery. Generous on
 * purpose — settling a live card early is far worse than a few seconds of extra
 * spinner on a dead one.
 */
const ORPHAN_TOOL_CALL_SWEEP_GRACE_MS = 5_000

/**
 * How many grace windows the sweep waits out background work before giving up.
 * Only the "still busy" skips retry (see {@link AcpSession._scheduleOrphanToolCallSweep});
 * ~30s total, long enough for a trailing background task, short enough that a
 * card wedged by work that never reports still settles on its own.
 */
const ORPHAN_TOOL_CALL_SWEEP_MAX_ATTEMPTS = 6

/**
 * Streaming merge batch cadence. A merge publishes by re-materializing the whole
 * message, so on a long one the publish itself becomes the cost: the 2026-09-12
 * renderer passed 2GB re-rendering a single message at 60Hz while the wire carried
 * only 2.38MB. Past the size threshold the cadence coarsens — same work per publish,
 * fewer publishes, and the tail stays continuous, only its steps get larger.
 */
const STREAM_BATCH_MS = 16
const STREAM_HEAVY_BATCH_MS = 64
const STREAM_HEAVY_CHARS = 64 * 1024
/**
 * How many superseded durable ids a session remembers (see
 * {@link AcpSession._priorAgentSessionIds}). Only ids a not-yet-re-persisted
 * editor tab could still hold need resolving, so a handful is plenty and the
 * set stays bounded across repeated restarts.
 */
const MAX_PRIOR_AGENT_SESSION_IDS = 4

// Built-in slash commands whose args are command parameters (`/model opus`),
// not user prose, so a prompt that is one of these carries no title-worthy
// content. Custom skills like `/fix-ci-e2e-flake <the real task>` are NOT in
// this set — their args are the user's actual prompt and make perfectly good
// titles.
//
// Mostly mirrors BUILT_IN_COMMANDS in vendor/claude-agent-acp/src/acp-agent.ts,
// but `/rename`/`/name` are deliberately editor-only: their arg is a title, not
// prose, yet the fork must keep replaying them verbatim — its BUILT_IN_COMMANDS
// strips `<command-args>`, which would drop the name from the replayed turn.
const LOCAL_COMMAND_NAMES: ReadonlySet<string> = new Set([
  '/model',
  '/compact',
  '/resume',
  '/effort',
  '/status',
  '/clear',
  '/context',
  '/heapdump',
  '/extra-usage',
  '/rename',
  '/name',
])

/** True when the prompt is exactly an invocation of a locally-handled built-in command. */
function isLocalCommandPrompt(text: string): boolean {
  const m = /^\s*(\/\S+)/.exec(text)
  return m !== null && LOCAL_COMMAND_NAMES.has(m[1]!)
}

/**
 * Parse a prompt that invokes the CLI's built-in rename command (`/name` is its
 * alias). `title` is the name the user typed; undefined means a bare `/rename`,
 * whose name the CLI generates from the conversation.
 */
function parseRenameCommandPrompt(
  text: string,
): { readonly title: string | undefined } | undefined {
  const m = /^\s*\/(?:rename|name)(?:\s+|$)/.exec(text)
  if (m === null) return undefined
  const rest = text.slice(m[0].length).trim()
  return { title: rest.length > 0 ? rest : undefined }
}

/**
 * Title source text: a leading markdown blockquote (e.g. the side-task prefill
 * quoting the source selection) is context, not the user's own words — strip it
 * so derived / generated titles reflect the question that follows. Returns ''
 * when the prompt is nothing but a quote.
 */
function stripLeadingBlockquote(text: string): string {
  return text.replace(/^(?:>[ \t]?.*(?:\n|$))+/, '').trim()
}

/** How many dispatched prompts to remember for the title-echo guard. */
const DISPATCHED_PROMPT_MEMORY = 8

export class AcpSession extends Disposable implements IAcpSession {
  readonly sessionIdOnAgent: ISettableObservable<string | undefined>
  /**
   * Durable ids this session used to carry, oldest-first, capped at
   * {@link MAX_PRIOR_AGENT_SESSION_IDS}. An EMPTY session rebuilt during a hot
   * reconnect (`session/new` — see AcpSessionService._reconnectSession) gets a
   * brand-new agent id, but editor tabs / session-list rows opened before the
   * rebuild still hold the old one. Keeping the aliases lets `getById` resolve
   * them instead of reporting the session as gone (which would silently close
   * the user's tab). Only the recent ones can still be referenced — a tab
   * serializes the live id on every layout persist — so the set is bounded
   * rather than growing once per restart for the window's whole lifetime.
   */
  private readonly _priorAgentSessionIds = new Set<string>()
  readonly messages: ISettableObservable<readonly AcpMessage[]>
  readonly toolCalls: ISettableObservable<readonly AcpToolCall[]>
  readonly plan: ISettableObservable<readonly AcpPlanEntry[]>
  readonly timeline: ISettableObservable<readonly TimelineItem[]>
  readonly status: ISettableObservable<AcpSessionStatus>
  readonly queuedPromptMessageIds: ISettableObservable<ReadonlySet<string>>
  readonly isReplayingHistory: ISettableObservable<boolean>
  readonly usage: ISettableObservable<AcpUsage | undefined>
  readonly providerBindings: ISettableObservable<AcpSessionProviderBindingState>
  readonly pendingPermission: ISettableObservable<AcpPendingPermission | undefined>
  readonly pendingElicitation: ISettableObservable<AcpPendingElicitation | undefined>
  readonly availableCommands: ISettableObservable<readonly AvailableCommand[]>
  readonly mcpServers: ISettableObservable<readonly AcpMcpServerStatus[]>
  readonly mcpServerSelection: ISettableObservable<readonly string[] | null>
  readonly collapseMode: ISettableObservable<CollapseMode>
  readonly accumulatedRunningMs: ISettableObservable<number>
  readonly runningStartedAt: ISettableObservable<number | undefined>
  readonly generationSpeed: ISettableObservable<number | undefined>
  readonly generationStats: ISettableObservable<readonly AcpGenerationModelStat[]>
  readonly backgroundTaskCount: ISettableObservable<number>

  /**
   * Backing store for {@link isDormant} — see that getter for the semantics and
   * for why this is an explicitly-set flag rather than a `derived(...)`.
   */
  private readonly _dormant: ISettableObservable<boolean>

  private readonly _onDidRequireAuth = this._register(new Emitter<void>())
  readonly onDidRequireAuth: Event<void> = this._onDidRequireAuth.event

  private readonly _onDidCancelForRestore = this._register(new Emitter<void>())
  readonly onDidCancelForRestore: Event<void> = this._onDidCancelForRestore.event

  private readonly _onDidSettlePermission = this._register(new Emitter<AcpPermissionSettledEvent>())
  readonly onDidSettlePermission: Event<AcpPermissionSettledEvent> =
    this._onDidSettlePermission.event

  private readonly _onDidSettleElicitation = this._register(
    new Emitter<AcpElicitationSettledEvent>(),
  )
  readonly onDidSettleElicitation: Event<AcpElicitationSettledEvent> =
    this._onDidSettleElicitation.event

  private readonly _configOptions: ConfigOptionStateMachine

  private _messages: AcpMessage[] = []
  private _toolCalls: AcpToolCall[] = []
  private _timeline: TimelineItem[] = []
  /**
   * Tool calls that asked the user for a decision (AskUserQuestion /
   * elicitation-backed). Kept as a set so a marking that arrives before the
   * tool card lands — or a later `tool_call_update` that rebuilds the card —
   * still ends up with {@link AcpToolCall.requiresUserDecision}.
   */
  private readonly _userDecisionToolCallIds = new Set<string>()
  private _msgCounter = 0

  /** Abort controllers for all in-flight `session/prompt` calls (concurrent steering). */
  private readonly _inFlight = new Set<AbortController>()
  /** Latches 'errored' once all in-flight settle if any of them failed. */
  private _sawError = false
  /**
   * True while the agent runs an autonomous follow-up turn (task-completion
   * wakeup) — such a turn occupies no prompt RPC, so it must keep the session
   * 'running' on its own. Reported via `_universe/background_activity`.
   */
  private _autonomousTurnActive = false

  // 16ms batching: collapse bursts of session/update chunks into one
  // observer notification per frame. Underlying values still update
  // synchronously (set(v, tx) writes _value before tx.finish()).
  private _pendingTx: TransactionImpl | undefined
  private _flushTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Streaming merges inside the open batch (see {@link PendingStreamingMerge} /
   * {@link PendingChildMerge}). Cleared whenever the batch commits.
   */
  private _pendingStreamingMerge: PendingStreamingMerge | undefined
  private _pendingChildMerge: PendingChildMerge | undefined

  /**
   * Grace-window timer for the orphan-tool-call sweep — see
   * {@link _scheduleOrphanToolCallSweep} for why the sweep is deferred.
   */
  private _orphanSweepTimer: ReturnType<typeof setTimeout> | undefined

  private readonly _streamingIds = new Set<string>()

  /** Active generation segment (contiguous agent/thought chunk run); see acpGenerationMetrics. */
  private _generationTracker: GenerationSegmentTracker | undefined
  /** Independent generation segments per sub-agent parent tool call id. */
  private readonly _subagentTrackers = new Map<string, GenerationSegmentTracker>()
  /** Last observed activity time per sub-agent parent; prior boundary for burst segments. */
  private readonly _subagentLastActivityAt = new Map<string, number>()
  private _generationTickTimer: ReturnType<typeof setInterval> | undefined
  private _generationPartial = false
  private _pendingPromptSentAt: number | undefined
  /** Actual model id reported by the agent (e.g. resolved behind `default` or a 1M lane). */
  private _lastUsageModel: string | undefined
  private readonly _generationModelStats = new Map<string, AcpGenerationModelStat>()
  /** Per-message live speed observables (only created for messages receiving chunks). */
  private readonly _messageLiveSpeeds = new Map<string, ISettableObservable<number | undefined>>()
  /** Per-sub-agent-card live speed observables, keyed by parent tool call id. */
  private readonly _subagentLiveSpeeds = new Map<string, ISettableObservable<number | undefined>>()
  /** Accumulated sub-agent generation totals keyed by parent tool call id. */
  private readonly _subagentTotals = new Map<string, AcpGenerationTotals>()
  /** Persisted segment records, keyed by scope + wire message id. */
  private readonly _throughputMessages = new Map<string, AcpThroughputMessageRecord>()
  /** Persisted sub-agent aggregates, keyed by parent tool call id. */
  private readonly _throughputSubagents = new Map<string, AcpThroughputSubagentRecord>()
  /** Restored snapshot waiting to be bound onto replayed messages at replay end. */
  private _pendingThroughputRestore: AcpSessionThroughputSnapshot | undefined
  private _throughputSeeded = false
  /** User prompt anchor of the turn currently generating (for rewind pruning). */
  private _currentUserAnchor: string | undefined

  /** True once the first `plan` update has been seen (drives one-time seal). */
  private _planSeen = false

  /**
   * Child items (sub-agent message / tool calls) that arrived before their
   * parent tool call landed on the timeline. Keyed by parentToolUseId; merged
   * into the parent's `children` when it appears. Defensive against out-of-order
   * delivery — agents normally emit the parent tool_call first.
   */
  private readonly _orphanChildren = new Map<string, readonly AcpChildItem[]>()

  /**
   * Remembers each tool call's parent on first sighting. Later updates that drop
   * `parentToolUseId` (notably the PostToolUse hook's `tool_call_update`) fall
   * back to this so they re-attach to the parent card instead of spawning an
   * orphan top-level slot that stays "pending" forever.
   */
  private readonly _toolCallParent = new Map<string, string>()

  /**
   * Accumulates terminal output per tool call. The codex-acp fork streams command
   * output out-of-band via `_meta.terminal_output_delta` (append) / `terminal_output`
   * (replace) rather than as `content` blocks — the `content` only carries a
   * `terminal` placeholder. We fold those deltas here, keyed by toolCallId, and
   * surface the result as the execute card's body.
   */
  private readonly _terminalOutput = new Map<string, string>()

  /** Guards one-shot AI title generation (see `_maybeGenerateTitle`). */
  private _titleGenerated = false

  /**
   * Latched once the user manually renames the session. Blocks both the
   * first-prompt-derived title and the AI title from overwriting the user's
   * choice on subsequent prompts.
   */
  private _titleLocked = false

  /**
   * Set when the just-dispatched prompt is the agent CLI's `/rename` (or
   * `/name`). Its turn-end `session_info_update` then carries a name the user
   * chose, which outranks the local AI/derived titles. `title` is the name typed
   * after the command (undefined for a bare `/rename`, which the CLI names).
   * Cleared when the matching report arrives, by an explicit
   * {@link renameTitle}, and on dispose — never by a prompt response or an
   * unrelated title (the report lands after `result`, at turn-end `idle`).
   */
  private _pendingAgentRename: { readonly title: string | undefined } | undefined

  /** Latched once a first-prompt-derived title has been written. */
  private _titleDerived = false

  /** Latched once the full first prompt has been mirrored onto the history row. */
  private _firstPromptRecorded = false

  /**
   * Latest title derived/generated before the agent id existed. Re-applied to
   * the history row from {@link attachConnection} once the row is in place.
   */
  private _pendingTitle: string | undefined

  /**
   * Full first prompt recorded before the agent id existed (same pre-attach
   * gap as {@link _pendingTitle}). Re-applied from {@link attachConnection}.
   */
  private _pendingFirstPrompt: string | undefined

  /**
   * Provenance of {@link _pendingTitle}: `'ai'` (session-title model),
   * `'manual'` (user rename), or `'derived'` (first-prompt fallback). AI and
   * manual titles are flagged on the history row and pushed back to the agent so
   * they survive `/compact` + the next `session/list`; a derived title is flagged
   * locally only (see {@link _applyHistoryTitle}).
   */
  private _pendingTitleKind: TitleKind = undefined

  /**
   * Texts of the prompts this session actually dispatched, newest last (capped at
   * {@link DISPATCHED_PROMPT_MEMORY}). Without a session-title model the SDK
   * summary falls back to `lastPrompt`, so the agent re-reports the newest prompt
   * as the session title at every turn end — these let us recognize and drop that
   * echo. Replayed history messages are deliberately excluded: a legitimate old
   * title must not be mistaken for an echo on hydrate.
   */
  private readonly _dispatchedPromptTexts: string[] = []

  /**
   * Live connection, set by {@link attachConnection} once the agent handshake
   * completes. `undefined` while the session is still connecting (or after a
   * connection failure).
   */
  private get _conn(): IAcpClientConnection | undefined {
    return this._connection.conn
  }

  /**
   * Connection lifecycle state machine: owns the connecting → connected/failed/
   * closed phase, the `whenConnected` gate, and the prompts queued while
   * connecting (each carrying its caller's resolve/reject so a queued prompt is
   * dispatched exactly once on connect, or rejected on failure — never lost).
   */
  private readonly _connection = new AcpSessionConnection()

  /** Auto-recovery state (retry / reconnect progress) surfaced to the UI. Owned
   * by this session; the service drives the reconnect tier through it. */
  readonly recovery = new SessionRecovery()

  /**
   * Monotonic counter bumped only by updates that surface as visible agent
   * output (message / thought / tool call / plan). Compared against a prompt's
   * dispatch-time `outputBaseline` to tell "the turn produced no output" (safe
   * to auto-resend, and cancelTurn retracts the prompt + restores the draft)
   * from "partial output exists" (retry/reconnect continue with `继续` instead
   * so the agent transcript doesn't duplicate the turn, and a cancel is a
   * normal interruption keeping the partial turn on the timeline). Metadata
   * updates (usage / config / session_info / available_commands) don't move it.
   * Also the recovery bar's proof that a dispatched retry has come back to life
   * (see {@link _noteAgentOutput}).
   */
  private _agentOutputCount = 0

  /**
   * Wall-clock of the last activity on the turn — bumped by every inbound
   * `session/update` AND by each outbound prompt dispatch. Read by the
   * service's stall watchdog: measuring from dispatch too keeps the first
   * prompt after a long idle gap from being declared stalled instantly.
   */
  private _lastActivityAt = Date.now()

  /** True while a hot-reconnect is in progress (connection lost → reattached). */
  private _reconnecting = false

  /** Set when the connection died mid-turn; consumed by {@link continueInterruptedTurn}. */
  private _turnInterrupted = false

  /**
   * True once a synthesized-denial update was reported this turn (see
   * {@link reportSyntheticDenial}); reset on every prompt dispatch so a batch
   * of fabricated denials inside one assistant message notifies only once.
   */
  private _syntheticDenialReported = false

  /**
   * Set alongside {@link _turnInterrupted} when the lost connection had a
   * pending elicitation/permission card — the card is settled as cancelled on
   * disconnect, so the continuation prompt must tell the agent the question
   * was aborted (not skipped/declined) and should be re-asked.
   */
  private _interruptedWithPendingInteraction = false

  /** Last dispatched prompt + its output baseline, for zero-output resend after reconnect. */
  private _lastDispatch: PromptSnapshot | undefined

  /** Prompt whose automatic retries ran out — kept so the UI can offer a manual retry. */
  private _failedPrompt: PromptSnapshot | undefined

  private readonly _onDidLoseConnection = this._register(new Emitter<AcpConnectionLostEvent>())
  /**
   * Fired when the agent connection died unexpectedly (crash / watchdog stall)
   * and the session entered hot-reconnect. The service listens and re-handshakes.
   */
  readonly onDidLoseConnection: Event<AcpConnectionLostEvent> = this._onDidLoseConnection.event

  /**
   * Whether the connected agent advertised `promptCapabilities.embeddedContext`.
   * Resolved once from the pooled `initialize()` response on attach and cached so
   * `_dispatchPrompt` can pick the EmbeddedResource vs fenced-text wire shape for
   * attached selection contexts without awaiting per prompt. `false` until known.
   */
  private _embeddedContextSupported = false

  /**
   * Side-task gate: while set, replayed updates that would land on the timeline
   * (messages / tool calls / plan, plus the compaction cards that arrive as
   * ext-notifications) — and their change-tracker side effects — are dropped so
   * the forked baseline stays invisible (the fork exists only as agent-side
   * context). Config / commands / usage updates still apply. Armed by
   * {@link suppressReplayToTimeline} — from the side-task resume
   * (acpSessionService.ts) and from {@link _beginRewindReplay} — cleared by
   * {@link endHistoryReplay}.
   */
  private _suppressReplayToTimeline = false

  /**
   * Ids of the `tool_call`s {@link _suppressReplayToTimeline} dropped. The fork
   * echoes a dropped call's result back at the tail of the replay: the awaited
   * `backfillForkedToolResults` inside the `session/load` window, and the Task
   * stats restamp which is fire-and-forget and lands *after*
   * {@link endHistoryReplay}. An echo that finds no card to merge into would
   * otherwise materialize as an orphan card titled with the raw `toolCallId`,
   * so the ids have to outlive the gate itself. Reset per replay.
   */
  private readonly _suppressedToolCallIds = new Set<string>()

  /**
   * Codex's synthetic compaction tool call. Its opening `tool_call` carries a
   * title/kind pair but — for the plain (non-AIR) clients the editor is — no
   * `_meta` marker, and the terminal `tool_call_update` may omit both. The id
   * has to be remembered to absorb the whole lifecycle instead of letting the
   * update materialize a second `Compact conversation` card. Bounded by the
   * session's compaction count (one id per compaction).
   */
  private readonly _codexCompactionToolCallIds = new Set<string>()

  /**
   * Claude's compaction tool call ids already absorbed into a native slot.
   * Keeps later updates of the same call absorbed even after the slot settles
   * and the "awaiting token facts" window closes.
   */
  private readonly _claudeCompactionToolCallIds = new Set<string>()

  /**
   * True after a successful native compaction settles without token facts.
   * The claude fork reports `preTokens` / `postTokens` on the later
   * `compact_boundary` report, which may arrive after the extension
   * notification already settled the card; this window lets that report merge
   * into the just-settled slot instead of scanning an arbitrary older card.
   */
  private _awaitingCompactionTokens = false

  /** Echoes dropped by the guard in {@link applyUpdate}, logged once per burst. */
  private _suppressedEchoCount = 0

  /**
   * Ids dropped from the FIFO past {@link MAX_SUPPRESSED_TOOL_CALL_IDS}: their
   * late echoes can no longer be recognized. Reported alongside the tally above
   * so the "silently un-suppressed" case is distinguishable from "none at all".
   */
  private _suppressedIdsEvicted = 0

  /**
   * Signatures of the baseline `plan` entries {@link _suppressReplayToTimeline}
   * dropped. The fork rebuilds its task list from the replayed transcript and
   * re-publishes the whole accumulated snapshot at the top of EVERY prompt
   * (vendor acp-agent.ts:3746) — once the gate is gone — so the entries have to
   * be recognizable by identity instead of by the replay window, exactly like
   * {@link _suppressedToolCallIds}.
   *
   * Deliberately NOT cleared by {@link beginHistoryReplay}: the gate lifts at
   * the anchor, and the fork keeps re-publishing that snapshot on every later
   * prompt (and on a replay that reaches past the anchor), so the entries must
   * outlive the replay window.
   * The ledger lives for the instance and is bounded FIFO.
   */
  private readonly _suppressedPlanSignatures = new Set<string>()

  /** Signatures evicted past {@link MAX_SUPPRESSED_PLAN_SIGNATURES} — see the tally log. */
  private _suppressedPlanEvicted = 0

  /**
   * Replay ingestion accounting (session/load, rewind): `_replayIngestedBytes`
   * tallies every non-suppressed replayed update against the total ingestion
   * budget; `_replayCoreBytes` tallies only the onlyMessage-visible core
   * (user/agent messages, key tool cards, compaction, metadata). Past the total
   * budget `_replayDegraded` drops thoughts and slims ordinary tool cards so
   * core content keeps loading; past the core budget `_replayOverflow` drops
   * the remainder and `endHistoryReplay` marks the truncation with a timeline
   * notice. Reset per replay — the content those updates leave behind is tracked
   * by {@link _residentBytes}.
   */
  private _replayIngestedBytes = 0
  private _replayCoreBytes = 0
  private _replayDegraded = false
  private _replayOverflow = false

  /**
   * Everything this session currently holds on the timeline, in
   * overhead-adjusted bytes: replayed history **and** live output, decremented
   * by each trim. Both paths must feed it — a resumed session that only charged
   * its *live* updates reported ~0 while holding a whole transcript, so neither
   * its own trim nor the shared budget could see it. That blind spot is what
   * let several resumed sessions fill the V8 pointer cage.
   *
   * Past `_liveIngestionBudget` the oldest heavy content is trimmed in place
   * rather than rejecting new output: a live turn must always surface its
   * newest result.
   */
  private _residentBytes = 0

  /** Latched once the live budget is over with nothing releasable left, so that
   *  diagnosis is logged once per episode rather than after every chunk. Cleared
   *  as soon as the session is back under budget. */
  private _anchorOverBudgetLogged = false

  /** `Date.now()` of the last update that grew {@link _residentBytes}. */
  private _lastIngestAt = 0

  /**
   * This session's seat in the cross-session budget. `residentBytes` and
   * `trimToward` deliberately share one traversal (`_releaseResidentDownTo` →
   * `_trimOldestHeavyItem` → `toolCallHeavyBytes`/`messageHeavyBytes`): a
   * measure that charged bytes the release cannot free would keep the total
   * over budget forever, and the reverse would spin the trim loop. Built in the
   * constructor body — a field initializer would read `id` before the parameter
   * property is assigned.
   */
  private readonly _budgetHolder: IAcpResidentBudgetHolder

  /**
   * Replay boundary paired with {@link _suppressReplayToTimeline}: the side
   * task's first own user prompt id. The replayed user chunk carrying this id
   * lifts the suppression so the side task's own turns (from that message on)
   * land on the timeline while the forked baseline before them stays dropped.
   * `undefined` = no turns sent yet → the whole replay is suppressed. A rewind
   * that truncates the anchor turn away arms with `undefined` (see
   * {@link _beginRewindReplay}) and drops the row's now-dead pin.
   */
  private _suppressAnchorMessageId: string | undefined

  /**
   * Anchor ids of user prompts retracted by {@link cancelTurn}'s restore, plus
   * ids superseded when a retry rotated to a fresh wire uuid. The retraction is
   * local-only — the agent transcript keeps the turn — so a resume replay would
   * resurface it. Replayed user chunks carrying one of these ids are dropped
   * instead (see the `user_message_chunk` case). Hydrated from the history row
   * on resume; appended on every retraction / rotation.
   */
  private readonly _retractedMessageIds = new Set<string>()

  /**
   * Set when a replayed user chunk is dropped via {@link _retractedMessageIds}:
   * the transcript's trailing `[Request interrupted by user]` marker (written
   * by the SDK as a separate user message right after the interrupted one) is
   * dropped with it. Consumed by the next user chunk either way.
   */
  private _skipInterruptedMarker = false

  /**
   * Whether the connected agent advertised `promptCapabilities.image`. Cached
   * from the same `initialize()` response so the UI can gate the paste/drop/pick
   * entry points. Observable because the capability arrives async after attach,
   * and the prompt input reacts to it. `false` until known.
   */
  readonly imageSupported: ISettableObservable<boolean>

  /**
   * Whether the connected agent advertised `sessionCapabilities.fork`. Cached
   * from the same `initialize()` response as {@link imageSupported}; observable
   * because it arrives async after attach. `false` until known.
   */
  readonly forkSupported: ISettableObservable<boolean>

  /**
   * Whether the connected agent advertised rewind (回退) support via its
   * `initialize` `_meta['universe-editor/capabilities'].rewind` block. Replaces
   * the old hardcoded `agentId === 'claude-code'|'codex'` white-list: any agent
   * (including user-defined) that declares the capability lights up the
   * affordance. Observable because it arrives async after attach; `false` until
   * known. See {@link _filesRolledBackByAgent} for the file-rollback semantics.
   */
  readonly rewindSupported: ISettableObservable<boolean>

  /**
   * Whether the agent rolls the working-tree edits back itself during a rewind
   * (claude: SDK file-checkpointing) or only truncates history and leaves file
   * rollback to the editor's change tracker (codex). Read from the same
   * capability block as {@link rewindSupported}; defaults to `true`. Drives the
   * file-rollback branch in {@link rewindTo}.
   */
  private readonly _filesRolledBackByAgent: ISettableObservable<boolean>

  /**
   * Local cost-estimation strategy for this agent, or `undefined` when the agent
   * reports authoritative cost itself (Claude). Replaces the inline
   * `agentId === 'codex'` cost branches — see acpAgentCostStrategy.ts.
   */
  private readonly _costStrategy: AcpAgentCostStrategy | undefined

  /**
   * Behaviour profile supplied for an automated session. ACP never imports the
   * module that owns this policy; see {@link AcpAutomationProfile}.
   */
  readonly automationProfile: AcpAutomationProfile | undefined
  /** Opaque provenance stored on the profile; undefined for user-started sessions. */
  readonly automation: AcpSessionAutomation | undefined
  /** Permission scope of the run, mirrored from the profile's persisted origin. */
  readonly automationRunDir: string | undefined

  constructor(
    readonly id: string,
    readonly agentId: string,
    readonly title: string,
    private readonly _telemetry: ITelemetryService,
    initState?: IAcpSessionInitState,
    initialCollapseMode: CollapseMode = DEFAULT_COLLAPSE_MODE,
    private readonly _history?: IAcpSessionHistoryService,
    private readonly _agentDefaults?: IAcpAgentDefaultsService,
    private readonly _changeTracker?: ISessionChangeTrackerService,
    private readonly _titleService?: IAcpSessionTitleService,
    readonly readOnly: boolean = false,
    private readonly _compactionStats?: IAcpCompactionStatsService,
    private readonly _messageAttachments?: IAcpMessageAttachmentStore,
    /**
     * Isolated sessions (AI Fix): config selections never write back to the
     * per-agent defaults. Threaded into the config-option state machine.
     */
    suppressConfigDefaults: boolean = false,
    /**
     * Resident-cost budget for one history replay (session/load, rewind).
     * Injectable so tests can exercise the overflow path with tiny payloads.
     */
    private readonly _replayIngestionBudget: number = REPLAY_INGESTION_BUDGET,
    /**
     * Resident-cost budget for the live (non-replay) view model. Injectable so
     * tests can exercise the trim path with tiny payloads.
     */
    private readonly _liveIngestionBudget: number = LIVE_INGESTION_BUDGET,
    /**
     * Provider-context resolver for cost estimation. The hot path (every usage
     * chunk) reads its synchronous cache to complete the three-segment model id
     * and pick up the gateway rate table. Absent in tests that don't price cost.
     */
    private readonly _providerContext?: IAcpSessionProviderContext,
    /**
     * Workspace cwd the session's agent process is rooted at. Threaded through so
     * the session list / editor can classify a same-workspace subdirectory session
     * against a foreign worktree — see IAcpSession.cwd.
     */
    readonly cwd: string | undefined = undefined,
    /**
     * Host this session's agent runs on (remote-ssh authority; undefined =
     * local). Cost attribution is per host — see IAcpSession.authority.
     */
    readonly authority: string | undefined = undefined,
    /**
     * Ceiling shared with every other session in this renderer. Defaults to the
     * process-wide singleton; tests pass a private one with a tiny budget.
     */
    private readonly _residentBudget: IAcpResidentBudget = sharedResidentBudget,
    /** Editor-owned helper session — hidden from every list/notification surface. */
    readonly internal: boolean = false,
    /** Internal session that may edit files inside its cwd (conflict resolver). */
    readonly internalWritable: boolean = false,
    /**
     * Behaviour profile for an automated session, supplied by the module that
     * started the run; undefined = user-started. ACP stores the profile's origin
     * verbatim and otherwise only calls its policy methods.
     */
    automationProfile: AcpAutomationProfile | undefined = undefined,
    /** Static text appended to the agent's preset system prompt (claude fork). */
    readonly systemPromptAppend: string | undefined = undefined,
    /**
     * Called only when the user explicitly switches the display mode. Not
     * invoked for the create/resume seed (which writes `collapseMode` directly),
     * so remembering the choice never mistakes a restored session for a pick.
     */
    private readonly _onCollapseModeChanged?: (mode: CollapseMode) => void,
    /** Durable per-session throughput store; absent in isolated tests. */
    private readonly _throughputStore?: IAcpSessionThroughputStore,
  ) {
    super()
    this.automationProfile = automationProfile
    this.automation = automationProfile?.origin
    this.automationRunDir = automationProfile?.origin.runDir
    this._budgetHolder = {
      budgetId: id,
      residentBytes: () => this._residentBytes,
      lastIngestAt: () => this._lastIngestAt,
      trimToward: (targetBytes, protectedTailBytes) =>
        this._releaseResidentDownTo(targetBytes, protectedTailBytes),
    }
    this._register(this._residentBudget.register(this._budgetHolder))
    this._costStrategy = getAgentCostStrategy(agentId)
    this.sessionIdOnAgent = observableValue<string | undefined>(
      `acp.session.sessionIdOnAgent.${id}`,
      undefined,
    )
    this.messages = observableValue<readonly AcpMessage[]>(`acp.session.messages.${id}`, [])
    this.toolCalls = observableValue<readonly AcpToolCall[]>(`acp.session.toolCalls.${id}`, [])
    this.plan = observableValue<readonly AcpPlanEntry[]>(`acp.session.plan.${id}`, [])
    this.timeline = observableValue<readonly TimelineItem[]>(`acp.session.timeline.${id}`, [])
    this.status = observableValue<AcpSessionStatus>(`acp.session.status.${id}`, 'connecting')
    this.queuedPromptMessageIds = observableValue<ReadonlySet<string>>(
      `acp.session.queuedPromptMessageIds.${id}`,
      new Set(),
    )
    this.isReplayingHistory = observableValue<boolean>(
      `acp.session.isReplayingHistory.${id}`,
      false,
    )
    this.usage = observableValue<AcpUsage | undefined>(`acp.session.usage.${id}`, undefined)
    this.providerBindings = observableValue<AcpSessionProviderBindingState>(
      `acp.session.providerBindings.${id}`,
      { status: 'unrecorded', earlier: [] },
    )
    this.pendingPermission = observableValue<AcpPendingPermission | undefined>(
      `acp.session.pendingPermission.${id}`,
      undefined,
    )
    this.pendingElicitation = observableValue<AcpPendingElicitation | undefined>(
      `acp.session.pendingElicitation.${id}`,
      undefined,
    )
    this.availableCommands = observableValue<readonly AvailableCommand[]>(
      `acp.session.availableCommands.${id}`,
      [],
    )
    this.mcpServers = observableValue<readonly AcpMcpServerStatus[]>(
      `acp.session.mcpServers.${id}`,
      [],
    )
    this.mcpServerSelection = observableValue<readonly string[] | null>(
      `acp.session.mcpServerSelection.${id}`,
      null,
    )
    this.collapseMode = observableValue<CollapseMode>(
      `acp.session.collapseMode.${id}`,
      isCollapseMode(initialCollapseMode) ? initialCollapseMode : DEFAULT_COLLAPSE_MODE,
    )
    this.accumulatedRunningMs = observableValue<number>(`acp.session.accumulatedRunningMs.${id}`, 0)
    this.runningStartedAt = observableValue<number | undefined>(
      `acp.session.runningStartedAt.${id}`,
      undefined,
    )
    this.generationSpeed = observableValue<number | undefined>(
      `acp.session.generationSpeed.${id}`,
      undefined,
    )
    this.generationStats = observableValue<readonly AcpGenerationModelStat[]>(
      `acp.session.generationStats.${id}`,
      [],
    )
    this.backgroundTaskCount = observableValue<number>(`acp.session.backgroundTaskCount.${id}`, 0)
    this._dormant = observableValue<boolean>(`acp.session.dormant.${id}`, false)
    this.imageSupported = observableValue<boolean>(`acp.session.imageSupported.${id}`, false)
    this.forkSupported = observableValue<boolean>(`acp.session.forkSupported.${id}`, false)
    this.rewindSupported = observableValue<boolean>(`acp.session.rewindSupported.${id}`, false)
    this._filesRolledBackByAgent = observableValue<boolean>(
      `acp.session.filesRolledBackByAgent.${id}`,
      true,
    )
    this._configOptions = new ConfigOptionStateMachine({
      getConn: () => this._conn,
      telemetry: _telemetry,
      sessionInfo: {
        localId: id,
        agentId,
        getSessionId: () => this.sessionIdOnAgent.get(),
      },
      ...(_history !== undefined ? { history: _history } : {}),
      ...(_agentDefaults !== undefined ? { defaults: _agentDefaults } : {}),
      ...(suppressConfigDefaults ? { suppressDefaults: true } : {}),
      canPersistAgentChanges: () => !this.isReplayingHistory.get() && !this.readOnly,
    })
    if (initState) {
      this.applyInitState(initState)
    }
    if (this._history) {
      const h = this._history
      this._register(
        autorun((r) => {
          // History rows are keyed by the agent-issued id; while connecting it's
          // undefined and the setter no-ops. Reading it here re-fires the autorun
          // once attach lands so the persisted collapse mode catches up.
          const sid = this.sessionIdOnAgent.read(r)
          const mode = this.collapseMode.read(r)
          if (sid !== undefined) h.setHistoryCollapseMode(sid, mode)
        }),
      )
    }
    this._register({ dispose: () => this._conn?.dispose() })
    this._register({ dispose: () => this._stopGenerationSpeedTimer() })
  }

  /**
   * Bind the established connection + agent-issued session id. Flips the session
   * out of 'connecting', wires the connection-close → seal listener, and flushes
   * any prompts the user queued while connecting. Called once by the service
   * after `session/new` (or `session/load`) returns.
   */
  attachConnection(conn: IAcpClientConnection, sessionIdOnAgent: string): void {
    const drained = this._connection.open(conn)
    if (this._connection.phase !== 'connected') return
    // A fresh connection is bound: no longer asleep (see {@link isDormant}).
    this._dormant.set(false, undefined)
    // A successful (re)attach ends any hot-reconnect episode — including the
    // first attach, where the flag was never set.
    this._reconnecting = false
    // Cache the embeddedContext capability so _dispatchPrompt can shape attached
    // selection contexts without awaiting the initialize response per prompt.
    conn.initializeResult
      .then((res) => {
        const caps = res.agentCapabilities?.promptCapabilities
        this._embeddedContextSupported = caps?.embeddedContext === true
        this.imageSupported.set(caps?.image === true, undefined)
        this.forkSupported.set(res.agentCapabilities?.sessionCapabilities?.fork != null, undefined)
        // Rewind support + file-rollback semantics come from the fork's
        // `_meta['universe-editor/capabilities']` block (see acpExtMethods.ts).
        // Replaces the old agentId white-list so user-defined agents that declare
        // the capability also light up the affordance.
        const universeCaps = (
          res.agentCapabilities?._meta as
            | { [ACP_CAPABILITIES_META_KEY]?: AcpUniverseCapabilities }
            | undefined
        )?.[ACP_CAPABILITIES_META_KEY]
        this.rewindSupported.set(universeCaps?.rewind != null, undefined)
        this._filesRolledBackByAgent.set(
          universeCaps?.rewind?.filesRolledBackByAgent !== false,
          undefined,
        )
      })
      .catch(() => {})
    this.sessionIdOnAgent.set(sessionIdOnAgent, undefined)
    // Connection close → seal the session, unless it was unexpected: then the
    // hot-reconnect path takes over instead (see {@link _handleConnectionLost}).
    // `deadOnArrival` marks the one call made synchronously below for a lease
    // that was already aborted when we got it — a startup failure, not an idle
    // reclaim, so it must not be flagged dormant.
    const onClose = (deadOnArrival = false): void => {
      if (this._reconnecting) return // stale listener from the superseded connection
      // User-initiated close() seals the status before the lease disposal can
      // abort the connection, so a late abort landing here must not resurrect
      // the session into recovery.
      if (this.status.get() === 'closed') return
      // Only a connection lost mid-turn interrupts the user's work; an idle
      // session has nothing in flight, so seal it and let the next prompt
      // re-handshake on demand rather than churning a background reconnect.
      if (this._connection.phase === 'connected' && !this.readOnly && this._inFlight.size > 0) {
        this._handleConnectionLost('crash')
        return
      }
      this._commitBatchedTx()
      this._finalizeRunningSegment()
      // Sealed but revivable: flag it so every session operation can tell this
      // apart from a user-initiated close and wake the process on demand
      // (see {@link isDormant}). Excluded: `deadOnArrival` — the lease was
      // already dead when handed to us, which is a startup failure wearing a
      // 'connected' phase (open() flipped it before we could look), and a
      // read-only preview, which must never spawn against the foreign worktree
      // it is viewing. Neither can ever wake.
      if (
        !deadOnArrival &&
        this._connection.phase === 'connected' &&
        !this.readOnly &&
        this.sessionIdOnAgent.get() !== undefined
      ) {
        this._dormant.set(true, undefined)
      }
      this.status.set('closed', undefined)
      this._cancelPending()
      this._abortAllInFlight()
      this._resetBackgroundActivity()
    }
    if (conn.conn.signal.aborted) {
      // The pooled connection is already dead at attach time: a startup failure,
      // so seal without recovery and without the dormant flag. Prompts the user
      // queued while connecting were already drained out of the connection by
      // `open()` above, so reject them here — otherwise their callers hang.
      onClose(true)
      for (const q of drained) {
        q.reject(new AcpConnectionError('Agent connection died before it was ready'))
      }
      return
    }
    // Wrapped: the abort listener is called with an Event, which would land in
    // `deadOnArrival` as a truthy value and suppress the dormant flag on every
    // idle reclaim.
    const onAbort = (): void => onClose()
    conn.conn.signal.addEventListener('abort', onAbort, { once: true })
    this._register({
      dispose: () => conn.conn.signal.removeEventListener('abort', onAbort),
    })
    // Leave a terminal status (closed) untouched; otherwise re-derive the
    // status and drain the queue. A `_universe/background_activity` snapshot
    // can land while the session is still reconnecting — `applyBackgroundActivity`
    // stores it, but `_recomputeStatus` no-ops under `_reconnecting` — so
    // settling straight to idle here would hide an autonomous turn for its
    // whole duration. `_recomputeStatus` falls back to idle when no snapshot
    // says otherwise, so the ordinary handshake path is unchanged.
    if (this.status.get() === 'connecting') this._recomputeStatus()
    // Re-apply any title derived while connecting now that the history row exists.
    if (this._pendingTitle !== undefined) {
      this._applyHistoryTitle(sessionIdOnAgent, this._pendingTitle, this._pendingTitleKind)
    }
    // Same pre-attach gap for the recorded first prompt.
    if (this._pendingFirstPrompt !== undefined) {
      this._applyHistoryFirstPrompt(sessionIdOnAgent, this._pendingFirstPrompt)
    }
    // Push any configOption values overridden for display but not yet adopted by
    // the agent (notably a `plan` mode picked while connecting) BEFORE dispatching
    // queued prompts. Otherwise a prompt queued during connect races ahead of the
    // pending mode push and the agent runs it under the default mode — skipping
    // the plan-mode approval gate entirely.
    void this._configOptions.flushPendingPushes().then(() => {
      this._flushQueuedPrompts(drained)
    })
  }

  /**
   * Abort the connecting phase after a spawn/initialize/newSession failure.
   * Marks the session errored, surfaces the reason on the timeline, and rejects
   * any queued prompts so their callers don't hang (and so the dropped prompt is
   * observable instead of silently lost).
   */
  failConnection(message: string): void {
    if (!this._connection.fail(message)) return
    this._clearQueuedPromptMessageIds()
    this._resetBackgroundActivity()
    if (this.status.get() === 'connecting') {
      this._appendMessage('agent', `[error] ${message}`)
      this.status.set('errored', undefined)
    }
  }

  whenConnected(): Promise<void> {
    return this._connection.whenSettled()
  }

  /**
   * True while this session sits in the "asleep but revivable" state the idle
   * reaper leaves behind: the agent process was stopped to free memory
   * (`acp.idleProcessTimeoutMs`), so the connection's abort signal fired and
   * `onClose` sealed `status` to `'closed'` — but the phase is still
   * `'connected'`, the session object is alive, and its durable id can be
   * resumed. Distinguishing this from a user-initiated `close()` is the whole
   * point: dormant sessions must stay operable (they wake on demand), closed
   * ones are gone for good.
   *
   * Every consumer that used to test `status === 'closed'` to mean "unusable"
   * should test `status === 'closed' && !isDormant` instead.
   *
   * Deliberately NOT a `derived(status === 'closed' && phase === 'connected')`:
   * `close()` sets the status before it moves the phase, and the phase is not
   * observable, so such a derived would latch `true` for that frame with
   * nothing left to ever invalidate it — the session would look dormant
   * forever. The four explicit write sites (idle seal sets it; attach, close and
   * the start of a reconnect clear it) keep the invariant locally checkable
   * instead.
   */
  get isDormant(): IObservable<boolean> {
    return this._dormant
  }

  /**
   * Bring a dormant session's agent process back if it is gone, without
   * waiting. The single source of truth for "is this connection dead?" —
   * {@link sendPrompt} and {@link ensureAwake} both route through it so the
   * detection never drifts into two copies.
   *
   * Recognises both dead-lease shapes: the idle seal (phase still `'connected'`
   * with an aborted signal) and an exhausted/cancelled recovery episode (phase
   * `'failed'`). Parking the session via `_handleConnectionLost` returns it to
   * `connecting` — prompts queue, the service re-handshakes, and the attach
   * flush dispatches them. A user-initiated `close()` (phase `'closed'`) is
   * never revived; a startup failure has no durable id to resume against and
   * keeps its existing behaviour.
   */
  private _wakeIfDormant(): void {
    if (this._reconnecting || this.readOnly) return
    if (this.sessionIdOnAgent.get() === undefined) return
    const phase = this._connection.phase
    if ((phase === 'connected' && this._conn?.conn.signal.aborted === true) || phase === 'failed') {
      this._handleConnectionLost('wake')
    }
  }

  /**
   * Ensure the agent process is up, awaiting the re-handshake when one is
   * needed. The entry point for every explicit user action that needs a live
   * connection (fork a side chat, rewind, switch model, redeem a reset
   * credit, …) — see the "wake tiers" table in this directory's CLAUDE.md for
   * which operations should call this and which deliberately must not.
   *
   * The four outcomes are all load-bearing:
   * - `ready`     — connected, go ahead.
   * - `closed`    — the user closed this session; fail silently.
   * - `failed`    — the wake itself failed (reconnect exhausted); surface it.
   * - `connecting`— a handshake is STILL in flight after the one we awaited,
   *                 i.e. the connection was lost again during the wake. Not a
   *                 failure: the caller should treat the operation as deferred
   *                 (its optimistic local effect stands and flushes on attach)
   *                 rather than reporting an error.
   *
   * A first handshake in flight IS awaited here, so callers that must never
   * block on a 10s spawn have to check before calling — `setConfigOption` keeps
   * a synchronous fast path for exactly that reason.
   *
   * Concurrent callers share one reconnect: the first parks the session, the
   * rest short-circuit on `_reconnecting` and await the same re-armed gate.
   */
  async ensureAwake(): Promise<AcpSessionAwakeOutcome> {
    this._wakeIfDormant()
    if (this._connection.phase === 'connecting') await this.whenConnected()
    switch (this._connection.phase) {
      case 'connected':
        return 'ready'
      case 'closed':
        return 'closed'
      case 'failed':
        // A wake that failed leaves the session `errored` with a manual-retry
        // affordance; a session closed mid-wake settled its gate through
        // close() and is simply gone.
        return this.status.get() === 'closed' ? 'closed' : 'failed'
      default:
        return 'connecting'
    }
  }

  /** Auto-recovery state (retry / reconnect progress) for the UI; undefined when healthy. */
  get recoveryState(): IObservable<AcpRecoveryState | undefined> {
    return this.recovery.state
  }

  /** True while a hot-reconnect is in progress — the service's recovery loop gates on this. */
  get isReconnecting(): boolean {
    return this._reconnecting
  }

  /** Wall-clock of the last inbound update or outbound dispatch — read by the stall watchdog. */
  get lastActivityAt(): number {
    return this._lastActivityAt
  }

  /**
   * True while a compaction card sits in its `running` phase. Read by the
   * stall watchdog: the fork reports compaction lifecycle through
   * ext-notifications (no streamed text on the wire while it runs), so a
   * compaction — however long — is expected silence, not a wedged turn.
   */
  get compactionInProgress(): boolean {
    return this._timeline.some(
      (it) => it.kind === 'compaction' && it.compaction.phase === 'running',
    )
  }

  /**
   * True while the agent runs an autonomous follow-up turn (background-task
   * wakeup). Read by the stall watchdog: such a turn occupies no prompt RPC,
   * so the watchdog's silence window must not fire on it.
   */
  get autonomousTurnActive(): boolean {
    return this._autonomousTurnActive
  }

  /**
   * Background-activity snapshot from the agent (`_universe/background_activity`).
   * Background tasks outlive the prompt RPC that spawned them; an autonomous
   * turn never has one. Both feed the status derivation so the session doesn't
   * read as "finished" while out-of-band work is still going. No-op once closed
   * (a snapshot landing after close() must not resurrect anything).
   */
  applyBackgroundActivity(params: { backgroundTasks: number; autonomousTurn: boolean }): void {
    if (this.status.get() === 'closed') return
    this._lastActivityAt = Date.now() // the notification itself is proof of life
    const wasAutonomous = this._autonomousTurnActive
    this.backgroundTaskCount.set(params.backgroundTasks, undefined)
    this._autonomousTurnActive = params.autonomousTurn
    // An autonomous turn holds no prompt RPC, so _dispatchPrompt's finally
    // never flushes its trailing stream. true -> false is that turn's end;
    // skip while another prompt is live or history is still replaying (the
    // replay's own end seals it).
    if (
      wasAutonomous &&
      !params.autonomousTurn &&
      this._inFlight.size === 0 &&
      !this.isReplayingHistory.get()
    ) {
      this._flushStream()
    }
    this._recomputeStatus()
  }

  /** Drop the background-activity inputs on any connection teardown path. */
  private _resetBackgroundActivity(): void {
    const wasAutonomous = this._autonomousTurnActive
    this._autonomousTurnActive = false
    this.backgroundTaskCount.set(0, undefined)
    // Losing the autonomous flag is that turn's only end signal (it has no
    // prompt finally), so seal its trailing stream on every teardown. A
    // teardown is an interruption, not a normal finish.
    if (wasAutonomous) {
      if (this._hasActiveGeneration()) this._generationPartial = true
      this._flushStream()
    }
  }

  /**
   * The agent process died (or was declared stalled, or threw internally
   * mid-turn) while this session was live. Instead of sealing, park the
   * session back in `connecting`: the timeline is kept, in-flight prompts are
   * aborted, new prompts queue, and the service is notified to re-handshake
   * in place.
   */
  private _handleConnectionLost(reason: 'crash' | 'stalled' | 'restart' | 'wake'): void {
    if (this._reconnecting) return
    this._reconnecting = true
    // Reconnecting IS activity. Without this bump a session woken from the idle
    // reaper carries a stale `lastActivityAt`, so the very next watchdog tick
    // (≤60s) reclaims it again — the user sees "I opened it and it went straight
    // back to sleep". Re-armed here, a woken session gets the full idle grace
    // period; with no further interaction it is reclaimed again as usual.
    this._lastActivityAt = Date.now()
    // Leaving the asleep state (see {@link isDormant}): from here on the session
    // is actively re-handshaking, not waiting to be woken.
    this._dormant.set(false, undefined)
    const deadLease = this._conn
    // Captured before _cancelPending settles the cards — after it, both
    // observables read undefined and the pending state is unrecoverable.
    const hadPendingInteraction =
      this.pendingElicitation.get() !== undefined || this.pendingPermission.get() !== undefined
    this._commitBatchedTx()
    // The reconnect owns any unsettled tool card: the agent replays its result
    // after resume, so a sweep armed by the interrupted turn must not fire.
    this._cancelOrphanToolCallSweep()
    this._finalizeRunningSegment()
    this._cancelPending()
    this._turnInterrupted = this._inFlight.size > 0
    this._interruptedWithPendingInteraction = hadPendingInteraction
    this._abortAllInFlight()
    this._resetBackgroundActivity()
    this._sawError = false
    this._connection.beginReconnect()
    // Return the dead lease to the pool. The pool entry is already evicted on
    // crash; on stall the service kills it explicitly before reconnecting.
    deadLease?.dispose()
    this.status.set('connecting', undefined)
    this.recovery.set({
      phase: 'reconnecting',
      attempt: 1,
      maxAttempts: MAX_RECOVERY_ATTEMPTS,
      reason,
    })
    this._telemetry.publicLog('acp.session_connection_lost', {
      agentId: this.agentId,
      reason,
      interrupted: this._turnInterrupted,
      pendingInteraction: hadPendingInteraction,
    })
    this._onDidLoseConnection.fire({ reason })
  }

  /** Watchdog entry point: the turn went silent past the stall threshold. */
  handleStall(): void {
    if (this.status.get() === 'closed' || this.readOnly || this._reconnecting) return
    // A pending question/permission card means the silence is the user thinking,
    // not a wedged turn. The service-level watchdog already skips these; guard
    // here too so future callers can't bypass the exemption. A running
    // compaction is likewise expected silence (its lifecycle travels via
    // ext-notifications, never session/update) — and so is an autonomous
    // follow-up turn, which holds no in-flight prompt RPC at all.
    if (this.pendingElicitation.get() !== undefined) return
    if (this.pendingPermission.get() !== undefined) return
    if (this.compactionInProgress) return
    if (this._autonomousTurnActive && this._inFlight.size === 0) return
    this._handleConnectionLost('stalled')
  }

  /**
   * User-driven: respawn the agent process, keeping this session's history and
   * runtime config (the service resumes against the same durable id and pushes
   * the config back). Needed because the sub-agent model travels as spawn env —
   * a live process can never see a new value.
   *
   * The caller must have finished persisting whatever env change it wants
   * picked up; the fresh process reads settings.json as it spawns.
   */
  requestProcessRestart(): void {
    if (this.readOnly || this._reconnecting) return
    if (this.sessionIdOnAgent.get() === undefined) return
    // A dormant session restarts too: its process is already gone, so the
    // reconnect spawns a fresh one that reads the new setting — which is the
    // whole point of the request. Only a session the user actually closed
    // (phase 'closed') stays terminal.
    if (this.status.get() === 'closed' && !this._dormant.get()) return
    this._handleConnectionLost('restart')
  }

  /**
   * Service-driven: bind the fresh connection after a successful hot-reconnect
   * (`session/resume` against the same durable id — no history replay, the
   * timeline is already complete locally).
   *
   * `sessionIdOnAgent` re-keys the session onto a NEW durable id: an EMPTY
   * session (never messaged) has no agent-side transcript to resume, so the
   * service rebuilds it with `session/new` and the agent issues a fresh id. The
   * local session object — and therefore the editor tab, draft and React key —
   * is deliberately kept; only the protocol-side id moves.
   */
  reattachConnection(conn: IAcpClientConnection, sessionIdOnAgent?: string): void {
    const sid = sessionIdOnAgent ?? this.sessionIdOnAgent.get()
    if (sid === undefined || this.status.get() === 'closed') {
      conn.dispose()
      return
    }
    const prior = this.sessionIdOnAgent.get()
    if (prior !== undefined && prior !== sid) {
      this._priorAgentSessionIds.delete(prior)
      this._priorAgentSessionIds.add(prior)
      // Set iteration is insertion-ordered, so the first key is the oldest.
      while (this._priorAgentSessionIds.size > MAX_PRIOR_AGENT_SESSION_IDS) {
        const oldest = this._priorAgentSessionIds.values().next().value
        if (oldest === undefined) break
        this._priorAgentSessionIds.delete(oldest)
      }
    }
    this.attachConnection(conn, sid)
  }

  /** True when `sessionId` is a durable id this session used to be known by. */
  hasPriorAgentSessionId(sessionId: string): boolean {
    return this._priorAgentSessionIds.has(sessionId)
  }

  /** Durable ids this session carried before a rebuild (see {@link _priorAgentSessionIds}). */
  get priorAgentSessionIds(): ReadonlySet<string> {
    return this._priorAgentSessionIds
  }

  /**
   * Resolves once every queued configOption push-back has landed on the agent.
   * The hot-reconnect path awaits this before resuming the interrupted turn:
   * the rebuilt agent session starts from settings.json defaults, so the
   * re-asserted mode/model must be in effect before the continuation prompt
   * dispatches, or the turn runs under the reset config.
   */
  async whenConfigOptionsSettled(): Promise<void> {
    await this._configOptions.flushPendingPushes()
  }

  /** 重连后衔接中断轮次：零输出保留原文/附件，有输出发 continuation，两者都使用新 UUID。 */
  async continueInterruptedTurn(): Promise<void> {
    if (!this._turnInterrupted) return
    this._turnInterrupted = false
    const withPendingInteraction = this._interruptedWithPendingInteraction
    this._interruptedWithPendingInteraction = false
    if (this.status.get() === 'closed') return
    const last = this._lastDispatch
    if (last !== undefined && this._agentOutputCount === last.outputBaseline) {
      // 零输出：原文/附件原样重发，但换新 wire uuid（CLI 按 messageId 去重，重复会 no_result）。
      const nextId = this._rotateRetryAnchor(last.messageId)
      await this._dispatchPrompt(
        last.text,
        last.refs,
        last.contexts,
        last.images,
        last.files,
        nextId,
        undefined,
        last.continuation === true,
      )
      return
    }
    // A pending question/permission was settled as cancelled by the disconnect;
    // a bare "继续" reads as "the user skipped it", so tell the agent the card
    // was aborted by the interruption and it should re-ask instead.
    const text = withPendingInteraction ? recoveryContinuePromptText() : CONTINUE_PROMPT_TEXT
    // continuation 零输出：换 uuid 复用原气泡，不再叠一条「继续」。
    // 若它已产出输出，锚点标记输出起点，不能改指（Fork/Rewind），改为新开一轮 continuation。
    if (
      last !== undefined &&
      last.continuation === true &&
      last.text === text &&
      this._agentOutputCount === (last.attemptBaseline ?? last.outputBaseline)
    ) {
      const nextId = this._rotateRetryAnchor(last.messageId)
      await this._dispatchPrompt(text, [], [], [], [], nextId, undefined, true)
      return
    }
    const messageId = generateUuid()
    this._appendMessage('user', text, [], messageId, { autoRetry: true })
    await this._dispatchPrompt(text, [], [], [], [], messageId, undefined, true)
  }

  /**
   * Service-driven: automatic reconnect attempts ran out. Seal the (dead)
   * connection so queued prompts reject, surface the error, and park in
   * `errored` — the UI offers a manual reconnect via {@link retryRecovery}.
   */
  sealRecoveryFailure(message: string): void {
    this._reconnecting = false
    this._turnInterrupted = false
    this._interruptedWithPendingInteraction = false
    this._resetBackgroundActivity()
    this.recovery.set({
      phase: 'exhausted',
      attempt: MAX_RECOVERY_ATTEMPTS,
      maxAttempts: MAX_RECOVERY_ATTEMPTS,
      reason: 'reconnect',
    })
    this._connection.fail(message)
    this._appendMessage('agent', `[error] ${message}`)
    // Reconnect ran out — no restarted compaction is coming to merge the orphan.
    this._settleOrphanCompactions('reconnect failed')
    if (this.status.get() !== 'closed') this.status.set('errored', undefined)
  }

  /**
   * User cancelled the pending automatic attempt (RecoveryBar 取消). Wakes the
   * sleeping retry loop, which settles the turn as cancelled. When reconnecting,
   * seals the dead connection so the session settles to `errored` instead of
   * hanging in `connecting` forever.
   */
  cancelRecovery(): void {
    this.recovery.cancelPending()
    this.recovery.clear()
    if (this._reconnecting) {
      this._reconnecting = false
      this._turnInterrupted = false
      this._interruptedWithPendingInteraction = false
      this._resetBackgroundActivity()
      this._connection.fail('reconnect cancelled')
      this._settleOrphanCompactions('cancelled')
      if (this.status.get() !== 'closed') this.status.set('errored', undefined)
    }
  }

  /**
   * Manual retry from the `exhausted` state: re-dispatch the failed prompt when
   * the connection is alive, or re-run the reconnect when it is dead.
   */
  async retryRecovery(): Promise<void> {
    if (this.recovery.state.get()?.phase !== 'exhausted') return
    if (this._failedPrompt !== undefined) {
      // The connection may have died while the session sat in `exhausted`
      // (idle seal keeps the dead lease bound, phase still 'connected').
      // Re-dispatching onto it would reproduce the same dead-end this manual
      // retry was meant to escape, so hot-reconnect instead; the failed
      // prompt is `_lastDispatch`, and continueInterruptedTurn re-sends it on
      // a fresh wire uuid.
      if (this._connection.phase === 'connected' && this._conn?.conn.signal.aborted === true) {
        this._failedPrompt = undefined
        this.recovery.clear()
        this._handleConnectionLost('crash')
        // Assigned AFTER the call: _handleConnectionLost derives the flag from
        // the (empty) in-flight set and would overwrite this with false.
        this._turnInterrupted = true
        return
      }
      const failed = this._failedPrompt
      this._failedPrompt = undefined
      this.recovery.clear()
      // CLI 已见过失败那次的 uuid，manual retry 也必须换锚点。
      // 已产出输出的 continuation 保留锚点（Fork/Rewind），另起一条 continuation。
      if (failed.anchorProducedOutput === true) {
        const nextId = generateUuid()
        this._appendMessage('user', failed.text, [], nextId, { autoRetry: true })
        await this._dispatchPrompt(failed.text, [], [], [], [], nextId, undefined, true)
      } else {
        const nextId = this._rotateRetryAnchor(failed.messageId)
        await this._dispatchPrompt(
          failed.text,
          failed.refs,
          failed.contexts,
          failed.images,
          failed.files,
          nextId,
          undefined,
          failed.continuation === true,
        )
      }
      return
    }
    this.recovery.clear()
    this._handleConnectionLost('crash')
  }

  beginHistoryReplay(): void {
    this.isReplayingHistory.set(true, undefined)
    this._replayIngestedBytes = 0
    this._replayCoreBytes = 0
    this._replayDegraded = false
    this._replayOverflow = false
    this._suppressedToolCallIds.clear()
    this._suppressedEchoCount = 0
    this._suppressedIdsEvicted = 0
  }

  endHistoryReplay(): void {
    // Replay end is a batch boundary: publish any pending streaming merges
    // first so the just-restored history reads complete (mirrors the commit at
    // the top of close / _resetForReplay).
    this._commitBatchedTx()
    // A replayed sub-agent card is finished history, not a growing run.
    this._sealLiveChildMessages()
    // Replay has no prompt finally to flush the trailing message. Without this
    // the last replayed reply keeps `streaming: true` into idle, and the phone
    // (which lacks the desktop session-running caret gate) blinks forever.
    this._sealStreamingMessages()
    this._commitBatchedTx()
    this._bindRestoredThroughput()
    this._suppressReplayToTimeline = false
    this._suppressAnchorMessageId = undefined
    this.isReplayingHistory.set(false, undefined)
    if (this._replayOverflow) {
      this._replayOverflow = false
      this._appendMessage('agent', replayHistoryOverflowNotice())
    }
    this._replayDegraded = false
    // A card the agent never settled is replayed as pending again, so without
    // this the original symptom returns on every reopen and only clears once the
    // user sends another prompt. The window also covers the fork's tail-end
    // backfill of tool results that fell off the transcript's display chain.
    this._scheduleOrphanToolCallSweep('history replayed')
    this._dropSeededBaselinePlan()
    this._flushSuppressedEchoLog()
  }

  suppressReplayToTimeline(anchorMessageId?: string): void {
    this._suppressReplayToTimeline = true
    this._suppressAnchorMessageId = anchorMessageId
  }

  /** Record a baseline `tool_call` the gate dropped, bounded FIFO (see
   * {@link _suppressedToolCallIds}). */
  private _rememberSuppressedToolCallId(id: string): void {
    if (this._suppressedToolCallIds.size >= MAX_SUPPRESSED_TOOL_CALL_IDS) {
      const oldest = this._suppressedToolCallIds.values().next().value
      if (oldest !== undefined) {
        this._suppressedToolCallIds.delete(oldest)
        this._suppressedIdsEvicted++
      }
    }
    this._suppressedToolCallIds.add(id)
  }

  private _noteSuppressedEcho(): void {
    this._suppressedEchoCount++
    // Past the replay window (the fire-and-forget Task stats restamp) nothing
    // else will report the tally, so flush it on arrival.
    if (!this.isReplayingHistory.get()) this._flushSuppressedEchoLog()
  }

  /** Record a baseline `plan` snapshot's entries, bounded FIFO (see
   * {@link _suppressedPlanSignatures}). */
  private _rememberSuppressedPlanEntries(raw: readonly PlanEntry[]): void {
    for (const entry of normalizePlanEntries(raw)) {
      const signature = planEntrySignature(entry)
      if (this._suppressedPlanSignatures.has(signature)) continue
      if (this._suppressedPlanSignatures.size >= MAX_SUPPRESSED_PLAN_SIGNATURES) {
        const oldest = this._suppressedPlanSignatures.values().next().value
        if (oldest !== undefined) {
          this._suppressedPlanSignatures.delete(oldest)
          this._suppressedPlanEvicted++
        }
      }
      this._suppressedPlanSignatures.add(signature)
    }
  }

  /**
   * Drop a plan the history row seeded (`initState.plan`) that turns out to be
   * nothing but baseline entries — the parent's plan re-entering a side task
   * through a row mirrored before the ledger existed. The gate dropped the
   * replay's own snapshots, so without this the stale mirror would stay on the
   * bar until the next prompt re-publishes a (subtracted) snapshot. Only an
   * all-baseline plan is dropped, so a side task carrying its own entries keeps
   * them.
   */
  private _dropSeededBaselinePlan(): void {
    if (this._suppressedPlanSignatures.size === 0) return
    const entries = this.plan.get()
    if (entries.length === 0) return
    if (!entries.every((e) => this._suppressedPlanSignatures.has(planEntrySignature(e)))) return
    this._setImmediate(this.plan, [])
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._history?.setHistoryPlan(sid, null)
  }

  private _flushSuppressedEchoLog(): void {
    if (
      this._suppressedEchoCount === 0 &&
      this._suppressedIdsEvicted === 0 &&
      this._suppressedPlanEvicted === 0
    ) {
      return
    }
    const evicted =
      this._suppressedIdsEvicted > 0
        ? ` (${this._suppressedIdsEvicted} baseline id(s) evicted past ${MAX_SUPPRESSED_TOOL_CALL_IDS})`
        : ''
    const planEvicted =
      this._suppressedPlanEvicted > 0
        ? ` (${this._suppressedPlanEvicted} baseline plan signature(s) evicted past ${MAX_SUPPRESSED_PLAN_SIGNATURES})`
        : ''
    console.debug(
      `[acp] session ${this.id}: dropped ${this._suppressedEchoCount} side-task ` +
        `baseline echo(es)${evicted}${planEvicted}`,
    )
    this._suppressedEchoCount = 0
    this._suppressedIdsEvicted = 0
    this._suppressedPlanEvicted = 0
  }

  setRetractedMessageIds(ids: readonly string[] | undefined): void {
    this._retractedMessageIds.clear()
    for (const id of ids ?? []) this._retractedMessageIds.add(id)
  }

  private _flushQueuedPrompts(queued: readonly QueuedPrompt[]): void {
    for (const q of queued) {
      this._setPromptQueued(q.messageId, false)
      this._dispatchPrompt(q.text, q.refs, q.contexts, q.images, q.files, q.messageId).then(
        q.resolve,
        q.reject,
      )
    }
  }

  private _setPromptQueued(messageId: string, queued: boolean): void {
    const current = this.queuedPromptMessageIds.get()
    if (current.has(messageId) === queued) return
    const next = new Set(current)
    if (queued) next.add(messageId)
    else next.delete(messageId)
    this.queuedPromptMessageIds.set(next, undefined)
  }

  private _clearQueuedPromptMessageIds(): void {
    if (this.queuedPromptMessageIds.get().size === 0) return
    this.queuedPromptMessageIds.set(new Set(), undefined)
  }

  get configOptions(): IObservable<readonly SessionConfigOption[]> {
    return this._configOptions.configOptions
  }

  setProviderBindings(state: AcpSessionProviderBindingState): void {
    this.providerBindings.set(state, undefined)
  }

  setCollapseMode(mode: CollapseMode): void {
    if (this.collapseMode.get() === mode) return
    this.collapseMode.set(mode, undefined)
    this._onCollapseModeChanged?.(mode)
  }

  cycleCollapseMode(): void {
    this.setCollapseMode(nextCollapseMode(this.collapseMode.get()))
  }

  /**
   * Apply a bag of init state from `session/new` / `session/load`. Idempotent
   * — used by both the constructor and `resumeSession` after the load returns.
   */
  applyInitState(state: IAcpSessionInitState): void {
    if (state.configOptions) {
      this._configOptions.applyInitState(state.configOptions)
    }
    // Seed the usage arc from a restored snapshot, but never clobber a live
    // value already reported in this session.
    if (state.usage !== undefined && this.usage.get() === undefined) {
      this.usage.set(state.usage, undefined)
    }
    // Seed the plan bar from a restored snapshot, but never clobber a live
    // plan already emitted in this session (replay updates are last-wins).
    if (state.plan !== undefined && state.plan.length > 0 && this.plan.get().length === 0) {
      this.plan.set(state.plan, undefined)
    }
    // Seed the MCP server list from config (status `pending`) so the panel shows
    // configured servers before the SDK init snapshot arrives. Don't clobber a
    // snapshot already applied.
    if (state.mcpServers && state.mcpServers.length > 0 && this.mcpServers.get().length === 0) {
      this.mcpServers.set(
        state.mcpServers.map((s) => ({ name: s.name, status: 'pending', transport: s.transport })),
        undefined,
      )
    }
    if (state.accumulatedRunningMs !== undefined && this.accumulatedRunningMs.get() === 0) {
      this.accumulatedRunningMs.set(state.accumulatedRunningMs, undefined)
    }
    if (state.throughput !== undefined && !this._throughputSeeded) {
      this._throughputSeeded = true
      this._seedThroughputSnapshot(state.throughput)
    }
    // Editor-local state (restored whitelist), not a protocol echo — always apply.
    if (state.mcpServerSelection !== undefined) {
      this.mcpServerSelection.set(
        state.mcpServerSelection === null ? null : [...state.mcpServerSelection],
        undefined,
      )
    }
  }

  /**
   * Refresh connection status from an agent status snapshot (claude: SDK
   * system-init `mcp_servers: { name, status }[]`; codex: the fork's
   * `_universe/mcp_server_status` notification). Merges onto the config-seeded
   * list, preserving the known transport; servers present only in the snapshot
   * are appended with no transport.
   */
  applyMcpServerSnapshot(servers: ReadonlyArray<{ name: string; status: string }>): void {
    const prev = this.mcpServers.get()
    const byName = new Map(prev.map((s) => [s.name, s]))
    const next: AcpMcpServerStatus[] = []
    const seen = new Set<string>()
    for (const s of servers) {
      seen.add(s.name)
      const existing = byName.get(s.name)
      next.push(
        existing?.transport !== undefined
          ? { name: s.name, status: s.status, transport: existing.transport }
          : { name: s.name, status: s.status },
      )
    }
    // Keep config-seeded servers the snapshot didn't mention (e.g. dropped by
    // capability gating, or an agent that doesn't report them).
    for (const s of prev) {
      if (!seen.has(s.name)) next.push(s)
    }
    this.mcpServers.set(next, undefined)
  }

  presentPermission(p: AcpPendingPermission): void {
    // Replace any prior pending request — only one card at a time per session.
    this._cancelPendingPermission()
    this.pendingPermission.set(p, undefined)
  }

  presentElicitation(e: AcpPendingElicitation): void {
    // Replace any prior pending elicitation — only one card at a time.
    this._cancelPendingElicitation()
    this.pendingElicitation.set(e, undefined)
    this._markToolCallRequiresUserDecision(e.request)
  }

  /** An elicitation tied to a tool call marks that card as a user decision, so
   *  the `onlyMessage` timeline keeps the question/answer record visible. */
  private _markToolCallRequiresUserDecision(request: AcpPendingElicitation['request']): void {
    const toolCallId = (request as { toolCallId?: unknown }).toolCallId
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) return
    if (this._userDecisionToolCallIds.has(toolCallId)) return
    this._userDecisionToolCallIds.add(toolCallId)
    const existing = this._toolCalls.find((t) => t.id === toolCallId)
    if (existing !== undefined && existing.requiresUserDecision !== true) {
      this._upsertToolCall({ ...existing, requiresUserDecision: true })
    }
  }

  /** Called by AcpSessionService once a request settles (single settle point). */
  notifyPermissionSettled(event: AcpPermissionSettledEvent): void {
    this._onDidSettlePermission.fire(event)
  }

  /** Called by AcpSessionService once an elicitation settles. */
  notifyElicitationSettled(event: AcpElicitationSettledEvent): void {
    this._onDidSettleElicitation.fire(event)
  }

  private _cancelPendingPermission(): void {
    const cur = this.pendingPermission.get()
    if (cur) {
      this.pendingPermission.set(undefined, undefined)
      cur.cancelWithSource('pc', 'superseded')
    }
  }

  private _cancelPendingElicitation(): void {
    const cur = this.pendingElicitation.get()
    if (cur) {
      this.pendingElicitation.set(undefined, undefined)
      cur.cancelWithSource('pc', 'superseded')
    }
  }

  private _cancelPending(): void {
    this._cancelPendingPermission()
    this._cancelPendingElicitation()
  }

  async sendPrompt(
    text: string,
    refs?: readonly PlacedRef[],
    contexts?: readonly SelectionContext[],
    images?: readonly PromptImage[],
    files?: readonly PromptFileAttachment[],
  ): Promise<void> {
    // Read-only preview session (foreign worktree): viewing only, no dispatch.
    if (this.readOnly) return
    // A fresh user prompt supersedes an exhausted recovery episode (its manual
    // retry is no longer relevant) — but never an in-flight retry/reconnect.
    if (this.recovery.state.get()?.phase === 'exhausted') {
      this._failedPrompt = undefined
      this.recovery.clear()
    }
    const rename = parseRenameCommandPrompt(text)
    if (rename !== undefined) {
      this._pendingAgentRename = rename
      // The user named the session: stop an in-flight (or the next) AI title
      // from clobbering the CLI's rename while its turn finishes.
      this._titleGenerated = true
      this._titleLocked = true
    }
    this._maybeDeriveTitleFromPrompt(text)
    this._maybeRecordFirstPrompt(text)
    this._rememberDispatchedPrompt(text)
    // Client-generated anchor for this user turn. Stamped on the local message
    // now (so rewind/fork can target it even before dispatch) and sent as
    // `_meta.messageId`; the agent echoes it back as `_meta.userMessageId`.
    const messageId = generateUuid()
    // Side tasks: pin this id as the replay boundary on the history row so a
    // later re-open can drop the forked baseline but keep the side task's own
    // turns (from this first prompt on). Write-once on the service side.
    const sidForAnchor = this.sessionIdOnAgent.get()
    let isSideTaskFirstTurn = false
    if (sidForAnchor !== undefined) {
      const row = this._history?.get(sidForAnchor)
      if (row?.sideTaskOf !== undefined) {
        if (row.sideTaskAnchorMessageId === undefined) {
          isSideTaskFirstTurn = true
          this._history?.setSideTaskAnchorMessageId(sidForAnchor, messageId)
        }
      }
    }
    // Always surface the user's message immediately, even while connecting, so
    // typing feels instant. The wire dispatch is deferred until the connection
    // is ready (queued) so the prompt is not lost.
    this._appendMessage(
      'user',
      text,
      [...composeImageBlocks(images ?? []), ...composeFileAttachmentBlocks(files ?? [])],
      messageId,
      {
        selectionContexts: contexts ?? [],
      },
    )
    void this._maybeGenerateTitle(text)
    // Re-handshake on demand: the agent process died while the session sat
    // idle (the idle close path sealed the status but kept the dead lease
    // bound, phase still 'connected'), or an earlier reconnect exhausted / was
    // cancelled and the user typed a new prompt instead of the recovery bar's
    // Retry. The parked session queues this prompt; the service re-handshakes
    // and the attach flush dispatches it. Detection lives in one place so it
    // can't drift from the explicit-operation path (see {@link ensureAwake}).
    this._wakeIfDormant()
    // Still connecting — buffer the prompt; the returned promise settles when it
    // is eventually dispatched (on connect) or rejected (on connection failure).
    if (!this._connection.isSettled) {
      this._setPromptQueued(messageId, true)
      try {
        await this._connection.enqueue(
          text,
          refs ?? [],
          contexts ?? [],
          images ?? [],
          files ?? [],
          messageId,
        )
      } catch {
        // Connection failed before this queued prompt could be dispatched. The
        // failure is already surfaced as an [error] timeline message by
        // failConnection; swallow here so fire-and-forget callers (PromptInput)
        // don't see an unhandled rejection.
      } finally {
        this._setPromptQueued(messageId, false)
      }
      return
    }
    // Connection failed during startup — nothing to dispatch onto.
    if (this._conn === undefined) return
    await this._dispatchPrompt(
      text,
      refs ?? [],
      contexts ?? [],
      images ?? [],
      files ?? [],
      messageId,
      isSideTaskFirstTurn ? SIDE_TASK_ROLE_PROMPT : undefined,
    )
  }

  /**
   * Send one prompt over the (already-attached) connection. Assumes
   * `this._conn` / `sessionIdOnAgent` are set — only called post-attach (direct
   * dispatch or queue flush). Does NOT append the user message; the caller
   * (`sendPrompt`) already did so the message shows immediately even while the
   * prompt was queued.
   *
   * `hiddenLeadBlock` is an instruction prepended to the wire blocks but never
   * shown in the UI — used to slip the side-task role prompt into its first
   * turn (see SIDE_TASK_ROLE_PROMPT). Left undefined for ordinary prompts and
   * for the auto-continue / queue-flush paths.
   *
   * `continuation` 标记恢复用的 `继续` turn：重试必须继续保持 continuation，不能回落原文。
   */
  private async _dispatchPrompt(
    text: string,
    refs: readonly PlacedRef[],
    contexts: readonly SelectionContext[],
    images: readonly PromptImage[],
    files: readonly PromptFileAttachment[],
    messageId: string,
    hiddenLeadBlock?: string,
    continuation = false,
  ): Promise<void> {
    const conn = this._conn
    const sid = this.sessionIdOnAgent.get()
    if (conn === undefined || sid === undefined) return
    // A new turn starts here — synthesized-denial reporting re-arms for it.
    this._syntheticDenialReported = false
    // Bump the history entry's lastUsedAt so the LRU order tracks user activity.
    // Synchronous on purpose: callers (and tests) observe the new order right
    // after sendPrompt returns, before any awaited persistence below.
    this._history?.touch(sid)
    this._history?.setHistoryHasMessages(sid)
    // The local message can be rendered while session/new is still pending.
    // Once a durable id exists, persist the same send-time snapshot so a later
    // session/load can attach it to the matching user message.
    try {
      await this._messageAttachments?.initialize()
      this._messageAttachments?.saveSelections(sid, messageId, contexts)
    } catch {
      // Best-effort persistence must never prevent the prompt from being sent.
    }
    const prompt = composePromptBlocksFromRefs(text, refs)
    // Attached selections lead the prompt as context blocks (EmbeddedResource
    // when the agent supports it, else a fenced-code text block).
    const contextBlocks = composeContextBlocks(contexts, this._embeddedContextSupported)
    // Attached images lead the prompt as `image` ContentBlocks (after any
    // selection context, before the user's text).
    const imageBlocks = composeImageBlocks(images)
    // Phone-uploaded files follow the images as `resource_link` blocks.
    const fileBlocks = composeFileAttachmentBlocks(files)
    // A hidden role instruction (side task's first turn) leads everything so the
    // model reads it before any selection context, image, or user text.
    const hiddenBlocks: readonly ContentBlock[] =
      hiddenLeadBlock !== undefined ? [{ type: 'text' as const, text: hiddenLeadBlock }] : []
    const hasLeadingBlocks =
      contextBlocks.length > 0 || imageBlocks.length > 0 || fileBlocks.length > 0
    const body =
      prompt.length > 0
        ? [...prompt]
        : text !== '' || !hasLeadingBlocks
          ? [{ type: 'text' as const, text }]
          : []
    const params: PromptRequest = {
      sessionId: sid,
      // The client-generated anchor for this user turn so rewind/fork can later
      // target this exact turn. Travels only in `_meta` — SDK 1.x dropped the
      // unstable top-level `messageId` from `PromptRequest`, and both built-in
      // forks read it from `_meta.messageId`.
      _meta: { messageId },
      // Fall back to a single text block for empty/no-mention prompts so we
      // keep the wire shape stable even for trivial cases.
      prompt: [...hiddenBlocks, ...contextBlocks, ...imageBlocks, ...fileBlocks, ...body],
    }
    // Debug the exact block shapes sent to the agent — references (esp. symbols)
    // are lossy across the ACP boundary, so this makes context bugs diagnosable.
    console.debug(
      '[acp-prompt] dispatch',
      params.prompt.map((b) =>
        b.type === 'text' ? { type: 'text', text: b.text } : { type: b.type },
      ),
    )
    const abort = new AbortController()
    this._inFlight.add(abort)
    // Outbound dispatch counts as activity too: the stall watchdog measures
    // silence from here, not from the previous turn's last inbound update —
    // otherwise the first prompt after a >stall-timeout idle gap is declared
    // stalled on the next tick and the shared agent process gets killed.
    this._lastActivityAt = Date.now()
    this._pendingPromptSentAt = Date.now()
    // Status is derived from the in-flight set — never set directly per prompt,
    // so N concurrent steering prompts stay 'running' until the last settles.
    this._recomputeStatus()
    this._telemetry.publicLog('acp.prompt_sent', { sessionId: sid })
    const snapshot: PromptSnapshot = {
      text,
      refs,
      contexts,
      images,
      files,
      messageId,
      sentMessageId: messageId,
      outputBaseline: this._agentOutputCount,
      ...(continuation ? { continuation: true as const } : {}),
    }
    this._lastDispatch = snapshot
    try {
      await this._sendWithRecovery(conn, params, abort, snapshot)
    } finally {
      this._inFlight.delete(abort)
      // Only flush once the last in-flight prompt settles — flushing mid-turn
      // would clear the streaming caret while another prompt is still emitting
      // chunks, splitting its output into a fresh card.
      if (this._inFlight.size === 0) this._flushStream()
      // All prompts settled without a cancel — the stashed submitted draft is
      // stale (its turn completed), drop it so it can't resurface on a later
      // cancel. Aborted prompts keep the stash for cancelTurn's restore event.
      if (this._inFlight.size === 0 && !abort.signal.aborted) {
        AcpPromptCancelledDraftStash.clear(this.id)
      }
      this._recomputeStatus()
    }
  }

  /**
   * Send one wire prompt with automatic retry on transient failures (rate limit
   * / overloaded / 5xx / dropped stream / an upstream gateway policy rejection —
   * see classifyAcpError and {@link retryBudgetFor}). Between attempts the prompt
   * stays in-flight (status keeps `running`) and the recovery state counts down
   * for the UI. A turn that produced partial output is continued (`继续`) rather
   * than resent, so the agent transcript never duplicates the user turn; a
   * zero-output turn is resent verbatim with fresh attachments. Every actual
   * attempt gets a fresh wire messageId — the CLI dedups by it and answers a
   * repeat with no_result. A retried attempt whose visible output already
   * collapsed the recovery bar has proven the agent is back: if it still fails,
   * the episode restarts with a full budget instead of consuming the previous
   * episode's attempts.
   * An agent-internal crash (`agent_crash`) cannot be retried in place — it
   * diverts to the hot-reconnect path, which resumes this turn after reattach. Non-retryable errors and
   * exhausted retries fall back to the classic `[error]` timeline message
   * (+ `errored` status), keeping the prompt snapshot for the UI's manual-retry
   * affordance.
   */
  private async _sendWithRecovery(
    conn: IAcpClientConnection,
    params: PromptRequest,
    abort: AbortController,
    snapshot: PromptSnapshot,
  ): Promise<void> {
    const sid = params.sessionId
    // Message ids present before this dispatch: cleanup only ever drops frames
    // this turn streamed, never an earlier turn's error row.
    const preexistingIds = new Set(this._messages.map((m) => m.id))
    const abortPromise = new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(new AcpAbortError())
      if (abort.signal.aborted) onAbort()
      else abort.signal.addEventListener('abort', onAbort, { once: true })
    })
    let attempt = 1
    let continued = snapshot.continuation === true
    let continuationText = continued ? snapshot.text : CONTINUE_PROMPT_TEXT
    let currentMessageId = snapshot.messageId
    let sentMessageId = snapshot.sentMessageId
    /** 当前在途 attempt 发包前的 `_agentOutputCount`。 */
    let attemptBaseline = snapshot.outputBaseline
    // 本次发包时「因可见输出收起恢复条」的计数快照；attempt 期间增长说明这次
    // 尝试已用输出证明恢复，随后再失败应按新 episode 重计预算。
    let attemptOutputClearCount = this.recovery.outputClearCount
    // 每次同步都会换新对象，不能用 `_lastDispatch === snapshot` 判所有权；
    // 由局部引用跟随自己的更新，被更新的 steering prompt 抢走时即放弃。
    let ownedSnapshot: PromptSnapshot | undefined =
      this._lastDispatch === snapshot ? snapshot : undefined
    for (;;) {
      let failure: Error | undefined
      try {
        const response = await Promise.race([conn.conn.prompt(params), abortPromise])
        this._reconcileUserMessageId(currentMessageId, response)
        this._ingestPromptResponse(response)
        // A successful retry leaves no trace of the failed attempts' error
        // envelopes (one is landing as a compact row only on final failure).
        this._dropUpstreamErrorTextMessages(preexistingIds)
        // A success after automatic retries ends the recovery episode.
        if (this.recovery.state.get()?.phase === 'retrying') this.recovery.clear()
        // The compaction settle notification precedes turn completion in the
        // vendor's stream, so a slot still running here lost its settle — stop
        // the card from spinning forever.
        this._settleOrphanCompactions('interrupted')
        // Tool cards can outlive the prompt RPC legitimately, so this one is
        // deferred rather than settled here — see the scheduler's notes.
        this._scheduleOrphanToolCallSweep('turn ended')
        return
      } catch (err) {
        if (err instanceof AcpAbortError) {
          if (this._hasActiveGeneration()) this._generationPartial = true
          this._telemetry.publicLog('acp.prompt_cancelled', { sessionId: sid })
          // A reconnect aborts in-flight prompts too, but that path is an
          // interruption, not a cancellation: the orphan compaction must stay
          // `running` so the restarted compaction's `start` can merge it.
          if (!this._reconnecting) {
            this._settleOrphanCompactions('cancelled')
            this._scheduleOrphanToolCallSweep('turn cancelled')
            // Stop/× ended the episode: the retry countdown must go too — a
            // cancel is not a failure, so no manual-retry bar.
            if (this.recovery.state.get()?.phase === 'retrying') this.recovery.clear()
          }
          return
        }
        failure = err as Error
      }
      const verdict = classifyAcpError(failure)
      // One source of truth for "may this be retried, and with how much slack":
      // the verdict's class and kind choose the schedule — a rate limit is a
      // throttle, an upstream gateway policy rejection is a project-pool outage,
      // and a blip keeps the few-second one; `undefined` means do not retry in place.
      const budget = retryBudgetFor(verdict)
      // 可见输出已收起恢复条 = 这次尝试已证明 Agent 恢复：它随后仍失败时按新
      // episode 的第一次失败重计预算。只对有预算的错误重置，fatal/quota/auth
      // 保持原 attempt，终止分支照常落 exhausted 并保留手动 Retry。上游错误
      // 文本不会清条（见 _noteAgentOutput），因此连续误拒不会无限重置。
      if (
        budget !== undefined &&
        attempt > 1 &&
        this.recovery.outputClearCount !== attemptOutputClearCount
      ) {
        attempt = 1
      }
      const retryable =
        budget !== undefined &&
        attempt < budget.maxAttempts &&
        // The connection must be the one this dispatch started on: a crash
        // mid-backoff swaps `_conn`, and the reconnect path owns continuation.
        this._conn === conn &&
        !this._reconnecting
      if (retryable) {
        attempt++
        const delay = recoveryBackoffMs(attempt, budget.profile)
        // The failed attempt's error envelope must not sit above the countdown.
        this._dropUpstreamErrorTextMessages(preexistingIds)
        this.recovery.set({
          phase: 'retrying',
          attempt,
          maxAttempts: budget.maxAttempts,
          reason: retryReason(verdict),
          nextAttemptAt: Date.now() + delay,
        })
        this._telemetry.publicLog('acp.prompt_retry', {
          sessionId: sid,
          attempt,
          kind: retryReason(verdict),
          cls: verdict.cls,
        })
        try {
          // Aborts (Stop / cancelTurn) and recovery cancels both wake the sleep.
          await Promise.race([this.recovery.sleep(delay), abortPromise])
        } catch {
          this._telemetry.publicLog('acp.prompt_cancelled', { sessionId: sid })
          // Same guard as the abort branch above: a mid-backoff reconnect owns
          // the orphan compaction, don't settle it here.
          if (!this._reconnecting) {
            this._settleOrphanCompactions('cancelled')
            this._scheduleOrphanToolCallSweep('turn cancelled')
            // Stop/× ended the episode: the retry countdown must go too — a
            // cancel is not a failure, so no manual-retry bar.
            if (this.recovery.state.get()?.phase === 'retrying') this.recovery.clear()
          }
          return
        }
        // The wait is over and this attempt is about to hit the wire: drop the
        // countdown but keep `retrying` until the attempt's first visible
        // output (or its settle) proves the agent is back.
        this.recovery.markAttemptDispatched()
        // 退避结束后才轮换：取消时尚未发包，锚点保持不动；
        // 每次真正发包都必须换新 uuid（CLI 去重，重复会静默 no_result）。
        const episodeHasOutput = this._agentOutputCount !== snapshot.outputBaseline
        const attemptHasOutput = this._agentOutputCount !== attemptBaseline
        if (episodeHasOutput && !continued) {
          // 首次 continuation：已有输出属于原 turn，保留原锚点，只给「继续」气泡新 uuid。
          continued = true
          continuationText = CONTINUE_PROMPT_TEXT
          currentMessageId = generateUuid()
          this._appendMessage('user', CONTINUE_PROMPT_TEXT, [], currentMessageId, {
            autoRetry: true,
          })
          params = {
            sessionId: sid,
            _meta: { messageId: currentMessageId },
            prompt: [{ type: 'text', text: CONTINUE_PROMPT_TEXT }],
          }
        } else if (continued && attemptHasOutput) {
          // continuation 自身已有输出：改锚会改指其输出（Fork/Rewind），另起一条同文 continuation。
          const previousId = currentMessageId
          currentMessageId = generateUuid()
          this._appendMessage('user', continuationText, [], currentMessageId, {
            autoRetry: true,
          })
          if (sentMessageId === previousId) sentMessageId = currentMessageId
          params = {
            ...params,
            _meta: { ...(params._meta ?? {}), messageId: currentMessageId },
          }
        } else {
          // 当前锚点下零输出：原文/附件保持不变，只轮换 UUID。
          const previousId = currentMessageId
          currentMessageId = this._rotateRetryAnchor(currentMessageId)
          if (sentMessageId === previousId) sentMessageId = currentMessageId
          params = {
            ...params,
            _meta: { ...(params._meta ?? {}), messageId: currentMessageId },
          }
        }
        attemptBaseline = this._agentOutputCount
        attemptOutputClearCount = this.recovery.outputClearCount
        // 调试只输出非敏感形态，绝不带 prompt 文本或 id。
        console.debug('[acp-prompt] retry dispatch', {
          sessionId: sid,
          attempt,
          mode: continued ? 'continuation' : 'resend',
        })
        // 只在快照仍归本次 dispatch 时同步：否则更新的 steering prompt 已接管，
        // 旧 turn 的重试不能抢走 cancel 目标。
        if (ownedSnapshot !== undefined) {
          if (this._lastDispatch === ownedSnapshot) {
            // 同步到当前实际发包的气泡；continuation 切换后 text/附件也要换。
            ownedSnapshot = {
              ...snapshot,
              messageId: currentMessageId,
              sentMessageId,
              attemptBaseline,
              ...(continued
                ? {
                    text: continuationText,
                    refs: [],
                    contexts: [],
                    images: [],
                    files: [],
                    continuation: true as const,
                  }
                : {}),
            }
            this._lastDispatch = ownedSnapshot
          } else {
            // 更新的 steering prompt 已接管，后续重试不再碰快照。
            ownedSnapshot = undefined
          }
        }
        continue
      }
      if (
        verdict.cls === 'agent_crash' &&
        this._conn === conn &&
        !this._reconnecting &&
        this.status.get() !== 'closed'
      ) {
        // The agent threw internally (SDK-wrapped bare exception) but the
        // connection survived — the close listener therefore never fires, and
        // `_abortAllInFlight` below has already settled this prompt, so nothing
        // else would ever start recovery. A crashed agent's session state is
        // untrustworthy: hot-reconnect (fresh spawn + session/resume) like a
        // process death, then continueInterruptedTurn resumes this turn.
        // `agent_crash` is recognised from `data.details`, so the SDK's own
        // message is the useless "Internal error" — the details are what the
        // user needs to see. Telemetry keeps the raw message.
        this._dropUpstreamErrorTextMessages(preexistingIds)
        if (this._hasActiveGeneration()) this._generationPartial = true
        this._appendMessage('agent', `[error] ${formatAcpErrorMessage(failure)}`)
        this._telemetry.publicLogError('acp.prompt_agent_crash', {
          sessionId: sid,
          error: failure.message,
        })
        this._handleConnectionLost('crash')
        return
      }
      this._sawError = true
      // Exactly one error row for the episode: drop every envelope streamed by
      // the attempts, then append the renderer's own `[error]` sentinel.
      this._dropUpstreamErrorTextMessages(preexistingIds)
      if (this._hasActiveGeneration()) this._generationPartial = true
      this._appendMessage('agent', `[error] ${formatAcpErrorMessage(failure)}`)
      // Any episode that already ran an automatic retry (attempt > 1) — or one
      // whose class carries a retry budget — must land on `exhausted`, whatever
      // the final verdict (fatal / quota / auth). It used to only fire for
      // `transient`, so "the retry's next attempt ends in a fatal Internal
      // error" left `recovery` parked on `retrying` with a countdown timer that
      // had already fired: nothing ever advanced it, and the RecoveryBar spun
      // forever with no Retry button.
      if (!this._reconnecting && (attempt > 1 || budget !== undefined)) {
        // Retries exhausted — keep the (possibly continuation-switched) prompt
        // so the UI can offer a manual retry from the recovery bar.
        // 最后一次尝试也可能才开始输出，耗尽后的手动重试同样必须改为续跑。
        const continueOnRetry = continued || this._agentOutputCount !== snapshot.outputBaseline
        this._failedPrompt = {
          text: continueOnRetry ? continuationText : snapshot.text,
          refs: continueOnRetry ? [] : snapshot.refs,
          contexts: continueOnRetry ? [] : snapshot.contexts,
          images: continueOnRetry ? [] : snapshot.images,
          files: continueOnRetry ? [] : snapshot.files,
          messageId: currentMessageId,
          sentMessageId,
          outputBaseline: this._agentOutputCount,
          attemptBaseline,
          ...(continueOnRetry ? { continuation: true as const } : {}),
          ...(this._agentOutputCount !== attemptBaseline
            ? { anchorProducedOutput: true as const }
            : {}),
        }
        this.recovery.set({
          phase: 'exhausted',
          attempt,
          // The budget is recomputed from each attempt's verdict, so a long
          // episode that ends in a shorter-budget class (or a fatal error) can
          // have attempt > that class's maxAttempts. Keep the state self-
          // consistent for the UI/telemetry consumers that print the fraction.
          maxAttempts: Math.max(attempt, budget?.maxAttempts ?? MAX_RECOVERY_ATTEMPTS),
          // An exhausted episode keeps the token its run started under, so a
          // rate limit never degrades into the generic failure text.
          reason: budget !== undefined ? retryReason(verdict) : (verdict.kind ?? verdict.cls),
        })
      }
      this._telemetry.publicLogError('acp.prompt_failed', {
        sessionId: sid,
        error: failure.message,
        cls: verdict.cls,
      })
      this._settleOrphanCompactions('turn failed')
      this._scheduleOrphanToolCallSweep('turn failed')
      if (isAuthRequiredError(failure)) this._onDidRequireAuth.fire()
      return
    }
  }

  async cancelTurn(options?: { readonly restorePrompt?: boolean }): Promise<void> {
    const conn = this._conn
    const sid = this.sessionIdOnAgent.get()
    const had = this._inFlight.size > 0
    if (conn !== undefined && sid !== undefined) {
      try {
        await conn.conn.cancel({ sessionId: sid })
      } catch {
        // swallow — cancel is best-effort
      }
    }
    // Snapshot before aborting: abort() synchronously triggers each prompt's
    // finally, which deletes from the live set.
    if (this._hasActiveGeneration()) this._generationPartial = true
    for (const a of [...this._inFlight]) a.abort()
    // Zero-output turn: the stashed submitted draft survives the abort (the
    // catch branch in _sendWithRecovery never clears it); PromptInput drains it
    // on this event and restores it into the input box for edit-and-retry. The
    // just-sent user message leaves the timeline with it — keeping both would
    // show the prompt the user is about to edit as if it had already been
    // answered. Once the agent has streamed any visible output the cancel is a
    // normal interruption instead: the partial turn stays and nothing is
    // restored or retracted.
    if (had && options?.restorePrompt !== false) {
      if (
        this._lastDispatch === undefined ||
        this._agentOutputCount === this._lastDispatch.outputBaseline
      ) {
        const retractedId = this._retractLastDispatchedUserMessage()
        // Persist the retraction: the turn stays in the agent transcript, so the
        // resume replay filters it back out via _retractedMessageIds.
        if (retractedId !== undefined && sid !== undefined) {
          this._retractedMessageIds.add(retractedId)
          this._history?.addRetractedMessageId(sid, retractedId)
          this._messageAttachments?.removeMessages(sid, [retractedId])
        }
        this._onDidCancelForRestore.fire()
      } else {
        // Normal interruption: the SDK writes an interruption-marker user row
        // into the transcript after the partial output, but the live stream
        // never delivers it — append it locally so the running session shows
        // the same trace a later resume will replay.
        this._appendMessage('user', INTERRUPTED_MARKER_TEXT)
      }
    }
  }

  /**
   * Pull the user message of the last dispatched prompt back off the timeline.
   * Keyed by the dispatch's own anchor id (not a continuation prompt's), so an
   * automatic-retry cancel retracts the synthetic 继续 message while the original
   * prompt stays; concurrent steering prompts retract only the latest (matching
   * the last-wins restore stash). Returns the retracted anchor id, or undefined
   * when no matching user message exists.
   */
  private _retractLastDispatchedUserMessage(): string | undefined {
    const sentMessageId = this._lastDispatch?.sentMessageId
    if (sentMessageId === undefined) return undefined
    const idx = this._messages.findIndex((m) => m.role === 'user' && m.messageId === sentMessageId)
    const retracted = idx === -1 ? undefined : this._messages[idx]
    if (retracted === undefined) return undefined
    this._messages = [...this._messages.slice(0, idx), ...this._messages.slice(idx + 1)]
    this._timeline = this._timeline.filter(
      (it) => !(it.kind === 'message' && it.id === retracted.id),
    )
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
    return sentMessageId
  }

  /**
   * Remove the upstream error envelopes this dispatch's attempts streamed onto
   * the timeline. The gateway's failure text arrives as an ordinary
   * `agent_message_chunk`, so without this every failed attempt leaves its raw
   * JSON behind — loudest during auto-retry, when nothing has failed for good.
   * Only messages created after `preexistingIds` that BEGIN with an upstream
   * envelope are dropped: the renderer's own `[error] …` rows, partial real
   * output, and earlier turns (including a previous attempt's final error) stay.
   */
  private _dropUpstreamErrorTextMessages(preexistingIds: ReadonlySet<string>): void {
    const tx = this._batchedTx()
    // The pending merge holds the newest chunks; measure against the merged text.
    this._materializePendingStreamingMerge(tx)
    const doomed = new Set<string>()
    for (const m of this._messages) {
      if (!preexistingIds.has(m.id) && m.role === 'agent' && isUpstreamErrorText(m.text)) {
        doomed.add(m.id)
      }
    }
    if (doomed.size > 0) {
      this._messages = this._messages.filter((m) => !doomed.has(m.id))
      this._timeline = this._timeline.filter((it) => !(it.kind === 'message' && doomed.has(it.id)))
      for (const id of doomed) this._streamingIds.delete(id)
      this._residentBytes = this._measureResidentBytes()
      this.messages.set(this._messages, tx)
      this.timeline.set(this._timeline, tx)
    }
    this._commitBatchedTx()
  }

  /**
   * Rewind to an earlier user message (回退): roll back the agent's file edits
   * since that message AND truncate the conversation past it. Two-phase:
   *   1. Cancel any in-flight turn — a rewind mid-turn is nonsensical.
   *   2. Ask the agent (`REWIND_SESSION_METHOD`) to `rewindFiles` + recreate its
   *      Query truncated at the message, then replay the shortened history.
   * We reset the local timeline right before the call so the agent's replay
   * (delivered as `session/update` notifications during the ext-method) rebuilds
   * it cleanly instead of appending onto the stale tail; that reset also re-arms
   * the side-task replay gate, since the agent replays from the transcript HEAD
   * and would otherwise put the whole forked baseline back on the timeline (see
   * {@link _beginRewindReplay}). A `dryRun` skips the reset and the
   * file/conversation mutation, returning only the impact preview so the UI can
   * confirm the destructive action first. Returns `undefined` when there's no
   * live connection / agent-side session id, or for read-only previews.
   */
  async rewindTo(
    messageId: string,
    options?: { dryRun?: boolean; rewindFiles?: boolean },
  ): Promise<RewindFilesResult | undefined> {
    if (this.readOnly) return undefined
    const conn = this._conn
    const sid = this.sessionIdOnAgent.get()
    // A dead lease (idle reclaim) would reject every ext-method below. The
    // facade wakes the session before delegating here; this guard catches any
    // caller that bypasses it, failing the same way an unconnected session does
    // instead of surfacing a protocol error.
    if (conn === undefined || conn.conn.signal.aborted || sid === undefined) return undefined
    const dryRun = options?.dryRun === true
    // Keep the working-tree edits when the caller opted out of the file rollback
    // (保留修改并回退). Defaults to rolling files back.
    const keepFiles = options?.rewindFiles === false
    // When the agent doesn't roll files back itself (codex's `thread/rollback`
    // only truncates history — the protocol makes file rollback the client's
    // job), we revert files renderer-side via the change tracker. claude's
    // ext-method does both itself. Sourced from the fork's advertised capability.
    const filesAreClientSide = !this._filesRolledBackByAgent.get()

    // Snapshot the tool calls issued AFTER the rewind anchor *before* any reset
    // clears the timeline — those are the edits a codex file rollback un-applies.
    const postAnchorToolCallIds = filesAreClientSide ? this._toolCallIdsAfterMessage(messageId) : []
    const attachmentMessageIds = dryRun ? [] : this._userMessageIdsFrom(messageId)

    if (filesAreClientSide && dryRun) {
      // Preview: ask the agent whether it can truncate, and compute file impact
      // from the tracker (no disk writes). Merge into the RewindFilesResult shape.
      const raw = await conn.conn.extMethod(REWIND_SESSION_METHOD, {
        sessionId: sid,
        messageId,
        dryRun: true,
      })
      const canRewind = (raw as { canRewind?: boolean }).canRewind !== false
      const impact = await (this._changeTracker?.previewRestore(sid, postAnchorToolCallIds) ??
        Promise.resolve(undefined))
      return {
        canRewind,
        ...(impact
          ? {
              filesChanged: impact.filesChanged,
              insertions: impact.insertions,
              deletions: impact.deletions,
            }
          : {}),
      }
    }

    if (!dryRun) await this.cancelTurn({ restorePrompt: false })

    if (filesAreClientSide) {
      // Real rewind: roll files back first (unless the user kept edits), then ask
      // the agent to truncate + replay the shortened history.
      if (!keepFiles && this._changeTracker) {
        try {
          await this._changeTracker.restore(sid, postAnchorToolCallIds)
        } catch (err) {
          this._telemetry.publicLogError('acp.rewind_files_failed', {
            sessionId: sid,
            error: (err as Error).message,
          })
        }
      }
      const rewind = this._beginRewindReplay(messageId)
      try {
        const raw = await conn.conn.extMethod(REWIND_SESSION_METHOD, {
          sessionId: sid,
          messageId,
        })
        const canRewind = (raw as { canRewind?: boolean }).canRewind !== false
        this._telemetry.publicLog('acp.rewind', {
          sessionId: sid,
          dryRun: false,
          keepFiles,
          canRewind,
        })
        if (canRewind) {
          this._pruneThroughputForUserAnchors(rewind.truncatedUserAnchors)
          this._messageAttachments?.removeMessages(sid, attachmentMessageIds)
          this._dropTruncatedSideTaskAnchor(sid, rewind.truncatedSideTaskAnchor)
        }
        return { canRewind }
      } catch (err) {
        this._telemetry.publicLogError('acp.rewind_failed', {
          sessionId: sid,
          error: (err as Error).message,
        })
        throw err
      } finally {
        this.endHistoryReplay()
      }
    }

    const rewind = dryRun ? undefined : this._beginRewindReplay(messageId)
    try {
      const raw = await conn.conn.extMethod(REWIND_SESSION_METHOD, {
        sessionId: sid,
        messageId,
        ...(dryRun ? { dryRun: true } : {}),
        ...(keepFiles ? { rewindFiles: false } : {}),
      })
      const result = raw as unknown as RewindFilesResult
      // Files were actually rolled back — the tracker's baseline is now stale.
      // When the user kept their edits the files still reflect those changes, so
      // the tracker must stay intact for session diff to remain accurate.
      if (!dryRun && !keepFiles && result.canRewind !== false) this._changeTracker?.clear(sid)
      if (!dryRun && result.canRewind !== false) {
        if (rewind !== undefined) {
          this._pruneThroughputForUserAnchors(rewind.truncatedUserAnchors)
        }
        this._messageAttachments?.removeMessages(sid, attachmentMessageIds)
        this._dropTruncatedSideTaskAnchor(sid, rewind?.truncatedSideTaskAnchor)
      }
      this._telemetry.publicLog('acp.rewind', {
        sessionId: sid,
        dryRun,
        keepFiles,
        canRewind: result.canRewind !== false,
      })
      return result
    } catch (err) {
      this._telemetry.publicLogError('acp.rewind_failed', {
        sessionId: sid,
        error: (err as Error).message,
      })
      throw err
    } finally {
      if (!dryRun) this.endHistoryReplay()
    }
  }

  /**
   * Collect the tool-call ids issued at or after the user message `messageId`,
   * in timeline order. Used by the codex rewind path to know which file edits to
   * un-apply (the anchor message and everything after it is being removed). When
   * the anchor isn't found we return [] (nothing to roll back) rather than guess.
   */
  private _toolCallIdsAfterMessage(messageId: string): string[] {
    const timeline = this._timeline
    const anchorIdx = this._messageTimelineIndex(messageId)
    if (anchorIdx < 0) return []
    const ids: string[] = []
    for (let i = anchorIdx; i < timeline.length; i++) {
      const item = timeline[i]
      if (item?.kind === 'toolCall') ids.push(item.call.id)
    }
    return ids
  }

  /** User attachment records removed by a rewind: the anchor and all later turns. */
  private _userMessageIdsFrom(messageId: string): string[] {
    const anchorIdx = this._messageTimelineIndex(messageId)
    if (anchorIdx < 0) return []
    const ids: string[] = []
    for (let i = anchorIdx; i < this._timeline.length; i++) {
      const item = this._timeline[i]
      if (item?.kind !== 'message' || item.message.role !== 'user') continue
      if (item.message.messageId !== undefined) ids.push(item.message.messageId)
    }
    return ids
  }

  /**
   * Clear all streamed timeline state so a fresh history replay can repopulate
   * it from scratch (rewind). Mirrors the field resets in {@link close} but
   * keeps the session live and pushes the emptied observables out immediately.
   */
  private _resetForReplay(): void {
    this._commitBatchedTx()
    this._discardActiveGeneration()
    this._pendingThroughputRestore = undefined
    this._currentUserAnchor = undefined
    this._messages = []
    this._toolCalls = []
    this._timeline = []
    this._orphanChildren.clear()
    this._toolCallParent.clear()
    this._subagentLastActivityAt.clear()
    this._userDecisionToolCallIds.clear()
    this._terminalOutput.clear()
    this._streamingIds.clear()
    this._planSeen = false
    this._residentBytes = 0
    this._setImmediate(this.messages, this._messages)
    this._setImmediate(this.toolCalls, this._toolCalls)
    this._setImmediate(this.timeline, this._timeline)
    this._setImmediate(this.plan, [])
    // Rewind truncates the conversation; clear the persisted plan mirror too
    // so the pre-rewind plan doesn't resurrect on the next restart. If the
    // replay re-emits a plan, the applyUpdate mirror writes it back.
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._history?.setHistoryPlan(sid, null)
  }

  /**
   * Open a rewind's truncated-history replay: reset the timeline, open the replay
   * window, and — for a side task — re-arm the replay gate. The agent's rewind
   * replays the transcript from its HEAD up to the truncation point, so for a
   * side task that replay carries the whole forked parent baseline (messages,
   * tool calls, compaction cards), exactly like `session/load` — and only the
   * resume path used to arm the gate (acpSessionService.ts:1478).
   *
   * The anchor decision MUST be read before {@link _resetForReplay} empties
   * `_timeline` — hence the reset lives in here rather than at the call sites.
   *
   * Returns the side-task anchor and throughput user anchors this truncation
   * would remove. Callers must only {@link _pruneThroughputForUserAnchors} and
   * clear the history anchor ONCE the agent confirmed the rewind
   * (`canRewind !== false`): a refused rewind or a failed ext-method leaves the
   * turns in place and their persisted metrics must survive.
   */
  private _beginRewindReplay(targetMessageId: string): RewindReplayContext {
    const sid = this.sessionIdOnAgent.get()
    const row = sid === undefined ? undefined : this._history?.get(sid)
    const isSideTask = row?.sideTaskOf !== undefined
    const anchor = isSideTask ? row.sideTaskAnchorMessageId : undefined
    // The truncation removes the target turn and everything after it. Only when
    // BOTH ids are on the timeline can their order be trusted: an anchor missing
    // here was retracted by a cancel-restore and is still IN the transcript.
    const anchorIdx = anchor === undefined ? -1 : this._messageTimelineIndex(anchor)
    const targetIdx = this._messageTimelineIndex(targetMessageId)
    const anchorTruncated = anchorIdx !== -1 && targetIdx !== -1 && anchorIdx >= targetIdx
    const truncatedUserAnchors = new Set<string>()
    if (targetIdx !== -1) {
      for (let i = targetIdx; i < this._timeline.length; i++) {
        const slot = this._timeline[i]
        if (slot?.kind === 'message' && slot.message.role === 'user') {
          const id = slot.message.messageId
          if (id !== undefined) truncatedUserAnchors.add(id)
        }
      }
    }

    this._resetForReplay()
    this._pendingThroughputRestore = {
      modelStats: [],
      messages: [...this._throughputMessages.values()],
      subagents: [...this._throughputSubagents.values()],
    }
    this.beginHistoryReplay()
    if (isSideTask) {
      // A truncated-away anchor matches nothing; arming with `undefined` says the
      // truth (no own turn survives in the transcript) and suppresses the whole
      // replay, which for this window is nothing but the baseline.
      this.suppressReplayToTimeline(anchorTruncated ? undefined : anchor)
    }
    return {
      truncatedSideTaskAnchor: anchorTruncated ? anchor : undefined,
      truncatedUserAnchors,
    }
  }

  /**
   * Drop a side-task anchor a confirmed rewind truncated out of the transcript
   * (see {@link _beginRewindReplay}) so the next prompt re-pins the boundary.
   */
  private _dropTruncatedSideTaskAnchor(sid: string, truncatedAnchor?: string): void {
    if (truncatedAnchor === undefined) return
    this._history?.clearSideTaskAnchorMessageId(sid)
  }

  /**
   * Timeline index of the message carrying `messageId`, or -1 (retracted /
   * never rendered). Timeline order is transcript order for user messages.
   */
  private _messageTimelineIndex(messageId: string): number {
    return this._timeline.findIndex(
      (item) => item.kind === 'message' && item.message.messageId === messageId,
    )
  }

  private _recomputeStatus(): void {
    if (this.status.get() === 'closed') return // closed is terminal
    // Mid hot-reconnect the status is pinned to 'connecting' by the recovery
    // path; aborted in-flight prompts settling must not flip it to idle.
    if (this._reconnecting) return
    const prev = this.status.get()
    if (this._inFlight.size > 0 || this._autonomousTurnActive) {
      if (prev !== 'running') this.runningStartedAt.set(Date.now(), undefined)
      this.status.set('running', undefined)
      return
    }
    if (prev === 'running') this._finalizeRunningSegment()
    this.status.set(this._sawError ? 'errored' : 'idle', undefined)
    this._sawError = false
  }

  private _finalizeRunningSegment(): void {
    const started = this.runningStartedAt.get()
    if (started === undefined) return
    const accumulated = this.accumulatedRunningMs.get() + (Date.now() - started)
    this.accumulatedRunningMs.set(accumulated, undefined)
    this.runningStartedAt.set(undefined, undefined)
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._history?.setHistoryRunningDuration(sid, accumulated)
  }

  private _abortAllInFlight(): void {
    for (const a of [...this._inFlight]) a.abort()
    this._inFlight.clear()
  }

  /**
   * User-initiated rename. Ranks above the AI title: it flags the history row
   * `manualTitle` (protecting it from hydrate) and latches `_titleGenerated` so
   * a pending/future AI title generation can no longer overwrite it. Buffered +
   * re-applied on attach like any other title. No-op for read-only previews and
   * blank input.
   */
  renameTitle(title: string): void {
    if (this.readOnly) return
    const trimmed = title.trim().replace(/\s+/g, ' ')
    if (trimmed.length === 0) return
    // A later explicit rename supersedes a /rename prompt whose report has not
    // landed yet — the stale name must not win.
    this._pendingAgentRename = undefined
    this._renameTitle(trimmed, true)
  }

  /**
   * Shared manual-title write. `pushToAgent` is false when the agent itself just
   * persisted the name (a `/rename` report): pushing it back would only append a
   * duplicate `custom-title` record.
   */
  private _renameTitle(title: string, pushToAgent: boolean): void {
    if (this.readOnly) return
    const trimmed = title.trim().replace(/\s+/g, ' ')
    if (trimmed.length === 0) return
    // Stop any (in-flight or future) auto title from clobbering the user's choice.
    this._titleGenerated = true
    this._titleLocked = true
    this._setHistoryTitle(trimmed, 'manual', pushToAgent)
  }

  /**
   * Adopt an agent-reported title as a user rename when it matches a `/rename`
   * prompt this session just sent. Returns true when adopted — the caller must
   * not also write it through the protected agent-report path.
   */
  private _maybeAdoptAgentRename(reported: string): boolean {
    const pending = this._pendingAgentRename
    if (pending === undefined || this.readOnly) return false
    // With an explicit name only that name counts. `isPromptEchoTitle` gives us
    // the same whitespace normalization + `…` truncation tolerance the echo
    // guard uses (the fork sanitizes titles before publishing them).
    if (pending.title !== undefined && !isPromptEchoTitle(reported, [pending.title])) {
      console.debug(
        `[acp-title] /rename pending, ignored unrelated agent title: ${reported.slice(0, 60)}`,
      )
      return false
    }
    this._pendingAgentRename = undefined
    this._renameTitle(reported, false)
    console.debug(`[acp-title] adopted agent-reported rename: ${reported.slice(0, 60)}`)
    return true
  }

  /**
   * Mirror a title onto the durable history entry, keyed by the agent-issued id.
   * While the session is still connecting that id is undefined and the row does
   * not exist yet, so we buffer the title and re-apply it from
   * {@link attachConnection} once the entry is in place.
   *
   * `kind` marks the title's provenance. `'ai'` (model-generated) and `'manual'`
   * (user rename) are authoritative: they are flagged on the history row (so the
   * hydrate sweep won't clobber them with the agent's `summary`) and pushed back
   * to the agent via the set-title ext-method, so the title survives `/compact`
   * and the next `session/list` (unless `pushToAgent` is false because the agent
   * itself just persisted it). `'derived'` (first prompt) is flagged locally
   * only — never pushed (see {@link _applyHistoryTitle}).
   */
  private _setHistoryTitle(title: string, kind: TitleKind, pushToAgent = true): void {
    this._pendingTitle = title
    this._pendingTitleKind = kind
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._applyHistoryTitle(sid, title, kind, pushToAgent)
  }

  /** Write the title to the history row and, for AI/manual titles, push it to the agent. */
  private _applyHistoryTitle(
    sessionIdOnAgent: string,
    title: string,
    kind: TitleKind,
    pushToAgent = true,
  ): void {
    // AI / manual titles are authoritative — they must land even on rows already
    // flagged aiTitle/manualTitle/derivedTitle (e.g. a rename after the AI title).
    // A derived title is not: it never overwrites a protected row.
    const overwriteProtectedTitle = kind === 'ai' || kind === 'manual'
    this._history?.updateInfo(sessionIdOnAgent, { title }, { overwriteProtectedTitle })
    if (kind === 'ai') {
      this._history?.setHistoryAiTitle(sessionIdOnAgent)
      if (pushToAgent) this._pushTitleToAgent(sessionIdOnAgent, title)
    } else if (kind === 'manual') {
      this._history?.setHistoryManualTitle(sessionIdOnAgent)
      if (pushToAgent) this._pushTitleToAgent(sessionIdOnAgent, title)
    } else if (kind === 'derived') {
      // Local flag only: pushing a 30-char prompt slice as the agent's
      // `customTitle` would impersonate a user rename and, since customTitle
      // outranks aiTitle in the SDK summary chain, permanently suppress the
      // agent's own background title.
      this._history?.setHistoryDerivedTitle(sessionIdOnAgent)
    }
  }

  /**
   * Persist an AI / manual title onto the agent's durable store so it survives
   * `/compact` and is reported by `session/list` from other workspaces. Both the
   * Claude and Codex forks back this ext-method (Claude via `renameSession`,
   * Codex via `thread/name/set`). Best-effort + fire-and-forget: an agent that
   * doesn't implement it rejects with methodNotFound and we keep the local-only
   * title, which the `aiTitle`/`manualTitle` history flag still protects from
   * hydrate overwrites.
   *
   * A dormant session is deliberately NOT woken for this: spawning an agent
   * process just to record a title would undo the memory the idle reaper freed.
   * The title is already buffered in `_pendingTitle`, and `attachConnection`
   * replays it on the next attach — so the push simply happens whenever the
   * session naturally wakes.
   */
  private _pushTitleToAgent(sessionIdOnAgent: string, title: string): void {
    const conn = this._conn
    if (conn === undefined || conn.conn.signal.aborted) return
    void conn.conn
      .extMethod(SET_SESSION_TITLE_METHOD, { sessionId: sessionIdOnAgent, title })
      .catch(() => {
        // best-effort — unsupported agent or transient failure; local title stands.
      })
  }

  /**
   * Ride along on this session's existing connection to call a custom
   * ext-method. Returns `undefined` when nothing is connected — callers poll
   * agent-side state opportunistically and a stopped agent process is expected,
   * not an error. Never opens a connection: the pool reclaims idle agents 30s
   * after the last lease is released, and waking one to read a status would
   * undo that.
   */
  async requestExtMethod<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T | undefined> {
    const conn = this._conn
    if (conn === undefined || conn.conn.signal.aborted) return undefined
    const sessionIdOnAgent = this.sessionIdOnAgent.get()
    // Every ext-method we route this way is session-scoped. Sending one without
    // the agent-side id would make the agent reject it, and a caller that treats
    // rejection as "this agent can't do it" would draw the wrong conclusion from
    // what is really just the connecting window.
    if (sessionIdOnAgent === undefined) return undefined
    return (await conn.conn.extMethod(method, { sessionId: sessionIdOnAgent, ...params })) as T
  }

  private _maybeDeriveTitleFromPrompt(text: string): void {
    // Resumed sessions carry no title service (factory withTitleService: false)
    // and already have a durable title — deriving from a post-resume prompt
    // would clobber it.
    if (!this._history || !this._titleService) return
    if (this._titleLocked || this._titleDerived) return
    // Local built-in commands (`/model opus`) are throwaway turns: deriving a
    // title from one would pin the session name to a command artifact.
    if (isLocalCommandPrompt(text)) return
    const derived = stripLeadingBlockquote(text).replace(/\s+/g, ' ').slice(0, 30)
    if (derived.length === 0) return
    this._titleDerived = true
    this._setHistoryTitle(derived, 'derived')
  }

  /** Keep the newest {@link DISPATCHED_PROMPT_MEMORY} prompt texts for the title-echo guard. */
  private _rememberDispatchedPrompt(text: string): void {
    this._dispatchedPromptTexts.push(text)
    if (this._dispatchedPromptTexts.length > DISPATCHED_PROMPT_MEMORY) {
      this._dispatchedPromptTexts.shift()
    }
  }

  /**
   * Mirror the first content-bearing prompt onto the history row in full so the
   * session list's hover tooltip can show it even after the title has been
   * replaced by an AI/manual one. Same gating as the title derivation (no
   * local-command prompts, no quote-only prefills); write-once per session.
   */
  private _maybeRecordFirstPrompt(text: string): void {
    if (!this._history || !this._titleService) return
    if (this._firstPromptRecorded) return
    if (isLocalCommandPrompt(text)) return
    const source = stripLeadingBlockquote(text)
    if (source.length === 0) return
    this._firstPromptRecorded = true
    this._pendingFirstPrompt = source
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._applyHistoryFirstPrompt(sid, source)
  }

  /**
   * Sessions are normally torn down via {@link close}, but a bare dispose (test
   * teardown, service-level cleanup) must not leave the sweep timer armed on a
   * dead session.
   */
  override dispose(): void {
    this._cancelOrphanToolCallSweep()
    this._pendingAgentRename = undefined
    super.dispose()
  }

  private _applyHistoryFirstPrompt(sessionIdOnAgent: string, text: string): void {
    this._history?.setHistoryFirstPrompt(sessionIdOnAgent, text)
  }

  /**
   * Ask the session-title model for a friendly title from the first
   * content-bearing prompt, and overwrite the first-prompt-derived one. Skips
   * local built-in command prompts (their "args" are command parameters, not
   * user prose) without consuming the attempt; a generation that yields nothing
   * re-arms so the next prompt retries. Degrades silently.
   */
  private async _maybeGenerateTitle(userText: string): Promise<void> {
    if (this._titleGenerated) return
    if (this._titleLocked) return
    if (!this._history || !this._titleService) return
    if (isLocalCommandPrompt(userText)) return
    const source = stripLeadingBlockquote(userText)
    // A prompt that is only a quote (the side-task prefill sent untouched)
    // carries no user prose to title from — skip without latching so the next
    // prompt still gets the one-shot generation.
    if (source.length === 0) return
    this._titleGenerated = true
    const agentText = this._messages.find((m) => m.role === 'agent')?.text ?? ''
    // Side tasks: the quote the chat was forked from is the actual subject — a
    // title generated from the bare question ("why is this wrong?") misses what
    // "this" is, so feed the excerpt along as context.
    const sid = this.sessionIdOnAgent.get()
    const row = sid !== undefined ? this._history.get(sid) : undefined
    const quotedText = row?.sideTaskOf !== undefined ? row.sideTaskQuote : undefined
    const title = await this._titleService.generateTitle(source, agentText, {
      ...(quotedText !== undefined ? { context: { quotedText } } : {}),
      ...(this.cwd !== undefined
        ? {
            workspaceContext: {
              cwd: this.cwd,
              ...(this.authority !== undefined ? { authority: this.authority } : {}),
            },
          }
        : {}),
    })
    if (title === undefined) {
      // No model configured / unavailable, or an unusable response — let the
      // next prompt retry instead of permanently losing the AI title.
      this._titleGenerated = false
      return
    }
    // The user renamed while this generation was in flight: the late AI title
    // must not overwrite the manual one.
    if (this._titleLocked) return
    if (this.status.get() === 'closed') return
    this._setHistoryTitle(title, 'ai')
  }

  async close(): Promise<void> {
    this._commitBatchedTx()
    this._settleGenerationSegment(true)
    this._settleAllSubagentSegments(true)
    this._generationPartial = false
    this._discardActiveGeneration()
    this._commitBatchedTx()
    this._cancelOrphanToolCallSweep()
    this._finalizeRunningSegment()
    // A user-initiated close is terminal: clear the dormant flag so a session
    // closed while asleep can never be revived by a wake (see {@link isDormant}).
    this._dormant.set(false, undefined)
    this.status.set('closed', undefined)
    // Cancel any pending recovery attempt so a service-side reconnect loop
    // observing this session bails instead of reattaching a closed session.
    this._reconnecting = false
    this._turnInterrupted = false
    this._interruptedWithPendingInteraction = false
    this._resetBackgroundActivity()
    this.recovery.dispose()
    // Unblock anyone awaiting the handshake and reject any still-queued prompts
    // — a session closed mid-connect never reaches attach/fail, so settle the
    // connection here to avoid a hang.
    this._connection.close()
    this._clearQueuedPromptMessageIds()
    this._abortAllInFlight()
    this._cancelPending()
    this._messages = []
    this._toolCalls = []
    this._timeline = []
    this._orphanChildren.clear()
    this._toolCallParent.clear()
    this._subagentLastActivityAt.clear()
    this._userDecisionToolCallIds.clear()
    this._terminalOutput.clear()
    this._residentBytes = 0
    this._setImmediate(this.messages, this._messages)
    this._setImmediate(this.toolCalls, this._toolCalls)
    this._setImmediate(this.timeline, this._timeline)
    this.dispose()
  }

  // -- ingestion ----------------------------------------------------------

  /**
   * Fold the codex-acp fork's out-of-band terminal output (carried on
   * `_meta.terminal_output*`) into the per-call accumulator and return the
   * running text, or undefined when this call has no terminal output at all.
   * `append` chunks concatenate; a `replace` snapshot overwrites.
   */
  private _accumulateTerminalOutput(toolCallId: string, update: SessionUpdate): string | undefined {
    const chunk = readTerminalOutput(update)
    if (chunk !== undefined) {
      const prev = this._terminalOutput.get(toolCallId) ?? ''
      const next = chunk.mode === 'append' ? prev + chunk.data : chunk.data
      this._terminalOutput.set(toolCallId, capTerminalOutputTail(next))
    }
    return this._terminalOutput.get(toolCallId)
  }

  /**
   * Release lower-priority heavy content until the resident tally is back under
   * the budget: thoughts first, then ordinary tool bodies, then onlyMessage
   * core content (user anchors never). Unlike the replay gate (which drops the
   * rest of the history), a live turn keeps every new update — lower-priority
   * content is slimmed in place while keeping shells on the timeline.
   */
  private _trimLiveResidentContent(): void {
    const released = this._releaseResidentDownTo(this._liveIngestionBudget)
    if (released > 0) {
      console.warn(
        `[acp] session ${this.id}: content exceeded the resident budget, ` +
          `released ${released} bytes from lower-priority content to protect memory`,
      )
    }
    // Only user-message anchors left to give: the budget is deliberately left
    // over rather than releasing the prompts the whole conversation is read
    // against. Logged because this is the one case where the session keeps
    // holding bytes the shared budget would otherwise have reclaimed from it —
    // a diagnosis showing this repeatedly is a session whose prompts (large
    // pasted logs, image attachments) need bounding at ingest instead. Latched:
    // this runs after every chunk, and the state holds until it clears.
    const over = this._residentBytes - this._liveIngestionBudget
    if (over > 0 && !this._anchorOverBudgetLogged) {
      this._anchorOverBudgetLogged = true
      console.warn(
        `[acp] session ${this.id}: ${over} bytes over the resident budget with nothing ` +
          `releasable left (user-message anchors and message previews stay resident)`,
      )
    } else if (over <= 0) {
      this._anchorOverBudgetLogged = false
    }
  }

  /**
   * Release content until `_residentBytes <= targetBytes`, returning the bytes
   * actually released. Shared by the per-session budget and the cross-session
   * one, so both always release through the same traversal that measured the
   * content. The result may come back short: bytes held by user-message anchors
   * are deliberately not releasable (see `_trimTierHeavyItem`), and the
   * cross-session budget reads a short release as "this session has nothing left
   * to give", moving on to the next one.
   *
   * `protectedTailBytes` exempts the newest timeline slots whose combined heavy
   * content fits in it — the shared budget passes one so pressure release can never
   * reach the reply being read; the per-session hard ceiling passes 0.
   */
  private _releaseResidentDownTo(targetBytes: number, protectedTailBytes = 0): number {
    // Trim operates on committed state: publish any pending streaming merges
    // first, or a trim of the message/tool card holding them would drop the
    // newest chunks (and a later commit would splice stale content back in).
    // Gated on actually being over budget — the resident check runs after
    // every text chunk, and flushing on each of them would undo the batch
    // window's in-place merges entirely.
    if (this._residentBytes > targetBytes) {
      if (this._pendingStreamingMerge !== undefined || this._pendingChildMerge !== undefined) {
        const tx = this._batchedTx()
        this._materializePendingStreamingMerge(tx)
        this._materializePendingChildMerge(tx)
      }
    }
    let released = 0
    const protectedSlots = this._protectedTailSlots(protectedTailBytes)
    // Priority tiers dominate the release floor: release every thought, then
    // ordinary tool bodies, then the onlyMessage-visible core (still keeping
    // user anchors). Within a tier, the first pass prefers big releases (a
    // megabyte-scale overrun is answered without churning through tiny units)
    // and the second pass relaxes the floor to 0 for the rest.
    //
    // Each pass is bounded by the number of releasable units — timeline slots
    // plus every nested child and orphan child: a trim must strictly reduce the
    // remaining heavy content, but if a future measure/release pair ever
    // disagreed, an unbounded `while` would spin the main thread instead of
    // merely overrunning the budget.
    const guardMax = this._countTrimUnits() + 1
    trim: for (const tier of TRIM_TIERS) {
      for (const minReleaseBytes of [TRIM_MIN_RELEASE_BYTES, 0]) {
        for (let guard = guardMax; guard > 0; guard--) {
          if (this._residentBytes <= targetBytes) break trim
          const freed = this._trimTierHeavyItem(tier, minReleaseBytes, protectedSlots)
          if (freed === 0) break
          released += freed
          this._residentBytes -= freed
        }
      }
    }
    // Still over after all tiers: everything releasable is gone (or the tally
    // drifted high, because it charges every update on arrival while some never
    // land — a retracted prompt's replay, a suppressed side-task baseline).
    // Resync it from what the timeline actually holds, so the shared budget
    // doesn't keep seeing phantom bytes here and taking them out of other
    // sessions instead. Content held by user-message anchors keeps the tally
    // legitimately over; see `_trimLiveResidentContent`.
    if (this._residentBytes > targetBytes) this._residentBytes = this._measureResidentBytes()
    if (released > 0) {
      const tx = this._batchedTx()
      this.messages.set(this._messages, tx)
      this.toolCalls.set(this._toolCalls, tx)
      this.timeline.set(this._timeline, tx)
    }
    return released
  }

  /** Ground truth for {@link _residentBytes}: what the session actually holds
   * right now, measured by the same traversal the trim releases through — the
   * timeline plus the orphan stash, because content stashed for a parent card
   * that has not landed is just as resident as content on a card that has. A
   * measure that skipped the stash would report 0 for megabytes the trim below
   * can actually free, and the resync at the end of `_releaseResidentDownTo`
   * would latch that wrong number in. */
  private _measureResidentBytes(): number {
    let bytes = 0
    for (const slot of this._timeline) {
      if (slot.kind === 'toolCall') bytes += toolCallHeavyBytes(slot.call)
      else if (slot.kind === 'message') bytes += messageHeavyBytes(slot.message)
    }
    for (const children of this._orphanChildren.values()) {
      bytes += this._childrenHeavyBytes(children)
    }
    return withViewModelOverhead(bytes)
  }

  /** Raw child-list bytes, matching `toolCallHeavyBytes`/`messageHeavyBytes`. The one
   * function the timeline measure, the orphan measure and the orphan-cap eviction all
   * charge through — a second copy would let one of them drift and take the tally with
   * it. */
  private _childrenHeavyBytes(children: readonly AcpChildItem[]): number {
    let bytes = 0
    for (const child of children) {
      bytes +=
        child.kind === 'toolCall'
          ? toolCallHeavyBytes(child.call)
          : messageHeavyBytes(child.message)
    }
    return bytes
  }

  /** Number of independent heavy units the trim traversal can release: every
   * message / tool body slot on the timeline, every nested child (recursively)
   * and every orphan child. Feeds the release loop's progress guard. */
  private _countTrimUnits(): number {
    let count = 0
    const countChildren = (children: readonly AcpChildItem[]): number => {
      let n = 0
      for (const child of children) {
        n += 1
        if (child.kind === 'toolCall' && child.call.children !== undefined) {
          n += countChildren(child.call.children)
        }
      }
      return n
    }
    for (const slot of this._timeline) {
      if (slot.kind === 'message' || slot.kind === 'toolCall') {
        count += 1
        if (slot.kind === 'toolCall' && slot.call.children !== undefined) {
          count += countChildren(slot.call.children)
        }
      }
    }
    for (const children of this._orphanChildren.values()) count += countChildren(children)
    return count
  }

  /** Timeline indices the shared budget must not trim: the newest slots whose
   * combined heavy content (as `_measureResidentBytes` charges it) fits in
   * `budgetBytes`. A slot that alone would overflow the budget is skipped rather than
   * ending the walk — a runaway card stays releasable without costing the replies
   * around it their protection. User messages are never trimmed anyway, so they do not
   * spend the budget. Indices stay valid for one release because every trim replaces
   * its slot in place; a trim path that inserted or removed slots would break this. */
  private _protectedTailSlots(budgetBytes: number): ReadonlySet<number> {
    const slots = new Set<number>()
    if (budgetBytes <= 0) return slots
    let used = 0
    for (let i = this._timeline.length - 1; i >= 0 && used < budgetBytes; i--) {
      const slot = this._timeline[i]
      if (slot === undefined) continue
      const cost =
        slot.kind === 'toolCall'
          ? withViewModelOverhead(toolCallHeavyBytes(slot.call))
          : slot.kind === 'message' && slot.message.role !== 'user'
            ? withViewModelOverhead(messageHeavyBytes(slot.message))
            : 0
      if (used + cost > budgetBytes) continue
      used += cost
      slots.add(i)
    }
    return slots
  }

  /** Release the oldest heavy unit belonging to `tier` (or the orphan stash when
   * the timeline has none), returning the bytes actually released. A unit is a
   * top-level message, a tool card's own body, or a child message / child tool
   * own body — never a whole subtree, so a sub-agent child's own tier decides
   * when its content goes. The return value is the *difference* the trim makes,
   * not what was measured before it: a trimmed message keeps a preview, so
   * charging the pre-trim size would leave that residue uncounted and drift the
   * tally away from `_measureResidentBytes`. Charged at the same overhead factor
   * the ingestion side used — see `withViewModelOverhead`.
   *
   * User messages are never candidates at any depth: the opening prompt is the
   * anchor every later turn is read against. `protectedSlots` are skipped whole
   * (including their children; see `_protectedTailSlots`); orphans are not on
   * screen until their parent lands, so tail protection does not cover them.
   * Falling through to the orphan stash matters: content stashed for a parent
   * card that never landed is measured (see `_measureResidentBytes`) and so must
   * be releasable, or the loop above would report 0 with megabytes still held. */
  private _trimTierHeavyItem(
    tier: TrimTier,
    minReleaseBytes: number,
    protectedSlots: ReadonlySet<number>,
  ): number {
    for (let i = 0; i < this._timeline.length; i++) {
      if (protectedSlots.has(i)) continue
      const slot = this._timeline[i]
      if (slot === undefined) continue
      if (slot.kind === 'message') {
        const plan = planMessageTrim(slot.message, tier, minReleaseBytes)
        if (plan === undefined) continue
        this._replaceMessage(slot.message.id, plan.trimmed)
        return plan.freed
      }
      if (slot.kind !== 'toolCall') continue
      const own = planToolCallOwnTrim(slot.call, tier, minReleaseBytes)
      if (own !== undefined) {
        this._terminalOutput.delete(slot.call.id)
        this._replaceToolCall(slot.call.id, own.trimmed)
        return own.freed
      }
      const children = slot.call.children
      if (children === undefined || children.length === 0) continue
      const result = this._trimChildUnits(children, tier, minReleaseBytes)
      if (result === undefined) continue
      this._replaceToolCall(slot.call.id, { ...slot.call, children: result.children })
      return result.freed
    }
    for (const [parentId, children] of this._orphanChildren) {
      const result = this._trimChildUnits(children, tier, minReleaseBytes)
      if (result === undefined) continue
      this._orphanChildren.set(parentId, result.children)
      return result.freed
    }
    return 0
  }

  /** Walk a child list in order and trim the first unit matching `tier`, returning
   * the rebuilt list plus the bytes released. Rebuilds the parent chain so the
   * caller can replace its root card / orphan bucket with the new children. */
  private _trimChildUnits(
    children: readonly AcpChildItem[],
    tier: TrimTier,
    minReleaseBytes: number,
  ): { children: AcpChildItem[]; freed: number } | undefined {
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child === undefined) continue
      if (child.kind === 'message') {
        const plan = planMessageTrim(child.message, tier, minReleaseBytes)
        if (plan === undefined) continue
        return {
          children: [
            ...children.slice(0, i),
            { kind: 'message', id: child.id, message: plan.trimmed },
            ...children.slice(i + 1),
          ],
          freed: plan.freed,
        }
      }
      const own = planToolCallOwnTrim(child.call, tier, minReleaseBytes)
      if (own !== undefined) {
        this._terminalOutput.delete(child.call.id)
        return {
          children: [
            ...children.slice(0, i),
            { kind: 'toolCall', id: child.id, call: own.trimmed },
            ...children.slice(i + 1),
          ],
          freed: own.freed,
        }
      }
      const nested = child.call.children
      if (nested === undefined || nested.length === 0) continue
      const nestedResult = this._trimChildUnits(nested, tier, minReleaseBytes)
      if (nestedResult === undefined) continue
      return {
        children: [
          ...children.slice(0, i),
          {
            kind: 'toolCall',
            id: child.id,
            call: { ...child.call, children: nestedResult.children },
          },
          ...children.slice(i + 1),
        ],
        freed: nestedResult.freed,
      }
    }
    return undefined
  }

  /** Replace a tool card in both the lane array and the timeline slot (keeping
   * any sub-agent children already attached to the slot). */
  private _replaceToolCall(id: string, trimmed: AcpToolCall): void {
    const ci = this._toolCalls.findIndex((t) => t.id === id)
    if (ci !== -1) {
      this._toolCalls = [...this._toolCalls.slice(0, ci), trimmed, ...this._toolCalls.slice(ci + 1)]
    }
    const ti = this._timeline.findIndex((it) => it.kind === 'toolCall' && it.id === id)
    if (ti === -1) return
    const slot = this._timeline[ti]
    if (slot === undefined || slot.kind !== 'toolCall') return
    // Sub-agent children live on the timeline slot, not the lane entry, so they
    // are carried over — but only when the replacement doesn't already carry its
    // own. A trim replacement brings trimmed children; re-attaching the slot's
    // untrimmed ones would undo the release the trim loop just accounted for,
    // leaving the card heavy while the loop believes it freed those bytes (it
    // would then keep picking the same card forever).
    const children = trimmed.children ?? slot.call.children
    const merged =
      children !== undefined && children.length > 0 ? { ...trimmed, children } : trimmed
    this._timeline = [
      ...this._timeline.slice(0, ti),
      { kind: 'toolCall', id, call: merged },
      ...this._timeline.slice(ti + 1),
    ]
  }

  /** Replace a message in both the lane array and the timeline slot. */
  private _replaceMessage(id: string, trimmed: AcpMessage): void {
    // A trimmed message is sealed by `trimMessage`; drop it from the open-stream
    // set so the next chunk opens a fresh card instead of merging back into the
    // truncated preview (which would also lose `memoryTrimmed`).
    this._streamingIds.delete(id)
    const mi = this._messages.findIndex((m) => m.id === id)
    if (mi !== -1) {
      this._messages = [...this._messages.slice(0, mi), trimmed, ...this._messages.slice(mi + 1)]
    }
    const ti = this._timeline.findIndex((it) => it.kind === 'message' && it.id === id)
    if (ti !== -1) {
      this._timeline = [
        ...this._timeline.slice(0, ti),
        { kind: 'message', id, message: trimmed },
        ...this._timeline.slice(ti + 1),
      ]
    }
  }

  /**
   * Proof of life for the stall watchdog from the agent's liveness ping
   * (a content-free ext-notification): only resets the silence window — no
   * timeline entry, no observable churn.
   */
  applyLivenessPing(): void {
    this._lastActivityAt = Date.now()
  }

  /**
   * Reports that a synthesized-denial update landed this turn; true only for
   * the first one per turn. The CLI fabricates one fake "user-rejected" result
   * per aborted tool_use — a single assistant message can carry a batch of
   * them — so the caller (the facade, which owns the notification service)
   * must notify once per turn, not once per card. Re-arms on the next prompt
   * dispatch.
   */
  reportSyntheticDenial(): boolean {
    if (this._syntheticDenialReported) return false
    this._syntheticDenialReported = true
    return true
  }

  /**
   * Record one piece of visible agent output. If a retried attempt is already
   * on the wire (`retrying` without a next-attempt deadline), this output is
   * the direct evidence the agent is back: end the episode right here instead
   * of waiting for the whole prompt RPC to settle — a long turn, or a vendor
   * turn that never resolves, would otherwise leave the recovery bar up for
   * minutes after recovery.
   *
   * The `nextAttemptAt` guard lives in {@link SessionRecovery.clearByOutput}:
   * while the backoff is still counting down, a late update from the failed
   * attempt must not clear the state — `clear()` cancels the pending sleep,
   * i.e. the automatic retry.
   */
  private _noteAgentOutput(fromUpstreamError = false): void {
    this._agentOutputCount++
    // An upstream error envelope is output only in the counting sense (the turn
    // did produce frames, so the retry continues rather than resending). It is
    // not evidence the agent is back — clearing here would flicker the recovery
    // bar off for the instant between the frame and the rejected RPC.
    if (fromUpstreamError) return
    this.recovery.clearByOutput()
  }

  applyUpdate(update: SessionUpdate): void {
    const sid = this.sessionIdOnAgent.get()
    // Liveness bookkeeping for the service's stall watchdog.
    this._lastActivityAt = Date.now()
    if (this._suppressReplayToTimeline) {
      // Side-task anchor: the replayed user chunk carrying the side task's
      // first own prompt id marks the end of the forked baseline — lift the
      // suppression so this message and the side task's own turns after it
      // land on the timeline.
      if (
        this._suppressAnchorMessageId !== undefined &&
        update.sessionUpdate === 'user_message_chunk' &&
        readMessageId(update) === this._suppressAnchorMessageId
      ) {
        this._suppressReplayToTimeline = false
        this._suppressAnchorMessageId = undefined
        // The anchor turn's wire prompt led with the hidden role instruction,
        // which the agent persists and therefore replays as this message's
        // first chunk. Strip it so the restored first message shows only the
        // user's own text, same as the live path.
        const stripped = stripSideTaskRoleLead(update)
        if (stripped === undefined) return
        update = stripped
      }
    }
    if (this._suppressReplayToTimeline) {
      switch (update.sessionUpdate) {
        case 'config_option_update':
        case 'available_commands_update':
        case 'session_info_update':
        case 'usage_update':
          break
        case 'tool_call':
          // The card goes, but the fork still echoes this call's result once the
          // replay is over — remember the id so those echoes can be dropped too.
          this._rememberSuppressedToolCallId(update.toolCallId)
          return
        case 'plan':
          // The snapshot goes from the bar and the mirror, but the fork re-sends
          // the whole accumulated taskState at the top of every later prompt
          // (and a replay that reaches past the anchor re-emits it) — remember the entries
          // so those re-sends can be subtracted. See
          // {@link _suppressedPlanSignatures}.
          this._rememberSuppressedPlanEntries(update.entries)
          return
        default:
          return
      }
    }
    // The call behind this id was dropped as baseline, so whatever the fork
    // re-sends for it afterwards — backfilled results, Task stats restamps,
    // replayed sub-agent children — is only the replay re-emitting history this
    // view already decided to hide. Landing it would resurrect that history as
    // a card titled with the raw `toolCallId`.
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      this._suppressedToolCallIds.has(update.toolCallId)
    ) {
      this._noteSuppressedEcho()
      return
    }
    const cost = estimateUpdateCost(update)
    const residentCost = withViewModelOverhead(cost.retained)
    // The replay gate bounds a burst's peak, so it counts the transient bytes
    // (rawOutput / locations — decoded on arrival, dropped by GC) at face value
    // alongside the retained half at view-model cost. The resident tally below
    // charges ONLY the retained half: every byte in it must be releasable by a
    // later trim, and transient bytes are not.
    const replayCost = withViewModelOverhead(cost.retained) + cost.transient
    const parentId = readParentToolCallId(update)
    let replaySlimToolCall = false
    if (this.isReplayingHistory.get()) {
      // Total-replay ledger: every non-suppressed update counts, including the
      // ones slimmed or dropped below, so the warning tally still describes the
      // true burst size.
      this._replayIngestedBytes += replayCost
      if (this._replayOverflow) return
      const retractedUserId =
        update.sessionUpdate === 'user_message_chunk' ? readMessageId(update) : undefined
      const retractedUserChunk =
        retractedUserId !== undefined && this._retractedMessageIds.has(retractedUserId)
      const core = this._isReplayCoreUpdate(update, parentId)
      if (core && !retractedUserChunk) {
        this._replayCoreBytes += replayCost
        if (this._replayCoreBytes > this._replayIngestionBudget) {
          this._replayOverflow = true
          console.warn(
            `[acp] session ${this.id}: history replay exceeded the ingestion budget ` +
              `(${this._replayIngestedBytes}/${this._replayIngestionBudget} bytes resident); ` +
              'dropping the remaining replayed updates',
          )
          return
        }
      }
      if (this._replayIngestedBytes > this._replayIngestionBudget) {
        if (!this._replayDegraded) {
          this._replayDegraded = true
          // Resync once before slim updates start adjusting the tally by local
          // heavy deltas: the full-loading phase may have accumulated estimate
          // drift, and per-update global measures would be too costly.
          if (this._pendingStreamingMerge !== undefined || this._pendingChildMerge !== undefined) {
            const tx = this._batchedTx()
            this._materializePendingStreamingMerge(tx)
            this._materializePendingChildMerge(tx)
          }
          this._residentBytes = this._measureResidentBytes()
          console.warn(
            `[acp] session ${this.id}: history replay exceeded the ingestion budget ` +
              `(${this._replayIngestedBytes}/${this._replayIngestionBudget} bytes resident); ` +
              'dropping thoughts and releasing non-essential tool content',
          )
        }
        if (!core) {
          if (update.sessionUpdate === 'agent_thought_chunk') return
          if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            replaySlimToolCall = true
          } else {
            return
          }
        }
      }
    }
    // Compaction tool calls are the agents' legacy ACP presentation of an event
    // the editor already renders as a native `compaction` slot. Absorb them
    // before the generic tool-call path can create a second `Compact
    // conversation` card (and before their file changes / timing are recorded).
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      this._absorbCompactionToolCall(update)
    ) {
      return
    }
    if (!replaySlimToolCall && AGENT_OUTPUT_UPDATE_KINDS.has(update.sessionUpdate)) {
      const upstreamError =
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        isUpstreamErrorText(update.content.text)
      this._noteAgentOutput(upstreamError)
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      for (const change of readFileChanges(update)) {
        if (sid !== undefined) {
          this._changeTracker?.record(sid, change.path, update.toolCallId, change.hunks, {
            created: change.isCreate,
            ...(change.baseline !== undefined ? { baseline: change.baseline } : {}),
          })
        }
      }
    }
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const mid = readMessageId(update)
        // A prompt retracted by cancelTurn's restore stays in the transcript —
        // drop its replay (and the SDK's trailing interruption marker) so a
        // reloaded session shows the same timeline the user left.
        if (mid !== undefined && this._retractedMessageIds.has(mid)) {
          this._skipInterruptedMarker = true
          break
        }
        if (this._skipInterruptedMarker) {
          this._skipInterruptedMarker = false
          const text = update.content.type === 'text' ? update.content.text.trim() : ''
          if (text === INTERRUPTED_MARKER_TEXT) break
        }
        // Best-effort parity with the live path: a replayed user chunk whose
        // text is exactly one of the recovery continuation sentinels is the
        // automatic continuation the recovery machinery sent before the
        // session was reloaded — stamp it so it renders demoted like its live
        // counterpart. A chunk the user genuinely typed never matches here
        // (live sends skip this check).
        const trimmed = update.content.type === 'text' ? update.content.text.trim() : undefined
        const autoRetry =
          this.isReplayingHistory.get() &&
          trimmed !== undefined &&
          (trimmed === CONTINUE_PROMPT_TEXT || trimmed === recoveryContinuePromptText())
        const selectionContexts =
          sid !== undefined && mid !== undefined
            ? this._messageAttachments?.getSelections(sid, mid)
            : undefined
        const visibleUpdate = stripSelectionReplayChunk(update, selectionContexts ?? [])
        if (visibleUpdate === undefined) break
        const visibleContent = (
          visibleUpdate as Extract<SessionUpdate, { sessionUpdate: 'user_message_chunk' }>
        ).content
        this._appendChunk(
          'user',
          visibleContent,
          parentId,
          mid,
          autoRetry,
          selectionContexts !== undefined && selectionContexts.length > 0
            ? selectionContexts
            : undefined,
        )
        break
      }
      case 'agent_message_chunk':
        this._appendChunk(
          'agent',
          update.content,
          parentId,
          undefined,
          undefined,
          undefined,
          readMessageId(update),
        )
        break
      case 'agent_thought_chunk':
        this._appendChunk(
          'thought',
          update.content,
          parentId,
          undefined,
          undefined,
          undefined,
          readMessageId(update),
        )
        break
      case 'tool_call': {
        // A new top-level tool slot is about to land at the end of the timeline.
        // Seal any still-streaming message first so the next thought/message
        // chunk opens a fresh card at the end instead of merging back into the
        // message now buried above this tool. Child tool calls live inside a
        // parent card and never touch the top-level streaming chain.
        const effectiveParent = this._resolveParent(update.toolCallId, parentId)
        if (effectiveParent == null) this._sealStreamingMessages()
        else this._settleSubagentSegment(effectiveParent, false)
        const split = replaySlimToolCall ? undefined : splitToolCallContent(update.content ?? [])
        const blocks = replaySlimToolCall ? [] : capToolCallBlocks(split?.blocks ?? [])
        const diffs = replaySlimToolCall ? slimDiffPaths(update.content) : (split?.diffs ?? [])
        const locations = readToolCallLocations(update.locations)
        const mcpServer = readMcpServer(update)
        const mcpTool = readMcpTool(update)
        if (replaySlimToolCall) this._terminalOutput.delete(update.toolCallId)
        const terminalText = replaySlimToolCall
          ? undefined
          : this._accumulateTerminalOutput(update.toolCallId, update)
        const rawInput = replaySlimToolCall ? undefined : capRawInput(update.rawInput)
        // Stamp a wall-clock start on top-level cards so the UI can show a run
        // duration (settled at completion). Child tool calls run inside a parent
        // card and don't get their own timer.
        const startedAt = effectiveParent == null ? Date.now() : undefined
        const stats = readSubagentStats(update)
        const subagent = readSubagent(update)
        const exploreResultOf = readExploreResultOf(update)
        const timing = readSubagentTiming(update)
        // History replay re-emits the question card without a fresh
        // elicitation, so the fork's tool name is the only marker left.
        if (isAskUserQuestionToolCall(update)) {
          this._userDecisionToolCallIds.add(update.toolCallId)
        }
        const card: AcpToolCall = {
          id: update.toolCallId,
          title: update.title,
          kind: update.kind ?? 'unknown',
          status: (update.status as AcpToolCallStatus | undefined) ?? 'pending',
          blocks,
          diffs,
          text: replaySlimToolCall ? '' : (terminalText ?? blocksToText(blocks)),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(locations !== undefined ? { locations } : {}),
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          ...(mcpTool !== undefined ? { mcpTool } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(subagent ? { subagent: true } : {}),
          ...(exploreResultOf !== undefined ? { exploreResultOf } : {}),
          ...(stats !== undefined ? { subagentStats: this._priceSubagentStats(stats) } : {}),
          // The anchor of a spawn card rides its first report (a live codex spawn); a replay's
          // duration arrives later as its own `_meta`-only update. Accept both here so a fork
          // that reports the span in one go still lands its full run.
          ...(timing?.startedAtMs !== undefined
            ? { subagentRunStartedAt: timing.startedAtMs }
            : {}),
          ...(timing?.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
          ...(replaySlimToolCall ? { memoryTrimmed: true } : {}),
        }
        if (replaySlimToolCall) {
          this._applyReplaySlimToolCallUpsert(card, effectiveParent)
        } else {
          this._upsertToolCall(card, effectiveParent)
          this._telemetry.publicLog('acp.tool_call_started', {
            sessionId: this.id,
            kind: update.kind ?? 'unknown',
          })
        }
        if (subagent) this._touchSubagentActivity(update.toolCallId, startedAt ?? Date.now())
        if (effectiveParent != null && effectiveParent !== update.toolCallId) {
          this._touchSubagentActivity(effectiveParent, Date.now())
        }
        break
      }
      case 'tool_call_update': {
        const effectiveParent = this._resolveParent(update.toolCallId, parentId)
        if (effectiveParent != null && effectiveParent !== update.toolCallId) {
          this._touchSubagentActivity(effectiveParent, Date.now())
        }
        const existing =
          effectiveParent != null
            ? this._findChildToolCall(effectiveParent, update.toolCallId)
            : this._toolCalls.find((t) => t.id === update.toolCallId)
        // The first update for a question can be a tool_call_update (Claude v2
        // snapshots), so register the marker here too — replay core
        // classification and onlyMessage rendering both rely on it.
        if (isAskUserQuestionToolCall(update)) {
          this._userDecisionToolCallIds.add(update.toolCallId)
        }
        const split =
          !replaySlimToolCall && update.content != null
            ? splitToolCallContent(update.content)
            : undefined
        const blocks = replaySlimToolCall
          ? []
          : split !== undefined
            ? capToolCallBlocks(split.blocks)
            : (existing?.blocks ?? [])
        const incomingDiffs = replaySlimToolCall ? slimDiffPaths(update.content) : undefined
        const diffs = replaySlimToolCall
          ? incomingDiffs !== undefined && incomingDiffs.length > 0
            ? incomingDiffs
            : (existing?.diffs ?? []).map((d) => slimDiff(d.path))
          : (split?.diffs ?? existing?.diffs ?? [])
        const mcpServer = readMcpServer(update) ?? existing?.mcpServer
        const mcpTool = readMcpTool(update) ?? existing?.mcpTool
        // `locations` is a full replacement when present (SDK "replace the
        // locations collection"); carry the last known set forward otherwise so
        // a late `_meta`-only update doesn't drop the clickable path.
        const locations = readToolCallLocations(update.locations) ?? existing?.locations
        if (replaySlimToolCall) this._terminalOutput.delete(update.toolCallId)
        const terminalText = replaySlimToolCall
          ? undefined
          : this._accumulateTerminalOutput(update.toolCallId, update)
        // An oversized fresh raw input is dropped outright — no fallback to the
        // previously stored one (which was capped on the way in anyway); an
        // update that omits rawInput carries the existing value forward.
        const rawInput = replaySlimToolCall
          ? undefined
          : update.rawInput !== undefined
            ? capRawInput(update.rawInput)
            : existing?.rawInput
        // Sub-agent stats ride on late `_meta`-only updates; merge the fresh tally
        // over the last one (carry it forward when this update omits it) so the
        // running readout doesn't blink off between chunks.
        const stats = readSubagentStats(update)
        const subagentStats =
          stats !== undefined ? this._priceSubagentStats(stats) : existing?.subagentStats
        // The fork pushes bare `_meta`-only updates carrying just the stats tally
        // (no `claudeCode` block), so a non-carrying read would flip the card back
        // to an ordinary tool glyph the moment the first tally lands.
        const subagent = readSubagent(update) || existing?.subagent === true
        // The link rides the result card's first (and only) `tool_call`;
        // carry it forward so a later `_meta`-only update cannot erase it.
        const exploreResultOf = readExploreResultOf(update) ?? existing?.exploreResultOf
        // Carry the start timestamp forward and settle a frozen duration at the
        // terminal status. Only top-level cards carry a timer (see `tool_call`).
        const startedAt = existing?.startedAt
        const status =
          (update.status as AcpToolCallStatus | undefined) ?? existing?.status ?? 'pending'
        const settled = isSettledToolCallStatus(status)
        // The fork's own span wins over the local freeze: the local one measures how long the card
        // lived on the wire — for a codex spawn card that is the milliseconds the spawn took — while
        // the reported value spans the whole run of the sub-agent. A card the fork anchors is timed
        // by the fork alone: it settles on the wire long before the run does, so freezing the local
        // span there would strand the badge at `0s` for the rest of the run.
        const timing = readSubagentTiming(update)
        const subagentRunStartedAt = timing?.startedAtMs ?? existing?.subagentRunStartedAt
        const durationMs =
          timing?.durationMs ??
          (subagentRunStartedAt !== undefined
            ? existing?.durationMs
            : settled && startedAt !== undefined
              ? (existing?.durationMs ?? Math.max(0, Date.now() - startedAt))
              : existing?.durationMs)
        // A `_meta`-only restamp (e.g. the fork's post-load subagent stats) omits
        // `status`, so it inherits `cancelled` from `existing` — carry the reason
        // with it or the card's notice would blink off. A real terminal update
        // drops it: the result did arrive after all.
        const settleReason = status === 'cancelled' ? existing?.settleReason : undefined
        // A late `_meta`-only update omits the flag — carry it forward like
        // `settleReason` so the card keeps reading as an upstream interruption.
        const syntheticDenial = readSyntheticDenial(update) || existing?.syntheticDenial === true
        // A titleless update with no card to merge into is the fork re-sending a
        // call this session dropped. Prefer the agent's own tool name over
        // leaking the opaque protocol id into the UI; agents that report no name
        // (everything but claude) get the generic label.
        const title =
          update.title ??
          existing?.title ??
          readAgentToolName(update) ??
          localize('acp.session.toolCallUntitled', 'Tool call')
        // A meta-only update on a memory-trimmed card must not drop the marker:
        // its content is gone and the UI relies on `memoryTrimmed` to explain why.
        const preserveMemoryTrimmed =
          existing?.memoryTrimmed === true &&
          rawInput === undefined &&
          blocks.length === 0 &&
          diffs.every((d) => d.oldText === '' && d.newText === '') &&
          (terminalText ?? blocksToText(blocks)) === ''
        const next: AcpToolCall = {
          id: update.toolCallId,
          title,
          kind: update.kind != null ? update.kind : (existing?.kind ?? 'unknown'),
          status,
          blocks,
          diffs,
          text: replaySlimToolCall ? '' : (terminalText ?? blocksToText(blocks)),
          ...(rawInput !== undefined ? { rawInput } : {}),
          ...(locations !== undefined ? { locations } : {}),
          ...(mcpServer !== undefined ? { mcpServer } : {}),
          ...(mcpTool !== undefined ? { mcpTool } : {}),
          ...(subagent ? { subagent: true } : {}),
          ...(exploreResultOf !== undefined ? { exploreResultOf } : {}),
          ...(subagentStats !== undefined ? { subagentStats } : {}),
          ...(subagentRunStartedAt !== undefined ? { subagentRunStartedAt } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(existing?.throughput !== undefined ? { throughput: existing.throughput } : {}),
          ...(settleReason !== undefined ? { settleReason } : {}),
          ...(syntheticDenial ? { syntheticDenial: true } : {}),
          ...(existing?.requiresUserDecision === true
            ? { requiresUserDecision: true as const }
            : {}),
          ...(replaySlimToolCall || preserveMemoryTrimmed ? { memoryTrimmed: true } : {}),
        }
        if (replaySlimToolCall) {
          this._applyReplaySlimToolCallUpsert(next, effectiveParent)
        } else {
          this._upsertToolCall(next, effectiveParent)
        }
        if (settled && !this.isReplayingHistory.get()) {
          this._settleSubagentSegment(update.toolCallId, false)
        }
        if (update.status === 'failed' && !this.isReplayingHistory.get()) {
          // publicLog, not publicLogError, for the same reason as
          // `acp.tool_call_orphaned` below: a Bash that exits non-zero or an
          // Edit whose old string doesn't match is the agent's business
          // outcome, not an editor fault. As an error it drowned every genuine
          // renderer error out of the top-fingerprints view.
          //
          // Replays are skipped outright: `session/load` re-emits every
          // historical failure, so counting them multiplied one incident by the
          // number of times its session was reopened.
          const toolName = readAgentToolNameForTelemetry(update)
          this._telemetry.publicLog('acp.tool_call_failed', {
            sessionId: this.id,
            agentId: this.agentId,
            kind: next.kind,
            ...(toolName !== undefined ? { toolName } : {}),
          })
        }
        break
      }
      case 'plan': {
        const entries = normalizePlanEntries(update.entries)
        // The fork re-publishes the inherited task list at the top of every
        // prompt, so the ledger is consulted unconditionally — not just on the
        // first one. Subtract entry by entry: once the side task adds one of its
        // own, the snapshot no longer equals the baseline and a whole-snapshot
        // comparison would let the parent's entries ride along.
        const kept =
          this._suppressedPlanSignatures.size === 0
            ? entries
            : entries.filter((e) => !this._suppressedPlanSignatures.has(planEntrySignature(e)))
        // Seal streaming only when the plan first appears. Plan no longer enters
        // the timeline (it renders as a sticky bar off the scroll), so we track
        // first appearance with a flag instead of scanning the timeline. A
        // snapshot that is nothing but baseline never appears, so it must not
        // split a streaming message either.
        if (kept.length > 0 && !this._planSeen) {
          this._planSeen = true
          this._sealStreamingMessages()
        }
        this.plan.set(kept, this._batchedTx())
        // Mirror onto history so the plan bar survives resume — codex's
        // session/load replay does not re-emit plan. An empty (or fully
        // subtracted) snapshot clears the mirror, so a baseline plan cannot
        // resurrect through initState.plan on the next reopen.
        if (sid !== undefined) this._history?.setHistoryPlan(sid, kept.length > 0 ? kept : null)
        break
      }
      case 'available_commands_update':
        this.availableCommands.set(
          update.availableCommands.slice(0, MAX_AVAILABLE_COMMANDS),
          undefined,
        )
        this._telemetry.publicLog('acp.commands_advertised', {
          sessionId: this.id,
          count: update.availableCommands.length,
        })
        break
      case 'config_option_update': {
        const prevModel = sessionModelId(this._configOptions.configOptions.get())
        this._configOptions.ingestUpdate(update)
        if (sessionModelId(this._configOptions.configOptions.get()) !== prevModel) {
          this._lastUsageModel = undefined
        }
        break
      }
      case 'session_info_update': {
        // Push title / updatedAt into the durable history entry so the sidebar
        // reflects renames and activity without waiting for the next hydrate.
        if (this._history) {
          const patch: { title?: string; updatedAt?: number } = {}
          if (typeof update.title === 'string' && update.title.length > 0) {
            // Without a session-title model the SDK summary falls back to
            // `lastPrompt`, so the agent re-reports the newest prompt as the
            // title at every turn end. Drop that echo (a genuine agent title
            // still lands); the derivedTitle flag is the second line of defence.
            if (isPromptEchoTitle(update.title, this._dispatchedPromptTexts)) {
              console.debug(
                `[acp-title] dropped session_info_update echoing a dispatched prompt: ${update.title.slice(0, 60)}`,
              )
            } else if (!this._maybeAdoptAgentRename(update.title)) {
              patch.title = update.title
            }
          }
          if (typeof update.updatedAt === 'string') {
            const ts = Date.parse(update.updatedAt)
            if (Number.isFinite(ts)) patch.updatedAt = ts
          }
          if (Object.keys(patch).length > 0 && sid !== undefined) {
            this._history.updateInfo(sid, patch)
          }
        }
        break
      }
      case 'usage_update': {
        const observedModel = readUsageModel(update)
        if (observedModel !== undefined) this._lastUsageModel = observedModel
        const tx = this._batchedTx()
        const prev = this.usage.get()
        const ctx = this._providerContext?.getProviderContext(
          this.agentId,
          this.authority,
          this.cwd,
        )
        // Agents that don't report authoritative cost (Codex) estimate it locally
        // from the session-cumulative per-model token counts stamped on every
        // usage_update. Take the latest snapshot — it already folds in every call,
        // so no accumulation.
        const localCost = this._costStrategy?.fromUsageUpdate(
          (update as { _meta?: unknown })._meta,
          ctx,
        )
        if (localCost != null) {
          const next: AcpUsage = {
            used: update.used,
            size: update.size,
            models: localCost.models,
            costEstimated: true,
            ...(localCost.cost !== undefined ? { cost: localCost.cost } : {}),
          }
          this.usage.set(next, tx)
          if (sid !== undefined) this._history?.setHistoryUsage(sid, next)
          break
        }
        const models = extractModelBreakdown(update)
        // The Claude CLI prices cost against its Anthropic-only model catalog —
        // sessions running gateway models (kimi/deepseek/…) get silently billed
        // at the default flagship rate. Re-price through the provider context;
        // rows that resolve to no rate keep the CLI's own figure.
        // Not gated on `update.cost`: mid-turn breakdowns carry token counts
        // without a cost (only the turn-final `result` knows the CLI figure),
        // and pricing them locally is what makes the readout advance during a
        // turn instead of freezing until it ends.
        const repriced = models.length > 0 ? repriceForeignModelBreakdown(models, ctx) : undefined
        if (repriced != null) {
          // A mid-turn breakdown is `base ⊕ overlay` and only ever grows, so a
          // figure BELOW the last one means the agent's base is missing rather
          // than that the session got cheaper — the ledger lives in the fork's
          // per-session consumer, so after a reconnect or an agent restart the
          // first recovered turn reports only its own tokens. Freezing the
          // amount there (token detail still advances) beats dropping the wallet
          // from ¥50 to pennies until that turn ends. Turn-final updates carry
          // `cost` and always replace, so an authoritative correction — a rewind
          // truncating the transcript included — still lands.
          const midturn = update.cost == null
          const prevAmount = prev?.cost?.amount
          const regressed =
            midturn &&
            repriced.cost !== undefined &&
            prevAmount !== undefined &&
            repriced.cost.amount < prevAmount
          const cost = regressed ? prev?.cost : repriced.cost
          const next: AcpUsage = {
            used: update.used,
            size: update.size,
            models: repriced.models,
            costEstimated: true,
            ...(cost !== undefined ? { cost } : {}),
          }
          this.usage.set(next, tx)
          if (sid !== undefined) this._history?.setHistoryUsage(sid, next)
          break
        }
        // Reached when no row re-priced — either the update carries no
        // breakdown at all, or none of its models resolves a rate (an official
        // subscription session has no local rate table). Only the turn-final
        // usage_update carries `cost`, so carry the last known one forward
        // instead of replacing it — otherwise the cost readout flickers off for
        // the whole duration of every running turn.
        const cost =
          update.cost != null
            ? { amount: update.cost.amount, currency: update.cost.currency }
            : prev?.cost
        const nextModels = models.length > 0 ? models : prev?.models
        // Codex's own usage_update never carries cost — the estimate rides on
        // PromptResponse instead (see _ingestPromptResponse). Preserve the
        // estimated flag whenever we carry a prior cost forward.
        const costEstimated = update.cost != null ? undefined : prev?.costEstimated
        const next: AcpUsage = {
          used: update.used,
          size: update.size,
          ...(cost != null ? { cost } : {}),
          ...(nextModels != null ? { models: nextModels } : {}),
          ...(costEstimated ? { costEstimated: true } : {}),
        }
        this.usage.set(next, tx)
        // Mirror onto history so the arc survives resume — `session/load`
        // replay does not re-emit usage_update. Debounced + deduped downstream.
        if (sid !== undefined) this._history?.setHistoryUsage(sid, next)
        break
      }
      default:
        // unhandled SessionUpdate variants — ignored for now.
        break
    }
    const residentCharge = replaySlimToolCall ? 0 : residentCost
    if (residentCharge > 0) {
      this._residentBytes += residentCharge
      this._lastIngestAt = Date.now()
      // Replays are charged here too, not just live output: a `session/load`
      // that streams a whole transcript is exactly the case the guard exists
      // for, and deferring it to endHistoryReplay would let the peak land
      // before anything reacted.
      this._trimLiveResidentContent()
      // Then the cross-session ceiling: this session may be within its own
      // budget while the window as a whole is not.
      this._residentBudget.reconcile(`session ${this.id}`)
    }
  }

  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    // Read-only preview: never mutate the foreign session's agent-side config.
    if (this.readOnly) return
    // Switching model / mode / thought-level is an RPC, so a dormant session
    // needs its process back first — pushing onto the dead lease would reject
    // and roll the picked value back.
    this._wakeIfDormant()
    // Healthy connection (or the still-connecting / closed session that falls
    // through to the state machine's optimistic local path): reach the state
    // machine WITHOUT yielding first. It applies the value locally and arms the
    // same-id echo gate synchronously, and a `config_option_update` landing in
    // the same tick would otherwise overwrite the user's pick before the gate
    // exists.
    if (!this._reconnecting) return this._configOptions.setConfigOption(configId, value)
    const outcome = await this.ensureAwake()
    if (outcome === 'failed') {
      throw new AcpConnectionError(
        localize(
          'acp.session.wakeFailed',
          'Failed to wake the agent session before applying the change',
        ),
      )
    }
    return this._configOptions.setConfigOption(configId, value)
  }

  /**
   * Seed the saved configOption values (per-agent defaults + per-session
   * history) the state machine reconciles incoming bags against. Must be called
   * before `applyInitState` so the first bag is reconciled with no flicker.
   */
  setConfigDesired(desired: Readonly<Record<string, string>>): void {
    this._configOptions.setDesired(desired)
  }

  /**
   * Apply the optimistic seed bag before the handshake lands. Seeded options are
   * carried across the authoritative `session/new` bag so a late-surfacing,
   * model-dependent option (e.g. `effort`) does not disappear then reappear.
   */
  seedConfigOptions(opts: readonly SessionConfigOption[]): void {
    this._configOptions.seedConfigOptions(opts)
  }

  /**
   * Reconcile the user message's anchor with the id the agent echoed back. The
   * client generates the messageId and the agent SHOULD echo the same value, but
   * if it reports a different `userMessageId` we adopt the agent's — that is the
   * id its rewind/fork APIs actually recognise. Locates the local user message by
   * the id we sent and rewrites its `messageId` in place. No-op when the agent
   * echoes the same id (the common case) or reports none.
   */
  private _reconcileUserMessageId(sentId: string, response: PromptResponse): void {
    // SDK 1.x dropped the unstable top-level `userMessageId`; agents that echo
    // pass it through `_meta` (which the schema preserves untouched).
    const echoed = (response._meta as { userMessageId?: unknown } | null | undefined)?.userMessageId
    if (typeof echoed !== 'string' || echoed === sentId) return
    if (!this._replaceUserMessageAnchor(sentId, echoed)) return
    this._syncSnapshotAnchor(sentId, echoed)
  }

  /**
   * 重试换锚。CLI 会记录收到的每个 messageId 并跳过重复（不请求模型 → no_result），
   * 所以每次真正发包都要新 uuid。本地气泡原地改写、不复制，附件快照随之迁移。
   * 旧 id 记入撤回集：transcript 仍保留失败行，resume 重放不能复活成第二条。
   */
  private _rotateRetryAnchor(oldId: string): string {
    const newId = generateUuid()
    if (!this._replaceUserMessageAnchor(oldId, newId)) return newId
    if (!this._retractedMessageIds.has(oldId)) {
      this._retractedMessageIds.add(oldId)
      const sid = this.sessionIdOnAgent.get()
      if (sid !== undefined) this._history?.addRetractedMessageId(sid, oldId)
    }
    return newId
  }

  /**
   * 原地改写本地 user 消息的锚点 id（timeline 槽位不变），附件快照一并迁移。
   * 没有消息携带 `oldId` 时返回 false。
   */
  private _replaceUserMessageAnchor(oldId: string, newId: string): boolean {
    if (oldId === newId) return true
    const idx = this._messages.findIndex((m) => m.role === 'user' && m.messageId === oldId)
    const prev = idx === -1 ? undefined : this._messages[idx]
    if (prev === undefined) return false
    const next: AcpMessage = { ...prev, messageId: newId }
    this._messages = [...this._messages.slice(0, idx), next, ...this._messages.slice(idx + 1)]
    this._upsertMessageInTimeline(next)
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
    this._renameThroughputUserAnchor(oldId, newId)
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) {
      // side-task 回放边界是首发 uuid 的 write-once pin；不同步就会在 resume
      // 时匹配不到任何重放 user chunk，整段历史被抑制。
      this._history?.replaceSideTaskAnchorMessageId(sid, oldId, newId)
      if (this._suppressAnchorMessageId === oldId) this._suppressAnchorMessageId = newId
    }
    if (sid !== undefined && this._messageAttachments !== undefined) {
      const stored = this._messageAttachments.getSelections(sid, oldId)
      // store 中没有时退回内存消息快照（如 store 出现前创建的会话）。
      this._messageAttachments.saveSelections(
        sid,
        newId,
        stored.length > 0 ? stored : (prev.selectionContexts ?? []),
      )
      this._messageAttachments.removeMessages(sid, [oldId])
    }
    return true
  }

  /** 跟随锚点改写，保持 retry / cancel 依赖的快照一致。 */
  private _syncSnapshotAnchor(oldId: string, newId: string): void {
    const sync = (snap: PromptSnapshot | undefined): PromptSnapshot | undefined =>
      snap?.messageId === oldId
        ? {
            ...snap,
            messageId: newId,
            ...(snap.sentMessageId === oldId ? { sentMessageId: newId } : {}),
          }
        : snap
    this._lastDispatch = sync(this._lastDispatch)
    this._failedPrompt = sync(this._failedPrompt)
  }

  /**
   * Finalize a locally-estimated cost from the prompt response, for agents that
   * never report an authoritative cost (Codex). We estimate from the session-
   * cumulative per-model token counts the fork stamps on the response. This is a
   * safety net — `usage_update` already refreshes the estimate on every model
   * call (see the usage_update case); the response just confirms the final total.
   * No-op for agents that report real cost (Claude — no strategy registered).
   */
  private _ingestPromptResponse(response: PromptResponse): void {
    const ctx = this._providerContext?.getProviderContext(this.agentId, this.authority, this.cwd)
    const estimate = this._costStrategy?.fromPromptResponse(response, ctx)
    if (estimate == null) return

    const tx = this._batchedTx()
    const prev = this.usage.get()
    const next: AcpUsage = {
      used: prev?.used ?? 0,
      size: prev?.size ?? 0,
      models: estimate.models,
      costEstimated: true,
      ...(estimate.cost !== undefined ? { cost: estimate.cost } : {}),
    }
    this.usage.set(next, tx)
    const sid = this.sessionIdOnAgent.get()
    if (sid !== undefined) this._history?.setHistoryUsage(sid, next)
  }

  /**
   * Attach a locally-estimated USD cost to a sub-agent tally. The agent never
   * reports a per-sub-agent cost, so we price the tokens against the model's
   * published rates. Codex stats carry no model, so they are not priced here.
   * Leaves `costUSD` unset when no model is known or no rate resolves, so the UI
   * can hide the cost instead of showing a guessed number.
   */
  private _priceSubagentStats(stats: AcpSubagentStats): AcpSubagentStats {
    if (stats.model === undefined) return stats
    const ctx = this._providerContext?.getProviderContext(this.agentId, this.authority, this.cwd)
    const pricing = priceSessionModel(stats.model, ctx).pricing
    if (pricing === undefined) {
      console.debug(`[acp-cost] subagent model rate unknown: ${stats.model}`)
      return stats
    }
    const includesCache = inputTokensIncludeCached(stats.model, ctx?.pricingSource)
    const costUSD = estimateCostUSD(
      pricing,
      {
        // Moonshot/DeepSeek rows carry cached tokens inside inputTokens (same
        // normalization as the top-level breakdown in acpSessionCost.ts).
        input: includesCache
          ? Math.max(0, stats.inputTokens - stats.cacheReadTokens - stats.cacheCreateTokens)
          : stats.inputTokens,
        output: stats.outputTokens,
        cacheRead: stats.cacheReadTokens,
        cacheWrite: stats.cacheCreateTokens,
      },
      ctx?.cnyPerUsd,
    )
    return { ...stats, costUSD }
  }

  private _appendChunk(
    role: AcpMessageRole,
    block: ContentBlock,
    parentId?: string,
    messageId?: string,
    autoRetry?: boolean,
    selectionContexts?: readonly SelectionContext[],
    wireMessageId?: string,
  ): void {
    if (parentId != null) {
      this._appendChildChunk(role, block, parentId, wireMessageId)
      return
    }
    if (role !== 'user' && !this.isReplayingHistory.get()) {
      this._recordGenerationChunk(role, block)
    }
    const last = this._messages[this._messages.length - 1]
    // Chunks merge into the open streaming message only when they belong to it:
    // same role AND same anchor. Replays stamp each persisted message with its
    // own messageId, so without the anchor check two adjacent replayed user
    // messages would fuse into one card. Agent/thought chunks use the wire
    // messageId for the same reason, keeping live and replay boundaries aligned
    // so persisted metrics rebind to the same message.
    const sameAnchor =
      role === 'user' ? last?.messageId === messageId : last?.wireMessageId === wireMessageId
    let targetId: string | undefined
    if (last && last.role === role && this._isStreaming(last.id) && sameAnchor) {
      targetId = last.id
      const tx = this._batchedTx(last.text.length)
      const pending = this._pendingStreamingMerge
      if (pending !== undefined && pending.base !== last) {
        this._materializePendingStreamingMerge(tx)
      }
      const acc =
        this._pendingStreamingMerge !== undefined
          ? this._pendingStreamingMerge.acc
          : this._openStreamingMerge(last)
      // Below the hysteresis threshold the chunk only pushes into the mutable
      // run — no `_messages` spread, no timeline upsert, no blocksToText join.
      // Cap-triggered pushes publish immediately (same cadence as before);
      // non-text chunks are rare and publish right away too, so media blocks
      // stay visible mid-window like they did on the old per-chunk path.
      const capped = acc.push(block)
      if (capped || block.type !== 'text') this._materializePendingStreamingMerge(tx)
      this.messages.set(this._messages, tx)
      this.timeline.set(this._timeline, tx)
    } else {
      // A blank chunk that would open a brand-new message is dropped: agents
      // emit empty/whitespace thought chunks as turn markers, which would
      // otherwise surface as an empty THOUGHT card. No streaming slot is closed
      // or opened — a pure no-op. The merge branch above is untouched, so a
      // blank chunk inside an active stream still preserves inter-word spacing.
      if (isBlankContentBlock(block)) return
      // Only the message currently receiving chunks should be marked streaming.
      // Close out any prior streaming slot (e.g. when agent transitions
      // thought → message) before opening a new one.
      const closed = this._closePriorStreaming()
      const id = `m${++this._msgCounter}`
      targetId = id
      this._streamingIds.add(id)
      const blocks: readonly ContentBlock[] = [capContentBlock(block)]
      const next: AcpMessage = {
        id,
        role,
        blocks,
        text: blocksToText(blocks),
        streaming: true,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(wireMessageId !== undefined ? { wireMessageId } : {}),
        ...(autoRetry === true ? { autoRetry: true as const } : {}),
        ...(selectionContexts !== undefined && selectionContexts.length > 0
          ? { selectionContexts }
          : {}),
      }
      this._messages = [...this._messages, next]
      for (const c of closed) this._upsertMessageInTimeline(c)
      this._upsertMessageInTimeline(next)
    }
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
    if (role === 'user' && messageId !== undefined) this._currentUserAnchor = messageId
    if (role !== 'user' && targetId !== undefined) {
      this._trackGenerationMessage(role, targetId, tx)
    }
  }

  private _isStreaming(id: string): boolean {
    return this._streamingIds.has(id)
  }

  private _closePriorStreaming(): AcpMessage[] {
    this._materializePendingStreamingMerge(this._batchedTx())
    if (this._streamingIds.size === 0) return []
    const closed: AcpMessage[] = []
    this._messages = this._messages.map((m) => {
      if (m.streaming) {
        const c = { ...m, streaming: false }
        closed.push(c)
        return c
      }
      return m
    })
    this._streamingIds.clear()
    return closed
  }

  /**
   * A new non-message slot (tool call / first plan) is about to be appended at
   * the end of the timeline. Seal any message still marked streaming so the next
   * thought/message chunk opens a fresh card at the end via `_appendChunk`'s new
   * branch, instead of merging back into the message now buried above the new
   * slot. Closed messages are re-upserted in place (their `streaming` flag flips)
   * and the messages observable is refreshed on the shared batched transaction.
   */
  private _sealStreamingMessages(): void {
    const closed = this._closePriorStreaming()
    for (const c of closed) this._upsertMessageInTimeline(c)
    const hadSegment = this._generationTracker !== undefined
    this._settleGenerationSegment(false)
    if (closed.length === 0 && !hadSegment) return
    // The loop rewrites _timeline too; publish both lanes or timeline readers
    // (desktop ChatBody, mobile bridge diff) keep the stale streaming flag.
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
  }

  private _flushStream(): void {
    this._materializePendingStreamingMerge(this._batchedTx())
    // A child run is over when the turn is. Publish the trailing one first — the
    // commit below would otherwise re-spread a still-live base — then drop every
    // `live` flag, or a card that stopped mid-run keeps re-parsing its tail and
    // never highlights its code fences again.
    this._materializePendingChildMerge(this._batchedTx())
    this._sealLiveChildMessages()
    this._streamingIds.clear()
    this._messages = this._messages.map((m) => (m.streaming ? { ...m, streaming: false } : m))
    const partial = this._generationPartial
    this._settleGenerationSegment(partial)
    this._settleAllSubagentSegments(partial)
    this._pendingPromptSentAt = undefined
    this._generationPartial = false
    for (const m of this._messages) {
      this._upsertMessageInTimeline(m)
    }
    // Write both lanes on the batched tx then commit, so the streaming-flag
    // clear is observed atomically (one notification) instead of tearing
    // messages from timeline.
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  private _recordGenerationChunk(role: 'agent' | 'thought', block: ContentBlock): void {
    if (isBlankContentBlock(block)) return
    const at = Date.now()
    let tracker = this._generationTracker
    if (tracker === undefined) {
      const promptSentAt = this._pendingPromptSentAt
      this._pendingPromptSentAt = undefined
      tracker = new GenerationSegmentTracker(
        at,
        this._generationModel(),
        this._currentUserAnchor,
        promptSentAt,
      )
      this._generationTracker = tracker
      this._startGenerationSpeedTimer()
    }
    tracker.addChunk(at, role, block.type === 'text' ? block.text : '')
  }

  private _generationModel(): string {
    return (
      this._lastUsageModel ?? sessionModelId(this._configOptions.configOptions.get()) ?? 'unknown'
    )
  }

  /** Track which top-level message is receiving chunks for the active generation segment. */
  private _trackGenerationMessage(
    role: 'agent' | 'thought',
    messageId: string,
    tx?: TransactionImpl,
  ): void {
    const tracker = this._generationTracker
    if (tracker === undefined) return
    const previous = tracker.attachMessage(messageId, role)
    if (previous !== undefined) this._clearMessageLiveSpeed(previous, tx)
    if (!this._messageLiveSpeeds.has(messageId)) this._ensureMessageLiveSpeed(messageId)
  }

  getGenerationLiveSpeed(messageId: string): IObservable<number | undefined> {
    return this._messageLiveSpeeds.get(messageId) ?? NO_LIVE_SPEED
  }

  getSubagentGenerationLiveSpeed(parentToolCallId: string): IObservable<number | undefined> {
    return this._subagentLiveSpeeds.get(parentToolCallId) ?? NO_LIVE_SPEED
  }

  private _ensureMessageLiveSpeed(messageId: string): ISettableObservable<number | undefined> {
    let obs = this._messageLiveSpeeds.get(messageId)
    if (obs === undefined) {
      obs = observableValue<number | undefined>(
        `acp.generationLive.${this.id}.${messageId}`,
        undefined,
      )
      this._messageLiveSpeeds.set(messageId, obs)
    }
    return obs
  }

  private _ensureSubagentLiveSpeed(
    parentToolCallId: string,
  ): ISettableObservable<number | undefined> {
    let obs = this._subagentLiveSpeeds.get(parentToolCallId)
    if (obs === undefined) {
      obs = observableValue<number | undefined>(
        `acp.subagentGenerationLive.${this.id}.${parentToolCallId}`,
        undefined,
      )
      this._subagentLiveSpeeds.set(parentToolCallId, obs)
    }
    return obs
  }

  private _setLiveSpeed(
    obs: ISettableObservable<number | undefined> | undefined,
    value: number | undefined,
    tx?: TransactionImpl,
  ): void {
    if (obs === undefined || Object.is(obs.get(), value)) return
    obs.set(value, tx)
  }

  private _clearMessageLiveSpeed(messageId: string, tx?: TransactionImpl): void {
    const obs = this._messageLiveSpeeds.get(messageId)
    if (obs === undefined) return
    this._setLiveSpeed(obs, undefined, tx)
    this._messageLiveSpeeds.delete(messageId)
  }

  private _startGenerationSpeedTimer(): void {
    if (this._generationTickTimer !== undefined) return
    this._generationTickTimer = setInterval(() => this._tickGenerationSpeed(), 1000)
  }

  private _stopGenerationSpeedTimer(): void {
    if (this._generationTickTimer === undefined) return
    clearInterval(this._generationTickTimer)
    this._generationTickTimer = undefined
  }

  private _maybeStopGenerationSpeedTimer(): void {
    if (this._generationTracker !== undefined || this._subagentTrackers.size > 0) return
    this._stopGenerationSpeedTimer()
  }

  private _tickGenerationSpeed(): void {
    const now = Date.now()
    const main = this._generationTracker
    if (main !== undefined) {
      const speed = main.speedAt(now)
      if (!Object.is(this.generationSpeed.get(), speed)) {
        this.generationSpeed.set(speed, undefined)
      }
      const activeId = main.activeMessageId
      if (activeId !== undefined) {
        this._setLiveSpeed(this._messageLiveSpeeds.get(activeId), speed)
      }
    } else if (this.generationSpeed.get() !== undefined) {
      this.generationSpeed.set(undefined, undefined)
    }
    for (const [parentId, tracker] of this._subagentTrackers) {
      const speed = tracker.speedAt(now)
      const activeId = tracker.activeMessageId
      if (activeId !== undefined) {
        this._setLiveSpeed(this._messageLiveSpeeds.get(activeId), speed)
      }
      this._setLiveSpeed(this._subagentLiveSpeeds.get(parentId), speed)
    }
    this._maybeStopGenerationSpeedTimer()
  }

  private _settleGenerationSegment(partial: boolean): void {
    const tracker = this._generationTracker
    if (tracker === undefined) return
    this._generationTracker = undefined
    this._maybeStopGenerationSpeedTimer()
    const tx = this._batchedTx()
    if (this.generationSpeed.get() !== undefined) this.generationSpeed.set(undefined, tx)
    const activeId = tracker.activeMessageId
    tracker.clearActiveMessage()
    if (activeId !== undefined) this._clearMessageLiveSpeed(activeId, tx)
    const metrics = tracker.finish(partial || this._generationPartial)
    if (metrics === undefined) return
    const model = tracker.model ?? this._generationModel()
    this._recordModelGeneration(metrics.genMs, metrics.estimatedTokens, model, tx)
    if (metrics.tokensPerSecond !== undefined) {
      const targetId = tracker.lastAssistantMessageId
      let updated: AcpMessage | undefined
      if (targetId !== undefined) {
        this._messages = this._messages.map((m) => {
          if (m.id !== targetId) return m
          updated = { ...m, metrics }
          return updated
        })
        if (updated !== undefined) {
          this._recordThroughputMessage(undefined, updated, tracker.userAnchor)
          this._upsertMessageInTimeline(updated)
          this.messages.set(this._messages, tx)
          this.timeline.set(this._timeline, tx)
        }
      }
    }
    this._persistThroughput()
  }

  private _recordModelGeneration(
    genMs: number,
    estimatedTokens: number,
    model: string,
    tx: TransactionImpl,
  ): void {
    if (genMs <= 0) return
    const prev = this._generationModelStats.get(model)
    this._generationModelStats.set(model, {
      model,
      genMs: (prev?.genMs ?? 0) + genMs,
      estimatedTokens: (prev?.estimatedTokens ?? 0) + estimatedTokens,
    })
    while (this._generationModelStats.size > MAX_THROUGHPUT_MODEL_STATS) {
      const oldest = this._generationModelStats.keys().next().value
      if (oldest === undefined) break
      this._generationModelStats.delete(oldest)
    }
    this.generationStats.set([...this._generationModelStats.values()], tx)
  }

  private _touchSubagentActivity(parentId: string, at: number): void {
    if (this.isReplayingHistory.get()) return
    if (
      !this._subagentLastActivityAt.has(parentId) &&
      this._subagentLastActivityAt.size >= MAX_SUBAGENT_ACTIVITY_ENTRIES
    ) {
      const oldest = this._subagentLastActivityAt.keys().next().value
      if (oldest !== undefined) this._subagentLastActivityAt.delete(oldest)
    }
    this._subagentLastActivityAt.set(parentId, at)
  }

  private _recordSubagentGenerationChunk(
    parentId: string,
    role: 'agent' | 'thought',
    block: ContentBlock,
    messageId: string,
  ): void {
    if (isBlankContentBlock(block) || this.isReplayingHistory.get()) return
    const at = Date.now()
    let tracker = this._subagentTrackers.get(parentId)
    if (tracker === undefined) {
      tracker = new GenerationSegmentTracker(
        at,
        undefined,
        this._currentUserAnchor,
        undefined,
        this._subagentLastActivityAt.get(parentId),
      )
      this._subagentTrackers.set(parentId, tracker)
      this._startGenerationSpeedTimer()
    }
    this._touchSubagentActivity(parentId, at)
    tracker.addChunk(at, role, block.type === 'text' ? block.text : '')
    const previous = tracker.attachMessage(messageId, role)
    if (previous !== undefined) this._clearMessageLiveSpeed(previous, this._batchedTx())
    if (!this._messageLiveSpeeds.has(messageId)) this._ensureMessageLiveSpeed(messageId)
    const parentSpeed = this._ensureSubagentLiveSpeed(parentId)
    // Publish immediately so a consolidated burst (visible only as one full
    // chunk before the next child event seals the segment) gets a speed without
    // waiting for the 1s tick, which may never fire in time.
    const liveSpeed = tracker.speedAt(at)
    if (liveSpeed !== undefined) {
      const tx = this._batchedTx()
      this._setLiveSpeed(this._messageLiveSpeeds.get(messageId), liveSpeed, tx)
      this._setLiveSpeed(parentSpeed, liveSpeed, tx)
    }
  }

  private _settleSubagentSegment(parentId: string, partial: boolean): void {
    const tracker = this._subagentTrackers.get(parentId)
    if (tracker === undefined) return
    if (this._pendingChildMerge?.parentId === parentId) {
      this._materializePendingChildMerge(this._batchedTx())
    }
    this._subagentTrackers.delete(parentId)
    this._maybeStopGenerationSpeedTimer()
    const tx = this._batchedTx()
    const activeId = tracker.activeMessageId
    tracker.clearActiveMessage()
    if (activeId !== undefined) this._clearMessageLiveSpeed(activeId, tx)
    const liveParent = this._subagentLiveSpeeds.get(parentId)
    if (liveParent !== undefined) this._setLiveSpeed(liveParent, undefined, tx)
    const metrics = tracker.finish(partial || this._generationPartial)
    if (metrics === undefined) return
    const targetId = tracker.lastAssistantMessageId
    const targetRole = tracker.lastAssistantRole
    let wireMessageId: string | undefined
    let changedMessage = false
    if (
      targetId !== undefined &&
      targetRole !== undefined &&
      metrics.tokensPerSecond !== undefined
    ) {
      changedMessage = this._updateChildMessage(parentId, targetId, (message) => {
        wireMessageId = message.wireMessageId
        return { ...message, metrics }
      })
    }
    if (changedMessage && wireMessageId !== undefined && targetRole !== undefined) {
      this._recordThroughputMessage(
        parentId,
        { role: targetRole, wireMessageId, metrics },
        tracker.userAnchor,
      )
    }
    const totals = this._accumulateSubagentThroughput(
      parentId,
      metrics.genMs,
      metrics.estimatedTokens,
      tracker.userAnchor,
    )
    const changedCall = this._applyToolCallThroughput(parentId, totals)
    if (changedMessage || changedCall) {
      this.toolCalls.set(this._toolCalls, tx)
      this.timeline.set(this._timeline, tx)
    }
    this._persistThroughput()
  }

  private _settleAllSubagentSegments(partial: boolean): void {
    for (const parentId of [...this._subagentTrackers.keys()]) {
      this._settleSubagentSegment(parentId, partial)
    }
  }

  private _hasActiveGeneration(): boolean {
    return this._generationTracker !== undefined || this._subagentTrackers.size > 0
  }

  private _discardActiveGeneration(): void {
    this._generationTracker = undefined
    this._subagentTrackers.clear()
    this._stopGenerationSpeedTimer()
    if (this.generationSpeed.get() !== undefined) {
      this.generationSpeed.set(undefined, undefined)
    }
    for (const obs of this._messageLiveSpeeds.values()) this._setLiveSpeed(obs, undefined)
    this._messageLiveSpeeds.clear()
    for (const obs of this._subagentLiveSpeeds.values()) this._setLiveSpeed(obs, undefined)
    this._subagentLiveSpeeds.clear()
  }

  private _recordThroughputMessage(
    scopeParentToolCallId: string | undefined,
    message: Pick<AcpMessage, 'role' | 'wireMessageId' | 'metrics'>,
    userAnchor: string | undefined,
  ): void {
    const wireId = message.wireMessageId
    const metrics = message.metrics
    if (wireId === undefined || metrics === undefined || message.role === 'user') return
    const role = message.role
    const key = throughputRecordKey(scopeParentToolCallId, role, wireId)
    this._throughputMessages.delete(key)
    this._throughputMessages.set(key, {
      ...(scopeParentToolCallId !== undefined ? { scopeParentToolCallId } : {}),
      role,
      wireMessageId: wireId,
      metrics,
      ...(userAnchor !== undefined ? { userAnchor } : {}),
    })
    while (this._throughputMessages.size > MAX_THROUGHPUT_MESSAGE_RECORDS) {
      const oldest = this._throughputMessages.keys().next().value
      if (oldest === undefined) break
      this._throughputMessages.delete(oldest)
    }
  }

  private _accumulateSubagentThroughput(
    parentId: string,
    genMs: number,
    estimatedTokens: number,
    userAnchor: string | undefined,
  ): AcpGenerationTotals {
    const prev = this._subagentTotals.get(parentId)
    const next: AcpGenerationTotals = {
      genMs: (prev?.genMs ?? 0) + genMs,
      estimatedTokens: (prev?.estimatedTokens ?? 0) + estimatedTokens,
    }
    this._subagentTotals.set(parentId, next)
    const key = parentId
    const existingAnchor = this._throughputSubagents.get(key)?.userAnchor
    const anchor = userAnchor ?? existingAnchor
    this._throughputSubagents.delete(key)
    this._throughputSubagents.set(key, {
      parentToolCallId: key,
      ...next,
      ...(anchor !== undefined ? { userAnchor: anchor } : {}),
    })
    while (this._throughputSubagents.size > MAX_THROUGHPUT_SUBAGENT_RECORDS) {
      const oldest = this._throughputSubagents.keys().next().value
      if (oldest === undefined) break
      this._throughputSubagents.delete(oldest)
      this._subagentTotals.delete(oldest)
    }
    return next
  }

  private _applyToolCallThroughput(parentId: string, totals: AcpGenerationTotals): boolean {
    return this._updateToolCallById(parentId, (call) => ({ ...call, throughput: totals }))
  }

  private _updateChildMessage(
    parentId: string,
    messageId: string,
    updater: (message: AcpMessage) => AcpMessage,
  ): boolean {
    let changed = false
    const callChanged = this._updateToolCallById(parentId, (call) => {
      if (call.children === undefined) return call
      let innerChanged = false
      const children = call.children.map((child): AcpChildItem => {
        if (child.kind !== 'message' || child.id !== messageId) return child
        const next = updater(child.message)
        if (next === child.message) return child
        innerChanged = true
        return { kind: 'message', id: child.id, message: next }
      })
      if (!innerChanged) return call
      changed = true
      return { ...call, children }
    })
    if (callChanged) changed = true
    const orphans = this._orphanChildren.get(parentId)
    if (orphans !== undefined) {
      let innerChanged = false
      const next = orphans.map((child): AcpChildItem => {
        if (child.kind !== 'message' || child.id !== messageId) return child
        const updated = updater(child.message)
        if (updated === child.message) return child
        innerChanged = true
        return { kind: 'message', id: child.id, message: updated }
      })
      if (innerChanged) {
        this._orphanChildren.set(parentId, next)
        changed = true
      }
    }
    return changed
  }

  private _updateToolCallById(
    toolCallId: string,
    updater: (call: AcpToolCall) => AcpToolCall,
  ): boolean {
    let changed = false
    const updateCall = (call: AcpToolCall): AcpToolCall => {
      if (call.id === toolCallId) {
        const next = updater(call)
        if (next !== call) changed = true
        return next
      }
      if (call.children === undefined) return call
      let childChanged = false
      const children = call.children.map((child): AcpChildItem => {
        if (child.kind !== 'toolCall') return child
        const next = updateCall(child.call)
        if (next === child.call) return child
        childChanged = true
        return { kind: 'toolCall', id: child.id, call: next }
      })
      if (!childChanged) return call
      changed = true
      return { ...call, children }
    }
    this._timeline = this._timeline.map((slot) => {
      if (slot.kind !== 'toolCall') return slot
      const next = updateCall(slot.call)
      return next === slot.call ? slot : { ...slot, call: next }
    })
    this._toolCalls = this._toolCalls.map((call) => updateCall(call))
    for (const [parentId, children] of this._orphanChildren) {
      const next = children.map((child): AcpChildItem => {
        if (child.kind !== 'toolCall') return child
        const updated = updateCall(child.call)
        return updated === child.call ? child : { kind: 'toolCall', id: child.id, call: updated }
      })
      if (next.some((child, i) => child !== children[i])) {
        changed = true
        this._orphanChildren.set(parentId, next)
      }
    }
    return changed
  }

  private _buildThroughputSnapshot(): AcpSessionThroughputSnapshot {
    return {
      modelStats: [...this._generationModelStats.values()],
      messages: [...this._throughputMessages.values()],
      subagents: [...this._throughputSubagents.values()],
    }
  }

  private _persistThroughput(): void {
    if (this.internal) return
    const sid = this.sessionIdOnAgent.get()
    if (sid === undefined) return
    const store = this._throughputStore
    if (store === undefined) return
    store.replaceSnapshot(sid, this._buildThroughputSnapshot())
  }

  private _seedThroughputSnapshot(snapshot: AcpSessionThroughputSnapshot): void {
    if (this._generationModelStats.size === 0) {
      for (const stat of snapshot.modelStats) {
        this._generationModelStats.set(stat.model, { ...stat })
      }
      if (snapshot.modelStats.length > 0) {
        this.generationStats.set([...this._generationModelStats.values()], undefined)
      }
    }
    for (const record of snapshot.messages) {
      this._throughputMessages.set(
        throughputRecordKey(record.scopeParentToolCallId, record.role, record.wireMessageId),
        record,
      )
    }
    for (const record of snapshot.subagents) {
      this._throughputSubagents.set(record.parentToolCallId, record)
      this._subagentTotals.set(record.parentToolCallId, {
        genMs: record.genMs,
        estimatedTokens: record.estimatedTokens,
      })
    }
    if (snapshot.messages.length > 0 || snapshot.subagents.length > 0) {
      this._pendingThroughputRestore = snapshot
    }
  }

  private _pruneThroughputForUserAnchors(anchors: ReadonlySet<string>): void {
    if (anchors.size === 0) return
    let changed = false
    for (const [key, record] of [...this._throughputMessages]) {
      if (record.userAnchor !== undefined && anchors.has(record.userAnchor)) {
        this._throughputMessages.delete(key)
        changed = true
      }
    }
    for (const [key, record] of [...this._throughputSubagents]) {
      if (record.userAnchor !== undefined && anchors.has(record.userAnchor)) {
        this._throughputSubagents.delete(key)
        this._subagentTotals.delete(key)
        changed = true
      }
    }
    if (changed) this._persistThroughput()
  }

  private _renameThroughputUserAnchor(oldId: string, newId: string): void {
    if (oldId === newId) return
    let changed = false
    if (this._currentUserAnchor === oldId) this._currentUserAnchor = newId
    this._generationTracker?.renameUserAnchor(oldId, newId)
    for (const tracker of this._subagentTrackers.values()) {
      tracker.renameUserAnchor(oldId, newId)
    }
    for (const [key, record] of [...this._throughputMessages]) {
      if (record.userAnchor !== oldId) continue
      this._throughputMessages.delete(key)
      this._throughputMessages.set(key, { ...record, userAnchor: newId })
      changed = true
    }
    for (const [key, record] of [...this._throughputSubagents]) {
      if (record.userAnchor !== oldId) continue
      this._throughputSubagents.delete(key)
      this._throughputSubagents.set(key, { ...record, userAnchor: newId })
      changed = true
    }
    if (changed) this._persistThroughput()
  }

  private _bindRestoredThroughput(): void {
    const restore = this._pendingThroughputRestore
    this._pendingThroughputRestore = undefined
    if (restore === undefined) return

    const recordCounts = new Map<string, number>()
    for (const record of restore.messages) {
      const key = throughputRecordKey(
        record.scopeParentToolCallId,
        record.role,
        record.wireMessageId,
      )
      recordCounts.set(key, (recordCounts.get(key) ?? 0) + 1)
    }
    const lookup = new Map<string, AcpMessageMetrics>()
    for (const record of restore.messages) {
      const key = throughputRecordKey(
        record.scopeParentToolCallId,
        record.role,
        record.wireMessageId,
      )
      if (recordCounts.get(key) === 1) lookup.set(key, record.metrics)
    }
    const subagentLookup = new Map<string, AcpGenerationTotals>()
    for (const record of restore.subagents) {
      if (subagentLookup.has(record.parentToolCallId)) continue
      subagentLookup.set(record.parentToolCallId, {
        genMs: record.genMs,
        estimatedTokens: record.estimatedTokens,
      })
    }

    // Count how many current messages share each anchor; a duplicated anchor
    // inside one scope is ambiguous and stays unbound ("better no badge than
    // a speed on the wrong message").
    const messageCounts = new Map<string, number>()
    const countMessage = (
      scope: string | undefined,
      role: AcpMessageRole,
      wireId: string | undefined,
    ): void => {
      if (wireId === undefined) return
      const key = throughputRecordKey(scope, role, wireId)
      messageCounts.set(key, (messageCounts.get(key) ?? 0) + 1)
    }
    for (const message of this._messages) {
      if (message.role !== 'user') countMessage(undefined, message.role, message.wireMessageId)
    }
    const countCall = (call: AcpToolCall): void => {
      for (const child of call.children ?? []) {
        if (child.kind === 'message') {
          if (child.message.role !== 'user') {
            countMessage(call.id, child.message.role, child.message.wireMessageId)
          }
        } else {
          countCall(child.call)
        }
      }
    }
    for (const slot of this._timeline) {
      if (slot.kind === 'toolCall') countCall(slot.call)
    }
    for (const [parentId, children] of this._orphanChildren) {
      for (const child of children) {
        if (child.kind === 'message') {
          if (child.message.role !== 'user') {
            countMessage(parentId, child.message.role, child.message.wireMessageId)
          }
        } else {
          countCall(child.call)
        }
      }
    }

    const resolveMetrics = (
      scope: string | undefined,
      role: AcpMessageRole,
      wireId: string | undefined,
    ): AcpMessageMetrics | undefined => {
      if (wireId === undefined) return undefined
      const key = throughputRecordKey(scope, role, wireId)
      if (messageCounts.get(key) !== 1) return undefined
      return lookup.get(key)
    }

    let changed = false
    this._messages = this._messages.map((message) => {
      if (message.role === 'user' || message.metrics !== undefined) return message
      const metrics = resolveMetrics(undefined, message.role, message.wireMessageId)
      if (metrics === undefined) return message
      changed = true
      return { ...message, metrics }
    })
    const messagesById = new Map(this._messages.map((message) => [message.id, message]))
    this._timeline = this._timeline.map((slot) => {
      if (slot.kind !== 'message') return slot
      const next = messagesById.get(slot.message.id)
      return next !== undefined && next !== slot.message ? { ...slot, message: next } : slot
    })

    const updateCall = (call: AcpToolCall): AcpToolCall => {
      let callChanged = false
      const totals = subagentLookup.get(call.id)
      const throughput =
        totals !== undefined && call.throughput === undefined ? totals : call.throughput
      if (throughput !== call.throughput) callChanged = true
      let children = call.children
      if (children !== undefined) {
        let childrenChanged = false
        const nextChildren = children.map((child): AcpChildItem => {
          if (child.kind === 'toolCall') {
            const next = updateCall(child.call)
            if (next === child.call) return child
            childrenChanged = true
            return { kind: 'toolCall', id: child.id, call: next }
          }
          if (child.message.metrics !== undefined) return child
          const metrics = resolveMetrics(call.id, child.message.role, child.message.wireMessageId)
          if (metrics === undefined) return child
          childrenChanged = true
          return {
            kind: 'message',
            id: child.id,
            message: { ...child.message, metrics },
          }
        })
        if (childrenChanged) {
          children = nextChildren
          callChanged = true
        }
      }
      if (!callChanged) return call
      changed = true
      return {
        ...call,
        ...(throughput !== undefined ? { throughput } : {}),
        ...(children !== undefined ? { children } : {}),
      }
    }

    this._timeline = this._timeline.map((slot) => {
      if (slot.kind !== 'toolCall') return slot
      const next = updateCall(slot.call)
      return next === slot.call ? slot : { ...slot, call: next }
    })
    this._toolCalls = this._toolCalls.map(updateCall)
    for (const [parentId, children] of this._orphanChildren) {
      let innerChanged = false
      const next = children.map((child): AcpChildItem => {
        if (child.kind === 'toolCall') {
          const updated = updateCall(child.call)
          if (updated === child.call) return child
          innerChanged = true
          return { kind: 'toolCall', id: child.id, call: updated }
        }
        if (child.message.metrics !== undefined) return child
        const metrics = resolveMetrics(parentId, child.message.role, child.message.wireMessageId)
        if (metrics === undefined) return child
        innerChanged = true
        return { kind: 'message', id: child.id, message: { ...child.message, metrics } }
      })
      if (innerChanged) {
        changed = true
        this._orphanChildren.set(parentId, next)
      }
    }

    if (changed) {
      this.messages.set(this._messages, undefined)
      this.toolCalls.set(this._toolCalls, undefined)
      this.timeline.set(this._timeline, undefined)
    }
  }

  private _appendMessage(
    role: AcpMessageRole,
    text: string,
    leadingBlocks: readonly ContentBlock[] = [],
    messageId?: string,
    opts?: {
      autoRetry?: boolean
      selectionContexts?: readonly SelectionContext[]
    },
  ): void {
    // Materialize any pending streaming merge before appending, or the commit
    // below would splice the merge in at the tail and drop this message.
    this._materializePendingStreamingMerge(this._batchedTx())
    // A new user prompt (including a steering prompt sent mid-turn) starts a
    // fresh turn: settle the previous generation as a normal boundary.
    if (
      role === 'user' &&
      messageId !== undefined &&
      (this._generationTracker !== undefined || this._subagentTrackers.size > 0)
    ) {
      const partialBoundary = this._generationPartial
      this._generationPartial = false
      for (const closed of this._closePriorStreaming()) {
        this._upsertMessageInTimeline(closed)
      }
      this._settleGenerationSegment(partialBoundary)
      this._settleAllSubagentSegments(partialBoundary)
    }
    const id = `m${++this._msgCounter}`
    // Image (or other) blocks lead, then the text block. Skip an empty text
    // block so an image-only message doesn't carry a blank paragraph. Leading
    // blocks are capped here rather than upstream: they are user attachments,
    // which arrive at whatever size the prompt UI allowed.
    const cappedLeading = capUserPromptBlocks(leadingBlocks)
    const textBlocks: readonly ContentBlock[] = text.length > 0 ? [{ type: 'text', text }] : []
    const blocks: readonly ContentBlock[] = [...cappedLeading, ...textBlocks]
    const message: AcpMessage = {
      id,
      role,
      blocks,
      text,
      streaming: false,
      ...(messageId !== undefined ? { messageId } : {}),
      ...(opts?.selectionContexts !== undefined && opts.selectionContexts.length > 0
        ? { selectionContexts: opts.selectionContexts.map((context) => ({ ...context })) }
        : {}),
      ...(opts?.autoRetry === true ? { autoRetry: true as const } : {}),
    }
    this._messages = [...this._messages, message]
    if (role === 'user' && messageId !== undefined) this._currentUserAnchor = messageId
    this._upsertMessageInTimeline(message)
    // Charge the new message against the resident budget. Inbound updates go
    // through `applyUpdate`, which charges as it ingests; a locally appended
    // message never passes that path, so without this a user attaching images
    // every turn grew the heap with nothing watching it — and the trim loop,
    // which only ever releases what it measured, could not have reclaimed it
    // either. Trim before the commit below so any release rides the same
    // transaction (`_releaseResidentDownTo` writes to it without committing).
    this._residentBytes += withViewModelOverhead(messageHeavyBytes(message))
    this._lastIngestAt = Date.now()
    this._trimLiveResidentContent()
    this._residentBudget.reconcile(`session ${this.id}`)
    // Atomic + synchronous: write both observables on the batched tx then commit
    // immediately. Folding in any chunk tx already pending keeps messages and
    // timeline from being observed in a torn intermediate state (e.g. a
    // mid-stream `[error]` sentinel landing between two chunks).
    const tx = this._batchedTx()
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  /**
   * Absorb the agents' synthetic compaction tool call into the native
   * compaction slot. Claude keeps `_universe/compaction` as the lifecycle
   * source and only contributes the token facts carried by its boundary
   * `rawOutput`; codex has no extension notification, so its tool-call
   * lifecycle drives the native card directly.
   *
   * Returns true when the update belonged to a compaction call and must not
   * reach the generic tool-call path. A claude call is absorbed only when a
   * native slot exists to receive it — a terminal-only report (no `compacting`
   * frame), a read-only preview, or a lost extension notification must keep
   * the legacy card rather than vanish from the timeline.
   *
   * Identification uses protocol markers where they exist. The bundled codex
   * fork sends no marker to plain ACP clients, so its hardcoded title/kind
   * pair is the fallback; a user tool would have to reuse the exact
   * `Compact conversation` title *and* the `think` kind to collide.
   */
  private _absorbCompactionToolCall(
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
  ): boolean {
    // A preview never runs compaction; leave its replayed legacy card alone.
    if (this.readOnly) return false
    // A compaction inside a sub-agent timeline belongs to that card, not to a
    // new top-level status slot.
    if (readParentToolCallId(update) !== undefined) return false
    const claude = isClaudeCompactionToolCall(update)
    const codex =
      !claude &&
      (readContextCompaction(update) ||
        this._codexCompactionToolCallIds.has(update.toolCallId) ||
        this._isCodexCompactionToolCall(update))
    if (claude) {
      const known = this._claudeCompactionToolCallIds.has(update.toolCallId)
      if (!known && this._compactionMergeTargetIndex() === -1) return false
      this._claudeCompactionToolCallIds.add(update.toolCallId)
      const result = readCompactionResult(update)
      if (result !== undefined) this._mergeCompactionResult(result)
      this._noteAgentOutput()
      return true
    }
    if (!codex) return false
    this._codexCompactionToolCallIds.add(update.toolCallId)
    const status = update.status
    if (status === 'pending' || status === 'in_progress') {
      this.applyCompaction(update.toolCallId, 'running')
    } else if (status === 'completed') {
      this.applyCompaction(update.toolCallId, 'success', undefined, update.toolCallId)
    } else if (status === 'failed') {
      this.applyCompaction(update.toolCallId, 'failed')
    }
    this._noteAgentOutput()
    return true
  }

  /**
   * The bundled codex fork reports compaction as a legacy tool call with no
   * `_meta` marker for non-AIR clients. The title is a fork constant and the
   * kind is always `think`; both are required so an ordinary tool cannot be
   * swallowed by its title alone.
   */
  private _isCodexCompactionToolCall(
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
  ): boolean {
    return update.title === 'Compact conversation' && update.kind === 'think'
  }

  /** Whether a tool-call update belongs to the native compaction flow (mirrors
   *  {@link _absorbCompactionToolCall}'s recognition so replay degradation never
   *  slims or drops a compaction card that will be absorbed). An unabsorbed
   *  legacy compaction card stays an ordinary tool card and follows its tier. */
  private _isCompactionToolCallUpdate(
    update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>,
    parentId: string | undefined,
  ): boolean {
    if (this.readOnly) return false
    if (parentId !== undefined) return false
    if (isClaudeCompactionToolCall(update)) {
      return (
        this._claudeCompactionToolCallIds.has(update.toolCallId) ||
        this._compactionMergeTargetIndex() !== -1
      )
    }
    return (
      readContextCompaction(update) ||
      this._codexCompactionToolCallIds.has(update.toolCallId) ||
      this._isCodexCompactionToolCall(update)
    )
  }

  private _findToolCallForReplayClassification(
    id: string,
    parentId: string | undefined,
  ): AcpToolCall | undefined {
    const slot = this._timeline.find((it) => it.kind === 'toolCall' && it.id === id)
    if (slot?.kind === 'toolCall') return slot.call
    const effectiveParent =
      parentId !== undefined && parentId !== id ? parentId : this._toolCallParent.get(id)
    if (effectiveParent === undefined) return undefined
    const child = this._childrenOf(effectiveParent).find(
      (c) => c.kind === 'toolCall' && c.id === id,
    )
    return child?.kind === 'toolCall' ? child.call : undefined
  }

  /** Whether a replayed update is onlyMessage-visible core content that must keep
   *  loading after the replay ingestion budget has gone into degraded mode. */
  private _isReplayCoreUpdate(update: SessionUpdate, parentId: string | undefined): boolean {
    switch (update.sessionUpdate) {
      case 'agent_thought_chunk':
        return false
      case 'tool_call':
      case 'tool_call_update': {
        if (this._isCompactionToolCallUpdate(update, parentId)) return true
        const existing = this._findToolCallForReplayClassification(update.toolCallId, parentId)
        const orphanChildren = this._orphanChildren.get(update.toolCallId)
        const children =
          existing?.children !== undefined && existing.children.length > 0
            ? existing.children
            : orphanChildren !== undefined && orphanChildren.length > 0
              ? orphanChildren
              : undefined
        const requiresUserDecision =
          existing?.requiresUserDecision === true ||
          this._userDecisionToolCallIds.has(update.toolCallId) ||
          isAskUserQuestionToolCall(update)
        return isAlwaysKeptToolCall({
          kind: update.kind ?? existing?.kind,
          subagent: readSubagent(update) || existing?.subagent === true,
          ...(children !== undefined ? { children } : {}),
          ...(requiresUserDecision ? { requiresUserDecision: true } : {}),
        })
      }
      default:
        return true
    }
  }

  /** Apply a degraded-replay slim tool card and adjust `_residentBytes` by the
   *  actual heavy delta (the original update cost is not charged on this path). */
  private _applyReplaySlimToolCallUpsert(
    card: AcpToolCall,
    effectiveParent: string | undefined,
  ): void {
    // Flush pending streaming merges before taking the snapshot: their bytes
    // were already charged on arrival, so materialising them first keeps the
    // local delta from double-counting them.
    if (this._pendingStreamingMerge !== undefined || this._pendingChildMerge !== undefined) {
      const tx = this._batchedTx()
      this._materializePendingStreamingMerge(tx)
      this._materializePendingChildMerge(tx)
    }
    const before = this._toolCallHeavyForUpsert(card.id, effectiveParent)
    this._upsertToolCall(card, effectiveParent)
    const after = this._toolCallHeavyForUpsert(card.id, effectiveParent)
    const delta = withViewModelOverhead(after - before)
    if (delta !== 0) this._residentBytes = Math.max(0, this._residentBytes + delta)
  }

  private _toolCallHeavyForUpsert(id: string, effectiveParent: string | undefined): number {
    if (effectiveParent !== undefined) {
      const child = this._childrenOf(effectiveParent).find(
        (c) => c.kind === 'toolCall' && c.id === id,
      )
      return child?.kind === 'toolCall' ? toolCallHeavyBytes(child.call) : 0
    }
    let bytes = 0
    const slot = this._timeline.find((it) => it.kind === 'toolCall' && it.id === id)
    if (slot?.kind === 'toolCall') bytes += toolCallHeavyBytes(slot.call)
    const orphans = this._orphanChildren.get(id)
    if (orphans !== undefined) bytes += this._childrenHeavyBytes(orphans)
    return bytes
  }

  /**
   * Index of the native slot that may receive token facts: a running slot
   * (boundary before settle), or — only during the post-success window — the
   * most recent settled slot (boundary after settle). Returns -1 when no slot
   * belongs to the current call, which keeps callers from writing to an old
   * compaction card.
   */
  private _compactionMergeTargetIndex(): number {
    for (let i = this._timeline.length - 1; i >= 0; i--) {
      const item = this._timeline[i]
      if (item?.kind === 'compaction' && item.compaction.phase === 'running') return i
    }
    if (!this._awaitingCompactionTokens) return -1
    for (let i = this._timeline.length - 1; i >= 0; i--) {
      if (this._timeline[i]?.kind === 'compaction') return i
    }
    return -1
  }

  /**
   * Merge token facts from a compaction tool call into its native slot. The
   * claude fork reports them on `compact_boundary`, which can arrive before or
   * after `compact_result`'s extension notification settles the card; both
   * orders are handled by {@link _compactionMergeTargetIndex}.
   */
  private _mergeCompactionResult(result: AcpCompactionResult): void {
    const idx = this._compactionMergeTargetIndex()
    if (idx === -1) return
    const item = this._timeline[idx]
    if (item?.kind !== 'compaction') return
    const { preTokens, postTokens } = result
    if (preTokens === undefined && postTokens === undefined) return
    const compaction: AcpCompaction = {
      ...item.compaction,
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    }
    this._awaitingCompactionTokens = false
    this._timeline = this._timeline.map((it, i) =>
      i === idx ? { kind: 'compaction', id: item.id, compaction } : it,
    )
    const tx = this._batchedTx()
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  /**
   * Surface a context-compaction lifecycle event on the timeline. The `running`
   * slot is appended when compaction starts; the terminal `success`/`failed`
   * event replaces it in place via the stable `id`, so a single compaction shows
   * as one card that settles rather than two stacked entries. Read-only preview
   * sessions ignore these (they never run turns).
   *
   * Orphan merging: when the agent dies mid-compaction the `running` slot's
   * settle notification is lost with the connection, and the compaction the
   * agent restarts after recovery reports under a fresh `id`. Without merging
   * that stacks a second card next to the stuck one — from the user's seat it
   * looks like two compactions. So a new event whose `id` has no slot silently
   * replaces the leftover `running` slot in place (resetting the stopwatch for
   * a start; reusing the orphan's `startedAt` for a terminal phase).
   *
   * While replay suppression is armed (the side task's forked parent-session
   * baseline), these events are dropped — matching {@link applyUpdate}.
   */
  applyCompaction(
    id: string,
    phase: AcpCompactionPhase,
    reason?: string,
    forkAnchor?: string,
  ): void {
    if (this.readOnly) return
    // Proof of life for the stall watchdog: compaction lifecycle travels via
    // ext-notifications, which never touch `lastActivityAt` otherwise. The
    // terminal-phase bump matters most — without it, the silence after a long
    // compaction would be measured from BEFORE the compaction started and
    // stall the turn the moment the card settles.
    this._lastActivityAt = Date.now()
    // Deliberately after the bump: a replayed notification is still proof of
    // life (the idle reaper reads `lastActivityAt` regardless of status).
    if (this._suppressReplayToTimeline) return
    const slotId = `compaction:${id}`
    const idx = this._timeline.findIndex((it) => it.kind === 'compaction' && it.id === slotId)
    const orphanIdx = this._timeline.findIndex(
      (it) => it.kind === 'compaction' && it.compaction.phase === 'running' && it.id !== slotId,
    )
    const targetIdx = idx !== -1 ? idx : orphanIdx
    const prev = targetIdx === -1 ? undefined : this._timeline[targetIdx]
    // A repeated success for an already-settled card (claude's late
    // compact_boundary may deliver the anchor after the status result): merge
    // the late anchor in place without resetting the settled timing or
    // recording the duration sample twice.
    if (
      idx !== -1 &&
      prev?.kind === 'compaction' &&
      prev.compaction.phase === 'success' &&
      phase === 'success'
    ) {
      const lateForkAnchor = forkAnchor ?? prev.compaction.forkAnchor
      if (lateForkAnchor === prev.compaction.forkAnchor) return
      const compaction: AcpCompaction = {
        ...prev.compaction,
        ...(lateForkAnchor !== undefined ? { forkAnchor: lateForkAnchor } : {}),
      }
      this._timeline = this._timeline.map((it, i) =>
        i === idx ? { kind: 'compaction', id: prev.id, compaction } : it,
      )
      const tx = this._batchedTx()
      this.timeline.set(this._timeline, tx)
      this._commitBatchedTx()
      return
    }
    const prevStartedAt = prev?.kind === 'compaction' ? prev.compaction.startedAt : undefined
    const prevExpected =
      prev?.kind === 'compaction' ? prev.compaction.expectedDurationMs : undefined
    const prevModelId = prev?.kind === 'compaction' ? prev.compaction.modelId : undefined
    const prevPreTokens = prev?.kind === 'compaction' ? prev.compaction.preTokens : undefined
    const prevPostTokens = prev?.kind === 'compaction' ? prev.compaction.postTokens : undefined
    const prevForkAnchor = prev?.kind === 'compaction' ? prev.compaction.forkAnchor : undefined
    const effectiveForkAnchor =
      phase === 'success'
        ? (forkAnchor ?? prevForkAnchor)
        : phase === 'running'
          ? forkAnchor
          : undefined
    // The SDK compaction has no true progress; the card shows a live stopwatch
    // from `startedAt`. Stamp it when `running` begins, then settle a fixed
    // `durationMs` at the terminal phase so the elapsed time freezes. A start
    // that merges an orphan still resets the stopwatch: the card times the
    // retried compaction, not the interrupted attempt.
    const startedAt = phase === 'running' ? Date.now() : prevStartedAt
    const durationMs =
      phase !== 'running' && startedAt !== undefined
        ? Math.max(0, Date.now() - startedAt)
        : undefined
    // Compaction duration tracks the model (a 1M-lane run summarizes ~5x the
    // tokens of a bare one), so the model is captured once when the run starts
    // and reused at settle: a switch mid-compaction must not re-attribute work
    // that already began, and the estimate and the recorded sample have to come
    // from the same bucket. A run with no captured model — a terminal event with
    // no slot to inherit from, or a start that happened before the model was
    // known — falls back to the current one, so its sample still lands on a real
    // model rather than the unknown bucket.
    const currentModel = sessionModelId(this._configOptions.configOptions.get())
    const modelId = phase === 'running' ? currentModel : (prevModelId ?? currentModel)
    // Seed the estimate from observed history when starting; record the real
    // duration back on success so subsequent compactions estimate more sharply.
    const expectedDurationMs =
      phase === 'running'
        ? this._compactionStats?.getExpectedDurationMs(this.agentId, modelId)
        : prevExpected
    if (phase === 'success' && durationMs !== undefined) {
      this._compactionStats?.record(this.agentId, durationMs, modelId)
    }
    const compaction: AcpCompaction = {
      phase,
      ...(modelId !== undefined ? { modelId } : {}),
      ...(reason != null ? { reason } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(expectedDurationMs !== undefined ? { expectedDurationMs } : {}),
      // Token facts ride the tool call's boundary report, which can land before
      // or after this settle. Carry them into the terminal slot; a new
      // `running` start is a new run (even when it merges an orphan) and must
      // not inherit the previous run's counts.
      ...(phase !== 'running' && prevPreTokens !== undefined ? { preTokens: prevPreTokens } : {}),
      ...(phase !== 'running' && prevPostTokens !== undefined
        ? { postTokens: prevPostTokens }
        : {}),
      ...(effectiveForkAnchor !== undefined ? { forkAnchor: effectiveForkAnchor } : {}),
    }
    // Open the window that lets the later `compact_boundary` report merge its
    // token facts into this just-settled card; a new run or a failed settle
    // closes it (a running start may also be retried in place).
    this._awaitingCompactionTokens =
      phase === 'success' &&
      (compaction.preTokens === undefined || compaction.postTokens === undefined)
    const slot: TimelineItem = { kind: 'compaction', id: slotId, compaction }
    if (targetIdx === -1) {
      this._timeline = [...this._timeline, slot]
    } else {
      this._timeline = this._timeline.map((it, i) => {
        if (i === targetIdx) return slot
        // Defensive: at most one running slot is ever expected, but never leave
        // another stuck-running orphan behind the merged one.
        if (it.kind === 'compaction' && it.compaction.phase === 'running') {
          return {
            kind: 'compaction',
            id: it.id,
            compaction: settleRunning(it.compaction, 'superseded'),
          }
        }
        return it
      })
    }
    const tx = this._batchedTx()
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  /**
   * Settle any compaction slot still stuck in `running` as `failed`. A running
   * slot whose settle notification was lost (agent died mid-compaction and the
   * turn ended without a restart) would otherwise spin forever. Called only on
   * terminal turn/recovery paths — NOT on connection loss, where the
   * hot-reconnect flow expects a restarted compaction's `start` to silently
   * merge the orphan instead (see {@link applyCompaction}).
   */
  private _settleOrphanCompactions(reason: string): void {
    if (this.readOnly) return
    if (
      !this._timeline.some((it) => it.kind === 'compaction' && it.compaction.phase === 'running')
    ) {
      return
    }
    this._timeline = this._timeline.map((it) =>
      it.kind === 'compaction' && it.compaction.phase === 'running'
        ? { kind: 'compaction', id: it.id, compaction: settleRunning(it.compaction, reason) }
        : it,
    )
    const tx = this._batchedTx()
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  /**
   * Arm the orphan-tool-call sweep after a grace window.
   *
   * Deliberately NOT synchronous, unlike {@link _settleOrphanCompactions}. Two
   * reasons, both observed on the wire:
   *
   * 1. `_universe/background_activity` with `autonomousTurn:false` can arrive
   *    AFTER the `session/prompt` response. Since an active autonomous turn is a
   *    hard skip condition below, sweeping synchronously would read the stale
   *    `true` and never settle anything on exactly the timeline this fixes.
   * 2. The fork degrades a last background task's terminal `tool_call_update` to
   *    post-turn delivery (see its `Turn.deferredSettle` notes). A late but
   *    legitimate update lands inside the window, settles its card normally, and
   *    the sweep then finds nothing to do — no false positives.
   *
   * Re-arming resets the window; only one timer is ever outstanding.
   */
  private _scheduleOrphanToolCallSweep(reason: string, attempt = 0): void {
    if (this.readOnly) return
    if (this._orphanSweepTimer !== undefined) clearTimeout(this._orphanSweepTimer)
    this._orphanSweepTimer = setTimeout(() => {
      this._orphanSweepTimer = undefined
      if (this._settleOrphanToolCalls(reason) !== 'wait') return
      // Out-of-band work outlived the window. Nothing else re-arms this sweep
      // (unlike the in-flight/replay skips, which end in a fresh turn or in
      // `endHistoryReplay`), so keep checking back — bounded, because a card
      // held by work that never reports is exactly what this sweep is for.
      if (attempt + 1 < ORPHAN_TOOL_CALL_SWEEP_MAX_ATTEMPTS) {
        this._scheduleOrphanToolCallSweep(reason, attempt + 1)
      }
    }, ORPHAN_TOOL_CALL_SWEEP_GRACE_MS)
  }

  private _cancelOrphanToolCallSweep(): void {
    if (this._orphanSweepTimer === undefined) return
    clearTimeout(this._orphanSweepTimer)
    this._orphanSweepTimer = undefined
  }

  /**
   * Settle tool cards the agent never finished as `cancelled`.
   *
   * A card leaves `pending`/`in_progress` only via a terminal `tool_call_update`.
   * When the agent surfaces a `tool_call` and then ends the turn without ever
   * settling it (observed: a `Write` announced, then `stopReason:"end_turn"`, no
   * further update for that id — ever), the card spins and its stopwatch ticks
   * forever, so the user waits on work that already stopped.
   *
   * Every skip below marks a case where a pending card is legitimate and a
   * terminal update is still expected; only when all of them are clear can a
   * still-pending card be called orphaned. Notably NOT called on connection loss:
   * the reconnect owns those cards and the agent replays their results.
   *
   * Returns `'wait'` when out-of-band work is still running — the only skip the
   * caller retries, because nothing else will re-arm the sweep for it.
   */
  private _settleOrphanToolCalls(reason: string): 'done' | 'skipped' | 'wait' {
    if (this.readOnly) return 'skipped'
    // Concurrent steering means several prompts share one card list with no
    // per-turn attribution, so one turn's orphan is indistinguishable from
    // another's live card. Also covers "the user sent a new prompt during the
    // grace window", which correctly voids this sweep.
    if (this._inFlight.size > 0) return 'skipped'
    if (this._reconnecting) return 'skipped'
    // Replay builds cards as pending first and settles them moments later.
    if (this.isReplayingHistory.get()) return 'skipped'
    // A card waiting on the user's permission/elicitation answer is meant to be
    // pending, and the fork settles it once the answer lands.
    if (this.pendingPermission.get() !== undefined) return 'skipped'
    if (this.pendingElicitation.get() !== undefined) return 'skipped'
    // Work continues past the prompt RPC; its terminal updates are still coming.
    if (this.backgroundTaskCount.get() > 0 || this._autonomousTurnActive) return 'wait'

    const orphans = this._timeline.flatMap((it) =>
      it.kind === 'toolCall' ? collectUnsettledToolCalls(it.call) : [],
    )
    if (orphans.length === 0) return 'done'

    const notice = orphanToolCallNotice()
    this._timeline = this._timeline.map((it) =>
      it.kind === 'toolCall' && hasUnsettledToolCall(it.call)
        ? { kind: 'toolCall', id: it.id, call: settleOrphanToolCall(it.call, notice) }
        : it,
    )
    this._toolCalls = this._toolCalls.map((call) =>
      hasUnsettledToolCall(call) ? settleOrphanToolCall(call, notice) : call,
    )
    const tx = this._batchedTx()
    this.toolCalls.set(this._toolCalls, tx)
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()

    for (const call of orphans) {
      const elapsedMs = call.startedAt !== undefined ? Date.now() - call.startedAt : undefined
      console.warn(
        `[acp-tool] orphaned tool call settled: title=${call.title} kind=${call.kind} ` +
          `elapsedMs=${elapsedMs ?? 'unknown'} reason=${reason} session=${this.id}`,
      )
      // publicLog, not publicLogError: a result that never arrived is not a tool
      // failure and must not pollute the `acp.tool_call_failed` error metric.
      this._telemetry.publicLog('acp.tool_call_orphaned', {
        sessionId: this.id,
        agentId: this.agentId,
        kind: call.kind,
        reason,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      })
    }
    return 'done'
  }

  /**
   * Surface a wedged-session resurrection lifecycle event on the timeline. The
   * `running` slot is appended when the adapter starts the resume; the terminal
   * `success`/`failed` event replaces it in place via the stable `id`, so a
   * single resurrection shows as one card that settles. Unlike compaction there
   * is no progress estimate — a resume is spawn-plus-load, typically seconds —
   * so the card only renders a live stopwatch. Read-only preview sessions ignore
   * these (they never run turns).
   */
  applyResurrection(
    id: string,
    phase: AcpResurrectionPhase,
    opts: { replayCount?: number; reason?: string } = {},
  ): void {
    if (this.readOnly) return
    const slotId = `resurrection:${id}`
    const idx = this._timeline.findIndex((it) => it.kind === 'resurrection' && it.id === slotId)
    const prev = idx === -1 ? undefined : this._timeline[idx]
    const prevStartedAt = prev?.kind === 'resurrection' ? prev.resurrection.startedAt : undefined
    const startedAt = phase === 'running' ? Date.now() : prevStartedAt
    const durationMs =
      phase !== 'running' && startedAt !== undefined
        ? Math.max(0, Date.now() - startedAt)
        : undefined
    const resurrection: AcpResurrection = {
      phase,
      ...(opts.replayCount !== undefined ? { replayCount: opts.replayCount } : {}),
      ...(opts.reason != null ? { reason: opts.reason } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    }
    const slot: TimelineItem = { kind: 'resurrection', id: slotId, resurrection }
    if (idx === -1) {
      this._timeline = [...this._timeline, slot]
    } else {
      this._timeline = [...this._timeline.slice(0, idx), slot, ...this._timeline.slice(idx + 1)]
    }
    const tx = this._batchedTx()
    this.timeline.set(this._timeline, tx)
    this._commitBatchedTx()
  }

  private _upsertToolCall(call: AcpToolCall, parentId?: string): void {
    const base: AcpToolCall =
      call.requiresUserDecision !== true && this._userDecisionToolCallIds.has(call.id)
        ? { ...call, requiresUserDecision: true }
        : call
    if (parentId != null) {
      this._upsertChildOfParent(parentId, { kind: 'toolCall', id: base.id, call: base })
      return
    }
    const existing = this._toolCalls.find((t) => t.id === base.id)
    const next: AcpToolCall =
      base.throughput === undefined && existing?.throughput !== undefined
        ? { ...base, throughput: existing.throughput }
        : base
    const idx = this._toolCalls.findIndex((t) => t.id === next.id)
    if (idx === -1) {
      this._toolCalls = [...this._toolCalls, next]
    } else {
      this._toolCalls = [...this._toolCalls.slice(0, idx), next, ...this._toolCalls.slice(idx + 1)]
    }
    this._upsertToolCallInTimeline(next)
    const tx = this._batchedTx()
    this.toolCalls.set(this._toolCalls, tx)
    this.timeline.set(this._timeline, tx)
  }

  // -- sub-agent (child) routing ------------------------------------------

  /**
   * Resolve a tool call's parent, remembering it on first sighting. Updates that
   * carry `parentToolUseId` set the mapping; ones that drop it (e.g. the
   * PostToolUse hook's `tool_call_update`) fall back to the remembered parent so
   * they re-attach to the parent card instead of becoming an orphan top-level
   * slot stuck at "pending".
   */
  private _resolveParent(toolCallId: string, parentId: string | undefined): string | undefined {
    if (parentId === toolCallId) {
      console.debug(`[acp-tool] 忽略工具自引用父关系: toolCallId=${toolCallId}`)
    }
    // 自引用心跳不代表层级；回退已记住的真实父节点，避免嵌套工具脱层。
    if (parentId != null && parentId !== toolCallId) {
      // Bounded FIFO (Map keeps insertion order). There is no reliable "this
      // link is done with" signal — a late PostToolUse update can arrive long
      // after its card settled — so the map is capped rather than pruned. An
      // evicted link at worst makes one very old late update render as a
      // top-level card instead of a child; it never grows without bound.
      if (this._toolCallParent.size >= MAX_TOOL_CALL_PARENT_ENTRIES) {
        const oldest = this._toolCallParent.keys().next().value
        if (oldest !== undefined) this._toolCallParent.delete(oldest)
      }
      this._toolCallParent.set(toolCallId, parentId)
      return parentId
    }
    return this._toolCallParent.get(toolCallId)
  }

  /** Append a streaming sub-agent message chunk under its parent tool call. */
  private _appendChildChunk(
    role: AcpMessageRole,
    block: ContentBlock,
    parentId: string,
    wireMessageId?: string,
  ): void {
    const pending = this._pendingChildMerge
    if (pending !== undefined && pending.parentId !== parentId) {
      // A pending run implies a batch is already open (the commit that ended the
      // previous one materializes this), so that batch's deadline is fixed and this
      // length is inert — passed so the intent survives a change to that invariant.
      // Another parent's chunks can never merge into this run, so publishing it
      // ends it: drop `live` in the same rebuild rather than sweeping it later.
      this._materializePendingChildMerge(this._batchedTx(pending.acc.textChars()), { seal: true })
    }
    const active = this._pendingChildMerge
    if (active !== undefined) {
      if (
        active.base.kind === 'message' &&
        active.base.message.role === role &&
        active.base.message.wireMessageId === wireMessageId
      ) {
        // Same-parent merge reuses the in-place accumulator; cap-triggered and
        // non-text pushes publish immediately (same cadence as before).
        const tx = this._batchedTx(active.acc.textChars())
        const capped = active.acc.push(block)
        if (capped || block.type !== 'text') this._materializePendingChildMerge(tx)
        this.timeline.set(this._timeline, tx)
        if (role !== 'user') {
          this._recordSubagentGenerationChunk(parentId, role, block, active.base.message.id)
        }
        return
      }
      // Role/anchor switch mid-run: flush the pending run, then open a fresh message.
      this._materializePendingChildMerge(this._batchedTx(active.acc.textChars()), { seal: true })
    }
    const children = this._childrenOf(parentId)
    const last = children[children.length - 1]
    if (
      last &&
      last.kind === 'message' &&
      last.message.role === role &&
      last.message.wireMessageId === wireMessageId
    ) {
      // Merge into the trailing child message. No streaming-flag bookkeeping:
      // an interleaved child tool call makes `last` a toolCall, which naturally
      // breaks the merge and opens a fresh message — same for a role switch.
      //
      // Load-bearing: nothing has opened a batch since the last commit materialized
      // the previous run, so THIS call fixes the deadline. The trailing message's
      // length is what `_batchDelayMs` sizes the batch against — the same role
      // `last.text.length` plays for the top-level path.
      const tx = this._batchedTx(last.message.text.length)
      const acc = new StreamingBlocksAccumulator(last.message.blocks)
      this._pendingChildMerge = { parentId, base: last, acc }
      const capped = acc.push(block)
      if (capped || block.type !== 'text') this._materializePendingChildMerge(tx)
      this.timeline.set(this._timeline, tx)
      if (role !== 'user') {
        this._recordSubagentGenerationChunk(parentId, role, block, last.message.id)
      }
      return
    }
    if (isBlankContentBlock(block)) return
    const id = `m${++this._msgCounter}`
    const blocks: readonly ContentBlock[] = [capContentBlock(block)]
    // Child messages never show a streaming caret (folded by default), so they stay
    // out of `_streamingIds` and the top-level seal/flush machinery. `live` is the
    // separate flag that tells the renderer this one is still growing.
    const message: AcpMessage = {
      id,
      role,
      blocks,
      text: blocksToText(blocks),
      streaming: false,
      live: true,
      ...(wireMessageId !== undefined ? { wireMessageId } : {}),
    }
    // Reaching here ends whatever run the trailing message had: a same-role chunk
    // would have merged above, and a role switch across a *batch* boundary arrives
    // with `_pendingChildMerge` already materialized — so the seal rides this
    // rebuild rather than a separate sweep.
    this._setChildren(parentId, [...sealLiveChildren(children), { kind: 'message', id, message }])
    this.timeline.set(this._timeline, this._batchedTx())
    if (role !== 'user') {
      this._recordSubagentGenerationChunk(parentId, role, block, id)
    }
  }

  /**
   * Materialize the pending sub-agent child merge into its parent's children.
   * Publishes on `tx`; the parent slot is located by the pending `base`'s
   * identity, so a children rebuild that already replaced it (e.g. a trim)
   * wins and the pending delta is dropped.
   */
  private _materializePendingChildMerge(tx: TransactionImpl, opts?: { seal?: boolean }): void {
    const pending = this._pendingChildMerge
    if (pending === undefined) return
    this._pendingChildMerge = undefined
    const base = pending.base
    if (base.kind !== 'message') return
    const { blocks, text } = pending.acc.flatten()
    bumpHeapFlow('childchunks', text.length)
    // `live: true` unconditionally, not carried over from the base: reaching here means
    // this message just took more text, so it is growing by definition. Re-asserting it
    // is what makes a seal recoverable — a chunk that lands after the parent card
    // settled must not leave the message on the static render path, which re-parses the
    // whole message every batch and is the exact cost `live` exists to avoid. Callers
    // that are ending the run pass `seal` and win over this.
    const merged: AcpMessage = { ...base.message, blocks, text, live: true }
    const message = opts?.seal === true ? sealLiveMessage(merged) : merged
    const child: AcpChildItem = { kind: 'message', id: message.id, message }
    const children = this._childrenOf(pending.parentId)
    const idx = children.findIndex((c) => c === base)
    if (idx === -1) return
    const next = [...children.slice(0, idx), child, ...children.slice(idx + 1)]
    this._setChildren(pending.parentId, next)
    this.timeline.set(this._timeline, tx)
  }

  /**
   * Drop {@link AcpMessage.live} from every child run on the timeline and in the
   * orphan stash. Called where a turn ends: a child run has no end-of-life signal
   * of its own (the chunks simply stop arriving, with no counterpart to the
   * top-level `streaming` flag clearing), so without this the turn's last
   * sub-agent card would keep the streaming render path — and stay uncoloured —
   * for the life of the session.
   */
  private _sealLiveChildMessages(): void {
    let changed = false
    this._timeline = this._timeline.map((slot) => {
      if (slot.kind !== 'toolCall') return slot
      const children = slot.call.children
      if (children === undefined) return slot
      const sealed = sealLiveChildren(children)
      if (sealed === children) return slot
      changed = true
      return { ...slot, call: { ...slot.call, children: sealed } }
    })
    for (const [parentId, children] of this._orphanChildren) {
      const sealed = sealLiveChildren(children)
      if (sealed === children) continue
      this._orphanChildren.set(parentId, sealed)
      changed = true
    }
    if (changed) this.timeline.set(this._timeline, this._batchedTx())
  }

  /** Upsert one child slot (message / toolCall) into its parent's children. */
  private _upsertChildOfParent(parentId: string, child: AcpChildItem): void {
    const tx = this._batchedTx()
    // A pending child merge holds the parent's trailing message out of the
    // timeline — publish it first, or the upsert would rebuild children from
    // the stale array and drop the pending chunks.
    if (this._pendingChildMerge !== undefined && this._pendingChildMerge.parentId === parentId) {
      this._materializePendingChildMerge(tx)
    }
    const children = this._childrenOf(parentId)
    const idx = children.findIndex((c) => c.kind === child.kind && c.id === child.id)
    const appended = idx === -1
    let effectiveChild = child
    if (child.kind === 'toolCall' && !appended) {
      const existing = children[idx]
      if (
        existing?.kind === 'toolCall' &&
        child.call.throughput === undefined &&
        existing.call.throughput !== undefined
      ) {
        effectiveChild = {
          kind: 'toolCall',
          id: child.id,
          call: { ...child.call, throughput: existing.call.throughput },
        }
      }
    }
    const next = appended
      ? [...children, effectiveChild]
      : [...children.slice(0, idx), effectiveChild, ...children.slice(idx + 1)]
    // Appending a child tool call ends the trailing message's run: a chunk merges
    // only into a message that is last, and it no longer is. An in-place update to
    // an earlier child leaves the trailing message last, so it stays live.
    this._setChildren(parentId, appended ? sealLiveChildren(next) : next)
    this.timeline.set(this._timeline, tx)
  }

  private _childrenOf(parentId: string): readonly AcpChildItem[] {
    const slot = this._timeline.find((it) => it.kind === 'toolCall' && it.id === parentId)
    if (slot && slot.kind === 'toolCall') return slot.call.children ?? []
    return this._orphanChildren.get(parentId) ?? []
  }

  private _findChildToolCall(parentId: string, id: string): AcpToolCall | undefined {
    const child = this._childrenOf(parentId).find((c) => c.kind === 'toolCall' && c.id === id)
    return child && child.kind === 'toolCall' ? child.call : undefined
  }

  /** Write a parent's children back to its timeline slot, or stash as orphan. */
  private _setChildren(parentId: string, children: readonly AcpChildItem[]): void {
    const idx = this._timeline.findIndex((it) => it.kind === 'toolCall' && it.id === parentId)
    if (idx === -1) {
      // delete-then-set so a parent that keeps receiving children keeps its place at
      // the young end, and the cap below evicts genuinely stale stashes.
      this._orphanChildren.delete(parentId)
      this._orphanChildren.set(parentId, children)
      while (this._orphanChildren.size > MAX_ORPHAN_PARENT_ENTRIES) {
        const oldest = this._orphanChildren.keys().next()
        if (oldest.done) break
        const evicted = this._orphanChildren.get(oldest.value)
        this._orphanChildren.delete(oldest.value)
        // Evicted content is real released memory, so it must come off the tally
        // through the same function that put it on — otherwise the books stay high
        // and the shared budget takes the difference out of other sessions.
        if (evicted) {
          const freed = withViewModelOverhead(this._childrenHeavyBytes(evicted))
          this._residentBytes = Math.max(0, this._residentBytes - freed)
        }
      }
      return
    }
    const slot = this._timeline[idx]
    if (slot === undefined || slot.kind !== 'toolCall') return
    const call: AcpToolCall = { ...slot.call, children }
    this._timeline = [
      ...this._timeline.slice(0, idx),
      { kind: 'toolCall', id: call.id, call },
      ...this._timeline.slice(idx + 1),
    ]
  }

  private _upsertMessageInTimeline(message: AcpMessage): void {
    const idx = this._timeline.findIndex((it) => it.kind === 'message' && it.id === message.id)
    const slot: TimelineItem = { kind: 'message', id: message.id, message }
    if (idx === -1) {
      this._timeline = [...this._timeline, slot]
    } else {
      this._timeline = [...this._timeline.slice(0, idx), slot, ...this._timeline.slice(idx + 1)]
    }
  }

  /** Open the in-place accumulation slot for the trailing streaming message. */
  private _openStreamingMerge(last: AcpMessage): StreamingBlocksAccumulator {
    const acc = new StreamingBlocksAccumulator(last.blocks)
    this._pendingStreamingMerge = { base: last, acc }
    return acc
  }

  /**
   * Materialize the pending top-level merge: one blocks flatten + one
   * `_messages` spread + one timeline upsert, published on `tx`. The message is
   * located by the pending `base`'s identity, so a trim that already replaced
   * it wins and the pending delta is dropped instead of splicing stale content
   * back in.
   *
   * `autoRetry` / `selectionContexts` are inherited from `base` rather than the
   * latest chunk's args: the chunk args only ever differ on the chunk that OPENS
   * the message (already fixed on `base`), and selection contexts are keyed by
   * messageId so every chunk of one message carries the same value.
   */
  private _materializePendingStreamingMerge(tx: TransactionImpl): void {
    const pending = this._pendingStreamingMerge
    if (pending === undefined) return
    this._pendingStreamingMerge = undefined
    const { blocks, text } = pending.acc.flatten()
    bumpHeapFlow('materialize', text.length)
    const base = pending.base
    const next: AcpMessage = {
      id: base.id,
      role: base.role,
      blocks,
      text,
      streaming: true,
      ...(base.messageId !== undefined ? { messageId: base.messageId } : {}),
      ...(base.wireMessageId !== undefined ? { wireMessageId: base.wireMessageId } : {}),
      ...(base.metrics !== undefined ? { metrics: base.metrics } : {}),
      ...(base.autoRetry === true ? { autoRetry: true as const } : {}),
      ...(base.selectionContexts !== undefined
        ? { selectionContexts: base.selectionContexts }
        : {}),
      ...(base.memoryTrimmed === true ? { memoryTrimmed: true } : {}),
    }
    const idx = this._messages.findIndex((m) => m === base)
    if (idx === -1) return
    this._messages = [...this._messages.slice(0, idx), next, ...this._messages.slice(idx + 1)]
    this._upsertMessageInTimeline(next)
    this.messages.set(this._messages, tx)
    this.timeline.set(this._timeline, tx)
  }

  private _upsertToolCallInTimeline(call: AcpToolCall): void {
    // Orphan adoption below rebuilds the slot's children from what the
    // timeline / orphan stash holds — publish a pending child merge for this
    // very call first, or the adopted children would miss its newest chunks.
    if (this._pendingChildMerge !== undefined && this._pendingChildMerge.parentId === call.id) {
      this._materializePendingChildMerge(this._batchedTx())
    }
    const idx = this._timeline.findIndex((it) => it.kind === 'toolCall' && it.id === call.id)
    // Preserve any sub-agent children already attached to this slot (tool_call_update
    // rebuilds the call from the wire without children) and absorb orphans that
    // arrived before this parent first landed.
    const existing = idx !== -1 ? this._timeline[idx] : undefined
    const existingChildren =
      existing && existing.kind === 'toolCall' ? (existing.call.children ?? []) : []
    const orphans = this._orphanChildren.get(call.id)
    if (orphans) this._orphanChildren.delete(call.id)
    const children = [...existingChildren, ...(orphans ?? [])]
    // A settled parent card is the sub-agent's end-of-life signal: the wire only
    // completes a Task card once its sub-agent has stopped. Without this the trailing
    // child message keeps `live` until the turn ends, and a turn that goes on to do
    // more work leaves that report uncoloured — with unclickable paths inside its
    // fences — for minutes. Mid-run rebuilds (the PostToolUse hook) carry `in_progress`
    // and so deliberately do not seal; a chunk that arrives late re-asserts `live` in
    // `_materializePendingChildMerge`, so sealing early is recoverable.
    const sealed = isSettledToolCallStatus(call.status) ? sealLiveChildren(children) : children
    const existingThroughput =
      existing && existing.kind === 'toolCall' ? existing.call.throughput : undefined
    const merged: AcpToolCall = {
      ...call,
      ...(call.throughput === undefined && existingThroughput !== undefined
        ? { throughput: existingThroughput }
        : {}),
      ...(sealed.length > 0 ? { children: sealed } : {}),
    }
    const slot: TimelineItem = { kind: 'toolCall', id: call.id, call: merged }
    if (idx === -1) {
      this._timeline = [...this._timeline, slot]
    } else {
      this._timeline = [...this._timeline.slice(0, idx), slot, ...this._timeline.slice(idx + 1)]
    }
  }

  /**
   * Lazily open a deadlined transaction for streaming bursts. `streamingLength` is the
   * open message's current text: the deadline is fixed when the batch opens, so the
   * size at that moment is what the publish it ends with will cost.
   */
  private _batchedTx(streamingLength = 0): TransactionImpl {
    if (!this._pendingTx) {
      this._pendingTx = new TransactionImpl(
        () => {},
        () => `acp.session.batch.${this.id}`,
      )
      this._flushTimer = setTimeout(
        () => this._commitBatchedTx(),
        this._batchDelayMs(streamingLength),
      )
    }
    return this._pendingTx
  }

  /** Coarsens once publishing one message costs more than the extra frames buy. */
  private _batchDelayMs(streamingLength: number): number {
    return streamingLength > STREAM_HEAVY_CHARS ? STREAM_HEAVY_BATCH_MS : STREAM_BATCH_MS
  }

  private _commitBatchedTx(): void {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = undefined
    }
    if (!this._pendingTx) return
    const tx = this._pendingTx
    this._pendingTx = undefined
    try {
      // Publish any in-place streaming merges on the same tx, so the batch's
      // single notification carries the final merged content.
      this._materializePendingStreamingMerge(tx)
      this._materializePendingChildMerge(tx)
    } finally {
      // finish() must always run: a throw during materialize would otherwise
      // leave every set() in this batch with an unpaired beginUpdate.
      tx.finish()
    }
  }

  /**
   * Write an observable with an immediate (synchronous) notification. Guarded:
   * doing this while a batched tx is still pending would let observers see a
   * torn state (the immediate lane updated, the batched lane not yet flushed) —
   * exactly the streaming-jitter class the 16ms batcher exists to prevent. All
   * timeline/messages immediate writes must either commit the pending batch
   * first or route through here. In dev this throws so the mistake surfaces in
   * tests; in production it degrades to a plain set.
   */
  private _setImmediate<T>(o: ISettableObservable<T>, value: T): void {
    if (import.meta.env.DEV && this._pendingTx !== undefined) {
      throw new Error(
        `AcpSession: immediate set on ${o.debugName} while a batched tx is pending — ` +
          `commit the batch first to avoid a torn timeline (session ${this.id})`,
      )
    }
    o.set(value, undefined)
  }
}
