/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSession view-model types — the public shapes the React layer and other ACP
 *  services consume (messages, tool calls, plan, timeline, usage, permissions,
 *  questions) plus the IAcpSession contract. Split out of acpSession.ts so the
 *  type surface is browsable apart from the 1.8k-line session implementation;
 *  acpSession.ts re-exports all of these so existing import paths keep working.
 *--------------------------------------------------------------------------------------------*/

import type {
  AvailableCommand,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  SessionConfigOption,
} from '@agentclientprotocol/sdk'
import type { Event, IObservable, ISettableObservable } from '@universe-editor/platform'
import { ACP_EXT_METHODS } from './acpExtMethods.js'
import type { McpTransport } from '../acpMcpServers.js'
import type { CollapseMode } from './acpChatViewStateCache.js'
import type { AcpRecoveryState } from './acpSessionRecovery.js'
import type { SelectionContext } from '../promptContext.js'
import type { PromptFileAttachment } from '../promptAttachment.js'
import type { PromptImage } from '../promptImage.js'
import type { PlacedRef } from '../promptRef.js'
import type { AcpAutomationProfile, AcpSessionAutomation } from './acpAutomationProfile.js'
import type { AcpSessionProviderBindingState } from './acpSessionProviderBinding.js'

export type AcpMessageRole = 'user' | 'agent' | 'thought'

/**
 * Throughput metrics for one generation segment (a contiguous run of
 * agent/thought streaming chunks between tool calls), stamped on its last
 * assistant text message once the segment settles. Tokens are estimated from
 * streamed character counts — the protocol carries no per-message usage.
 */
export interface AcpMessageMetrics {
  /** Time from prompt dispatch to the first streamed chunk (ms); absent for sub-agent segments. */
  readonly ttftMs?: number
  /** Time between the first and last chunk of the segment (ms). */
  readonly genMs: number
  /** Estimated output tokens (content + thought). */
  readonly estimatedTokens: number
  /** Estimated generation speed; absent when the segment was too short to measure. */
  readonly tokensPerSecond?: number
  /** True when the segment was cut short by cancel/failure before a normal settle. */
  readonly partial?: true
}

/** Accumulated generation totals; sub-agent throughput uses this for its card aggregate. */
export interface AcpGenerationTotals {
  readonly genMs: number
  readonly estimatedTokens: number
}

/** One settled generation segment persisted for replay-time rebinding. */
export interface AcpThroughputMessageRecord {
  /** Parent tool call id when the segment belonged to a sub-agent scope; absent for the main session. */
  readonly scopeParentToolCallId?: string
  /** Assistant-side role of the target message; Claude can reuse one wire id across thought + answer. */
  readonly role: Exclude<AcpMessageRole, 'user'>
  readonly wireMessageId: string
  readonly metrics: AcpMessageMetrics
  /** User prompt anchor the segment belongs to (used to prune truncated rewind turns). */
  readonly userAnchor?: string
}

/** Aggregated generation totals for one sub-agent card, keyed by its parent tool call id. */
export interface AcpThroughputSubagentRecord extends AcpGenerationTotals {
  readonly parentToolCallId: string
  readonly userAnchor?: string
}

/** Persisted throughput snapshot for one session (restored on resume/reopen). */
export interface AcpSessionThroughputSnapshot {
  readonly modelStats: readonly AcpGenerationModelStat[]
  readonly messages: readonly AcpThroughputMessageRecord[]
  readonly subagents: readonly AcpThroughputSubagentRecord[]
}

export interface AcpMessage {
  readonly id: string
  readonly role: AcpMessageRole
  /** Plain-text view of `blocks`, computed via {@link blocksToText}. */
  readonly text: string
  /** Structured content blocks — used by the renderer for markdown / images / resource links. */
  readonly blocks: readonly ContentBlock[]
  /** True while this message is still receiving streaming chunks; the UI uses this to render a blinking caret. */
  readonly streaming: boolean
  /**
   * True while a *sub-agent* message is still growing under its parent tool call.
   *
   * Deliberately separate from `streaming`: that flag is anchored in `_messages`
   * and `_streamingIds`, which the top-level seal/flush machinery owns, while a
   * child run ends on the child path (role switch, an appended child tool call,
   * or the turn ending). One shared flag would let a future symmetry fix stop a
   * sub-agent mid-stream — and because `live` also gates code-fence highlighting,
   * one that outlives its run leaves the card permanently uncoloured rather than
   * merely slower.
   */
  readonly live?: true
  /**
   * Agent-side stable id for this message (a client-generated uuid sent as
   * `PromptRequest._meta.messageId` and echoed back as
   * `PromptResponse._meta.userMessageId`).
   * Only user messages carry it; it is the anchor rewind/fork use to locate the
   * turn on the agent. `undefined` for agent/thought messages and for user
   * messages sent before this field existed.
   */
  readonly messageId?: string
  /**
   * Wire message id the agent reported on its streaming chunks
   * (`ContentChunk.messageId`). Stable across live streaming and `session/load`
   * replay, so persisted throughput metrics are rebound through it. Only set on
   * agent/thought messages (user messages use {@link messageId}).
   */
  readonly wireMessageId?: string
  /** Editor selections attached to this user turn, snapshotted when it was sent. */
  readonly selectionContexts?: readonly SelectionContext[]
  /**
   * True when this user message was appended by the recovery machinery (the
   * automatic `CONTINUE_PROMPT_TEXT` continuation after an interrupted turn),
   * not typed by the user. The UI renders it as a one-line auto-retry status
   * row, never as a user bubble.
   * Also stamped on replayed history chunks whose text matches the continuation
   * sentinel exactly (best-effort — see `AcpSession.applyUpdate`).
   */
  readonly autoRetry?: true
  /**
   * True when this message's heavy content was released by the live resident
   * budget (`AcpSession._trimLiveResidentContent`); the text/block carry a short
   * notice in place of the original content. The card shell stays on the timeline.
   */
  readonly memoryTrimmed?: boolean
  /**
   * Throughput metrics of the generation segment this message closed. Absent
   * on user messages, replayed history, and segments too short to quote a
   * speed for.
   */
  readonly metrics?: AcpMessageMetrics
}

/** Generation time measured for one model during this runtime (cost popover Speed column). */
export interface AcpGenerationModelStat {
  readonly model: string
  readonly genMs: number
  readonly estimatedTokens: number
}

/**
 * `cancelled` is local-only: the agent never reports it. It means "the turn
 * ended without this call ever settling" — see
 * `AcpSession._settleOrphanToolCalls`. Deliberately distinct from `failed`
 * (which the agent reported and which feeds the `acp.tool_call_failed` usage
 * metric), because a missing result is not a tool failure.
 */
export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'

export interface AcpToolCallDiff {
  readonly path: string
  /** Empty string when the agent reported `null` (i.e. file creation). */
  readonly oldText: string
  readonly newText: string
}

/**
 * A file the tool call touched, from the SDK's protocol-standard
 * `ToolCall.locations` ("follow-along"). Both agent forks populate it for
 * read/edit/write/search/memory tools. The renderer turns each into a clickable
 * link that opens the file (at `line`, when present) via the shared file opener.
 */
export interface AcpToolCallLocation {
  readonly path: string
  readonly line?: number
}

export interface AcpToolCall {
  readonly id: string
  readonly title: string
  readonly kind: string
  readonly status: AcpToolCallStatus
  /**
   * Raw tool input parameters as reported by the agent (`ToolCall.rawInput`).
   * Kept so the UI can surface a friendly title (e.g. a Bash tool's
   * `description`) and demote the raw command line to a secondary detail.
   * `unknown` because the shape varies per tool; consumers narrow defensively.
   */
  readonly rawInput?: unknown
  /** Plain-text view of `blocks`. */
  readonly text: string
  /**
   * Tool call output normalized into ContentBlock[]. ToolCallContent variants
   * `content` are unwrapped; `terminal` is converted to a placeholder text block.
   * `diff` entries are *not* included here — they live in `diffs` so the UI can
   * render a dedicated diff preview.
   */
  readonly blocks: readonly ContentBlock[]
  /** Structured diff entries extracted from ToolCallContent.diff. */
  readonly diffs: readonly AcpToolCallDiff[]
  /**
   * Files this tool call accessed or modified, from the SDK `ToolCall.locations`.
   * Kept so the UI can render a clickable path (opening the file, at `line` when
   * present) on cards that carry no diff of their own — e.g. read / search /
   * memory. Absent when the agent reports none.
   */
  readonly locations?: readonly AcpToolCallLocation[]
  /**
   * Sub-agent timeline: message / tool_call updates the agent tagged with this
   * call's id — claude via `_meta.claudeCode.parentToolUseId` (e.g. a Task tool
   * spawning a subagent), codex via `_meta.codex.parentToolCallId` (the
   * `subAgentActivity` card of the child thread). Nested one level deep — the UI
   * folds these inside the parent card so the subagent's chatter stays out of
   * the main timeline.
   */
  readonly children?: readonly AcpChildItem[]
  /**
   * Source MCP server name when this tool call is an MCP tool. Derived from the
   * agent fork's `_meta.claudeCode.toolName` (`mcp__<server>__<tool>`). Absent
   * for built-in tools. Drives the "MCP · <server>" attribution badge.
   */
  readonly mcpServer?: string
  /**
   * Source MCP tool segment (`<tool>` in `mcp__<server>__<tool>`). Kept so the
   * UI can humanize it into a friendly card title (e.g. `ue_create_session` →
   * `Create Session`). Absent for built-in tools.
   */
  readonly mcpTool?: string
  /**
   * True when this card spawned a sub-agent rather than being an ordinary tool
   * call. Neither fork encodes it in `kind` — claude maps Agent/Task to `think`,
   * the same string a thought row carries — and it cannot be derived from
   * {@link subagentStats} either (stats are pushed late, and a resumed
   * sub-agent card may carry none). Claude's launches are identified by the
   * fork's tool name (`_meta.claudeCode.toolName` `Agent`/`Task`; older builds
   * stamped `_meta.claudeCode.subagent` instead); codex stamps
   * `_meta.codex.subagent` on its `subAgentActivity` cards. Drives the card's
   * sub-agent glyph. Absent for ordinary tools.
   */
  readonly subagent?: true
  /**
   * True when this tool call asked the user for a decision: Claude's
   * `AskUserQuestion` (`_meta.claudeCode.toolName`) or any tool call an
   * elicitation is tied to (`CreateElicitationRequest.toolCallId`). The
   * `onlyMessage` display mode always keeps these cards so the question and the
   * user's answer stay visible. Absent for ordinary tools.
   */
  readonly requiresUserDecision?: true
  /**
   * On the synthetic top-level "Saved Explore result" card: the `toolCallId`
   * of the Agent/Task call that spawned the Explore sub-agent
   * (`_meta['_universe/exploreResultOf']`). The chat derives a spawn→result
   * link from it and offers jump/open actions on the spawn card; this card
   * itself stays top-level (the key is not a parent attribution).
   */
  readonly exploreResultOf?: string
  /**
   * Per-sub-agent token/model/cost tally for a sub-agent-spawning tool call
   * (Task/Agent). Accumulated by the agent fork across the sub-agent's messages
   * and forwarded on the parent card via `_meta._universe/subagentStats`; the
   * renderer surfaces model + tokens + estimated cost on the card header. Absent
   * for ordinary tools; a fork that does not know the model omits it, and the
   * card then shows no model and no cost.
   */
  readonly subagentStats?: AcpSubagentStats
  /**
   * Wall-clock start (epoch ms) stamped when this sub-agent-spawning tool call
   * first lands. Used to render a live/settled run duration on the card. Only set
   * for live turns — history replay carries no wall-clock, so it stays absent.
   */
  readonly startedAt?: number
  /** Elapsed ms at settle (`completed`/`failed`/`cancelled`), computed from {@link startedAt}. */
  readonly durationMs?: number
  /**
   * Run anchor the agent fork reported for this card's sub-agent
   * (`_meta._universe/subagentTiming.startedAtMs`). The spawning item itself is over
   * in milliseconds while the sub-agent keeps working, so the card settles long
   * before the run ends: while this is set and no duration has arrived, the card
   * header shows a running clock instead of a frozen `0s`. Agent-side epoch ms.
   */
  readonly subagentRunStartedAt?: number
  /**
   * Why this card was settled locally rather than by the agent. Only set on
   * `cancelled` cards (see `AcpSession._settleOrphanToolCalls`); the UI renders
   * it as a short notice on the card so a result that never arrived reads as an
   * outcome instead of an eternal spinner.
   */
  readonly settleReason?: string
  /**
   * True when this card's `failed` result is a fake "user-rejected" denial the
   * CLI synthesized while aborting the tool execution queue (`_meta.claudeCode.
   * syntheticDenial`) — no real denial happened. The UI presents it as an
   * upstream interruption (and suppresses the misleading harness denial text)
   * so the user knows to resend rather than read it as their own rejection.
   */
  readonly syntheticDenial?: boolean
  /**
   * True when this card's heavy content (text / blocks / diffs / raw input /
   * terminal accumulator) was released by the live resident budget
   * (`AcpSession._trimLiveResidentContent`). The card shell (title / status /
   * kind / locations) stays; the body shows a short memory-protection notice.
   */
  readonly memoryTrimmed?: boolean
  /**
   * Accumulated generation totals of this sub-agent card's own generation
   * segments (thought + content). Feeds the card header's aggregate speed and
   * is persisted by parent tool call id across replays.
   */
  readonly throughput?: AcpGenerationTotals
}

/**
 * Running token/model tally for one sub-agent (Task/Agent tool). Token counts
 * are the sub-agent's cumulative usage across all its messages. `costUSD` is
 * estimated locally from the tokens (the agent reports no per-sub-agent cost),
 * so it is always an estimate; `undefined` when no priced model is known.
 */
export interface AcpSubagentStats {
  readonly model?: string
  readonly subagentType?: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreateTokens: number
  /** Locally-estimated USD cost from the token tally. Absent when unpriced. */
  readonly costUSD?: number
}

/**
 * One slot inside a parent tool call's {@link AcpToolCall.children}. Structurally
 * identical to {@link TimelineItem} but named separately to make the nesting
 * explicit. Only one level of nesting is supported — a child tool call's own
 * `children` is never populated.
 */
export type AcpChildItem =
  | { readonly kind: 'message'; readonly id: string; readonly message: AcpMessage }
  | { readonly kind: 'toolCall'; readonly id: string; readonly call: AcpToolCall }

export type AcpPlanEntryStatus = 'pending' | 'in_progress' | 'completed'

export interface AcpPlanEntry {
  readonly content: string
  readonly status: AcpPlanEntryStatus
  readonly priority?: string
}

/**
 * Observable view of one configured/connected MCP server. `status` is the raw
 * string from the Claude SDK system-init snapshot (e.g. `connected` / `failed`
 * / `needs-auth` / `pending`). `transport` is seeded from the `acp.mcpServers`
 * config; servers that only appear in the init snapshot (agent-provided) have
 * no known transport.
 */
export interface AcpMcpServerStatus {
  readonly name: string
  readonly status: string
  readonly transport?: McpTransport
}

/**
 * A single slot on the unified chat timeline. The UI renders one ordered list
 * of these so message / tool_call cards interleave by arrival order, matching
 * Copilot-style agent chat layout. Plan is *not* a timeline slot — it lives on
 * the dedicated `plan` observable and is rendered as a sticky bar above the
 * scroll, so it stays pinned instead of being pushed out of view by later items.
 *
 * Slot identity rules:
 * - `kind: 'message'` reuses the underlying `message.id` so React keys are
 *   stable across chunk merges.
 * - `kind: 'toolCall'` reuses the agent-issued `toolCallId` so `tool_call_update`
 *   replaces the existing slot in place.
 */
export type TimelineItem =
  | { readonly kind: 'message'; readonly id: string; readonly message: AcpMessage }
  | { readonly kind: 'toolCall'; readonly id: string; readonly call: AcpToolCall }
  | { readonly kind: 'compaction'; readonly id: string; readonly compaction: AcpCompaction }
  | { readonly kind: 'resurrection'; readonly id: string; readonly resurrection: AcpResurrection }

/** Lifecycle phase of a wedged-session resurrection surfaced on the timeline. */
export type AcpResurrectionPhase = 'running' | 'success' | 'failed'

/**
 * A wedged-session resurrection marker on the timeline. When a cancelled turn
 * leaves the agent genuinely unresponsive (the force-cancel floor elapsed
 * without the SDK yielding), the adapter kills the wedged subprocess and
 * resumes the session from its on-disk transcript; this slot renders a status
 * card (spinner while `running`, a settled marker on `success`/`failed`) so
 * the user understands why a follow-up message takes seconds to answer. The
 * `running` slot is replaced in place with its outcome via the stable `id`.
 */
export interface AcpResurrection {
  readonly phase: AcpResurrectionPhase
  /** How many queued prompts are being replayed onto the fresh query. */
  readonly replayCount?: number
  /** Failure detail on `phase: 'failed'`, if the agent reported one. */
  readonly reason?: string
  /** Wall-clock start (ms, `Date.now()`) stamped when `running` begins; the card renders a live stopwatch from this. */
  readonly startedAt?: number
  /** Elapsed ms at settle, computed on `success`/`failed` from `startedAt`. */
  readonly durationMs?: number
}

/** Lifecycle phase of a context-compaction event surfaced on the timeline. */
export type AcpCompactionPhase = 'running' | 'success' | 'failed'

/**
 * A context-compaction marker on the timeline. The agent summarizes older
 * conversation to free context space; this slot renders a dedicated status card
 * (spinner while `running`, a settled marker on `success`/`failed`) instead of
 * leaking plain-text "Compacting…" chunks into the assistant message stream.
 * The `running` slot is replaced in place with its outcome via the stable `id`.
 */
export interface AcpCompaction {
  readonly phase: AcpCompactionPhase
  /** Failure detail on `phase: 'failed'`, if the agent reported one. */
  readonly reason?: string
  /**
   * Wall-clock start (ms, `Date.now()`) stamped when `running` begins. The SDK
   * compaction is an atomic summarization call with no real progress signal, so
   * the card renders a live stopwatch from this — mirroring the CLI's elapsed
   * timer — to reassure the user something is happening.
   */
  readonly startedAt?: number
  /** Elapsed ms at settle, computed on `success`/`failed` from `startedAt`. */
  readonly durationMs?: number
  /**
   * Model this compaction runs under, captured once when `running` begins and
   * carried through to the settle. Duration tracks the model (a 1M-lane
   * compaction summarizes ~5x the tokens of a bare 200k one), so the estimate
   * and the recorded sample must agree on it: a switch mid-compaction must not
   * re-attribute a run that already started under the previous model.
   */
  readonly modelId?: string
  /**
   * Expected total duration (ms) for this compaction, seeded when `running`
   * begins from the median of past successful compactions for the same agent and
   * model (see {@link IAcpCompactionStatsService}). The card drives its progress
   * estimate off this so the bar reaches ~90% around the historically typical
   * finish time instead of a fixed constant. Absent until enough samples exist.
   */
  readonly expectedDurationMs?: number
  /**
   * Context tokens before / after the summarization, when the agent reported
   * them (claude's `compact_boundary` metadata). Arrives on the synthetic
   * compaction tool call — usually after the extension notification already
   * settled this slot — and is merged in place. Both are absent for agents
   * that report no such metadata (codex), and the card then omits the segment.
   */
  readonly preTokens?: number
  readonly postTokens?: number
  /**
   * Opaque anchor identifying this successful compaction for "fork after
   * compaction" (`_meta.forkAfterCompaction`): claude's `compact_boundary` row
   * uuid, codex's `contextCompaction` item id. Only present on successful cards
   * whose anchor the agent reported.
   */
  readonly forkAnchor?: string
}

/** Who settled a pending request. Mirrors the mobile wire's settle sources. */
export type AcpSettleSource = 'pc' | 'mobile' | 'auto'

/** Why a request left the pending slot. */
export type AcpSettleReason = 'selected' | 'cancelled' | 'superseded' | 'auto'

export interface AcpPermissionSettledEvent {
  readonly requestId: string
  readonly outcome: 'selected' | 'cancelled'
  readonly optionId?: string
  readonly source: AcpSettleSource
  readonly reason: AcpSettleReason
}

export interface AcpElicitationSettledEvent {
  readonly requestId: string
  readonly action: 'accept' | 'decline' | 'cancel'
  readonly source: AcpSettleSource
  readonly reason: 'resolved' | 'superseded'
}

/**
 * Snapshot of the plan auto-execute countdown. The timer lives in
 * `AcpSessionService`, not in a React effect, so it keeps running while the
 * session tab is not mounted.
 */
export interface AcpAutoResolveState {
  /** Epoch ms the auto action fires; absent while paused or cancelled. */
  readonly deadlineAt?: number
  readonly paused: boolean
  /** Time left when the state was captured; used for the paused display. */
  readonly remainingMs: number
  readonly cancelled: boolean
}

export interface AcpAutoResolve {
  readonly optionId: string
  readonly delayMs: number
  /** Observable so both PermissionCard and the mobile bridge can follow it. */
  readonly state: IObservable<AcpAutoResolveState>
  pause(): void
  resume(): void
  /** User unchecked "auto-execute" for this request; stops the countdown for good. */
  cancel(): void
}

export interface AcpPendingPermission {
  /** Stable id for this request, used by the phone to target the right card. */
  readonly requestId: string
  readonly toolCallId: string
  readonly title: string
  readonly kind?: string
  readonly options: readonly {
    readonly optionId: string
    readonly name: string
    readonly kind?: string
  }[]
  /**
   * 用户选择某个选项。`feedback` 仅对 ExitPlanMode 的 reject（"继续规划"）有意义：
   * 用户在 steering 输入框写下的意见，会作为被拒工具的 deny message 回传给 agent，
   * 从而落盘为可回放的 tool_result（而非丢失的 queued_command）。
   */
  resolve(optionId: string, feedback?: string): void
  cancel(): void
  /** Same as resolve, but records which endpoint settled the request. */
  resolveWithSource(optionId: string, source: AcpSettleSource, feedback?: string): void
  /** Same as cancel; `reason` distinguishes a user cancel from a supersede. */
  cancelWithSource(source: AcpSettleSource, reason?: AcpSettleReason): void
  /**
   * 未提交的 steering 文本。挂在请求对象上（而非卡片本地 state）是为了让切换会话 /
   * 编辑器 tab 卸载卡片后仍能恢复；请求结算或替换时对象被丢弃，草稿随之消失。
   */
  readonly steerDraft: ISettableObservable<string>
  /**
   * ExitPlanMode 的自动执行：人工会话按 `acp.plan.autoExecute`，自动化 Claude plan
   * 会话固定以 bypassPermissions（由 service 附加）。service 持有倒计时，即使会话
   * tab 未挂载也会到点执行；目标选项不在本次 options 里时不附加（正常弹卡）。
   */
  readonly autoResolve?: AcpAutoResolve
}

/** plan 审查卡自动执行前的可打断倒计时时长。 */
export const PLAN_AUTO_EXECUTE_DELAY_MS = 3000

/**
 * Custom ACP request that persists an AI-generated session title onto the
 * agent's durable store (the fork backs it with `renameSession`). Shared
 * verbatim with the agent fork's `acp-agent.ts` (`SET_SESSION_TITLE_METHOD`) —
 * keep both in sync. Without this round-trip the title lives only client-side
 * and `session/list`'s `summary` clobbers it after `/compact`.
 */
export const SET_SESSION_TITLE_METHOD = ACP_EXT_METHODS.setSessionTitle

/**
 * Custom ACP request that rewinds a session to a specific user message (回退):
 * restores files edited since that message to their on-disk state at that point,
 * and truncates the conversation history past it. Shared verbatim with the agent
 * fork's `acp-agent.ts` (`REWIND_SESSION_METHOD`) — keep both in sync. Params:
 * `{ sessionId, messageId, dryRun? }` where `messageId` is the id the client
 * stamped on the user turn (see {@link AcpMessage.messageId}); the response is a
 * {@link RewindFilesResult}.
 */
export const REWIND_SESSION_METHOD = ACP_EXT_METHODS.rewindSession

/**
 * Custom ACP extension notification the agent fork sends to surface
 * context-compaction lifecycle (`start` / `success` / `failed`) so the editor
 * renders a dedicated timeline card instead of parsing plain-text chunks out of
 * the assistant message stream. Shared verbatim with the agent fork's
 * `acp-agent.ts` (`COMPACTION_METHOD`) — keep both in sync. Params:
 * `{ sessionId, id, phase, reason? }` where `id` is stable across a single
 * compaction so the in-progress card is replaced in place with its outcome.
 */
export const COMPACTION_METHOD = ACP_EXT_METHODS.compaction

/**
 * Custom ACP extension notification the agent fork sends around a wedged-session
 * resurrection (`start` / `success` / `failed`) — a cancelled turn that left the
 * SDK genuinely unresponsive forces the adapter to kill the query and resume the
 * session from its transcript; the editor renders a timeline card so the user
 * understands why the follow-up answer takes seconds. Shared verbatim with the
 * agent fork's `acp-agent.ts` (`RESURRECTION_METHOD`) — keep both in sync.
 * Params: `{ sessionId, id, phase, replayCount?, reason? }` where `id` is unique
 * per resurrection so the in-progress card is replaced in place with its outcome.
 */
export const RESURRECTION_METHOD = ACP_EXT_METHODS.sessionResurrection

/**
 * Custom ACP extension notification the codex agent fork sends as a
 * content-free proof of life during long silent turns, so the stall watchdog
 * doesn't mistake a legitimately quiet operation for a wedged process.
 * Shared verbatim with the fork's `ACPSessionConnection.ts`
 * (`LIVENESS_PING_METHOD`) — keep both in sync. Params: `{ sessionId }`.
 * (The claude fork has no equivalent: the Claude SDK's tool_progress
 * heartbeats keep the wire busy on their own.)
 */
export const LIVENESS_PING_METHOD = ACP_EXT_METHODS.livenessPing

/**
 * Custom ACP extension notification the claude agent fork sends whenever the
 * session's background-activity snapshot changes (`{ sessionId, backgroundTasks,
 * autonomousTurn }`). A turn that ends with `run_in_background` tasks in flight
 * settles its prompt RPC while work continues — without this signal the editor
 * would mark the session idle (and "finished") while e.g. a robocopy mirror is
 * still running. `autonomousTurn` covers cycles no ACP prompt accounts for
 * (task-notification followups, peer/coordinator messages), and ambient
 * housekeeping tasks are excluded from the count. Only the claude fork emits
 * this: codex has no equivalent liveness signal (known gap). Shared verbatim
 * with the fork's `acp-agent.ts` (`BACKGROUND_ACTIVITY_METHOD`) — keep both in
 * sync.
 */
export const BACKGROUND_ACTIVITY_METHOD = ACP_EXT_METHODS.backgroundActivity

/**
 * Custom ACP extension notification the codex agent fork sends once MCP server
 * startup settles, carrying `{ sessionId, servers: Array<{ name, status }> }`
 * (status `connected` | `failed` | `cancelled`). The editor seeds configured
 * servers as `pending` and this snapshot flips them — the claude fork covers
 * the same need via its SDK system-init passthrough instead. Shared verbatim
 * with the fork's `ACPSessionConnection.ts` (`MCP_SERVER_STATUS_METHOD`) —
 * keep both in sync.
 */
export const MCP_SERVER_STATUS_METHOD = ACP_EXT_METHODS.mcpServerStatus

/** Result the agent returns from {@link REWIND_SESSION_METHOD} (mirrors the SDK's RewindFilesResult). */
export interface RewindFilesResult {
  readonly canRewind: boolean
  readonly error?: string
  readonly filesChanged?: readonly string[]
  readonly insertions?: number
  readonly deletions?: number
}

/**
 * url-mode card lifecycle: `consent` (user hasn't decided) → `waiting` (user
 * consented, the link was opened, awaiting the agent's `elicitation/complete`)
 * → `done` (agent signalled completion; the card stays until dismissed).
 */
export type AcpUrlElicitationState = 'consent' | 'waiting' | 'done'

/**
 * A pending elicitation (ACP `elicitation/create`) awaiting the user's response.
 * `resolve` carries the three-state result (`accept` + content / `decline` /
 * `cancel`); `cancel()` is the no-answer path (session closed, superseded by a
 * newer elicitation) and settles as `{ action: 'cancel' }`.
 */
export interface AcpPendingElicitation {
  /** Stable id for this request, used by the phone to target the right card. */
  readonly requestId: string
  readonly request: CreateElicitationRequest
  /** url mode only — drives the consent → waiting → done card transition. */
  readonly urlState?: ISettableObservable<AcpUrlElicitationState>
  resolve(result: CreateElicitationResponse): void
  cancel(): void
  /** Same as resolve, but records which endpoint settled the request. */
  resolveWithSource(result: CreateElicitationResponse, source: AcpSettleSource): void
  /** Same as cancel; `reason` distinguishes a user cancel from a supersede. */
  cancelWithSource(source: AcpSettleSource, reason?: 'resolved' | 'superseded'): void
  /**
   * url mode only, after accept: tear the waiting/done card down locally. The
   * protocol exchange is already settled, so this carries no wire effect.
   */
  dismiss?(): void
}

export type AcpSessionStatus = 'idle' | 'connecting' | 'running' | 'errored' | 'closed'

/**
 * Result of {@link IAcpSession.ensureAwake}. Four values because callers need to
 * act differently on each: `ready` proceed; `closed` the user closed the session
 * so fail silently; `failed` the wake itself failed so surface it to the user;
 * `connecting` a handshake is still in flight after the awaited one (the
 * connection dropped again mid-wake) so take the optimistic local path — never
 * treat it as failure.
 */
export type AcpSessionAwakeOutcome = 'ready' | 'connecting' | 'closed' | 'failed'

/** Per-model cost/token breakdown for a session, reported by the agent. */
export interface AcpModelCost {
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheCreateTokens: number
  /** Session-cumulative cost in USD for this model. Absent when the rate is unknown. */
  readonly costUSD?: number
}

/** Context-window usage reported by the agent via `usage_update`. */
export interface AcpUsage {
  /** Tokens currently in context. */
  readonly used: number
  /** Total context window size in tokens. */
  readonly size: number
  /** Cumulative session cost, if the agent reports it. */
  readonly cost?: { readonly amount: number; readonly currency: string }
  /**
   * Per-model cost breakdown for the whole session (including sub-agent / Task
   * work), if the agent reports it. Drives the session cost popover.
   */
  readonly models?: readonly AcpModelCost[]
  /**
   * True when `cost`/`models` are locally estimated from token counts rather than
   * reported authoritatively by the agent. Codex sets this (it never reports a
   * real cost); Claude leaves it unset. The UI labels estimated costs as such.
   */
  readonly costEstimated?: boolean
}

/** Bag of normalized initial session state captured from `session/new`. */
export interface IAcpSessionInitState {
  readonly configOptions?: readonly SessionConfigOption[]
  /** Usage snapshot to seed the arc on resume (restored from history). */
  readonly usage?: AcpUsage
  /** Plan snapshot to seed the StickyPlanBar on resume (restored from history). */
  readonly plan?: readonly AcpPlanEntry[]
  /**
   * MCP servers forwarded on session/new, seeded into `mcpServers` with a
   * `pending` status before the SDK init snapshot arrives. Carries the known
   * transport from config.
   */
  readonly mcpServers?: ReadonlyArray<{ readonly name: string; readonly transport: McpTransport }>
  /**
   * Session-level MCP whitelist restored from the history row on resume
   * (`null`/absent = inherit the defaults). Seeded into {@link IAcpSession.mcpServerSelection}.
   */
  readonly mcpServerSelection?: readonly string[] | null
  /** Cumulative running duration in ms, restored from history on resume. */
  readonly accumulatedRunningMs?: number
  /** Persisted throughput snapshot restored from the throughput store on resume. */
  readonly throughput?: AcpSessionThroughputSnapshot
}

/** Shared predicate for editor-owned helper sessions (see {@link IAcpSession.internal}). */
export const isInternalSession = (session: { readonly internal?: boolean } | undefined): boolean =>
  session?.internal === true

export interface IAcpSession {
  /**
   * The session's stable local id, generated up-front (a uuid for freshly
   * created sessions; the agent-issued id for resumed ones). It never changes
   * for the lifetime of the session, so it is safe to use as a React key /
   * runtime cache key even before the agent connection is established.
   *
   * For the durable, agent-issued protocol id (needed for `session/load`,
   * history, change-tracking, persistence) read {@link sessionIdOnAgent} — it
   * is `undefined` until the connection is attached.
   */
  readonly id: string
  readonly agentId: string
  /**
   * The remote-ssh authority this session's agent process runs on; undefined for
   * a local session. Credentials, and therefore cost attribution, are per host:
   * the same agent can run on a local subscription in one session and a remote
   * gateway in another, and one window can hold both (a read-only preview of
   * another worktree, or a fork of a remote entry). It comes from the session's
   * own origin rather than the window's, which is why it lives here.
   */
  readonly authority: string | undefined
  /**
   * Workspace cwd the session's agent process is rooted at; undefined for a
   * session still connecting (or an agent-only session). Carried from the
   * history entry on resume and from the creation cwd on new sessions so the
   * session list / editor can tell a same-workspace subdirectory session apart
   * from a foreign worktree (see isDescendantOrEqual).
   */
  readonly cwd: string | undefined
  /**
   * True for a read-only preview session: spawned to replay (`session/load`) a
   * session that belongs to a different worktree so its history can be viewed in
   * this window, without allowing any prompt / config mutation (those would have
   * side effects against the other worktree). `sendPrompt` / `setConfigOption`
   * are no-ops when set, and the chat UI hides the prompt input.
   */
  readonly readOnly: boolean
  /**
   * True for editor-owned helper sessions (delivery commit-message generation,
   * conflict resolution). Internal sessions never appear in the session list,
   * notifications, the mobile inbox or the changelist, and are never persisted.
   * Their history row only exists so `session/load` can rebuild the fork.
   */
  readonly internal: boolean
  /**
   * Internal sessions with write access (delivery conflict resolution). Other
   * internal sessions only get one-shot read/search approvals; edit/delete/move
   * is rejected regardless of what the agent asks for.
   */
  readonly internalWritable: boolean
  /**
   * Automation provenance when this session was started by an automated run.
   * Opaque display metadata: ACP persists/returns it but never interprets it.
   * The behaviour (permissions, plan policy, notification suppression) lives on
   * {@link automationProfile}; undefined for user-started sessions.
   */
  readonly automation: AcpSessionAutomation | undefined
  /**
   * Absolute run directory of an automated session (permission policy scope).
   * Mirrors `automationProfile.origin.runDir`.
   */
  readonly automationRunDir: string | undefined
  /**
   * Policy bundle supplied by the module that started the run. Undefined for
   * user-started sessions; resumed automated sessions get a restricted fallback
   * profile (see `createRestoredAutomationProfile`). Optional on the interface so
   * test stubs written before the profile existed still type-check.
   */
  readonly automationProfile?: AcpAutomationProfile | undefined
  /**
   * Static text appended to the agent's preset system prompt. Carried on every
   * later `session/load` / `session/resume` / reconnect handshake of this
   * session — see `ACP_META_KEYS.systemPrompt`.
   */
  readonly systemPromptAppend: string | undefined
  /**
   * The agent-issued `sessionId` from `session/new` (a.k.a. `sessionIdOnAgent`).
   * `undefined` while the session is still connecting; set once
   * `attachConnection` runs. Durable across editor restarts and the key every
   * other ACP service (history, change tracker, persistence) talks in.
   */
  readonly sessionIdOnAgent: IObservable<string | undefined>
  readonly title: string
  readonly messages: IObservable<readonly AcpMessage[]>
  readonly toolCalls: IObservable<readonly AcpToolCall[]>
  readonly plan: IObservable<readonly AcpPlanEntry[]>
  /**
   * Unified chronological view: message / tool_call / plan slots ordered by
   * insertion. The canonical observable consumed by the chat UI; the three
   * lane-specific observables above remain for back-compat and selector reads.
   */
  readonly timeline: IObservable<readonly TimelineItem[]>
  readonly status: IObservable<AcpSessionStatus>
  /**
   * Client-generated messageIds of user prompts accepted while the connection
   * was not ready yet (initial handshake / hot reconnect). A messageId leaves
   * the set as soon as its prompt starts dispatching, or when the prompt is
   * dropped because the connection failed or closed. Optional on the interface
   * so test stubs written before it existed still type-check; a missing
   * observable reads as "nothing queued".
   */
  readonly queuedPromptMessageIds?: IObservable<ReadonlySet<string>>
  /**
   * True while the session is asleep: the idle reaper
   * (`acp.idleProcessTimeoutMs`) stopped the agent process to free memory, which
   * sealed {@link status} to `'closed'` while leaving the session object — and
   * its resumable durable id — intact.
   *
   * `status === 'closed'` therefore has two meanings, and consumers must not
   * conflate them: a dormant session is fully operable (it wakes on demand via
   * {@link ensureAwake}), a session the user closed is gone. Anywhere that used
   * to read `status === 'closed'` as "unusable" should read
   * `status === 'closed' && !isDormant` instead.
   */
  readonly isDormant: IObservable<boolean>
  /**
   * True while a resumed session is replaying its history via `session/load`.
   * The session is registered (so `session/update` replay routes to it) before
   * the replay finishes, leaving the timeline transiently empty; the chat UI
   * reads this to keep showing a loading placeholder instead of flashing the
   * "empty session" hint. Always false for freshly-created sessions — their
   * empty timeline is the intended end state, not a transient one.
   */
  readonly isReplayingHistory: IObservable<boolean>
  /** Latest context-window usage reported by the agent, or undefined if never reported. */
  readonly usage: IObservable<AcpUsage | undefined>
  /** Safe description of the provider bound to this session; absent in legacy stubs. */
  readonly providerBindings?: IObservable<AcpSessionProviderBindingState>
  readonly pendingPermission: IObservable<AcpPendingPermission | undefined>
  /**
   * Fires once when a permission request leaves the pending slot, no matter
   * which endpoint (PC card, phone, or the plan auto-execute timer) settled it.
   * The mobile bridge turns this into a `permission_cleared` delta.
   */
  readonly onDidSettlePermission: Event<AcpPermissionSettledEvent>
  /** Same as {@link onDidSettlePermission}, for elicitations. */
  readonly onDidSettleElicitation: Event<AcpElicitationSettledEvent>
  /** Active elicitation (form card / URL consent) awaiting the user's response, if any. */
  readonly pendingElicitation: IObservable<AcpPendingElicitation | undefined>
  /** Configuration options the agent has advertised for this session. */
  readonly configOptions: IObservable<readonly SessionConfigOption[]>
  /** Latest agent-advertised slash commands (may be empty). */
  readonly availableCommands: IObservable<readonly AvailableCommand[]>
  /**
   * Configured + connected MCP servers with their latest connection status.
   * Seeded from config on session/new, then refreshed from the Claude SDK
   * system-init snapshot. Empty when no MCP servers are involved.
   */
  readonly mcpServers: IObservable<readonly AcpMcpServerStatus[]>
  /**
   * Session-level MCP whitelist (`null` = inherit the defaults: the per-agent
   * saved default, else every non-disabled pool entry). A pinned list is
   * frozen — pool additions afterwards do not flow in. Mutated via
   * {@link IAcpSessionService.setSessionMcpServers}, which also persists it
   * and converges the live connection (reload on drift).
   */
  readonly mcpServerSelection: IObservable<readonly string[] | null>
  /** Current timeline display mode (dropdown + Ctrl+Alt+F). */
  readonly collapseMode: IObservable<CollapseMode>
  /** Cumulative milliseconds in 'running' status — does not include the current segment if still running. */
  readonly accumulatedRunningMs: IObservable<number>
  /** Timestamp (epoch ms) when the current running segment started, or undefined if not running. */
  readonly runningStartedAt: IObservable<number | undefined>
  /**
   * Estimated token generation speed (tokens/s) of the main session's
   * streaming segment right now, undefined when no generation is active or the
   * stream has stalled. Sub-agent chunks never contribute here. Refreshed about
   * once a second while streaming. Optional on the interface so test stubs
   * written before it existed still type-check.
   */
  readonly generationSpeed?: IObservable<number | undefined>
  /**
   * Measured generation time per model for the main session (persisted and
   * restored across reopens). Drives the cost popover's Speed column. Optional
   * on the interface so test stubs written before it existed still type-check.
   */
  readonly generationStats?: IObservable<readonly AcpGenerationModelStat[]>
  /**
   * Live speed for one message currently receiving streaming chunks (thought
   * or agent, top-level or sub-agent), keyed by the message's local id.
   * Returns an observable whose value is undefined when that message is not
   * active or the window is too short; subscribers only re-render on changes.
   */
  getGenerationLiveSpeed?(messageId: string): IObservable<number | undefined>
  /** Live speed of one sub-agent card's currently active generation segment, keyed by parent tool call id. */
  getSubagentGenerationLiveSpeed?(parentToolCallId: string): IObservable<number | undefined>
  /**
   * Number of `run_in_background` tasks the agent reports still in flight for
   * this session (`0` when none / unknown). Background work outlives the prompt
   * RPC that spawned it, so the core status stays `idle` while this is > 0 —
   * the display layer folds it into the `'background'` status and shutdown
   * guards treat the session as still busy.
   */
  readonly backgroundTaskCount: IObservable<number>
  /**
   * Whether the connected agent advertised `promptCapabilities.image`. The
   * prompt input gates its paste/drop/pick entry points on this. Arrives async
   * after the connection attaches; `false` until known.
   */
  readonly imageSupported: IObservable<boolean>
  /**
   * Whether the connected agent advertised `sessionCapabilities.fork` (the
   * UNSTABLE `session/fork`). Gates the fork (分叉) affordance. Arrives async
   * after the connection attaches; `false` until known.
   */
  readonly forkSupported: IObservable<boolean>
  /**
   * Whether this session supports rewind (回退), read from the agent's advertised
   * `_meta['universe-editor/capabilities'].rewind` block on `initialize`. Any
   * agent (including user-defined) that declares it lights up the affordance;
   * others degrade gracefully (the UI hides it). Arrives async after the
   * connection attaches; `false` until known.
   */
  readonly rewindSupported: IObservable<boolean>
  /**
   * Fires when a prompt (or other agent call) fails because the agent has no
   * usable credentials. The session itself has no access to the notification /
   * command services, so AcpSessionService owns the user-facing guidance.
   */
  readonly onDidRequireAuth: Event<void>
  /**
   * Fires when a user-initiated cancel interrupts at least one in-flight prompt
   * (Stop button / cancel command), so the input box can restore the submitted
   * draft for edit-and-retry (Claude Code CLI parity). Does NOT fire for
   * rewind's internal cancel — rewind refills via AcpPromptReplaceInbox instead.
   */
  readonly onDidCancelForRestore: Event<void>
  /**
   * Arm the messageId filter for replayed user chunks: ids recorded by
   * {@link cancelTurn}'s retraction (persisted on the history row) are dropped
   * from the replay so a cancelled-and-restored prompt stays invisible after a
   * reload, together with the trailing `[Request interrupted by user]` marker
   * the agent transcript carries.
   */
  setRetractedMessageIds(ids: readonly string[] | undefined): void
  /**
   * Auto-recovery progress (prompt retry after a transient failure, or a
   * hot-reconnect after the agent process died / stalled); `undefined` when
   * healthy. The chat UI renders a non-intrusive bar from this: countdown to
   * the next automatic attempt, a cancel button while attempts are pending,
   * and a manual-retry button once they ran out (`exhausted`). A retried
   * attempt already on the wire keeps the bar without a countdown until its
   * first visible output clears it.
   */
  readonly recoveryState: IObservable<AcpRecoveryState | undefined>
  /**
   * Cancel the pending automatic recovery attempt (UI 取消 button). A pending
   * prompt retry settles the turn as cancelled; a pending reconnect seals the
   * session to `errored`. No-op when no attempt is pending.
   */
  cancelRecovery(): void
  /**
   * Manual retry from the `exhausted` state (UI 重试 button): re-dispatches the
   * failed prompt when the connection is alive, or re-runs the reconnect when
   * it is dead. No-op outside `exhausted`.
   */
  retryRecovery(): Promise<void>
  /** True while a hot-reconnect is in progress; UI restart actions wait it out. */
  readonly isReconnecting: boolean
  /**
   * Respawn the agent process, keeping this session's history and runtime
   * config. Needed for settings that only travel as spawn env — the sub-agent
   * model above all — which a live process can never pick up. Callers must
   * finish persisting the env change first. A dormant session restarts too (its
   * process is gone anyway, and the fresh spawn is what picks the setting up).
   * No-op when read-only / already recovering / never attached / closed by the
   * user.
   */
  requestProcessRestart(): void
  /**
   * Make sure the agent process is running, awaiting the re-handshake when the
   * session was dormant. The entry point for every explicit user action that
   * needs a live connection — forking a side chat, rewinding, switching
   * model/mode, redeeming a reset credit, activating a session from the list.
   *
   * Background pollers must NOT call this: waking a process to read a status
   * would defeat the idle reclaim. Use {@link requestExtMethod}, which never
   * opens a connection, and degrade to stale data instead.
   *
   * Outcomes: `ready` (connected), `closed` (the user closed this session),
   * `failed` (the wake itself failed; surface it), `connecting` (still handshaking
   * after the awaited one — the connection dropped again mid-wake; treat the
   * operation as deferred, not failed). A first handshake in flight IS awaited.
   * Concurrent callers share a single reconnect.
   */
  ensureAwake(): Promise<AcpSessionAwakeOutcome>
  /**
   * Resolves once the connecting phase settles — i.e. {@link attachConnection}
   * or {@link failConnection} has run. Lets callers that genuinely need the live
   * agent connection (and tests injecting agent traffic) await the background
   * handshake without blocking the initial render. Resolves immediately if the
   * session is already settled.
   */
  whenConnected(): Promise<void>
  /**
   * Resolves once every queued configOption push-back has landed on the agent.
   * Callers that need the requested mode / model to be in effect before sending
   * a prompt (automated trigger runs) await this after the handshake.
   */
  whenConfigOptionsSettled(): Promise<void>
  /**
   * Mark the start of a history replay — the `session/load` resume and the
   * `rewindTo` truncated-history replay alike. Flips {@link isReplayingHistory}
   * on so the chat UI shows a loading placeholder rather than the empty-session
   * hint while the timeline is still empty.
   */
  beginHistoryReplay(): void
  /** Mark the replay finished — see {@link beginHistoryReplay}. */
  endHistoryReplay(): void
  /**
   * Side-task sessions: suppress the forked baseline replay so nothing lands on
   * the timeline (the fork exists only as agent-side context; the UI must look
   * like a fresh chat). Timeline-bound updates (messages / tool calls / plan)
   * are dropped while armed; config / commands / usage updates still apply.
   *
   * `anchorMessageId` (the side task's first own user prompt, recorded by
   * sendPrompt) marks the replay boundary: the user chunk carrying that id
   * lifts the suppression, so the side task's own turns survive a re-open while
   * the baseline before them stays hidden. Without an anchor (nothing sent
   * yet) the whole replay is dropped.
   *
   * Armed by the side-task resume (acpSessionService) and by `rewindTo`'s
   * replay setup, which re-reads the boundary off the history row.
   *
   * One-shot — cleared by {@link endHistoryReplay}.
   */
  suppressReplayToTimeline(anchorMessageId?: string): void
  /** Set the timeline display mode explicitly (dropdown selection). */
  setCollapseMode(mode: CollapseMode): void
  /** Cycle the timeline display mode: default → collapsed → expanded → hideThinking → onlyMessage → default. */
  cycleCollapseMode(): void
  /** Internal — call site is the permission handler. */
  presentPermission(p: AcpPendingPermission): void
  /** Internal — call site is the elicitation sink. */
  presentElicitation(e: AcpPendingElicitation): void
  /**
   * Send a prompt. `refs` are the range-tracked `@`/`#` references embedded in
   * `text` (from the prompt editor's PromptRefTracker); each is serialized to its
   * wire ContentBlock by slicing the text at its tracked range — no re-tokenizing,
   * so labels with spaces round-trip. See composePromptBlocksFromRefs.
   *
   * `contexts` are editor selections the user explicitly attached; each leads
   * the prompt as a context block (an EmbeddedResource when the agent supports
   * `embeddedContext`, else a fenced-code text block).
   *
   * `images` are pictures the user pasted / dropped / picked; each becomes an
   * `image` ContentBlock leading the prompt. Only sent when the agent advertised
   * `promptCapabilities.image` (the input gates on it), but the session accepts
   * them unconditionally — the gate lives in the UI.
   */
  sendPrompt(
    text: string,
    refs?: readonly PlacedRef[],
    contexts?: readonly SelectionContext[],
    images?: readonly PromptImage[],
    files?: readonly PromptFileAttachment[],
  ): Promise<void>
  /**
   * Cancel all in-flight prompts. `restorePrompt: false` suppresses
   * {@link onDidCancelForRestore} — used by rewind, which refills the input box
   * with the anchor message through its own channel.
   *
   * The restore + retraction only happen while the turn produced no visible
   * agent output; once the agent has streamed anything, the cancel is treated
   * as a normal interruption and the partial turn stays on the timeline.
   */
  cancelTurn(options?: { readonly restorePrompt?: boolean }): Promise<void>
  close(): Promise<void>
  /** Change one configuration option via `session/set_config_option`. */
  setConfigOption(configId: string, value: string | boolean): Promise<void>
  /**
   * Manually rename the session. Ranks above the auto-generated (first-prompt /
   * AI) title: it is persisted with a `manualTitle` flag that protects it from
   * hydrate overwrites and stops any AI title regeneration, and is pushed to the
   * agent so it survives `/compact`. No-op for read-only previews / blank input.
   */
  renameTitle(title: string): void
  /**
   * Rewind the session to an earlier user message (回退). Rolls back files the
   * agent edited since that message to their on-disk state at that point AND
   * truncates the conversation past it, so the user can edit-and-retry from a
   * clean slate. Backed by the agent's `universe-editor/rewind_session`
   * ext-method (Claude only for now); the agent replays the truncated history,
   * so the local timeline is cleared and repopulated as the replay arrives.
   *
   * `dryRun` previews the file impact ({@link RewindFilesResult.filesChanged} /
   * insertions / deletions) without mutating disk or the conversation — used to
   * confirm the destructive action before committing. `rewindFiles` (default
   * true) controls whether the agent-edited files are rolled back: pass `false`
   * to truncate the conversation while keeping the working-tree edits (保留修改
   * 并回退). Returns the agent's {@link RewindFilesResult}, or `undefined` when
   * there's no live connection / agent-side session id. No-op for read-only
   * previews.
   */
  rewindTo(
    messageId: string,
    options?: { dryRun?: boolean; rewindFiles?: boolean },
  ): Promise<RewindFilesResult | undefined>
  /**
   * Send a custom ext-method request over this session's existing agent
   * connection, riding along on whatever the session already has open.
   *
   * Returns `undefined` — rather than throwing — when there is no live
   * connection yet (or it has already been torn down, or the agent has not
   * issued a session id yet), because callers use this to opportunistically
   * poll agent-side state: an agent process that is not running is an expected
   * outcome, not an error. It deliberately does NOT establish a connection; the
   * pool stops idle agents 30s after the last lease is released and waking one
   * just to read a status would defeat that.
   *
   * The session's agent-side id is added to `params` — every ext-method routed
   * this way is session-scoped.
   */
  requestExtMethod<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T | undefined>
}

/**
 * Re-exported from ./acpErrors.js (the consolidated ACP error family) so the
 * historical `acpSessionModel` / `acpSession` import paths keep working.
 */
export { AcpAbortError } from './acpErrors.js'
