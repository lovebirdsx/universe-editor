/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Workspace/AI-settings layer helpers: file locations, tolerant parsing and the
 *  global < workspace < local merge rules. Layer files may only contribute
 *  `activeModels` and `modelSettings`; everything else (providers, model
 *  knowledge, API keys) is global-only and ignored on read.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import {
  fsPathToWorkspaceUri,
  getPathComparisonKey,
  normalizeFsPath,
  normalizePlatform,
  normalizeRemoteAuthority,
  URI,
  type AiActiveModelKind,
  type AiActiveModelResolution,
  type AiActiveModels,
  type AiConfigLayer,
  type AiModelConfiguration,
  type AiWorkspaceContext,
  type HostPlatform,
} from '@universe-editor/platform'
import { type ParseError, parse } from 'jsonc-parser'

export const WORKSPACE_AI_SETTINGS_DIR = '.universe-editor'
export const WORKSPACE_AI_SETTINGS_FILE = 'aiSettings.json'
export const LOCAL_AI_SETTINGS_DIR = 'ai-workspace'

export const ACTIVE_MODEL_KINDS: readonly AiActiveModelKind[] = [
  'chat',
  'inlineCompletion',
  'commit',
  'sessionTitle',
]

/** The subset of a settings file that a workspace/local layer may contribute. */
export interface AiLayerData {
  readonly activeModels: AiActiveModels
  readonly modelSettings: Readonly<Record<string, AiModelConfiguration>>
}

export function emptyLayerData(): AiLayerData {
  return { activeModels: {}, modelSettings: {} }
}

/** Parse a settings root as JSONC; malformed or non-object text degrades to `{}`. */
export function parseSettingsRootText(text: string): Record<string, unknown> {
  const parsed = tryParseSettingsRootText(text)
  return parsed.ok ? parsed.root : {}
}

/** Strict variant used before rewriting a layer file, so corrupt content is never replaced. */
export function tryParseSettingsRootText(
  text: string,
): { readonly ok: true; readonly root: Record<string, unknown> } | { readonly ok: false } {
  if (text.trim() === '') return { ok: true, root: {} }
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false }
  }
  return { ok: true, root: parsed as Record<string, unknown> }
}

/** Extract only the layer-supported top-level fields; unknown fields are ignored. */
export function parseAiLayerRoot(root: Record<string, unknown>): AiLayerData {
  return {
    activeModels: parseLayerActiveModels(root['activeModels']),
    modelSettings: parseLayerModelSettings(root['modelSettings']),
  }
}

function parseLayerActiveModels(raw: unknown): AiActiveModels {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: {
    chat?: string
    inlineCompletion?: string
    commit?: string
    sessionTitle?: string
  } = {}
  const record = raw as Record<string, unknown>
  for (const kind of ACTIVE_MODEL_KINDS) {
    const value = record[kind]
    if (typeof value === 'string' && value.trim().length > 0) out[kind] = value
  }
  return out
}

function isSafeLayerConfigKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function isLayerConfigValue(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  )
}

function parseLayerModelSettings(raw: unknown): Readonly<Record<string, AiModelConfiguration>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, AiModelConfiguration> = {}
  for (const [modelId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (modelId.length === 0 || !isSafeLayerConfigKey(modelId)) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const entry: Record<string, string | number | boolean> = {}
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (!isSafeLayerConfigKey(key) || !isLayerConfigValue(entryValue)) continue
      entry[key] = entryValue
    }
    if (Object.keys(entry).length > 0) out[modelId] = entry
  }
  return out
}

/** Per-key layer provenance for the merged per-model settings, highest layer wins. */
export function resolveModelSettingSources(
  global: AiLayerData,
  workspace: AiLayerData,
  local: AiLayerData,
): Readonly<Record<string, Readonly<Record<string, AiConfigLayer>>>> {
  const out: Record<string, Record<string, AiConfigLayer>> = {}
  const layers: readonly (readonly [AiConfigLayer, AiLayerData])[] = [
    ['global', global],
    ['workspace', workspace],
    ['local', local],
  ]
  for (const [layer, data] of layers) {
    for (const [modelId, entry] of Object.entries(data.modelSettings)) {
      const record = (out[modelId] ??= {})
      for (const key of Object.keys(entry)) record[key] = layer
    }
  }
  return out
}

/** Per-slot active-model resolution, highest layer wins: local ?? workspace ?? global. */
export function resolveEffectiveActiveModels(
  global: AiLayerData,
  workspace: AiLayerData,
  local: AiLayerData,
): Readonly<Partial<Record<AiActiveModelKind, AiActiveModelResolution>>> {
  const out: Partial<Record<AiActiveModelKind, AiActiveModelResolution>> = {}
  for (const kind of ACTIVE_MODEL_KINDS) {
    const localId = local.activeModels[kind]
    if (localId !== undefined) {
      out[kind] = { modelId: localId, source: 'local' }
      continue
    }
    const workspaceId = workspace.activeModels[kind]
    if (workspaceId !== undefined) {
      out[kind] = { modelId: workspaceId, source: 'workspace' }
      continue
    }
    const globalId = global.activeModels[kind]
    if (globalId !== undefined) {
      out[kind] = { modelId: globalId, source: 'global' }
    }
  }
  return out
}

/** Per-model settings merged key-by-key across layers: global → workspace → local. */
export function resolveEffectiveModelSettings(
  global: AiLayerData,
  workspace: AiLayerData,
  local: AiLayerData,
): Readonly<Record<string, AiModelConfiguration>> {
  const keys = new Set([
    ...Object.keys(global.modelSettings),
    ...Object.keys(workspace.modelSettings),
    ...Object.keys(local.modelSettings),
  ])
  const out: Record<string, AiModelConfiguration> = {}
  for (const modelId of keys) {
    const merged: Record<string, string | number | boolean> = {}
    for (const layer of [global, workspace, local]) {
      const entry = layer.modelSettings[modelId]
      if (entry !== undefined) Object.assign(merged, entry)
    }
    out[modelId] = merged
  }
  return out
}

/** Workspace-shared layer file URI; local and remote workspaces both route via IFileService. */
export function workspaceAiSettingsUri(context: AiWorkspaceContext): URI {
  return URI.joinPath(
    fsPathToWorkspaceUri(context.cwd, context.authority),
    WORKSPACE_AI_SETTINGS_DIR,
    WORKSPACE_AI_SETTINGS_FILE,
  )
}

export function workspaceAiSettingsDirUri(context: AiWorkspaceContext): URI {
  return URI.joinPath(
    fsPathToWorkspaceUri(context.cwd, context.authority),
    WORKSPACE_AI_SETTINGS_DIR,
  )
}

function hasParentDirSegment(path: string): boolean {
  return path.split(/[\\/]+/).some((segment) => segment === '..')
}

function normalizeAuthority(authority: string | undefined): string | undefined {
  if (typeof authority !== 'string' || authority.length === 0) return undefined
  return normalizeRemoteAuthority(authority)
}

/**
 * Validate and normalize a workspace context coming over IPC. Returns undefined
 * for an absent or illegal context (empty/NUL/relative/`..` segments; remote
 * contexts must be POSIX-absolute) so reads degrade to global settings and
 * writes reject via the caller's required-context check.
 */
export function normalizeWorkspaceContext(
  context: AiWorkspaceContext | undefined,
): AiWorkspaceContext | undefined {
  if (context === undefined) return undefined
  const cwd = context.cwd
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) return undefined
  if (hasParentDirSegment(cwd)) return undefined
  const authority = normalizeAuthority(context.authority)
  if (authority !== undefined) {
    if (!cwd.startsWith('/')) return undefined
    const normalized = normalizeFsPath(cwd)
    if (!normalized.startsWith('/')) return undefined
    return { cwd: normalized, authority }
  }
  if (!isAbsolute(cwd)) return undefined
  // `normalizeFsPath` collapses a UNC prefix into a relative path; keep it for URI.file.
  const normalized = /^[\\/]{2}[^\\/]/.test(cwd) ? cwd : normalizeFsPath(cwd)
  return { cwd: normalized }
}

export interface AiWorkspaceContextIdentity {
  readonly authority: string
  readonly cwdKey: string
}

/** Normalized identity parts for a context, used for local-layer keys and write queues. */
export function workspaceContextIdentity(
  context: AiWorkspaceContext,
  hostPlatform: HostPlatform = normalizePlatform(process.platform),
): AiWorkspaceContextIdentity {
  const authority = normalizeAuthority(context.authority)
  const platform: HostPlatform = authority !== undefined ? 'linux' : hostPlatform
  return {
    authority: authority ?? '',
    cwdKey: getPathComparisonKey(context.cwd, platform),
  }
}

/** Stable filename key for a machine-local personal layer. */
export function localAiSettingsKey(context: AiWorkspaceContext): string {
  const identity = workspaceContextIdentity(context)
  return createHash('sha256')
    .update(JSON.stringify([identity.authority, identity.cwdKey]))
    .digest('hex')
}

export function localAiSettingsPath(configDir: string, context: AiWorkspaceContext): string {
  return join(configDir, LOCAL_AI_SETTINGS_DIR, `${localAiSettingsKey(context)}.json`)
}

/** Serialized-write queue key for a layer file, normalized across path spellings. */
export function layerWriteQueueKey(
  layer: 'workspace' | 'local',
  context: AiWorkspaceContext,
): string {
  const identity = workspaceContextIdentity(context)
  return `${layer}:${identity.authority}:${identity.cwdKey}`
}
