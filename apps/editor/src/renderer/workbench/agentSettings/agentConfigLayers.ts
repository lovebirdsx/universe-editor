/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Layer-selection helpers for the settings UI plus credential sanitizing for
 *  shared project patches. Pure merge helpers live in shared/ai.
 *--------------------------------------------------------------------------------------------*/

import type { AgentConfigScope } from '../../../shared/ipc/claudeConfigService.js'
import {
  codexLayersBelow,
  claudeLayersBelow,
  EMPTY_CLAUDE_LAYERS,
  EMPTY_CODEX_LAYERS,
  mergeClaudeLayers,
  mergeCodexLayers,
  type ClaudeConfigLayers,
  type CodexConfigLayers,
  type LayeredConfig,
} from '../../../shared/ai/agentConfigLayers.js'

export {
  codexLayersBelow,
  claudeLayersBelow,
  EMPTY_CLAUDE_LAYERS,
  EMPTY_CODEX_LAYERS,
  mergeClaudeLayers,
  mergeCodexLayers,
  type ClaudeConfigLayers,
  type CodexConfigLayers,
  type LayeredConfig,
}

export interface AgentConfigSelection {
  readonly scope: AgentConfigScope
  readonly cwd: string | undefined
  readonly authority: string | undefined
}

export function normalizeAgentConfigSelection(
  selection: AgentConfigSelection | undefined,
): AgentConfigSelection {
  if (!selection) return { scope: 'user', cwd: undefined, authority: undefined }
  const cwd = selection.cwd || undefined
  if (selection.scope !== 'user' && cwd === undefined) {
    return { scope: 'user', cwd: undefined, authority: selection.authority }
  }
  return cwd === selection.cwd
    ? selection
    : { scope: selection.scope, cwd, authority: selection.authority }
}

const CODEX_CREDENTIAL_KEY_RE =
  /(?:^|[._-])(?:api[_-]?key|apikey|bearer(?:[_-]?token)?|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret(?:[_-]?key)?|password|credentials?|authorization|token)$/i

export function isCodexCredentialKey(key: string): boolean {
  return CODEX_CREDENTIAL_KEY_RE.test(key)
}

export interface SanitizedCodexPatch {
  readonly patch: Record<string, unknown> | undefined
  readonly removedKeys: readonly string[]
}

/**
 * Strip credential-bearing keys from a patch targeting the shared project layer.
 * The local layer is per-machine and may hold provider credentials. Top-level
 * and nested credential keys are removed while non-sensitive keys and explicit
 * `null` deletions survive; user/local patches pass through untouched.
 */
export function sanitizeCodexLayerPatch(
  patch: Record<string, unknown>,
  scope: AgentConfigScope,
): SanitizedCodexPatch {
  if (scope !== 'project') return { patch, removedKeys: [] }
  const removedKeys: string[] = []
  const cleanValue = (value: unknown, path: string): unknown => {
    if (value === null || value === undefined || typeof value !== 'object') return value
    if (Array.isArray(value)) {
      return value.map((item, index) => cleanValue(item, `${path}[${index}]`))
    }
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path ? `${path}.${key}` : key
      if (entry !== null && entry !== undefined && isCodexCredentialKey(key)) {
        removedKeys.push(childPath)
        continue
      }
      out[key] = cleanValue(entry, childPath)
    }
    return out
  }
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && value !== undefined && isCodexCredentialKey(key)) {
      removedKeys.push(key)
      continue
    }
    clean[key] = cleanValue(value, key)
  }
  if (removedKeys.length === 0) return { patch, removedKeys: [] }
  return {
    patch: Object.keys(clean).length > 0 ? clean : undefined,
    removedKeys,
  }
}
