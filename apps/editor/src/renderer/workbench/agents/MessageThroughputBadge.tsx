import { Zap } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { useObservable } from '../useService.js'
import type { AcpMessage, AcpMessageMetrics } from '../../services/acp/session/acpSession.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import {
  formatGenerationSpeed,
  formatMetricDuration,
  messageLiveSpeedObservable,
} from './generationMetricsUi.js'
import styles from './agents.module.css'

export function MessageThroughputBadge({
  message,
  session,
}: {
  message: AcpMessage
  session: IAcpSession
}) {
  const liveSpeed = useObservable(messageLiveSpeedObservable(session, message.id))
  const metrics = message.metrics
  const active = message.streaming === true || message.live === true
  const live = active && liveSpeed !== undefined
  const settledSpeed = !live ? metrics?.tokensPerSecond : undefined
  const pending = !live && settledSpeed === undefined && active
  if (!live && settledSpeed === undefined && !pending) return null
  const partial = !live && metrics?.partial === true
  const speed = live ? liveSpeed : settledSpeed
  const tooltip = live || pending ? liveTooltip() : settledTooltip(metrics!)
  const className = [
    styles['throughputBadge'],
    partial ? styles['throughputBadgePartial'] : '',
    pending ? styles['throughputBadgePending'] : '',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <span
      className={className}
      data-testid="acp-message-throughput"
      data-tooltip={tooltip}
      data-pending={pending ? 'true' : undefined}
    >
      <Zap size={11} strokeWidth={1.75} aria-hidden="true" />
      <span className={styles['throughputBadgeApprox']}>≈</span>
      <span className={styles['throughputBadgeValue']}>
        {speed !== undefined ? formatGenerationSpeed(speed) : '0'}
      </span>
      <span className={styles['throughputBadgeUnit']}>tok/s</span>
    </span>
  )
}

function liveTooltip(): string {
  return localize(
    'acp.throughput.tooltip.live',
    'Current generation speed (estimated from streamed text)',
  )
}

function settledTooltip(metrics: AcpMessageMetrics): string {
  const base =
    metrics.ttftMs !== undefined
      ? localize(
          'acp.throughput.tooltip',
          'TTFT {ttft} · generated {gen} · ≈{tokens} tokens (estimated)',
          {
            ttft: formatMetricDuration(metrics.ttftMs),
            gen: formatMetricDuration(metrics.genMs),
            tokens: metrics.estimatedTokens,
          },
        )
      : localize(
          'acp.throughput.tooltip.noTtft',
          'Generated {gen} · ≈{tokens} tokens (estimated)',
          {
            gen: formatMetricDuration(metrics.genMs),
            tokens: metrics.estimatedTokens,
          },
        )
  if (metrics.partial !== true) return base
  return `${base} · ${localize('acp.throughput.tooltip.partial', 'interrupted')}`
}
