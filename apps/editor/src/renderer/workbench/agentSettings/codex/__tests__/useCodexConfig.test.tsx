/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useCodexConfig: applyAuthentication drives the matching applyCredential
 *  intent (self-contained gateway, or ChatGPT login); setModel writes
 *  config.toml. activeAuth is re-read from disk, and onDidChangeAuth also
 *  refreshes the settings snapshot (the watch covers config.toml too).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  Emitter,
  IAiModelService,
  INotificationService,
  InstantiationService,
  IWorkspaceService,
  ServiceCollection,
  URI,
  type AiProviderEntry,
} from '@universe-editor/platform'
import {
  CODEX_GATEWAY_PROVIDER_ID,
  ICodexConfigService,
  type AgentConfigTarget,
  type CodexAuthStatus,
  type CodexCredentialIntent,
  type CodexSettings,
  type CodexSettingsPatch,
} from '../../../../../shared/ipc/codexConfigService.js'
import { AGENT_SUBSCRIPTION_AUTH } from '../../../../../shared/ipc/claudeConfigService.js'
import type { AgentActiveAuth } from '../../../../../shared/ai/agentActiveAuth.js'
import type { AgentConfigSelection } from '../../agentConfigLayers.js'
import { ServicesContext } from '../../../useService.js'
import { useCodexConfig } from '../useCodexConfig.js'

function makeAiService(entries: readonly AiProviderEntry[]): IAiModelService {
  return {
    _serviceBrand: undefined,
    async getProviders() {
      return entries
    },
    async getModelKnowledge() {
      return {}
    },
  } as unknown as IAiModelService
}

interface NotificationRecord {
  severity: unknown
  message: string
}

function makeNotificationService(notifications: NotificationRecord[] = []): INotificationService {
  return {
    _serviceBrand: undefined,
    notify: (options: { severity: unknown; message: string }) => {
      notifications.push({ severity: options.severity, message: options.message })
      return { dispose: () => {}, update: () => {} }
    },
  } as unknown as INotificationService
}

const LOGGED_OUT: CodexAuthStatus = { active: 'none', hasApiKey: false }

function applyCodexPatch(current: CodexSettings, p: CodexSettingsPatch): CodexSettings {
  const next: CodexSettings = { ...current }
  for (const [key, value] of Object.entries(p)) {
    if (value === null) delete next[key]
    else if (value !== undefined) next[key] = value
  }
  return next
}

function layerKey(target: AgentConfigTarget): string {
  return target.scope === 'user' ? 'user' : `${target.scope}:${target.cwd}`
}

function makeCodexService(initial: { activeAuth: AgentActiveAuth }) {
  let settings: CodexSettings = {}
  let activeAuth = initial.activeAuth
  const layerData = new Map<string, CodexSettings>()
  const intents: CodexCredentialIntent[] = []
  const credentialAuthorities: (string | undefined)[] = []
  const patchCalls: CodexSettingsPatch[] = []
  const patchAuthorities: (string | undefined)[] = []
  const readAuthorities: (string | undefined)[] = []
  const layerPatches: {
    patch: CodexSettingsPatch
    target: AgentConfigTarget
    authority: string | undefined
  }[] = []
  const layerReads: { target: AgentConfigTarget; authority: string | undefined }[] = []
  const layerPathCalls: { target: AgentConfigTarget; authority: string | undefined }[] = []
  const resolveAuthAuthorities: (string | undefined)[] = []
  const onDidChangeAuth = new Emitter<void>()
  let layerReadInterceptor: ((target: AgentConfigTarget) => Promise<void> | undefined) | undefined
  let layerPatchInterceptor:
    | ((patch: CodexSettingsPatch, target: AgentConfigTarget) => Promise<void> | undefined)
    | undefined
  const service = {
    _serviceBrand: undefined,
    onDidChangeAuth: onDidChangeAuth.event,
    async read(authority?: string): Promise<CodexSettings> {
      readAuthorities.push(authority)
      return settings
    },
    async patch(p: CodexSettingsPatch, authority?: string): Promise<void> {
      patchCalls.push(p)
      patchAuthorities.push(authority)
      settings = applyCodexPatch(settings, p)
    },
    async applyCredential(
      intent: CodexCredentialIntent,
      authority?: string,
    ): Promise<CodexAuthStatus> {
      intents.push(intent)
      credentialAuthorities.push(authority)
      if (intent.kind === 'gateway') {
        activeAuth = { kind: 'provider', providerId: 'gw' }
      } else if (intent.kind === 'chatgpt') {
        activeAuth = { kind: 'subscription' }
      } else {
        activeAuth = { kind: 'none' }
      }
      return LOGGED_OUT
    },
    async configPath(): Promise<string> {
      return '/home/u/.codex/config.toml'
    },
    async readLayer(target: AgentConfigTarget, authority?: string): Promise<CodexSettings> {
      layerReads.push({ target, authority })
      await layerReadInterceptor?.(target)
      return layerData.get(layerKey(target)) ?? {}
    },
    async patchLayer(
      p: CodexSettingsPatch,
      target: AgentConfigTarget,
      authority?: string,
    ): Promise<void> {
      layerPatches.push({ patch: p, target, authority })
      await layerPatchInterceptor?.(p, target)
      layerData.set(layerKey(target), applyCodexPatch(layerData.get(layerKey(target)) ?? {}, p))
    },
    async configPathLayer(target: AgentConfigTarget, authority?: string): Promise<string> {
      layerPathCalls.push({ target, authority })
      if (target.scope === 'user') return '/home/u/.codex/config.toml'
      return target.scope === 'project'
        ? `${target.cwd}/.codex/config.toml`
        : `${target.cwd}/.codex/config.local.toml`
    },
    async readAuthStatus(): Promise<CodexAuthStatus> {
      return LOGGED_OUT
    },
    async resolveActiveAuth(authority?: string): Promise<AgentActiveAuth> {
      resolveAuthAuthorities.push(authority)
      return activeAuth
    },
    async checkGatewayConnectivity(): Promise<boolean> {
      return true
    },
  } as unknown as ICodexConfigService
  return {
    service,
    intents,
    credentialAuthorities,
    patchCalls,
    patchAuthorities,
    readAuthorities,
    layerPatches,
    layerReads,
    layerPathCalls,
    resolveAuthAuthorities,
    onDidChangeAuth,
    setLayerReadInterceptor(
      fn: ((target: AgentConfigTarget) => Promise<void> | undefined) | undefined,
    ) {
      layerReadInterceptor = fn
    },
    setLayerPatchInterceptor(
      fn:
        | ((patch: CodexSettingsPatch, target: AgentConfigTarget) => Promise<void> | undefined)
        | undefined,
    ) {
      layerPatchInterceptor = fn
    },
    getSettings: () => settings,
    getLayer: (target: AgentConfigTarget) => layerData.get(layerKey(target)) ?? {},
    setOnDisk: (next: CodexSettings) => {
      settings = next
    },
    setLayer: (target: AgentConfigTarget, next: CodexSettings) => {
      layerData.set(layerKey(target), next)
    },
    setActiveAuthOnDisk: (next: AgentActiveAuth) => {
      activeAuth = next
    },
  }
}

function makeRemoteWorkspace(authority: string): IWorkspaceService {
  const folder = URI.from({ scheme: 'remote-ssh', authority, path: '/repo' })
  return {
    _serviceBrand: undefined,
    current: { folder, name: 'repo' },
    onDidChangeWorkspace: new Emitter<unknown>().event,
  } as unknown as IWorkspaceService
}

function setup(
  service: ICodexConfigService,
  entries: readonly AiProviderEntry[] = [],
  initialSelection?: AgentConfigSelection,
  workspace?: IWorkspaceService,
  notifications: NotificationRecord[] = [],
) {
  const services = new ServiceCollection()
  services.set(ICodexConfigService, service)
  services.set(IAiModelService, makeAiService(entries))
  services.set(INotificationService, makeNotificationService(notifications))
  if (workspace) services.set(IWorkspaceService, workspace)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  return renderHook(
    ({ selection }: { selection: AgentConfigSelection | undefined }) => useCodexConfig(selection),
    { wrapper, initialProps: { selection: initialSelection } },
  )
}

const GATEWAY_ENTRY: AiProviderEntry = {
  id: 'gw',
  apiKey: 'tok-1',
  baseUrl: 'https://gw.example.com',
  protocolMap: { 'openai-responses': [] },
}

describe('useCodexConfig', () => {
  afterEach(() => cleanup())

  it('applies a self-contained gateway and reflects the provider as the active auth', async () => {
    const { service, intents } = makeCodexService({ activeAuth: { kind: 'none' } })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('gw')
    })

    expect(intents).toEqual([
      { kind: 'gateway', baseUrl: 'https://gw.example.com', apiKey: 'tok-1', providerName: 'gw' },
    ])
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'gw' })
  })

  it('switches to the ChatGPT login for @subscription', async () => {
    const { service, intents } = makeCodexService({
      activeAuth: { kind: 'provider', providerId: 'gw' },
    })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
    })

    expect(intents).toEqual([{ kind: 'chatgpt' }])
    expect(result.current.activeAuth).toEqual({ kind: 'subscription' })
  })

  it('writes config.toml model', async () => {
    const { service, patchCalls } = makeCodexService({
      activeAuth: { kind: 'provider', providerId: 'gw' },
    })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel('gpt-5.5')
    })

    expect(patchCalls).toEqual([{ model: 'gpt-5.5' }])
    expect(result.current.settings.model).toBe('gpt-5.5')
  })

  it('clears config.toml model when the pick is unset', async () => {
    const { service, patchCalls } = makeCodexService({
      activeAuth: { kind: 'provider', providerId: 'gw' },
    })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel(undefined)
    })

    expect(patchCalls).toEqual([{ model: null }])
    expect(result.current.settings.model).toBeUndefined()
  })

  it('rereads settings AND active auth when config.toml / auth.json change on disk', async () => {
    // The watch covers both files, so one event has to refresh all three reads —
    // a `codex login` in the CLI changes the credential without touching model.
    const { service, onDidChangeAuth, setOnDisk, setActiveAuthOnDisk } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    setOnDisk({ model: 'gpt-5.5' })
    setActiveAuthOnDisk({ kind: 'provider', providerId: 'gw' })
    await act(async () => {
      onDidChangeAuth.fire()
    })

    await waitFor(() => expect(result.current.settings.model).toBe('gpt-5.5'))
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'gw' })
  })

  it('loads all layers and computes the effective shallow merge', async () => {
    const { service, setLayer, setOnDisk } = makeCodexService({ activeAuth: { kind: 'none' } })
    setOnDisk({ model: 'u-model', approval_policy: 'untrusted', sandbox_mode: 'read-only' })
    setLayer(
      { scope: 'project', cwd: '/repo' },
      { model: 'p-model', approval_policy: 'on-request' },
    )
    setLayer({ scope: 'local', cwd: '/repo' }, { model: 'l-model' })
    const { result } = setup(service, [], {
      scope: 'local',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    expect(result.current.scope).toBe('local')
    expect(result.current.settings).toEqual({ model: 'l-model' })
    expect(result.current.configPath).toBe('/repo/.codex/config.local.toml')
    expect(result.current.effectiveSettings).toEqual({
      model: 'l-model',
      approval_policy: 'on-request',
      sandbox_mode: 'read-only',
    })
    expect(result.current.effectiveSourceOf('model')).toBe('local')
    expect(result.current.effectiveSourceOf('approval_policy')).toBe('project')
    expect(result.current.effectiveSourceOf('sandbox_mode')).toBe('user')
    expect(result.current.inheritedSettings).toEqual({
      model: 'p-model',
      approval_policy: 'on-request',
      sandbox_mode: 'read-only',
    })
    expect(result.current.inheritedSourceOf('model')).toBe('project')
  })

  it('writes patches and model picks to the selected layer', async () => {
    const { service, patchCalls, layerPatches } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result, rerender } = setup(
      service,
      [],
      { scope: 'project', cwd: '/repo', authority: 'host' },
      makeRemoteWorkspace('host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel('p-model')
    })
    expect(layerPatches.at(-1)).toMatchObject({
      patch: { model: 'p-model' },
      target: { scope: 'project', cwd: '/repo' },
      authority: 'host',
    })
    expect(patchCalls).toEqual([])
    expect(result.current.settings.model).toBe('p-model')

    await act(async () => {
      await result.current.patch({ approval_policy: 'never' })
    })
    expect(layerPatches.at(-1)?.patch).toEqual({ approval_policy: 'never' })

    rerender({ selection: { scope: 'local', cwd: '/repo', authority: 'host' } })
    await waitFor(() => expect(result.current.configPath).toBe('/repo/.codex/config.local.toml'))
    await act(async () => {
      await result.current.setModel('l-model')
    })
    expect(layerPatches.at(-1)).toMatchObject({
      patch: { model: 'l-model' },
      target: { scope: 'local', cwd: '/repo' },
      authority: 'host',
    })
    expect(result.current.settings.model).toBe('l-model')

    rerender({ selection: { scope: 'user', cwd: undefined, authority: undefined } })
    await waitFor(() => expect(result.current.configPath).toBe('/home/u/.codex/config.toml'))
    await act(async () => {
      await result.current.setModel('u-model')
    })
    expect(patchCalls.at(-1)).toEqual({ model: 'u-model' })
    expect(result.current.settings.model).toBe('u-model')
  })

  it('applies user credentials on the window host', async () => {
    const { service, intents, credentialAuthorities, patchCalls, layerPatches } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result } = setup(
      service,
      [GATEWAY_ENTRY],
      { scope: 'user', cwd: undefined, authority: undefined },
      makeRemoteWorkspace('window-host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('gw')
    })

    expect(intents).toEqual([
      { kind: 'gateway', baseUrl: 'https://gw.example.com', apiKey: 'tok-1', providerName: 'gw' },
    ])
    expect(credentialAuthorities).toEqual(['window-host'])
    expect(patchCalls).toEqual([])
    expect(layerPatches).toEqual([])
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'gw' })
  })

  it('blocks credential writes on the shared project layer with a warning', async () => {
    const { service, intents, credentialAuthorities, patchCalls, layerPatches } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const notifications: NotificationRecord[] = []
    const { result } = setup(
      service,
      [GATEWAY_ENTRY],
      { scope: 'project', cwd: '/repo', authority: 'layer-host' },
      makeRemoteWorkspace('window-host'),
      notifications,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('gw')
    })

    expect(intents).toEqual([])
    expect(credentialAuthorities).toEqual([])
    expect(patchCalls).toEqual([])
    expect(layerPatches).toEqual([])
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.message).toContain('project layer')
    expect(result.current.settings).toEqual({})
  })

  it('writes a local gateway credential only to the local layer and preserves sibling providers', async () => {
    const {
      service,
      intents,
      credentialAuthorities,
      patchCalls,
      layerPatches,
      setLayer,
      setOnDisk,
      getSettings,
    } = makeCodexService({ activeAuth: { kind: 'none' } })
    setOnDisk({ model: 'user-model' })
    setLayer(
      { scope: 'local', cwd: '/repo' },
      {
        model_providers: {
          acme: {
            base_url: 'https://acme.example.com/v1',
            experimental_bearer_token: 'acme-token',
          },
          [CODEX_GATEWAY_PROVIDER_ID]: { base_url: 'https://old.example.com/v1' },
        },
      },
    )
    const { result } = setup(
      service,
      [GATEWAY_ENTRY],
      { scope: 'local', cwd: '/repo', authority: 'layer-host' },
      makeRemoteWorkspace('window-host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('gw')
    })

    expect(intents).toEqual([])
    expect(credentialAuthorities).toEqual([])
    expect(patchCalls).toEqual([])
    expect(layerPatches).toHaveLength(1)
    expect(layerPatches[0]).toEqual({
      patch: {
        model_provider: CODEX_GATEWAY_PROVIDER_ID,
        model_providers: {
          acme: {
            base_url: 'https://acme.example.com/v1',
            experimental_bearer_token: 'acme-token',
          },
          [CODEX_GATEWAY_PROVIDER_ID]: {
            name: 'gw',
            base_url: 'https://gw.example.com',
            wire_api: 'responses',
            supports_websockets: false,
            experimental_bearer_token: 'tok-1',
          },
        },
      },
      target: { scope: 'local', cwd: '/repo' },
      authority: 'layer-host',
    })
    expect(getSettings()).toEqual({ model: 'user-model' })
    expect(result.current.settings.model_provider).toBe(CODEX_GATEWAY_PROVIDER_ID)
  })

  it('switches the local layer to the subscription and removes only its gateway provider', async () => {
    const { service, intents, layerPatches, setLayer, setOnDisk, getSettings } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    setOnDisk({
      model: 'user-model',
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
      model_providers: {
        acme: { base_url: 'https://acme.example.com/v1', experimental_bearer_token: 'acme-token' },
      },
    })
    setLayer(
      { scope: 'local', cwd: '/repo' },
      {
        model_provider: CODEX_GATEWAY_PROVIDER_ID,
        model_providers: {
          acme: { base_url: 'https://acme.example.com/v1' },
          [CODEX_GATEWAY_PROVIDER_ID]: {
            base_url: 'https://gw.example.com',
            experimental_bearer_token: 'tok-1',
          },
        },
      },
    )
    const { result } = setup(service, [], { scope: 'local', cwd: '/repo', authority: undefined })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
    })

    expect(intents).toEqual([])
    expect(layerPatches.at(-1)).toEqual({
      patch: {
        model_provider: 'openai',
        model_providers: { acme: { base_url: 'https://acme.example.com/v1' } },
      },
      target: { scope: 'local', cwd: '/repo' },
      authority: undefined,
    })
    expect(getSettings()).toEqual({
      model: 'user-model',
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
      model_providers: {
        acme: { base_url: 'https://acme.example.com/v1', experimental_bearer_token: 'acme-token' },
      },
    })
  })

  it('deletes local model_providers when no sibling providers remain', async () => {
    const { service, layerPatches, setLayer } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    setLayer(
      { scope: 'local', cwd: '/repo' },
      {
        model_provider: CODEX_GATEWAY_PROVIDER_ID,
        model_providers: {
          [CODEX_GATEWAY_PROVIDER_ID]: {
            base_url: 'https://gw.example.com',
            experimental_bearer_token: 'tok-1',
          },
        },
      },
    )
    const { result } = setup(service, [], { scope: 'local', cwd: '/repo', authority: undefined })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication(undefined)
    })

    expect(layerPatches.at(-1)?.patch).toEqual({
      model_provider: 'openai',
      model_providers: null,
    })
  })

  it('uses window authority for user reads and target authority for layer files', async () => {
    const { service, readAuthorities, layerReads, layerPathCalls, resolveAuthAuthorities } =
      makeCodexService({ activeAuth: { kind: 'none' } })
    const { result } = setup(
      service,
      [],
      { scope: 'local', cwd: '/remote/repo', authority: 'layer-host' },
      makeRemoteWorkspace('window-host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    expect(readAuthorities).toContain('window-host')
    expect(layerReads.length).toBeGreaterThan(0)
    expect(layerReads.every((call) => call.authority === 'layer-host')).toBe(true)
    expect(layerPathCalls.at(-1)).toMatchObject({
      target: { scope: 'local', cwd: '/remote/repo' },
      authority: 'layer-host',
    })
    expect(resolveAuthAuthorities).toContain('window-host')
  })

  it('strips credential keys from project patches and warns, while local patches keep credentials', async () => {
    const { service, layerPatches, patchCalls } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const notifications: NotificationRecord[] = []
    const { result, rerender } = setup(
      service,
      [],
      { scope: 'project', cwd: '/repo', authority: undefined },
      undefined,
      notifications,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.patch({
        custom_flag: 'ok',
        api_key: 'secret',
        experimental_bearer_token: 'secret',
        OPENAI_API_KEY: 'secret',
        model_providers: {
          gw: { base_url: 'https://gw.example.com', experimental_bearer_token: 'secret' },
        },
      })
    })
    expect(layerPatches.at(-1)?.patch).toEqual({
      custom_flag: 'ok',
      model_providers: { gw: { base_url: 'https://gw.example.com' } },
    })
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.message).toContain('Credential keys')

    await act(async () => {
      await result.current.patch({ api_key: null })
    })
    expect(layerPatches.at(-1)?.patch).toEqual({ api_key: null })
    expect(notifications).toHaveLength(1)

    rerender({ selection: { scope: 'local', cwd: '/repo', authority: undefined } })
    await waitFor(() => expect(result.current.configPath).toBe('/repo/.codex/config.local.toml'))
    const count = layerPatches.length
    const localPatch = { auth_token: 'secret', credentials: { token: 'x' } }
    await act(async () => {
      await result.current.patch(localPatch)
    })
    expect(layerPatches).toHaveLength(count + 1)
    expect(layerPatches.at(-1)?.patch).toEqual(localPatch)
    expect(notifications).toHaveLength(1)

    rerender({ selection: { scope: 'user', cwd: undefined, authority: undefined } })
    await waitFor(() => expect(result.current.configPath).toBe('/home/u/.codex/config.toml'))
    await act(async () => {
      await result.current.patch({ api_key: 'literal-user-value' })
    })
    expect(patchCalls.at(-1)).toEqual({ api_key: 'literal-user-value' })
  })

  it('serializes concurrent public patches in invocation order', async () => {
    const { service, layerPatches, setLayerPatchInterceptor } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result } = setup(service, [], {
      scope: 'project',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = 0
    setLayerPatchInterceptor(() => {
      started += 1
      return started === 1 ? gate : undefined
    })

    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.patch({ approval_policy: 'never' })
      second = result.current.patch({ sandbox_mode: 'workspace-write' })
    })
    await waitFor(() => expect(layerPatches).toHaveLength(1))
    expect(started).toBe(1)

    await act(async () => {
      release()
      await Promise.all([first, second])
    })

    expect(layerPatches.map((call) => call.patch)).toEqual([
      { approval_policy: 'never' },
      { sandbox_mode: 'workspace-write' },
    ])
    expect(result.current.settings).toMatchObject({
      approval_policy: 'never',
      sandbox_mode: 'workspace-write',
    })
  })

  it('serializes authentication writes with config patches', async () => {
    const { service, layerPatches, intents, setLayerPatchInterceptor } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result } = setup(
      service,
      [GATEWAY_ENTRY],
      { scope: 'local', cwd: '/repo', authority: undefined },
      undefined,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    setLayerPatchInterceptor(() => gate)

    let patchPromise!: Promise<void>
    let authPromise!: Promise<void>
    act(() => {
      patchPromise = result.current.patch({ approval_policy: 'never' })
      authPromise = result.current.applyAuthentication('gw')
    })
    await waitFor(() => expect(layerPatches).toHaveLength(1))
    expect(intents).toHaveLength(0)

    await act(async () => {
      release()
      await Promise.all([patchPromise, authPromise])
    })

    expect(layerPatches).toHaveLength(2)
    expect(layerPatches[0]?.patch).toEqual({ approval_policy: 'never' })
    expect(layerPatches[1]?.patch).toMatchObject({
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
    })
    expect(intents).toHaveLength(0)
    expect(result.current.settings).toMatchObject({
      approval_policy: 'never',
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
    })
  })

  it('drops a late refresh from a patch started in the previous scope', async () => {
    const { service, layerPatches, setLayer, setLayerPatchInterceptor, setLayerReadInterceptor } =
      makeCodexService({ activeAuth: { kind: 'none' } })
    setLayer({ scope: 'project', cwd: '/a' }, { model: 'a-model' })
    setLayer({ scope: 'project', cwd: '/b' }, { model: 'b-model' })
    const { result, rerender } = setup(service, [], {
      scope: 'project',
      cwd: '/a',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings.model).toBe('a-model')

    let releasePatch!: () => void
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve
    })
    setLayerPatchInterceptor((p) => (p.model === 'a-next' ? patchGate : undefined))

    let patchPromise!: Promise<void>
    act(() => {
      patchPromise = result.current.patch({ model: 'a-next' })
    })
    await waitFor(() => expect(layerPatches).toHaveLength(1))

    let releaseNewScope!: () => void
    const newScopeGate = new Promise<void>((resolve) => {
      releaseNewScope = resolve
    })
    setLayerReadInterceptor((target) =>
      'cwd' in target && target.cwd === '/b' ? newScopeGate : undefined,
    )

    rerender({ selection: { scope: 'project', cwd: '/b', authority: undefined } })
    expect(result.current.loaded).toBe(false)

    await act(async () => {
      releasePatch()
      await patchPromise
    })
    expect(result.current.loaded).toBe(false)

    await act(async () => {
      releaseNewScope()
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.settings.model).toBe('b-model')
  })

  it('rereads project/local layers when the auth event fires', async () => {
    const { service, onDidChangeAuth, setLayer } = makeCodexService({
      activeAuth: { kind: 'none' },
    })
    const { result } = setup(service, [], {
      scope: 'local',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    setLayer({ scope: 'local', cwd: '/repo' }, { sandbox_mode: 'workspace-write' })
    await act(async () => {
      onDidChangeAuth.fire()
    })
    await waitFor(() =>
      expect(result.current.effectiveSettings.sandbox_mode).toBe('workspace-write'),
    )
    expect(result.current.settings.sandbox_mode).toBe('workspace-write')
    expect(result.current.effectiveSourceOf('sandbox_mode')).toBe('local')
  })
})
