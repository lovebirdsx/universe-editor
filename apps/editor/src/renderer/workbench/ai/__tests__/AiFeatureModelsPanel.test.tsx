/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AiFeatureModelsPanel tests — the four feature rows and, above all, the rule
 *  that only an empty slot reads "Not set". A configured id whose metadata is
 *  still being enumerated (or can no longer be resolved at all) is decomposed
 *  back into its wire name, because `activeModels.<slot>` really does hold a
 *  value and calling that "Not set" is a lie.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  Emitter,
  Event,
  IAiModelService,
  IQuickInputService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  URI,
  type AiActiveModelKind,
  type AiActiveModels,
  type AiConfigLayer,
  type AiLayerSettings,
  type AiModelMetadata,
  type AiSettingsTarget,
  type AiWorkspaceContext,
  type IRecentWorkspace,
  type IWorkspace,
} from '@universe-editor/platform'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../../../services/acp/session/acpSubProjectService.js'
import { AiFeatureModelsPanel } from '../AiFeatureModelsPanel.js'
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

interface ActiveSlots {
  chat?: string | undefined
  inline?: string | undefined
  commit?: string | undefined
  sessionTitle?: string | undefined
}

function slotKey(kind: AiActiveModelKind): keyof ActiveSlots {
  return kind === 'inlineCompletion' ? 'inline' : kind
}

function toActiveModels(slots: ActiveSlots): AiActiveModels {
  return {
    ...(slots.chat !== undefined ? { chat: slots.chat } : {}),
    ...(slots.inline !== undefined ? { inlineCompletion: slots.inline } : {}),
    ...(slots.commit !== undefined ? { commit: slots.commit } : {}),
    ...(slots.sessionTitle !== undefined ? { sessionTitle: slots.sessionTitle } : {}),
  }
}

class FakeWorkspace {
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

class FakeAiModelService {
  private readonly _onDidChangeModels = new Emitter<void>()
  private readonly _onDidChangeActiveModel = new Emitter<void>()
  private readonly _onDidChangeInlineCompletionModel = new Emitter<void>()
  private readonly _onDidChangeCommitModel = new Emitter<void>()
  private readonly _onDidChangeSessionTitleModel = new Emitter<void>()
  private readonly _onDidChangeLayer = new Emitter<void>()
  readonly onDidChangeModels = this._onDidChangeModels.event
  readonly onDidChangeActiveModel = this._onDidChangeActiveModel.event
  readonly onDidChangeInlineCompletionModel = this._onDidChangeInlineCompletionModel.event
  readonly onDidChangeCommitModel = this._onDidChangeCommitModel.event
  readonly onDidChangeSessionTitleModel = this._onDidChangeSessionTitleModel.event
  readonly onDidChangeLayer = this._onDidChangeLayer.event

  models: readonly AiModelMetadata[] = []
  active: ActiveSlots = {}
  layerActive: Record<'workspace' | 'local', ActiveSlots> = { workspace: {}, local: {} }

  private _effective(layer: AiConfigLayer = 'local'): AiLayerSettings['effectiveActiveModels'] {
    const effective: Partial<
      Record<AiActiveModelKind, { modelId: string; source: AiConfigLayer }>
    > = {}
    const priority: readonly AiConfigLayer[] =
      layer === 'global'
        ? ['global']
        : layer === 'workspace'
          ? ['workspace', 'global']
          : ['local', 'workspace', 'global']
    for (const kind of ['chat', 'inlineCompletion', 'commit', 'sessionTitle'] as const) {
      for (const source of priority) {
        const slots = source === 'global' ? this.active : this.layerActive[source]
        const value = slots[slotKey(kind)]
        if (value !== undefined) {
          effective[kind] = { modelId: value, source }
          break
        }
      }
    }
    return effective
  }

  getModels = vi.fn(async () => this.models)
  getLayerSettings = vi.fn(
    async (layer: AiConfigLayer, _context?: AiWorkspaceContext): Promise<AiLayerSettings> => {
      const global = toActiveModels(this.active)
      const workspace = toActiveModels(this.layerActive.workspace)
      const local = toActiveModels(this.layerActive.local)
      return {
        layer,
        activeModels: layer === 'global' ? global : layer === 'workspace' ? workspace : local,
        modelSettings: {},
        effectiveActiveModels: this._effective(layer),
        effectiveModelSettings: {},
        modelSettingSources: {},
      }
    },
  )
  getActiveModel = vi.fn(async (kind: AiActiveModelKind) => this._effective()[kind]?.modelId)
  setActiveModel = vi.fn(
    async (
      kind: AiActiveModelKind,
      modelId: string | undefined,
      target?: AiSettingsTarget,
    ): Promise<void> => {
      const layer = target?.layer ?? 'global'
      const slots = layer === 'global' ? this.active : this.layerActive[layer]
      if (modelId === undefined) delete slots[slotKey(kind)]
      else slots[slotKey(kind)] = modelId
      this._onDidChangeLayer.fire()
    },
  )
  getActiveModelId = vi.fn(async () => this.active.chat)
  getInlineCompletionModelId = vi.fn(async () => this.active.inline)
  getCommitModelId = vi.fn(async () => this.active.commit)
  getSessionTitleModelId = vi.fn(async () => this.active.sessionTitle)

  fireActiveModelChanged(): void {
    this._onDidChangeActiveModel.fire()
  }
  fireModelsChanged(): void {
    this._onDidChangeModels.fire()
  }
}

async function flushEffects(): Promise<void> {
  await act(async () => {})
}

interface RenderOptions {
  readonly workspace?: FakeWorkspace
  readonly subProjects?: readonly SubProjectScope[]
  readonly pick?: (items: readonly unknown[], options?: unknown) => Promise<unknown>
}

function renderPanel(aiModel: FakeAiModelService, options: RenderOptions = {}) {
  const services = new ServiceCollection()
  services.set(IAiModelService, aiModel as unknown as IAiModelService)
  services.set(IQuickInputService, {
    pick: vi.fn(options.pick ?? (async () => undefined)),
  } as unknown as IQuickInputService)
  services.set(
    IWorkspaceService,
    (options.workspace ?? new FakeWorkspace()) as unknown as IWorkspaceService,
  )
  if (options.subProjects !== undefined) {
    const scopes = options.subProjects
    services.set(ISubProjectService, {
      _serviceBrand: undefined,
      getScopes: async () => [...scopes],
      getHydratableConfiguredScopes: async () => [...scopes],
      detectForResource: async () => undefined,
      detectActiveProject: async () => undefined,
      onDidChange: Event.None,
    } as unknown as ISubProjectService)
  }
  const inst = new InstantiationService(services)
  const utils = render(<AiFeatureModelsPanel />, {
    wrapper: ({ children }) => (
      <ServicesContext.Provider value={inst}>{children}</ServicesContext.Provider>
    ),
  })
  return { ...utils, aiModel }
}

/** The value cell of the row whose feature label is `label`. */
function valueOf(label: string): HTMLElement {
  const row = screen.getByText(label).closest('button')
  expect(row, `feature row ${label}`).toBeTruthy()
  const value = row!.querySelector<HTMLElement>('[class*="featureValue"]')
  expect(value, `value cell of ${label}`).toBeTruthy()
  return value!
}

describe('AiFeatureModelsPanel', () => {
  it('shows the wire name, not "Not set", while the enumeration is still in flight', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.getModels = vi.fn(() => new Promise<readonly AiModelMetadata[]>(() => {}))

    renderPanel(aiModel)
    await flushEffects()

    expect(valueOf('Chat').textContent).toContain('qwen3-coder')
    expect(valueOf('Chat').textContent).not.toContain('Not set')
    // Slots that really are empty still say so.
    expect(valueOf('Commit Message').textContent).toContain('Not set')
  })

  it('upgrades to the friendly model name once the enumeration lands', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.models = [ACME_MODEL]

    renderPanel(aiModel)
    await flushEffects()

    const value = valueOf('Chat')
    expect(value.textContent).toContain('Qwen3 Coder')
    expect(value.textContent).toContain('acme')
    expect(value.textContent).not.toContain('Unavailable')
  })

  it('marks a configured id missing from the list as Unavailable, never as unset', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.models = []

    renderPanel(aiModel)
    await flushEffects()

    const value = valueOf('Chat')
    expect(value.textContent).toContain('qwen3-coder')
    expect(value.textContent).toContain('acme')
    expect(value.textContent).toContain('Unavailable')
    expect(value.textContent).not.toContain('Not set')
  })

  it('shows "Not set" for every slot when nothing is configured', async () => {
    const aiModel = new FakeAiModelService()

    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getAllByText('Not set')).toHaveLength(4)
  })

  it('reloads on an active-model change event', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.models = [ACME_MODEL]

    renderPanel(aiModel)
    await flushEffects()
    expect(valueOf('Chat').textContent).toContain('Not set')
    const enumerationsAfterMount = aiModel.getModels.mock.calls.length
    expect(enumerationsAfterMount).toBeGreaterThan(0)

    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.fireActiveModelChanged()
    await flushEffects()

    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')
    // One reload per event — the mount pass count itself is StrictMode's business.
    expect(aiModel.getModels).toHaveBeenCalledTimes(enumerationsAfterMount + 1)
  })

  it('a stale getModels result does not overwrite a newer reload', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    const gates: Array<(models: readonly AiModelMetadata[]) => void> = []
    aiModel.getModels = vi.fn(
      () =>
        new Promise<readonly AiModelMetadata[]>((resolve) => {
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

    // The newer enumeration resolves first and resolves the model…
    gates[gates.length - 1]?.([ACME_MODEL])
    await flushEffects()
    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')

    // …then the older enumerations answer empty; they must not win, or the row
    // would regress to the degraded "Unavailable" rendering.
    for (const stale of gates.slice(0, -1)) stale([])
    await flushEffects()
    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')
    expect(valueOf('Chat').textContent).not.toContain('Unavailable')
  })

  it('disables workspace and local scopes when no workspace is open', async () => {
    const aiModel = new FakeAiModelService()
    renderPanel(aiModel)
    await flushEffects()

    expect(screen.getByTestId('ai-config-scope-workspace')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('ai-config-scope-local')).toHaveProperty('disabled', true)
    expect(screen.getByTestId('ai-config-scope-hint')).toBeTruthy()
    expect(screen.queryByTestId('ai-config-scope-dir')).toBeNull()
  })

  it('shows the inherited global model and effective source for an empty workspace layer', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()

    expect(aiModel.getLayerSettings).toHaveBeenLastCalledWith('workspace', {
      cwd: '/work/project',
    })
    const value = valueOf('Chat')
    expect(value.textContent).toContain('Inherited from Global: Qwen3 Coder')
    expect(screen.getByTestId('ai-feature-source-chat').textContent).toContain('Effective: Global')
  })

  it('lets the local layer inherit from the workspace layer', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.layerActive.workspace = { chat: ACME_MODEL.id }
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-local'))
    await flushEffects()

    expect(aiModel.getLayerSettings).toHaveBeenLastCalledWith('local', { cwd: '/work/project' })
    expect(valueOf('Chat').textContent).toContain('Inherited from Workspace: Qwen3 Coder')
    expect(screen.getByTestId('ai-feature-source-chat').textContent).toContain(
      'Effective: Workspace',
    )
  })

  it('global scope shows its own layer value and never inherits from workspace or local', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.layerActive.workspace = { chat: ACME_MODEL.id }
    aiModel.layerActive.local = { commit: ACME_MODEL.id }
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()

    expect(aiModel.getLayerSettings).toHaveBeenLastCalledWith('global', { cwd: '/work/project' })
    expect(valueOf('Chat').textContent).toContain('Not set')
    expect(valueOf('Commit Message').textContent).toContain('Not set')
    expect(screen.queryByText(/Inherited from (Workspace|Local)/)).toBeNull()
    expect(screen.queryByTestId('ai-feature-source-chat')).toBeNull()
  })

  it('global scope labels a global selection as effective and keeps it when higher layers override', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.active = { chat: ACME_MODEL.id }
    aiModel.layerActive.workspace = { chat: 'other/ollama/other-model' }
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()

    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')
    expect(screen.getByTestId('ai-feature-source-chat').textContent).toContain('Effective: Global')
    expect(valueOf('Chat').textContent).not.toContain('Inherited')
  })

  it('ignores a stale getLayerSettings result after switching scopes', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.models = [ACME_MODEL]
    const gates: Array<(settings: AiLayerSettings) => void> = []
    aiModel.getLayerSettings = vi.fn(
      (layer: AiConfigLayer) =>
        new Promise<AiLayerSettings>((resolve) => {
          gates.push((settings) => resolve({ ...settings, layer }))
        }),
    )
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()
    const mountCalls = gates.length

    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-local'))
    await flushEffects()
    expect(gates).toHaveLength(mountCalls + 2)

    const base: AiLayerSettings = {
      layer: 'local',
      activeModels: {},
      modelSettings: {},
      effectiveActiveModels: {},
      effectiveModelSettings: {},
      modelSettingSources: {},
    }
    // The newer local read lands first with a configured model…
    gates[gates.length - 1]!({
      ...base,
      activeModels: { chat: ACME_MODEL.id },
      effectiveActiveModels: { chat: { modelId: ACME_MODEL.id, source: 'local' } },
    })
    await flushEffects()
    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')

    // …then the stale workspace read answers empty; it must not overwrite local.
    gates[gates.length - 2]!({ ...base, layer: 'workspace' })
    await flushEffects()
    expect(valueOf('Chat').textContent).toContain('Qwen3 Coder')
    expect(valueOf('Chat').textContent).not.toContain('Not set')
  })

  it('writes a picked model to the selected layer and target folder', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, {
      workspace,
      pick: async () => ({ modelId: ACME_MODEL.id }),
    })
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-feature-row-chat'))
    await flushEffects()

    expect(aiModel.setActiveModel).toHaveBeenCalledWith('chat', ACME_MODEL.id, {
      layer: 'workspace',
      cwd: '/work/project',
    })
  })

  it('clears an override from the selected non-global layer', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.layerActive.workspace = { chat: ACME_MODEL.id }
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))

    renderPanel(aiModel, { workspace })
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-feature-clear-chat'))
    await flushEffects()

    expect(aiModel.setActiveModel).toHaveBeenCalledWith('chat', undefined, {
      layer: 'workspace',
      cwd: '/work/project',
    })
  })

  it('lets the target folder be picked from sub-project scopes', async () => {
    const aiModel = new FakeAiModelService()
    aiModel.models = [ACME_MODEL]
    const workspace = new FakeWorkspace(URI.file('/work/project'))
    const subProjects: readonly SubProjectScope[] = [
      { cwd: '/work/project', source: 'workspace', label: 'Workspace root' },
      { cwd: '/work/project/packages/app', source: 'configured', label: 'packages/app' },
    ]

    renderPanel(aiModel, {
      workspace,
      subProjects,
      pick: async () => ({ modelId: ACME_MODEL.id }),
    })
    await flushEffects()
    await flushEffects()
    fireEvent.click(screen.getByTestId('ai-config-scope-workspace'))
    await flushEffects()

    fireEvent.click(screen.getByTestId('ai-config-scope-dir'))
    fireEvent.click(screen.getByRole('option', { name: 'packages/app' }))
    await flushEffects()

    expect(aiModel.getLayerSettings).toHaveBeenLastCalledWith('workspace', {
      cwd: '/work/project/packages/app',
    })
    fireEvent.click(screen.getByTestId('ai-feature-row-chat'))
    await flushEffects()
    expect(aiModel.setActiveModel).toHaveBeenCalledWith('chat', ACME_MODEL.id, {
      layer: 'workspace',
      cwd: '/work/project/packages/app',
    })
  })
})
