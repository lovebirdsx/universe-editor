/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Pure layer-merge helpers for the per-directory agent config layers
 *  (user → project → local), shared by the settings UI and ACP consumers.
 *--------------------------------------------------------------------------------------------*/

import type { AgentConfigScope, ClaudeSettings } from '../ipc/claudeConfigService.js'
import type { CodexSettings } from '../ipc/codexConfigService.js'

export type ClaudeConfigLayers = Readonly<Record<AgentConfigScope, ClaudeSettings>>
export type CodexConfigLayers = Readonly<Record<AgentConfigScope, CodexSettings>>

export interface LayeredConfig<T> {
  readonly settings: T
  /**
   * Which layer supplies the effective value for a top-level key; Claude also
   * accepts `env.KEY` for the merged env block.
   */
  sourceOf(key: string): AgentConfigScope | undefined
}

export const EMPTY_CLAUDE_LAYERS: ClaudeConfigLayers = { user: {}, project: {}, local: {} }
export const EMPTY_CODEX_LAYERS: CodexConfigLayers = { user: {}, project: {}, local: {} }

const LAYER_ORDER: readonly AgentConfigScope[] = ['user', 'project', 'local']

function hasOwnValue(record: Record<string, unknown> | undefined, key: string): boolean {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return false
  const value = record[key]
  return value !== undefined && value !== null
}

export function mergeClaudeLayers(layers: ClaudeConfigLayers): LayeredConfig<ClaudeSettings> {
  const out: ClaudeSettings = {}

  for (const scope of LAYER_ORDER) {
    for (const [key, value] of Object.entries(layers[scope])) {
      if (key === 'env' || key === 'availableModels') continue
      if (value !== undefined && value !== null) out[key] = value
    }
  }

  const env: Record<string, string> = {}
  let hasEnv = false
  for (const scope of LAYER_ORDER) {
    const layerEnv = layers[scope].env
    if (!layerEnv || typeof layerEnv !== 'object') continue
    for (const [key, value] of Object.entries(layerEnv)) {
      if (typeof value === 'string') {
        env[key] = value
        hasEnv = true
      }
    }
  }
  if (hasEnv) out.env = env

  const seen = new Set<string>()
  const models: string[] = []
  let hasModels = false
  for (const scope of LAYER_ORDER) {
    const list = layers[scope].availableModels
    if (!Array.isArray(list)) continue
    hasModels = true
    for (const model of list) {
      if (typeof model === 'string' && !seen.has(model)) {
        seen.add(model)
        models.push(model)
      }
    }
  }
  if (hasModels) out.availableModels = models

  const sourceOf = (key: string): AgentConfigScope | undefined => {
    if (key.startsWith('env.')) {
      const envKey = key.slice('env.'.length)
      for (let i = LAYER_ORDER.length - 1; i >= 0; i--) {
        const scope = LAYER_ORDER[i]!
        if (typeof layers[scope].env?.[envKey] === 'string') return scope
      }
      return undefined
    }
    if (key === 'availableModels') {
      for (let i = LAYER_ORDER.length - 1; i >= 0; i--) {
        const scope = LAYER_ORDER[i]!
        if (Array.isArray(layers[scope].availableModels)) return scope
      }
      return undefined
    }
    for (let i = LAYER_ORDER.length - 1; i >= 0; i--) {
      const scope = LAYER_ORDER[i]!
      if (hasOwnValue(layers[scope] as Record<string, unknown>, key)) return scope
    }
    return undefined
  }

  return { settings: out, sourceOf }
}

export function mergeCodexLayers(layers: CodexConfigLayers): LayeredConfig<CodexSettings> {
  const out: CodexSettings = {}
  for (const scope of LAYER_ORDER) {
    for (const [key, value] of Object.entries(layers[scope])) {
      if (value !== undefined && value !== null) out[key] = value
    }
  }

  const sourceOf = (key: string): AgentConfigScope | undefined => {
    for (let i = LAYER_ORDER.length - 1; i >= 0; i--) {
      const scope = LAYER_ORDER[i]!
      if (hasOwnValue(layers[scope] as Record<string, unknown>, key)) return scope
    }
    return undefined
  }

  return { settings: out, sourceOf }
}

/** Layers below the selected one (what a project/local override inherits from). */
export function claudeLayersBelow(
  layers: ClaudeConfigLayers,
  scope: AgentConfigScope,
): ClaudeConfigLayers {
  return {
    user: scope === 'user' ? {} : layers.user,
    project: scope === 'local' ? layers.project : {},
    local: {},
  }
}

export function codexLayersBelow(
  layers: CodexConfigLayers,
  scope: AgentConfigScope,
): CodexConfigLayers {
  return {
    user: scope === 'user' ? {} : layers.user,
    project: scope === 'local' ? layers.project : {},
    local: {},
  }
}
