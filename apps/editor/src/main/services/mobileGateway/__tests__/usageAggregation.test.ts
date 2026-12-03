import type { MobileAccountUsageEntry } from '@universe-editor/mobile-protocol'
import { describe, expect, it } from 'vitest'
import { mergeAccountUsage } from '../usageAggregation.js'

const identity = { agentId: 'codex', agentName: 'Codex' }
const official = {
  ...identity,
  kind: 'subscription',
  source: 'official',
  fetchedAt: 100,
  staleAt: 500,
  windows: [{ label: 'Weekly', usedPercent: 20 }],
} as const
const provider = { ...official, source: 'provider', fetchedAt: 200 } as const
const unavailable = { ...identity, kind: 'unavailable' } as const

function merge(...entries: MobileAccountUsageEntry[]) {
  return mergeAccountUsage(entries.map((entry) => ({ entries: [entry], complete: true })))
}

describe('mergeAccountUsage', () => {
  it('prefers the official subscription even if the provider also reports a newer subscription', () => {
    expect(merge(provider, official, unavailable)).toEqual([official])
    expect(merge(official, unavailable, provider)).toEqual([official])
  })

  it('uses recency within a source, retains ties in input order and separates host identities', () => {
    const newer = { ...official, fetchedAt: 300 }
    const tied = { ...newer, agentName: 'Other window' }
    const remote = { ...provider, authority: 'ssh-remote+dev' }
    expect(merge(official, remote, newer, tied)).toEqual([newer, remote])
  })
})
