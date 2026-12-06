/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Classify a failed `session/prompt` (or handshake) error for auto-recovery.
 *  The verdict decides whether the session layer may retry / reconnect without
 *  involving the user:
 *
 *    - `rate_limited` — the provider is throttling us (HTTP 429). Retryable,
 *                     but on its own much longer budget than `transient`: a
 *                     throttling window lasts tens of seconds to minutes, and
 *                     the agent's own retry loop gives up in seconds. Only a
 *                     positively identified *rate* limit lands here — an
 *                     exhausted quota (`usage limit`, `quota`, `billing`)
 *                     stays `quota` even when the report also says 429.
 *    - `transient`  — worth an automatic retry (overloaded, 5xx, dropped
 *                     stream, an upstream gateway safety rejection). The agent
 *                     forks report these via structured JSON-RPC error data;
 *                     text patterns are a last-resort fallback for third-party
 *                     agents.
 *    - `quota`      — billing / usage-limit exhausted. Retrying only burns
 *                     time; surface and stop.
 *    - `auth`       — credentials missing/revoked. Never retried (the auth
 *                     guidance flow owns these).
 *    - `agent_crash`— the agent process threw internally (SDK-wrapped bare
 *                     exception). Not retryable in place; the session layer
 *                     hot-reconnects instead (fresh spawn + session/resume).
 *    - `fatal`      — everything else. No retry.
 *
 *  Structured sources honoured (both maintained forks already emit them):
 *    - claude fork: `RequestError.data.errorKind` — the Claude SDK's
 *      categorical SDKAssistantMessageError ('rate_limit' | 'overloaded' |
 *      'server_error' | 'authentication_failed' | 'billing_error' | …).
 *      'unknown' means the CLI itself could not categorise the failure (an
 *      unrecognised proxy/gateway response, say), so it falls through to the
 *      text fallback rather than forcing `fatal`.
 *    - codex fork: `RequestError.data.codexErrorInfo` — a string kind
 *      ('usageLimitExceeded', 'rateLimitExceeded', 'serverOverloaded',
 *      'internalServerError', 'unauthorized', …) or a structured
 *      { responseStreamDisconnected | httpConnectionFailed |
 *      responseTooManyFailedAttempts: { httpStatusCode } } where 429 is the
 *      throttle and 5xx the blip.
 *    - ACP SDK catch-all: a non-RequestError thrown inside the agent process
 *      is wrapped as `data.details` = the original message. When the message
 *      reads like a JS-engine runtime error (see RUNTIME_ERROR_TEXT) it marks
 *      an agent-internal crash — read BEFORE the -32603 fallback below so the
 *      wrapper's 'Internal error' code is never mistaken for `authRequired`.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'

export type AcpErrorClass =
  | 'transient'
  | 'rate_limited'
  | 'quota'
  | 'auth'
  | 'fatal'
  | 'agent_crash'

export interface AcpErrorVerdict {
  readonly cls: AcpErrorClass
  /** Machine-readable kind when the agent reported one (for telemetry). */
  readonly kind?: string
}

/** claude fork errorKinds that justify an automatic retry. */
const CLAUDE_TRANSIENT_KINDS: ReadonlySet<string> = new Set([
  'overloaded',
  'server_error',
  // SDK 未发 result 就结束本轮（fork issue #825）：可继续，但必须换新
  // messageId —— CLI 会按已记录的 messageId 去重并直接跳过重复。
  'no_result',
])

/** …and the one that is a throttle rather than a blip: same retry, longer wait. */
const CLAUDE_RATE_LIMIT_KINDS: ReadonlySet<string> = new Set(['rate_limit'])

const CLAUDE_QUOTA_KINDS: ReadonlySet<string> = new Set(['billing_error'])
const CLAUDE_AUTH_KINDS: ReadonlySet<string> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
])

/** Text fallback for agents that report no structured error data. */
const TRANSIENT_TEXT =
  /overloaded|temporarily unavailable|service unavailable|\b5\d\d\b|timed? ?out|econnreset|etimedout|epipe|socket hang up|network error|empty or malformed/i
const QUOTA_TEXT = /quota exceeded|current quota|usage limit|billing|insufficient.?quota|credits/i
/**
 * Rate-limit phrasing. Matched AFTER {@link QUOTA_TEXT}: a real 429 body often
 * carries both ("you exceeded your current quota … 429"), and an exhausted
 * quota must never be spent a five-minute retry budget on. The leading `\b` is
 * load-bearing now that a false positive costs minutes of silent waiting: plain
 * `rate[ _-]?limit` matches the "rate limit" buried in "moderate limitation".
 * No trailing boundary, though — "rate limited"/"rate-limited" must still hit.
 */
const RATE_LIMIT_TEXT = /\b429\b|\brate[ _-]?limit|too many requests/i

/**
 * Upstream trust-and-safety rejection. A Vertex AI-backed gateway answers a
 * request with `400 FAILED_PRECONDITION — Request rejected in accordance with
 * Anthropic's terms of use and policies [Entity type: Project]`. The rejection
 * is project-level and transient: the same context usually succeeds on retry
 * when the gateway routes to another upstream project, so it earns its own
 * upstream-policy retry budget instead of a fatal verdict.
 *
 * Anchored to the full phrasing on purpose: `FAILED_PRECONDITION` alone also
 * covers permanent failures (the 30 MB request-size limit, Vertex organization
 * policies) that no retry can fix. `['’]` accepts the ASCII apostrophe and
 * U+2019.
 */
const UPSTREAM_POLICY_TEXT =
  /rejected in accordance with (?:anthropic['’]s )?terms of use and polic/i

/**
 * Bare runtime-error phrasings of the major JS engines. A match marks the
 * ACP SDK's catch-all `data.details` (a non-RequestError thrown inside the
 * agent process) as an agent-internal crash rather than a request-level
 * failure: V8 ("Cannot read properties of undefined (reading 'x')" /
 * "x is not a function"), JavaScriptCore ("undefined is not an object
 * (evaluating 'x')" — the phrasing Bun emits), Hermes ("undefined is not
 * a function"), SpiderMonkey ("x is undefined").
 */
const RUNTIME_ERROR_TEXT =
  /cannot read propert|cannot read private member|is not a function|is not a constructor|is not iterable|is not an object|is not defined|\bis undefined\b|\(intermediate value\)|cannot destructure|cannot set propert|right-hand side of 'in'|invalid assignment|assignment to undeclared|too much recursion|maximum call stack|out of memory/i

/**
 * Known claude CLI bug (anthropics/claude-code#74059, unfixed as of 2.1.220):
 * when a third-party gateway's response carries `usage.iterations[]` with an
 * advisor_message entry missing `model`, the CLI's cost accounting throws
 * TypeError on `model.includes("application-inference-profile")` — AFTER the
 * turn's work completed and persisted to the transcript. The CLI catches it
 * and ends the turn as an errored result, which the fork forwards verbatim
 * (errorKind 'unknown' or absent, no `details` payload), so only the message
 * text identifies it. The session and agent process are healthy and the next
 * response rarely carries the bad entry again, so a continue-retry is safe
 * and typically rescues the turn. Matches the JSC (Bun-compiled CLI) and V8
 * phrasings with any minified identifier.
 */
const CLI_USAGE_ACCOUNTING_CRASH_TEXT =
  /(?:undefined|null) is not an object \(evaluating '[$\w.]+\.includes'\)|cannot read propert(?:y|ies) of (?:undefined|null) \(reading 'includes'\)/i

function readData(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== 'object') return undefined
  const data = (err as { data?: unknown }).data
  return data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : undefined
}

function httpStatusOf(info: Record<string, unknown>): number | undefined {
  for (const key of [
    'httpConnectionFailed',
    'responseStreamConnectionFailed',
    'responseStreamDisconnected',
    'responseTooManyFailedAttempts',
  ]) {
    const v = info[key]
    if (v !== null && typeof v === 'object') {
      const code = (v as { httpStatusCode?: unknown }).httpStatusCode
      if (typeof code === 'number') return code
    }
  }
  return undefined
}

/**
 * String-valued codex failure kinds we can act on. `vendor/codex-acp`'s
 * air-extensions table is authoritative for the split: a rate limit is
 * retryable, an exhausted usage limit is not, and both are `limit` there while
 * 429 is the only signal that says "wait it out". The remaining string kinds
 * (contextWindowExceeded, badRequest, sandboxError, …) fall through to the text
 * fallback rather than being forced to `fatal`.
 */
const CODEX_STRING_KINDS: Readonly<Record<string, AcpErrorClass>> = {
  rateLimitExceeded: 'rate_limited',
  serverOverloaded: 'transient',
  internalServerError: 'transient',
  usageLimitExceeded: 'quota',
  unauthorized: 'auth',
}

function classifyCodexInfo(info: unknown): AcpErrorVerdict | undefined {
  if (info === null || info === undefined) return undefined
  if (typeof info === 'string') {
    const cls = CODEX_STRING_KINDS[info]
    return cls !== undefined ? { cls, kind: info } : undefined
  }
  if (typeof info === 'object') {
    const status = httpStatusOf(info as Record<string, unknown>)
    if (status !== undefined) {
      if (status === 401 || status === 403) return { cls: 'auth', kind: `http_${status}` }
      if (status === 429) return { cls: 'rate_limited', kind: `http_${status}` }
      if (status >= 500) return { cls: 'transient', kind: `http_${status}` }
      return { cls: 'fatal', kind: `http_${status}` }
    }
    // Connection-level failure with no status (stream dropped, connect failed):
    // the transport died, not the request — retrying is safe.
    return { cls: 'transient', kind: 'connection' }
  }
  return undefined
}

function classifyClaudeKind(kind: unknown): AcpErrorVerdict | undefined {
  if (typeof kind !== 'string') return undefined
  if (CLAUDE_RATE_LIMIT_KINDS.has(kind)) return { cls: 'rate_limited', kind }
  if (CLAUDE_TRANSIENT_KINDS.has(kind)) return { cls: 'transient', kind }
  if (CLAUDE_QUOTA_KINDS.has(kind)) return { cls: 'quota', kind }
  if (CLAUDE_AUTH_KINDS.has(kind)) return { cls: 'auth', kind }
  // 'unknown' carries no information — the CLI itself could not categorise the
  // failure (e.g. an empty/malformed HTTP 200 body from a proxy), so fall
  // through to the message-text fallback instead of forcing fatal.
  if (kind === 'unknown') return undefined
  return { cls: 'fatal', kind }
}

/**
 * Surface the JSON-RPC `data.details` that ACP wraps behind a generic
 * `Internal error` message. Writer-lock collisions get a specific instruction
 * instead of the raw lock text.
 */
export function formatAcpErrorMessage(err: unknown): string {
  const message =
    err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : typeof err === 'string'
        ? err
        : ''
  const data = readData(err)
  const details = data?.['details']
  const detailsText = typeof details === 'string' && details.length > 0 ? details : undefined
  const blob = detailsText !== undefined ? `${message}\n${detailsText}` : message
  if (/already has an active writer/i.test(blob)) {
    return localize(
      'acp.session.resumeWriterLock',
      'This session is in use by another Codex client. Close it in the official Codex app and try again.',
    )
  }
  if (detailsText !== undefined && !message.includes(detailsText)) {
    return message.length > 0 ? `${message}: ${detailsText}` : detailsText
  }
  // The codex fork's `internalError({ message, codexErrorInfo })` hands the SDK
  // a data bag whose own message stays the bare "Internal error", while the
  // readable diagnosis (the provider's own text) sits in `data.message`.
  // Without this fallback an exhausted rate limit reaches the timeline as
  // nothing but "Internal error".
  const carried = data?.['message']
  if (
    typeof carried === 'string' &&
    carried.length > 0 &&
    /^internal error$/i.test(message.trim())
  ) {
    return carried
  }
  return message
}

/**
 * True for the agent's authoritative "I have no such session" answer: JSON-RPC
 * `-32002`, which both forks raise via `RequestError.resourceNotFound` when a
 * resume finds no transcript for the id (claude fork: the SDK reports
 * "No conversation found with session ID"; codex: the thread is gone).
 *
 * Deliberately NOT folded into {@link classifyAcpError} — not-found stays
 * `fatal` there, because retrying it can never succeed. This predicate answers a
 * different question: "is the session itself gone?", which lets the resume path
 * discard the dead history row instead of showing the user an error they cannot
 * act on. A crash / timeout / auth failure is NOT this and must stay visible.
 *
 * The text fallback is anchored at the start so an unrelated error that merely
 * mentions the phrase in its body can never be mistaken for the agent's verdict.
 */
export function isSessionNotFoundError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code
  if (typeof code === 'number') return code === -32002
  const message = (err as { message?: unknown } | undefined)?.message
  return typeof message === 'string' && /^resource not found\b/i.test(message.trim())
}

/**
 * Classify an error raised by an agent round-trip. `fatal` is the conservative
 * default: only errors we positively recognise as transient are auto-retried.
 */
export function classifyAcpError(err: unknown): AcpErrorVerdict {
  const data = readData(err)
  // Built before the structured branches so the `invalid_request` gate below
  // can read the text. Same carried-message blindness as
  // {@link formatAcpErrorMessage}: the fork's data bag can keep the SDK message
  // at a bare "Internal error" while the provider's own text rides in
  // `data.message`.
  const message = (err as { message?: unknown } | undefined)?.message
  const carried = data?.['message']
  const blob = [
    typeof message === 'string' ? message : '',
    typeof carried === 'string' ? carried : '',
  ]
    .filter((part) => part.length > 0)
    .join('\n')
  if (data) {
    const claudeKind = data['errorKind']
    // A gateway 400 is tagged `invalid_request` before the text fallback can
    // see it, but the SDK cannot tell a policy rejection from a malformed
    // request. Let only the exact policy phrase override the otherwise-fatal
    // verdict; every other `invalid_request` stays fatal so broad text patterns
    // ("timeout", "500", "billing") cannot pull permanent 400s into a retry.
    if (claudeKind === 'invalid_request' && UPSTREAM_POLICY_TEXT.test(blob)) {
      return { cls: 'transient', kind: 'upstream_policy' }
    }
    const fromClaude = classifyClaudeKind(claudeKind)
    if (fromClaude) return fromClaude
    const fromCodex = classifyCodexInfo(data['codexErrorInfo'])
    if (fromCodex) return fromCodex
    // The ACP SDK wraps any non-RequestError thrown inside the agent process
    // as `internalError({ details })` — but that bag holds ANY plain-Error
    // message, so gate on a JS-engine runtime-error phrasing: a TypeError
    // deep in the agent's own code is an agent-internal crash, NOT an auth
    // failure (and not retryable in place — the session layer hot-reconnects
    // instead). Other `details` content falls through to the text fallback,
    // where an unrecognised message stays conservatively fatal.
    const details = data['details']
    if (typeof details === 'string' && RUNTIME_ERROR_TEXT.test(details)) {
      return { cls: 'agent_crash', kind: 'internal' }
    }
  }
  const code = (err as { code?: unknown } | undefined)?.code
  if (typeof code === 'number' && code === -32000) return { cls: 'auth' }
  if (blob.length > 0) {
    // A gateway safety rejection is soft: the same turn usually succeeds when
    // the retry lands on a healthy upstream project. Checked before quota/rate
    // so its wording can never be read as a spend limit or throttle.
    if (UPSTREAM_POLICY_TEXT.test(blob)) {
      return { cls: 'transient', kind: 'upstream_policy' }
    }
    const lower = blob.toLowerCase()
    if (lower.includes('authentication required') || lower.includes('auth_required')) {
      return { cls: 'auth' }
    }
    if (CLI_USAGE_ACCOUNTING_CRASH_TEXT.test(blob)) {
      return { cls: 'transient', kind: 'cli_usage_accounting_crash' }
    }
    if (QUOTA_TEXT.test(blob)) return { cls: 'quota' }
    if (RATE_LIMIT_TEXT.test(blob)) return { cls: 'rate_limited' }
    if (TRANSIENT_TEXT.test(blob)) return { cls: 'transient' }
  }
  return { cls: 'fatal' }
}
