/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Recognise the error text an ACP agent leaves on the timeline — both the
 *  renderer's own `[error] …` sentinel and the raw upstream envelope a gateway
 *  streams as an ordinary `agent_message_chunk` before the prompt rejects:
 *
 *    API Error: 400 上游返回错误：400 - upstream: { "error": { ... } }
 *
 *  Pure / DOM-free so the editor and the phone can share one parser. Detection
 *  is anchored at the start of the text on purpose: an assistant reply that
 *  merely discusses an API error must keep rendering as ordinary Markdown.
 *--------------------------------------------------------------------------------------------*/

export type AcpErrorTextKind =
  | 'upstream_policy'
  | 'rate_limited'
  | 'quota'
  | 'auth'
  | 'transient'
  | 'invalid_request'
  | 'unknown'

export interface AcpErrorTextInfo {
  readonly kind: AcpErrorTextKind
  /** `renderer` = the session's own `[error] …`; `upstream` = an agent text frame. */
  readonly source: 'renderer' | 'upstream'
  /** Display / copy body, with the `[error] ` sentinel stripped. */
  readonly text: string
  readonly httpStatus?: number
  /** The provider's own sentence (`error.message` in the JSON envelope). */
  readonly upstreamMessage?: string
  /** The provider's machine status (`error.status`), e.g. FAILED_PRECONDITION. */
  readonly providerStatus?: string
  /** Pretty-printed JSON when the envelope carried a parseable one. */
  readonly jsonText?: string
}

/**
 * Upstream trust-and-safety rejection. A Vertex AI-backed gateway answers a
 * request with `400 FAILED_PRECONDITION — Request rejected in accordance with
 * Anthropic's terms of use and policies [Entity type: Project]`. Anchored to
 * the full phrasing on purpose: `FAILED_PRECONDITION` alone also covers
 * permanent failures that no retry can fix. `['’]` accepts the ASCII
 * apostrophe and U+2019.
 */
export const UPSTREAM_POLICY_TEXT =
  /rejected in accordance with (?:anthropic['’]s )?terms of use and polic/i

/** Text fallback for agents that report no structured error data. */
export const TRANSIENT_TEXT =
  /overloaded|temporarily unavailable|service unavailable|\b5\d\d\b|timed? ?out|econnreset|etimedout|epipe|socket hang up|network error|empty or malformed/i

export const QUOTA_TEXT =
  /quota exceeded|current quota|usage limit|billing|insufficient.?quota|credits/i

/**
 * Rate-limit phrasing. Matched AFTER {@link QUOTA_TEXT}: a real 429 body often
 * carries both ("you exceeded your current quota … 429"), and an exhausted
 * quota must never be read as a throttle. The leading `\b` is load-bearing —
 * plain `rate[ _-]?limit` matches the "rate limit" buried in "moderate
 * limitation". No trailing boundary, though: "rate limited" must still hit.
 */
export const RATE_LIMIT_TEXT = /\b429\b|\brate[ _-]?limit|too many requests/i

const AUTH_TEXT =
  /authentication required|auth_required|\bunauthorized\b|invalid[ _-]?api[ _-]?key/i

const RENDERER_PREFIX = /^\[error\]\s*/i
const API_ERROR_PREFIX = /^(?:internal error\s*:\s*)?api error\s*[:：]\s*/i
const STATUS_UPSTREAM_PREFIX = /^(\d{3})\s*[-–—]\s*upstream\s*[:：]\s*/i
const LEADING_STATUS = /^(\d{3})\b/
/**
 * A status followed by a capitalised word ("400 Bad Request") reads as an
 * envelope; the same status followed by prose ("400 is a status code I saw")
 * does not. This is what keeps an ordinary assistant reply out of the compact
 * error row.
 */
const STATUS_PHRASE = /^\d{3}\s+[A-Z]/

const MAX_JSON_CHARS = 64 * 1024

export function parseAcpErrorText(text: string): AcpErrorTextInfo | undefined {
  const trimmed = text.trimStart()
  if (trimmed.length === 0) return undefined

  const source: 'renderer' | 'upstream' = RENDERER_PREFIX.test(trimmed) ? 'renderer' : 'upstream'

  let body: string
  let httpStatus: number | undefined
  if (source === 'renderer') {
    body = trimmed.replace(RENDERER_PREFIX, '').trim()
  } else {
    const api = API_ERROR_PREFIX.exec(trimmed)
    const statusUpstream = api === null ? STATUS_UPSTREAM_PREFIX.exec(trimmed) : null
    const prefix = api ?? statusUpstream
    if (prefix === null) return undefined
    body = trimmed.slice(prefix[0].length).trim()
    if (statusUpstream !== null) httpStatus = Number(statusUpstream[1])
    if (api !== null) {
      const leading = LEADING_STATUS.exec(body)
      if (leading !== null) httpStatus = Number(leading[1])
    }
  }

  const json = extractJson(body)
  if (source === 'upstream' && !isEnvelope(body, json)) return undefined

  const errorObj = readField(json, 'error')
  const carriedMessage = readString(errorObj, 'message') ?? readString(json, 'message')
  const providerStatus = readString(errorObj, 'status') ?? readString(json, 'status')
  const code = readField(errorObj, 'code') ?? readField(json, 'code')
  if (httpStatus === undefined && typeof code === 'number' && code >= 100 && code <= 599) {
    httpStatus = code
  }

  const blob = carriedMessage !== undefined ? `${body}\n${carriedMessage}` : body
  return {
    kind: classify(blob, httpStatus),
    source,
    text: body,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(carriedMessage !== undefined ? { upstreamMessage: carriedMessage } : {}),
    ...(providerStatus !== undefined ? { providerStatus } : {}),
    ...(json !== undefined ? { jsonText: JSON.stringify(json, null, 2) } : {}),
  }
}

/** True only for the text the agent transported into the timeline (never `[error]`). */
export function isUpstreamErrorText(text: string): boolean {
  return parseAcpErrorText(text)?.source === 'upstream'
}

function isEnvelope(body: string, json: unknown): boolean {
  return (
    json !== undefined ||
    /\bupstream\s*[:：]/i.test(body) ||
    UPSTREAM_POLICY_TEXT.test(body) ||
    STATUS_PHRASE.test(body)
  )
}

function extractJson(body: string): unknown {
  const start = body.indexOf('{')
  if (start === -1) return undefined
  const end = body.lastIndexOf('}')
  if (end <= start) return undefined
  const candidate = body.slice(start, end + 1)
  if (candidate.length > MAX_JSON_CHARS) return undefined
  try {
    return JSON.parse(candidate)
  } catch {
    return undefined
  }
}

function readField(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)[key]
    : undefined
}

function readString(value: unknown, key: string): string | undefined {
  const field = readField(value, key)
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function classify(blob: string, httpStatus: number | undefined): AcpErrorTextKind {
  if (UPSTREAM_POLICY_TEXT.test(blob)) return 'upstream_policy'
  // Checked before the rate-limit phrasing: a 429 body often also carries the
  // spend wording, and an exhausted quota is never a throttle.
  if (QUOTA_TEXT.test(blob)) return 'quota'
  if (httpStatus === 429 || RATE_LIMIT_TEXT.test(blob)) return 'rate_limited'
  if (httpStatus === 401 || httpStatus === 403 || AUTH_TEXT.test(blob)) return 'auth'
  if ((httpStatus !== undefined && httpStatus >= 500) || TRANSIENT_TEXT.test(blob)) {
    return 'transient'
  }
  if (httpStatus === 400 || httpStatus === 422) return 'invalid_request'
  return 'unknown'
}
