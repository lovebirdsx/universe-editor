/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { observableValue } from '@universe-editor/platform'
import type { IAcpSession } from '../../../services/acp/session/acpSessionModel.js'
import type { AcpSessionProviderBindingState } from '../../../services/acp/session/acpSessionProviderBinding.js'
import { SessionProviderPill } from '../SessionProviderPill.js'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function setup(state: AcpSessionProviderBindingState) {
  const session = {
    id: 's1',
    agentId: 'claude-code',
    cwd: 'X:/workspace/app',
    providerBindings: observableValue('test.providerBindings', state),
  } as unknown as IAcpSession
  return render(<SessionProviderPill session={session} />)
}

const ACME: AcpSessionProviderBindingState = {
  status: 'recorded',
  current: {
    kind: 'provider',
    providerId: 'acme',
    protocol: 'anthropic-messages',
    endpointHost: 'gateway.example.com',
    source: { kind: 'layer', layer: 'local' },
  },
  earlier: [],
}

describe('SessionProviderPill', () => {
  it('shows the provider name and expands its provenance on focus', () => {
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')
    expect(trigger.textContent).toBe('acme')

    fireEvent.focus(trigger)

    expect(screen.getByRole('tooltip').textContent).toContain('acme')
    expect(screen.getByRole('tooltip').textContent).toContain('Custom provider')
    expect(screen.getByRole('tooltip').textContent).toContain('Local configuration')
    expect(screen.getByRole('tooltip').textContent).toContain('gateway.example.com')
  })

  it('opens after a hover delay and closes when the pointer leaves', () => {
    vi.useFakeTimers()
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')

    fireEvent.mouseEnter(trigger)
    act(() => vi.advanceTimersByTime(400))
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    fireEvent.mouseLeave(trigger)
    act(() => vi.advanceTimersByTime(150))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('keeps the card pinned after click until Escape', () => {
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')

    fireEvent.click(trigger)
    fireEvent.mouseLeave(trigger)
    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('lets the pointer move from the trigger into the card without closing it', () => {
    vi.useFakeTimers()
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')

    fireEvent.mouseEnter(trigger)
    act(() => vi.advanceTimersByTime(400))
    const card = screen.getByRole('tooltip')

    fireEvent.mouseLeave(trigger)
    act(() => vi.advanceTimersByTime(50))
    fireEvent.mouseEnter(card)
    act(() => vi.advanceTimersByTime(300))
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    fireEvent.mouseLeave(card)
    act(() => vi.advanceTimersByTime(150))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('keeps the card open while focused even if the pointer leaves, and closes on blur', () => {
    vi.useFakeTimers()
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')

    fireEvent.focus(trigger)
    fireEvent.mouseEnter(trigger)
    fireEvent.mouseLeave(trigger)
    act(() => vi.advanceTimersByTime(200))
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    fireEvent.blur(trigger)
    act(() => vi.advanceTimersByTime(150))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('closes a hover card on Escape without swallowing the key', () => {
    vi.useFakeTimers()
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')
    fireEvent.mouseEnter(trigger)
    act(() => vi.advanceTimersByTime(400))
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.dispatchEvent(escape)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(escape.defaultPrevented).toBe(false)
  })

  it('closes a hover card when pressing outside', () => {
    vi.useFakeTimers()
    setup(ACME)
    const trigger = screen.getByTestId('acp-session-provider')
    fireEvent.mouseEnter(trigger)
    act(() => vi.advanceTimersByTime(400))
    expect(screen.queryByRole('tooltip')).not.toBeNull()

    const outside = document.createElement('div')
    document.body.append(outside)
    fireEvent.pointerDown(outside)
    expect(screen.queryByRole('tooltip')).toBeNull()
    outside.remove()
  })

  it('shows earlier bindings without losing the current one', () => {
    setup({
      ...ACME,
      earlier: [
        {
          kind: 'provider',
          providerId: 'old-gateway',
          protocol: 'anthropic-messages',
          source: { kind: 'layer', layer: 'user' },
        },
      ],
    })
    fireEvent.focus(screen.getByTestId('acp-session-provider'))
    expect(screen.getByRole('tooltip').textContent).toContain(
      'Earlier in this session: old-gateway',
    )
  })

  it('names official subscriptions and unmanaged credentials explicitly', () => {
    setup({
      status: 'recorded',
      current: { kind: 'subscription', source: { kind: 'subscription' } },
      earlier: [],
    })
    expect(screen.getByTestId('acp-session-provider').textContent).toBe('Anthropic subscription')

    cleanup()
    setup({
      status: 'recorded',
      current: { kind: 'external', source: { kind: 'unmanaged' } },
      earlier: [],
    })
    expect(screen.getByTestId('acp-session-provider').textContent).toBe('External credential')
  })

  it('does not hide the pill when no binding was recorded', () => {
    setup({ status: 'unrecorded', earlier: [] })
    const trigger = screen.getByTestId('acp-session-provider')
    expect(trigger.textContent).toBe('Provider not recorded')
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip').textContent).toContain(
      'No provider was recorded when this session started.',
    )
  })

  it('marks provisional bindings as not yet used', () => {
    setup({ ...ACME, status: 'provisional' })
    fireEvent.focus(screen.getByTestId('acp-session-provider'))
    expect(screen.getByRole('tooltip').textContent).toContain(
      'Will be used when this session starts',
    )
  })
})
