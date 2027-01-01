import { Zap } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import { useObservable } from '../useService.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import { formatGenerationSpeed, speedObservableOf } from './generationMetricsUi.js'
import styles from './agents.module.css'

export function GenerationSpeedIndicator({ session }: { session: IAcpSession }) {
  const speed = useObservable(speedObservableOf(session))
  if (speed === undefined) return null
  return (
    <span
      className={styles['generationSpeedInline']}
      data-testid="acp-generation-speed"
      data-tooltip={localize(
        'acp.throughput.indicatorTooltip',
        'Current generation speed (estimated from streamed text)',
      )}
    >
      <Zap size={11} strokeWidth={1.75} aria-hidden="true" />
      {localize('acp.throughput.speed', '{speed} tok/s', {
        speed: formatGenerationSpeed(speed),
      })}
    </span>
  )
}
