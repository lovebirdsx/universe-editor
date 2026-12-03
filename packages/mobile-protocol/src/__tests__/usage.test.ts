import { describe, expect, it } from 'vitest'
import { accountUsageKey, parseClientFrame } from '../index.js'

function usageCommand(payload?: unknown) {
  return parseClientFrame(
    JSON.stringify({
      type: 'command',
      requestId: 'usage',
      kind: 'getAccountUsage',
      payload,
    }),
  )
}

describe('getAccountUsage', () => {
  it('accepts a passive or forced read and strips unrecognized fields', () => {
    expect(usageCommand()).toMatchObject({ ok: true, value: { payload: {} } })
    expect(usageCommand({ force: true, other: 'ignored' })).toMatchObject({
      ok: true,
      value: { kind: 'getAccountUsage' },
    })
    const parsed = usageCommand({ force: true, other: 'ignored' })
    expect(parsed.ok && parsed.value).toStrictEqual({
      type: 'command',
      requestId: 'usage',
      kind: 'getAccountUsage',
      payload: { force: true },
    })
  })

  it.each([null, 'force', [], { force: 'true' }])('rejects invalid options %j', (payload) => {
    expect(usageCommand(payload)).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  })

  it('keeps local and remote accounts separate', () => {
    expect(accountUsageKey('codex')).not.toBe(accountUsageKey('codex', 'ssh-remote+dev'))
  })
})
