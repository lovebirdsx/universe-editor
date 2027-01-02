/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpModelCandidateService — turns the editor's provider registry into the extra
 *  model candidates injected into an agent handshake (`_meta.extraModels`).
 *
 *  Each built-in agent authenticates with whatever its own config files say (per
 *  host: `resolveActiveAuth(authority)`), and speaks its own wire protocol. This
 *  service joins the two: resolve the provider actually in effect, read the models
 *  it declares under that protocol, and add the model currently configured in the
 *  agent's own file (`settings.json` / `config.toml`) so it stays selectable. See
 *  acpModelCandidates.ts for why the forks need this at all.
 *
 *  A model's context window is completed from the user's own `models` layer
 *  (`aiSettings.json`) when the provider declares none — the subscription path
 *  has no provider entry at all, and its "context window unknown" warning tells
 *  the user to declare exactly that value.
 *
 *  Everything is read for the session's host, not the window's: a remote session
 *  runs against the remote `settings.json` / `config.toml`, and offering it the
 *  local host's models would advertise a model its process cannot reach.
 *
 *  Reads are on-demand (a few cheap IPC calls per session handshake) rather than
 *  cached: the user can edit providers or switch credentials at any time, and a
 *  stale list would silently drop the model they just configured.
 *--------------------------------------------------------------------------------------------*/

import {
  IAiModelService,
  InstantiationType,
  IWorkspaceTrustManagementService,
  createDecorator,
  registerSingleton,
  resolveProviderEntries,
  type AiResolvedProvider,
  type AiWireProtocol,
} from '@universe-editor/platform'
import type { AgentActiveAuth } from '../../../shared/ai/agentActiveAuth.js'
import {
  resolveEffectiveClaude,
  resolveEffectiveCodex,
} from '../../../shared/ai/effectiveAgentConfig.js'
import { IClaudeConfigService } from '../../../shared/ipc/claudeConfigService.js'
import { ICodexConfigService } from '../../../shared/ipc/codexConfigService.js'
import {
  CLAUDE_AGENT_PROTOCOL,
  CODEX_AGENT_PROTOCOL,
  extraModelCandidatesForAgentSettings,
  userDeclaredWindows,
  type AcpModelCandidate,
} from './acpModelCandidates.js'

/**
 * What one agent's handshake needs: the candidates to advertise, plus the model
 * its own config file actually picks.
 *
 * The pick is returned separately rather than left implicit as `candidates[0]`
 * because the two are not the same thing when the config file names no model:
 * the pick is then absent while `candidates[0]` is merely the provider's first
 * declared model. Callers resolving "the model this session will run" must be
 * able to tell those apart — see `contextWindowFor`.
 */
export interface AcpAgentModelCandidates {
  /** Effective model id from the agent's own config file; undefined when unset. */
  readonly pick: string | undefined
  readonly candidates: readonly AcpModelCandidate[]
  /**
   * Context windows the user declared in `aiSettings.json` → `models`, keyed by
   * model id (empty when none is declared). Lets a caller resolve the window of
   * a model that is NOT among the candidates — a subscription session's model
   * has no provider to carry one, and a remembered model may no longer be the
   * config file's pick.
   */
  readonly declaredWindows?: Readonly<Record<string, number>>
}

export interface IAcpModelCandidateService {
  readonly _serviceBrand: undefined
  /**
   * Model candidates (id + known context window) to advertise for a session of
   * `agentId` running on `authority` (undefined = the local host), plus the
   * agent's own configured pick and the user's declared context windows. `cwd`
   * resolves the selected working directory's project/local layers; without it
   * only the user layer applies. No candidates for agents with no editor-side
   * credential model (user-defined agents), and none when the host runs on a
   * subscription or an external credential (the agent's own catalogue is
   * already correct there).
   */
  extraModelsForAgent(
    agentId: string,
    authority?: string,
    cwd?: string,
  ): Promise<AcpAgentModelCandidates>
}

export const IAcpModelCandidateService = createDecorator<IAcpModelCandidateService>(
  'acpModelCandidateService',
)

export class AcpModelCandidateService implements IAcpModelCandidateService {
  declare readonly _serviceBrand: undefined

  constructor(ai: IAiModelService, claude: IClaudeConfigService, codex: ICodexConfigService)
  constructor(
    ai: IAiModelService,
    claude: IClaudeConfigService,
    codex: ICodexConfigService,
    workspaceTrust: IWorkspaceTrustManagementService,
  )
  constructor(
    @IAiModelService private readonly _ai: IAiModelService,
    @IClaudeConfigService private readonly _claude: IClaudeConfigService,
    @ICodexConfigService private readonly _codex: ICodexConfigService,
    @IWorkspaceTrustManagementService
    private readonly _workspaceTrust?: IWorkspaceTrustManagementService,
  ) {}

  async extraModelsForAgent(
    agentId: string,
    authority?: string,
    cwd?: string,
  ): Promise<AcpAgentModelCandidates> {
    const workspaceTrusted = this._workspaceTrust?.isWorkspaceTrusted() ?? true
    if (agentId === 'claude-code') {
      if (cwd !== undefined && workspaceTrusted) {
        const providers = await this._providers()
        const { activeAuth, settings } = await resolveEffectiveClaude(
          this._claude,
          providers,
          cwd,
          authority,
        )
        return this._resolve(activeAuth, CLAUDE_AGENT_PROTOCOL, settings.model, providers)
      }
      const [activeAuth, settings] = await Promise.all([
        this._claude.resolveActiveAuth(authority),
        this._claude.read(authority),
      ])
      // The pick is whatever settings.json says — the same value the fork reads.
      return this._resolve(activeAuth, CLAUDE_AGENT_PROTOCOL, settings.model)
    }
    if (agentId === 'codex') {
      if (cwd !== undefined && workspaceTrusted) {
        const providers = await this._providers()
        const { activeAuth, settings } = await resolveEffectiveCodex(
          this._codex,
          providers,
          cwd,
          authority,
          true,
        )
        const model = settings['model']
        return this._resolve(
          activeAuth,
          CODEX_AGENT_PROTOCOL,
          typeof model === 'string' ? model : undefined,
          providers,
        )
      }
      const [activeAuth, settings] = await Promise.all([
        this._codex.resolveActiveAuth(authority),
        this._codex.read(authority),
      ])
      const model = settings['model']
      return this._resolve(
        activeAuth,
        CODEX_AGENT_PROTOCOL,
        typeof model === 'string' ? model : undefined,
      )
    }
    return { pick: undefined, candidates: [] }
  }

  private async _resolve(
    activeAuth: AgentActiveAuth,
    protocol: AiWireProtocol,
    pick: string | undefined,
    providers?: readonly AiResolvedProvider[],
  ): Promise<AcpAgentModelCandidates> {
    const [provider, userKnowledge] = await Promise.all([
      this._findProvider(activeAuth, providers),
      this._ai.getUserModelKnowledge(),
    ])
    // The provider declaration is the only window source a handshake can
    // advertise, so the user's `models` layer rides along for the caller's own
    // resolution (the subscription path has no provider at all).
    return {
      pick,
      candidates: extraModelCandidatesForAgentSettings(pick, provider, protocol),
      declaredWindows: userDeclaredWindows(userKnowledge),
    }
  }

  private async _providers(): Promise<readonly AiResolvedProvider[]> {
    const [entries, knowledge] = await Promise.all([
      this._ai.getProviders(),
      this._ai.getModelKnowledge(),
    ])
    return resolveProviderEntries(entries, knowledge).providers
  }

  /** The resolved provider in effect on that host, or undefined for a
   *  subscription / an external credential / an id that no longer exists. */
  private async _findProvider(
    activeAuth: AgentActiveAuth,
    providers?: readonly AiResolvedProvider[],
  ): Promise<AiResolvedProvider | undefined> {
    const providerId = activeAuth.kind === 'provider' ? activeAuth.providerId : undefined
    if (providerId === undefined) return undefined
    const resolved = providers ?? (await this._providers())
    return resolved.find((p) => p.id === providerId)
  }
}

registerSingleton(IAcpModelCandidateService, AcpModelCandidateService, InstantiationType.Delayed)
