/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Vendor-neutral data structures for the AI model service. Distilled from
 *  VSCode's ILanguageModelChatMetadata / IChatMessage, stripped of extension /
 *  chat business fields, keeping an extensible skeleton.
 *--------------------------------------------------------------------------------------------*/

import type { AiModelPricing, AiPricingOrigin } from './aiModelPricing.js'

export const AI_WIRE_PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'ollama',
] as const

/** Wire protocol a model is reached through. A gateway may translate one model into several. */
export type AiWireProtocol = (typeof AI_WIRE_PROTOCOLS)[number]

export function isAiWireProtocol(value: string): value is AiWireProtocol {
  return (AI_WIRE_PROTOCOLS as readonly string[]).includes(value)
}

/** Self-describing model metadata, so consumers can pick a model by capability. */
export interface AiModelMetadata {
  /** Globally unique id, three-segment `providerId/protocol/channelModel`. */
  readonly id: string
  /** Provider entry serving this model (first segment of the id). */
  readonly providerId: string
  /** Protocol this model is reached through (second segment of the id). */
  readonly protocol: AiWireProtocol
  /** Wire name the endpoint expects (third segment of the id). */
  readonly channelModel: string
  /** Real vendor from the knowledge base, e.g. 'anthropic'. Undefined for an unknown model. */
  readonly vendor?: string
  /** Display name. */
  readonly name: string
  /** Family groups versions of the same model, e.g. 'gpt-4o'. */
  readonly family: string
  readonly version?: string
  readonly maxInputTokens: number
  readonly maxOutputTokens: number
  readonly capabilities: AiModelCapabilities
  /** Per-model configurable parameters, surfaced in the picker / management UI. */
  readonly configurationSchema?: AiModelConfigSchema
  /** Effective rate, resolved from the provider's declared pricingSource only. */
  readonly pricing?: AiModelPricing
  readonly pricingOrigin?: AiPricingOrigin
}

/**
 * `openai-responses` is an agent-only stub: it is listed in the management UI so
 * the user can see what a provider offers, but the editor must never call it.
 */
export function isEditorSelectable(model: { readonly protocol: AiWireProtocol }): boolean {
  return model.protocol !== 'openai-responses'
}

/**
 * Lightweight per-model configuration schema (distilled from VSCode's
 * `configurationSchema`). Each property describes one tunable request parameter.
 */
export type AiModelConfigSchema = Readonly<Record<string, AiModelConfigProperty>>

export interface AiModelConfigProperty {
  readonly type: 'string' | 'number' | 'boolean' | 'enum'
  /** Allowed values when `type` is 'enum'. */
  readonly enum?: readonly string[]
  readonly default?: string | number | boolean
  readonly description?: string
  /** 'navigation' hints the UI to surface this property in the picker's main area. */
  readonly group?: 'navigation'
}

/** A JSON-compatible model configuration value: scalars, nested objects and arrays. */
export type AiModelConfigurationValue =
  | string
  | number
  | boolean
  | readonly AiModelConfigurationValue[]
  | { readonly [key: string]: AiModelConfigurationValue }

/** Resolved per-model configuration values (schema default → user settings). */
export type AiModelConfiguration = Readonly<Record<string, AiModelConfigurationValue>>

export interface AiModelCapabilities {
  readonly streaming: boolean
  readonly vision?: boolean
  /** Prompt caching. Lost when a gateway translates the model into another protocol. */
  readonly promptCaching?: boolean
  /** Reserved; tool calling is not implemented this iteration. */
  readonly toolCalling?: boolean
}

export const enum AiMessageRole {
  System = 0,
  User = 1,
  Assistant = 2,
}

export interface AiMessage {
  readonly role: AiMessageRole
  readonly content: readonly AiMessagePart[]
}

export type AiMessagePart =
  | { readonly type: 'text'; readonly value: string }
  // Reserved for vision. `data` is a Uint8Array in-process; crossing IPC needs a
  // serializable form (see shared/ipc/aiModelService DTO conversion).
  | { readonly type: 'image'; readonly mimeType: string; readonly data: Uint8Array }

/**
 * What a request is for. Surfaced in the AI debug recorder so each recorded call
 * is attributable to the feature that issued it. Carried on {@link AiRequestOptions}
 * and threaded transparently through every transport boundary.
 */
export type AiRequestPurpose =
  | 'chat'
  | 'inline-completion'
  | 'next-edit-suggestion'
  | 'session-title'
  | 'commit'
  | 'extension'

/** Per-request options that override the merged defaults for a single call. */
export interface AiRequestOptions {
  readonly modelId: string
  readonly temperature?: number
  readonly maxTokens?: number
  readonly stop?: readonly string[]
  /** Resolved per-model configuration (schema default → user settings) for this model. */
  readonly modelConfiguration?: AiModelConfiguration
  /** Vendor-specific extras passed through to the provider after config merge. */
  readonly extra?: Readonly<Record<string, unknown>>
  /** Feature that issued this request; used to attribute debug recordings. */
  readonly purpose?: AiRequestPurpose
  /** Free-form sub-label (e.g. an extension id) shown alongside the purpose. */
  readonly debugLabel?: string
}

/** Smallest unit of a streamed response; this is what crosses the IPC boundary. */
export type AiResponseChunk =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'usage'; readonly inputTokens: number; readonly outputTokens: number }
// Future: 'tool_use' | 'thinking' …

/** Select a model by condition instead of hardcoding an id. */
export interface AiModelSelector {
  readonly vendor?: string
  readonly family?: string
  readonly id?: string
  readonly capabilities?: Partial<AiModelCapabilities>
}

/** Coarse error classification a provider maps HTTP failures onto. */
export const enum AiErrorCode {
  ProviderUnavailable = 'providerUnavailable',
  ModelNotFound = 'modelNotFound',
  ConfigurationRequired = 'configurationRequired',
  NoPermission = 'noPermission',
  Unauthorized = 'unauthorized',
  RateLimited = 'rateLimited',
  QuotaExceeded = 'quotaExceeded',
  /** The model hit its output limit before producing usable content (e.g. reasoning consumed the whole budget). */
  OutputLimit = 'outputLimit',
  NetworkError = 'networkError',
  Canceled = 'canceled',
  Unknown = 'unknown',
}

/** Error carrying an {@link AiErrorCode}, so consumers can give targeted feedback. */
export class AiError extends Error {
  /** HTTP status when the endpoint answered, so callers can classify further. */
  readonly status?: number

  constructor(
    readonly code: AiErrorCode,
    message: string,
    status?: number,
  ) {
    super(message)
    this.name = 'AiError'
    if (status !== undefined) this.status = status
  }
}

export function getAiErrorCode(error: unknown): AiErrorCode | undefined {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' ? (code as AiErrorCode) : undefined
}
