/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  On-disk adapters for triggers:
 *   - `<workspace>/.universe-editor/triggers.json` — commit-able trigger definitions
 *     (JSONC read + deterministic serialization + the commented example),
 *   - `<configDir>/settings.json` — the machine-local `triggers.maxConcurrentRuns`
 *     cap, read directly because main has no IConfigurationService.
 *  Parsing itself lives in shared/triggers/configParse.
 *--------------------------------------------------------------------------------------------*/

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { REMOTE_SCHEME, URI } from '@universe-editor/platform'
import {
  createEmptyTriggersConfig,
  parseTriggersConfigText,
  parseWorkspaceUri,
  TRIGGERS_CONFIG_EXAMPLE,
} from '../../../shared/triggers/configParse.js'
import {
  TRIGGER_DEFAULTS,
  TRIGGERS_MAX_CONCURRENT_RUNS_KEY,
  TRIGGERS_REMOTE_KEEP_ALIVE_KEY,
  TRIGGERS_WORKSPACE_CONFIG_FILE,
  TRIGGERS_WORKSPACE_DIR,
  type TriggersConfig,
} from '../../../shared/triggers/types.js'
import type { JsonConfigReadResult } from '../jsonConfig/jsonConfigFileStore.js'
import { writeFileAtomic } from '../jsonConfig/atomicFile.js'

export { createEmptyTriggersConfig, parseTriggersConfigText }

/** Machine-local trigger data (state, audit, runs, the workspace registry). */
export const TRIGGERS_DIR_NAME = 'triggers'
export const TRIGGERS_CONFIG_FILE_NAME = TRIGGERS_WORKSPACE_CONFIG_FILE

export function triggersDirectory(userDataDir: string): string {
  return join(userDataDir, TRIGGERS_DIR_NAME)
}

/** Trigger definitions live inside the workspace so they can be committed. */
export function workspaceTriggersConfigPath(workspace: string): string {
  return join(workspace, TRIGGERS_WORKSPACE_DIR, TRIGGERS_WORKSPACE_CONFIG_FILE)
}

/** Provider-facing location (remote workspaces have no local path). */
export function workspaceTriggersConfigUri(workspaceUri: URI): URI {
  return URI.joinPath(workspaceUri, TRIGGERS_WORKSPACE_DIR, TRIGGERS_WORKSPACE_CONFIG_FILE)
}

/** Directory the remote watcher prefers; it may not exist yet. */
export function workspaceTriggersConfigDirUri(workspaceUri: URI): URI {
  return URI.joinPath(workspaceUri, TRIGGERS_WORKSPACE_DIR)
}

/**
 * Where the trigger file lives for a workspace identity: a local filesystem path
 * for `file:` workspaces, the provider URI string for remote ones.
 */
export function workspaceTriggersConfigLocation(workspace: string): string {
  const uri = parseWorkspaceUri(workspace)
  if (uri === undefined) return workspaceTriggersConfigPath(workspace)
  if (uri.scheme === REMOTE_SCHEME) return workspaceTriggersConfigUri(uri).toString()
  return workspaceTriggersConfigPath(uri.fsPath)
}

export function serializeTriggersConfig(config: TriggersConfig): unknown {
  return {
    version: config.version,
    ...(config.maxConcurrentRuns === undefined
      ? {}
      : { maxConcurrentRuns: config.maxConcurrentRuns }),
    triggers: config.triggers.map((trigger) => ({
      id: trigger.id,
      name: trigger.name,
      enabled: trigger.enabled,
      showSession: trigger.showSession,
      source: trigger.source,
      session: {
        ...trigger.session,
        budget: trigger.session.budget,
      },
      concurrency: trigger.concurrency,
      overflow: trigger.overflow,
    })),
    invalid: config.invalid.map((entry) => ({
      id: entry.id,
      errors: [...entry.errors],
      issues: entry.issues.map((issue) => ({
        path: [...issue.path],
        code: issue.code,
        params: { ...issue.params },
        message: issue.message,
      })),
    })),
  }
}

export async function readTriggersConfigFile(
  file: string,
): Promise<JsonConfigReadResult<TriggersConfig>> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return {
      kind: 'invalid',
      error: `cannot read ${TRIGGERS_CONFIG_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  text = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return parseTriggersConfigText(text)
}

/** Writes the commented example only when the file is absent; never overwrites an edit. */
export async function ensureTriggersConfigFile(file: string): Promise<boolean> {
  try {
    await stat(file)
    return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  await writeFileAtomic(file, TRIGGERS_CONFIG_EXAMPLE)
  return true
}

/** User-settings key for the machine-wide concurrent run cap. */
export const MAX_CONCURRENT_RUNS_SETTING_KEY = TRIGGERS_MAX_CONCURRENT_RUNS_KEY

/** Clamps a user-provided cap; anything non-integer falls back to the default. */
export function normalizeMaxConcurrentRuns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) {
    return TRIGGER_DEFAULTS.maxConcurrentRuns
  }
  return value
}

/**
 * Reads `triggers.maxConcurrentRuns` from the active config directory's
 * settings.json. Best effort: a missing / unparsable file or an out-of-range
 * value falls back to the default instead of failing startup.
 */
export async function readMaxConcurrentRunsSetting(configDir: string): Promise<number> {
  const raw = await readSettingsObject(configDir)
  return normalizeMaxConcurrentRuns(raw?.[MAX_CONCURRENT_RUNS_SETTING_KEY])
}

/**
 * Reads the remote keep-alive opt-in. Only an explicit JSON boolean `true`
 * enables it; a missing / unparsable setting stays off.
 */
export async function readRemoteKeepAliveSetting(configDir: string): Promise<boolean> {
  const raw = await readSettingsObject(configDir)
  return raw?.[TRIGGERS_REMOTE_KEEP_ALIVE_KEY] === true
}

async function readSettingsObject(configDir: string): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await readFile(join(configDir, 'settings.json'), 'utf8')
    if (text.trim() === '') return undefined
    const parsed = parse(text, [], { allowTrailingComma: true })
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}
