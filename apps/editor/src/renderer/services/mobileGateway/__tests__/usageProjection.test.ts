import { describe, expect, it } from 'vitest'
import { projectAccountUsage } from '../usageProjection.js'

const target = { agentId: 'codex', agentName: 'Codex' }
const provider = {
  hasSource: true,
  usage: {
    kind: 'subscription',
    fetchedAt: 200,
    windows: [{ id: 'weekly', label: 'Provider weekly', usedPercent: 15 }],
  },
} as const

describe('projectAccountUsage', () => {
  it('distinguishes official and provider subscriptions without relying on a plan name', () => {
    const official = {
      agentId: target.agentId,
      fetchedAt: 100,
      windows: [{ id: 'weekly', label: 'Official weekly', usedPercent: 20 }],
    }
    expect(projectAccountUsage(target, official, provider, 600)).toMatchObject({
      kind: 'subscription',
      source: 'official',
      fetchedAt: 100,
    })
    expect(projectAccountUsage(target, undefined, provider, 600)).toMatchObject({
      kind: 'subscription',
      source: 'provider',
      fetchedAt: 200,
    })
  })
})
