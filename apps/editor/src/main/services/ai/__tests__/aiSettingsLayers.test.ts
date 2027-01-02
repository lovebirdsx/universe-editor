/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure layer-helper tests: context validation/normalization and local-layer key
 *  identity across path spellings, Windows case folding and remote authorities.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  localAiSettingsKey,
  normalizeWorkspaceContext,
  parseAiLayerRoot,
  resolveEffectiveModelSettings,
  workspaceContextIdentity,
} from '../aiSettingsLayers.js'

describe('normalizeWorkspaceContext', () => {
  it('rejects empty, NUL, relative and parent-segment paths', () => {
    expect(normalizeWorkspaceContext(undefined)).toBeUndefined()
    expect(normalizeWorkspaceContext({ cwd: '' })).toBeUndefined()
    expect(normalizeWorkspaceContext({ cwd: '/work/\0x' })).toBeUndefined()
    expect(normalizeWorkspaceContext({ cwd: 'relative/path' })).toBeUndefined()
    expect(normalizeWorkspaceContext({ cwd: '/work/../etc' })).toBeUndefined()
  })

  it('normalizes trailing slashes and dot segments for local contexts', () => {
    expect(normalizeWorkspaceContext({ cwd: '/work/./project/' })).toEqual({
      cwd: '/work/project',
    })
  })

  it('requires POSIX-absolute paths for remote contexts and normalizes the authority', () => {
    expect(normalizeWorkspaceContext({ cwd: 'C:\\repo', authority: 'wsl+Ubuntu' })).toBeUndefined()
    expect(normalizeWorkspaceContext({ cwd: '/srv/./repo/', authority: 'wsl+Ubuntu' })).toEqual({
      cwd: '/srv/repo',
      authority: 'wsl+ubuntu',
    })
  })
})

describe('parseAiLayerRoot', () => {
  it('drops blank active models and unsafe model settings, keeping nested JSON values', () => {
    const parsed = parseAiLayerRoot({
      activeModels: { chat: '  ', commit: 'fake/ollama/m' },
      modelSettings: {
        ...JSON.parse(`{
          "fake/ollama/m": {
            "maxTokens": 100,
            "temperature": "hot",
            "thinking": { "type": "disabled" },
            "list": [1, 2],
            "__proto__": { "polluted": true }
          },
          "fake/ollama/invalid": { "nan": 1e999 },
          "": { "maxTokens": 1 },
          "fake/ollama/empty": {}
        }`),
      },
    })
    expect(parsed.activeModels).toEqual({ commit: 'fake/ollama/m' })
    expect(parsed.modelSettings).toEqual({
      'fake/ollama/m': {
        maxTokens: 100,
        temperature: 'hot',
        thinking: { type: 'disabled' },
        list: [1, 2],
      },
    })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('does not merge unsafe entries from unparsed layer data', () => {
    const global = parseAiLayerRoot({
      modelSettings: { 'fake/ollama/m': { maxTokens: 100, temperature: 0.2 } },
    })
    const workspace = parseAiLayerRoot({
      modelSettings: { 'fake/ollama/m': { temperature: 0.4 } },
    })
    expect(
      resolveEffectiveModelSettings(global, workspace, { activeModels: {}, modelSettings: {} }),
    ).toEqual({
      'fake/ollama/m': { maxTokens: 100, temperature: 0.4 },
    })
  })
})

describe('localAiSettingsKey', () => {
  it('maps different spellings of the same directory to the same key', () => {
    expect(localAiSettingsKey({ cwd: '/work/project' })).toBe(
      localAiSettingsKey({ cwd: '/work/project/' }),
    )
    expect(localAiSettingsKey({ cwd: '/work/project' })).toBe(
      localAiSettingsKey({ cwd: '/work/./project' }),
    )
  })

  it('keys different directories apart', () => {
    expect(localAiSettingsKey({ cwd: '/work/a' })).not.toBe(localAiSettingsKey({ cwd: '/work/b' }))
  })

  it('normalizes remote authority casing into the same key', () => {
    expect(localAiSettingsKey({ cwd: '/srv/repo', authority: 'wsl+Ubuntu' })).toBe(
      localAiSettingsKey({ cwd: '/srv/repo/', authority: 'wsl+ubuntu' }),
    )
    expect(localAiSettingsKey({ cwd: '/srv/repo', authority: 'wsl+Ubuntu' })).not.toBe(
      localAiSettingsKey({ cwd: '/srv/repo' }),
    )
  })

  it('folds Windows path casing through the platform-aware path key', () => {
    expect(workspaceContextIdentity({ cwd: 'C:\\Work\\Project\\' }, 'win32').cwdKey).toBe(
      workspaceContextIdentity({ cwd: 'c:/work/project' }, 'win32').cwdKey,
    )
  })
})
