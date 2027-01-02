/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  SessionProviderPill — the provider that actually served this session, shown
 *  beside the working-directory pill. The label is the conclusion; hover/focus
 *  reveals where the binding came from, and click pins the card.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Server } from 'lucide-react'
import { localize, type IObservable } from '@universe-editor/platform'
import { AnchoredSurface } from '@universe-editor/workbench-ui'
import type { IAcpSession } from '../../services/acp/session/acpSessionModel.js'
import type {
  AcpSessionProviderBinding,
  AcpSessionProviderBindingState,
} from '../../services/acp/session/acpSessionProviderBinding.js'
import { useObservable } from '../useService.js'
import styles from './agents.module.css'

const HOVER_OPEN_DELAY_MS = 350
const HOVER_CLOSE_DELAY_MS = 100

export function SessionProviderPill({ session }: { session: IAcpSession }) {
  const bindings = session.providerBindings
  if (bindings === undefined) return null
  return <BoundProviderPill session={session} bindings={bindings} />
}

function BoundProviderPill({
  session,
  bindings,
}: {
  session: IAcpSession
  bindings: IObservable<AcpSessionProviderBindingState>
}) {
  const state = useObservable(bindings)
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)
  const pinnedRef = useRef(false)
  const cardId = useId()

  const clearShowTimer = useCallback(() => {
    if (showTimer.current !== null) clearTimeout(showTimer.current)
    showTimer.current = null
  }, [])

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current !== null) clearTimeout(hideTimer.current)
    hideTimer.current = null
  }, [])

  const clearTimers = useCallback(() => {
    clearShowTimer()
    clearHideTimer()
  }, [clearShowTimer, clearHideTimer])

  useEffect(() => () => clearTimers(), [clearTimers])

  const close = useCallback(() => {
    clearTimers()
    pinnedRef.current = false
    setPinned(false)
    setOpen(false)
  }, [clearTimers])

  const scheduleHide = useCallback(() => {
    clearHideTimer()
    if (pinnedRef.current || focusedRef.current || hoveredRef.current) return
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null
      if (!pinnedRef.current && !focusedRef.current && !hoveredRef.current) setOpen(false)
    }, HOVER_CLOSE_DELAY_MS)
  }, [clearHideTimer])

  const handleHoverEnter = useCallback(() => {
    hoveredRef.current = true
    clearHideTimer()
    if (open) return
    if (showTimer.current !== null) return
    showTimer.current = setTimeout(() => {
      showTimer.current = null
      if (hoveredRef.current || focusedRef.current || pinnedRef.current) setOpen(true)
    }, HOVER_OPEN_DELAY_MS)
  }, [open, clearHideTimer])

  const handleHoverLeave = useCallback(() => {
    hoveredRef.current = false
    scheduleHide()
  }, [scheduleHide])

  // Hover cards do not own Escape globally: close on Escape without preventing
  // the default action or stopping propagation, and dismiss on outside press.
  // A pinned card is a real popover and lets AnchoredSurface own both.
  useEffect(() => {
    if (!open || pinned) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (
        triggerRef.current?.contains(target) ||
        document.getElementById(cardId)?.contains(target)
      ) {
        return
      }
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, pinned, cardId, close])

  const label = providerBindingLabel(state, session.agentId)

  return (
    <span className={styles['providerPillAnchor']}>
      <button
        ref={triggerRef}
        type="button"
        className={styles['sessionProviderPill']}
        data-testid="acp-session-provider"
        aria-label={localize('acp.session.provider.trigger', 'Provider: {provider}', {
          provider: label,
        })}
        aria-describedby={open ? cardId : undefined}
        aria-expanded={open}
        onMouseEnter={handleHoverEnter}
        onMouseLeave={handleHoverLeave}
        onFocus={() => {
          focusedRef.current = true
          clearTimers()
          setOpen(true)
        }}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null
          if (
            next !== null &&
            (triggerRef.current?.contains(next) || document.getElementById(cardId)?.contains(next))
          ) {
            return
          }
          focusedRef.current = false
          scheduleHide()
        }}
        onClick={() => {
          clearTimers()
          if (pinnedRef.current) {
            close()
            return
          }
          pinnedRef.current = true
          setPinned(true)
          setOpen(true)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }}
      >
        <Server size={12} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles['sessionMetaPillLabel']}>{label}</span>
      </button>
      {open && triggerRef.current !== null ? (
        <AnchoredSurface
          anchor={triggerRef.current}
          placement="bottom-start"
          offset={4}
          {...(pinned ? { onClose: close } : {})}
          surfaceProps={{
            id: cardId,
            role: 'tooltip',
            className: styles['providerBindingCard']!,
            onMouseEnter: handleHoverEnter,
            onMouseLeave: handleHoverLeave,
          }}
        >
          <ProviderBindingCard state={state} agentId={session.agentId} cwd={session.cwd} />
        </AnchoredSurface>
      ) : null}
    </span>
  )
}

export function providerBindingLabel(
  state: AcpSessionProviderBindingState,
  agentId: string,
): string {
  const binding = state.current
  if (state.status === 'unrecorded' || binding === undefined) {
    return localize('acp.session.provider.unrecorded', 'Provider not recorded')
  }
  return bindingName(binding, agentId)
}

function bindingName(binding: AcpSessionProviderBinding, agentId: string): string {
  if (binding.kind === 'provider') {
    return (
      binding.providerId ?? localize('acp.session.provider.unrecorded', 'Provider not recorded')
    )
  }
  if (binding.kind === 'external') {
    return localize('acp.session.provider.external', 'External credential')
  }
  if (agentId === 'claude-code') {
    return localize('acp.session.provider.subscription.anthropic', 'Anthropic subscription')
  }
  if (agentId === 'codex') {
    return localize('acp.session.provider.subscription.openai', 'OpenAI subscription')
  }
  return localize('acp.session.provider.subscription', 'Official subscription')
}

function ProviderBindingCard({
  state,
  agentId,
  cwd,
}: {
  state: AcpSessionProviderBindingState
  agentId: string
  cwd: string | undefined
}) {
  const binding = state.current
  const heading =
    binding === undefined
      ? localize('acp.session.provider.unrecorded', 'Provider not recorded')
      : bindingName(binding, agentId)

  return (
    <div className={styles['providerBindingCardBody']}>
      <div className={styles['providerBindingCardTitle']}>{heading}</div>
      {state.status === 'unrecorded' || binding === undefined ? (
        <div className={styles['providerBindingCardMuted']}>
          {localize(
            'acp.session.provider.unrecordedDetail',
            'No provider was recorded when this session started.',
          )}
        </div>
      ) : (
        <>
          <div className={styles['providerBindingCardMuted']}>
            {state.status === 'provisional'
              ? localize(
                  'acp.session.provider.provisional',
                  'Will be used when this session starts',
                )
              : localize('acp.session.provider.recorded', 'Used by this session')}
            {' · '}
            {bindingTypeLabel(binding)}
          </div>
          <div className={styles['providerBindingCardSeparator']} />
          <div className={styles['providerBindingCardMuted']}>
            {bindingSourceDetail(binding, cwd)}
          </div>
          {binding.kind !== 'subscription' && connectionLabel(binding) !== undefined ? (
            <div className={styles['providerBindingCardConnection']}>
              {connectionLabel(binding)}
            </div>
          ) : null}
          {state.earlier.length > 0 ? (
            <div className={styles['providerBindingCardEarlier']}>
              {localize('acp.session.provider.earlier', 'Earlier in this session: {providers}', {
                providers: state.earlier.map((entry) => bindingName(entry, agentId)).join(' → '),
              })}
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

function bindingTypeLabel(binding: AcpSessionProviderBinding): string {
  if (binding.kind === 'provider') {
    return localize('acp.session.provider.type.custom', 'Custom provider')
  }
  if (binding.kind === 'external') {
    return localize('acp.session.provider.type.external', 'Credential not managed by the editor')
  }
  return localize('acp.session.provider.type.subscription', 'Official subscription')
}

function bindingSourceDetail(binding: AcpSessionProviderBinding, cwd: string | undefined): string {
  if (binding.kind === 'subscription') {
    return localize('acp.session.provider.source.login', 'Official login on this host')
  }
  if (binding.kind === 'external') {
    return localize('acp.session.provider.source.unmanaged', 'Credential not managed by the editor')
  }
  if (binding.source?.kind !== 'layer') {
    return localize('acp.session.provider.source.unknown', 'Configuration source not recorded')
  }
  const layer =
    binding.source.layer === 'user'
      ? localize('acp.session.provider.source.user', 'User')
      : binding.source.layer === 'project'
        ? localize('acp.session.provider.source.project', 'Project')
        : localize('acp.session.provider.source.local', 'Local')
  if (binding.source.layer === 'user' || cwd === undefined) {
    return localize('acp.session.provider.source.layer', 'From {layer} configuration', { layer })
  }
  return localize(
    'acp.session.provider.source.layerWithCwd',
    'From {layer} configuration · {cwd}',
    {
      layer,
      cwd,
    },
  )
}

function connectionLabel(binding: AcpSessionProviderBinding): string | undefined {
  if (binding.protocol === undefined && binding.endpointHost === undefined) return undefined
  if (binding.protocol !== undefined && binding.endpointHost !== undefined) {
    return `${binding.protocol} · ${binding.endpointHost}`
  }
  return binding.protocol ?? binding.endpointHost
}
