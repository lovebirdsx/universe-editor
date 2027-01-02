/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for AiModelMainService — the stream pump (provider stream → requestId-keyed
 *  chunk events), the error and cancellation paths, the unknown-model guard, the
 *  schema/user → per-request config merge, provider entry + apiKey persistence,
 *  active-model persistence, extends flattening, model-knowledge merge, endpoint
 *  discovery vs declared lists, per-provider pricing (catalog / http-json / none),
 *  legacy-format detection, and provider issues. Provider entries + active
 *  selections are read from a temp aiSettings.json.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  AbstractLogger,
  AiErrorCode,
  AsyncIterableSource,
  CancellationError,
  DeferredPromise,
  Emitter,
  FileSystemError,
  LogLevel,
  type AiRequestOptions,
  type AiRequestResult,
  type AiResponse,
  type AiResponseChunk,
  type AiWireProtocol,
  type CancellationToken,
  IFileService,
  REMOTE_SCHEME,
  type IAiModelProvider,
  type ILoggerService,
  URI,
} from '@universe-editor/platform'
import { AiDebugRecorder } from '../aiDebugRecorder.js'
import { AiModelMainService } from '../aiModelMainService.js'
import { localAiSettingsKey } from '../aiSettingsLayers.js'
import { AiRemoteCache } from '../remote/remoteCache.js'
import { IConfigLocationService } from '../../../../shared/ipc/configLocationService.js'
import type { LogMainService } from '../../log/logMainService.js'
import type {
  AiChunkEvent,
  AiEndEvent,
  AiMessageDto,
} from '../../../../shared/ipc/aiModelService.js'
import { mkTempDir } from '@universe-editor/temp-root'

/** A real wire protocol whose built-in provider is overwritten with the test fake. */
const FAKE_PROTOCOL: AiWireProtocol = 'ollama'

function makeConfigLocation(dir: string): IConfigLocationService {
  const emitter = new Emitter<string>()
  return {
    _serviceBrand: undefined,
    onDidChangeConfigDir: emitter.event,
    getInfo: () => Promise.resolve({ dir, origin: 'default', locked: false }),
    setConfigDir: () => Promise.resolve(false),
    resetToDefault: () => Promise.resolve(false),
    isDirNonEmpty: () => Promise.resolve(false),
  }
}

interface FakeFileService {
  readonly service: IFileService
  readonly files: Map<string, string>
  readonly reads: string[]
  readonly createdDirectories: string[]
  readonly writes: { uri: string; content: string }[]
  readonly renames: { source: string; target: string; overwrite: boolean }[]
}

function makeFakeFileService(initial?: Readonly<Record<string, string>>): FakeFileService {
  const files = new Map<string, string>()
  for (const [uri, content] of Object.entries(initial ?? {})) {
    files.set(URI.parse(uri).toString(), content)
  }
  const reads: string[] = []
  const createdDirectories: string[] = []
  const writes: { uri: string; content: string }[] = []
  const renames: { source: string; target: string; overwrite: boolean }[] = []
  const service = {
    _serviceBrand: undefined,
    readFileText: async (resource: URI): Promise<string> => {
      const key = resource.toString()
      reads.push(key)
      const content = files.get(key)
      if (content === undefined) throw new FileSystemError(`ENOENT: ${key}`, 'ENOENT')
      return content
    },
    writeFile: async (resource: URI, content: Uint8Array | string): Promise<void> => {
      const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
      const key = resource.toString()
      files.set(key, text)
      writes.push({ uri: key, content: text })
    },
    createDirectory: async (resource: URI): Promise<void> => {
      createdDirectories.push(resource.toString())
    },
    rename: async (
      source: URI,
      target: URI,
      opts?: { readonly overwrite?: boolean },
    ): Promise<void> => {
      const from = source.toString()
      const to = target.toString()
      const content = files.get(from)
      if (content === undefined) throw new FileSystemError(`ENOENT: ${from}`, 'ENOENT')
      if (files.has(to) && opts?.overwrite !== true) {
        throw new FileSystemError(`EEXIST: ${to}`, 'EEXIST')
      }
      files.set(to, content)
      files.delete(from)
      renames.push({ source: from, target: to, overwrite: opts?.overwrite === true })
    },
    delete: async (resource: URI): Promise<void> => {
      files.delete(resource.toString())
    },
  } as unknown as IFileService
  return { service, files, reads, createdDirectories, writes, renames }
}

function makeService(
  providers: readonly unknown[],
  fileService: FakeFileService = makeFakeFileService(),
): AiModelMainService {
  const dir = mkTempDir('ai-settings-test-')
  writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers }), 'utf8')
  return new AiModelMainService(
    makeConfigLocation(dir),
    undefined,
    undefined,
    fileService.service,
    async () => join(dir, 'ai-remote-cache'),
  )
}

/** Like makeService but writes a raw aiSettings.json body (for parse/legacy tests). */
function makeServiceFromFile(
  body: string,
  fileService: FakeFileService = makeFakeFileService(),
): { service: AiModelMainService; dir: string; fileService: FakeFileService } {
  const dir = mkTempDir('ai-settings-test-')
  writeFileSync(join(dir, 'aiSettings.json'), body, 'utf8')
  return {
    service: new AiModelMainService(
      makeConfigLocation(dir),
      undefined,
      undefined,
      fileService.service,
      async () => join(dir, 'ai-remote-cache'),
    ),
    dir,
    fileService,
  }
}

interface FakeProviderHandle {
  readonly provider: IAiModelProvider
  listModelsCalls(): number
  lastOptions(): AiRequestOptions | undefined
  tokenStarted(): Promise<CancellationToken>
}

function fakeProvider(opts: {
  readonly models?: readonly string[]
  readonly run?: (
    source: AsyncIterableSource<AiResponseChunk>,
    result: DeferredPromise<AiRequestResult>,
  ) => void
}): FakeProviderHandle {
  let lastOptions: AiRequestOptions | undefined
  let listModelsCalls = 0
  const tokenDeferred = new DeferredPromise<CancellationToken>()
  const provider: IAiModelProvider = {
    listModels: () => {
      listModelsCalls++
      return Promise.resolve(opts.models ?? [])
    },
    sendRequest: (_messages, options, _runtime, token): AiResponse => {
      lastOptions = options
      tokenDeferred.complete(token)
      const source = new AsyncIterableSource<AiResponseChunk>()
      const result = new DeferredPromise<AiRequestResult>()
      result.p.catch(() => undefined)
      opts.run?.(source, result)
      return { stream: source.asyncIterable, result: result.p }
    },
    provideTokenCount: () => Promise.resolve(0),
  }
  return {
    provider,
    listModelsCalls: () => listModelsCalls,
    lastOptions: () => lastOptions,
    tokenStarted: () => tokenDeferred.p,
  }
}

/** A provider whose listModels only settles when its token is cancelled. */
function hangingListModels(started: DeferredPromise<CancellationToken>): IAiModelProvider {
  return {
    listModels: (_runtime, token: CancellationToken) =>
      new Promise<readonly string[]>((resolve) => {
        started.complete(token)
        token.onCancellationRequested(() => resolve([]))
      }),
    sendRequest: () => {
      throw new Error('unused')
    },
    provideTokenCount: () => Promise.resolve(0),
  }
}

/** Overwrite the registry's provider for a protocol with a test fake. */
function addProvider(
  service: AiModelMainService,
  protocol: AiWireProtocol,
  provider: IAiModelProvider,
): void {
  const registry = (
    service as unknown as {
      _registry: { _providers: Map<string, IAiModelProvider> }
    }
  )._registry
  registry._providers.set(protocol, provider)
}

/** Minimal fetch stand-ins for the /models probe (only the fields it reads). */
function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

function statusResponse(status: number): Response {
  return { ok: false, status, json: async () => ({}) } as unknown as Response
}

const userMsg: readonly AiMessageDto[] = [{ role: 1, content: [{ type: 'text', value: 'hi' }] }]

function collectEnd(service: AiModelMainService): Promise<AiEndEvent> {
  return new Promise((resolve) => {
    service.onDidEndRequest((e) => resolve(e))
  })
}

// Wait for the fire-and-forget JSONL append to land (file present AND a full
// line flushed — existsSync alone can race ahead of the write).
async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (existsSync(path) && readFileSync(path, 'utf8').includes('\n')) return
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('AiModelMainService', () => {
  it('pumps provider stream into requestId-keyed chunk events then ends without error', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    addProvider(
      service,
      FAKE_PROTOCOL,
      fakeProvider({
        run: (source, result) => {
          source.emitOne({ type: 'text', value: 'Hel' })
          source.emitOne({ type: 'text', value: 'lo' })
          source.resolve()
          result.complete({})
        },
      }).provider,
    )

    const chunks: AiChunkEvent[] = []
    service.onDidEmitChunk((e) => chunks.push(e))
    const ended = collectEnd(service)

    await service.startRequest('r1', userMsg, { modelId: 'fake/ollama/m' })
    const end = await ended

    expect(chunks.map((c) => c.requestId)).toEqual(['r1', 'r1'])
    expect(chunks.map((c) => (c.chunk.type === 'text' ? c.chunk.value : ''))).toEqual(['Hel', 'lo'])
    expect(end.requestId).toBe('r1')
    expect(end.error).toBeUndefined()
    service.dispose()
  })

  it('reports a serialized error when the provider stream fails', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    addProvider(
      service,
      FAKE_PROTOCOL,
      fakeProvider({
        run: (source, result) => {
          const err = new Error('boom')
          source.reject(err)
          result.error(err)
        },
      }).provider,
    )
    const ended = collectEnd(service)

    await service.startRequest('r2', userMsg, { modelId: 'fake/ollama/m' })
    const end = await ended

    expect(end.requestId).toBe('r2')
    expect(end.error?.$isError).toBe(true)
    expect(end.error?.message).toBe('boom')
    service.dispose()
  })

  it('logs a canceled request at info level, not warn', async () => {
    const entries: { level: LogLevel; message: string }[] = []
    class SpyLogger extends AbstractLogger {
      protected override _log(level: LogLevel, message: string): void {
        entries.push({ level, message })
      }
    }
    const spyLogger = new SpyLogger()
    const dir = mkTempDir('ai-settings-test-')
    writeFileSync(
      join(dir, 'aiSettings.json'),
      JSON.stringify({ providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }] }),
      'utf8',
    )
    const service = new AiModelMainService(
      makeConfigLocation(dir),
      {
        _serviceBrand: undefined,
        createLogger: () => spyLogger,
        setLevel: (level: LogLevel) => spyLogger.setLevel(level),
        getLevel: () => spyLogger.level,
      },
      undefined,
      makeFakeFileService().service,
      async () => join(dir, 'ai-remote-cache'),
    )
    addProvider(
      service,
      FAKE_PROTOCOL,
      fakeProvider({
        run: (source, result) => {
          const err = new CancellationError()
          source.reject(err)
          result.error(err)
        },
      }).provider,
    )
    const ended = collectEnd(service)

    await service.startRequest('r2c', userMsg, { modelId: 'fake/ollama/m' })
    await ended

    const entriesForRequest = entries.filter((e) => e.message.includes('r2c'))
    expect(entriesForRequest).toHaveLength(1)
    expect(entriesForRequest[0]!.level).toBe(LogLevel.Info)
    expect(entriesForRequest[0]!.message).toContain('canceled')
    service.dispose()
  })

  it('cancelRequest cancels the token the provider received', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    const handle = fakeProvider({})
    addProvider(service, FAKE_PROTOCOL, handle.provider)
    const ended = collectEnd(service)

    await service.startRequest('r3', userMsg, { modelId: 'fake/ollama/m' })
    const token = await handle.tokenStarted()
    expect(token.isCancellationRequested).toBe(false)

    await service.cancelRequest('r3')
    expect(token.isCancellationRequested).toBe(true)

    void ended
    service.dispose()
  })

  it('ends with an error when no provider owns the model', async () => {
    const service = makeService([])
    const ended = collectEnd(service)
    await expect(
      service.startRequest('r4', userMsg, { modelId: 'nope/openai-chat/x' }),
    ).resolves.toBeUndefined()
    const end = await ended
    expect(end.error?.$isError).toBe(true)
    expect(end.error?.code).toBe(AiErrorCode.ProviderUnavailable)
    expect(end.error?.message).toContain("AI provider 'nope' is not available")
    service.dispose()
  })

  it('reports provider synchronous failures through the end event instead of rejecting startRequest', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    addProvider(service, FAKE_PROTOCOL, {
      listModels: () => Promise.resolve([]),
      sendRequest: () => {
        throw new Error('sync boom')
      },
      provideTokenCount: () => Promise.resolve(0),
    })
    const ended = collectEnd(service)

    await expect(
      service.startRequest('r4c', userMsg, { modelId: 'fake/ollama/m' }),
    ).resolves.toBeUndefined()
    const end = await ended

    expect(end.error?.message).toBe('sync boom')
    service.dispose()
  })

  it('merges config: stored modelSettings fill in, per-request options win', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    const handle = fakeProvider({
      run: (source, result) => {
        source.resolve()
        result.complete({})
      },
    })
    addProvider(service, FAKE_PROTOCOL, handle.provider)
    await service.setModelConfiguration('fake/ollama/m', { maxTokens: 100 })

    const ended = collectEnd(service)
    await service.startRequest('r5', userMsg, { modelId: 'fake/ollama/m', temperature: 0.9 })
    await ended

    const opts = handle.lastOptions()
    expect(opts?.temperature).toBe(0.9) // per-request passes through
    expect(opts?.modelConfiguration?.maxTokens).toBe(100) // stored setting fills in
    service.dispose()
  })

  it('exposes an empty model configuration when no settings are stored', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: ['m'] } }])
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)

    const config = await service.getModelConfiguration('fake/ollama/m')
    expect(config).toEqual({})
    service.dispose()
  })

  it('round-trips per-model configuration through top-level modelSettings', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({ providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }] }),
    )
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)

    await service.setModelConfiguration('fake/ollama/m', { maxTokens: 256 })
    const config = await service.getModelConfiguration('fake/ollama/m')
    expect(config.maxTokens).toBe(256)

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.modelSettings['fake/ollama/m']).toEqual({ maxTokens: 256 })
    service.dispose()
  })

  it('round-trips nested object model configuration and sends it to the provider', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }],
        modelSettings: { 'fake/ollama/m': { thinking: { type: 'disabled' } } },
      }),
    )
    const handle = fakeProvider({
      run: (source, result) => {
        source.resolve()
        result.complete({})
      },
    })
    addProvider(service, FAKE_PROTOCOL, handle.provider)

    expect(await service.getModelConfiguration('fake/ollama/m')).toEqual({
      thinking: { type: 'disabled' },
    })
    const ended = collectEnd(service)
    await service.startRequest('r-nested', userMsg, { modelId: 'fake/ollama/m' })
    await ended
    expect(handle.lastOptions()?.modelConfiguration).toEqual({
      thinking: { type: 'disabled' },
    })
    service.dispose()
  })

  it('removes a modelSettings entry when the config becomes empty', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }],
        modelSettings: { 'fake/ollama/m': { maxTokens: 256 } },
      }),
    )
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)

    await service.setModelConfiguration('fake/ollama/m', {})
    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.modelSettings).toBeUndefined()
    service.dispose()
  })

  it('replaces persisted providers via updateProviders', async () => {
    const service = makeService([])
    await service.updateProviders([{ id: 'openai', baseUrl: 'http://localhost:1234/v1' }])
    const providers = await service.getProviders()
    expect(providers).toEqual([{ id: 'openai', baseUrl: 'http://localhost:1234/v1' }])
    service.dispose()
  })

  it('stores, reports, and clears an API key on the provider entry', async () => {
    const service = makeService([{ id: 'openai' }])

    expect(await service.hasApiKey('openai')).toBe(false)

    await service.setApiKey('openai', 'sk-123')
    expect(await service.hasApiKey('openai')).toBe(true)

    const providers = await service.getProviders()
    expect(providers.find((p) => p.id === 'openai')?.apiKey).toBe('sk-123')

    await service.deleteApiKey('openai')
    expect(await service.hasApiKey('openai')).toBe(false)

    // No auto-create: setting a key on a missing provider is a no-op.
    await service.setApiKey('missing', 'sk-456')
    expect(await service.hasApiKey('missing')).toBe(false)

    service.dispose()
  })

  it('fires onDidChangeModels when a key changes', async () => {
    const service = makeService([{ id: 'openai' }])
    let fired = 0
    service.onDidChangeModels(() => fired++)

    await service.setApiKey('openai', 'sk-123')
    expect(fired).toBeGreaterThan(0)

    service.dispose()
  })

  it('parses providers and activeModels from a top-level object', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        activeModels: {
          chat: 'openai/openai-chat/gpt-5.4',
          inlineCompletion: 'ollama/ollama/qwen2.5-coder',
        },
      }),
    )
    expect(await service.getActiveModel('chat')).toBe('openai/openai-chat/gpt-5.4')
    expect(await service.getActiveModel('inlineCompletion')).toBe('ollama/ollama/qwen2.5-coder')
    service.dispose()
  })

  it('parses and persists the commit and sessionTitle slots round-trip', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        activeModels: {
          commit: 'openai/openai-chat/gpt-5.4',
          sessionTitle: 'ollama/ollama/qwen2.5-coder',
        },
      }),
    )
    expect(await service.getActiveModel('commit')).toBe('openai/openai-chat/gpt-5.4')
    expect(await service.getActiveModel('sessionTitle')).toBe('ollama/ollama/qwen2.5-coder')

    await service.setActiveModel('sessionTitle', 'openai/openai-chat/gpt-5.4-mini')
    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.activeModels.commit).toBe('openai/openai-chat/gpt-5.4')
    expect(onDisk.activeModels.sessionTitle).toBe('openai/openai-chat/gpt-5.4-mini')
    service.dispose()
  })

  it('yields no providers when the file is a bare array (not supported)', async () => {
    const { service } = makeServiceFromFile(JSON.stringify([{ id: 'openai' }]))
    const providers = await service.getProviders()
    expect(providers).toEqual([])
    expect(await service.getActiveModel('chat')).toBeUndefined()
    service.dispose()
  })

  it('persists setActiveModel into aiSettings.json and fires the change event', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      }),
    )
    const events: string[] = []
    service.onDidChangeActiveModel((e) => events.push(e.kind))

    await service.setActiveModel('chat', 'openai/openai-chat/gpt-5.4')
    expect(await service.getActiveModel('chat')).toBe('openai/openai-chat/gpt-5.4')
    expect(events).toEqual(['chat'])

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.activeModels.chat).toBe('openai/openai-chat/gpt-5.4')
    // Providers are preserved alongside the active selection.
    expect(onDisk.providers).toEqual([
      { id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } },
    ])
    service.dispose()
  })

  it('clears an active-model slot by deleting the key', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        activeModels: { chat: 'openai/openai-chat/gpt-5.4' },
      }),
    )
    await service.setActiveModel('chat', undefined)
    expect(await service.getActiveModel('chat')).toBeUndefined()

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.activeModels).toBeUndefined()
    service.dispose()
  })

  it('updateProviders preserves the active-model selections', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        activeModels: { chat: 'openai/openai-chat/gpt-5.4' },
      }),
    )
    await service.updateProviders([{ id: 'ollama' }])
    expect(await service.getActiveModel('chat')).toBe('openai/openai-chat/gpt-5.4')

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.activeModels.chat).toBe('openai/openai-chat/gpt-5.4')
    expect(onDisk.providers).toEqual([{ id: 'ollama' }])
    service.dispose()
  })

  it('preserves agent authentication state when writing model settings', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        agentSettings: {
          claude: { authentication: 'acme-gbl', model: 'acme-chat-pro' },
          codex: { authentication: '@subscription', model: 'gpt-5.4' },
        },
      }),
    )

    await service.setActiveModel('chat', 'openai/openai-chat/gpt-5.4')

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.agentSettings.claude.authentication).toBe('acme-gbl')
    expect(onDisk.agentSettings.claude.model).toBe('acme-chat-pro')
    expect(onDisk.agentSettings.codex.authentication).toBe('@subscription')
    service.dispose()
  })

  it('cancels a metadata request whose provider never responds (no leak on a hung endpoint)', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: [] } }])
    const tokenStarted = new DeferredPromise<CancellationToken>()
    addProvider(service, FAKE_PROTOCOL, hangingListModels(tokenStarted))

    // Drain _ready (a real fs read) under real timers before faking the clock,
    // so the deadline timer is the only thing the fake clock has to advance.
    await service.getActiveModel('chat')

    vi.useFakeTimers()
    try {
      const modelsPromise = service.getModels()
      const token = await tokenStarted.p
      expect(token.isCancellationRequested).toBe(false)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(token.isCancellationRequested).toBe(true)
      await expect(modelsPromise).resolves.toEqual([])
    } finally {
      vi.useRealTimers()
      service.dispose()
    }
  })

  it('cancels in-flight metadata requests on dispose (shutdown beats the deadline)', async () => {
    const service = makeService([{ id: 'fake', protocolMap: { ollama: [] } }])
    const tokenStarted = new DeferredPromise<CancellationToken>()
    addProvider(service, FAKE_PROTOCOL, hangingListModels(tokenStarted))

    const modelsPromise = service.getModels()
    const token = await tokenStarted.p
    expect(token.isCancellationRequested).toBe(false)

    // Quitting must tear the provider's abort pipeline down synchronously — the
    // 10s deadline never gets a chance to fire during shutdown.
    service.dispose()
    expect(token.isCancellationRequested).toBe(true)
    await expect(modelsPromise).resolves.toEqual([])
  })

  // A gateway that never answers /models used to cost every request the full
  // metadata deadline, because the hot path resolved config by enumerating the
  // whole catalogue. Requests for another provider must not pay for it at all.
  it('starts a request without enumerating an unreachable sibling provider', async () => {
    const service = makeService([
      { id: 'live', protocolMap: { ollama: ['m'] } },
      { id: 'dead', protocolMap: { 'openai-chat': [] } },
    ])
    addProvider(
      service,
      FAKE_PROTOCOL,
      fakeProvider({
        run: (source, result) => {
          source.emitOne({ type: 'text', value: 'ok' })
          source.resolve()
          result.complete({})
        },
      }).provider,
    )
    const tokenStarted = new DeferredPromise<CancellationToken>()
    const dead = hangingListModels(tokenStarted)
    let deadCalls = 0
    addProvider(service, 'openai-chat', {
      ...dead,
      listModels: (runtime, token) => {
        deadCalls++
        return dead.listModels(runtime, token)
      },
    })

    const chunks: AiChunkEvent[] = []
    service.onDidEmitChunk((e) => chunks.push(e))
    const ended = collectEnd(service)

    await service.startRequest('r-live', userMsg, { modelId: 'live/ollama/m' })
    const end = await ended

    expect(end.requestId).toBe('r-live')
    expect(end.error).toBeUndefined()
    expect(chunks.map((c) => (c.chunk.type === 'text' ? c.chunk.value : ''))).toEqual(['ok'])
    expect(deadCalls).toBe(0)
    service.dispose()
  })

  it('reads model configuration without enumerating an unreachable sibling provider', async () => {
    const service = makeService([
      { id: 'live', protocolMap: { ollama: ['m'] } },
      { id: 'dead', protocolMap: { 'openai-chat': [] } },
    ])
    addProvider(service, FAKE_PROTOCOL, fakeProvider({}).provider)
    const tokenStarted = new DeferredPromise<CancellationToken>()
    const dead = hangingListModels(tokenStarted)
    let deadCalls = 0
    addProvider(service, 'openai-chat', {
      ...dead,
      listModels: (runtime, token) => {
        deadCalls++
        return dead.listModels(runtime, token)
      },
    })

    expect(await service.getModelConfiguration('live/ollama/m')).toEqual({})
    expect(deadCalls).toBe(0)
    service.dispose()
  })

  it('checks model availability without enumerating an unreachable sibling provider', async () => {
    const service = makeService([
      { id: 'live', protocolMap: { ollama: ['m'] } },
      { id: 'dead', protocolMap: { 'openai-chat': [] } },
    ])
    addProvider(service, FAKE_PROTOCOL, fakeProvider({}).provider)
    const tokenStarted = new DeferredPromise<CancellationToken>()
    const dead = hangingListModels(tokenStarted)
    let deadCalls = 0
    addProvider(service, 'openai-chat', {
      ...dead,
      listModels: (runtime, token) => {
        deadCalls++
        return dead.listModels(runtime, token)
      },
    })

    expect(await service.hasModel('live/ollama/m')).toBe(true)
    expect(await service.hasModel('live/ollama/gone')).toBe(false)
    expect(deadCalls).toBe(0)
    service.dispose()
  })

  it('flattens extends so a child inherits the parent protocolMap', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          { id: 'acme', protocolMap: { ollama: ['acme-chat-pro'] } },
          { id: 'acme-gbl', extends: 'acme', baseUrl: 'http://192.0.2.31:8080/v1', apiKey: 'ak-1' },
        ],
      }),
    )
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)

    const models = await service.getModels()
    const ids = models.map((m) => m.id)
    expect(ids).toContain('acme/ollama/acme-chat-pro')
    expect(ids).toContain('acme-gbl/ollama/acme-chat-pro')
    service.dispose()
  })

  it('merges user model knowledge over the built-in base field-by-field', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        models: { 'gpt-5.4': { maxOutputTokens: 9999 } },
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      }),
    )

    const knowledge = await service.getModelKnowledge()
    const entry = knowledge['gpt-5.4']
    expect(entry?.maxOutputTokens).toBe(9999)
    // Field-level merge preserves the other built-in fields (e.g. vendor).
    expect(entry?.vendor).toBe('openai')
    service.dispose()
  })

  it('returns an empty user knowledge layer when no aiSettings.json exists', async () => {
    const dir = mkTempDir('ai-settings-test-')
    const service = new AiModelMainService(
      makeConfigLocation(dir),
      undefined,
      undefined,
      makeFakeFileService().service,
      async () => join(dir, 'ai-remote-cache'),
    )

    expect(await service.getUserModelKnowledge()).toEqual({})
    service.dispose()
  })

  it('round-trips the user model knowledge layer', async () => {
    const service = makeService([])

    await service.updateModelKnowledge({ 'my-model': { name: 'X', maxInputTokens: 123 } })
    expect(await service.getUserModelKnowledge()).toEqual({
      'my-model': { name: 'X', maxInputTokens: 123 },
    })
    service.dispose()
  })

  it('persists only the user knowledge layer to disk, never the built-in keys', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      }),
    )

    await service.updateModelKnowledge({ 'my-model': { name: 'X', maxInputTokens: 123 } })

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(Object.keys(onDisk.models)).toEqual(['my-model'])
    expect(onDisk.models['claude-sonnet-5']).toBeUndefined()

    // The merged view keeps both the built-in and the user keys.
    const knowledge = await service.getModelKnowledge()
    expect(knowledge['claude-sonnet-5']).toBeDefined()
    expect(knowledge['my-model']).toEqual({ name: 'X', maxInputTokens: 123 })
    service.dispose()
  })

  it('removes the top-level models key when the user layer becomes empty', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        models: { 'my-model': { name: 'X', maxInputTokens: 123 } },
        providers: [],
      }),
    )

    await service.updateModelKnowledge({})
    expect(await service.getUserModelKnowledge()).toEqual({})

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.models).toBeUndefined()
    service.dispose()
  })

  it('updateModelKnowledge preserves providers, activeModels and modelSettings', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
        activeModels: { chat: 'openai/openai-chat/gpt-5.4' },
        modelSettings: { 'openai/openai-chat/gpt-5.4': { maxTokens: 256 } },
      }),
    )

    await service.updateModelKnowledge({ 'my-model': { name: 'X', maxInputTokens: 123 } })

    expect(await service.getProviders()).toEqual([
      { id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } },
    ])
    expect(await service.getActiveModel('chat')).toBe('openai/openai-chat/gpt-5.4')
    const config = await service.getModelConfiguration('openai/openai-chat/gpt-5.4')
    expect(config.maxTokens).toBe(256)

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(onDisk.providers).toEqual([
      { id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } },
    ])
    expect(onDisk.activeModels.chat).toBe('openai/openai-chat/gpt-5.4')
    expect(onDisk.modelSettings['openai/openai-chat/gpt-5.4']).toEqual({ maxTokens: 256 })
    service.dispose()
  })

  it('writes the renamed knowledge key and the rewritten provider ref in one file write', async () => {
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        models: { 'my-model': { name: 'X' } },
        providers: [
          { id: 'gw', protocolMap: { 'anthropic-messages': [{ id: 'wire', ref: 'my-model' }] } },
        ],
        activeModels: { chat: 'gw/anthropic-messages/wire' },
        modelSettings: { 'gw/anthropic-messages/wire': { maxTokens: 256 } },
      }),
    )

    // A rename touches both layers; split writes can fail in between and leave the
    // ref pointing at a key that no longer exists.
    await service.updateModelKnowledgeAndProviders({ 'my-model-2': { name: 'X' } }, [
      { id: 'gw', protocolMap: { 'anthropic-messages': [{ id: 'wire', ref: 'my-model-2' }] } },
    ])

    const onDisk = JSON.parse(readFileSync(join(dir, 'aiSettings.json'), 'utf8'))
    expect(Object.keys(onDisk.models)).toEqual(['my-model-2'])
    expect(onDisk.providers).toEqual([
      { id: 'gw', protocolMap: { 'anthropic-messages': [{ id: 'wire', ref: 'my-model-2' }] } },
    ])
    expect(onDisk.activeModels.chat).toBe('gw/anthropic-messages/wire')
    expect(onDisk.modelSettings['gw/anthropic-messages/wire']).toEqual({ maxTokens: 256 })

    expect(await service.getUserModelKnowledge()).toEqual({ 'my-model-2': { name: 'X' } })
    expect(await service.getProviders()).toEqual([
      { id: 'gw', protocolMap: { 'anthropic-messages': [{ id: 'wire', ref: 'my-model-2' }] } },
    ])
    service.dispose()
  })

  it('returns an empty user knowledge layer for a legacy two-layer file', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providerTypes: { anthropic: { protocol: 'anthropic-messages' } },
        providers: [{ type: 'anthropic', name: 'default' }],
      }),
    )

    expect(await service.getUserModelKnowledge()).toEqual({})
    service.dispose()
  })

  it('enumerates models from the endpoint when protocolMap is [] (discover)', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({ providers: [{ id: 'ollama', protocolMap: { ollama: [] } }] }),
    )
    const handle = fakeProvider({ models: ['qwen2.5-coder', 'llama3.2'] })
    addProvider(service, FAKE_PROTOCOL, handle.provider)

    const models = await service.getModels()
    expect(handle.listModelsCalls()).toBeGreaterThan(0)
    const ids = models.map((m) => m.id)
    expect(ids).toContain('ollama/ollama/qwen2.5-coder')
    expect(ids).toContain('ollama/ollama/llama3.2')
    service.dispose()
  })

  it('uses the declared model list verbatim and never touches the network', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'acme', protocolMap: { ollama: ['acme-chat-standard'] } }],
      }),
    )
    const handle = fakeProvider({ models: ['should-not-be-called'] })
    addProvider(service, FAKE_PROTOCOL, handle.provider)

    const models = await service.getModels()
    expect(handle.listModelsCalls()).toBe(0)
    expect(models.map((m) => m.id)).toEqual(['acme/ollama/acme-chat-standard'])
    service.dispose()
  })

  it('stamps catalog pricing for a provider with a catalog pricingSource', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          {
            id: 'anthropic-official',
            protocolMap: { 'anthropic-messages': ['claude-sonnet-5'] },
            pricingSource: { id: 'catalog', options: { vendor: 'anthropic' } },
          },
        ],
      }),
    )

    const models = await service.getModels()
    const m = models.find((x) => x.id === 'anthropic-official/anthropic-messages/claude-sonnet-5')
    expect(m?.pricingOrigin).toBe('catalog')
    expect(m?.pricing).toEqual({ input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 })
    service.dispose()
  })

  it('stamps gateway pricing from the cached rate table for an http-json source', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          { id: 'acme', protocolMap: { ollama: ['m'] }, pricingSource: { id: 'http-json' } },
        ],
      }),
    )
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)
    const cache = (service as unknown as { _remoteCache: AiRemoteCache })._remoteCache
    cache.setRates('acme', { m: { input: 1, output: 2 } })

    const models = await service.getModels()
    const m = models.find((x) => x.id === 'acme/ollama/m')
    expect(m?.pricingOrigin).toBe('gateway')
    expect(m?.pricing).toEqual({ input: 1, output: 2 })
    service.dispose()
  })

  it('never lets a provider without pricingSource borrow another provider rate', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          { id: 'no-source', protocolMap: { ollama: ['m'] } },
          { id: 'sourced', protocolMap: { ollama: ['m'] }, pricingSource: { id: 'http-json' } },
        ],
      }),
    )
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)
    const cache = (service as unknown as { _remoteCache: AiRemoteCache })._remoteCache
    cache.setRates('sourced', { m: { input: 1, output: 2 } })

    const models = await service.getModels()
    const unsourced = models.find((x) => x.id === 'no-source/ollama/m')
    const sourced = models.find((x) => x.id === 'sourced/ollama/m')
    expect(unsourced?.pricing).toBeUndefined()
    expect(unsourced?.pricingOrigin).toBeUndefined()
    expect(sourced?.pricing).toEqual({ input: 1, output: 2 })
    service.dispose()
  })

  it('detects a legacy two-layer file and returns an empty configuration without rewriting it', async () => {
    const body = JSON.stringify({
      providerTypes: { anthropic: { protocol: 'anthropic-messages' } },
      providers: [{ type: 'anthropic', name: 'default' }],
      activeModels: { chat: 'anthropic/default/claude-sonnet-5' },
    })
    const { service, dir } = makeServiceFromFile(body)

    expect(await service.isLegacySettingsFormat()).toBe(true)
    expect(await service.getProviders()).toEqual([])
    expect(await service.getActiveModel('chat')).toBeUndefined()
    // The legacy file is preserved byte-for-byte.
    expect(readFileSync(join(dir, 'aiSettings.json'), 'utf8')).toBe(body)
    service.dispose()
  })

  it('detects a legacy providers[].type and returns an empty configuration', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({ providers: [{ type: 'openai', name: 'default' }] }),
    )
    expect(await service.isLegacySettingsFormat()).toBe(true)
    expect(await service.getProviders()).toEqual([])
    service.dispose()
  })

  it('detects a legacy groups key and returns an empty configuration', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({ groups: [{ vendor: 'openai', name: 'default' }] }),
    )
    expect(await service.isLegacySettingsFormat()).toBe(true)
    expect(await service.getProviders()).toEqual([])
    service.dispose()
  })

  it('does not flag a well-formed single-layer file as legacy', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      }),
    )
    expect(await service.isLegacySettingsFormat()).toBe(false)
    service.dispose()
  })

  it('exposes provider issues from resolveProviderEntries', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          { id: 'orphan', extends: 'missing' },
          { id: 'no-protocol', baseUrl: 'http://localhost:1' },
        ],
      }),
    )

    const issues = await service.getProviderIssues()
    expect(issues).toContainEqual(
      expect.objectContaining({ providerId: 'orphan', reason: 'unknown-extends', fatal: true }),
    )
    expect(issues).toContainEqual(
      expect.objectContaining({ providerId: 'no-protocol', reason: 'no-protocol', fatal: true }),
    )
    service.dispose()
  })

  // An element that never became an entry has no card of its own, so without an
  // issue it would vanish from the settings page with no feedback whatsoever.
  it('reports an element that is not a well-formed entry, by its index', async () => {
    const { service } = makeServiceFromFile(
      JSON.stringify({
        providers: [
          { id: 'good', protocolMap: { 'openai-chat': ['gpt-5.4'] } },
          { ib: 'typo', baseUrl: 'http://localhost:1' },
          'not-an-object',
        ],
      }),
    )

    expect((await service.getProviders()).map((p) => p.id)).toEqual(['good'])
    const issues = await service.getProviderIssues()
    expect(issues).toContainEqual({
      providerId: 'providers[1]',
      reason: 'malformed-entry',
      fatal: true,
    })
    expect(issues).toContainEqual({
      providerId: 'providers[2]',
      reason: 'malformed-entry',
      fatal: true,
    })
    service.dispose()
  })

  it('verifyProvider returns ok:false for an unregistered protocol', async () => {
    const service = makeService([])
    const result = await service.verifyProvider({
      id: 'x',
      protocol: 'no-such-protocol' as AiWireProtocol,
    })
    expect(result.ok).toBe(false)
    expect(result.code).toBe('noProvider')
    service.dispose()
  })

  it('verifyProvider probes a provider via listModels and reports the count', async () => {
    const service = makeService([])
    addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: ['a', 'b', 'c'] }).provider)
    const result = await service.verifyProvider({
      id: 'probe',
      protocol: FAKE_PROTOCOL as AiWireProtocol,
    })
    expect(result.ok).toBe(true)
    expect(result.modelCount).toBe(3)
    service.dispose()
  })

  describe('verifyProvider failure classification', () => {
    // The agent panels probe with the agent's own protocol. `openai-responses`
    // gateways declare their models in protocolMap, so a reachable endpoint is a
    // pass even when it serves no model list — the regression this guards is a
    // permanently red "Test" dot on a perfectly working gateway.
    it('treats a reachable openai-responses gateway with an empty list as ok', async () => {
      const service = makeService([])
      const fetchMock = vi.fn(async () => jsonResponse({ data: [] }))
      vi.stubGlobal('fetch', fetchMock)
      try {
        const result = await service.verifyProvider({
          id: 'acme',
          protocol: 'openai-responses',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'k',
        })
        expect(result).toMatchObject({ ok: true, modelCount: 0 })
        expect(fetchMock).toHaveBeenCalledOnce()
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })

    it('treats 404 on /models as reachable for openai-responses', async () => {
      const service = makeService([])
      vi.stubGlobal('fetch', async () => statusResponse(404))
      try {
        const result = await service.verifyProvider({
          id: 'acme',
          protocol: 'openai-responses',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'k',
        })
        expect(result).toMatchObject({ ok: true, modelCount: 0 })
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })

    it('classifies 401 as unauthorized rather than "no models"', async () => {
      const service = makeService([])
      vi.stubGlobal('fetch', async () => statusResponse(401))
      try {
        const result = await service.verifyProvider({
          id: 'acme',
          protocol: 'openai-responses',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'wrong',
        })
        expect(result).toMatchObject({ ok: false, code: 'unauthorized', status: 401 })
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })

    it('classifies a 5xx as serverError', async () => {
      const service = makeService([])
      vi.stubGlobal('fetch', async () => statusResponse(503))
      try {
        const result = await service.verifyProvider({
          id: 'gw',
          protocol: 'openai-chat',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'k',
        })
        expect(result).toMatchObject({ ok: false, code: 'serverError', status: 503 })
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })

    it('classifies an unresolvable endpoint as unreachable', async () => {
      const service = makeService([])
      vi.stubGlobal('fetch', async () => {
        throw new TypeError('fetch failed')
      })
      try {
        const result = await service.verifyProvider({
          id: 'gw',
          protocol: 'openai-responses',
          baseUrl: 'https://nope.invalid',
          apiKey: 'k',
        })
        expect(result).toMatchObject({ ok: false, code: 'unreachable' })
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })

    it('classifies a hung endpoint as timeout', async () => {
      const service = makeService([])
      const tokenStarted = new DeferredPromise<CancellationToken>()
      addProvider(service, FAKE_PROTOCOL, hangingListModels(tokenStarted))
      // Drain _ready under real timers so the deadline is all the fake clock drives.
      await service.getActiveModel('chat')

      vi.useFakeTimers()
      try {
        const pending = service.verifyProvider({ id: 'gw', protocol: FAKE_PROTOCOL })
        await tokenStarted.p
        await vi.advanceTimersByTimeAsync(15_000)
        expect(await pending).toMatchObject({ ok: false, code: 'timeout' })
      } finally {
        vi.useRealTimers()
        service.dispose()
      }
    })

    // The relaxed judgement is scoped to openai-responses; enumerating protocols
    // must still report an empty 2xx list as "no models".
    it('still reports noModels for an enumerating protocol', async () => {
      const service = makeService([])
      vi.stubGlobal('fetch', async () => jsonResponse({ data: [] }))
      try {
        const result = await service.verifyProvider({
          id: 'gw',
          protocol: 'openai-chat',
          baseUrl: 'https://gw.example.com/v1',
          apiKey: 'k',
        })
        expect(result).toMatchObject({ ok: false, code: 'noModels' })
      } finally {
        vi.unstubAllGlobals()
        service.dispose()
      }
    })
  })

  it('writes aiSettings.json with 0600 permissions', async () => {
    if (process.platform === 'win32') return
    const { service, dir } = makeServiceFromFile(
      JSON.stringify({
        providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      }),
    )
    await service.setActiveModel('chat', 'openai/openai-chat/x')
    const mode = statSync(join(dir, 'aiSettings.json')).mode & 0o777
    expect(mode).toBe(0o600)
    service.dispose()
  })

  it('does not rewrite a well-formed file on load', async () => {
    const body = JSON.stringify({
      providers: [{ id: 'openai', protocolMap: { 'openai-chat': ['gpt-5.4'] } }],
      activeModels: { chat: 'openai/openai-chat/gpt-5.4' },
    })
    const { service, dir } = makeServiceFromFile(body)
    const before = readFileSync(join(dir, 'aiSettings.json'), 'utf8')
    await service.getProviders()
    expect(readFileSync(join(dir, 'aiSettings.json'), 'utf8')).toBe(before)
    service.dispose()
  })

  it('never leaks a provider apiKey into AI debug records or logs', async () => {
    // Regression guard for the key-policy red line: the apiKey lives on the
    // provider runtime (AiProviderRuntime.apiKey), never in AiRequestOptions.
    const SENTINEL = 'sk-SENTINEL-MUST-NEVER-BE-RECORDED-9f3a'
    const dir = mkTempDir('ai-settings-test-')
    const sessionDir = mkTempDir('ai-debug-session-')
    writeFileSync(
      join(dir, 'aiSettings.json'),
      JSON.stringify({
        providers: [{ id: 'fake', apiKey: SENTINEL, protocolMap: { ollama: ['m'] } }],
      }),
      'utf8',
    )

    const logEntries: string[] = []
    class SpyLogger extends AbstractLogger {
      protected override _log(_level: LogLevel, message: string): void {
        logEntries.push(message)
      }
    }
    const spyLogger = new SpyLogger()
    const logService: ILoggerService = {
      _serviceBrand: undefined,
      createLogger: () => spyLogger,
      setLevel: (level) => spyLogger.setLevel(level),
      getLevel: () => spyLogger.level,
    }

    const recorder = new AiDebugRecorder(
      { getSessionDir: () => sessionDir } as unknown as LogMainService,
      logService,
    )
    const service = new AiModelMainService(
      makeConfigLocation(dir),
      logService,
      recorder,
      makeFakeFileService().service,
      async () => join(dir, 'ai-remote-cache'),
    )

    // A fake provider that proves the key truly reached it, then streams a reply.
    let seenApiKey: string | undefined
    const provider: IAiModelProvider = {
      listModels: () => Promise.resolve([]),
      sendRequest: (_messages, _options, runtime, _token): AiResponse => {
        seenApiKey = runtime.apiKey
        const source = new AsyncIterableSource<AiResponseChunk>()
        const result = new DeferredPromise<AiRequestResult>()
        result.p.catch(() => undefined)
        source.emitOne({ type: 'text', value: 'hello from the fake model' })
        source.resolve()
        result.complete({})
        return { stream: source.asyncIterable, result: result.p }
      },
      provideTokenCount: () => Promise.resolve(0),
    }
    addProvider(service, FAKE_PROTOCOL, provider)

    const ended = collectEnd(service)
    await service.startRequest('secret-guard', userMsg, { modelId: 'fake/ollama/m' })
    await ended

    // The test is wired end-to-end: the key actually flowed into the provider's
    // hands — otherwise "no key recorded" could pass because the key never moved.
    expect(seenApiKey).toBe(SENTINEL)

    // The request was really recorded (JSONL) and logged (channel), so a missing
    // key can't be an artifact of nothing being written at all.
    const path = join(sessionDir, 'ai-debug.jsonl')
    await waitForFile(path)
    const content = readFileSync(path, 'utf8')
    expect(content).toContain('secret-guard')
    expect(content).toContain('hello from the fake model')
    const logText = logEntries.join('\n')
    expect(logText).toContain('secret-guard')

    // Neither the structured JSONL nor the human-readable channel leaks the key.
    expect(content).not.toContain(SENTINEL)
    expect(logText).not.toContain(SENTINEL)

    // The renderer-facing IPC projections (listRecords summary + getRecord full
    // record) must be key-free too — these are what the AI Debug panel sees.
    const summaries = recorder.listRecords()
    expect(summaries).toHaveLength(1)
    expect(JSON.stringify(summaries)).not.toContain(SENTINEL)
    const full = recorder.getRecord(summaries[0]!.id)
    expect(JSON.stringify(full)).not.toContain(SENTINEL)

    recorder.dispose()
    service.dispose()
  })

  function workspaceLayerUri(cwd: string): string {
    return URI.joinPath(URI.file(cwd), '.universe-editor', 'aiSettings.json').toString()
  }

  function localLayerPath(configDir: string, authority: string | undefined, cwd: string): string {
    const key = localAiSettingsKey({ cwd, ...(authority !== undefined ? { authority } : {}) })
    return join(configDir, 'ai-workspace', `${key}.json`)
  }

  describe('AiModelMainService layered settings', () => {
    const CTX = { cwd: '/work/project' }
    const WORKSPACE_TARGET = { layer: 'workspace' as const, cwd: '/work/project' }
    const LOCAL_TARGET = { layer: 'local' as const, cwd: '/work/project' }

    it('merges global < workspace < local for reads and reports raw + effective layer settings', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(
        join(dir, 'aiSettings.json'),
        JSON.stringify({
          providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }],
          activeModels: { chat: 'global-chat', commit: 'global-commit' },
          modelSettings: { 'fake/ollama/m': { maxTokens: 100, temperature: 0.1 } },
        }),
        'utf8',
      )
      const localFile = localLayerPath(dir, undefined, CTX.cwd)
      mkdirSync(join(dir, 'ai-workspace'), { recursive: true })
      writeFileSync(
        localFile,
        JSON.stringify({
          activeModels: { chat: 'local-chat' },
          modelSettings: { 'fake/ollama/m': { maxTokens: 50 } },
        }),
        'utf8',
      )
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({
        [wsUri]: JSON.stringify({
          activeModels: { chat: 'workspace-chat', inlineCompletion: 'workspace-inline' },
          modelSettings: { 'fake/ollama/m': { temperature: 0.4 } },
          providers: [{ id: 'ignored', apiKey: 'sk-LAYER-SECRET' }],
          models: { m: { name: 'ignored' } },
        }),
      })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      expect(await service.getActiveModel('chat', CTX)).toBe('local-chat')
      expect(await service.getActiveModel('inlineCompletion', CTX)).toBe('workspace-inline')
      expect(await service.getActiveModel('commit', CTX)).toBe('global-commit')
      expect(await service.getActiveModel('sessionTitle', CTX)).toBeUndefined()
      expect(await service.getActiveModel('chat')).toBe('global-chat')

      const workspaceSettings = await service.getLayerSettings('workspace', CTX)
      expect(workspaceSettings.activeModels).toEqual({
        chat: 'workspace-chat',
        inlineCompletion: 'workspace-inline',
      })
      expect(workspaceSettings.modelSettings).toEqual({
        'fake/ollama/m': { temperature: 0.4 },
      })
      expect(workspaceSettings.effectiveActiveModels).toEqual({
        chat: { modelId: 'workspace-chat', source: 'workspace' },
        inlineCompletion: { modelId: 'workspace-inline', source: 'workspace' },
        commit: { modelId: 'global-commit', source: 'global' },
      })
      expect(workspaceSettings.effectiveModelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 100, temperature: 0.4 },
      })
      expect(workspaceSettings.modelSettingSources).toEqual({
        'fake/ollama/m': { maxTokens: 'global', temperature: 'workspace' },
      })

      const localSettings = await service.getLayerSettings('local', CTX)
      expect(localSettings.modelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 50 },
      })
      expect(localSettings.effectiveActiveModels).toEqual({
        chat: { modelId: 'local-chat', source: 'local' },
        inlineCompletion: { modelId: 'workspace-inline', source: 'workspace' },
        commit: { modelId: 'global-commit', source: 'global' },
      })
      expect(localSettings.effectiveModelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 50, temperature: 0.4 },
      })
      expect(localSettings.modelSettingSources).toEqual({
        'fake/ollama/m': { maxTokens: 'local', temperature: 'workspace' },
      })

      const globalSettings = await service.getLayerSettings('global', CTX)
      expect(globalSettings.modelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 100, temperature: 0.1 },
      })
      expect(globalSettings.effectiveActiveModels).toEqual({
        chat: { modelId: 'global-chat', source: 'global' },
        commit: { modelId: 'global-commit', source: 'global' },
      })
      expect(globalSettings.effectiveModelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 100, temperature: 0.1 },
      })
      expect(globalSettings.modelSettingSources).toEqual({
        'fake/ollama/m': { maxTokens: 'global', temperature: 'global' },
      })

      expect(await service.getModelConfiguration('fake/ollama/m', CTX)).toMatchObject({
        maxTokens: 50,
        temperature: 0.4,
      })
      expect(await service.getModelConfiguration('fake/ollama/m')).toMatchObject({
        maxTokens: 100,
        temperature: 0.1,
      })

      await expect(service.getLayerSettings('workspace')).rejects.toThrow(/workspace context/)
      await expect(service.getLayerSettings('local')).rejects.toThrow(/workspace context/)

      // Reading layers never creates workspace directories/files or writes secrets.
      expect(fileService.reads).toContain(wsUri)
      expect(fileService.createdDirectories).toEqual([])
      expect(fileService.writes).toEqual([])
      service.dispose()
    })

    it('reads remote workspace files via REMOTE_SCHEME and keys local files by authority + cwd', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(
        join(dir, 'aiSettings.json'),
        JSON.stringify({ providers: [], activeModels: { chat: 'global-chat' } }),
        'utf8',
      )
      const ctx = { cwd: '/srv/repo', authority: 'wsl+Ubuntu' }
      const remoteFolder = URI.from({
        scheme: REMOTE_SCHEME,
        authority: 'wsl+ubuntu',
        path: '/srv/repo',
      })
      const remoteUri = URI.joinPath(remoteFolder, '.universe-editor', 'aiSettings.json').toString()
      const localFile = localLayerPath(dir, 'wsl+Ubuntu', ctx.cwd)
      mkdirSync(join(dir, 'ai-workspace'), { recursive: true })
      writeFileSync(localFile, JSON.stringify({ activeModels: { chat: 'remote-local' } }), 'utf8')
      const fileService = makeFakeFileService({
        [remoteUri]: JSON.stringify({ activeModels: { chat: 'remote-workspace' } }),
      })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      expect(await service.getActiveModel('chat', ctx)).toBe('remote-local')
      const workspaceSettings = await service.getLayerSettings('workspace', ctx)
      expect(workspaceSettings.activeModels).toEqual({ chat: 'remote-workspace' })
      expect(remoteUri.startsWith(`${REMOTE_SCHEME}://wsl+ubuntu/`)).toBe(true)
      expect(fileService.reads).toContain(remoteUri)
      expect(fileService.createdDirectories).toEqual([])
      expect(fileService.writes).toEqual([])
      service.dispose()
    })

    it('degrades missing or malformed layer files to empty and ignores unsupported fields', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({ [wsUri]: '{ not valid json' })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      expect((await service.getLayerSettings('workspace', CTX)).activeModels).toEqual({})
      expect(await service.getActiveModel('chat', CTX)).toBeUndefined()
      expect(fileService.createdDirectories).toEqual([])
      expect(fileService.writes).toEqual([])

      fileService.files.set(
        wsUri,
        JSON.stringify({
          activeModels: ['bad'],
          modelSettings: 'bad',
          providers: [{ id: 'p', apiKey: 'sk-SECRET' }],
        }),
      )
      const malformed = await service.getLayerSettings('workspace', CTX)
      expect(malformed.activeModels).toEqual({})
      expect(malformed.modelSettings).toEqual({})
      expect(await service.getActiveModel('chat', CTX)).toBeUndefined()
      service.dispose()
    })

    it('writes the workspace layer via IFileService, preserves unknown keys and clears empty objects', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      const globalBody = JSON.stringify({
        providers: [{ id: 'fake', apiKey: 'sk-SENTINEL-GLOBAL', protocolMap: { ollama: ['m'] } }],
        activeModels: { chat: 'global-chat' },
        modelSettings: { 'fake/ollama/m': { maxTokens: 100 } },
      })
      writeFileSync(join(dir, 'aiSettings.json'), globalBody, 'utf8')
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({
        [wsUri]: JSON.stringify({
          activeModels: { commit: 'keep-commit' },
          modelSettings: { 'fake/ollama/m': { maxTokens: 9 } },
          customTop: { keep: true },
        }),
      })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )
      addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)
      const activeEvents: string[] = []
      let layerEvents = 0
      service.onDidChangeActiveModel((e) => activeEvents.push(e.kind))
      service.onDidChangeLayer(() => layerEvents++)

      await service.setActiveModel('chat', 'workspace-chat', WORKSPACE_TARGET)
      expect(activeEvents).toEqual(['chat'])
      expect(layerEvents).toBe(1)
      expect(fileService.createdDirectories).toEqual([
        URI.joinPath(URI.file(CTX.cwd), '.universe-editor').toString(),
      ])
      expect(fileService.writes).toHaveLength(1)
      expect(fileService.writes[0]?.uri).toContain('/.aiSettings.json.')
      expect(fileService.writes[0]?.uri.endsWith('.tmp')).toBe(true)
      expect(fileService.renames).toEqual([
        {
          source: fileService.writes[0]?.uri,
          target: wsUri,
          overwrite: true,
        },
      ])
      expect(fileService.writes[0]?.content).not.toContain('sk-SENTINEL-GLOBAL')
      expect(JSON.parse(fileService.writes[0]!.content)).toEqual({
        activeModels: { commit: 'keep-commit', chat: 'workspace-chat' },
        modelSettings: { 'fake/ollama/m': { maxTokens: 9 } },
        customTop: { keep: true },
      })
      expect(readFileSync(join(dir, 'aiSettings.json'), 'utf8')).toBe(globalBody)
      expect(await service.getActiveModel('chat')).toBe('global-chat')
      expect(await service.getActiveModel('chat', CTX)).toBe('workspace-chat')

      await service.setModelConfiguration('fake/ollama/m', { maxTokens: 256 }, WORKSPACE_TARGET)
      expect(layerEvents).toBe(2)
      expect(activeEvents).toEqual(['chat'])
      expect(JSON.parse(fileService.writes[1]!.content)).toEqual({
        activeModels: { commit: 'keep-commit', chat: 'workspace-chat' },
        modelSettings: { 'fake/ollama/m': { maxTokens: 256 } },
        customTop: { keep: true },
      })

      // Middle `undefined` crosses IPC as null when a target follows it.
      await service.setActiveModel('chat', null as unknown as undefined, WORKSPACE_TARGET)
      expect(JSON.parse(fileService.writes[2]!.content).activeModels).toEqual({
        commit: 'keep-commit',
      })
      await service.setActiveModel('commit', undefined, WORKSPACE_TARGET)
      const noActive = JSON.parse(fileService.writes[3]!.content)
      expect('activeModels' in noActive).toBe(false)
      expect(noActive.customTop).toEqual({ keep: true })

      await service.setModelConfiguration('fake/ollama/m', {}, WORKSPACE_TARGET)
      const clearedConfig = JSON.parse(fileService.writes[4]!.content)
      expect('modelSettings' in clearedConfig).toBe(false)
      expect(clearedConfig.customTop).toEqual({ keep: true })
      expect(activeEvents).toEqual(['chat', 'chat', 'commit'])
      expect(layerEvents).toBe(5)
      service.dispose()
    })

    it('serializes concurrent workspace layer writes without losing either update', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const fileService = makeFakeFileService()
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      await Promise.all([
        service.setActiveModel('chat', 'w-chat', WORKSPACE_TARGET),
        service.setActiveModel('commit', 'w-commit', WORKSPACE_TARGET),
      ])
      expect(JSON.parse(fileService.writes.at(-1)!.content).activeModels).toEqual({
        chat: 'w-chat',
        commit: 'w-commit',
      })
      service.dispose()
    })

    it('rejects illegal contexts on writes and ignores them on reads', async () => {
      const { service, dir, fileService } = makeServiceFromFile(
        JSON.stringify({ providers: [], activeModels: { chat: 'global-chat' } }),
      )
      await expect(
        service.setActiveModel('chat', 'x', { layer: 'workspace', cwd: '' }),
      ).rejects.toThrow(/workspace context/)
      await expect(
        service.setActiveModel('chat', 'x', { layer: 'workspace', cwd: 'relative' }),
      ).rejects.toThrow(/workspace context/)
      await expect(
        service.setActiveModel('chat', 'x', { layer: 'local', cwd: '/work/../etc' }),
      ).rejects.toThrow(/workspace context/)
      await expect(
        service.setActiveModel('chat', 'x', { layer: 'local', cwd: '/work/\0bad' }),
      ).rejects.toThrow(/workspace context/)
      await expect(
        service.setActiveModel('chat', 'x', {
          layer: 'local',
          cwd: 'C:\\repo',
          authority: 'wsl+Ubuntu',
        }),
      ).rejects.toThrow(/workspace context/)
      expect(fileService.writes).toEqual([])
      expect(existsSync(join(dir, 'ai-workspace'))).toBe(false)

      expect(await service.getActiveModel('chat', { cwd: '../relative' })).toBe('global-chat')
      await expect(service.getLayerSettings('workspace', { cwd: '../relative' })).rejects.toThrow(
        /workspace context/,
      )
      service.dispose()
    })

    it('normalizes local-layer keys across spellings, authorities and directories', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        makeFakeFileService().service,
        async () => join(dir, 'ai-remote-cache'),
      )

      await service.setActiveModel('chat', 'local-a', {
        layer: 'local',
        cwd: '/work/project/',
      })
      expect(await service.getActiveModel('chat', { cwd: '/work/./project' })).toBe('local-a')
      await service.setActiveModel('commit', 'local-b', {
        layer: 'local',
        cwd: '/work/project',
      })
      await service.setActiveModel('chat', 'remote-a', {
        layer: 'local',
        cwd: '/srv/repo/',
        authority: 'wsl+Ubuntu',
      })
      expect(
        await service.getActiveModel('chat', { cwd: '/srv/repo', authority: 'wsl+ubuntu' }),
      ).toBe('remote-a')
      await service.setActiveModel('chat', 'elsewhere', {
        layer: 'local',
        cwd: '/work/other',
      })

      const files = await readdir(join(dir, 'ai-workspace'))
      expect(files).toHaveLength(3)
      const projectFile = localLayerPath(dir, undefined, '/work/project')
      expect(JSON.parse(readFileSync(projectFile, 'utf8')).activeModels).toEqual({
        chat: 'local-a',
        commit: 'local-b',
      })
      service.dispose()
    })

    it('does not overwrite the workspace layer on a non-ENOENT read failure', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const fileService = makeFakeFileService()
      vi.spyOn(fileService.service, 'readFileText').mockRejectedValue(
        new FileSystemError('permission denied', 'EACCES'),
      )
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      await expect(service.setActiveModel('chat', 'w-chat', WORKSPACE_TARGET)).rejects.toThrow(
        'permission denied',
      )
      expect(fileService.writes).toEqual([])
      expect(fileService.renames).toEqual([])
      service.dispose()
    })

    it('refuses to overwrite a malformed workspace layer', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({ [wsUri]: '{ broken' })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      await expect(service.setActiveModel('chat', 'w-chat', WORKSPACE_TARGET)).rejects.toThrow(
        /malformed/,
      )
      expect(fileService.files.get(wsUri)).toBe('{ broken')
      expect(fileService.writes).toEqual([])
      expect(fileService.renames).toEqual([])
      service.dispose()
    })

    it('refuses to overwrite a malformed local layer', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(join(dir, 'aiSettings.json'), JSON.stringify({ providers: [] }), 'utf8')
      const localFile = localLayerPath(dir, undefined, CTX.cwd)
      mkdirSync(join(dir, 'ai-workspace'), { recursive: true })
      writeFileSync(localFile, '{ broken', 'utf8')
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        makeFakeFileService().service,
        async () => join(dir, 'ai-remote-cache'),
      )

      await expect(service.setActiveModel('chat', 'local-chat', LOCAL_TARGET)).rejects.toThrow(
        /malformed/,
      )
      expect(readFileSync(localFile, 'utf8')).toBe('{ broken')
      service.dispose()
    })

    it('writes the local personal layer under configDir/ai-workspace with stable hash and 0600', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(
        join(dir, 'aiSettings.json'),
        JSON.stringify({
          providers: [
            { id: 'fake', apiKey: 'sk-LOCAL-GLOBAL-SECRET', protocolMap: { ollama: ['m'] } },
          ],
        }),
        'utf8',
      )
      const localFile = localLayerPath(dir, undefined, CTX.cwd)
      mkdirSync(join(dir, 'ai-workspace'), { recursive: true })
      writeFileSync(localFile, JSON.stringify({ customTop: { keep: true } }), 'utf8')
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        makeFakeFileService().service,
        async () => join(dir, 'ai-remote-cache'),
      )
      let layerEvents = 0
      service.onDidChangeLayer(() => layerEvents++)

      await Promise.all([
        service.setActiveModel('chat', 'local-chat', LOCAL_TARGET),
        service.setActiveModel('commit', 'local-commit', LOCAL_TARGET),
      ])
      expect(existsSync(localFile)).toBe(true)
      const content = readFileSync(localFile, 'utf8')
      expect(content).not.toContain('sk-LOCAL-GLOBAL-SECRET')
      expect(JSON.parse(content)).toEqual({
        customTop: { keep: true },
        activeModels: { chat: 'local-chat', commit: 'local-commit' },
      })
      if (process.platform !== 'win32') {
        expect(statSync(localFile).mode & 0o777).toBe(0o600)
      }
      expect(layerEvents).toBe(2)
      expect(await service.getActiveModel('chat')).toBeUndefined()
      expect(await service.getActiveModel('chat', CTX)).toBe('local-chat')

      await service.setActiveModel('chat', undefined, LOCAL_TARGET)
      expect(JSON.parse(readFileSync(localFile, 'utf8')).activeModels).toEqual({
        commit: 'local-commit',
      })
      await service.setActiveModel('commit', undefined, LOCAL_TARGET)
      const cleared = readFileSync(localFile, 'utf8')
      expect(cleared).not.toContain('sk-LOCAL-GLOBAL-SECRET')
      expect(JSON.parse(cleared)).toEqual({ customTop: { keep: true } })
      expect(layerEvents).toBe(4)
      service.dispose()
    })

    it('fires onDidChangeLayer after global writes and never on layer reads', async () => {
      const { service } = makeServiceFromFile(
        JSON.stringify({ providers: [{ id: 'fake', protocolMap: { ollama: ['m'] } }] }),
      )
      addProvider(service, FAKE_PROTOCOL, fakeProvider({ models: [] }).provider)
      let layerEvents = 0
      service.onDidChangeLayer(() => layerEvents++)

      await service.getActiveModel('chat', CTX)
      await service.getLayerSettings('workspace', CTX)
      await service.getLayerSettings('global', CTX)
      expect(layerEvents).toBe(0)

      await service.setActiveModel('chat', 'fake/ollama/m')
      expect(layerEvents).toBe(1)
      await service.setModelConfiguration('fake/ollama/m', { maxTokens: 5 })
      expect(layerEvents).toBe(2)
      await service.setActiveModel('chat', 'fake/ollama/m', {
        layer: 'global',
        cwd: CTX.cwd,
      })
      expect(layerEvents).toBe(3)
      service.dispose()
    })

    it('applies layered modelSettings to requests without putting context into options or AI Debug', async () => {
      const SENTINEL = 'sk-SENTINEL-REQUEST-9f3a'
      const dir = mkTempDir('ai-settings-layers-')
      const sessionDir = mkTempDir('ai-debug-session-')
      writeFileSync(
        join(dir, 'aiSettings.json'),
        JSON.stringify({
          providers: [{ id: 'fake', apiKey: SENTINEL, protocolMap: { ollama: ['m'] } }],
          modelSettings: { 'fake/ollama/m': { maxTokens: 100 } },
        }),
        'utf8',
      )
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({
        [wsUri]: JSON.stringify({ modelSettings: { 'fake/ollama/m': { maxTokens: 321 } } }),
      })
      const logEntries: string[] = []
      class SpyLogger extends AbstractLogger {
        protected override _log(_level: LogLevel, message: string): void {
          logEntries.push(message)
        }
      }
      const spyLogger = new SpyLogger()
      const logService: ILoggerService = {
        _serviceBrand: undefined,
        createLogger: () => spyLogger,
        setLevel: (level) => spyLogger.setLevel(level),
        getLevel: () => spyLogger.level,
      }
      const recorder = new AiDebugRecorder(
        { getSessionDir: () => sessionDir } as unknown as LogMainService,
        logService,
      )
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        logService,
        recorder,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )
      const handle = fakeProvider({
        run: (source, result) => {
          source.emitOne({ type: 'text', value: 'layer reply' })
          source.resolve()
          result.complete({})
        },
      })
      addProvider(service, FAKE_PROTOCOL, handle.provider)

      const ended = collectEnd(service)
      await service.startRequest(
        'ctx-guard',
        userMsg,
        { modelId: 'fake/ollama/m', temperature: 0.9 },
        CTX,
      )
      await ended

      const options = handle.lastOptions()
      expect(options?.modelConfiguration).toMatchObject({ maxTokens: 321 })
      expect('context' in (options ?? {})).toBe(false)
      expect(JSON.stringify(options)).not.toContain(CTX.cwd)

      const path = join(sessionDir, 'ai-debug.jsonl')
      await waitForFile(path)
      const recordText = readFileSync(path, 'utf8')
      expect(recordText).toContain('ctx-guard')
      expect(recordText).not.toContain(CTX.cwd)
      expect(recordText).not.toContain(SENTINEL)
      const summaries = recorder.listRecords()
      expect(summaries).toHaveLength(1)
      expect(JSON.stringify(summaries)).not.toContain(CTX.cwd)
      const full = recorder.getRecord(summaries[0]!.id)
      expect(JSON.stringify(full)).not.toContain(CTX.cwd)
      expect(JSON.stringify(full)).not.toContain(SENTINEL)
      expect(logEntries.join('\n')).not.toContain(CTX.cwd)

      // A later layer write must never copy global provider secrets into the shared file.
      await service.setActiveModel('chat', 'fake/ollama/m', WORKSPACE_TARGET)
      const written = fileService.writes.at(-1)?.content ?? ''
      expect(written).not.toContain(SENTINEL)
      expect(written).not.toContain('apiKey')
      expect(written).not.toContain('providers')
      expect(JSON.parse(written)).toEqual({
        modelSettings: { 'fake/ollama/m': { maxTokens: 321 } },
        activeModels: { chat: 'fake/ollama/m' },
      })
      recorder.dispose()
      service.dispose()
    })

    it('rejects unknown runtime layers and ignores malformed layer entries', async () => {
      const dir = mkTempDir('ai-settings-layers-')
      writeFileSync(
        join(dir, 'aiSettings.json'),
        JSON.stringify({ providers: [], activeModels: { chat: 'global-chat' } }),
        'utf8',
      )
      const wsUri = workspaceLayerUri(CTX.cwd)
      const fileService = makeFakeFileService({
        [wsUri]: JSON.stringify({
          activeModels: { chat: '   ', commit: 'workspace-commit' },
          modelSettings: {
            'fake/ollama/m': {
              maxTokens: 120,
              nested: null,
              temperature: null,
            },
          },
        }),
      })
      const service = new AiModelMainService(
        makeConfigLocation(dir),
        undefined,
        undefined,
        fileService.service,
        async () => join(dir, 'ai-remote-cache'),
      )

      // A blank layer value must not shadow the global selection.
      expect(await service.getActiveModel('chat', CTX)).toBe('global-chat')
      expect(await service.getActiveModel('commit', CTX)).toBe('workspace-commit')
      expect((await service.getLayerSettings('workspace', CTX)).modelSettings).toEqual({
        'fake/ollama/m': { maxTokens: 120 },
      })

      await expect(service.getLayerSettings('bogus' as never, CTX)).rejects.toThrow(
        /unknown config layer/,
      )
      await expect(
        service.setActiveModel('chat', 'x', { layer: 'bogus', cwd: CTX.cwd } as never),
      ).rejects.toThrow(/unknown config layer/)
      await expect(
        service.setModelConfiguration('fake/ollama/m', { maxTokens: 1 }, {
          layer: 'bogus',
          cwd: CTX.cwd,
        } as never),
      ).rejects.toThrow(/unknown config layer/)

      await service.setActiveModel('chat', '  ', WORKSPACE_TARGET)
      expect(JSON.parse(fileService.writes.at(-1)?.content ?? '{}').activeModels).toEqual({
        commit: 'workspace-commit',
      })
      service.dispose()
    })
  })
})
