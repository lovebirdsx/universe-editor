/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Session-editor context helpers shared by the "new session in current editor"
 *  action (execution) and the editor title bar (presentation): both must agree
 *  on which agent / cwd a session editor inherits.
 *--------------------------------------------------------------------------------------------*/

import type { IEditorGroup } from '@universe-editor/platform'
import { AcpSessionEditorInput } from './acpSessionEditorInput.js'
import type { IAcpSessionService } from './acpSessionService.js'
import type { IAcpSessionHistoryService } from './acpSessionHistory.js'
import type { IAcpAgentRegistry } from '../acpAgentRegistry.js'

export function resolveSessionEditorAgentId(
  editor: IEditorGroup['activeEditor'],
  sessions: IAcpSessionService,
): string | undefined {
  if (editor instanceof AcpSessionEditorInput) {
    return editor.agentId ?? sessions.getById(editor.sessionId)?.agentId
  }
  return sessions.activeSession.get()?.agentId
}

/** Live session cwd first, history row (keyed by the durable agent id) as the
 *  fallback for a restored tab that is not live yet. Deliberately no
 *  activeSession fallback for non-session editors — unlike agentId, a plain
 *  file tab has no session cwd to inherit, so the new session keeps the
 *  workspace root. */
export function resolveSessionEditorCwd(
  editor: IEditorGroup['activeEditor'],
  sessions: IAcpSessionService,
  history: IAcpSessionHistoryService,
): string | undefined {
  if (editor instanceof AcpSessionEditorInput) {
    const live = sessions.getById(editor.sessionId)
    const historyId = live?.sessionIdOnAgent.get() ?? editor.sessionId
    return live?.cwd ?? history.get(historyId)?.cwd
  }
  return undefined
}

export function resolveAgentDisplayName(
  registry: IAcpAgentRegistry | undefined,
  agentId: string | undefined,
): string | undefined {
  if (agentId === undefined) return undefined
  if (registry === undefined) return agentId
  try {
    return registry.get(agentId).name
  } catch {
    return agentId
  }
}
