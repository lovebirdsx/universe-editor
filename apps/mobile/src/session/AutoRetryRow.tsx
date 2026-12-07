import { RotateCcw } from 'lucide-react'
import { strings } from '../strings.js'

/**
 * Compact marker for the recovery machinery's automatic continuation. Same
 * contract as the desktop row: one status line, the sent text only in the
 * tooltip.
 */
export function AutoRetryRow({ text }: { readonly text: string }) {
  return (
    <div
      className="timeline-auto-retry"
      data-testid="timeline-auto-retry"
      data-role="auto-retry"
      title={text}
    >
      <RotateCcw size={14} className="timeline-auto-retry__icon" aria-hidden="true" />
      <span className="timeline-auto-retry__label">{strings.autoRetry}</span>
    </div>
  )
}
