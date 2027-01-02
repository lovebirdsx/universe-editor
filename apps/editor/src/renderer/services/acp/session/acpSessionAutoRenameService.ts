/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionAutoRenameService — rename a session from the current topic of its
 *  recent conversation via the session-title model. Reads messages straight
 *  from a resident session (including dormant ones, without waking them) and
 *  replays an unloaded history row through resumeSession({ activate: false })
 *  when necessary. Concurrent requests for one session are deduped and exposed
 *  through `pending` for the session list.
 *--------------------------------------------------------------------------------------------*/

import {
  ILoggerService,
  InstantiationType,
  createDecorator,
  createNamedLogger,
  observableValue,
  registerSingleton,
  type ILogger,
  type IObservable,
  type ISettableObservable,
} from '@universe-editor/platform'
import type { IAcpSession } from './acpSessionModel.js'
import type { AcpMessage } from './acpSessionModel.js'
import { AcpForeignWorktreeError } from './acpErrors.js'
import { IAcpSessionHistoryService } from './acpSessionHistory.js'
import { IAcpSessionService } from './acpSessionService.js'
import { isResidentLive } from './acpSessionStatus.js'
import { resolveLiveSessionTitle } from './acpSessionTitle.js'
import { IAcpSessionTitleService } from './acpSessionTitleService.js'

export const AUTO_RENAME_MAX_MESSAGES = 20
export const AUTO_RENAME_MAX_MESSAGE_CHARS = 1500
export const AUTO_RENAME_MAX_TOTAL_CHARS = 8000

export type AcpSessionAutoRenameResult =
  | { readonly kind: 'renamed'; readonly title: string; readonly previousTitle: string }
  | { readonly kind: 'unchanged'; readonly title: string }
  | { readonly kind: 'no-model' }
  | { readonly kind: 'no-content' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'load-failed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'in-progress' }

export interface IAcpSessionAutoRenameService {
  readonly _serviceBrand: undefined
  /** Session ids (durable id, falling back to local id) with a rename in flight. */
  readonly pending: IObservable<ReadonlySet<string>>
  autoRename(sessionId: string): Promise<AcpSessionAutoRenameResult>
}

export const IAcpSessionAutoRenameService = createDecorator<IAcpSessionAutoRenameService>(
  'acpSessionAutoRenameService',
)

export class AcpSessionAutoRenameService implements IAcpSessionAutoRenameService {
  declare readonly _serviceBrand: undefined

  private readonly _logger: ILogger
  private readonly _pendingSettable: ISettableObservable<ReadonlySet<string>> = observableValue(
    'acpSessionAutoRename.pending',
    new Set<string>(),
  )
  readonly pending: IObservable<ReadonlySet<string>> = this._pendingSettable
  private readonly _inFlight = new Map<string, Promise<AcpSessionAutoRenameResult>>()

  constructor(
    @IAcpSessionService private readonly _sessions: IAcpSessionService,
    @IAcpSessionHistoryService private readonly _history: IAcpSessionHistoryService,
    @IAcpSessionTitleService private readonly _titleService: IAcpSessionTitleService,
    @ILoggerService loggerService: ILoggerService,
  ) {
    this._logger = createNamedLogger(loggerService, {
      id: 'acp.sessionAutoRename',
      name: 'ACP Session Auto Rename',
    })
  }

  async autoRename(sessionId: string): Promise<AcpSessionAutoRenameResult> {
    const live = this._sessions.getById(sessionId)
    if (live?.readOnly) return { kind: 'unavailable' }
    const durableId = live?.sessionIdOnAgent.get() ?? sessionId
    if (this._inFlight.has(durableId)) return { kind: 'in-progress' }
    const promise = this._autoRenameInner(sessionId, durableId, live)
    this._inFlight.set(durableId, promise)
    this._setPending(durableId, true)
    try {
      return await promise
    } finally {
      this._inFlight.delete(durableId)
      this._setPending(durableId, false)
    }
  }

  private async _autoRenameInner(
    sessionId: string,
    durableId: string,
    live: IAcpSession | undefined,
  ): Promise<AcpSessionAutoRenameResult> {
    let session: IAcpSession
    if (live && !live.readOnly && isResidentLive(live)) {
      session = live
    } else {
      if (!this._history.get(durableId)) return { kind: 'unavailable' }
      try {
        session = await this._sessions.resumeSession(durableId, { activate: false })
      } catch (err) {
        if (err instanceof AcpForeignWorktreeError) return { kind: 'unavailable' }
        this._logger.warn(
          `failed to load session ${durableId} for auto rename: ${(err as Error).message}`,
        )
        return { kind: 'load-failed' }
      }
      if (session.readOnly) return { kind: 'unavailable' }
    }

    const transcript = buildRecentConversation(session.messages.get())
    if (transcript.length === 0) return { kind: 'no-content' }

    const previousTitle =
      resolveLiveSessionTitle(this._history, this._sessions, sessionId) ?? session.title
    const result =
      session.cwd !== undefined
        ? await this._titleService.generateConversationTitle(transcript, {
            workspaceContext: {
              cwd: session.cwd,
              ...(session.authority !== undefined ? { authority: session.authority } : {}),
            },
          })
        : await this._titleService.generateConversationTitle(transcript)
    if (result.kind === 'no-model' || result.kind === 'failed') return result
    if (result.title === previousTitle) return { kind: 'unchanged', title: result.title }
    if (!this._sessions.renameSession(sessionId, result.title)) return { kind: 'unavailable' }
    return { kind: 'renamed', title: result.title, previousTitle }
  }

  private _setPending(sessionId: string, active: boolean): void {
    const next = new Set(this._pendingSettable.get())
    if (active) next.add(sessionId)
    else next.delete(sessionId)
    this._pendingSettable.set(next, undefined)
  }
}

/**
 * Build the conversation excerpt sent to the title model: recent user/assistant
 * text only (no thoughts, no tool calls), per-message and total clipped while
 * keeping the newest messages.
 */
export function buildRecentConversation(messages: readonly AcpMessage[]): string {
  const usable: { role: 'user' | 'agent'; text: string }[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'agent') continue
    const text = message.text.trim()
    if (text.length > 0) usable.push({ role: message.role, text })
  }
  const recent = usable.slice(-AUTO_RENAME_MAX_MESSAGES)
  const kept: { role: 'user' | 'agent'; text: string }[] = []
  let total = 0
  for (let i = recent.length - 1; i >= 0; i--) {
    const message = recent[i]!
    const clipped = message.text.slice(0, AUTO_RENAME_MAX_MESSAGE_CHARS)
    const label = message.role === 'user' ? 'User' : 'Assistant'
    const entryLength = label.length + 2 + clipped.length + (kept.length > 0 ? 2 : 0)
    if (total + entryLength > AUTO_RENAME_MAX_TOTAL_CHARS) break
    total += entryLength
    kept.push({ role: message.role, text: clipped })
  }
  return kept
    .reverse()
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
    .join('\n\n')
}

registerSingleton(
  IAcpSessionAutoRenameService,
  AcpSessionAutoRenameService,
  InstantiationType.Delayed,
)
