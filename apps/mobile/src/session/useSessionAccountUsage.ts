import { useEffect, useReducer, useRef, useSyncExternalStore } from 'react'
import type { MobileAccountUsageEntry } from '@universe-editor/mobile-protocol'
import { findAccountUsageEntry } from '../state/accountUsageStore.js'
import type { MobileClient } from '../state/mobileClient.js'
import { useStore } from '../state/useStore.js'

type ReadTrigger = 'view' | 'deadline' | 'turn'

function isVisible(): boolean {
  return document.visibilityState !== 'hidden'
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function usageDeadlines(entry: MobileAccountUsageEntry | undefined): readonly number[] {
  if (entry === undefined || entry.kind === 'unavailable') return []
  return [
    entry.staleAt,
    ...entry.windows.flatMap(({ resetsAt }) => (resetsAt === undefined ? [] : [resetsAt])),
  ]
}

export function useSessionAccountUsage(
  client: MobileClient,
  sessionKey: string,
  accountKey: string | undefined,
  status: string | undefined,
  online: boolean,
  detailsOpen: boolean,
) {
  const { result, loading, failed } = useStore(client.getAccountUsageStore())
  const entry = accountKey === undefined ? undefined : findAccountUsageEntry(result, accountKey)
  const visible = useSyncExternalStore(subscribeVisibility, isVisible)
  const readKey = online && visible && status !== 'connecting' ? accountKey : undefined
  const requestRead = useRef<((trigger: ReadTrigger) => void) | undefined>(undefined)
  const previous = useRef({ client, sessionKey, accountKey, status })
  const [, tick] = useReducer((revision: number) => revision + 1, 0)

  useEffect(() => {
    if (readKey === undefined) return
    let retry: number | undefined
    let afterTurn = false

    const request = (trigger: ReadTrigger): void => {
      if (!isVisible()) return
      afterTurn ||= trigger === 'turn'
      if (retry !== undefined) return
      const delay = client.ensureAccountUsage(readKey, { afterTurn })
      if (delay === undefined || trigger === 'view') {
        afterTurn = false
        return
      }
      retry = window.setTimeout(() => {
        retry = undefined
        if (isVisible()) client.ensureAccountUsage(readKey, { afterTurn })
        afterTurn = false
      }, delay)
    }

    requestRead.current = request
    request('view')
    return () => {
      requestRead.current = undefined
      window.clearTimeout(retry)
    }
  }, [client, readKey, sessionKey])

  useEffect(() => {
    const prior = previous.current
    previous.current = { client, sessionKey, accountKey, status }
    if (
      prior.client === client &&
      prior.sessionKey === sessionKey &&
      prior.accountKey === accountKey &&
      prior.status === 'running' &&
      (status === 'idle' || status === 'errored')
    ) {
      requestRead.current?.('turn')
    }
  }, [client, sessionKey, accountKey, status])

  useEffect(() => {
    if (detailsOpen) requestRead.current?.('view')
  }, [detailsOpen])

  useEffect(() => {
    if (!detailsOpen || !visible) return
    const timer = window.setInterval(tick, 30_000)
    return () => window.clearInterval(timer)
  }, [detailsOpen, visible])

  useEffect(() => {
    if (!visible) return
    const deadlines = [...new Set(usageDeadlines(entry))].sort((a, b) => a - b)
    let checkedAt = client.serverNow()
    let timer: number | undefined
    const schedule = (): void => {
      // Ignore boundaries already passed when this snapshot arrived, including stale replies.
      const next = deadlines.find((deadline) => deadline > checkedAt)
      if (next === undefined) return
      timer = window.setTimeout(
        () => {
          const now = client.serverNow()
          if (now >= next) {
            checkedAt = now
            tick()
            requestRead.current?.('deadline')
          }
          schedule()
        },
        Math.min(2_147_483_647, Math.max(0, next - client.serverNow())),
      )
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [client, entry, visible])

  return { entry, now: client.serverNow(), loading, failed }
}
