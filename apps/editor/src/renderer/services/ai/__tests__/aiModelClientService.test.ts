/*---------------------------------------------------------------------------------------------
 *  Tests for AiModelClientService — the renderer half of the chain: requestId-keyed
 *  chunk events reassembled into a clean AsyncIterable, cancellation routed back to
 *  main, serialized errors revived, and the active model selections proxied to main
 *  (persisted in aiSettings.json). Stubs the main transport.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  CancellationTokenSource,
  Emitter,
  Event,
  getTextResponse,
  transformErrorForSerialization,
  AiMessageRole,
  REMOTE_SCHEME,
  URI,
  type AiAccountUsage,
  type AiConfigLayer,
  type AiLayerSettings,
  type AiMessage,
  type AiModelConfiguration,
  type AiModelKnowledge,
  type AiProviderEntry,
  type AiProviderIssue,
  type AiProviderVerifyResult,
  type AiRateTableSnapshot,
  type AiRequestOptions,
  type AiSettingsTarget,
  type AiWorkspaceContext,
  type IDisposable,
  type IRecentWorkspace,
  type IWorkspace,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { AiModelClientService } from '../aiModelClientService.js'
import type {
  AiActiveModelChangeEvent,
  AiChunkEvent,
  AiEndEvent,
  AiMessageDto,
  IAiModelMainService,
} from '../../../../shared/ipc/aiModelService.js'
import type { AiActiveModelKind } from '@universe-editor/platform'

class FakeWorkspace implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  readonly onDidChangeWorkspaceEmitter = new Emitter<IWorkspace | null>()
  readonly onDidChangeWorkspace = this.onDidChangeWorkspaceEmitter.event
  readonly onDidChangeRecent = Event.None
  readonly recent: readonly IRecentWorkspace[] = []
  readonly whenReady = Promise.resolve()
  current: IWorkspace | null = null
  openFolder = vi.fn(async () => {})
  closeFolder = vi.fn(async () => {})
  removeRecent = vi.fn(async () => {})
  clearRecent = vi.fn(async () => {})

  setFolder(folder: URI | null): void {
    this.current = folder ? { folder, name: 'workspace' } : null
    this.onDidChangeWorkspaceEmitter.fire(this.current)
  }
}

class FakeMain implements IAiModelMainService {
  declare readonly _serviceBrand: undefined

  readonly onDidEmitChunkEmitter = new Emitter<AiChunkEvent>()
  readonly onDidEndRequestEmitter = new Emitter<AiEndEvent>()
  readonly onDidChangeModelsEmitter = new Emitter<void>()
  readonly onDidChangeActiveModelEmitter = new Emitter<AiActiveModelChangeEvent>()
  readonly onDidChangeLayerEmitter = new Emitter<void>()
  readonly onDidChangeRemoteEmitter = new Emitter<void>()

  // Wrap the chunk/end events so tests can observe whether the transport
  // subscriptions a request creates get disposed.
  readonly transportSubs: { disposed: boolean }[] = []
  private _wrapEvent<T>(event: (listener: (e: T) => void) => IDisposable) {
    return (listener: (e: T) => void): IDisposable => {
      const inner = event(listener)
      const tracked = {
        disposed: false,
        dispose() {
          if (!tracked.disposed) {
            tracked.disposed = true
            inner.dispose()
          }
        },
      }
      this.transportSubs.push(tracked)
      return tracked
    }
  }
  readonly onDidEmitChunk = this._wrapEvent(this.onDidEmitChunkEmitter.event)
  readonly onDidEndRequest = this._wrapEvent(this.onDidEndRequestEmitter.event)

  readonly onDidChangeModels = this.onDidChangeModelsEmitter.event
  readonly onDidChangeActiveModel = this.onDidChangeActiveModelEmitter.event
  readonly onDidChangeLayer = this.onDidChangeLayerEmitter.event
  readonly onDidChangeRemote = this.onDidChangeRemoteEmitter.event

  startedRequestId: string | undefined
  startedRequestContext: AiWorkspaceContext | undefined
  cancelledRequestId: string | undefined
  providers: readonly AiProviderEntry[] = []
  activeModelCalls: Array<{
    kind: AiActiveModelKind
    context: AiWorkspaceContext | undefined
  }> = []
  activeModelTargets: Array<{
    kind: AiActiveModelKind
    modelId: string | undefined
    target: AiSettingsTarget | undefined
  }> = []
  layerSettingsCalls: Array<{ layer: AiConfigLayer; context: AiWorkspaceContext | undefined }> = []
  modelConfigContexts: Array<AiWorkspaceContext | undefined> = []
  modelConfigTargets: Array<{ modelId: string; target: AiSettingsTarget | undefined }> = []
  readonly activeModels: {
    chat?: string
    inlineCompletion?: string
    commit?: string
    sessionTitle?: string
  } = {}

  getModels() {
    return Promise.resolve([])
  }
  selectModels() {
    return Promise.resolve([])
  }
  hasModel() {
    return Promise.resolve(true)
  }
  computeTokenLength() {
    return Promise.resolve(0)
  }
  getActiveModel(
    kind: AiActiveModelKind,
    context?: AiWorkspaceContext,
  ): Promise<string | undefined> {
    this.activeModelCalls.push({ kind, context })
    return Promise.resolve(this.activeModels[kind])
  }
  setActiveModel(
    kind: AiActiveModelKind,
    modelId: string | undefined,
    target?: AiSettingsTarget,
  ): Promise<void> {
    this.activeModelTargets.push({ kind, modelId, target })
    if (target === undefined || target.layer === 'global') {
      if (modelId === undefined) delete this.activeModels[kind]
      else this.activeModels[kind] = modelId
      this.onDidChangeActiveModelEmitter.fire({ kind })
    }
    this.onDidChangeLayerEmitter.fire()
    return Promise.resolve()
  }
  getLayerSettings(layer: AiConfigLayer, context?: AiWorkspaceContext): Promise<AiLayerSettings> {
    this.layerSettingsCalls.push({ layer, context })
    return Promise.resolve({
      layer,
      activeModels: {},
      modelSettings: {},
      effectiveActiveModels: {},
      effectiveModelSettings: {},
      modelSettingSources: {},
    })
  }
  startRequest(
    requestId: string,
    _messages: readonly AiMessageDto[],
    _options: AiRequestOptions,
    context?: AiWorkspaceContext,
  ): Promise<void> {
    this.startedRequestId = requestId
    this.startedRequestContext = context
    return Promise.resolve()
  }
  cancelRequest(requestId: string): Promise<void> {
    this.cancelledRequestId = requestId
    return Promise.resolve()
  }
  getModelConfiguration(
    _modelId: string,
    context?: AiWorkspaceContext,
  ): Promise<AiModelConfiguration> {
    this.modelConfigContexts.push(context)
    return Promise.resolve({})
  }
  setModelConfiguration(
    modelId: string,
    _config: AiModelConfiguration,
    target?: AiSettingsTarget,
  ): Promise<void> {
    this.modelConfigTargets.push({ modelId, target })
    this.onDidChangeLayerEmitter.fire()
    return Promise.resolve()
  }
  getProviders(): Promise<readonly AiProviderEntry[]> {
    return Promise.resolve(this.providers)
  }
  updateProviders(providers: readonly AiProviderEntry[]): Promise<void> {
    this.providers = providers
    return Promise.resolve()
  }
  getModelKnowledge(): Promise<Readonly<Record<string, AiModelKnowledge>>> {
    return Promise.resolve({})
  }
  getUserModelKnowledge(): Promise<Readonly<Record<string, AiModelKnowledge>>> {
    return Promise.resolve({})
  }
  updateModelKnowledge(): Promise<void> {
    return Promise.resolve()
  }
  updateModelKnowledgeAndProviders(): Promise<void> {
    return Promise.resolve()
  }
  getProviderIssues(): Promise<readonly AiProviderIssue[]> {
    return Promise.resolve([])
  }
  isLegacySettingsFormat(): Promise<boolean> {
    return Promise.resolve(false)
  }
  verifyProvider(): Promise<AiProviderVerifyResult> {
    return Promise.resolve({ ok: true, modelCount: 0 })
  }
  setApiKey(): Promise<void> {
    return Promise.resolve()
  }
  deleteApiKey(): Promise<void> {
    return Promise.resolve()
  }
  hasApiKey(): Promise<boolean> {
    return Promise.resolve(false)
  }
  getRateTables(): Promise<readonly AiRateTableSnapshot[]> {
    return Promise.resolve([])
  }
  getAccountUsage(): Promise<AiAccountUsage | undefined> {
    return Promise.resolve(undefined)
  }
  refreshRemote(): Promise<void> {
    return Promise.resolve()
  }
}

const userMsg: readonly AiMessage[] = [
  { role: AiMessageRole.User, content: [{ type: 'text', value: 'hi' }] },
]

function flush() {
  return new Promise((r) => setTimeout(r, 0))
}

describe('AiModelClientService', () => {
  it('proxies the active chat model id to main (persisted in aiSettings.json)', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    expect(await client.getActiveModelId()).toBeUndefined()

    await client.setActiveModelId('openai/default/gpt-4o')
    expect(await client.getActiveModelId()).toBe('openai/default/gpt-4o')
    expect(main.activeModels.chat).toBe('openai/default/gpt-4o')

    await client.setActiveModelId(undefined)
    expect(main.activeModels.chat).toBeUndefined()
    expect(await client.getActiveModelId()).toBeUndefined()
    client.dispose()
  })

  it('proxies the inline-completion model id to main, independent of chat', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    await client.setInlineCompletionModelId('ollama/default/qwen2.5-coder')
    expect(await client.getInlineCompletionModelId()).toBe('ollama/default/qwen2.5-coder')
    expect(main.activeModels.inlineCompletion).toBe('ollama/default/qwen2.5-coder')
    // The chat slot is untouched.
    expect(await client.getActiveModelId()).toBeUndefined()
    client.dispose()
  })

  it('dispatches main change events to the matching facade event by kind', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())
    let chat = 0
    let inline = 0
    client.onDidChangeActiveModel(() => chat++)
    client.onDidChangeInlineCompletionModel(() => inline++)

    main.onDidChangeActiveModelEmitter.fire({ kind: 'chat' })
    expect(chat).toBe(1)
    expect(inline).toBe(0)

    main.onDidChangeActiveModelEmitter.fire({ kind: 'inlineCompletion' })
    expect(chat).toBe(1)
    expect(inline).toBe(1)
    client.dispose()
  })

  it('reassembles chunk events keyed by requestId into a clean stream', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    await flush()
    const id = main.startedRequestId!

    main.onDidEmitChunkEmitter.fire({ requestId: id, chunk: { type: 'text', value: 'Hel' } })
    main.onDidEmitChunkEmitter.fire({ requestId: 'other', chunk: { type: 'text', value: 'X' } })
    main.onDidEmitChunkEmitter.fire({ requestId: id, chunk: { type: 'text', value: 'lo' } })
    main.onDidEndRequestEmitter.fire({ requestId: id })

    const text = await getTextResponse(response)
    expect(text).toBe('Hello')
    client.dispose()
  })

  it('routes cancellation back to main with the same requestId', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    await flush()
    const id = main.startedRequestId!

    token.cancel()
    expect(main.cancelledRequestId).toBe(id)

    // End the request so the stream settles and no rejection leaks.
    main.onDidEndRequestEmitter.fire({ requestId: id })
    await getTextResponse(response)
    client.dispose()
  })

  it('revives a serialized error from the end event into the result rejection', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    await flush()
    const id = main.startedRequestId!

    main.onDidEndRequestEmitter.fire({
      requestId: id,
      error: transformErrorForSerialization(new Error('upstream failed')),
    })

    await expect(response.result).rejects.toThrow('upstream failed')
    client.dispose()
  })

  // Regression: a window reload with a request still in flight reported the
  // chunk/end/cancel subscriptions as leaked disposables — they must be rooted
  // under the client so disposing it (or the singleton root) releases them.
  it('releases transport subscriptions of an in-flight request on dispose', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    response.result.catch(() => undefined)
    await flush()
    expect(main.transportSubs.length).toBe(2)
    expect(main.transportSubs.every((s) => !s.disposed)).toBe(true)

    // No end event: the request is still in flight when the owner goes away.
    client.dispose()
    expect(main.transportSubs.every((s) => s.disposed)).toBe(true)
  })

  it('drops the request subscriptions from the client store once the stream ends', async () => {
    const main = new FakeMain()
    const client = new AiModelClientService(main, new FakeWorkspace())
    const storeSize = () =>
      (client as unknown as { _store: { _toDispose: Set<IDisposable> } })._store._toDispose.size
    const before = storeSize()

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    await flush()
    expect(storeSize()).toBe(before + 1)

    main.onDidEndRequestEmitter.fire({ requestId: main.startedRequestId! })
    await getTextResponse(response)
    expect(main.transportSubs.every((s) => s.disposed)).toBe(true)
    expect(storeSize()).toBe(before)
    client.dispose()
  })

  it('attaches the current workspace as default context and lets an explicit context override it', async () => {
    const main = new FakeMain()
    const workspace = new FakeWorkspace()
    const folder = URI.file('/work/project')
    workspace.current = { folder, name: 'project' }
    const client = new AiModelClientService(main, workspace)

    await client.getActiveModel('chat')
    expect(main.activeModelCalls.at(-1)).toEqual({
      kind: 'chat',
      context: { cwd: '/work/project' },
    })

    await client.getLayerSettings('workspace')
    expect(main.layerSettingsCalls.at(-1)).toEqual({
      layer: 'workspace',
      context: { cwd: '/work/project' },
    })

    await client.getModelConfiguration('acme/ollama/m')
    expect(main.modelConfigContexts.at(-1)).toEqual({ cwd: '/work/project' })

    const explicit = { cwd: '/work/sub', authority: 'ssh-remote+dev' }
    await client.getActiveModel('chat', explicit)
    expect(main.activeModelCalls.at(-1)?.context).toEqual(explicit)

    const token = new CancellationTokenSource()
    const response = client.sendRequest(userMsg, { modelId: 'm' }, token.token)
    await flush()
    expect(main.startedRequestContext).toEqual({ cwd: '/work/project' })
    main.onDidEndRequestEmitter.fire({ requestId: main.startedRequestId! })
    await getTextResponse(response)
    client.dispose()
  })

  it('normalizes a remote folder authority into the default context', async () => {
    const main = new FakeMain()
    const workspace = new FakeWorkspace()
    workspace.current = {
      folder: URI.from({ scheme: REMOTE_SCHEME, authority: 'wsl+Ubuntu', path: '/srv/repo' }),
      name: 'repo',
    }
    const client = new AiModelClientService(main, workspace)

    await client.getActiveModel('chat')
    expect(main.activeModelCalls.at(-1)?.context).toEqual({
      cwd: '/srv/repo',
      authority: 'wsl+ubuntu',
    })
    client.dispose()
  })

  it('recomputes the default context and refreshes listeners on workspace change', async () => {
    const main = new FakeMain()
    const workspace = new FakeWorkspace()
    const client = new AiModelClientService(main, workspace)
    let layers = 0
    let active = 0
    client.onDidChangeLayer(() => layers++)
    client.onDidChangeActiveModel(() => active++)
    client.onDidChangeInlineCompletionModel(() => active++)
    client.onDidChangeCommitModel(() => active++)
    client.onDidChangeSessionTitleModel(() => active++)

    workspace.setFolder(URI.file('/work/first'))
    expect(layers).toBe(1)
    expect(active).toBe(4)
    await client.getActiveModel('chat')
    expect(main.activeModelCalls.at(-1)?.context).toEqual({ cwd: '/work/first' })

    workspace.setFolder(URI.file('/work/second'))
    expect(layers).toBe(2)
    await client.getActiveModel('chat')
    expect(main.activeModelCalls.at(-1)?.context).toEqual({ cwd: '/work/second' })

    workspace.setFolder(null)
    await client.getActiveModel('chat')
    expect(main.activeModelCalls.at(-1)?.context).toBeUndefined()
    client.dispose()
  })

  it('forwards layer write targets and dispatches main layer changes', async () => {
    const main = new FakeMain()
    const workspace = new FakeWorkspace()
    const client = new AiModelClientService(main, workspace)
    let layers = 0
    client.onDidChangeLayer(() => layers++)

    const target: AiSettingsTarget = {
      layer: 'workspace',
      cwd: '/work/project',
      authority: 'ssh-remote+dev',
    }
    await client.setActiveModel('chat', 'acme/ollama/m', target)
    expect(main.activeModelTargets.at(-1)).toEqual({
      kind: 'chat',
      modelId: 'acme/ollama/m',
      target,
    })

    await client.setModelConfiguration('acme/ollama/m', { temperature: 0.2 }, target)
    expect(main.modelConfigTargets.at(-1)).toEqual({
      modelId: 'acme/ollama/m',
      target,
    })

    main.onDidChangeLayerEmitter.fire()
    expect(layers).toBe(3)
    client.dispose()
  })
})
