/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  providerBindingSourceLayer,
  providerEndpointHost,
  recordProviderBinding,
  sessionProviderBindingState,
  type AcpSessionProviderBinding,
} from '../acpSessionProviderBinding.js'

function provider(
  providerId: string,
  layer: 'user' | 'project' | 'local',
): AcpSessionProviderBinding {
  return {
    kind: 'provider',
    providerId,
    protocol: 'anthropic-messages',
    endpointHost: `${providerId}.example.com`,
    source: { kind: 'layer', layer },
  }
}

describe('providerEndpointHost', () => {
  it('keeps only protocol host and port', () => {
    expect(
      providerEndpointHost('https://user:secret@gateway.example.com:8443/prefix?api_key=ak-1'),
    ).toBe('gateway.example.com:8443')
  })

  it('returns nothing for malformed or empty values', () => {
    expect(providerEndpointHost(undefined)).toBeUndefined()
    expect(providerEndpointHost('')).toBeUndefined()
    expect(providerEndpointHost('not a url')).toBeUndefined()
  })
})

describe('recordProviderBinding', () => {
  it('appends a different binding and makes it current', () => {
    const first = provider('acme', 'user')
    const second = provider('gateway', 'local')
    const recorded = recordProviderBinding([first], second)
    expect(sessionProviderBindingState(recorded)).toEqual({
      status: 'recorded',
      current: second,
      earlier: [first],
    })
  })

  it('updates the same binding in place instead of inventing history', () => {
    const first = provider('acme', 'user')
    const moved = provider('acme', 'local')
    const recorded = recordProviderBinding([first], moved)
    expect(recorded).toEqual([moved])
    expect(sessionProviderBindingState(recorded)).toEqual({
      status: 'recorded',
      current: moved,
      earlier: [],
    })
  })

  it('moves a returning binding to the end without duplicating it', () => {
    const acme = provider('acme', 'user')
    const gateway = provider('gateway', 'local')
    const recorded = recordProviderBinding([acme, gateway], acme)
    expect(recorded.map((entry) => entry.providerId)).toEqual(['gateway', 'acme'])
  })

  it('keeps provisional state out of recorded history', () => {
    expect(sessionProviderBindingState([], provider('acme', 'user'))).toEqual({
      status: 'provisional',
      current: provider('acme', 'user'),
      earlier: [],
    })
  })
})

describe('providerBindingSourceLayer', () => {
  it('uses the layer that last changed the binding into the final provider', () => {
    const layers = [
      { layer: 'user' as const, activeAuth: { kind: 'provider' as const, providerId: 'acme' } },
      { layer: 'project' as const, activeAuth: { kind: 'provider' as const } },
      { layer: 'local' as const, activeAuth: { kind: 'provider' as const, providerId: 'acme' } },
    ]
    expect(providerBindingSourceLayer(layers, { kind: 'provider', providerId: 'acme' })).toBe(
      'local',
    )
  })

  it('does not attribute subscription or external credentials to a config layer', () => {
    expect(providerBindingSourceLayer([], { kind: 'subscription' })).toBeUndefined()
    expect(providerBindingSourceLayer([], { kind: 'provider' })).toBeUndefined()
  })
})
