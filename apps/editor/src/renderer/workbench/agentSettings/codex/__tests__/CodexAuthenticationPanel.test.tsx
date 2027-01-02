/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors.
 *  CodexAuthenticationPanel tests — the provider picker mirrors the credential
 *  in effect on disk (`activeAuth`), renders a derived TOML preview with a
 *  masked key (never the full key), probes connectivity only on an explicit
 *  "Test" click, shows guidance when no compatible provider exists, pins a
 *  stale effective model on top, and surfaces an unattributed external
 *  credential.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  IAiModelService,
  ICommandService,
  IEditorResolverService,
  INotificationService,
  InstantiationService,
  ServiceCollection,
  type AiProviderEntry,
  type AiProviderVerifyResult,
} from '@universe-editor/platform'
import { ITerminalManagerService } from '../../../../services/terminal/TerminalManagerService.js'
import {
  AGENT_SUBSCRIPTION_AUTH,
  CODEX_GATEWAY_PROVIDER_ID,
  type CodexAuthStatus,
  type CodexSettings,
} from '../../../../../shared/ipc/codexConfigService.js'
import type { AgentActiveAuth } from '../../../../../shared/ai/agentActiveAuth.js'
import type { AgentConfigScopeState } from '../../AgentConfigScopeBar.js'
import { ServicesContext } from '../../../useService.js'
import { CodexAuthenticationPanel } from '../CodexAuthenticationPanel.js'
import type { UseCodexConfig } from '../useCodexConfig.js'

afterEach(() => cleanup())

const GW_ENTRY: AiProviderEntry = {
  id: 'edge',
  apiKey: 'sk-codex-secret-key-456',
  baseUrl: 'https://gw.example.com/v1',
  protocolMap: { 'openai-responses': [] },
}
const GW_ENTRY_WITH_MODELS: AiProviderEntry = {
  id: 'edge',
  apiKey: 'sk-codex-secret-key-456',
  baseUrl: 'https://gw.example.com/v1',
  protocolMap: { 'openai-responses': ['gpt-5.5', 'gpt-5.5-mini'] },
}

function makeConfig(
  activeAuth: AgentActiveAuth,
  settings: UseCodexConfig['settings'] = {},
  overrides: Partial<UseCodexConfig> = {},
): UseCodexConfig {
  return {
    settings,
    loaded: true,
    configPath: '',
    authority: undefined,
    scope: 'user',
    layerSettings: { user: settings, project: {}, local: {} },
    effectiveSettings: settings,
    inheritedSettings: {},
    effectiveSourceOf: () => undefined,
    inheritedSourceOf: () => undefined,
    authStatus: { active: 'none', hasApiKey: false },
    activeAuth,
    patch: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    reloadAuthStatus: vi.fn(
      async (): Promise<CodexAuthStatus> => ({
        active: 'none',
        hasApiKey: false,
      }),
    ),
    applyAuthentication: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    ...overrides,
  }
}

function makeScope(scope: 'user' | 'project' | 'local'): AgentConfigScopeState {
  return {
    scope,
    cwd: '/repo',
    authority: undefined,
    scopes: [{ cwd: '/repo', source: 'workspace', label: 'Workspace' }],
    workspaceAvailable: true,
    setScope: vi.fn(),
    setTarget: vi.fn(),
  }
}

function layerSettings(
  scope: 'user' | 'project' | 'local',
  settings: CodexSettings,
): UseCodexConfig['layerSettings'] {
  return {
    user: scope === 'user' ? settings : {},
    project: scope === 'project' ? settings : {},
    local: scope === 'local' ? settings : {},
  }
}

const SIGNED_IN: CodexAuthStatus = {
  active: 'chatgpt',
  hasApiKey: false,
  chatgpt: { expired: false },
}

function makeAiModel(entries: readonly AiProviderEntry[]) {
  const verifyProvider = vi.fn(
    async (): Promise<AiProviderVerifyResult> => ({ ok: true, modelCount: 2 }),
  )
  const aiModel = {
    verifyProvider,
    getProviders: vi.fn(async () => entries),
    getModelKnowledge: vi.fn(async () => ({})),
  }
  return { aiModel, verifyProvider }
}

function renderPanel(config: UseCodexConfig, aiModel: unknown, scope?: AgentConfigScopeState) {
  const services = new ServiceCollection()
  services.set(IAiModelService, aiModel as IAiModelService)
  services.set(INotificationService, { notify: vi.fn() } as unknown as INotificationService)
  services.set(ICommandService, {
    executeCommand: vi.fn(async () => {}),
  } as unknown as ICommandService)
  services.set(ITerminalManagerService, {} as unknown as ITerminalManagerService)
  services.set(IEditorResolverService, {
    openEditor: vi.fn(async () => {}),
  } as unknown as IEditorResolverService)
  const inst = new InstantiationService(services)
  return render(
    <CodexAuthenticationPanel config={config} {...(scope !== undefined ? { scope } : {})} />,
    {
      wrapper: ({ children }) => (
        <ServicesContext.Provider value={inst}>{children}</ServicesContext.Provider>
      ),
    },
  )
}

async function flushEffects(): Promise<void> {
  await act(async () => {})
}

describe('CodexAuthenticationPanel provider picker', () => {
  it('renders the derived TOML preview with a masked key, never the full key', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    renderPanel(makeConfig({ kind: 'provider', providerId: 'edge' }), aiModel)
    await flushEffects()
    await flushEffects()

    const preview = within(screen.getByTestId('derivePreview'))
    expect(preview.getByText('edge')).toBeTruthy()
    expect(preview.getByText('https://gw.example.com/v1')).toBeTruthy()
    expect(preview.getByText('sk-c••••••••••-456')).toBeTruthy()
    expect(screen.queryByText('sk-codex-secret-key-456')).toBeNull()
  })

  it('only calls verifyProvider on an explicit Test click, not on render', async () => {
    const { aiModel, verifyProvider } = makeAiModel([GW_ENTRY])
    renderPanel(makeConfig({ kind: 'provider', providerId: 'edge' }), aiModel)
    await flushEffects()
    await flushEffects()

    expect(verifyProvider).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await flushEffects()

    expect(verifyProvider).toHaveBeenCalledTimes(1)
    expect(verifyProvider).toHaveBeenCalledWith({
      id: 'edge',
      protocol: 'openai-responses',
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'sk-codex-secret-key-456',
    })
  })

  it('shows guidance instead of an empty dropdown when no compatible provider exists', async () => {
    const { aiModel } = makeAiModel([])
    renderPanel(makeConfig({ kind: 'provider', providerId: 'edge' }), aiModel)
    await flushEffects()
    await flushEffects()

    expect(screen.getByText(/No provider entries/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add a provider…' })).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('derives the subscription selection from the subscription active auth', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    renderPanel(makeConfig({ kind: 'subscription' }), aiModel)
    await flushEffects()
    await flushEffects()

    expect(screen.getByText('Use ChatGPT subscription login')).toBeTruthy()
    expect(screen.getByText(/Uses the shared ChatGPT login below/)).toBeTruthy()
  })

  it('shows the external credential hint when the credential in effect matches no entry', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    renderPanel(makeConfig({ kind: 'provider' }), aiModel)
    await flushEffects()
    await flushEffects()

    expect(screen.getByText(/credential configured outside the editor/)).toBeTruthy()
  })

  // The row shows the effective config.toml model; a value the provider no
  // longer offers must stay pinned on top instead of vanishing.
  it('pins a stale effective model on top of the candidates', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY_WITH_MODELS])
    renderPanel(
      makeConfig({ kind: 'provider', providerId: 'edge' }, { model: 'stale-model' }),
      aiModel,
    )
    await flushEffects()
    await flushEffects()

    // The pinned value is the Select trigger's current option.
    expect(screen.getByText('stale-model')).toBeTruthy()
  })

  // A gateway that answers but serves no model list is the normal Codex case:
  // openai-responses models come from protocolMap, so reachable is success.
  it('shows a green dot when a reachable gateway reports no models', async () => {
    const { aiModel, verifyProvider } = makeAiModel([GW_ENTRY])
    verifyProvider.mockResolvedValue({ ok: true, modelCount: 0 })
    renderPanel(makeConfig({ kind: 'provider', providerId: 'edge' }), aiModel)
    await flushEffects()
    await flushEffects()

    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await flushEffects()
    await flushEffects()

    const dot = screen.getByRole('img')
    expect(dot.getAttribute('data-status')).toBe('ok')
    expect(dot.getAttribute('data-tooltip')).toBe('Connected')
  })

  it('renders a localized reason when the probe fails', async () => {
    const { aiModel, verifyProvider } = makeAiModel([GW_ENTRY])
    verifyProvider.mockResolvedValue({
      ok: false,
      modelCount: 0,
      code: 'unauthorized',
      status: 401,
    })
    renderPanel(makeConfig({ kind: 'provider', providerId: 'edge' }), aiModel)
    await flushEffects()
    await flushEffects()

    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    await flushEffects()
    await flushEffects()

    const dot = screen.getByRole('img')
    expect(dot.getAttribute('data-status')).toBe('fail')
    expect(dot.getAttribute('data-tooltip')).toContain('401')
  })
})

describe('CodexAuthenticationPanel scoped layers', () => {
  const providerBlock = {
    name: 'edge',
    base_url: 'https://gw.example.com/v1',
    wire_api: 'responses',
    supports_websockets: false,
    experimental_bearer_token: 'sk-codex-secret-key-456',
  }

  it('renders the scope bar when provided', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const config = makeConfig(
      { kind: 'none' },
      {},
      { scope: 'local', layerSettings: layerSettings('local', {}) },
    )
    renderPanel(config, aiModel, makeScope('local'))
    await flushEffects()

    expect(screen.getByTestId('agent-config-scope-bar')).toBeTruthy()
    expect(screen.getByText(/Credentials are written to/)).toBeTruthy()
  })

  it('disables the provider picker in the project layer while keeping the model editable', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const setModel = vi.fn(async () => {})
    const settings: CodexSettings = {}
    const effectiveSettings: CodexSettings = {
      model: 'p-model',
      model_provider: 'edge',
      model_providers: { edge: providerBlock },
    }
    const config = makeConfig({ kind: 'none' }, settings, {
      scope: 'project',
      settings,
      effectiveSettings,
      layerSettings: layerSettings('project', settings),
      setModel,
    })
    renderPanel(config, aiModel, makeScope('project'))
    await flushEffects()
    await flushEffects()

    const providerField = screen.getByText('Provider').parentElement!
    const providerSelect = within(providerField).getByRole('combobox') as HTMLButtonElement
    expect(providerSelect.disabled).toBe(true)
    expect(
      screen.getByText(/Credentials cannot be stored in the shared project layer/),
    ).toBeTruthy()

    const modelInput = screen.getByPlaceholderText('gpt-5.5') as HTMLInputElement
    expect(modelInput.disabled).toBe(false)
    expect(modelInput.value).toBe('')
    fireEvent.change(modelInput, { target: { value: 'p-next' } })
    expect(setModel).toHaveBeenCalledWith('p-next')
  })

  it('shows an explicit local openai provider as the subscription even when logged out', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const settings: CodexSettings = { model_provider: 'openai' }
    const config = makeConfig({ kind: 'none' }, settings, {
      scope: 'local',
      settings,
      effectiveSettings: settings,
      layerSettings: layerSettings('local', settings),
    })
    renderPanel(config, aiModel, makeScope('local'))
    await flushEffects()
    await flushEffects()

    expect(screen.getByText('Use ChatGPT subscription login')).toBeTruthy()
    expect(screen.getByText(/Uses the shared ChatGPT login below on this machine/)).toBeTruthy()
  })

  it('resolves a local custom provider against the effective model_providers block', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const settings: CodexSettings = {
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
      model_providers: { [CODEX_GATEWAY_PROVIDER_ID]: providerBlock },
    }
    const config = makeConfig({ kind: 'none' }, settings, {
      scope: 'local',
      settings,
      effectiveSettings: settings,
      layerSettings: layerSettings('local', settings),
    })
    renderPanel(config, aiModel, makeScope('local'))
    await flushEffects()
    await flushEffects()

    const preview = within(screen.getByTestId('derivePreview'))
    expect(preview.getByText('edge')).toBeTruthy()
    expect(preview.getByText('https://gw.example.com/v1')).toBeTruthy()
  })

  it('always renders the raw selected-layer model with the layer hint', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const setModel = vi.fn(async () => {})
    const settings: CodexSettings = { model_provider: 'openai' }
    const effectiveSettings: CodexSettings = { model: 'gpt-5.5', model_provider: 'openai' }
    const config = makeConfig({ kind: 'none' }, settings, {
      scope: 'local',
      settings,
      effectiveSettings,
      inheritedSettings: { model: 'gpt-5.5' },
      layerSettings: layerSettings('local', settings),
      effectiveSourceOf: () => 'user',
      inheritedSourceOf: () => 'user',
      setModel,
    })
    renderPanel(config, aiModel, makeScope('local'))
    await flushEffects()
    await flushEffects()

    const modelInput = screen.getByPlaceholderText('gpt-5.5') as HTMLInputElement
    expect(modelInput.value).toBe('')
    expect(screen.getByText('Inherited: gpt-5.5 (User)')).toBeTruthy()
    fireEvent.change(modelInput, { target: { value: 'local-model' } })
    expect(setModel).toHaveBeenCalledWith('local-model')
  })

  it('shows only the selected layer path outside the user scope', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const config = makeConfig(
      { kind: 'none' },
      {},
      {
        scope: 'local',
        configPath: '/repo/.codex/config.local.toml',
        layerSettings: layerSettings('local', {}),
      },
    )
    renderPanel(config, aiModel, makeScope('local'))
    await flushEffects()

    expect(screen.getByText(/Local settings in/)).toBeTruthy()
    expect(screen.getByText('/repo/.codex/config.local.toml')).toBeTruthy()
    expect(screen.queryByText('auth.json')).toBeNull()
    expect(screen.queryByText(/credentials in/)).toBeNull()
  })

  it('shows settings and auth.json paths for the user scope', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const config = makeConfig({ kind: 'none' }, {}, { configPath: '/home/u/.codex/config.toml' })
    renderPanel(config, aiModel)
    await flushEffects()

    expect(screen.getByText(/Settings in/)).toBeTruthy()
    expect(screen.getByText('auth.json')).toBeTruthy()
  })

  it('hides Use this login in the project layer and allows it in the local layer', async () => {
    const { aiModel } = makeAiModel([GW_ENTRY])
    const effectiveSettings: CodexSettings = {
      model_provider: CODEX_GATEWAY_PROVIDER_ID,
      model_providers: { [CODEX_GATEWAY_PROVIDER_ID]: providerBlock },
    }
    const projectConfig = makeConfig(
      { kind: 'none' },
      {},
      {
        scope: 'project',
        authStatus: SIGNED_IN,
        effectiveSettings,
        layerSettings: layerSettings('project', {}),
      },
    )
    renderPanel(projectConfig, aiModel, makeScope('project'))
    await flushEffects()
    await flushEffects()

    expect(screen.queryByRole('button', { name: 'Use this login' })).toBeNull()
    cleanup()

    const applyAuthentication = vi.fn(async () => {})
    const localConfig = makeConfig(
      { kind: 'none' },
      {},
      {
        scope: 'local',
        authStatus: SIGNED_IN,
        effectiveSettings,
        layerSettings: layerSettings('local', {}),
        applyAuthentication,
      },
    )
    renderPanel(localConfig, aiModel, makeScope('local'))
    await flushEffects()
    await flushEffects()

    fireEvent.click(screen.getByRole('button', { name: 'Use this login' }))
    await flushEffects()
    expect(applyAuthentication).toHaveBeenCalledWith(AGENT_SUBSCRIPTION_AUTH)
  })
})
