import type { IAcpSession } from '../../services/acp/session/acpSessionModel.js'
import { SessionCwdPill } from './SessionCwdPill.js'
import { SessionProviderPill } from './SessionProviderPill.js'
import styles from './agents.module.css'

/**
 * Session-bound context pills. Directory first, provider second; the provider
 * remains when the cwd is the workspace root and therefore needs no badge.
 */
export function SessionContextPills({ session }: { session: IAcpSession }) {
  return (
    <span className={styles['sessionContextPills']} data-testid="acp-session-context-pills">
      <SessionCwdPill session={session} />
      <SessionProviderPill session={session} />
    </span>
  )
}
