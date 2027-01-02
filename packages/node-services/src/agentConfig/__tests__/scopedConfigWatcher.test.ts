/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for ScopedAgentConfigWatcher — lazy directory watching, missing-dir
 *  attachment, error recovery, path-key normalization and dispose cleanup.
 *--------------------------------------------------------------------------------------------*/

import type { FSWatcher } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkTempDir } from '@universe-editor/temp-root'
import { ScopedAgentConfigWatcher } from '../scopedConfigWatcher.js'

const tempRoots: string[] = []
const watchers: ScopedAgentConfigWatcher[] = []

afterEach(async () => {
  for (const watcher of watchers.splice(0)) watcher.dispose()
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  )
})

function makeCwd(): string {
  const dir = mkTempDir('ue-scoped-watcher-')
  tempRoots.push(dir)
  return dir
}

function makeWatcher(): ScopedAgentConfigWatcher {
  const watcher = new ScopedAgentConfigWatcher()
  watchers.push(watcher)
  return watcher
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface EntryInternals {
  watcher: FSWatcher | undefined
  parentWatcher: FSWatcher | undefined
}

function entriesOf(watcher: ScopedAgentConfigWatcher): Map<string, EntryInternals> {
  return (watcher as unknown as { _entries: Map<string, EntryInternals> })._entries
}

describe('ScopedAgentConfigWatcher', () => {
  it('fires debounced change events for watched Claude files', async () => {
    const cwd = makeCwd()
    await mkdir(join(cwd, '.claude'), { recursive: true })
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeClaude(() => {
      fired++
    })

    watcher.watchClaude(cwd)
    expect(watcher.watchingCount).toBe(1)
    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"opus"}', 'utf8')
    await vi.waitFor(() => expect(fired).toBe(1), { timeout: 3000 })
  })

  it('attaches once a missing config directory is created and files are written', async () => {
    const cwd = makeCwd()
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeClaude(() => {
      fired++
    })

    watcher.watchClaude(cwd)
    expect(watcher.watchingCount).toBe(1)
    expect(entriesOf(watcher).values().next().value?.parentWatcher).toBeDefined()

    await mkdir(join(cwd, '.claude'), { recursive: true })
    await writeFile(join(cwd, '.claude', 'settings.local.json'), '{}', 'utf8')

    await vi.waitFor(() => expect(fired).toBeGreaterThan(0), { timeout: 3000 })
    expect(entriesOf(watcher).values().next().value?.watcher).toBeDefined()
  })

  it('attaches when a nested cwd and its config directory are created later', async () => {
    const root = makeCwd()
    const cwd = join(root, 'nested', 'project')
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeCodex(() => {
      fired++
    })

    watcher.watchCodex(cwd)
    await mkdir(join(cwd, '.codex'), { recursive: true })
    await writeFile(join(cwd, '.codex', 'config.toml'), 'model = "gpt-5"\n', 'utf8')

    await vi.waitFor(() => expect(fired).toBeGreaterThan(0), { timeout: 3000 })
  })

  it('drops the watcher on error and allows a later re-attach', async () => {
    const cwd = makeCwd()
    await mkdir(join(cwd, '.claude'), { recursive: true })
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeClaude(() => {
      fired++
    })

    watcher.watchClaude(cwd)
    const entry = entriesOf(watcher).values().next().value
    expect(entry?.watcher).toBeDefined()
    entry?.watcher?.emit('error', new Error('simulated watcher failure'))
    expect(watcher.watchingCount).toBe(0)

    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"stale"}', 'utf8')
    await sleep(300)
    expect(fired).toBe(0)

    watcher.watchClaude(cwd)
    expect(watcher.watchingCount).toBe(1)
    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"fresh"}', 'utf8')
    await vi.waitFor(() => expect(fired).toBeGreaterThan(0), { timeout: 3000 })
  })

  it('merges different spellings of the same cwd into one watcher', async () => {
    const cwd = makeCwd()
    await mkdir(join(cwd, '.claude'), { recursive: true })
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeClaude(() => {
      fired++
    })

    watcher.watchClaude(cwd)
    watcher.watchClaude(`${cwd}/`)
    watcher.watchClaude(join(cwd, '.', 'sub', '..'))
    expect(watcher.watchingCount).toBe(1)

    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"opus"}', 'utf8')
    await vi.waitFor(() => expect(fired).toBe(1), { timeout: 3000 })
    await sleep(250)
    expect(fired).toBe(1)
  })

  it('clears timers and watchers on dispose without firing afterwards', async () => {
    const cwd = makeCwd()
    await mkdir(join(cwd, '.claude'), { recursive: true })
    const watcher = makeWatcher()
    let fired = 0
    watcher.onDidChangeClaude(() => {
      fired++
    })

    watcher.watchClaude(cwd)
    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"opus"}', 'utf8')
    await vi.waitFor(() => expect(entriesOf(watcher).size).toBe(1))
    watcher.dispose()
    expect(watcher.watchingCount).toBe(0)

    await sleep(300)
    expect(fired).toBe(0)
    await writeFile(join(cwd, '.claude', 'settings.json'), '{"model":"after"}', 'utf8')
    await sleep(250)
    expect(fired).toBe(0)
  })
})
