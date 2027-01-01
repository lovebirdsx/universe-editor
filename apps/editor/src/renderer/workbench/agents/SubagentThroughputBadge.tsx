import { useRef } from 'react'
import { Zap } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { useObservable } from '../useService.js'
import type { AcpToolCall } from '../../services/acp/session/acpSessionService.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import {
  aggregateSpeed,
  formatGenerationSpeed,
  formatMetricDuration,
  subagentLiveSpeedObservable,
} from './generationMetricsUi.js'
import { isSubagentRunActive } from './toolCallDisplay.js'
import styles from './agents.module.css'

export function SubagentThroughputBadge({
  call,
  session,
}: {
  call: AcpToolCall
  session: IAcpSession | undefined
}) {
  const liveSpeed = useObservable(subagentLiveSpeedObservable(session, call.id))
  // Live speed drops to undefined at every segment boundary (child tool call,
  // trailing-window gap), which made the badge blink off/back while the run is
  // still going. Hold the last live value for the duration of the run, and keep
  // the last shown figure rather than blanking during gaps.
  const lastLiveSpeed = useRef<number | undefined>(undefined)
  const lastSpeed = useRef<number | undefined>(undefined)
  if (call.subagent !== true) return null
  if (liveSpeed !== undefined) lastLiveSpeed.current = liveSpeed
  const running = isSubagentRunActive(call)
  const totals = call.throughput
  const settledSpeed = totals !== undefined ? aggregateSpeed(totals) : undefined
  const heldLive = liveSpeed ?? (running ? lastLiveSpeed.current : undefined)
  const speed = heldLive ?? settledSpeed ?? lastSpeed.current
  if (speed === undefined) return null
  lastSpeed.current = speed
  const live = heldLive !== undefined
  const tooltip = live
    ? localize(
        'acp.throughput.tooltip.live',
        'Current generation speed (estimated from streamed text)',
      )
    : localize(
        'acp.throughput.tooltip.subagent',
        'Total generated {gen} · ≈{tokens} tokens (estimated)',
        {
          gen: formatMetricDuration(totals?.genMs ?? 0),
          tokens: totals?.estimatedTokens ?? 0,
        },
      )
  return (
    <span
      className={styles['subagentThroughputBadge']}
      data-testid="acp-subagent-throughput"
      data-tooltip={tooltip}
    >
      <Zap size={11} strokeWidth={1.75} aria-hidden="true" />
      <span className={styles['throughputBadgeApprox']}>≈</span>
      <span className={styles['throughputBadgeValue']}>{formatGenerationSpeed(speed)}</span>
      <span className={styles['throughputBadgeUnit']}>tok/s</span>
    </span>
  )
}
