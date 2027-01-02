/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors.
 *  AiConfigurationContribution schema tests — the top level is
 *  `additionalProperties: false`, so a stale two-layer schema would flag every
 *  real `models` / `providers` / `modelSettings` key in aiSettings.json. These
 *  tests assert the new single-layer shape (knowledge base / provider entries /
 *  top-level modelSettings / single-string agent authentication) and validate a
 *  realistic aiSettings.json object against the built schema.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Emitter,
  Event,
  JSONContributionRegistry,
  URI,
  type AiModelMetadata,
  type IAiModelService,
  type IJSONSchema,
  type IUserDataFilesService,
  type IWorkspace,
  type IWorkspaceService,
} from '@universe-editor/platform'
import {
  AiConfigurationContribution,
  WORKSPACE_AI_SETTINGS_FILE_MATCH,
  buildSchema,
  buildWorkspaceSchema,
} from '../AiConfigurationContribution.js'

/**
 * A minimal JSON-Schema validator covering the subset this schema uses. Real
 * enough to catch the `additionalProperties: false` regression and missing
 * `required` keys, without pulling in a full validator dependency.
 */
function validate(schema: IJSONSchema, value: unknown, path: string): string[] {
  const errors: string[] = []
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object`)
      return errors
    }
    const obj = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!(key in obj)) errors.push(`${path}: missing required '${key}'`)
    }
    for (const [key, val] of Object.entries(obj)) {
      const propSchema = schema.properties?.[key]
      if (propSchema) {
        errors.push(...validate(propSchema, val, `${path}.${key}`))
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected property '${key}'`)
      } else if (typeof schema.additionalProperties === 'object') {
        errors.push(...validate(schema.additionalProperties, val, `${path}.${key}`))
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array`)
      return errors
    }
    const items = schema.items
    if (!items) return errors
    value.forEach((item, i) => {
      errors.push(...validate(items, item, `${path}[${i}]`))
    })
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`)
    else if (schema.enum && !schema.enum.includes(value)) {
      errors.push(`${path}: '${value}' not in enum`)
    }
  } else if (schema.type === 'number') {
    if (typeof value !== 'number') errors.push(`${path}: expected number`)
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`)
  }
  return errors
}

const MODEL_IDS = [
  'acme-gbl/anthropic-messages/acme-chat-pro',
  'acme-gbl/openai-chat/acme-chat-standard',
]

const SAMPLE_SETTINGS = {
  models: {
    'acme-chat-pro': {
      name: 'Acme Chat Pro',
      vendor: 'deepseek',
      nativeProtocol: 'openai-chat',
      maxInputTokens: 128000,
      maxOutputTokens: 32000,
      capabilities: { streaming: true, vision: true },
      supportsReasoningEffort: ['low'],
      parameters: { temperature: { type: 'number' } },
    },
  },
  providers: [
    {
      id: 'acme',
      baseUrl: 'https://api.acme.example/v1',
      apiKey: 'key-xxxx',
      defaultProtocol: 'openai-chat',
      protocolMap: {
        'openai-chat': ['acme-chat-pro', 'acme-chat-standard'],
        'anthropic-messages': [
          'acme-chat-pro',
          {
            id: 'anthropic/claude-opus-4-8',
            ref: 'claude-opus-4-8',
            capabilities: { promptCaching: false },
          },
        ],
      },
      pricingSource: { id: 'http-json', options: { path: '/v1/pricing', currency: 'CNY' } },
      usageSource: { id: 'http-json', options: { path: '/v1/quota' } },
    },
    { id: 'acme-gbl', extends: 'acme', baseUrl: 'http://192.0.2.31:8080/v1', apiKey: 'ak-...' },
  ],
  modelSettings: { 'acme-gbl/anthropic-messages/acme-chat-pro': { temperature: 0.3 } },
  activeModels: {
    chat: 'acme-gbl/anthropic-messages/acme-chat-pro',
    inlineCompletion: 'acme-gbl/openai-chat/acme-chat-standard',
  },
  agentSettings: {
    claude: { authentication: 'acme-gbl', model: 'acme-chat-pro' },
    codex: { authentication: '@subscription' },
  },
}

describe('AiConfigurationContribution.buildSchema', () => {
  it('declares all five top-level properties (models / providers / modelSettings / activeModels / agentSettings)', () => {
    const schema = buildSchema([])
    expect(Object.keys(schema.properties ?? {})).toEqual([
      'models',
      'providers',
      'modelSettings',
      'activeModels',
      'agentSettings',
    ])
  })

  it('requires id on provider entries', () => {
    const providers = buildSchema([]).properties?.providers
    expect(providers?.type).toBe('array')
    const items = providers && providers.type === 'array' ? providers.items : undefined
    expect(items?.required).toEqual(['id'])
  })

  it('lists the four wire protocols as the defaultProtocol enum', () => {
    const items = buildSchema([]).properties?.providers
    const entry = items && items.type === 'array' ? items.items : undefined
    const props = entry && entry.type === 'object' ? entry.properties : undefined
    expect(props?.defaultProtocol?.enum).toEqual([
      'openai-chat',
      'openai-responses',
      'anthropic-messages',
      'ollama',
    ])
  })

  it('models the knowledge-base entry with capabilities and the parameters field', () => {
    const models = buildSchema([]).properties?.models
    const knowledge =
      models && typeof models.additionalProperties === 'object'
        ? models.additionalProperties
        : undefined
    expect(knowledge?.properties?.capabilities?.properties?.promptCaching?.type).toBe('boolean')
    expect(knowledge?.properties?.parameters?.type).toBe('object')
  })

  it('declares a remote source schema (required id) on provider entries', () => {
    const items = buildSchema([]).properties?.providers
    const entry = items && items.type === 'array' ? items.items : undefined
    const props = entry && entry.type === 'object' ? entry.properties : undefined
    expect(props?.pricingSource?.required).toEqual(['id'])
    expect(props?.usageSource?.required).toEqual(['id'])
  })

  it('declares agent authentication as a single string', () => {
    const agentSettings = buildSchema([]).properties?.agentSettings
    const agent =
      agentSettings && typeof agentSettings.additionalProperties === 'object'
        ? agentSettings.additionalProperties
        : undefined
    expect(agent?.properties?.authentication?.type).toBe('string')
  })

  it('validates a realistic aiSettings.json object with no errors', () => {
    const errors = validate(buildSchema(MODEL_IDS), SAMPLE_SETTINGS, '$')
    expect(errors).toEqual([])
  })

  it('flags the retired two-layer shapes (regression guard for the additionalProperties:false top level)', () => {
    const groups = validate(buildSchema([]), { groups: [] }, '$')
    expect(groups).toContain(`$: unexpected property 'groups'`)
    const types = validate(buildSchema([]), { providerTypes: {} }, '$')
    expect(types).toContain(`$: unexpected property 'providerTypes'`)
  })

  it('omits the activeModels enum when no models are known', () => {
    const chat = buildSchema([]).properties?.activeModels?.properties?.chat
    expect(chat?.enum).toBeUndefined()
    const withIds = buildSchema(MODEL_IDS).properties?.activeModels?.properties?.chat
    expect(withIds?.enum).toEqual(MODEL_IDS)
  })
})

describe('AiConfigurationContribution.buildWorkspaceSchema', () => {
  it('accepts only activeModels and modelSettings and validates a layer file', () => {
    const schema = buildWorkspaceSchema(MODEL_IDS)
    expect(Object.keys(schema.properties ?? {})).toEqual(['modelSettings', 'activeModels'])
    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties?.activeModels?.properties?.chat?.enum).toEqual(MODEL_IDS)

    const layer = {
      modelSettings: { 'acme-gbl/anthropic-messages/acme-chat-pro': { temperature: 0.3 } },
      activeModels: { chat: 'acme-gbl/anthropic-messages/acme-chat-pro' },
    }
    expect(validate(schema, layer, '$')).toEqual([])
    expect(validate(schema, { providers: [], apiKey: 'secret' }, '$')).toContain(
      "$: unexpected property 'providers'",
    )
  })
})

describe('AiConfigurationContribution workspace schema registration', () => {
  class FakeWorkspace {
    private readonly _onDidChange = new Emitter<IWorkspace | null>()
    readonly onDidChangeWorkspace = this._onDidChange.event
    current: IWorkspace | null

    constructor(folder?: URI) {
      this.current = folder ? { folder, name: 'workspace' } : null
    }

    setFolder(folder: URI | null): void {
      this.current = folder ? { folder, name: 'workspace' } : null
      this._onDidChange.fire(this.current)
    }
  }

  const disposables: { dispose(): void }[] = []
  afterEach(() => {
    for (const d of disposables.splice(0)) d.dispose()
  })

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  function workspaceSchema() {
    return JSONContributionRegistry.getContributions().find(
      (c) => c.uri === 'universe-editor://schemas/ai/workspace-settings',
    )
  }

  const MODELS: readonly AiModelMetadata[] = [
    {
      id: MODEL_IDS[0]!,
      providerId: 'acme-gbl',
      protocol: 'anthropic-messages',
      channelModel: 'acme-chat-pro',
      name: 'Acme Chat Pro',
      family: 'acme',
      maxInputTokens: 1,
      maxOutputTokens: 1,
      capabilities: { streaming: true },
    },
  ]

  function makeContribution(
    workspace: FakeWorkspace,
    getModels: () => Promise<readonly AiModelMetadata[]> = async () => MODELS,
  ): AiConfigurationContribution {
    const aiModel = {
      onDidChangeModels: Event.None,
      getModels,
    } as unknown as IAiModelService
    const userDataFiles = {
      getFileUri: async () => null,
    } as unknown as IUserDataFilesService
    const configLocation = {
      onDidChangeConfigDir: Event.None,
    } as unknown as ConstructorParameters<typeof AiConfigurationContribution>[2]
    return new AiConfigurationContribution(
      aiModel,
      userDataFiles,
      configLocation,
      workspace as unknown as IWorkspaceService,
    )
  }

  it('tracks the current workspace file and refreshes on workspace switch', async () => {
    const workspace = new FakeWorkspace(URI.file('/work/first'))
    const contribution = makeContribution(workspace)
    disposables.push(contribution)
    await settle()

    expect(workspaceSchema()?.fileMatch).toEqual([WORKSPACE_AI_SETTINGS_FILE_MATCH])
    expect(workspaceSchema()?.schema.properties?.providers).toBeUndefined()

    workspace.setFolder(URI.file('/work/second'))
    await settle()
    expect(workspaceSchema()?.fileMatch).toEqual([WORKSPACE_AI_SETTINGS_FILE_MATCH])

    workspace.setFolder(null)
    await settle()
    expect(workspaceSchema()).toBeUndefined()
  })

  it('still registers the workspace schema when model enumeration rejects', async () => {
    const workspace = new FakeWorkspace(URI.file('/work/first'))
    const getModels = vi.fn(async () => {
      throw new Error('enumeration failed')
    })
    const contribution = makeContribution(workspace, getModels)
    disposables.push(contribution)
    await settle()

    expect(getModels).toHaveBeenCalled()
    const schema = workspaceSchema()
    expect(schema?.fileMatch).toEqual([WORKSPACE_AI_SETTINGS_FILE_MATCH])
    expect(schema?.schema.properties?.modelSettings).toBeTruthy()
    expect(schema?.schema.properties?.activeModels).toBeTruthy()
  })

  it('registers a schema before a slow model enumeration completes', async () => {
    const workspace = new FakeWorkspace(URI.file('/work/first'))
    let resolveModels!: (models: readonly AiModelMetadata[]) => void
    const getModels = vi.fn(
      () =>
        new Promise<readonly AiModelMetadata[]>((resolve) => {
          resolveModels = resolve
        }),
    )
    const contribution = makeContribution(workspace, getModels)
    disposables.push(contribution)
    await settle()

    expect(workspaceSchema()?.fileMatch).toEqual([WORKSPACE_AI_SETTINGS_FILE_MATCH])
    expect(getModels).toHaveBeenCalled()

    resolveModels(MODELS)
    await settle()
    expect(workspaceSchema()?.schema.properties?.activeModels?.properties?.chat?.enum).toEqual([
      MODEL_IDS[0],
    ])
  })

  it('ignores a stale model enumeration after switching workspaces', async () => {
    const workspace = new FakeWorkspace(URI.file('/work/first'))
    const resolvers: Array<(models: readonly AiModelMetadata[]) => void> = []
    const getModels = vi.fn(
      () =>
        new Promise<readonly AiModelMetadata[]>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const contribution = makeContribution(workspace, getModels)
    disposables.push(contribution)
    await settle()
    expect(resolvers).toHaveLength(1)

    workspace.setFolder(URI.file('/work/second'))
    await settle()
    expect(resolvers).toHaveLength(2)

    // The first (stale) enumeration resolves last with a different model.
    resolvers[1]!(MODELS)
    await settle()
    resolvers[0]!([{ ...MODELS[0]!, id: 'stale/provider/old-model', channelModel: 'old-model' }])
    await settle()

    expect(workspaceSchema()?.schema.properties?.activeModels?.properties?.chat?.enum).toEqual([
      MODEL_IDS[0],
    ])
  })
})
