/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  The candidate service must honour a context window the user declared in
 *  `aiSettings.json` → `models` on the subscription path too. Regression: a
 *  ChatGPT-login codex session only read windows off provider models, so the
 *  "context window unknown" warning pointed at a declaration it never read and
 *  kept firing after the user added one.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  IWorkspaceTrustManagementService,
  type AiModelKnowledge,
  type AiProviderEntry,
  type IAiModelService,
} from '@universe-editor/platform'
import type { AgentActiveAuth } from '../../../../shared/ai/agentActiveAuth.js'
import type {
  ClaudeAuthStatus,
  ClaudeSettings,
  IClaudeConfigService,
} from '../../../../shared/ipc/claudeConfigService.js'
import type {
  CodexAuthStatus,
  CodexSettings,
  ICodexConfigService,
} from '../../../../shared/ipc/codexConfigService.js'
import { AcpModelCandidateService } from '../acpModelCandidateService.js'

interface HarnessOptions {
  readonly activeAuth: AgentActiveAuth
  readonly codexModel?: string
  readonly providers?: readonly AiProviderEntry[]
  readonly knowledge?: Readonly<Record<string, AiModelKnowledge>>
  readonly userKnowledge?: Readonly<Record<string, AiModelKnowledge>>
}

function harness(options: HarnessOptions): AcpModelCandidateService {
  const ai = {
    getProviders: vi.fn().mockResolvedValue(options.providers ?? []),
    getModelKnowledge: vi.fn().mockResolvedValue(options.knowledge ?? {}),
    getUserModelKnowledge: vi.fn().mockResolvedValue(options.userKnowledge ?? {}),
  } as unknown as IAiModelService
  const claude = {
    read: vi.fn().mockResolvedValue({}),
    resolveActiveAuth: vi.fn().mockResolvedValue(options.activeAuth),
  } as unknown as IClaudeConfigService
  const codex = {
    read: vi
      .fn()
      .mockResolvedValue(options.codexModel === undefined ? {} : { model: options.codexModel }),
    resolveActiveAuth: vi.fn().mockResolvedValue(options.activeAuth),
  } as unknown as ICodexConfigService
  return new AcpModelCandidateService(ai, claude, codex)
}

describe('AcpModelCandidateService — user-declared context windows', () => {
  it('carries the ChatGPT-login pick window from the user models layer', async () => {
    const service = harness({
      activeAuth: { kind: 'subscription' },
      codexModel: 'gpt-6.1-sol',
      userKnowledge: { 'gpt-6.1-sol': { maxInputTokens: 922000 } },
    })
    await expect(service.extraModelsForAgent('codex')).resolves.toEqual({
      pick: 'gpt-6.1-sol',
      candidates: [{ id: 'gpt-6.1-sol' }],
      declaredWindows: { 'gpt-6.1-sol': 922000 },
    })
  })

  it('carries no declared windows when the user configured none', async () => {
    const service = harness({
      activeAuth: { kind: 'subscription' },
      codexModel: 'gpt-6.1-sol',
    })
    await expect(service.extraModelsForAgent('codex')).resolves.toEqual({
      pick: 'gpt-6.1-sol',
      candidates: [{ id: 'gpt-6.1-sol' }],
      declaredWindows: {},
    })
  })

  it('keeps the provider-declared candidate window alongside the declaration', async () => {
    const service = harness({
      activeAuth: { kind: 'provider', providerId: 'gw' },
      codexModel: 'gw-model',
      providers: [
        {
          id: 'gw',
          baseUrl: 'https://gw.example.com',
          apiKey: 'ak-1',
          defaultProtocol: 'openai-responses',
          protocolMap: { 'openai-responses': ['gw-model'] },
        },
      ],
      knowledge: { 'gw-model': { maxInputTokens: 128000 } },
      userKnowledge: { 'gw-model': { maxInputTokens: 922000 } },
    })
    await expect(service.extraModelsForAgent('codex')).resolves.toEqual({
      pick: 'gw-model',
      candidates: [{ id: 'gw-model', contextWindow: 128000 }],
      declaredWindows: { 'gw-model': 922000 },
    })
  })
})

describe('AcpModelCandidateService — working-directory layers', () => {
  const PROVIDER: AiProviderEntry = {
    id: 'gw',
    baseUrl: 'https://gw.example.com',
    apiKey: 'ak-1',
    defaultProtocol: 'anthropic-messages',
    protocolMap: {
      'anthropic-messages': ['claude-sonnet-5'],
      'openai-responses': ['gpt-gw'],
    },
  }

  function createService(options: {
    readonly claudeLayers?: {
      readonly user?: ClaudeSettings
      readonly project?: ClaudeSettings
      readonly local?: ClaudeSettings
    }
    readonly codexLayers?: {
      readonly user?: CodexSettings
      readonly project?: CodexSettings
      readonly local?: CodexSettings
    }
    readonly trusted?: boolean
  }): AcpModelCandidateService {
    const ai = {
      getProviders: vi.fn().mockResolvedValue([PROVIDER]),
      getModelKnowledge: vi.fn().mockResolvedValue({}),
      getUserModelKnowledge: vi.fn().mockResolvedValue({}),
    } as unknown as IAiModelService
    const claude = {
      read: vi.fn(async () => options.claudeLayers?.user ?? {}),
      readLayer: vi.fn(async (target: { scope: string }) => {
        if (target.scope === 'project') return options.claudeLayers?.project ?? {}
        if (target.scope === 'local') return options.claudeLayers?.local ?? {}
        return options.claudeLayers?.user ?? {}
      }),
      readAuthStatus: vi.fn(
        async (): Promise<ClaudeAuthStatus> => ({ loggedIn: false, expired: false }),
      ),
      resolveActiveAuth: vi.fn(async (): Promise<AgentActiveAuth> => ({ kind: 'subscription' })),
    } as unknown as IClaudeConfigService
    const codex = {
      read: vi.fn(async () => options.codexLayers?.user ?? {}),
      readLayer: vi.fn(async (target: { scope: string }) => {
        if (target.scope === 'project') return options.codexLayers?.project ?? {}
        if (target.scope === 'local') return options.codexLayers?.local ?? {}
        return options.codexLayers?.user ?? {}
      }),
      readAuthStatus: vi.fn(
        async (): Promise<CodexAuthStatus> => ({ active: 'none', hasApiKey: false }),
      ),
      resolveActiveAuth: vi.fn(async (): Promise<AgentActiveAuth> => ({ kind: 'subscription' })),
    } as unknown as ICodexConfigService
    const trust = {
      isWorkspaceTrusted: vi.fn(() => options.trusted ?? true),
    } as unknown as IWorkspaceTrustManagementService
    return new AcpModelCandidateService(ai, claude, codex, trust)
  }

  it('uses claude project/local layers for model pick and provider catalog', async () => {
    const service = createService({
      claudeLayers: {
        user: { model: 'user-model' },
        project: { model: 'project-model' },
        local: {
          model: 'claude-sonnet-5',
          env: {
            ANTHROPIC_AUTH_TOKEN: 'ak-1',
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
          },
        },
      },
    })
    await expect(service.extraModelsForAgent('claude-code', undefined, '/repo')).resolves.toEqual({
      pick: 'claude-sonnet-5',
      candidates: [{ id: 'claude-sonnet-5' }],
      declaredWindows: {},
    })
  })

  it('uses the trusted codex local provider and model', async () => {
    const service = createService({
      codexLayers: {
        local: {
          model: 'gpt-local',
          model_provider: 'gw',
          model_providers: {
            gw: {
              base_url: 'https://gw.example.com',
              experimental_bearer_token: 'ak-1',
            },
          },
        },
      },
      trusted: true,
    })
    await expect(service.extraModelsForAgent('codex', undefined, '/repo')).resolves.toEqual({
      pick: 'gpt-local',
      candidates: [{ id: 'gpt-local' }, { id: 'gpt-gw' }],
      declaredWindows: {},
    })
  })

  it('ignores the codex local layer when the workspace is untrusted', async () => {
    const service = createService({
      codexLayers: {
        local: {
          model: 'gpt-local',
          model_provider: 'gw',
          model_providers: {
            gw: {
              base_url: 'https://gw.example.com',
              experimental_bearer_token: 'ak-1',
            },
          },
        },
      },
      trusted: false,
    })
    await expect(service.extraModelsForAgent('codex', undefined, '/repo')).resolves.toEqual({
      pick: undefined,
      candidates: [],
      declaredWindows: {},
    })
  })

  it('ignores claude and codex project layers when the workspace is untrusted', async () => {
    const claude = createService({
      claudeLayers: {
        user: { model: 'user-model' },
        project: {
          model: 'project-model',
          env: {
            ANTHROPIC_AUTH_TOKEN: 'ak-1',
            ANTHROPIC_BASE_URL: 'https://gw.example.com',
          },
        },
      },
      trusted: false,
    })
    await expect(claude.extraModelsForAgent('claude-code', undefined, '/repo')).resolves.toEqual({
      pick: 'user-model',
      candidates: [{ id: 'user-model' }],
      declaredWindows: {},
    })

    const codex = createService({
      codexLayers: {
        user: { model: 'user-model' },
        project: {
          model: 'project-model',
          model_provider: 'gw',
          model_providers: {
            gw: {
              base_url: 'https://gw.example.com',
              experimental_bearer_token: 'ak-1',
            },
          },
        },
      },
      trusted: false,
    })
    await expect(codex.extraModelsForAgent('codex', undefined, '/repo')).resolves.toEqual({
      pick: 'user-model',
      candidates: [{ id: 'user-model' }],
      declaredWindows: {},
    })
  })
})
