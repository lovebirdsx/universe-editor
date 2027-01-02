/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Effective per-directory agent config/auth helpers. Layer files are merged
 *  with the same rules as the settings UI so session consumers agree with what
 *  the authentication panel shows.
 *--------------------------------------------------------------------------------------------*/

import type { AiResolvedProvider } from '@universe-editor/platform'
import {
  resolveClaudeActiveAuth,
  resolveCodexActiveAuth,
  type AgentActiveAuth,
} from './agentActiveAuth.js'
import { mergeClaudeLayers, mergeCodexLayers } from './agentConfigLayers.js'
import type {
  AgentConfigTarget,
  ClaudeAuthStatus,
  ClaudeSettings,
} from '../ipc/claudeConfigService.js'
import type { CodexAuthStatus, CodexSettings } from '../ipc/codexConfigService.js'

export interface ClaudeLayerSource {
  read(authority?: string): Promise<ClaudeSettings>
  readLayer(target: AgentConfigTarget, authority?: string): Promise<ClaudeSettings>
  readAuthStatus(authority?: string): Promise<ClaudeAuthStatus>
}

export interface CodexLayerSource {
  read(authority?: string): Promise<CodexSettings>
  readLayer(target: AgentConfigTarget, authority?: string): Promise<CodexSettings>
  readAuthStatus(authority?: string): Promise<CodexAuthStatus>
}

export async function readEffectiveClaudeSettings(
  source: ClaudeLayerSource,
  cwd: string | undefined,
  authority?: string,
): Promise<ClaudeSettings> {
  if (cwd === undefined) return source.read(authority)
  const [user, project, local] = await Promise.all([
    source.read(authority),
    source.readLayer({ scope: 'project', cwd }, authority),
    source.readLayer({ scope: 'local', cwd }, authority),
  ])
  return mergeClaudeLayers({ user, project, local }).settings
}

export async function readEffectiveCodexSettings(
  source: CodexLayerSource,
  cwd: string | undefined,
  authority?: string,
  includeLocal = true,
): Promise<CodexSettings> {
  if (cwd === undefined) return source.read(authority)
  const [user, project, local] = await Promise.all([
    source.read(authority),
    source.readLayer({ scope: 'project', cwd }, authority),
    includeLocal ? source.readLayer({ scope: 'local', cwd }, authority) : Promise.resolve({}),
  ])
  return mergeCodexLayers({ user, project, local }).settings
}

export async function resolveEffectiveClaude(
  source: ClaudeLayerSource,
  providers: readonly AiResolvedProvider[],
  cwd: string,
  authority?: string,
): Promise<{ settings: ClaudeSettings; activeAuth: AgentActiveAuth }> {
  const [settings, authStatus] = await Promise.all([
    readEffectiveClaudeSettings(source, cwd, authority),
    source.readAuthStatus(authority),
  ])
  return { settings, activeAuth: resolveClaudeActiveAuth(settings, authStatus, providers) }
}

export async function resolveEffectiveCodex(
  source: CodexLayerSource,
  providers: readonly AiResolvedProvider[],
  cwd: string,
  authority?: string,
  includeLocal = true,
): Promise<{ settings: CodexSettings; activeAuth: AgentActiveAuth }> {
  const [settings, authStatus] = await Promise.all([
    readEffectiveCodexSettings(source, cwd, authority, includeLocal),
    source.readAuthStatus(authority),
  ])
  return { settings, activeAuth: resolveCodexActiveAuth(settings, authStatus, providers) }
}
