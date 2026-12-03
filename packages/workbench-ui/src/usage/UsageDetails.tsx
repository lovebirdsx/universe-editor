import type { ReactNode, Ref } from 'react'
import styles from './UsageDetails.module.css'

export interface UsageWindowData {
  readonly id?: string
  readonly label: string
  readonly usedPercent: number
  readonly resetsAt?: number
}

export interface UsageAmounts {
  readonly currency?: 'USD' | 'CNY' | undefined
  readonly used?: number | undefined
  readonly limit?: number | undefined
  readonly remaining?: number | undefined
}

export interface UsageResetLabels {
  readonly now: string
  readonly minutes: (minutes: number) => string
  readonly hours: (hours: number) => string
  readonly hoursMinutes: (hours: number, minutes: number) => string
  readonly absolute: (time: string) => string
}

export function formatUsageTime(time: number): string {
  return new Date(time).toLocaleString()
}

export function formatUsageRemaining(usedPercent: number): string {
  return `${Math.round(100 - usedPercent)}%`
}

function money(amount: number, currency: UsageAmounts['currency']): string {
  return `${currency === 'CNY' ? '¥' : '$'}${amount.toFixed(2)}`
}

export function formatUsagePrimaryAmount({
  used,
  limit,
  remaining,
  currency,
}: UsageAmounts): string {
  if (remaining !== undefined) return money(remaining, currency)
  if (used === undefined) return '—'
  return limit === undefined
    ? money(used, currency)
    : `${money(used, currency)} / ${money(limit, currency)}`
}

function formatReset(time: number, now: number, labels: UsageResetLabels): string {
  const minutes = Math.round((time - now) / 60_000)
  if (minutes < 1) return labels.now
  if (minutes < 60) return labels.minutes(minutes)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 24) return rest === 0 ? labels.hours(hours) : labels.hoursMinutes(hours, rest)
  return labels.absolute(formatUsageTime(time))
}

function UsageWindow({
  window,
  now,
  labels,
}: {
  window: UsageWindowData
  now: number
  labels: UsageResetLabels
}) {
  const rolledOver = window.resetsAt !== undefined && window.resetsAt <= now
  return (
    <div className={styles['window']} data-testid="acp-usage-window">
      <div className={styles['windowHead']}>
        <span className={styles['windowLabel']}>{window.label}</span>
        <span className={styles['number']}>
          {rolledOver ? '—' : formatUsageRemaining(window.usedPercent)}
        </span>
      </div>
      <div className={styles['progress']} aria-hidden="true">
        <span
          className={styles['progressFill']}
          style={{
            width: rolledOver ? '0%' : `${Math.min(100, Math.max(0, 100 - window.usedPercent))}%`,
          }}
        />
      </div>
      {window.resetsAt !== undefined && (
        <div className={styles['muted']}>{formatReset(window.resetsAt, now, labels)}</div>
      )}
    </div>
  )
}

export function UsageDetailsSurface({
  className,
  surfaceRef,
  label,
  children,
}: {
  className?: string | undefined
  surfaceRef?: Ref<HTMLDivElement> | undefined
  label: string
  children: ReactNode
}) {
  return (
    <div
      ref={surfaceRef}
      className={className ? `${styles['surface']} ${className}` : styles['surface']}
      role="dialog"
      aria-label={label}
      data-testid="acp-usage-popover"
    >
      {children}
    </div>
  )
}

export function UsageDetailsNote({
  children,
  stale,
}: {
  children: ReactNode
  stale?: boolean | undefined
}) {
  return (
    <div className={styles['footerNote']} data-stale={stale ? 'true' : undefined}>
      {children}
    </div>
  )
}

export function UsageDetailsActionRow({
  children,
  action,
  onAction,
  disabled,
  testId,
  icon,
}: {
  children: ReactNode
  action: string
  onAction: () => void
  disabled?: boolean | undefined
  testId: string
  icon: ReactNode
}) {
  return (
    <div className={styles['actionRow']}>
      <span>{children}</span>
      <button
        type="button"
        className={styles['actionButton']}
        disabled={disabled}
        onClick={onAction}
        data-testid={testId}
      >
        {icon}
        {action}
      </button>
    </div>
  )
}

interface UsageDetailsProps {
  readonly title: string
  readonly windows?: readonly UsageWindowData[] | undefined
  readonly now: number
  readonly resetLabels: UsageResetLabels
  readonly footer: ReactNode
}

export function AccountUsageDetails({
  title,
  amounts,
  labels,
  windows,
  now,
  resetLabels,
  footer,
}: UsageDetailsProps & {
  amounts: UsageAmounts
  labels: Readonly<Record<'used' | 'limit' | 'remaining', (amount: string) => string>>
}) {
  return (
    <>
      <div className={styles['header']}>
        <span>{title}</span>
        <span className={styles['number']}>{formatUsagePrimaryAmount(amounts)}</span>
      </div>
      {(['used', 'limit', 'remaining'] as const).map((key) => {
        const amount = amounts[key]
        return amount === undefined ? null : (
          <div key={key} className={styles['amount']}>
            {labels[key](money(amount, amounts.currency))}
          </div>
        )
      })}
      {windows?.map((window, index) => (
        <UsageWindow key={window.id ?? index} window={window} now={now} labels={resetLabels} />
      ))}
      {footer}
    </>
  )
}

export function SubscriptionUsageDetails({
  title,
  windows = [],
  now,
  resetLabels,
  footer,
  empty,
  extra,
}: UsageDetailsProps & {
  empty: string
  extra?: ReactNode
}) {
  return (
    <>
      <div className={styles['header']}>
        <span>{title}</span>
      </div>
      {windows.length === 0 ? (
        <div className={styles['empty']}>{empty}</div>
      ) : (
        windows.map((window, index) => (
          <UsageWindow key={window.id ?? index} window={window} now={now} labels={resetLabels} />
        ))
      )}
      {extra}
      {footer}
    </>
  )
}
