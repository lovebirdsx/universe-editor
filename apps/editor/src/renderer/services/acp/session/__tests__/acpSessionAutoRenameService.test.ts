/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for conversation-based session auto-rename: the participant selection
 *  and the service orchestration (live / dormant / history-only / foreign).
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { observableValue } from '@universe-editor/platform'
import type { IAcpSessionHistoryService } from '../acpSessionHistory.js'
import type { IAcpSession, AcpMessage } from '../acpSessionModel.js'
import type { IAcpSessionService } from '../acpSessionService.js'
import type { IAcpSessionTitleService, ConversationTitleResult } from '../acpSessionTitleService.js'
import { AcpForeignWorktreeError } from '../acpErrors.js'
import {
  AUTO_RENAME_MAX_MESSAGES,
  AUTO_RENAME_MAX_MESSAGE_CHARS,
  AUTO_RENAME_MAX_TOTAL_CHARS,
  AcpSessionAutoRenameService,
  buildRecentConversation,
} from '../acpSessionAutoRenameService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

function message(role: AcpMessage['role'], text: string): AcpMessage {
  return { id: `m-${role}-${text.length}`, role, text, blocks: [], streaming: false }
}

function makeSession(
  options: {
    id?: string
    durableId?: string
    title?: string
    messages?: readonly AcpMessage[]
    readOnly?: boolean
    status?: string
    dormant?: boolean
  } = {},
): IAcpSession {
  return {
    id: options.id ?? 'local-1',
    title: options.title ?? 'Old Title',
    readOnly: options.readOnly ?? false,
    sessionIdOnAgent: observableValue('sessionIdOnAgent', options.durableId ?? 'durable-1'),
    messages: observableValue('messages', options.messages ?? []),
    status: observableValue('status', options.status ?? 'idle'),
    isDormant: observableValue('isDormant', options.dormant ?? false),
  } as unknown as IAcpSession
}

function setup(
  options: {
    live?: IAcpSession
    historyTitles?: Record<string, string>
    result?: ConversationTitleResult
    resume?: (sessionId: string, opts?: { activate?: boolean }) => Promise<IAcpSession>
  } = {},
) {
  const sessionsById = new Map<string, IAcpSession>()
  if (options.live !== undefined) {
    sessionsById.set(options.live.id, options.live)
    const durableId = options.live.sessionIdOnAgent.get()
    if (durableId !== undefined) sessionsById.set(durableId, options.live)
  }
  const historyEntries = new Map<string, { title: string }>(
    Object.entries(options.historyTitles ?? { 'durable-1': 'Old Title' }).map(([id, title]) => [
      id,
      { title },
    ]),
  )
  const renameSession = vi.fn(() => true)
  const resumeSession = vi.fn(
    options.resume ?? (async () => Promise.reject(new Error('unexpected resume'))),
  )
  const sessions = {
    getById: (id: string) => sessionsById.get(id),
    resumeSession,
    renameSession,
  } as unknown as IAcpSessionService
  const history = {
    get: (id: string) => historyEntries.get(id),
  } as unknown as IAcpSessionHistoryService
  const generateConversationTitle = vi.fn(
    async () =>
      options.result ?? ({ kind: 'title', title: 'New Title' } as ConversationTitleResult),
  )
  const titleService = { generateConversationTitle } as unknown as IAcpSessionTitleService
  const service = new AcpSessionAutoRenameService(
    sessions,
    history,
    titleService,
    new StubLoggerService(),
  )
  return {
    service,
    renameSession,
    resumeSession,
    generateConversationTitle,
    historyEntries,
    sessionsById,
  }
}

describe('AcpSessionAutoRenameService', () => {
  it('renames a resident live session from its recent messages', async () => {
    const live = makeSession({
      messages: [message('user', 'fix the login page'), message('agent', 'checking auth token')],
    })
    const { service, renameSession, generateConversationTitle } = setup({ live })
    const result = await service.autoRename(live.id)
    expect(result).toEqual({ kind: 'renamed', title: 'New Title', previousTitle: 'Old Title' })
    expect(generateConversationTitle).toHaveBeenCalledWith(
      'User: fix the login page\n\nAssistant: checking auth token',
    )
    expect(renameSession).toHaveBeenCalledWith(live.id, 'New Title')
  })

  it('reads a dormant session without waking it', async () => {
    const live = makeSession({
      status: 'closed',
      dormant: true,
      messages: [message('user', 'still in memory')],
    })
    const { service, renameSession, resumeSession } = setup({ live })
    const result = await service.autoRename(live.id)
    expect(result).toMatchObject({ kind: 'renamed' })
    expect(resumeSession).not.toHaveBeenCalled()
    expect(renameSession).toHaveBeenCalled()
  })

  it('resumes an unloaded history row in the background and renames it', async () => {
    const resumed = makeSession({
      id: 'durable-1',
      durableId: 'durable-1',
      messages: [message('user', 'history only topic')],
    })
    const { service, resumeSession, renameSession } = setup({
      resume: async () => resumed,
    })
    const result = await service.autoRename('durable-1')
    expect(resumeSession).toHaveBeenCalledWith('durable-1', { activate: false })
    expect(result).toMatchObject({ kind: 'renamed' })
    expect(renameSession).toHaveBeenCalledWith('durable-1', 'New Title')
  })

  it('rejects a foreign history row as unavailable', async () => {
    const { service, generateConversationTitle } = setup({
      resume: async (id) =>
        Promise.reject(new AcpForeignWorktreeError(id, 'X:/other', 'X:/current')),
    })
    expect(await service.autoRename('durable-1')).toEqual({ kind: 'unavailable' })
    expect(generateConversationTitle).not.toHaveBeenCalled()
  })

  it('rejects a read-only foreign preview without calling the model', async () => {
    const live = makeSession({ readOnly: true, messages: [message('user', 'hi')] })
    const { service, generateConversationTitle } = setup({ live })
    expect(await service.autoRename(live.id)).toEqual({ kind: 'unavailable' })
    expect(generateConversationTitle).not.toHaveBeenCalled()
  })

  it('returns unavailable for an unknown history id', async () => {
    const { service, resumeSession } = setup({ historyTitles: {} })
    expect(await service.autoRename('missing')).toEqual({ kind: 'unavailable' })
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('returns load-failed when resume fails for a non-foreign reason', async () => {
    const { service } = setup({
      resume: async () => Promise.reject(new Error('agent crashed')),
    })
    expect(await service.autoRename('durable-1')).toEqual({ kind: 'load-failed' })
  })

  it('returns no-content when there is no usable message text', async () => {
    const live = makeSession({
      messages: [message('thought', 'internal'), message('user', '   '), message('agent', '')],
    })
    const { service, generateConversationTitle, renameSession } = setup({ live })
    expect(await service.autoRename(live.id)).toEqual({ kind: 'no-content' })
    expect(generateConversationTitle).not.toHaveBeenCalled()
    expect(renameSession).not.toHaveBeenCalled()
  })

  it('passes through no-model and failed generation results', async () => {
    const live = makeSession({ messages: [message('user', 'topic')] })
    const noModel = setup({ live, result: { kind: 'no-model' } })
    expect(await noModel.service.autoRename(live.id)).toEqual({ kind: 'no-model' })
    expect(noModel.renameSession).not.toHaveBeenCalled()

    const failed = setup({ live, result: { kind: 'failed' } })
    expect(await failed.service.autoRename(live.id)).toEqual({ kind: 'failed' })
    expect(failed.renameSession).not.toHaveBeenCalled()
  })

  it('returns unchanged without renaming when the title matches', async () => {
    const live = makeSession({ messages: [message('user', 'topic')] })
    const { service, renameSession } = setup({
      live,
      result: { kind: 'title', title: 'Old Title' },
    })
    expect(await service.autoRename(live.id)).toEqual({ kind: 'unchanged', title: 'Old Title' })
    expect(renameSession).not.toHaveBeenCalled()
  })

  it('returns unavailable when renameSession rejects the target', async () => {
    const live = makeSession({ messages: [message('user', 'topic')] })
    const { service, renameSession } = setup({ live })
    renameSession.mockReturnValue(false)
    expect(await service.autoRename(live.id)).toEqual({ kind: 'unavailable' })
  })

  it('tracks pending ids and dedupes concurrent calls', async () => {
    let resolveTitle!: (result: ConversationTitleResult) => void
    const live = makeSession({ messages: [message('user', 'topic')] })
    const { service, generateConversationTitle } = setup({ live })
    generateConversationTitle.mockImplementation(
      () =>
        new Promise<ConversationTitleResult>((resolve) => {
          resolveTitle = resolve
        }),
    )

    const first = service.autoRename(live.id)
    expect(service.pending.get().has('durable-1')).toBe(true)
    expect(await service.autoRename(live.id)).toEqual({ kind: 'in-progress' })
    expect(generateConversationTitle).toHaveBeenCalledTimes(1)

    resolveTitle({ kind: 'title', title: 'New Title' })
    expect(await first).toMatchObject({ kind: 'renamed' })
    expect(service.pending.get().size).toBe(0)
  })
})

describe('buildRecentConversation', () => {
  it('keeps only non-empty user and assistant text', () => {
    const out = buildRecentConversation([
      message('user', '  hi  '),
      message('thought', 'secret reasoning'),
      message('agent', ''),
      message('agent', 'ok'),
    ])
    expect(out).toBe('User: hi\n\nAssistant: ok')
  })

  it('keeps only the most recent messages', () => {
    const messages = Array.from({ length: AUTO_RENAME_MAX_MESSAGES + 5 }, (_, i) =>
      message('user', `m${i}`),
    )
    const out = buildRecentConversation(messages)
    expect(out).toContain('User: m5')
    expect(out).toContain('User: m24')
    expect(out).not.toContain('User: m4')
    expect(out).not.toContain('User: m0')
  })

  it('clips an over-long message', () => {
    const out = buildRecentConversation([message('user', 'x'.repeat(2000))])
    expect(out).toBe(`User: ${'x'.repeat(AUTO_RENAME_MAX_MESSAGE_CHARS)}`)
  })

  it('keeps the newest messages under the total cap', () => {
    const messages = Array.from({ length: 10 }, (_, i) =>
      message('user', `${i}`.repeat(AUTO_RENAME_MAX_MESSAGE_CHARS)),
    )
    const out = buildRecentConversation(messages)
    expect(out.length).toBeLessThanOrEqual(AUTO_RENAME_MAX_TOTAL_CHARS)
    expect(out).toContain(`User: ${'9'.repeat(50)}`)
    expect(out).not.toContain(`User: ${'4'.repeat(50)}`)
  })
})
