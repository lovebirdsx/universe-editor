/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Test stub for IClaudeConfigService — an in-memory `settings.json` per host that
 *  accepts `patch()` like the real store, so the auth-env handshake snapshot can
 *  be driven through the same write path the authentication panel uses.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '@universe-editor/platform'
import type {
  AgentConfigTarget,
  ClaudeAuthStatus,
  ClaudeSettings,
  ClaudeSettingsPatch,
} from '@universe-editor/node-services'
import type { AgentActiveAuth } from '../../../../../shared/ai/agentActiveAuth.js'
import type { IClaudeConfigService } from '../../../../../shared/ipc/claudeConfigService.js'

export interface StubClaudeConfigService extends IClaudeConfigService {
  /** Replace the whole on-disk settings and notify like the store's watcher would. */
  setSettings(settings: ClaudeSettings, authority?: string): void
  /** Replace one project/local layer's file contents. */
  setLayer(target: AgentConfigTarget, settings: ClaudeSettings, authority?: string): void
  /** Merge like `patch()` but notify even when nothing changed. */
  patch: (patch: ClaudeSettingsPatch, authority?: string) => Promise<void>
  /** Reject every read — exercises the fail-open path. */
  failReads: boolean
  /** Reject only layer reads — exercises the user-only fallback path. */
  failLayerReads: boolean
}

function layerKey(target: AgentConfigTarget, authority?: string): string {
  const cwd = target.scope === 'user' ? '' : target.cwd
  return `${authority ?? ''}\0${target.scope}\0${cwd}`
}

function applyPatch(current: ClaudeSettings, patch: ClaudeSettingsPatch): ClaudeSettings {
  const env = { ...current.env }
  for (const [name, value] of Object.entries(patch.env ?? {})) {
    if (value === null) delete env[name]
    else env[name] = value
  }
  return { ...current, ...patch, env }
}

export function stubClaudeConfigService(initial: ClaudeSettings = {}): StubClaudeConfigService {
  const emitter = new Emitter<void>()
  const mcpEmitter = new Emitter<void>()
  const byHost = new Map<string, ClaudeSettings>([['', structuredClone(initial)]])
  const layers = new Map<string, ClaudeSettings>()
  const self: StubClaudeConfigService = {
    _serviceBrand: undefined,
    failReads: false,
    failLayerReads: false,
    onDidChangeConfig: emitter.event,
    onDidChangeMcpConfig: mcpEmitter.event,
    async read(authority?: string): Promise<ClaudeSettings> {
      if (self.failReads) throw new Error('stub claude config read failure')
      return structuredClone(byHost.get(authority ?? '') ?? {})
    },
    async patch(patch: ClaudeSettingsPatch, authority?: string): Promise<void> {
      const key = authority ?? ''
      const current = structuredClone(byHost.get(key) ?? {})
      byHost.set(key, applyPatch(current, patch))
      emitter.fire()
    },
    configPath: async (authority?: string) =>
      authority === undefined
        ? '/home/testuser/.claude/settings.json'
        : `/home/testuser/.claude/settings.json@${authority}`,
    async readLayer(target: AgentConfigTarget, authority?: string): Promise<ClaudeSettings> {
      if (target.scope === 'user') return self.read(authority)
      if (self.failReads || self.failLayerReads) throw new Error('stub claude config read failure')
      return structuredClone(layers.get(layerKey(target, authority)) ?? {})
    },
    async patchLayer(
      patch: ClaudeSettingsPatch,
      target: AgentConfigTarget,
      authority?: string,
    ): Promise<void> {
      if (target.scope === 'user') return self.patch(patch, authority)
      const key = layerKey(target, authority)
      layers.set(key, applyPatch(structuredClone(layers.get(key) ?? {}), patch))
      emitter.fire()
    },
    async configPathLayer(target: AgentConfigTarget, authority?: string): Promise<string> {
      if (target.scope === 'user') return self.configPath(authority)
      const file = target.scope === 'local' ? 'settings.local.json' : 'settings.json'
      const suffix = authority === undefined ? '' : `@${authority}`
      return `${target.cwd}/.claude/${file}${suffix}`
    },
    readAuthStatus: async (): Promise<ClaudeAuthStatus> => ({ loggedIn: false, expired: false }),
    async resolveActiveAuth(authority?: string): Promise<AgentActiveAuth> {
      const env = byHost.get(authority ?? '')?.env ?? {}
      const routed = env['ANTHROPIC_AUTH_TOKEN'] !== undefined && Boolean(env['ANTHROPIC_BASE_URL'])
      return routed || env['ANTHROPIC_API_KEY'] ? { kind: 'provider' } : { kind: 'subscription' }
    },
    checkGatewayConnectivity: async () => true,
    readMcpServers: async () => ({}),
    setSettings(settings: ClaudeSettings, authority?: string): void {
      byHost.set(authority ?? '', structuredClone(settings))
      emitter.fire()
    },
    setLayer(target: AgentConfigTarget, settings: ClaudeSettings, authority?: string): void {
      layers.set(layerKey(target, authority), structuredClone(settings))
      emitter.fire()
    },
  }
  return self
}
