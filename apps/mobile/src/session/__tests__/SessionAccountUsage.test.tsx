import type { MobileAccountUsageEntry } from '@universe-editor/mobile-protocol'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionAccountUsage } from '../SessionAccountUsage.js'

const fetchedAt = 1_780_000_000_000
const identity = { agentId: 'echo', agentName: 'Echo', fetchedAt, staleAt: fetchedAt + 60_000 }

function display(entry: MobileAccountUsageEntry | undefined, now = fetchedAt, online = true) {
  return <SessionAccountUsage now={now} entry={entry} online={online} onOpen={vi.fn()} />
}

const button = () => screen.getByRole('button', { name: /^账号额度：/u })

describe('SessionAccountUsage', () => {
  it('shows only the rounded remaining percentage of the tightest subscription window', () => {
    const entry: MobileAccountUsageEntry = {
      ...identity,
      kind: 'subscription',
      source: 'official',
      windows: [
        { label: '5-hour', usedPercent: 38, resetsAt: fetchedAt + 10_000 },
        { label: '每周', usedPercent: 76.4, resetsAt: fetchedAt + 5000 },
      ],
    }
    const { rerender } = render(display(entry))
    expect(button().querySelector('svg.lucide-gauge')).toBeTruthy()
    expect(button().textContent).toBe('24%')
    expect(button().getAttribute('aria-label')).toBe('账号额度：每周 剩余 24%')
    rerender(display(entry, fetchedAt + 5000))
    expect(button().textContent).toBe('—')
    expect(button().getAttribute('aria-label')).toContain('已到重置时间')
  })

  it('uses the desktop provider amount priority and compact currency format', () => {
    const quota: MobileAccountUsageEntry = {
      ...identity,
      kind: 'quota',
      source: 'provider',
      currency: 'USD',
      used: 2,
      limit: 10,
      windows: [{ label: '每周', usedPercent: 10 }],
    }
    const { rerender } = render(display(quota))
    expect(button().querySelector('svg.lucide-wallet')).toBeTruthy()
    expect(button().textContent).toBe('$2.00 / $10.00')
    rerender(display({ ...quota, currency: 'CNY', remaining: 0 }))
    expect(button().textContent).toBe('¥0.00')
  })

  it('keeps the unavailable entry clickable and describes stale or offline readings accessibly', () => {
    const { rerender } = render(display(undefined))
    expect(button().querySelector('svg.lucide-circle-alert')).toBeTruthy()
    expect(button().textContent).toBe('—')
    expect(button().getAttribute('aria-haspopup')).toBe('dialog')

    const balance: MobileAccountUsageEntry = {
      ...identity,
      kind: 'balance',
      source: 'provider',
      currency: 'CNY',
      remaining: 12.4,
      windows: [],
    }
    rerender(display(balance, fetchedAt + 60_000))
    expect(button().textContent).toBe('¥12.40')
    expect(button().getAttribute('aria-label')).toContain('数据已过期')
    rerender(display(balance, fetchedAt, false))
    expect(button().textContent).toBe('¥12.40')
    expect(button().getAttribute('aria-label')).toContain('离线')
  })
})
