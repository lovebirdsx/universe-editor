/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  useClaudeConfig: applyAuthentication injects the derived credential env (or
 *  clears it for `@subscription`) and re-reads the effective auth from disk; the
 *  model picks live ONLY in settings.json, so nothing can mirror them out of
 *  sync. onDidChangeConfig refreshes settings / auth status / active auth live.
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
  AGENT_SUBSCRIPTION_AUTH,
  IClaudeConfigService,
  type AgentConfigTarget,
  type ClaudeAuthStatus,
  type ClaudeSettings,
  type ClaudeSettingsPatch,
} from '../../../../../shared/ipc/claudeConfigService.js'
import type { AgentActiveAuth } from '../../../../../shared/ai/agentActiveAuth.js'
import type { AgentConfigSelection } from '../../agentConfigLayers.js'
import { ServicesContext } from '../../../useService.js'
import { useClaudeConfig } from '../useClaudeConfig.js'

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
  readonly severity: unknown
  readonly message: string
}

function makeNotificationService(records: NotificationRecord[] = []): INotificationService {
  return {
    _serviceBrand: undefined,
    notify: (options: { severity: unknown; message: string }) => {
      records.push({ severity: options.severity, message: options.message })
      return { dispose: () => {}, update: () => {} }
    },
  } as unknown as INotificationService
}

function applyClaudePatch(current: ClaudeSettings, p: ClaudeSettingsPatch): ClaudeSettings {
  const next: ClaudeSettings = { ...current }
  for (const [key, value] of Object.entries(p)) {
    if (key === 'env') continue
    if (value === null) delete next[key]
    else if (value !== undefined) next[key] = value
  }
  if (p.env) {
    const env: Record<string, string> = { ...(next.env ?? {}) }
    for (const [key, value] of Object.entries(p.env)) {
      if (value === null) delete env[key]
      else env[key] = value
    }
    if (Object.keys(env).length > 0) next.env = env
    else delete next.env
  }
  return next
}

function layerKey(target: AgentConfigTarget): string {
  return target.scope === 'user' ? 'user' : `${target.scope}:${target.cwd}`
}

function makeClaudeService(initial: { settings: ClaudeSettings }) {
  let settings = initial.settings
  const layerData = new Map<string, ClaudeSettings>()
  const patchCalls: ClaudeSettingsPatch[] = []
  const patchAuthorities: (string | undefined)[] = []
  const readAuthorities: (string | undefined)[] = []
  const layerPatches: {
    patch: ClaudeSettingsPatch
    target: AgentConfigTarget
    authority: string | undefined
  }[] = []
  const layerReads: { target: AgentConfigTarget; authority: string | undefined }[] = []
  const layerPathCalls: { target: AgentConfigTarget; authority: string | undefined }[] = []
  const configPathAuthorities: (string | undefined)[] = []
  const resolveAuthAuthorities: (string | undefined)[] = []
  const onDidChangeConfig = new Emitter<void>()
  let layerReadInterceptor: ((target: AgentConfigTarget) => Promise<void> | undefined) | undefined
  let layerPatchInterceptor:
    | ((patch: ClaudeSettingsPatch, target: AgentConfigTarget) => Promise<void> | undefined)
    | undefined
  const service = {
    _serviceBrand: undefined,
    onDidChangeConfig: onDidChangeConfig.event,
    async read(authority?: string): Promise<ClaudeSettings> {
      readAuthorities.push(authority)
      return settings
    },
    async patch(p: ClaudeSettingsPatch, authority?: string): Promise<void> {
      patchCalls.push(p)
      patchAuthorities.push(authority)
      settings = applyClaudePatch(settings, p)
    },
    async configPath(authority?: string): Promise<string> {
      configPathAuthorities.push(authority)
      return '/home/u/.claude/settings.json'
    },
    async readLayer(target: AgentConfigTarget, authority?: string): Promise<ClaudeSettings> {
      layerReads.push({ target, authority })
      await layerReadInterceptor?.(target)
      return layerData.get(layerKey(target)) ?? {}
    },
    async patchLayer(
      p: ClaudeSettingsPatch,
      target: AgentConfigTarget,
      authority?: string,
    ): Promise<void> {
      layerPatches.push({ patch: p, target, authority })
      await layerPatchInterceptor?.(p, target)
      layerData.set(layerKey(target), applyClaudePatch(layerData.get(layerKey(target)) ?? {}, p))
    },
    async configPathLayer(target: AgentConfigTarget, authority?: string): Promise<string> {
      layerPathCalls.push({ target, authority })
      if (target.scope === 'user') return '/home/u/.claude/settings.json'
      return target.scope === 'project'
        ? `${target.cwd}/.claude/settings.json`
        : `${target.cwd}/.claude/settings.local.json`
    },
    async readAuthStatus(): Promise<ClaudeAuthStatus> {
      return { loggedIn: false, expired: false }
    },
    async resolveActiveAuth(authority?: string): Promise<AgentActiveAuth> {
      resolveAuthAuthorities.push(authority)
      const env = settings.env ?? {}
      if (env['ANTHROPIC_AUTH_TOKEN'] && env['ANTHROPIC_BASE_URL']) {
        return { kind: 'provider', providerId: 'gw' }
      }
      if (env['ANTHROPIC_API_KEY']) return { kind: 'provider', providerId: 'anthropic' }
      return { kind: 'none' }
    },
    async checkGatewayConnectivity(): Promise<boolean> {
      return true
    },
  } as unknown as IClaudeConfigService
  return {
    service,
    patchCalls,
    patchAuthorities,
    readAuthorities,
    layerPatches,
    layerReads,
    layerPathCalls,
    configPathAuthorities,
    resolveAuthAuthorities,
    onDidChangeConfig,
    setLayerReadInterceptor(
      fn: ((target: AgentConfigTarget) => Promise<void> | undefined) | undefined,
    ) {
      layerReadInterceptor = fn
    },
    setLayerPatchInterceptor(
      fn:
        | ((patch: ClaudeSettingsPatch, target: AgentConfigTarget) => Promise<void> | undefined)
        | undefined,
    ) {
      layerPatchInterceptor = fn
    },
    getSettings: () => settings,
    getLayer: (target: AgentConfigTarget) => layerData.get(layerKey(target)) ?? {},
    setOnDisk: (next: ClaudeSettings) => {
      settings = next
    },
    setLayer: (target: AgentConfigTarget, next: ClaudeSettings) => {
      layerData.set(layerKey(target), next)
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
  service: IClaudeConfigService,
  entries: readonly AiProviderEntry[] = [],
  initialSelection?: AgentConfigSelection,
  workspace?: IWorkspaceService,
  notifications: NotificationRecord[] = [],
) {
  const services = new ServiceCollection()
  services.set(IClaudeConfigService, service)
  services.set(IAiModelService, makeAiService(entries))
  services.set(INotificationService, makeNotificationService(notifications))
  if (workspace) services.set(IWorkspaceService, workspace)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  return renderHook(
    ({ selection }: { selection: AgentConfigSelection | undefined }) => useClaudeConfig(selection),
    { wrapper, initialProps: { selection: initialSelection } },
  )
}

const GATEWAY_ENTRY: AiProviderEntry = {
  id: 'gw',
  apiKey: 'tok-1',
  baseUrl: 'https://gw.example.com',
  protocolMap: { 'anthropic-messages': [] },
}
const OFFICIAL_ENTRY: AiProviderEntry = {
  id: 'anthropic',
  apiKey: 'sk-ant-official',
  protocolMap: { 'anthropic-messages': [] },
}

describe('useClaudeConfig', () => {
  afterEach(() => cleanup())

  it('injects a gateway credential and reflects the provider as the active auth', async () => {
    const { service, patchCalls } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('gw')
    })

    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok-1',
      ANTHROPIC_BASE_URL: 'https://gw.example.com',
    })
    expect(patchCalls.some((p) => p.env?.['ANTHROPIC_API_KEY'] === null)).toBe(true)
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'gw' })
  })

  it('injects the official API key for an official-endpoint provider', async () => {
    const { service } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [OFFICIAL_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('anthropic')
    })

    expect(result.current.settings.env).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-official' })
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'anthropic' })
  })

  it('clears the credential env for @subscription', async () => {
    const { service } = makeClaudeService({
      settings: { env: { ANTHROPIC_AUTH_TOKEN: 'tok-1', ANTHROPIC_BASE_URL: 'https://x' } },
    })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
    })

    expect(result.current.settings.env).toBeUndefined()
    expect(result.current.activeAuth).toEqual({ kind: 'none' })
  })

  it('writes settings.model without touching the credential env', async () => {
    const { service, patchCalls } = makeClaudeService({
      settings: { env: { ANTHROPIC_AUTH_TOKEN: 'tok-1', ANTHROPIC_BASE_URL: 'https://gw' } },
    })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel('kimi-k3')
    })

    expect(result.current.settings.model).toBe('kimi-k3')
    expect(patchCalls.at(-1)).toEqual({ model: 'kimi-k3' })
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok-1',
      ANTHROPIC_BASE_URL: 'https://gw',
    })
  })

  it('writes the sub-agent model env and exposes it as the effective value', async () => {
    const { service } = makeClaudeService({ settings: {} })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setSubagentModel('kimi-k3-mini')
    })

    expect(result.current.settings.env?.['CLAUDE_CODE_SUBAGENT_MODEL']).toBe('kimi-k3-mini')
    expect(result.current.subagentModelEnv).toBe('kimi-k3-mini')
  })

  it('setModelOneM appends [1m] and toggling off drops it again', async () => {
    const { service } = makeClaudeService({ settings: { model: 'kimi-k3' } })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModelOneM(true)
    })
    expect(result.current.settings.model).toBe('kimi-k3[1m]')

    await act(async () => {
      await result.current.setModelOneM(false)
    })
    expect(result.current.settings.model).toBe('kimi-k3')
  })

  it('keeps an already-[1m] model id intact', async () => {
    const { service } = makeClaudeService({ settings: { model: 'a' } })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel('claude-opus-5[1m]')
    })

    expect(result.current.settings.model).toBe('claude-opus-5[1m]')

    await act(async () => {
      await result.current.setModelOneM(true)
    })
    expect(result.current.settings.model).toBe('claude-opus-5[1m]')
  })

  it('each setter patches only its own keys, leaving the rest untouched', async () => {
    const { service, patchCalls } = makeClaudeService({
      settings: {
        model: 'old',
        language: 'zh',
        env: { ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://gw', FOO: 'bar' },
      },
    })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setModel('kimi-k3')
    })
    const modelPatch = patchCalls[patchCalls.length - 1]!
    expect(Object.keys(modelPatch)).toEqual(['model'])
    expect(result.current.settings.model).toBe('kimi-k3')
    expect(result.current.settings.language).toBe('zh')
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_BASE_URL: 'https://gw',
      FOO: 'bar',
    })

    await act(async () => {
      await result.current.setSubagentModel('kimi-k3-mini')
    })
    const subPatch = patchCalls[patchCalls.length - 1]!
    // The sub-agent pick owns a pair: the model, plus the CLI force flag that
    // makes it beat the built-in agents' own `model` (CLI 2.1.28x).
    expect(subPatch).toEqual({
      env: {
        CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k3-mini',
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
      },
    })
    expect(Object.keys(subPatch.env!).sort()).toEqual([
      'CLAUDE_CODE_SUBAGENT_MODEL',
      'CLAUDE_CODE_SUBAGENT_MODEL_FORCE',
    ])
    expect(result.current.settings.model).toBe('kimi-k3')
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_BASE_URL: 'https://gw',
      FOO: 'bar',
      CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k3-mini',
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
    })

    await act(async () => {
      await result.current.setSubagentModel(undefined)
    })
    const clearPatch = patchCalls[patchCalls.length - 1]!
    expect(clearPatch).toEqual({
      env: { CLAUDE_CODE_SUBAGENT_MODEL: null, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: null },
    })
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_BASE_URL: 'https://gw',
      FOO: 'bar',
    })
  })

  it('setSubagentModelOneM appends [1m] to the sub-agent model env', async () => {
    const { service } = makeClaudeService({
      settings: { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'kimi-k3' } },
    })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.setSubagentModelOneM(true)
    })

    expect(result.current.settings.env?.['CLAUDE_CODE_SUBAGENT_MODEL']).toBe('kimi-k3[1m]')
  })

  it('serializes concurrent writers so the later credential write wins', async () => {
    const { service } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      // Fire both without awaiting the first, exactly as the panel's handlers do.
      await Promise.all([
        result.current.applyAuthentication('gw'),
        result.current.applyAuthentication(AGENT_SUBSCRIPTION_AUTH),
      ])
    })

    expect(result.current.settings.env).toBeUndefined()
    expect(result.current.activeAuth).toEqual({ kind: 'none' })
  })

  it('lets a 1m toggle fired alongside a model pick see the settled pick', async () => {
    const { service } = makeClaudeService({ settings: {} })
    const { result } = setup(service)
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await Promise.all([result.current.setModel('kimi-k3'), result.current.setModelOneM(true)])
    })

    expect(result.current.settings.model).toBe('kimi-k3[1m]')
  })

  // Regression: the reported bug. The Model popover and the settings panel each
  // mount their own hook instance and each read disk once at mount, so the second
  // one holds a snapshot taken before the first one wrote. Because every writer
  // patches only its own key, that stale instance cannot revert the sub-agent
  // model it never touched.
  it('a stale second instance cannot revert the effective sub-agent model', async () => {
    const { service } = makeClaudeService({ settings: {} })
    const first = setup(service, [GATEWAY_ENTRY])
    const second = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    await waitFor(() => expect(second.result.current.loaded).toBe(true))

    await act(async () => {
      await first.result.current.setSubagentModel('acme-chat-pro')
    })

    // `second` still holds its mount-time snapshot; writing through it must not
    // touch the sub-agent model.
    await act(async () => {
      await second.result.current.applyAuthentication('gw')
    })

    const onDisk = await service.read()
    expect(onDisk.env?.['CLAUDE_CODE_SUBAGENT_MODEL']).toBe('acme-chat-pro')
  })

  it('refreshes settings and active auth when the config file changes on disk', async () => {
    const { service, onDidChangeConfig, setOnDisk } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [GATEWAY_ENTRY])
    await waitFor(() => expect(result.current.loaded).toBe(true))

    // The CLI wrote a gateway credential externally — the hook must pick it up.
    setOnDisk({
      env: { ANTHROPIC_AUTH_TOKEN: 'tok-1', ANTHROPIC_BASE_URL: 'https://gw.example.com' },
    })
    await act(async () => {
      onDidChangeConfig.fire()
    })

    await waitFor(() => expect(result.current.settings.env?.['ANTHROPIC_AUTH_TOKEN']).toBe('tok-1'))
    expect(result.current.activeAuth).toEqual({ kind: 'provider', providerId: 'gw' })
  })

  it('loads all three layers and computes effective values with sources', async () => {
    const { service, setLayer } = makeClaudeService({
      settings: {
        model: 'user-model',
        env: { FOO: 'user', SHARED: 'user' },
        availableModels: ['a'],
      },
    })
    setLayer(
      { scope: 'project', cwd: '/repo' },
      {
        model: 'project-model',
        env: { SHARED: 'project', BAR: 'project' },
        availableModels: ['b'],
      },
    )
    setLayer(
      { scope: 'local', cwd: '/repo' },
      {
        env: { SHARED: 'local', LOCAL: 'local' },
        availableModels: ['c'],
      },
    )
    const { result } = setup(service, [], {
      scope: 'project',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    expect(result.current.scope).toBe('project')
    expect(result.current.settings).toEqual({
      model: 'project-model',
      env: { SHARED: 'project', BAR: 'project' },
      availableModels: ['b'],
    })
    expect(result.current.configPath).toBe('/repo/.claude/settings.json')
    expect(result.current.effectiveSettings.model).toBe('project-model')
    expect(result.current.effectiveSettings.env).toEqual({
      FOO: 'user',
      SHARED: 'local',
      BAR: 'project',
      LOCAL: 'local',
    })
    expect(result.current.effectiveSettings.availableModels).toEqual(['a', 'b', 'c'])
    expect(result.current.effectiveSourceOf('model')).toBe('project')
    expect(result.current.effectiveSourceOf('env.SHARED')).toBe('local')
    expect(result.current.effectiveSourceOf('env.FOO')).toBe('user')
    expect(result.current.effectiveSourceOf('availableModels')).toBe('local')
    expect(result.current.inheritedSettings.model).toBe('user-model')
    expect(result.current.inheritedSettings.env).toEqual({ FOO: 'user', SHARED: 'user' })
    expect(result.current.inheritedSourceOf('model')).toBe('user')
    expect(result.current.inheritedSourceOf('env.SHARED')).toBe('user')
  })

  it('uses window authority for user reads and target authority for layer files', async () => {
    const { service, readAuthorities, layerReads, layerPathCalls, resolveAuthAuthorities } =
      makeClaudeService({ settings: {} })
    const { result } = setup(
      service,
      [],
      { scope: 'project', cwd: '/remote/repo', authority: 'layer-host' },
      makeRemoteWorkspace('window-host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    expect(readAuthorities).toContain('window-host')
    expect(layerReads.length).toBeGreaterThan(0)
    expect(layerReads.every((call) => call.authority === 'layer-host')).toBe(true)
    expect(layerPathCalls.at(-1)).toMatchObject({
      target: { scope: 'project', cwd: '/remote/repo' },
      authority: 'layer-host',
    })
    expect(resolveAuthAuthorities).toContain('window-host')
  })

  it('writes patches to the selected layer and keeps user scope on the original methods', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({ settings: {} })
    const { result, rerender } = setup(
      service,
      [],
      { scope: 'project', cwd: '/repo', authority: 'host' },
      makeRemoteWorkspace('host'),
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.patch({ language: 'zh' })
    })
    expect(layerPatches.at(-1)).toMatchObject({
      patch: { language: 'zh' },
      target: { scope: 'project', cwd: '/repo' },
      authority: 'host',
    })
    expect(patchCalls).toEqual([])
    expect(result.current.settings.language).toBe('zh')

    rerender({ selection: { scope: 'user', cwd: undefined, authority: undefined } })
    await waitFor(() => expect(result.current.configPath).toBe('/home/u/.claude/settings.json'))
    await act(async () => {
      await result.current.patch({ language: 'en' })
    })
    expect(patchCalls.at(-1)).toEqual({ language: 'en' })
    expect(result.current.settings.language).toBe('en')
  })

  it('writes model picks to the selected local layer', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({
      settings: { model: 'user-model' },
    })
    const { result } = setup(service, [], {
      scope: 'local',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.configPath).toBe('/repo/.claude/settings.local.json')

    await act(async () => {
      await result.current.setModel('local-model')
    })
    expect(layerPatches.at(-1)).toMatchObject({
      patch: { model: 'local-model' },
      target: { scope: 'local', cwd: '/repo' },
    })
    expect(patchCalls).toEqual([])
    expect(result.current.settings.model).toBe('local-model')
    expect(result.current.inheritedSettings.model).toBe('user-model')

    await act(async () => {
      await result.current.setSubagentModel('local-mini')
    })
    expect(layerPatches.at(-1)?.patch).toEqual({
      env: {
        CLAUDE_CODE_SUBAGENT_MODEL: 'local-mini',
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
      },
    })
    expect(result.current.effectiveSettings.env?.['CLAUDE_CODE_SUBAGENT_MODEL']).toBe('local-mini')
  })

  it('refuses to apply authentication on the shared project layer and notifies', async () => {
    const { service, patchCalls, layerPatches, resolveAuthAuthorities } = makeClaudeService({
      settings: {},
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

    expect(layerPatches).toEqual([])
    expect(patchCalls).toEqual([])
    expect(resolveAuthAuthorities.length).toBeGreaterThan(0)
    expect(resolveAuthAuthorities.every((authority) => authority === 'window-host')).toBe(true)
    expect(notifications).toHaveLength(1)
    expect(String(notifications[0]?.message)).toMatch(/shared project layer/)
    expect(result.current.settings).toEqual({})
  })

  it('writes all three auth keys to the local layer for a provider (shadowing user)', async () => {
    const { service, patchCalls, layerPatches, resolveAuthAuthorities } = makeClaudeService({
      settings: { env: { ANTHROPIC_API_KEY: 'sk-user' } },
    })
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

    expect(patchCalls).toEqual([])
    expect(layerPatches.at(-1)).toEqual({
      patch: {
        env: {
          ANTHROPIC_AUTH_TOKEN: 'tok-1',
          ANTHROPIC_BASE_URL: 'https://gw.example.com',
          ANTHROPIC_API_KEY: '',
        },
      },
      target: { scope: 'local', cwd: '/repo' },
      authority: 'layer-host',
    })
    expect(resolveAuthAuthorities.length).toBeGreaterThan(0)
    expect(resolveAuthAuthorities.every((authority) => authority === 'window-host')).toBe(true)
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok-1',
      ANTHROPIC_BASE_URL: 'https://gw.example.com',
      ANTHROPIC_API_KEY: '',
    })
    expect(result.current.effectiveSettings.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'tok-1',
      ANTHROPIC_BASE_URL: 'https://gw.example.com',
      ANTHROPIC_API_KEY: '',
    })
  })

  it('writes an official API key to the local layer and blanks the gateway keys', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({ settings: {} })
    const { result } = setup(
      service,
      [OFFICIAL_ENTRY],
      { scope: 'local', cwd: '/repo', authority: undefined },
      undefined,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('anthropic')
    })

    expect(patchCalls).toEqual([])
    expect(layerPatches.at(-1)).toMatchObject({
      patch: {
        env: {
          ANTHROPIC_API_KEY: 'sk-ant-official',
          ANTHROPIC_AUTH_TOKEN: '',
          ANTHROPIC_BASE_URL: '',
        },
      },
      target: { scope: 'local', cwd: '/repo' },
    })
  })

  it('writes empty auth shadows to the local layer for @subscription', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({
      settings: { env: { ANTHROPIC_AUTH_TOKEN: 'tok-user', ANTHROPIC_BASE_URL: 'https://gw' } },
    })
    const { result } = setup(
      service,
      [GATEWAY_ENTRY],
      { scope: 'local', cwd: '/repo', authority: undefined },
      undefined,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication(AGENT_SUBSCRIPTION_AUTH)
    })

    expect(patchCalls).toEqual([])
    expect(layerPatches.at(-1)).toMatchObject({
      patch: {
        env: {
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_AUTH_TOKEN: '',
          ANTHROPIC_BASE_URL: '',
        },
      },
      target: { scope: 'local', cwd: '/repo' },
    })
    expect(result.current.settings.env).toEqual({
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_BASE_URL: '',
    })
  })

  it('notifies instead of writing the local layer when the provider cannot derive a credential', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({ settings: {} })
    const notifications: NotificationRecord[] = []
    const { result } = setup(
      service,
      [{ id: 'broken', protocolMap: { 'anthropic-messages': [] } }],
      { scope: 'local', cwd: '/repo', authority: undefined },
      undefined,
      notifications,
    )
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.applyAuthentication('broken')
    })

    expect(layerPatches).toEqual([])
    expect(patchCalls).toEqual([])
    expect(notifications).toHaveLength(1)
    expect(String(notifications[0]?.message)).toMatch(/could not be applied/)
  })

  it('never writes credential env keys into the shared project layer', async () => {
    const { service, patchCalls, layerPatches } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [], {
      scope: 'project',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    await act(async () => {
      await result.current.patch({
        model: 'm',
        env: { ANTHROPIC_API_KEY: 'secret', ANTHROPIC_BASE_URL: 'https://gw', FOO: 'bar' },
      })
    })
    expect(layerPatches.at(-1)?.patch).toEqual({ model: 'm', env: { FOO: 'bar' } })
    const count = layerPatches.length

    await act(async () => {
      await result.current.patch({ env: { ANTHROPIC_AUTH_TOKEN: 'secret' } })
    })
    expect(layerPatches).toHaveLength(count)
    expect(patchCalls).toEqual([])
  })

  it('allows credential env keys in the local layer while still stripping project', async () => {
    const { service, layerPatches } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [], {
      scope: 'local',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    const patch = {
      model: 'm',
      env: {
        ANTHROPIC_API_KEY: 'secret',
        ANTHROPIC_AUTH_TOKEN: 'secret',
        ANTHROPIC_BASE_URL: 'https://gw.example.com',
        FOO: 'bar',
      },
    }
    await act(async () => {
      await result.current.patch(patch)
    })
    expect(layerPatches.at(-1)).toMatchObject({
      patch,
      target: { scope: 'local', cwd: '/repo' },
    })

    await act(async () => {
      await result.current.patch({ env: { ANTHROPIC_API_KEY: 'secret' } })
    })
    expect(layerPatches).toHaveLength(2)
    expect(layerPatches.at(-1)?.patch).toEqual({ env: { ANTHROPIC_API_KEY: 'secret' } })
  })

  it('serializes concurrent public patches in invocation order', async () => {
    const { service, layerPatches, setLayerPatchInterceptor } = makeClaudeService({ settings: {} })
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
    setLayerPatchInterceptor((p) => {
      started += 1
      return p.model === 'first' ? gate : undefined
    })

    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.patch({ model: 'first' })
      second = result.current.patch({ language: 'zh' })
    })
    await waitFor(() => expect(layerPatches).toHaveLength(1))
    expect(started).toBe(1)

    await act(async () => {
      release()
      await Promise.all([first, second])
    })

    expect(layerPatches.map((call) => call.patch)).toEqual([{ model: 'first' }, { language: 'zh' }])
    expect(result.current.settings).toMatchObject({ model: 'first', language: 'zh' })
  })

  it('serializes a public patch with a model pick without deadlocking', async () => {
    const { service, layerPatches, setLayerPatchInterceptor } = makeClaudeService({ settings: {} })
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

    let patchPromise!: Promise<void>
    let pickPromise!: Promise<void>
    act(() => {
      patchPromise = result.current.patch({ language: 'zh' })
      pickPromise = result.current.setModel('picked')
    })
    await waitFor(() => expect(layerPatches).toHaveLength(1))
    expect(started).toBe(1)

    await act(async () => {
      release()
      await Promise.all([patchPromise, pickPromise])
    })

    expect(layerPatches.map((call) => call.patch)).toEqual([
      { language: 'zh' },
      { model: 'picked' },
    ])
    expect(result.current.settings).toMatchObject({ language: 'zh', model: 'picked' })
  })

  it('drops a late refresh from a patch started in the previous scope', async () => {
    const { service, layerPatches, setLayer, setLayerPatchInterceptor, setLayerReadInterceptor } =
      makeClaudeService({ settings: {} })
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

    // The old patch finishes while the new scope is still loading: its refresh
    // must neither apply the stale /a snapshot nor cancel the /b load.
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

  it('rereads project/local layers when the config event fires', async () => {
    const { service, onDidChangeConfig, setLayer } = makeClaudeService({ settings: {} })
    const { result } = setup(service, [], {
      scope: 'project',
      cwd: '/repo',
      authority: undefined,
    })
    await waitFor(() => expect(result.current.loaded).toBe(true))

    setLayer({ scope: 'project', cwd: '/repo' }, { model: 'hand-edited' })
    await act(async () => {
      onDidChangeConfig.fire()
    })
    await waitFor(() => expect(result.current.settings.model).toBe('hand-edited'))
    expect(result.current.effectiveSettings.model).toBe('hand-edited')
  })
})
