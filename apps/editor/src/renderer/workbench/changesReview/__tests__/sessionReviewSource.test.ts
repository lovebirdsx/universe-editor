import { URI } from '@universe-editor/platform'
import { describe, expect, it } from 'vitest'
import type { SessionFileChange } from '../../../services/acp/session/sessionChangeTracker.js'
import { toSessionReviewFile, toSessionReviewFiles } from '../sessionReviewSource.js'

function change(overrides: Partial<SessionFileChange> = {}): SessionFileChange {
  return {
    uri: URI.file('X:/ws/src/a.ts'),
    path: 'X:/ws/src/a.ts',
    baseline: 'old\n',
    current: 'new\n',
    status: 'modified',
    origin: 'agent',
    baselineSource: 'reported',
    hasTexts: true,
    batchCount: 1,
    ...overrides,
  }
}

describe('toSessionReviewFile', () => {
  it('maps a regular agent change', () => {
    const file = toSessionReviewFile(change())
    expect(file.status).toBe('modified')
    expect(file.state).toBe('ready')
    expect(file.dir).toBe('X:/ws/src')
    expect(file.badges).toEqual([])
    expect(file.diff).toBeUndefined()
    expect(file.target).toEqual({ kind: 'session', change: change() })
  })

  it('marks watched changes as inferred', () => {
    expect(toSessionReviewFile(change({ origin: 'watched' })).badges).toContain('inferred')
  })

  it('degrades content-less rows to unavailable', () => {
    const file = toSessionReviewFile(change({ hasTexts: false }))
    expect(file.state).toBe('unavailable')
    expect(file.detail).toBeTruthy()
  })

  it('keeps degraded statuses visible as badges', () => {
    const file = toSessionReviewFile(change({ status: 'degraded', baselineSource: 'none' }))
    expect(file.status).toBe('modified')
    expect(file.badges).toContain('degraded')
    expect(file.badges).toContain('baseline-unavailable')
  })

  it('maps a list with caller-provided keys', () => {
    const files = toSessionReviewFiles([change(), change({ path: 'X:/ws/b.ts' })], (c) => c.path)
    expect(files.map((f) => f.key)).toEqual(['X:/ws/src/a.ts', 'X:/ws/b.ts'])
  })
})
