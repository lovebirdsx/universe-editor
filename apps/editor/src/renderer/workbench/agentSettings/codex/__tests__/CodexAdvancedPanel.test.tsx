/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  CodexAdvancedPanel tests — the shared project layer blocks credential-looking
 *  keys, while user/local layers and non-sensitive custom keys stay editable.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AgentConfigScope } from '../../../../../shared/ipc/claudeConfigService.js'
import type {
  CodexAuthStatus,
  CodexSettings,
} from '../../../../../shared/ipc/codexConfigService.js'
import { CodexAdvancedPanel } from '../CodexAdvancedPanel.js'
import type { UseCodexConfig } from '../useCodexConfig.js'

afterEach(() => cleanup())

function makeConfig(
  scope: AgentConfigScope,
  settings: CodexSettings,
): { config: UseCodexConfig; patch: ReturnType<typeof vi.fn> } {
  const patch = vi.fn(async () => {})
  const config: UseCodexConfig = {
    settings,
    loaded: true,
    configPath: '/repo/.codex/config.toml',
    authority: undefined,
    scope,
    layerSettings: { user: {}, project: {}, local: {}, [scope]: settings },
    effectiveSettings: settings,
    inheritedSettings: {},
    effectiveSourceOf: () => undefined,
    inheritedSourceOf: () => undefined,
    authStatus: { active: 'none', hasApiKey: false },
    activeAuth: { kind: 'none' },
    patch,
    reload: vi.fn(async () => {}),
    reloadAuthStatus: vi.fn(
      async (): Promise<CodexAuthStatus> => ({ active: 'none', hasApiKey: false }),
    ),
    applyAuthentication: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
  }
  return { config, patch }
}

describe('CodexAdvancedPanel credential guard', () => {
  it('rejects credential-looking custom keys on the project layer with a visible error', () => {
    const { config, patch } = makeConfig('project', {})
    render(<CodexAdvancedPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'api_key' } })
    fireEvent.change(screen.getByPlaceholderText('value'), {
      target: { value: 'secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    expect(patch).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('Credential keys')
    expect((screen.getByPlaceholderText('key') as HTMLInputElement).value).toBe('api_key')
  })

  it('allows credential-looking custom keys on the local layer', () => {
    const { config, patch } = makeConfig('local', {})
    render(<CodexAdvancedPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'api_key' } })
    fireEvent.change(screen.getByPlaceholderText('value'), {
      target: { value: 'local-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    expect(patch).toHaveBeenCalledWith({ api_key: 'local-secret' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('still allows non-sensitive custom keys on project layers', () => {
    const { config, patch } = makeConfig('project', {})
    render(<CodexAdvancedPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'custom_flag' } })
    fireEvent.change(screen.getByPlaceholderText('value'), { target: { value: 'on' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    expect(patch).toHaveBeenCalledWith({ custom_flag: 'on' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps credential naming allowed on the user layer', () => {
    const { config, patch } = makeConfig('user', {})
    render(<CodexAdvancedPanel config={config} />)

    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'api_key' } })
    fireEvent.change(screen.getByPlaceholderText('value'), {
      target: { value: 'user-secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))

    expect(patch).toHaveBeenCalledWith({ api_key: 'user-secret' })
  })

  it('locks editing an existing credential value on project layers but still allows removal', () => {
    const { config, patch } = makeConfig('project', { api_key: 'leaked' })
    render(<CodexAdvancedPanel config={config} />)

    const keyInput = screen.getByDisplayValue('api_key') as HTMLInputElement
    const valueInput = screen.getByDisplayValue('leaked') as HTMLInputElement
    expect(keyInput.disabled).toBe(true)
    expect(valueInput.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Remove api_key' }))
    expect(patch).toHaveBeenCalledWith({ api_key: null })
  })
})
