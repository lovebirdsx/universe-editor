import { observableValue } from '@universe-editor/platform'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import { useObservable } from '../useService.js'

const EMPTY_QUEUED_MESSAGE_IDS = observableValue<ReadonlySet<string>>(
  'acp.chat.emptyQueuedPromptMessageIds',
  new Set(),
)

export function useQueuedPromptMessageIds(session: IAcpSession): ReadonlySet<string> {
  return useObservable(session.queuedPromptMessageIds ?? EMPTY_QUEUED_MESSAGE_IDS)
}
