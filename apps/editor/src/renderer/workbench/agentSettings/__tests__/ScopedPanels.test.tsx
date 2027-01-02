/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Scoped panel wiring tests — scoped panels render the shared scope bar and
 *  inherited/effective hints, while auth-owned env keys stay hidden.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type {
  AgentConfigScope,
  ClaudeSettings,
} from '../../../../shared/ipc/claudeConfigService.js'
import type { CodexAuthStatus, CodexSettings } from '../../../../shared/ipc/codexConfigService.js'
import type { AgentConfigScopeState } from '../AgentConfigScopeBar.js'
import { ModelThinkingPanel } from '../claude/ModelThinkingPanel.js'
import { AdvancedEnvPanel } from '../claude/AdvancedEnvPanel.js'
import type { UseClaudeConfig } from '../claude/useClaudeConfig.js'
import { CodexModelPanel } from '../codex/CodexModelPanel.js'
import type { UseCodexConfig } from '../codex/useCodexConfig.js'

afterEach(() => cleanup())

const SCOPE_STATE: AgentConfigScopeState = {
  scope: 'project',
  cwd: '/repo',
  authority: undefined,
  scopes: [{ cwd: '/repo', source: 'workspace', label: 'Workspace' }],
  workspaceAvailable: true,
  setScope: vi.fn(),
  setTarget: vi.fn(),
}

function makeClaudeConfig(
  settings: ClaudeSettings,
  effectiveSettings: ClaudeSettings,
  inheritedSettings: ClaudeSettings,
  source: AgentConfigScope = 'user',
): UseClaudeConfig {
  return {
    settings,
    loaded: true,
    configPath: '/repo/.claude/settings.json',
    authority: undefined,
    scope: 'project',
    layerSettings: { user: inheritedSettings, project: settings, local: {} },
    effectiveSettings,
    inheritedSettings,
    effectiveSourceOf: vi.fn(() => source),
    inheritedSourceOf: vi.fn(() => source),
    authStatus: { loggedIn: false, expired: false },
    activeAuth: { kind: 'none' },
    subagentModelEnv: undefined,
    patch: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    reloadAuthStatus: vi.fn(async () => ({ loggedIn: false, expired: false })),
    applyAuthentication: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setModelOneM: vi.fn(async () => {}),
    setSubagentModel: vi.fn(async () => {}),
    setSubagentModelOneM: vi.fn(async () => {}),
  }
}

function makeCodexConfig(
  settings: CodexSettings,
  effectiveSettings: CodexSettings,
  inheritedSettings: CodexSettings,
  source: AgentConfigScope = 'user',
): UseCodexConfig {
  return {
    settings,
    loaded: true,
    configPath: '/repo/.codex/config.toml',
    authority: undefined,
    scope: 'project',
    layerSettings: { user: inheritedSettings, project: settings, local: {} },
    effectiveSettings,
    inheritedSettings,
    effectiveSourceOf: vi.fn(() => source),
    inheritedSourceOf: vi.fn(() => source),
    authStatus: { active: 'none', hasApiKey: false },
    activeAuth: { kind: 'none' },
    patch: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    reloadAuthStatus: vi.fn(
      async (): Promise<CodexAuthStatus> => ({ active: 'none', hasApiKey: false }),
    ),
    applyAuthentication: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
  }
}

describe('scoped agent settings panels', () => {
  it('ModelThinkingPanel renders the scope bar and the inherited model hint', () => {
    const config = makeClaudeConfig({}, { model: 'user-model' }, { model: 'user-model' })
    render(<ModelThinkingPanel config={config} scope={SCOPE_STATE} />)

    expect(screen.getByTestId('agent-config-scope-bar')).toBeTruthy()
    expect(screen.getByText('Inherited: user-model (User)')).toBeTruthy()
  })

  it('AdvancedEnvPanel keeps auth env keys hidden on a project layer', () => {
    const settings = { env: { FOO: 'bar', ANTHROPIC_API_KEY: 'secret' } }
    const config = makeClaudeConfig(settings, settings, {})
    render(<AdvancedEnvPanel config={config} scope={SCOPE_STATE} />)

    expect(screen.getByTestId('agent-config-scope-bar')).toBeTruthy()
    expect(screen.getByDisplayValue('FOO')).toBeTruthy()
    expect(screen.queryByDisplayValue('ANTHROPIC_API_KEY')).toBeNull()
  })

  it('CodexModelPanel renders the scope bar and inherited model hint', () => {
    const config = makeCodexConfig({}, { model: 'user-model' }, { model: 'user-model' })
    render(<CodexModelPanel config={config} scope={SCOPE_STATE} />)

    expect(screen.getByTestId('agent-config-scope-bar')).toBeTruthy()
    expect(screen.getByText('Inherited: user-model (User)')).toBeTruthy()
  })
})
