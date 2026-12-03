import { useRef } from 'react'
import type {
  MobileAccountUsageEntry,
  MobileAccountUsageWindow,
} from '@universe-editor/mobile-protocol'
import { CircleAlert, Gauge, Wallet } from 'lucide-react'
import { hasAccountUsageWindowReset } from '../state/accountUsageStore.js'
import { strings } from '../strings.js'
import { SessionUsagePopover, type SessionUsagePopoverProps } from './SessionUsagePopover.js'

type UsageReading = Exclude<MobileAccountUsageEntry, { kind: 'unavailable' }>

function tightestWindow(windows: readonly MobileAccountUsageWindow[]) {
  let tightest: MobileAccountUsageWindow | undefined
  for (const window of windows) {
    if (tightest === undefined || window.usedPercent > tightest.usedPercent) tightest = window
  }
  return tightest
}

function providerDisplay(entry: UsageReading) {
  const { remaining, used, limit } = entry
  const symbol = entry.currency === 'CNY' ? '¥' : '$'
  const money = (value: number): string => `${symbol}${value.toFixed(2)}`
  if (remaining !== undefined) {
    const value = money(remaining)
    const label =
      entry.kind === 'balance' ? strings.accountUsageBalance : strings.accountUsageRemaining
    return { value, detail: `${label} ${value}` }
  }
  if (used !== undefined) {
    const value = limit === undefined ? money(used) : `${money(used)} / ${money(limit)}`
    return { value, detail: `${strings.accountUsageUsed} ${value}` }
  }
  return { value: '—', detail: strings.accountUsageUnavailable }
}

function subscriptionDisplay(entry: UsageReading, now: number) {
  const window = tightestWindow(entry.windows)
  if (window === undefined) return { value: '—', detail: strings.accountUsageUnavailable }
  if (hasAccountUsageWindowReset(window, now)) {
    return { value: '—', detail: `${window.label} · ${strings.accountUsageResetElapsed}` }
  }
  const remaining = String(Math.round(100 - window.usedPercent))
  return {
    value: `${remaining}%`,
    detail: `${window.label} ${strings.accountUsageWindowRemaining(remaining)}`,
  }
}

export interface SessionAccountUsageProps {
  readonly now: number
  readonly entry: MobileAccountUsageEntry | undefined
  readonly online: boolean
  readonly onOpen: () => void
  readonly details?: Omit<SessionUsagePopoverProps, 'entry' | 'now' | 'online'> & {
    readonly onClose: () => void
  }
}

export function SessionAccountUsage({
  now,
  entry,
  online,
  onOpen,
  details,
}: SessionAccountUsageProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const reading = entry?.kind === 'unavailable' ? undefined : entry
  const official = reading?.source === 'official'
  const Icon = reading === undefined ? CircleAlert : official ? Gauge : Wallet
  const { detail, value } =
    reading === undefined
      ? { value: '—', detail: strings.accountUsageUnavailable }
      : official
        ? subscriptionDisplay(reading, now)
        : providerDisplay(reading)
  const stale =
    reading !== undefined &&
    (reading.staleAt <= now ||
      reading.windows.some((window) => hasAccountUsageWindowReset(window, now)))
  const notice = !online
    ? strings.sessionAccountUsageOffline
    : stale
      ? strings.accountUsageStale
      : undefined
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="session-account-usage"
        aria-label={strings.sessionAccountUsageLabel(
          notice === undefined ? detail : `${detail} · ${notice}`,
        )}
        aria-haspopup="dialog"
        aria-expanded={details !== undefined}
        onClick={details?.onClose ?? onOpen}
      >
        <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
        <span className="session-account-usage__value">{value}</span>
      </button>
      {details !== undefined && buttonRef.current !== null && (
        <SessionUsagePopover
          {...details}
          entry={entry}
          now={now}
          online={online}
          anchor={buttonRef.current}
        />
      )}
    </>
  )
}
