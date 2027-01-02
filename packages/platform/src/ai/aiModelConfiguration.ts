/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Shape of aiSettings.json and the model-id grammar. A callable model is
 *  identified by `providerId/protocol/channelModel`: the gateway that serves it,
 *  the wire protocol it is reached through, and the name that endpoint expects.
 *  Provider entries themselves live in aiProviderEntry.ts.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../nls/nls.js'
import type { AiModelKnowledge, AiProviderEntry } from './aiProviderEntry.js'
import {
  isAiWireProtocol,
  type AiModelConfiguration,
  type AiModelConfigurationValue,
  type AiModelConfigProperty,
  type AiModelConfigSchema,
  type AiWireProtocol,
} from './aiModelTypes.js'

/** Which active-model slot a selection occupies. */
export type AiActiveModelKind = 'chat' | 'inlineCompletion' | 'commit' | 'sessionTitle'

/** The user's active model selections, persisted in aiSettings.json. */
export interface AiActiveModels {
  readonly chat?: string
  readonly inlineCompletion?: string
  readonly commit?: string
  readonly sessionTitle?: string
}

/** Top-level shape of aiSettings.json. */
export interface AiSettingsFile {
  /** Model knowledge base, keyed by logical model id. Merged over the built-in one. */
  readonly models?: Readonly<Record<string, AiModelKnowledge>>
  readonly providers: readonly AiProviderEntry[]
  /** Per-model user configuration, keyed by full model id. */
  readonly modelSettings?: Readonly<Record<string, AiModelConfiguration>>
  readonly activeModels?: AiActiveModels
  /** Per-agent editor state (authentication choice, model overrides). */
  readonly agentSettings?: Readonly<Record<string, unknown>>
}

/** A candidate provider entry to probe for validity (never persisted as-is). */
export interface AiProviderVerifyInput {
  readonly id: string
  readonly protocol: AiWireProtocol
  readonly baseUrl?: string
  /** Probed in-memory only. */
  readonly apiKey?: string
}

/**
 * Number of probed model ids carried back over IPC. A model list is a discovery
 * aid, not a payload to stream in full — aggregator gateways serve thousands.
 */
export const PROBE_MODEL_CAP = 500

/**
 * Why a probe failed. A code rather than a message: the probe runs in the main
 * process, so localizing there would pin the text to main's locale — the
 * renderer maps this to a message in the locale the user actually sees.
 */
export type AiProviderVerifyCode =
  | 'noProvider'
  | 'unreachable'
  | 'timeout'
  | 'unauthorized'
  | 'serverError'
  | 'httpError'
  | 'noModels'

/** Outcome of probing a candidate entry against its endpoint. */
export interface AiProviderVerifyResult {
  readonly ok: boolean
  /** Total the endpoint reported, even when {@link modelIds} is capped. */
  readonly modelCount: number
  /** Ids enumerated from the endpoint, capped at {@link PROBE_MODEL_CAP}. */
  readonly modelIds?: readonly string[]
  /** Set only when `!ok`. */
  readonly code?: AiProviderVerifyCode
  /** HTTP status when the endpoint answered. Never localized. */
  readonly status?: number
}

/** A model id parsed back into its three segments. */
export interface AiModelRef {
  readonly providerId: string
  readonly protocol: AiWireProtocol
  /** Keeps any remaining '/' — gateways do serve names like 'anthropic/claude-opus'. */
  readonly channelModel: string
}

export function composeModelId(
  providerId: string,
  protocol: AiWireProtocol,
  channelModel: string,
): string {
  return `${providerId}/${protocol}/${channelModel}`
}

/**
 * Parse a model id. The middle segment must be a known protocol, so a stale
 * two-layer id (`type/instance/model`) fails to parse instead of silently
 * resolving to a provider that does not exist.
 */
export function parseModelRef(modelId: string): AiModelRef | undefined {
  const first = modelId.indexOf('/')
  if (first <= 0) return undefined
  const second = modelId.indexOf('/', first + 1)
  if (second <= first + 1) return undefined
  const protocol = modelId.slice(first + 1, second)
  if (!isAiWireProtocol(protocol)) return undefined
  const channelModel = modelId.slice(second + 1)
  if (channelModel === '') return undefined
  return { providerId: modelId.slice(0, first), protocol, channelModel }
}

/** Strip the `providerId/protocol/` prefix back to the wire name the endpoint expects. */
export function bareModelName(
  modelId: string,
  providerId: string,
  protocol: AiWireProtocol,
): string {
  const prefix = `${providerId}/${protocol}/`
  return modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId
}

/**
 * Resolve per-model configuration from a schema and one or more layers in
 * ascending priority (later layers override earlier ones). Values from a layer
 * update only the keys they define, so a workspace override does not erase a
 * global setting it does not mention.
 */
export function resolveModelConfiguration(
  schema: AiModelConfigSchema | undefined,
  ...layers: readonly (AiModelConfiguration | undefined)[]
): AiModelConfiguration {
  const out: Record<string, AiModelConfigurationValue> = {}
  if (schema) {
    for (const [key, prop] of Object.entries(schema)) {
      if (prop.default !== undefined) out[key] = prop.default
    }
  }
  for (const layer of layers) {
    if (!layer) continue
    Object.assign(out, sanitizeModelConfiguration(layer))
  }
  return out
}

const MAX_CONFIGURATION_DEPTH = 16

/**
 * Deep-copy a model-configuration layer, keeping JSON-compatible values only.
 * Objects and arrays pass (e.g. `thinking: { type: 'disabled' }`); non-finite
 * numbers, non-JSON values and prototype-polluting keys are dropped at any depth.
 */
export function sanitizeModelConfiguration(raw: unknown): AiModelConfiguration {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return sanitizeConfigurationObject(raw, 0, new WeakSet())
}

function sanitizeConfigurationObject(
  raw: object,
  depth: number,
  seen: WeakSet<object>,
): Record<string, AiModelConfigurationValue> {
  const out: Record<string, AiModelConfigurationValue> = {}
  if (depth >= MAX_CONFIGURATION_DEPTH || seen.has(raw)) return out
  seen.add(raw)
  try {
    for (const [key, value] of Object.entries(raw)) {
      if (!isSafeConfigurationKey(key)) continue
      const clean = sanitizeConfigurationValue(value, depth + 1, seen)
      if (clean !== undefined) out[key] = clean
    }
  } finally {
    seen.delete(raw)
  }
  return out
}

function sanitizeConfigurationValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): AiModelConfigurationValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (value === null || typeof value !== 'object') return undefined
  if (depth >= MAX_CONFIGURATION_DEPTH || seen.has(value)) return undefined
  if (Array.isArray(value)) {
    seen.add(value)
    try {
      const out: AiModelConfigurationValue[] = []
      for (const item of value) {
        const clean = sanitizeConfigurationValue(item, depth + 1, seen)
        if (clean !== undefined) out.push(clean)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  return sanitizeConfigurationObject(value, depth, seen)
}

function isSafeConfigurationKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

export function buildModelConfigSchema(
  knowledge: AiModelKnowledge,
  base?: AiModelConfigSchema,
): AiModelConfigSchema | undefined {
  const merged: Record<string, AiModelConfigProperty> = { ...base }
  if (knowledge.supportsReasoningEffort?.length) {
    merged.reasoningEffort = {
      type: 'enum',
      enum: [...knowledge.supportsReasoningEffort],
      description: localize('ai.modelSettings.reasoningEffort', 'Reasoning effort level.'),
      group: 'navigation',
    }
  }
  if (knowledge.parameters) {
    for (const [key, prop] of Object.entries(knowledge.parameters)) merged[key] = prop
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}
