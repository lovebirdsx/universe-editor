import type { MobileAccountUsageEntry } from '@universe-editor/mobile-protocol'
import {
  AccountUsageDetails,
  AnchoredSurface,
  formatUsageTime,
  SubscriptionUsageDetails,
  UsageDetailsActionRow,
  UsageDetailsNote,
  UsageDetailsSurface,
  type UsageResetLabels,
} from '@universe-editor/workbench-ui/usage'
import { RefreshCw } from 'lucide-react'
import { hasAccountUsageWindowReset } from '../state/accountUsageStore.js'
import { strings } from '../strings.js'

const resetLabels: UsageResetLabels = {
  now: strings.sessionAccountUsageResetNow,
  minutes: strings.accountUsageResetMinutes,
  hours: strings.accountUsageResetHours,
  hoursMinutes: strings.sessionAccountUsageResetHoursMinutes,
  absolute: strings.sessionAccountUsageResetAt,
}

const amountLabels = {
  used: strings.sessionAccountUsageAmountUsed,
  limit: strings.sessionAccountUsageAmountLimit,
  remaining: strings.sessionAccountUsageAmountRemaining,
}

const accountTitles = {
  quota: strings.sessionAccountUsageQuota,
  balance: strings.sessionAccountUsageBalance,
  subscription: strings.sessionAccountUsageProviderSubscription,
}

export interface SessionUsagePopoverProps {
  readonly entry: MobileAccountUsageEntry | undefined
  readonly now: number
  readonly online: boolean
  readonly loading: boolean
  readonly failed: boolean
  readonly onRefresh: () => void
}

export function SessionUsagePopover({
  entry,
  now,
  online,
  loading,
  failed,
  onRefresh,
  anchor,
  onClose,
}: SessionUsagePopoverProps & {
  readonly anchor: HTMLButtonElement
  readonly onClose: () => void
}) {
  const reading = entry?.kind === 'unavailable' ? undefined : entry
  const subscription = reading?.source === 'official'
  const notice = !online
    ? reading === undefined
      ? strings.accountUsageOffline
      : strings.accountUsageOfflinePrevious
    : failed
      ? reading === undefined
        ? strings.accountUsageError
        : strings.accountUsagePrevious
      : reading === undefined
        ? loading
          ? strings.accountUsageLoading
          : strings.sessionAccountUsageUnavailable
        : undefined
  const updated =
    reading === undefined
      ? undefined
      : strings.accountUsageUpdatedAt(formatUsageTime(reading.fetchedAt))
  const stale =
    reading !== undefined &&
    (reading.staleAt <= now ||
      reading.windows.some((window) => hasAccountUsageWindowReset(window, now)))
  const updatedLabel = stale ? `${updated} · ${strings.accountUsageStale}` : updated

  return (
    <AnchoredSurface
      anchor={anchor}
      placement="bottom-end"
      offset={4}
      outsidePressEvent="pointerdown"
      fitVisualViewport
      onClose={onClose}
      surfaceProps={{ className: 'session-usage-surface' }}
    >
      <UsageDetailsSurface
        className="session-usage-details"
        label={
          subscription
            ? strings.sessionAccountUsageSubscriptionDetails
            : strings.sessionAccountUsageAccountDetails
        }
      >
        {notice !== undefined && <div role="status">{notice}</div>}
        {reading !== undefined &&
          (subscription ? (
            <SubscriptionUsageDetails
              title={
                reading.planLabel === undefined
                  ? strings.sessionAccountUsageSubscription
                  : strings.sessionAccountUsageSubscriptionPlan(reading.planLabel)
              }
              empty={strings.sessionAccountUsageNoWindows}
              windows={reading.windows}
              now={now}
              resetLabels={resetLabels}
              footer={<UsageDetailsNote stale={stale}>{updatedLabel}</UsageDetailsNote>}
            />
          ) : (
            <AccountUsageDetails
              title={accountTitles[reading.kind]}
              amounts={reading}
              labels={amountLabels}
              windows={reading.windows}
              now={now}
              resetLabels={resetLabels}
              footer={
                <UsageDetailsActionRow
                  action={strings.accountUsageRefresh}
                  disabled={!online || loading}
                  onAction={onRefresh}
                  testId="acp-account-refresh"
                  icon={<RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />}
                >
                  {updatedLabel}
                </UsageDetailsActionRow>
              }
            />
          ))}
        {reading === undefined && online && !loading && (
          <UsageDetailsActionRow
            action={strings.accountUsageRefresh}
            onAction={onRefresh}
            testId="acp-account-refresh"
            icon={<RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />}
          >
            {null}
          </UsageDetailsActionRow>
        )}
      </UsageDetailsSurface>
    </AnchoredSurface>
  )
}
