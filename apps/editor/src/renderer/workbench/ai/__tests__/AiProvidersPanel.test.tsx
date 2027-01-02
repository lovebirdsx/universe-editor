/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors.
 *  AiProvidersPanel tests — the single-layer providers rewrite: entries render,
 *  removal writes through updateProviders, the account-usage block honours the
 *  "authoritative source only" contract (hidden without a usageSource,
 *  "Unavailable" when the source yields nothing), the connectivity dot probes
 *  automatically on mount and re-probes on connection edits (no manual button),
 *  the legacy-format banner shows when aiSettings.json is still two-layer,
 *  provider issues are surfaced visibly, and a provider without a pricing
 *  source shows "Rate unknown" on its models.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  Emitter,
  Event,
  IAiModelService,
  IDialogService,
  IEditorGroupsService,
  INotificationService,
  IQuickInputService,
  IStorageService,
  IUserDataFilesService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  URI,
  type AiAccountUsage,
  type AiActiveModelKind,
  type AiConfigLayer,
  type AiLayerSettings,
  type AiModelConfiguration,
  type AiModelConfigurationValue,
  type AiModelMetadata,
  type AiProviderEntry,
  type AiProviderIssue,
  type AiProviderVerifyResult,
  type AiSettingsTarget,
  type AiWorkspaceContext,
  type IRecentWorkspace,
  type IWorkspace,
} from '@universe-editor/platform'
import { IAiRateMirror } from '../../../services/ai/aiRateMirror.js'
import { AiProvidersPanel, providerCardKeys } from '../AiProvidersPanel.js'
import { ServicesContext } from '../../useService.js'

afterEach(() => cleanup())

const ACME_MODEL: AiModelMetadata = {
  id: 'acme/anthropic-messages/qwen3-coder',
  providerId: 'acme',
  protocol: 'anthropic-messages',
  channelModel: 'qwen3-coder',
  name: 'Qwen3 Coder',
  family: 'qwen3',
  maxInputTokens: 1000,
  maxOutputTokens: 1000,
  capabilities: { streaming: true },
}

const ACME_PROVIDER: AiProviderEntry = {
  id: 'acme',
  baseUrl: 'https://acme.example',
  protocolMap: { 'anthropic-messages': ['qwen3-coder'] },
}

class FakeAiModelService {
  private readonly _onDidChangeModels = new Emitter<void>()
  private readonly _onDidChangeRemote = new Emitter<void>()
  private readonly _onDidChangeLayer = new Emitter<void>()
  readonly onDidChangeModels = this._onDidChangeModels.event
  readonly onDidChangeRemote = this._onDidChangeRemote.event
  readonly onDidChangeLayer = this._onDidChangeLayer.event

  providers: readonly AiProviderEntry[] = []
  models: readonly AiModelMetadata[] = []
  issues: readonly AiProviderIssue[] = []
  legacy = false
  usages = new Map<string, AiAccountUsage | undefined>()

  getProviders = vi.fn(async () => this.providers)
  getModels = vi.fn(async () => this.models)
  getProviderIssues = vi.fn(async () => this.issues)
  getModelKnowledge = vi.fn(async () => ({}))
  isLegacySettingsFormat = vi.fn(async () => this.legacy)
  updateProviders = vi.fn(async (providers: readonly AiProviderEntry[]) => {
    this.providers = [...providers]
  })
  refreshRemote = vi.fn(async () => {})
  setApiKey = vi.fn(async () => {})
  deleteApiKey = vi.fn(async () => {})
  layerModelSettings: Record<AiConfigLayer, Readonly<Record<string, AiModelConfiguration>>> = {
    global: {},
    workspace: {},
    local: {},
  }
  setModelConfiguration = vi.fn(
    async (_modelId: string, _config: AiModelConfiguration, _target?: AiSettingsTarget) => {},
  )
  getModelConfiguration = vi.fn(async (): Promise<AiModelConfiguration> => ({}))
  getLayerSettings = vi.fn(
    async (layer: AiConfigLayer, _context?: AiWorkspaceContext): Promise<AiLayerSettings> => {
      const priority: readonly AiConfigLayer[] =
        layer === 'global'
          ? ['global']
          : layer === 'workspace'
            ? ['global', 'workspace']
            : ['global', 'workspace', 'local']
      const effectiveModelSettings: Record<string, Record<string, AiModelConfigurationValue>> = {}
      const modelSettingSources: Record<string, Record<string, AiConfigLayer>> = {}
      for (const source of priority) {
        for (const [modelId, entry] of Object.entries(this.layerModelSettings[source])) {
          const merged = (effectiveModelSettings[modelId] ??= {})
          const sources = (modelSettingSources[modelId] ??= {})
          for (const [key, value] of Object.entries(entry)) {
            merged[key] = value
            sources[key] = source
          }
        }
      }
      return {
        layer,
        activeModels: {},
        modelSettings: this.layerModelSettings[layer],
        effectiveActiveModels: {},
        effectiveModelSettings,
        modelSettingSources,
      }
    },
  )
  getActiveModel = vi.fn(async (_kind: AiActiveModelKind) => undefined as string | undefined)
  setActiveModel = vi.fn(
    async (
      _kind: AiActiveModelKind,
      _modelId: string | undefined,
      _target?: AiSettingsTarget,
    ) => {},
  )
  verifyProvider = vi.fn(async () => ({ ok: true, modelCount: 2 }))
  getAccountUsage = vi.fn(async (providerId: string) => this.usages.get(providerId))

  fireModelsChanged(): void {
    this._onDidChangeModels.fire()
  }
}

class FakeStorage {
  private readonly map = new Map<string, unknown>()
  readonly onDidChangeWorkspaceScope = Event.None
  constructor(initial?: Readonly<Record<string, unknown>>) {
    for (const [key, value] of Object.entries(initial ?? {})) this.map.set(key, value)
  }
  get = vi.fn(async (key: string) => this.map.get(key))
  set = vi.fn(async (key: string, value: unknown) => {
    this.map.set(key, value)
  })
  remove = vi.fn(async (key: string) => {
    this.map.delete(key)
  })
}

const rateMirrorStub = {
  getRateTablesSync: vi.fn(() => []),
  getRatesSync: vi.fn(() => undefined),
} as unknown as IAiRateMirror

class FakeWorkspace implements IWorkspaceService {
  declare readonly _serviceBrand: undefined
  readonly onDidChangeWorkspaceEmitter = new Emitter<IWorkspace | null>()
  readonly onDidChangeWorkspace = this.onDidChangeWorkspaceEmitter.event
  readonly onDidChangeRecent = Event.None
  readonly recent: readonly IRecentWorkspace[] = []
  readonly whenReady = Promise.resolve()
  current: IWorkspace | null
  openFolder = vi.fn(async () => {})
  closeFolder = vi.fn(async () => {})
  removeRecent = vi.fn(async () => {})
  clearRecent = vi.fn(async () => {})

  constructor(folder?: URI) {
    this.current = folder ? { folder, name: 'workspace' } : null
  }
}

async function flushEffects(): Promise<void> {
  await act(async () => {})
}

function renderPanel(
  aiModel: FakeAiModelService,
  confirmResult = { confirmed: true },
  storageInitial?: Readonly<Record<string, unknown>>,
  workspaceFolder?: URI,
) {
  const services = new ServiceCollection()
  services.set(IAiModelService, aiModel as unknown as IAiModelService)
  services.set(IAiRateMirror, rateMirrorStub)
  const storage = new FakeStorage(storageInitial)
  services.set(IStorageService, storage as unknown as IStorageService)
  services.set(IQuickInputService, {
    input: vi.fn(async () => undefined),
  } as unknown as IQuickInputService)
  services.set(IDialogService, {
    confirm: vi.fn(async () => ({ confirmed: confirmResult.confirmed, choice: 'primary' })),
  } as unknown as IDialogService)
  services.set(INotificationService, { notify: vi.fn() } as unknown as INotificationService)
  services.set(IUserDataFilesService, {
    getFileUri: vi.fn(async () => null),
  } as unknown as IUserDataFilesService)
  services.set(IEditorGroupsService, {} as unknown as IEditorGroupsService)
  services.set(
    IWorkspaceService,
    new FakeWorkspace(workspaceFolder) as unknown as IWorkspaceService,
  )
  const inst = new InstantiationService(services)
  const utils = render(<AiProvidersPanel />, {
    wrapper: ({ children }) => (
      <ServicesContext.Provider value={inst}>{children}</ServicesContext.Provider>
    ),
  })
  return { ...utils, aiModel, storage }
}

function entryCard(id: string): HTMLElement {
  const el = [...screen.getAllByTestId('ai-provider-entry-card')].find(
    (n) => n.getAttribute('data-provider-id') === id,
  )
  expect(el, `provider entry card ${id}`).toBeTruthy()
  return el!
}

/**
 * The account-usage header badge, or null when the card shows none. It carries a
 * tooltip and lives among the other badges, so it is found by that attribute
 * rather than by its text — the text is the thing under test.
 */
function usageBadge(id: string): HTMLElement | null {
  const badges = entryCard(id).querySelector('[class*="cardBadges"]')
  return badges?.querySelector<HTMLElement>('[data-tooltip]') ?? null
}

/** The connectivity dot on a card, or null when the card has none. */
function connectivityDot(id: string): HTMLElement | null {
  return entryCard(id).querySelector('[data-status]')
}

function expectDotStatus(id: string, status: string): void {
  expect(connectivityDot(id)?.getAttribute('data-status')).toBe(status)
}

describe('AiProvidersPanel', () => {
  it('renders the providers section with an entry card per provider', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByText('Providers')).toBeTruthy()
    expect(entryCard('acme')).toBeTruthy()
  })

  it('removes a provider through updateProviders', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    const card = entryCard('acme')
    fireEvent.click(within(card).getByRole('button', { name: 'Remove provider' }))
    await flushEffects()

    expect(aiModel.updateProviders).toHaveBeenCalledWith([])
  })

  it('shows no usage badge and fetches nothing when no usageSource is declared', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(screen.queryByText('Account usage')).toBeNull()
    expect(usageBadge('acme')).toBeNull()
    expect(aiModel.getAccountUsage).not.toHaveBeenCalled()
  })

  it('shows "Unavailable" in the header badge when the source yields no authoritative value', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ ...ACME_PROVIDER, usageSource: { id: 'http-json' } }]
    aiModel.models = [ACME_MODEL]
    aiModel.usages.set('acme', undefined)
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(usageBadge('acme')?.textContent).toBe('Unavailable')
    expect(aiModel.getAccountUsage).toHaveBeenCalledWith('acme')
  })

  it('shows the used / limit pair in the header badge', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ ...ACME_PROVIDER, usageSource: { id: 'http-json' } }]
    aiModel.models = [ACME_MODEL]
    aiModel.usages.set('acme', {
      kind: 'quota',
      usedUSD: 0.09,
      limitUSD: 3000,
      currency: 'CNY',
      fetchedAt: 1,
    })
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(usageBadge('acme')?.textContent).toBe('¥0.09 / ¥3,000')
  })

  it('keeps the usage badge visible while the card body is collapsed', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ ...ACME_PROVIDER, usageSource: { id: 'http-json' } }]
    aiModel.models = [ACME_MODEL]
    aiModel.usages.set('acme', { kind: 'balance', remainingUSD: 29.91, fetchedAt: 1 })
    renderPanel(
      aiModel,
      { confirmed: true },
      {
        'ai.settings.models.collapsed': { 'provider:acme': true },
      },
    )
    await flushEffects()
    await flushEffects()

    // The body is gone, so the detail row cannot be the source of the number.
    expect(screen.queryByText('Account usage')).toBeNull()
    expect(usageBadge('acme')?.textContent).toBe('$29.91')
  })

  it('fetches usage for an entry that only inherits its usageSource', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [
      { id: 'root', baseUrl: 'https://gw.example', usageSource: { id: 'http-json' } },
      { id: 'leaf', extends: 'root' },
    ]
    aiModel.usages.set('leaf', { kind: 'quota', usedUSD: 1, limitUSD: 10, fetchedAt: 1 })
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    // main flattens `extends` before it fetches and caches under the child id, so
    // the inheriting entry has a number of its own — not asking for it was the bug.
    expect(aiModel.getAccountUsage).toHaveBeenCalledWith('leaf')
    expect(usageBadge('leaf')?.textContent).toBe('$1 / $10')
  })

  it('reports a failed usage read as Unavailable rather than spinning forever', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ ...ACME_PROVIDER, usageSource: { id: 'http-json' } }]
    aiModel.models = [ACME_MODEL]
    aiModel.getAccountUsage.mockRejectedValue(new Error('channel closed'))
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(usageBadge('acme')?.textContent).toBe('Unavailable')
  })

  it('asks only for providers with an effective usage source', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [
      { ...ACME_PROVIDER, usageSource: { id: 'http-json' } },
      { id: 'plain', baseUrl: 'https://plain.example' },
    ]
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(aiModel.getAccountUsage.mock.calls.map(([id]) => id)).toEqual(['acme'])
  })

  it('persists a card section collapse under its own key', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    const { storage } = renderPanel(aiModel)
    await flushEffects()

    // Pricing starts collapsed, so one click must expand it — a stored `true`
    // here would be the "click does nothing" bug.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Pricing source' }))
    await flushEffects()

    expect(storage.set).toHaveBeenCalledWith(
      'ai.settings.models.collapsed',
      expect.objectContaining({ 'provider:acme:pricing': false }),
      expect.anything(),
    )
    expect(screen.getByRole('combobox', { name: 'Pricing source' })).toBeTruthy()
  })

  it('refreshing usage goes through refreshRemote and re-reads the cache', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ ...ACME_PROVIDER, usageSource: { id: 'http-json' } }]
    aiModel.models = [ACME_MODEL]
    aiModel.usages.set('acme', undefined)
    renderPanel(
      aiModel,
      { confirmed: true },
      {
        'ai.settings.models.collapsed': { 'provider:acme:usage': false },
      },
    )
    await flushEffects()
    await flushEffects()
    const before = aiModel.getAccountUsage.mock.calls.length

    aiModel.usages.set('acme', { kind: 'quota', usedUSD: 2, limitUSD: 10, fetchedAt: 2 })
    fireEvent.click(screen.getByRole('button', { name: /Refresh usage/ }))
    await flushEffects()
    await flushEffects()

    expect(aiModel.refreshRemote).toHaveBeenCalledWith('acme')
    expect(aiModel.getAccountUsage.mock.calls.length).toBeGreaterThan(before)
    expect(usageBadge('acme')?.textContent).toBe('$2 / $10')
  })

  it('probes a testable provider automatically on mount, without a manual button', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
    expect(aiModel.verifyProvider).toHaveBeenCalledWith({
      id: 'acme',
      protocol: 'anthropic-messages',
      baseUrl: 'https://acme.example',
    })
    expectDotStatus('acme', 'ok')
    expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull()
  })

  it('skips the auto-probe when there is no effective base URL', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [{ id: 'acme', protocolMap: { 'anthropic-messages': ['qwen3-coder'] } }]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()

    expect(aiModel.verifyProvider).not.toHaveBeenCalled()
    expectDotStatus('acme', 'idle')
  })

  it('shows a fresh cached result without probing again', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel, undefined, {
      'ai.settings.connectivity.acme': { ok: true, modelCount: 2, at: Date.now() },
    })
    await flushEffects()
    await flushEffects()

    expect(aiModel.verifyProvider).not.toHaveBeenCalled()
    expectDotStatus('acme', 'ok')
  })

  it('probes when the cached result is stale', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel, undefined, {
      'ai.settings.connectivity.acme': { ok: true, modelCount: 2, at: Date.now() - 6 * 60 * 1000 },
    })
    await flushEffects()
    await flushEffects()

    expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
  })

  it('a model-list reload does not re-probe', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()
    expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)

    aiModel.fireModelsChanged()
    await flushEffects()
    await flushEffects()

    expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
  })

  it('editing the base URL re-probes after the debounce', async () => {
    vi.useFakeTimers()
    try {
      const aiModel = new FakeAiModelService()
      aiModel.providers = [ACME_PROVIDER]
      aiModel.models = [ACME_MODEL]
      renderPanel(aiModel)
      await flushEffects()
      await flushEffects()
      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)

      const input = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: 'https://acme2.example' } })
      fireEvent.blur(input)
      await flushEffects()
      await flushEffects()

      await act(() => vi.advanceTimersByTimeAsync(600))
      await flushEffects()

      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(2)
      expect(aiModel.verifyProvider).toHaveBeenLastCalledWith({
        id: 'acme',
        protocol: 'anthropic-messages',
        baseUrl: 'https://acme2.example',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('consecutive edits collapse into a single re-probe with the final value', async () => {
    vi.useFakeTimers()
    try {
      const aiModel = new FakeAiModelService()
      aiModel.providers = [ACME_PROVIDER]
      aiModel.models = [ACME_MODEL]
      renderPanel(aiModel)
      await flushEffects()
      await flushEffects()

      const first = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(first)
      fireEvent.change(first, { target: { value: 'https://acme2.example' } })
      fireEvent.blur(first)
      await flushEffects()
      await flushEffects()

      const second = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(second)
      fireEvent.change(second, { target: { value: 'https://acme3.example' } })
      fireEvent.blur(second)
      await flushEffects()
      await flushEffects()

      await act(() => vi.advanceTimersByTimeAsync(600))
      await flushEffects()

      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(2)
      expect(aiModel.verifyProvider).toHaveBeenLastCalledWith({
        id: 'acme',
        protocol: 'anthropic-messages',
        baseUrl: 'https://acme3.example',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a stale in-flight result does not override a newer one', async () => {
    vi.useFakeTimers()
    try {
      const aiModel = new FakeAiModelService()
      aiModel.providers = [ACME_PROVIDER]
      aiModel.models = [ACME_MODEL]
      const gates: Array<(result: AiProviderVerifyResult) => void> = []
      aiModel.verifyProvider = vi.fn(
        () =>
          new Promise((resolve) => {
            gates.push(resolve)
          }),
      )

      renderPanel(aiModel)
      await flushEffects()
      await flushEffects()
      expect(gates).toHaveLength(1)

      const input = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: 'https://acme2.example' } })
      fireEvent.blur(input)
      await flushEffects()
      await flushEffects()
      await act(() => vi.advanceTimersByTimeAsync(600))
      await flushEffects()
      expect(gates).toHaveLength(2)

      // The newer probe finishes first with a good result; the stale mount
      // probe must not paint over it afterwards.
      gates[1]?.({ ok: true, modelCount: 5 })
      await flushEffects()
      expectDotStatus('acme', 'ok')

      gates[0]?.({ ok: false, modelCount: 0, code: 'unreachable' })
      await flushEffects()

      expectDotStatus('acme', 'ok')
    } finally {
      vi.useRealTimers()
    }
  })

  it('editing a connection field re-probes even with a fresh cached result', async () => {
    vi.useFakeTimers()
    try {
      const aiModel = new FakeAiModelService()
      aiModel.providers = [ACME_PROVIDER]
      aiModel.models = [ACME_MODEL]
      renderPanel(aiModel, undefined, {
        'ai.settings.connectivity.acme': { ok: true, modelCount: 2, at: Date.now() },
      })
      await flushEffects()
      await flushEffects()
      expect(aiModel.verifyProvider).not.toHaveBeenCalled()
      expectDotStatus('acme', 'ok')

      const input = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: 'https://acme2.example' } })
      fireEvent.blur(input)
      await flushEffects()
      await flushEffects()
      await act(() => vi.advanceTimersByTimeAsync(600))
      await flushEffects()

      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
      expect(aiModel.verifyProvider).toHaveBeenCalledWith({
        id: 'acme',
        protocol: 'anthropic-messages',
        baseUrl: 'https://acme2.example',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('clearing the base URL invalidates an in-flight probe immediately', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    const gates: Array<(result: AiProviderVerifyResult) => void> = []
    aiModel.verifyProvider = vi.fn(
      () =>
        new Promise((resolve) => {
          gates.push(resolve)
        }),
    )

    renderPanel(aiModel)
    await flushEffects()
    await flushEffects()
    expect(gates).toHaveLength(1)
    expectDotStatus('acme', 'checking')

    const input = within(entryCard('acme')).getByLabelText('Base URL')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.blur(input)
    await flushEffects()
    await flushEffects()
    expectDotStatus('acme', 'idle')

    gates[0]?.({ ok: true, modelCount: 3 })
    await flushEffects()

    expectDotStatus('acme', 'idle')
  })

  it('clearing the base URL falls back to "not tested" without probing', async () => {
    vi.useFakeTimers()
    try {
      const aiModel = new FakeAiModelService()
      aiModel.providers = [ACME_PROVIDER]
      aiModel.models = [ACME_MODEL]
      renderPanel(aiModel)
      await flushEffects()
      await flushEffects()
      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
      expectDotStatus('acme', 'ok')

      const input = within(entryCard('acme')).getByLabelText('Base URL')
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: '  ' } })
      fireEvent.blur(input)
      await flushEffects()
      await flushEffects()
      await act(() => vi.advanceTimersByTimeAsync(600))
      await flushEffects()

      expect(aiModel.verifyProvider).toHaveBeenCalledTimes(1)
      expectDotStatus('acme', 'idle')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the legacy-format banner when aiSettings.json is still two-layer', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.legacy = true
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByTestId('ai-legacy-banner')).toBeTruthy()
  })

  it('surfaces provider issues visibly on the affected card', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    aiModel.issues = [{ providerId: 'acme', reason: 'no-protocol', fatal: true }]
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByText('No protocol declared')).toBeTruthy()
  })

  it('shows "Rate unknown" on models of a provider without a pricing source', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByText('Rate unknown')).toBeTruthy()
  })

  it('writes a field through on blur and flags it as saved', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    const input = within(entryCard('acme')).getByLabelText('Base URL')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'https://acme2.example' } })
    fireEvent.blur(input)
    await flushEffects()

    expect(aiModel.updateProviders).toHaveBeenCalledWith([
      { ...ACME_PROVIDER, baseUrl: 'https://acme2.example' },
    ])
    expect(screen.getByTestId('ai-provider-saved')).toBeTruthy()
  })

  it('clearing a field deletes the key rather than writing an empty string', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    const input = within(entryCard('acme')).getByLabelText('Base URL')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.blur(input)
    await flushEffects()

    const written = aiModel.updateProviders.mock.calls[0]?.[0]
    expect(written).toBeTruthy()
    expect(Object.keys(written![0] as object)).not.toContain('baseUrl')
  })

  it('a hot reload of aiSettings.json does not overwrite a focused input', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    const input = within(entryCard('acme')).getByLabelText<HTMLInputElement>('Base URL')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'half-typed' } })

    aiModel.providers = [{ ...ACME_PROVIDER, baseUrl: 'https://changed.example' }]
    aiModel.fireModelsChanged()
    await flushEffects()

    expect(input.value).toBe('half-typed')
  })

  it('duplicates a provider under a free id', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    renderPanel(aiModel)
    await flushEffects()

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Duplicate provider' }))
    await flushEffects()

    expect(aiModel.updateProviders).toHaveBeenCalledWith([
      ACME_PROVIDER,
      { ...ACME_PROVIDER, id: 'acme-copy' },
    ])
  })

  // updateProviders replaces the whole array, so a second commit issued while the
  // first is still in flight must not start from the pre-first-write snapshot.
  // Tabbing from one field straight into another is exactly that timing.
  it('a second field edit committed mid-flight does not undo the first', async () => {
    const other: AiProviderEntry = { id: 'other', baseUrl: 'https://other.example' }
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER, other]
    aiModel.models = [ACME_MODEL]

    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const original = aiModel.updateProviders
    let gated = true
    aiModel.updateProviders = vi.fn(async (providers: readonly AiProviderEntry[]) => {
      if (gated) {
        gated = false
        await gate
      }
      await original(providers)
    })

    renderPanel(aiModel)
    await flushEffects()

    const first = within(entryCard('acme')).getByLabelText<HTMLInputElement>('Base URL')
    fireEvent.focus(first)
    fireEvent.change(first, { target: { value: 'https://acme2.example' } })
    fireEvent.blur(first)

    const second = within(entryCard('other')).getByLabelText<HTMLInputElement>('Base URL')
    fireEvent.focus(second)
    fireEvent.change(second, { target: { value: 'https://other2.example' } })
    fireEvent.blur(second)

    release?.()
    await flushEffects()
    await flushEffects()

    expect(aiModel.providers).toEqual([
      { ...ACME_PROVIDER, baseUrl: 'https://acme2.example' },
      { ...other, baseUrl: 'https://other2.example' },
    ])
  })

  it('renders providers while getModels hangs instead of flashing the empty state', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    // A discover provider whose /v1/models endpoint never answers would keep the
    // old Promise.all pending forever; the fast provider reads must land anyway.
    aiModel.getModels = vi.fn(() => new Promise<AiModelMetadata[]>(() => {}))
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.queryByText('No providers yet. Add one to connect an AI service.')).toBeNull()
    expect(entryCard('acme')).toBeTruthy()
  })

  it('flags a field edit as saved while getModels is still hanging', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    aiModel.getModels = vi.fn(() => new Promise<AiModelMetadata[]>(() => {}))
    renderPanel(aiModel)
    await flushEffects()

    const input = within(entryCard('acme')).getByLabelText('Base URL')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'https://acme2.example' } })
    fireEvent.blur(input)
    await flushEffects()

    // The write resolves against main memory; the "Saved" stamp must not wait for
    // the background model enumeration to finish.
    expect(screen.getByTestId('ai-provider-saved')).toBeTruthy()
  })

  it('a discover card shows fetching copy instead of "No models resolved" while getModels hangs', async () => {
    const aiModel = new FakeAiModelService()
    // Empty refs = discover mode: the protocol is declared, the list comes from
    // the endpoint — exactly the case that can hang on /v1/models.
    aiModel.providers = [
      { id: 'acme', baseUrl: 'https://acme.example', protocolMap: { 'anthropic-messages': [] } },
    ]
    aiModel.models = []
    // A discover provider whose /v1/models endpoint never answers: the card must
    // not tell the user "none resolved" (or "0 models") before the answer lands.
    aiModel.getModels = vi.fn(() => new Promise<AiModelMetadata[]>(() => {}))
    renderPanel(aiModel)
    await flushEffects()

    const card = entryCard('acme')
    expect(screen.queryByText('No models resolved for this protocol.')).toBeNull()
    expect(within(card).queryByText('0 models')).toBeNull()
    // The discover block says the enumeration is in flight; the Pin button stays
    // disabled without quoting a fabricated zero.
    expect(screen.getByText('Fetching the model list from the endpoint…')).toBeTruthy()
    expect(within(card).getByText('Fetching models…')).toBeTruthy()
    expect(within(card).queryByText('Pin 0 models to a static list')).toBeNull()
    expect(
      within(card).getByRole('button', { name: 'Pin models to a static list' }),
    ).toHaveProperty('disabled', true)
  })

  it('shows "No models resolved for this protocol." only after the enumeration answers empty', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [
      { id: 'acme', baseUrl: 'https://acme.example', protocolMap: { 'anthropic-messages': [] } },
    ]
    aiModel.models = []
    const gates: Array<(result: AiModelMetadata[]) => void> = []
    aiModel.getModels = vi.fn(
      () =>
        new Promise<AiModelMetadata[]>((resolve) => {
          gates.push(resolve)
        }),
    )
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.queryByText('No models resolved for this protocol.')).toBeNull()

    // Resolve the live mount enumeration; earlier rehearsal passes were already
    // superseded and their answers are ignored by design.
    gates[gates.length - 1]?.([])
    await flushEffects()

    expect(screen.getByText('No models resolved for this protocol.')).toBeTruthy()
    expect(within(entryCard('acme')).getByText('0 models')).toBeTruthy()
    expect(screen.queryByText('Fetching the model list from the endpoint…')).toBeNull()
  })

  it('a stale getModels result does not overwrite a newer reload', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [ACME_MODEL]
    const gates: Array<(result: AiModelMetadata[]) => void> = []
    aiModel.getModels = vi.fn(
      () =>
        new Promise<AiModelMetadata[]>((resolve) => {
          gates.push(resolve)
        }),
    )

    renderPanel(aiModel)
    await flushEffects()
    const mountEnumerations = gates.length
    expect(mountEnumerations).toBeGreaterThan(0)

    aiModel.fireModelsChanged()
    await flushEffects()
    expect(gates).toHaveLength(mountEnumerations + 1)

    // The newer enumeration resolves first with two models…
    const plus = {
      ...ACME_MODEL,
      id: 'acme/anthropic-messages/qwen3-coder-plus',
      channelModel: 'qwen3-coder-plus',
      name: 'Qwen3 Coder Plus',
    } as const
    gates[gates.length - 1]?.([plus, ACME_MODEL])
    await flushEffects()
    expect(screen.getByText('2 models')).toBeTruthy()

    // …then the older enumerations resolve with one model; they must not win.
    for (const stale of gates.slice(0, -1)) stale([ACME_MODEL])
    await flushEffects()
    expect(screen.getByText('2 models')).toBeTruthy()
  })
})

describe('providerCardKeys', () => {
  const entry = (id: string): AiProviderEntry => ({ id })

  it('is the id itself when ids are unique', () => {
    expect(providerCardKeys([entry('acme'), entry('acme-gbl')])).toEqual(['acme', 'acme-gbl'])
  })

  it('suffixes only the repeats, since both cards must render', () => {
    expect(providerCardKeys([entry('acme'), entry('acme'), entry('acme')])).toEqual([
      'acme',
      'acme#1',
      'acme#2',
    ])
  })

  it('leaves every surviving key untouched when an unrelated entry is dropped', () => {
    const before = providerCardKeys([entry('acme'), entry('acme-gbl'), entry('third')])
    const after = providerCardKeys([entry('acme-gbl'), entry('third')])
    expect(after).toEqual(before.slice(1))
  })
})

describe('AiProvidersPanel removal', () => {
  const SECOND_PROVIDER: AiProviderEntry = {
    id: 'acme-gbl',
    baseUrl: 'https://acme-gbl.example',
    protocolMap: { 'anthropic-messages': ['qwen3-coder'] },
  }

  /** Main fires onDidChangeModels on every providers write, the removal's own included. */
  function echoOnWrite(aiModel: FakeAiModelService): void {
    aiModel.updateProviders.mockImplementation(async (providers) => {
      aiModel.providers = [...providers]
      aiModel.fireModelsChanged()
    })
  }

  it('does not re-enumerate models when a provider is removed', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER, SECOND_PROVIDER]
    aiModel.models = [ACME_MODEL]
    echoOnWrite(aiModel)
    renderPanel(aiModel)
    await flushEffects()
    const enumerations = aiModel.getModels.mock.calls.length
    expect(enumerations).toBeGreaterThan(0)

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Remove provider' }))
    await flushEffects()
    await flushEffects()

    expect(entryCard('acme-gbl')).toBeTruthy()
    expect(aiModel.getModels.mock.calls.length).toBe(enumerations)
  })

  it('keeps the cards below the removed one mounted', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER, SECOND_PROVIDER]
    aiModel.models = [ACME_MODEL]
    echoOnWrite(aiModel)
    renderPanel(aiModel)
    await flushEffects()
    const survivor = entryCard('acme-gbl')

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Remove provider' }))
    await flushEffects()

    // An index-shaped key would rebuild this card, dropping its drafts, its
    // filter and its connectivity probe.
    expect(entryCard('acme-gbl')).toBe(survivor)
  })
})

describe('AiProvidersPanel layered model configuration', () => {
  const CONFIGURABLE_MODEL: AiModelMetadata = {
    ...ACME_MODEL,
    configurationSchema: {
      temperature: { type: 'number', default: 0.7 },
      maxTokens: { type: 'number', default: 1024 },
    },
  }

  it('shows the shared scope bar and labels providers/keys as global', async () => {
    const aiModel = new FakeAiModelService()
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByTestId('ai-config-scope-bar')).toBeTruthy()
    expect(screen.getByTestId('ai-config-scope-note').textContent).toContain(
      'Providers, API keys and model knowledge are global',
    )
    expect(screen.getByTestId('ai-config-scope-workspace')).toHaveProperty('disabled', true)
  })

  it('reads raw layer model parameters and saves to the selected target layer', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [CONFIGURABLE_MODEL]
    aiModel.layerModelSettings.global = { [CONFIGURABLE_MODEL.id]: { temperature: 0.7 } }
    aiModel.layerModelSettings.workspace = { [CONFIGURABLE_MODEL.id]: { temperature: 0.2 } }
    renderPanel(aiModel, { confirmed: true }, undefined, URI.file('/work/project'))
    await flushEffects()

    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()

    expect(aiModel.getLayerSettings).toHaveBeenLastCalledWith('workspace', {
      cwd: '/work/project',
    })
    const input = within(entryCard('acme')).getByLabelText<HTMLInputElement>('temperature')
    expect(input.value).toBe('0.2')

    fireEvent.change(input, { target: { value: '0.4' } })
    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Save' }))
    await flushEffects()

    expect(aiModel.setModelConfiguration).toHaveBeenCalledWith(
      CONFIGURABLE_MODEL.id,
      { temperature: 0.4 },
      { layer: 'workspace', cwd: '/work/project' },
    )
  })

  it('shows inherited effective values with their source and saves only edited keys', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [CONFIGURABLE_MODEL]
    aiModel.layerModelSettings.global = {
      [CONFIGURABLE_MODEL.id]: { temperature: 0.3, maxTokens: 512 },
    }
    renderPanel(aiModel, { confirmed: true }, undefined, URI.file('/work/project'))
    await flushEffects()

    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()

    const card = entryCard('acme')
    const temperature = within(card).getByLabelText<HTMLInputElement>('temperature')
    const maxTokens = within(card).getByLabelText<HTMLInputElement>('maxTokens')
    expect(temperature.value).toBe('0.3')
    expect(maxTokens.value).toBe('512')
    expect(within(card).getByTestId('ai-model-config-inherited-temperature').textContent).toContain(
      'Inherited: 0.3 (Global)',
    )
    expect(within(card).getByTestId('ai-model-config-inherited-maxTokens').textContent).toContain(
      'Inherited: 512 (Global)',
    )

    fireEvent.change(temperature, { target: { value: '0.4' } })
    expect(within(card).queryByTestId('ai-model-config-inherited-temperature')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Save' }))
    await flushEffects()

    expect(aiModel.setModelConfiguration).toHaveBeenCalledWith(
      CONFIGURABLE_MODEL.id,
      { temperature: 0.4 },
      { layer: 'workspace', cwd: '/work/project' },
    )
  })

  it('preserves other raw overrides in the current layer when saving an edit', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [CONFIGURABLE_MODEL]
    aiModel.layerModelSettings.global = { [CONFIGURABLE_MODEL.id]: { temperature: 0.3 } }
    aiModel.layerModelSettings.workspace = { [CONFIGURABLE_MODEL.id]: { maxTokens: 256 } }
    renderPanel(aiModel, { confirmed: true }, undefined, URI.file('/work/project'))
    await flushEffects()

    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()

    const card = entryCard('acme')
    const temperature = within(card).getByLabelText<HTMLInputElement>('temperature')
    expect(temperature.value).toBe('0.3')
    expect(within(card).getByTestId('ai-model-config-inherited-temperature')).toBeTruthy()
    const maxTokens = within(card).getByLabelText<HTMLInputElement>('maxTokens')
    expect(maxTokens.value).toBe('256')
    expect(within(card).queryByTestId('ai-model-config-inherited-maxTokens')).toBeNull()

    fireEvent.change(temperature, { target: { value: '0.4' } })
    fireEvent.click(within(card).getByRole('button', { name: 'Save' }))
    await flushEffects()

    expect(aiModel.setModelConfiguration).toHaveBeenCalledWith(
      CONFIGURABLE_MODEL.id,
      { maxTokens: 256, temperature: 0.4 },
      { layer: 'workspace', cwd: '/work/project' },
    )
  })

  it('resets the open form and draft when switching scope', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [CONFIGURABLE_MODEL]
    aiModel.layerModelSettings.global = { [CONFIGURABLE_MODEL.id]: { temperature: 0.7 } }
    aiModel.layerModelSettings.workspace = { [CONFIGURABLE_MODEL.id]: { temperature: 0.2 } }
    renderPanel(aiModel, { confirmed: true }, undefined, URI.file('/work/project'))
    await flushEffects()

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()
    const globalInput = within(entryCard('acme')).getByLabelText<HTMLInputElement>('temperature')
    expect(globalInput.value).toBe('0.7')
    fireEvent.change(globalInput, { target: { value: '0.9' } })
    expect(globalInput.value).toBe('0.9')

    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    expect(within(entryCard('acme')).queryByRole('button', { name: 'Save' })).toBeNull()

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()
    const workspaceInput = within(entryCard('acme')).getByLabelText<HTMLInputElement>('temperature')
    expect(workspaceInput.value).toBe('0.2')
    fireEvent.change(workspaceInput, { target: { value: '0.3' } })
    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Save' }))
    await flushEffects()
    expect(aiModel.setModelConfiguration).toHaveBeenCalledWith(
      CONFIGURABLE_MODEL.id,
      { temperature: 0.3 },
      { layer: 'workspace', cwd: '/work/project' },
    )
  })

  it('global scope shows only global values and never inherited workspace/local values', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.providers = [ACME_PROVIDER]
    aiModel.models = [CONFIGURABLE_MODEL]
    aiModel.layerModelSettings.workspace = { [CONFIGURABLE_MODEL.id]: { temperature: 0.2 } }
    aiModel.layerModelSettings.local = { [CONFIGURABLE_MODEL.id]: { temperature: 0.1 } }
    renderPanel(aiModel, { confirmed: true }, undefined, URI.file('/work/project'))
    await flushEffects()

    fireEvent.click(within(entryCard('acme')).getByRole('button', { name: 'Configure model' }))
    await flushEffects()

    const card = entryCard('acme')
    const temperature = within(card).getByLabelText<HTMLInputElement>('temperature')
    expect(temperature.value).toBe('0.7')
    expect(within(card).queryByTestId('ai-model-config-inherited-temperature')).toBeNull()
    expect(card.textContent).not.toContain('Inherited')
    expect(card.textContent).not.toContain('Workspace')
    expect(card.textContent).not.toContain('Local')
  })
})
