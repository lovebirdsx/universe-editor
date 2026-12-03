import {
  clampText,
  MAX_ACCOUNT_USAGE_KEY_LENGTH,
  MAX_ACCOUNT_USAGE_LABEL_LENGTH,
  MAX_ACCOUNT_USAGE_WINDOWS,
  type MobileAccountUsageEntry,
  type MobileAccountUsageWindow,
} from '@universe-editor/mobile-protocol'
import { USAGE_TTL_MS } from '../../../shared/ai/aiRemoteTtls.js'
import {
  resolveUsageDisplay,
  type AccountUsageState,
  type SubscriptionUsageSnapshot,
} from '../usage/subscriptionUsage.js'

export interface UsageTarget {
  readonly agentId: string
  readonly agentName: string
  readonly authority?: string
}

export function isAccountUsageKeyPart(value: string): boolean {
  return value.length > 0 && value.length <= MAX_ACCOUNT_USAGE_KEY_LENGTH && !value.includes('\0')
}

function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
}

function projectWindows(
  windows: readonly MobileAccountUsageWindow[] = [],
): readonly MobileAccountUsageWindow[] {
  return windows
    .filter((window) => window.label.length > 0 && Number.isFinite(window.usedPercent))
    .slice(0, MAX_ACCOUNT_USAGE_WINDOWS)
    .map(({ label, usedPercent, resetsAt }) => ({
      label: clampText(label, MAX_ACCOUNT_USAGE_LABEL_LENGTH),
      usedPercent: Math.max(0, Math.min(100, usedPercent)),
      ...(resetsAt !== undefined && isTimestamp(resetsAt) ? { resetsAt } : {}),
    }))
}

export function projectAccountUsage(
  target: UsageTarget,
  snapshot: SubscriptionUsageSnapshot | undefined,
  account: AccountUsageState,
  subscriptionStaleAfterMs: number,
): MobileAccountUsageEntry | undefined {
  const identity = {
    ...target,
    agentName: clampText(target.agentName || target.agentId, MAX_ACCOUNT_USAGE_LABEL_LENGTH),
  }
  const display = resolveUsageDisplay({ snapshot, account })
  if (display === 'hidden') return undefined
  if (display === 'subscription' && snapshot !== undefined && isTimestamp(snapshot.fetchedAt)) {
    const windows = projectWindows(snapshot.windows)
    if (windows.length > 0) {
      return {
        ...identity,
        kind: 'subscription',
        source: 'official',
        fetchedAt: snapshot.fetchedAt,
        staleAt: Math.min(8.64e15, snapshot.fetchedAt + Math.ceil(subscriptionStaleAfterMs)),
        ...(snapshot.planLabel
          ? { planLabel: clampText(snapshot.planLabel, MAX_ACCOUNT_USAGE_LABEL_LENGTH) }
          : {}),
        windows,
      }
    }
  }
  const usage = account.usage
  if (account.hasSource && usage !== undefined && isTimestamp(usage.fetchedAt)) {
    const windows = projectWindows(usage.windows)
    const { usedUSD: used, limitUSD: limit, remainingUSD: remaining } = usage
    if (windows.length > 0 || [used, limit, remaining].some(Number.isFinite)) {
      return {
        ...identity,
        kind: usage.kind,
        source: 'provider',
        fetchedAt: usage.fetchedAt,
        staleAt: Math.min(8.64e15, usage.fetchedAt + USAGE_TTL_MS),
        currency: usage.currency ?? 'USD',
        ...(used !== undefined && Number.isFinite(used) ? { used } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(remaining !== undefined && Number.isFinite(remaining) ? { remaining } : {}),
        windows,
      }
    }
  }
  return { ...identity, kind: 'unavailable' }
}
