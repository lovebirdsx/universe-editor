/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors.
 *  AdvancedEnvPanel tests — the free env editor hides the auth-owned keys and
 *  CLAUDE_CODE_SUBAGENT_MODEL / _FORCE (owned by the Authentication panel's
 *  sub-agent pick),
 *  while legacy keys without a visual owner (e.g. ANTHROPIC_SMALL_FAST_MODEL) stay
 *  hand-editable.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AdvancedEnvPanel } from '../AdvancedEnvPanel.js'
import type { UseClaudeConfig } from '../useClaudeConfig.js'

afterEach(() => cleanup())

function makeConfig(env: Record<string, string>): UseClaudeConfig {
  const settings = { env }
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
    authStatus: { loggedIn: false, expired: false },
    activeAuth: { kind: 'none' },
    subagentModelEnv: env['CLAUDE_CODE_SUBAGENT_MODEL'],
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

describe('AdvancedEnvPanel custom env editor', () => {
  it('shows ANTHROPIC_SMALL_FAST_MODEL but hides the sub-agent model pair', () => {
    render(
      <AdvancedEnvPanel
        config={makeConfig({
          ANTHROPIC_SMALL_FAST_MODEL: 'sonnet',
          CLAUDE_CODE_SUBAGENT_MODEL: 'opus',
          CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
        })}
      />,
    )

    expect(screen.getByDisplayValue('ANTHROPIC_SMALL_FAST_MODEL')).toBeTruthy()
    expect(screen.queryByDisplayValue('CLAUDE_CODE_SUBAGENT_MODEL')).toBeNull()
    expect(screen.queryByDisplayValue('CLAUDE_CODE_SUBAGENT_MODEL_FORCE')).toBeNull()
  })

  it('rejects adding an auth env key with a visible error', () => {
    const config = makeConfig({})
    render(<AdvancedEnvPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('KEY'), {
      target: { value: 'ANTHROPIC_API_KEY' },
    })
    fireEvent.change(screen.getByPlaceholderText('value'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }))

    expect(config.patch).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('Authentication keys')
    expect((screen.getByPlaceholderText('KEY') as HTMLInputElement).value).toBe('ANTHROPIC_API_KEY')
  })

  it('still adds and edits non-auth custom env keys', () => {
    const config = makeConfig({ FOO: 'bar' })
    render(<AdvancedEnvPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('KEY'), { target: { value: 'BAZ' } })
    fireEvent.change(screen.getByPlaceholderText('value'), { target: { value: 'qux' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }))
    expect(config.patch).toHaveBeenCalledWith({ env: { BAZ: 'qux' } })

    const valueInputs = screen.getAllByDisplayValue('bar')
    fireEvent.change(valueInputs[0]!, { target: { value: 'updated' } })
    fireEvent.blur(valueInputs[0]!)
    expect(config.patch).toHaveBeenCalledWith({ env: { FOO: 'updated' } })
  })
})
