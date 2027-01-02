/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpSessionProviderBinding — the safe, durable description of which provider an
 *  agent process actually runs against. Captured next to the handshake (not read
 *  from live settings by the UI), so later config edits cannot rewrite history.
 *
 *  Holds no credentials or raw endpoints: the hostname is enough to tell two
 *  bindings apart in the session UI, and the reverse-lookup identity stays in
 *  `providerId`.
 *--------------------------------------------------------------------------------------------*/

import type { AiResolvedProvider, AiWireProtocol } from '@universe-editor/platform'
import { findProviderById } from '../../../../shared/ai/providerDerivation.js'
import type { AgentActiveAuth } from '../../../../shared/ai/agentActiveAuth.js'

export type AcpProviderConfigLayer = 'user' | 'project' | 'local'

export type AcpSessionProviderSource =
  | { readonly kind: 'layer'; readonly layer: AcpProviderConfigLayer }
  | { readonly kind: 'subscription' }
  | { readonly kind: 'unmanaged' }

export interface AcpSessionProviderBinding {
  readonly kind: 'provider' | 'subscription' | 'external'
  /** The provider entry id, for `kind: 'provider'` only. */
  readonly providerId?: string
  readonly protocol?: AiWireProtocol
  /** Host (with port, when present), never a URL with credentials or a query. */
  readonly endpointHost?: string
  readonly source?: AcpSessionProviderSource
}

export interface AcpSessionProviderBindingState {
  /**
   * `provisional`: resolved from current config before the first run; it has not
   * served a request yet. `recorded`: captured at an actual agent bind.
   * `unrecorded`: no safe record exists (old session, or no credential).
   */
  readonly status: 'provisional' | 'recorded' | 'unrecorded'
  readonly current?: AcpSessionProviderBinding
  /** Distinct bindings used before the current one, oldest first. */
  readonly earlier: readonly AcpSessionProviderBinding[]
}

const NO_BINDING: AcpSessionProviderBindingState = { status: 'unrecorded', earlier: [] }

function bindingKey(binding: AcpSessionProviderBinding): string {
  return [
    binding.kind,
    binding.providerId ?? '',
    binding.protocol ?? '',
    binding.endpointHost ?? '',
  ].join('\0')
}

/** Same provider path and endpoint — a config layer move updates the record in place. */
function sameBinding(left: AcpSessionProviderBinding, right: AcpSessionProviderBinding): boolean {
  return bindingKey(left) === bindingKey(right)
}

export function recordProviderBinding(
  history: readonly AcpSessionProviderBinding[],
  next: AcpSessionProviderBinding,
): readonly AcpSessionProviderBinding[] {
  const withoutNext = history.filter((entry) => !sameBinding(entry, next))
  return [...withoutNext, next]
}

export function sessionProviderBindingState(
  recorded: readonly AcpSessionProviderBinding[],
  provisional?: AcpSessionProviderBinding,
): AcpSessionProviderBindingState {
  if (recorded.length > 0) {
    const current = recorded.at(-1)
    if (current === undefined) return NO_BINDING
    return { status: 'recorded', current, earlier: recorded.slice(0, -1) }
  }
  if (provisional !== undefined) return { status: 'provisional', current: provisional, earlier: [] }
  return NO_BINDING
}

export function isSameProviderBinding(
  left: AcpSessionProviderBinding | undefined,
  right: AcpSessionProviderBinding | undefined,
): boolean {
  return left !== undefined && right !== undefined && sameBinding(left, right)
}

/** Safe endpoint label: never includes userinfo, a path or a query string. */
export function providerEndpointHost(url: string | undefined): string | undefined {
  if (url === undefined || url.trim() === '') return undefined
  try {
    const parsed = new URL(url)
    return parsed.host.length > 0 ? parsed.host : undefined
  } catch {
    return undefined
  }
}

/**
 * The highest layer whose addition changed the active auth to the final one.
 * A later layer can deliberately restore an earlier binding (for example by
 * deleting an override), so "first layer that matched" is not the provenance.
 */
export function providerBindingSourceLayer(
  layers: readonly {
    readonly layer: AcpProviderConfigLayer
    readonly activeAuth: AgentActiveAuth
  }[],
  finalAuth: AgentActiveAuth,
): AcpProviderConfigLayer | undefined {
  if (finalAuth.kind !== 'provider' || finalAuth.providerId === undefined) return undefined
  let previous = ''
  let source: AcpProviderConfigLayer | undefined
  for (const step of layers) {
    const key = `${step.activeAuth.kind}\0${step.activeAuth.providerId ?? ''}`
    const finalKey = `provider\0${finalAuth.providerId}`
    if (key !== previous && key === finalKey) source = step.layer
    previous = key
  }
  return source
}

export function providerBindingFromAuth(
  activeAuth: AgentActiveAuth,
  providers: readonly AiResolvedProvider[],
  protocol: AiWireProtocol,
  options: {
    readonly sourceLayer?: AcpProviderConfigLayer
    readonly baseUrl?: string
  },
): AcpSessionProviderBinding | undefined {
  if (activeAuth.kind === 'none') return undefined
  if (activeAuth.kind === 'subscription') {
    return { kind: 'subscription', source: { kind: 'subscription' } }
  }
  if (activeAuth.providerId !== undefined) {
    const provider = findProviderById(providers, activeAuth.providerId)
    if (provider !== undefined) {
      const endpointHost = providerEndpointHost(provider.baseUrl)
      return {
        kind: 'provider',
        providerId: activeAuth.providerId,
        protocol,
        ...(endpointHost !== undefined ? { endpointHost } : {}),
        ...(options.sourceLayer !== undefined
          ? { source: { kind: 'layer', layer: options.sourceLayer } }
          : {}),
      }
    }
  }
  const endpointHost = providerEndpointHost(options.baseUrl)
  return {
    kind: 'external',
    protocol,
    ...(endpointHost !== undefined ? { endpointHost } : {}),
    source: { kind: 'unmanaged' },
  }
}
