/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for the stateless project/local agent-config file helpers.
 *--------------------------------------------------------------------------------------------*/

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { mkTempDir } from '@universe-editor/temp-root'
import {
  CLAUDE_CREDENTIAL_ENV_KEYS,
  CODEX_LOCAL_CONFIG_HEADER,
  claudeLayerPath,
  claudeLocalSettingsPath,
  claudeProjectSettingsPath,
  codexLayerPath,
  codexLocalConfigPath,
  codexProjectConfigPath,
  patchClaudeLayerFile,
  patchClaudeSettingsFile,
  patchCodexConfigFile,
  patchCodexLayerFile,
  readClaudeLayerFile,
  readClaudeSettingsFile,
  readCodexConfigFile,
  readCodexLayerFile,
  validateLayerCwd,
  writeClaudeSettingsFile,
  writeCodexConfigFile,
} from '../scopedConfigStore.js'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  )
})

function makeCwd(): string {
  const dir = mkTempDir('ue-scoped-config-')
  tempRoots.push(dir)
  return dir
}

describe('scoped agent config paths', () => {
  it('derives Claude and Codex project/local paths from cwd', () => {
    const cwd = '/workspace/app'
    expect(claudeProjectSettingsPath(cwd)).toBe(join(cwd, '.claude', 'settings.json'))
    expect(claudeLocalSettingsPath(cwd)).toBe(join(cwd, '.claude', 'settings.local.json'))
    expect(codexProjectConfigPath(cwd)).toBe(join(cwd, '.codex', 'config.toml'))
    expect(codexLocalConfigPath(cwd)).toBe(join(cwd, '.codex', 'config.local.toml'))
    expect(claudeLayerPath({ scope: 'project', cwd })).toBe(claudeProjectSettingsPath(cwd))
    expect(claudeLayerPath({ scope: 'local', cwd })).toBe(claudeLocalSettingsPath(cwd))
    expect(codexLayerPath({ scope: 'project', cwd })).toBe(codexProjectConfigPath(cwd))
    expect(codexLayerPath({ scope: 'local', cwd })).toBe(codexLocalConfigPath(cwd))
  })
})

describe('Claude scoped settings files', () => {
  it('reads a missing or malformed file as empty', async () => {
    const cwd = makeCwd()
    expect(await readClaudeSettingsFile(claudeProjectSettingsPath(cwd))).toEqual({})
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await writeFile(claudeProjectSettingsPath(cwd), '{not json', 'utf8')
    expect(await readClaudeSettingsFile(claudeProjectSettingsPath(cwd))).toEqual({})
  })

  it('patches a project file while preserving unmanaged keys and merging env', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    await writeClaudeSettingsFile(path, {
      model: 'sonnet',
      env: { FOO: '1', KEEP: 'yes' },
      customKey: { nested: true },
    })
    await patchClaudeSettingsFile(path, { model: 'opus', env: { FOO: null, BAR: '2' } })
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    expect(raw['model']).toBe('opus')
    expect(raw['env']).toEqual({ KEEP: 'yes', BAR: '2' })
    expect(raw['customKey']).toEqual({ nested: true })
  })

  it('writes the local file independently of the project file', async () => {
    const cwd = makeCwd()
    await patchClaudeSettingsFile(claudeProjectSettingsPath(cwd), { model: 'project-model' })
    await patchClaudeSettingsFile(claudeLocalSettingsPath(cwd), { model: 'local-model' })
    expect(await readClaudeSettingsFile(claudeProjectSettingsPath(cwd))).toEqual({
      model: 'project-model',
    })
    expect(await readClaudeSettingsFile(claudeLocalSettingsPath(cwd))).toEqual({
      model: 'local-model',
    })
  })
})

describe('Codex scoped config files', () => {
  it('reads a missing or malformed TOML file as empty', async () => {
    const cwd = makeCwd()
    expect(await readCodexConfigFile(codexProjectConfigPath(cwd))).toEqual({})
    await mkdir(join(cwd, '.codex'), { recursive: true })
    await writeFile(codexProjectConfigPath(cwd), 'not = [valid', 'utf8')
    expect(await readCodexConfigFile(codexProjectConfigPath(cwd))).toEqual({})
  })

  it('patches a project config.toml preserving unknown tables and deleting null keys', async () => {
    const cwd = makeCwd()
    const path = codexProjectConfigPath(cwd)
    await writeCodexConfigFile(path, {
      model: 'gpt-5',
      sandbox_mode: 'workspace-write',
      custom_table: { keep: true },
    })
    await patchCodexConfigFile(path, { model: 'gpt-5-codex', sandbox_mode: null })
    const raw = await readCodexConfigFile(path)
    expect(raw['model']).toBe('gpt-5-codex')
    expect(raw['sandbox_mode']).toBeUndefined()
    expect(raw['custom_table']).toEqual({ keep: true })
  })

  it('writes the editor-only header comment into config.local.toml and keeps it single', async () => {
    const cwd = makeCwd()
    const path = codexLocalConfigPath(cwd)
    const target = { scope: 'local' as const, cwd }
    await patchCodexLayerFile(target, { model: 'local-model' })
    let text = await readFile(path, 'utf8')
    expect(text.startsWith(CODEX_LOCAL_CONFIG_HEADER)).toBe(true)
    expect(text.split(CODEX_LOCAL_CONFIG_HEADER).length - 1).toBe(1)
    expect(await readCodexLayerFile(target)).toEqual({ model: 'local-model' })

    await patchCodexLayerFile(target, { model: 'second-model' })
    text = await readFile(path, 'utf8')
    expect(text.split(CODEX_LOCAL_CONFIG_HEADER).length - 1).toBe(1)
    expect(await readCodexLayerFile(target)).toEqual({ model: 'second-model' })
  })
})

describe('Claude layer credential env filtering', () => {
  it('strips credential env keys from project writes while the local layer keeps them', async () => {
    const cwd = makeCwd()
    const patch = {
      model: 'opus',
      env: {
        FOO: '1',
        ANTHROPIC_API_KEY: 'sk-1',
        ANTHROPIC_AUTH_TOKEN: 'tok',
        ANTHROPIC_BASE_URL: 'https://gw.example.com',
      },
    }
    await patchClaudeLayerFile({ scope: 'project', cwd }, patch)
    expect(await readClaudeLayerFile({ scope: 'project', cwd })).toEqual({
      model: 'opus',
      env: { FOO: '1' },
    })
    const projectRaw = await readFile(claudeProjectSettingsPath(cwd), 'utf8')
    for (const key of CLAUDE_CREDENTIAL_ENV_KEYS) expect(projectRaw).not.toContain(key)

    await patchClaudeLayerFile({ scope: 'local', cwd }, patch)
    expect(await readClaudeLayerFile({ scope: 'local', cwd })).toEqual({
      model: 'opus',
      env: {
        FOO: '1',
        ANTHROPIC_API_KEY: 'sk-1',
        ANTHROPIC_AUTH_TOKEN: 'tok',
        ANTHROPIC_BASE_URL: 'https://gw.example.com',
      },
    })
  })

  it('persists empty credential shadows in the local layer', async () => {
    const cwd = makeCwd()
    await patchClaudeLayerFile(
      { scope: 'local', cwd },
      {
        env: { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '' },
      },
    )
    expect(await readClaudeLayerFile({ scope: 'local', cwd })).toEqual({
      env: { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '' },
    })
  })

  it('removes credential env keys already present when rewriting a project layer', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    await writeClaudeSettingsFile(path, {
      model: 'old',
      env: { KEEP: 'yes', ANTHROPIC_API_KEY: 'sk-1' },
    })

    await patchClaudeLayerFile({ scope: 'project', cwd }, { model: 'new' })

    expect(await readClaudeLayerFile({ scope: 'project', cwd })).toEqual({
      model: 'new',
      env: { KEEP: 'yes' },
    })
  })

  it('does not write project files for credential-only patches, but local writes them', async () => {
    const cwd = makeCwd()
    const projectPath = claudeProjectSettingsPath(cwd)
    const original = `${JSON.stringify({ model: 'keep', customKey: 1 }, null, 2)}\n`
    await writeClaudeSettingsFile(projectPath, { model: 'keep', customKey: 1 })
    const before = await readFile(projectPath, 'utf8')
    expect(before).toBe(original)

    await patchClaudeLayerFile(
      { scope: 'project', cwd },
      { env: { ANTHROPIC_API_KEY: 'sk-1', ANTHROPIC_BASE_URL: null } },
    )
    expect(await readFile(projectPath, 'utf8')).toBe(before)

    await patchClaudeLayerFile({ scope: 'local', cwd }, { env: { ANTHROPIC_AUTH_TOKEN: 'tok' } })
    expect(await readClaudeLayerFile({ scope: 'local', cwd })).toEqual({
      env: { ANTHROPIC_AUTH_TOKEN: 'tok' },
    })
  })
})

describe('Codex layer credential filtering', () => {
  it('strips credential keys from project writes recursively while local keeps them', async () => {
    const cwd = makeCwd()
    const patch = {
      model: 'gpt-5',
      api_key: 'sk-1',
      model_providers: {
        acme: {
          base_url: 'https://gw.example.com',
          experimental_bearer_token: 'secret',
          request_max_retries: 2,
        },
      },
    }
    await patchCodexLayerFile({ scope: 'project', cwd }, patch)
    expect(await readCodexLayerFile({ scope: 'project', cwd })).toEqual({
      model: 'gpt-5',
      model_providers: {
        acme: { base_url: 'https://gw.example.com', request_max_retries: 2 },
      },
    })
    const projectRaw = await readFile(codexProjectConfigPath(cwd), 'utf8')
    expect(projectRaw).not.toContain('sk-1')
    expect(projectRaw).not.toContain('secret')

    await patchCodexLayerFile({ scope: 'local', cwd }, patch)
    expect(await readCodexLayerFile({ scope: 'local', cwd })).toEqual(patch)
  })

  it('removes credential keys already present when rewriting a project layer', async () => {
    const cwd = makeCwd()
    const path = codexProjectConfigPath(cwd)
    await writeCodexConfigFile(path, {
      model: 'old',
      api_key: 'sk-1',
      model_providers: {
        acme: { base_url: 'https://gw.example.com', experimental_bearer_token: 'secret' },
      },
    })

    await patchCodexLayerFile({ scope: 'project', cwd }, { model: 'new' })

    expect(await readCodexLayerFile({ scope: 'project', cwd })).toEqual({
      model: 'new',
      model_providers: { acme: { base_url: 'https://gw.example.com' } },
    })
  })
})

describe('scoped config corruption and read-error handling', () => {
  it('treats a top-level array in settings.json as malformed on read', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await writeFile(path, '[1, 2, 3]', 'utf8')
    expect(await readClaudeSettingsFile(path)).toEqual({})
  })

  it('refuses to overwrite malformed JSON and TOML files', async () => {
    const cwd = makeCwd()
    const jsonPath = claudeProjectSettingsPath(cwd)
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await writeFile(jsonPath, '{not json', 'utf8')

    await expect(patchClaudeSettingsFile(jsonPath, { model: 'opus' })).rejects.toThrow(
      /malformed JSON/,
    )
    expect(await readFile(jsonPath, 'utf8')).toBe('{not json')

    const tomlPath = codexProjectConfigPath(cwd)
    await mkdir(join(cwd, '.codex'), { recursive: true })
    await writeFile(tomlPath, 'not = [valid', 'utf8')

    await expect(patchCodexConfigFile(tomlPath, { model: 'gpt-5' })).rejects.toThrow(
      /malformed TOML/,
    )
    expect(await readFile(tomlPath, 'utf8')).toBe('not = [valid')
  })

  it('refuses to overwrite a settings file whose top level is not an object', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await writeFile(path, '[]', 'utf8')

    await expect(patchClaudeSettingsFile(path, { model: 'opus' })).rejects.toThrow(
      /top level is not an object/,
    )
    expect(await readFile(path, 'utf8')).toBe('[]')
  })

  it('does not overwrite on non-ENOENT read errors', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    await mkdir(path, { recursive: true })

    await expect(patchClaudeSettingsFile(path, { model: 'opus' })).rejects.toThrow()
    expect((await stat(path)).isDirectory()).toBe(true)
  })
})

describe('scoped config concurrency', () => {
  it('serializes concurrent patches for the same Claude file without losing updates', async () => {
    const cwd = makeCwd()
    const path = claudeProjectSettingsPath(cwd)
    const updates = Array.from({ length: 20 }, (_, i) => i)

    await Promise.all(updates.map((i) => patchClaudeSettingsFile(path, { [`key${i}`]: i })))

    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    for (const i of updates) expect(raw[`key${i}`]).toBe(i)
    expect(await readdir(join(cwd, '.claude'))).toEqual(['settings.json'])
  })

  it('serializes concurrent patches for the same Codex file without losing updates', async () => {
    const cwd = makeCwd()
    const path = codexProjectConfigPath(cwd)
    const updates = Array.from({ length: 20 }, (_, i) => i)

    await Promise.all(updates.map((i) => patchCodexConfigFile(path, { [`key${i}`]: i })))

    const raw = await readCodexConfigFile(path)
    for (const i of updates) expect(raw[`key${i}`]).toBe(i)
    expect(await readdir(join(cwd, '.codex'))).toEqual(['config.toml'])
  })
})

describe('validateLayerCwd', () => {
  it('accepts absolute paths on local and POSIX hosts', () => {
    expect(validateLayerCwd('/tmp/project', 'posix')).toBe('/tmp/project')
    expect(validateLayerCwd('/tmp/project/', 'posix')).toBe('/tmp/project/')
    expect(validateLayerCwd('/tmp/./project', 'posix')).toBe('/tmp/./project')
  })

  it('rejects empty, NUL, relative and parent-segment paths', () => {
    for (const host of ['local', 'posix'] as const) {
      expect(() => validateLayerCwd('', host)).toThrow(/working directory/)
      expect(() => validateLayerCwd('/tmp/a\0b', host)).toThrow(/working directory/)
      expect(() => validateLayerCwd('relative/path', host)).toThrow(/absolute path/)
      expect(() => validateLayerCwd('/tmp/../etc', host)).toThrow(/must not contain/)
      expect(() => validateLayerCwd('/tmp/a/..', host)).toThrow(/must not contain/)
    }
  })

  it('rejects non-POSIX absolute paths on the POSIX host', () => {
    expect(() => validateLayerCwd('X:/workspace', 'posix')).toThrow(/absolute path/)
  })
})
