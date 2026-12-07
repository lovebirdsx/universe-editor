import { describe, expect, it } from 'vitest'
import { isUpstreamErrorText, parseAcpErrorText } from '../index.js'

const UPSTREAM_POLICY_400 = `API Error: 400 上游返回错误：400 - upstream: {
  "error": {
    "code": 400,
    "message": "Request rejected in accordance with Anthropic's terms of use and policies [Entity type: Project].",
    "status": "FAILED_PRECONDITION"
  }
}`

describe('parseAcpErrorText', () => {
  it('parses the gateway 400 policy envelope', () => {
    expect(parseAcpErrorText(UPSTREAM_POLICY_400)).toEqual({
      kind: 'upstream_policy',
      source: 'upstream',
      text: UPSTREAM_POLICY_400.slice('API Error: '.length),
      httpStatus: 400,
      upstreamMessage:
        "Request rejected in accordance with Anthropic's terms of use and policies [Entity type: Project].",
      providerStatus: 'FAILED_PRECONDITION',
      jsonText: expect.stringContaining('"FAILED_PRECONDITION"'),
    })
  })

  it('recognises the bare policy sentence the fork streams before rejecting', () => {
    const info = parseAcpErrorText(
      "API Error: Request rejected in accordance with Anthropic's terms of use and policies [Entity type: Project].",
    )
    expect(info).toMatchObject({ kind: 'upstream_policy', source: 'upstream' })
    expect(info?.jsonText).toBeUndefined()
    expect(info?.httpStatus).toBeUndefined()
  })

  it('keeps a status and phrase for an envelope without JSON', () => {
    expect(parseAcpErrorText('API Error: 503 upstream: Bad Gateway')).toMatchObject({
      kind: 'transient',
      source: 'upstream',
      httpStatus: 503,
    })
    expect(parseAcpErrorText('API Error: 503 Bad Gateway')).toMatchObject({
      kind: 'transient',
      httpStatus: 503,
    })
  })

  it('classifies rate limits ahead of transient wording', () => {
    expect(parseAcpErrorText('API Error: 429 upstream: Too Many Requests')).toMatchObject({
      kind: 'rate_limited',
      httpStatus: 429,
    })
  })

  it('classifies a permanent 400 status phrase as invalid_request', () => {
    expect(
      parseAcpErrorText(
        'API Error: 400 FAILED_PRECONDITION: The message size (31000000 bytes) exceeds 30.000MB limit.',
      ),
    ).toMatchObject({ kind: 'invalid_request', httpStatus: 400 })
  })

  it('treats the renderer sentinel as a renderer-source error', () => {
    expect(
      parseAcpErrorText(
        "[error] Internal error: Request rejected in accordance with Anthropic's terms of use and policies.",
      ),
    ).toMatchObject({
      kind: 'upstream_policy',
      source: 'renderer',
      text: "Internal error: Request rejected in accordance with Anthropic's terms of use and policies.",
    })
  })

  it('degrades a plain renderer sentinel to unknown without throwing', () => {
    expect(parseAcpErrorText('[error] boom')).toMatchObject({
      kind: 'unknown',
      source: 'renderer',
      text: 'boom',
    })
  })

  it('ignores prose that merely mentions an API error', () => {
    expect(parseAcpErrorText('See the log: API Error: 400 was returned.')).toBeUndefined()
    expect(parseAcpErrorText('API Error: 400 is a status code I saw')).toBeUndefined()
    expect(parseAcpErrorText('API Error: 400 means bad request')).toBeUndefined()
    expect(parseAcpErrorText('plain assistant reply')).toBeUndefined()
    expect(parseAcpErrorText('')).toBeUndefined()
  })

  it('recognises a leading blank line', () => {
    expect(parseAcpErrorText(`\n\n  ${UPSTREAM_POLICY_400}`)).toMatchObject({
      kind: 'upstream_policy',
    })
  })

  it('survives malformed and oversized JSON', () => {
    const truncated = 'API Error: 400 upstream: { "error": { "message": "boom"'
    expect(parseAcpErrorText(truncated)).toMatchObject({ kind: 'invalid_request' })
    expect(parseAcpErrorText(truncated)?.jsonText).toBeUndefined()

    const huge = `API Error: 400 upstream: {"error":{"message":"${'x'.repeat(70 * 1024)}"}}`
    expect(parseAcpErrorText(huge)).toMatchObject({ kind: 'invalid_request' })
    expect(parseAcpErrorText(huge)?.jsonText).toBeUndefined()
  })
})

describe('isUpstreamErrorText', () => {
  it('accepts only the agent-transported envelope', () => {
    expect(isUpstreamErrorText(UPSTREAM_POLICY_400)).toBe(true)
    expect(isUpstreamErrorText('[error] boom')).toBe(false)
    expect(isUpstreamErrorText('plain assistant reply')).toBe(false)
  })
})
