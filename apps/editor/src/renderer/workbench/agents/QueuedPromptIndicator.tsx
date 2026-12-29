import { Loader2 } from 'lucide-react'
import { localize } from '@universe-editor/platform'
import styles from './agents.module.css'

export function QueuedPromptIndicator() {
  return (
    <div
      className={styles['userMessageQueued']}
      data-testid="acp-user-message-queued"
      role="status"
    >
      <Loader2 size={12} strokeWidth={1.75} className={styles['spin']} aria-hidden="true" />
      <span>{localize('acp.userMessage.queued', 'Waiting to send…')}</span>
    </div>
  )
}
