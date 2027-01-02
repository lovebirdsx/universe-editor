/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Test stub for ICodexConfigService — an in-memory config store per host and
 *  scoped layer, enough to drive the session handshake's local-layer injection.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type {
  AgentConfigTarget,
  CodexAuthStatus,
  CodexCredentialIntent,
  CodexSettings,
  CodexSettingsPatch,
} from '@universe-editor/node-services'
import type { AgentActiveAuth } from '../../../../../shared/ai/agentActiveAuth.js'
import type { ICodexConfigService } from '../../../../../shared/ipc/codexConfigService.js'

export interface StubCodexConfigService extends ICodexConfigService {
  /** Replace one scoped layer's content (pass any runtime value to exercise validation). */
  setLayer(target: AgentConfigTarget, settings: unknown, authority?: string): void
  /** Recorded `readLayer` calls, in order. */
  readonly layerReads: Array<{ target: AgentConfigTarget; authority: string | undefined }>
  /** Reject every `readLayer` — exercises the fail-open path. */
  failReads: boolean
}

function layerKey(target: AgentConfigTarget, authority?: string): string {
  const cwd = target.scope === 'user' ? '' : target.cwd
  return `${authority ?? ''}\0${target.scope}\0${cwd}`
}

export function stubCodexConfigService(initial: CodexSettings = {}): StubCodexConfigService {
  const authEmitter = new Emitter<void>()
  const mcpEmitter = new Emitter<void>()
  const layers = new Map<string, unknown>()
  const self: StubCodexConfigService = {
    _serviceBrand: undefined,
    failReads: false,
    layerReads: [],
    onDidChangeAuth: authEmitter.event,
    onDidChangeMcpConfig: mcpEmitter.event,
    async read(authority?: string): Promise<CodexSettings> {
      if (self.failReads) throw new Error('stub codex config read failure')
      return structuredClone(
        (layers.get(layerKey({ scope: 'user' }, authority)) ?? initial) as CodexSettings,
      )
    },
    async patch(_patch: CodexSettingsPatch, _authority?: string): Promise<void> {},
    async applyCredential(
      _intent: CodexCredentialIntent,
      _authority?: string,
    ): Promise<CodexAuthStatus> {
      return { active: 'none', hasApiKey: false }
    },
    configPath: async (authority?: string) =>
      authority === undefined
        ? '/home/testuser/.codex/config.toml'
        : `/home/testuser/.codex/config.toml@${authority}`,
    async readLayer(target: AgentConfigTarget, authority?: string): Promise<CodexSettings> {
      self.layerReads.push({ target: structuredClone(target), authority })
      if (self.failReads) throw new Error('stub codex local layer read failure')
      return structuredClone((layers.get(layerKey(target, authority)) ?? {}) as CodexSettings)
    },
    async patchLayer(
      _patch: CodexSettingsPatch,
      _target: AgentConfigTarget,
      _authority?: string,
    ): Promise<void> {},
    async configPathLayer(target: AgentConfigTarget, _authority?: string): Promise<string> {
      const cwd = target.scope === 'user' ? '/home/testuser' : target.cwd
      return target.scope === 'local'
        ? `${cwd}/.codex/config.local.toml`
        : `${cwd}/.codex/config.toml`
    },
    async readAuthStatus(_authority?: string): Promise<CodexAuthStatus> {
      return { active: 'none', hasApiKey: false }
    },
    async resolveActiveAuth(_authority?: string): Promise<AgentActiveAuth> {
      return { kind: 'subscription' }
    },
    checkGatewayConnectivity: async () => true,
    readUserMcpServers: async () => ({}),
    readProjectMcpServers: async () => ({}),
    setLayer(target: AgentConfigTarget, settings: unknown, authority?: string): void {
      layers.set(layerKey(target, authority), structuredClone(settings))
    },
  }
  return self
}
