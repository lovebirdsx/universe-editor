/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Stateless file helpers for the project/local agent-config layers. Unlike the
 *  user-level stores (which own directory watchers), these are keyed by cwd on
 *  demand so reading a project file never creates directories or leaks watchers.
 *
 *  Paths mirror the agents' own discovery:
 *    - Claude: <cwd>/.claude/settings.json (shared), settings.local.json (local)
 *    - Codex:  <cwd>/.codex/config.toml (shared), config.local.toml (editor-only)
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { isAbsolutePath, normalizePlatform } from '@universe-editor/platform'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import type {
  AgentConfigLayerTarget,
  ClaudeSettings,
  ClaudeSettingsPatch,
  CodexSettings,
  CodexSettingsPatch,
} from './types.js'
import { mergeClaudePatch } from './claudeConfigStore.js'
import { mergeCodexPatch } from './codexConfigStore.js'
import { runFileExclusive, writeFileAtomicUnlocked } from './atomicFile.js'

export const CODEX_LOCAL_CONFIG_HEADER = [
  '# 此文件由 Universe Editor 托管，仅在 Universe Editor 中生效；原生 Codex CLI 不读取该文件。',
  '# Managed by Universe Editor — only effective inside Universe Editor; the native Codex CLI ignores this file.',
  '',
].join('\n')

export const CLAUDE_CREDENTIAL_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
] as const
const CLAUDE_CREDENTIAL_ENV_KEY_SET: ReadonlySet<string> = new Set(CLAUDE_CREDENTIAL_ENV_KEYS)

export type LayerCwdHost = 'local' | 'posix'

/**
 * Validate a project/local layer working directory from IPC / the remote
 * channel. `local` follows host OS path semantics, `posix` the remote server's
 * POSIX root semantics. Rejects empty strings, NUL bytes, relative paths and
 * parent (`..`) segments.
 */
export function validateLayerCwd(cwd: string, host: LayerCwdHost): string {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
    throw new Error('agentConfig: layer target requires a non-empty working directory')
  }
  const absolute =
    host === 'local'
      ? isAbsolutePath(cwd, normalizePlatform(process.platform))
      : cwd.startsWith('/')
  if (!absolute) {
    throw new Error(`agentConfig: working directory must be an absolute path: ${cwd}`)
  }
  if (cwd.split(/[\\/]+/).includes('..')) {
    throw new Error(`agentConfig: working directory must not contain '..': ${cwd}`)
  }
  return cwd
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatClaudeSettings(value: ClaudeSettings): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function formatCodexConfig(value: CodexSettings, header?: string): string {
  const body = stringifyToml(value as Record<string, unknown>)
  return header !== undefined ? `${header}${body}` : body
}

export function claudeProjectSettingsPath(cwd: string): string {
  return join(cwd, '.claude', 'settings.json')
}

export function claudeLocalSettingsPath(cwd: string): string {
  return join(cwd, '.claude', 'settings.local.json')
}

export function codexProjectConfigPath(cwd: string): string {
  return join(cwd, '.codex', 'config.toml')
}

export function codexLocalConfigPath(cwd: string): string {
  return join(cwd, '.codex', 'config.local.toml')
}

export function claudeLayerPath(target: AgentConfigLayerTarget): string {
  return target.scope === 'project'
    ? claudeProjectSettingsPath(target.cwd)
    : claudeLocalSettingsPath(target.cwd)
}

export function codexLayerPath(target: AgentConfigLayerTarget): string {
  return target.scope === 'project'
    ? codexProjectConfigPath(target.cwd)
    : codexLocalConfigPath(target.cwd)
}

export async function readClaudeSettingsFile(path: string): Promise<ClaudeSettings> {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    return isPlainObject(parsed) ? (parsed as ClaudeSettings) : {}
  } catch {
    return {}
  }
}

async function readClaudeSettingsForPatch(path: string): Promise<ClaudeSettings> {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `agentConfig: refusing to overwrite malformed JSON settings at ${path}: ${(err as Error).message}`,
    )
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `agentConfig: refusing to overwrite settings whose top level is not an object at ${path}`,
    )
  }
  return parsed as ClaudeSettings
}

export function writeClaudeSettingsFile(path: string, value: ClaudeSettings): Promise<void> {
  return runFileExclusive(path, () => writeFileAtomicUnlocked(path, formatClaudeSettings(value)))
}

async function patchClaudeSettingsFileInternal(
  path: string,
  patch: ClaudeSettingsPatch,
  finalize?: (settings: ClaudeSettings) => ClaudeSettings,
): Promise<void> {
  await runFileExclusive(path, async () => {
    const current = await readClaudeSettingsForPatch(path)
    let next = mergeClaudePatch(current, patch)
    if (finalize) next = finalize(next)
    await writeFileAtomicUnlocked(path, formatClaudeSettings(next))
  })
}

export function patchClaudeSettingsFile(path: string, patch: ClaudeSettingsPatch): Promise<void> {
  return patchClaudeSettingsFileInternal(path, patch)
}

export async function readCodexConfigFile(path: string): Promise<CodexSettings> {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch {
    return {}
  }
  try {
    const parsed = parseToml(raw) as unknown
    return isPlainObject(parsed) ? (parsed as CodexSettings) : {}
  } catch {
    return {}
  }
}

async function readCodexConfigForPatch(path: string): Promise<CodexSettings> {
  let raw: string
  try {
    raw = await fs.readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  let parsed: unknown
  try {
    parsed = parseToml(raw)
  } catch (err) {
    throw new Error(
      `agentConfig: refusing to overwrite malformed TOML config at ${path}: ${(err as Error).message}`,
    )
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `agentConfig: refusing to overwrite config whose top level is not an object at ${path}`,
    )
  }
  return parsed as CodexSettings
}

export function writeCodexConfigFile(
  path: string,
  value: CodexSettings,
  header?: string,
): Promise<void> {
  return runFileExclusive(path, () =>
    writeFileAtomicUnlocked(path, formatCodexConfig(value, header)),
  )
}

export function patchCodexConfigFile(
  path: string,
  patch: CodexSettingsPatch,
  header?: string,
  finalize?: (settings: CodexSettings) => CodexSettings,
): Promise<void> {
  return runFileExclusive(path, async () => {
    const current = await readCodexConfigForPatch(path)
    let next = mergeCodexPatch(current, patch)
    if (finalize) next = finalize(next)
    await writeFileAtomicUnlocked(path, formatCodexConfig(next, header))
  })
}

export function readClaudeLayerFile(target: AgentConfigLayerTarget): Promise<ClaudeSettings> {
  return readClaudeSettingsFile(claudeLayerPath(target))
}

function sanitizeClaudeLayerPatch(patch: ClaudeSettingsPatch): ClaudeSettingsPatch {
  const env = patch.env
  if (env === undefined) return patch
  const filteredEnv: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!CLAUDE_CREDENTIAL_ENV_KEY_SET.has(key)) filteredEnv[key] = value
  }
  const rest: ClaudeSettingsPatch = { ...patch }
  delete rest.env
  if (Object.keys(filteredEnv).length === 0) return rest
  return { ...rest, env: filteredEnv }
}

function stripClaudeCredentialEnv(settings: ClaudeSettings): ClaudeSettings {
  const env = settings.env
  if (!env) return settings
  const filtered: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!CLAUDE_CREDENTIAL_ENV_KEY_SET.has(key)) filtered[key] = value
  }
  const out: ClaudeSettings = { ...settings }
  if (Object.keys(filtered).length > 0) out.env = filtered
  else delete out.env
  return out
}

export function patchClaudeLayerFile(
  target: AgentConfigLayerTarget,
  patch: ClaudeSettingsPatch,
): Promise<void> {
  if (target.scope === 'local') {
    return patchClaudeSettingsFileInternal(claudeLayerPath(target), patch)
  }
  const sanitized = sanitizeClaudeLayerPatch(patch)
  if (Object.keys(sanitized).length === 0) return Promise.resolve()
  return patchClaudeSettingsFileInternal(
    claudeLayerPath(target),
    sanitized,
    stripClaudeCredentialEnv,
  )
}

export function readCodexLayerFile(target: AgentConfigLayerTarget): Promise<CodexSettings> {
  return readCodexConfigFile(codexLayerPath(target))
}

const CODEX_CREDENTIAL_KEY_RE =
  /(?:^|[._-])(?:api[_-]?key|apikey|bearer(?:[_-]?token)?|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret(?:[_-]?key)?|password|credentials?|authorization|token)$/i

function isCodexCredentialKey(key: string): boolean {
  return CODEX_CREDENTIAL_KEY_RE.test(key)
}

function sanitizeCodexLayerPatch(patch: CodexSettingsPatch): CodexSettingsPatch {
  const cleanValue = (value: unknown): unknown => {
    if (value === null || value === undefined || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(cleanValue)
    const clean: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== null && entry !== undefined && isCodexCredentialKey(key)) continue
      clean[key] = cleanValue(entry)
    }
    return clean
  }
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value !== null && value !== undefined && isCodexCredentialKey(key)) continue
    clean[key] = cleanValue(value)
  }
  return clean as CodexSettingsPatch
}

function stripCodexCredentialKeys(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(stripCodexCredentialKeys)
  const clean: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isCodexCredentialKey(key)) continue
    clean[key] = stripCodexCredentialKeys(entry)
  }
  return clean
}

export function patchCodexLayerFile(
  target: AgentConfigLayerTarget,
  patch: CodexSettingsPatch,
): Promise<void> {
  if (target.scope === 'local') {
    return patchCodexConfigFile(codexLayerPath(target), patch, CODEX_LOCAL_CONFIG_HEADER)
  }
  const sanitized = sanitizeCodexLayerPatch(patch)
  if (Object.keys(sanitized).length === 0) return Promise.resolve()
  return patchCodexConfigFile(
    codexLayerPath(target),
    sanitized,
    undefined,
    (settings) => stripCodexCredentialKeys(settings) as CodexSettings,
  )
}
