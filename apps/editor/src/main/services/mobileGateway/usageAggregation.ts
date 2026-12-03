import {
  accountUsageKey,
  MAX_ACCOUNT_USAGE_ENTRIES,
  type MobileAccountUsageEntry,
  type MobileAccountUsageResult,
} from '@universe-editor/mobile-protocol'

function sourceRank(entry: MobileAccountUsageEntry): number {
  if (entry.kind === 'unavailable') return 0
  return entry.source === 'official' ? 2 : 1
}

function shouldReplace(entry: MobileAccountUsageEntry, previous: MobileAccountUsageEntry): boolean {
  const rankDifference = sourceRank(entry) - sourceRank(previous)
  if (rankDifference !== 0) return rankDifference > 0
  return (
    entry.kind !== 'unavailable' &&
    previous.kind !== 'unavailable' &&
    entry.fetchedAt > previous.fetchedAt
  )
}

export function mergeAccountUsage(
  results: readonly MobileAccountUsageResult[],
): readonly MobileAccountUsageEntry[] {
  const byTarget = new Map<string, MobileAccountUsageEntry>()
  for (const result of results) {
    for (const entry of result.entries) {
      const key = accountUsageKey(entry.agentId, entry.authority)
      const previous = byTarget.get(key)
      if (previous === undefined || shouldReplace(entry, previous)) {
        byTarget.set(key, entry)
      }
    }
  }
  const entries = [...byTarget.values()]
  return [
    ...entries.filter((entry) => entry.kind !== 'unavailable'),
    ...entries.filter((entry) => entry.kind === 'unavailable'),
  ].slice(0, MAX_ACCOUNT_USAGE_ENTRIES)
}
