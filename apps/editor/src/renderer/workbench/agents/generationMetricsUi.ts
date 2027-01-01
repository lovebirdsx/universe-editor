import { observableValue, type IObservable } from '@universe-editor/platform'
import {
  normalizeAnthropicVersionDots,
  normalizeCatalogModelId,
} from '../../../shared/ai/catalog/index.js'
import type { AcpGenerationModelStat } from '../../services/acp/session/acpSession.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'

const NO_SPEED: IObservable<number | undefined> = observableValue(
  'acp.generationSpeed.none',
  undefined,
)
const NO_STATS: IObservable<readonly AcpGenerationModelStat[]> = observableValue(
  'acp.generationStats.none',
  [],
)

/** Optional on IAcpSession so test stubs written before it existed still work. */
export function speedObservableOf(session: IAcpSession): IObservable<number | undefined> {
  return session.generationSpeed ?? NO_SPEED
}

export function statsObservableOf(
  session: IAcpSession,
): IObservable<readonly AcpGenerationModelStat[]> {
  return session.generationStats ?? NO_STATS
}

export function messageLiveSpeedObservable(
  session: IAcpSession,
  messageId: string,
): IObservable<number | undefined> {
  return session.getGenerationLiveSpeed?.(messageId) ?? NO_SPEED
}

export function subagentLiveSpeedObservable(
  session: IAcpSession | undefined,
  parentToolCallId: string,
): IObservable<number | undefined> {
  return session?.getSubagentGenerationLiveSpeed?.(parentToolCallId) ?? NO_SPEED
}

export function aggregateSpeed(totals: {
  genMs: number
  estimatedTokens: number
}): number | undefined {
  if (totals.genMs <= 0 || totals.estimatedTokens <= 0) return undefined
  return totals.estimatedTokens / (totals.genMs / 1000)
}

export function formatGenerationSpeed(tokensPerSecond: number): string {
  return tokensPerSecond >= 10 ? String(Math.round(tokensPerSecond)) : tokensPerSecond.toFixed(1)
}

export function formatMetricDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function matchGenerationStat(
  stats: readonly AcpGenerationModelStat[],
  modelId: string,
): AcpGenerationModelStat | undefined {
  const want = normalizeModelKey(modelId)
  return stats.find((s) => normalizeModelKey(s.model) === want)
}

function normalizeModelKey(id: string): string {
  return normalizeCatalogModelId(normalizeAnthropicVersionDots(id.trim())).replace(/^claude-/, '')
}
