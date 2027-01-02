/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for RemoteAgentConfigService.codexMatchActiveApiKey — the remote host's
 *  active codex API key is matched against the editor's candidate keys, and only
 *  the index travels back (never the auth.json secrets).
 *--------------------------------------------------------------------------------------------*/

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteAgentConfigService } from '../agentConfigService.js'
import { mkTempDir } from '@universe-editor/temp-root'

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  )
})

async function makeService(): Promise<{ svc: RemoteAgentConfigService; dir: string }> {
  const dir = mkTempDir('ue-agent-config-')
  tempRoots.push(dir)
  const svc = new RemoteAgentConfigService(undefined, {
    codexConfigPath: join(dir, 'config.toml'),
    // Pin claude at the temp dir too, or its watch would attach to the real ~/.claude.
    claudeConfigPath: join(dir, 'claude', 'settings.json'),
  })
  return { svc, dir }
}

describe('RemoteAgentConfigService.codexMatchActiveApiKey', () => {
  it('returns the matching candidate index when the active key is present', async () => {
    const { svc, dir } = await makeService()
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-2' }), 'utf8')
    await expect(svc.codexMatchActiveApiKey(['sk-1', 'sk-2', 'sk-3'])).resolves.toBe(1)
    svc.dispose()
  })

  it('returns -1 when no candidate matches the active key', async () => {
    const { svc, dir } = await makeService()
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-other' }), 'utf8')
    await expect(svc.codexMatchActiveApiKey(['sk-1', 'sk-2'])).resolves.toBe(-1)
    svc.dispose()
  })

  it('returns -1 for a chatgpt-mode auth.json', async () => {
    const { svc, dir } = await makeService()
    await writeFile(
      join(dir, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'at' } }),
      'utf8',
    )
    await expect(svc.codexMatchActiveApiKey(['sk-1'])).resolves.toBe(-1)
    svc.dispose()
  })

  it('returns -1 when auth.json is absent', async () => {
    const { svc } = await makeService()
    await expect(svc.codexMatchActiveApiKey(['sk-1'])).resolves.toBe(-1)
    svc.dispose()
  })
})

describe('RemoteAgentConfigService config change events', () => {
  it('forwards the claude store config watch over the channel', async () => {
    const { svc, dir } = await makeService()
    let fired = 0
    svc.onDidChangeClaudeConfig(() => {
      fired++
    })
    await vi.waitFor(() => expect(svc.watchingClaude).toBe(true))
    await writeFile(join(dir, 'claude', 'settings.json'), JSON.stringify({ model: 'opus' }), 'utf8')
    await vi.waitFor(() => expect(fired).toBeGreaterThan(0), { timeout: 3000 })
    svc.dispose()
  })

  it('forwards the codex store auth watch over the channel', async () => {
    const { svc, dir } = await makeService()
    let fired = 0
    svc.onDidChangeCodexAuth(() => {
      fired++
    })
    await vi.waitFor(() => expect(svc.watchingCodex).toBe(true))
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-1' }), 'utf8')
    await vi.waitFor(() => expect(fired).toBeGreaterThan(0), { timeout: 3000 })
    svc.dispose()
  })
})

describe('RemoteAgentConfigService scoped layers', () => {
  it('reads, patches and resolves paths for claude project/local layers', async () => {
    const { svc, dir } = await makeService()
    const cwd = join(dir, 'project')
    const project = { scope: 'project' as const, cwd }
    const local = { scope: 'local' as const, cwd }

    await svc.claudePatchLayer({ model: 'opus' }, project)
    await svc.claudePatchLayer({ env: { FOO: '1' } }, local)

    expect(await svc.claudeReadLayer(project)).toEqual({ model: 'opus' })
    expect(await svc.claudeReadLayer(local)).toEqual({ env: { FOO: '1' } })
    expect(await svc.claudeConfigPathLayer(project)).toBe(join(cwd, '.claude', 'settings.json'))
    expect(await svc.claudeConfigPathLayer(local)).toBe(join(cwd, '.claude', 'settings.local.json'))
    svc.dispose()
  })

  it('reads, patches and resolves paths for codex project/local layers', async () => {
    const { svc, dir } = await makeService()
    const cwd = join(dir, 'project')
    const project = { scope: 'project' as const, cwd }
    const local = { scope: 'local' as const, cwd }

    await svc.codexPatchLayer({ model: 'gpt-5-codex' }, project)
    await svc.codexPatchLayer({ model_reasoning_effort: 'high' }, local)

    expect(await svc.codexReadLayer(project)).toEqual({ model: 'gpt-5-codex' })
    expect(await svc.codexReadLayer(local)).toEqual({ model_reasoning_effort: 'high' })
    expect(await svc.codexConfigPathLayer(local)).toBe(join(cwd, '.codex', 'config.local.toml'))

    const localRaw = await readFile(join(cwd, '.codex', 'config.local.toml'), 'utf8')
    expect(localRaw).toContain('Managed by Universe Editor')
    svc.dispose()
  })

  it('forwards hand edits in a watched project directory', async () => {
    const { svc, dir } = await makeService()
    const cwd = join(dir, 'project')
    await mkdir(join(cwd, '.claude'), { recursive: true })
    await mkdir(join(cwd, '.codex'), { recursive: true })
    await svc.claudeReadLayer({ scope: 'project', cwd })
    await svc.codexReadLayer({ scope: 'project', cwd })

    let claudeFired = 0
    let codexFired = 0
    svc.onDidChangeClaudeConfig(() => {
      claudeFired++
    })
    svc.onDidChangeCodexAuth(() => {
      codexFired++
    })

    await writeFile(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus' }),
      'utf8',
    )
    await writeFile(join(cwd, '.codex', 'config.toml'), 'model = "codex"\n', 'utf8')
    await vi.waitFor(
      () => {
        expect(claudeFired).toBeGreaterThan(0)
        expect(codexFired).toBeGreaterThan(0)
      },
      { timeout: 3000 },
    )
    svc.dispose()
  })

  it('rejects relative, NUL and parent-segment cwds for every layer method', async () => {
    const { svc } = await makeService()
    const badTargets = [
      { scope: 'project' as const, cwd: 'relative/dir' },
      { scope: 'local' as const, cwd: '' },
      { scope: 'project' as const, cwd: '/tmp/bad\0path' },
      { scope: 'local' as const, cwd: '/tmp/../etc' },
      { scope: 'project' as const, cwd: 'X:/workspace/proj' },
    ]
    for (const target of badTargets) {
      await expect(svc.claudeReadLayer(target)).rejects.toThrow()
      await expect(svc.claudePatchLayer({ model: 'x' }, target)).rejects.toThrow()
      await expect(svc.claudeConfigPathLayer(target)).rejects.toThrow()
      await expect(svc.codexReadLayer(target)).rejects.toThrow()
      await expect(svc.codexPatchLayer({ model: 'x' }, target)).rejects.toThrow()
      await expect(svc.codexConfigPathLayer(target)).rejects.toThrow()
    }

    const relative = { scope: 'project' as const, cwd: 'relative/dir' }
    await expect(svc.claudeReadLayer(relative)).rejects.toThrow(/absolute path/)
    const empty = { scope: 'local' as const, cwd: '' }
    await expect(svc.claudeReadLayer(empty)).rejects.toThrow(/working directory/)
    const nul = { scope: 'project' as const, cwd: '/tmp/bad\0path' }
    await expect(svc.claudeReadLayer(nul)).rejects.toThrow(/working directory/)
    const parent = { scope: 'project' as const, cwd: '/tmp/../etc' }
    await expect(svc.claudeReadLayer(parent)).rejects.toThrow(/must not contain/)
    svc.dispose()
  })
})
