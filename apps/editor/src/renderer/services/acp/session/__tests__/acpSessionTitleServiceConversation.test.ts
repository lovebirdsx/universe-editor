/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for conversation-based session title generation (generateConversationTitle).
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import type {
  IAiModelService,
  ICommandService,
  INotificationService,
  IStorageService,
} from '@universe-editor/platform'
import { AcpSessionTitleService, buildConversationTitlePrompt } from '../acpSessionTitleService.js'
import { StubLoggerService } from '../../../../__tests__/_helpers/stubLoggerService.js'

function makeService(options: {
  modelId?: string
  hasModel?: boolean
  reply?: string
  fail?: Error
  modelMaxTokens?: number
}) {
  const sendRequest = vi.fn(() => {
    if (options.fail !== undefined) throw options.fail
    const reply = options.reply ?? ''
    return {
      stream: (async function* () {
        yield { type: 'text' as const, value: reply }
      })(),
      result: Promise.resolve({}),
    }
  })
  const aiModel = {
    getSessionTitleModelId: vi.fn(async () => options.modelId),
    hasModel: vi.fn(async () => options.hasModel ?? true),
    getModelConfiguration: vi.fn(async () =>
      options.modelMaxTokens === undefined ? {} : { maxTokens: options.modelMaxTokens },
    ),
    sendRequest,
  } as unknown as IAiModelService
  const service = new AcpSessionTitleService(
    aiModel,
    new StubLoggerService(),
    {} as INotificationService,
    {} as IStorageService,
    {} as ICommandService,
  )
  return { service, sendRequest }
}

describe('buildConversationTitlePrompt', () => {
  it('wraps the transcript with an explicit Title cue', () => {
    expect(buildConversationTitlePrompt('User: hi\n\nAssistant: hello')).toBe(
      'Recent conversation:\nUser: hi\n\nAssistant: hello\n\nTitle:',
    )
  })
})

describe('AcpSessionTitleService.generateConversationTitle', () => {
  it('returns no-model when no session-title model is configured', async () => {
    const { service, sendRequest } = makeService({})
    expect(await service.generateConversationTitle('User: hi')).toEqual({ kind: 'no-model' })
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it('returns no-model when the configured model is unavailable', async () => {
    const { service, sendRequest } = makeService({ modelId: 'm1', hasModel: false })
    expect(await service.generateConversationTitle('User: hi')).toEqual({ kind: 'no-model' })
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it('requests a title with the session-title options and sanitizes the reply', async () => {
    const { service, sendRequest } = makeService({ modelId: 'm1', reply: '"Fix login flow"' })
    expect(await service.generateConversationTitle('User: fix login')).toEqual({
      kind: 'title',
      title: 'Fix login flow',
    })
    expect(sendRequest).toHaveBeenCalledTimes(1)
    const calls = sendRequest.mock.calls as unknown as [unknown, Record<string, unknown>][]
    const [messages, requestOptions] = calls[0]!
    expect(requestOptions).toMatchObject({
      modelId: 'm1',
      maxTokens: 32,
      temperature: 0.2,
      purpose: 'session-title',
    })
    expect(JSON.stringify(messages)).toContain('Recent conversation:\\nUser: fix login')
  })

  it('uses a configured per-model maxTokens instead of the default title budget', async () => {
    const { service, sendRequest } = makeService({
      modelId: 'm1',
      reply: 'Fix login flow',
      modelMaxTokens: 512,
    })
    expect(await service.generateConversationTitle('User: fix login')).toEqual({
      kind: 'title',
      title: 'Fix login flow',
    })
    const calls = sendRequest.mock.calls as unknown as [unknown, Record<string, unknown>][]
    expect(calls[0]?.[1]).toMatchObject({ modelId: 'm1', maxTokens: 512 })
  })

  it('returns failed when the transcript is empty', async () => {
    const { service, sendRequest } = makeService({ modelId: 'm1', reply: 'x' })
    expect(await service.generateConversationTitle('   ')).toEqual({ kind: 'failed' })
    expect(sendRequest).not.toHaveBeenCalled()
  })

  it('returns failed when the request errors', async () => {
    const { service } = makeService({ modelId: 'm1', fail: new Error('boom') })
    expect(await service.generateConversationTitle('User: hi')).toEqual({ kind: 'failed' })
  })

  it('returns failed when the model replies with an unusable title', async () => {
    const { service } = makeService({ modelId: 'm1', reply: '   \n  ' })
    expect(await service.generateConversationTitle('User: hi')).toEqual({ kind: 'failed' })
  })
})
