/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  UsageIndicator — the usage readout in PromptInput's action row, right of the
 *  session timer. Which readout it shows depends on how the session's agent is
 *  authenticated (see `resolveUsageDisplay`):
 *
 *   - an official subscription (claude.ai Pro/Max, ChatGPT Plus/Pro) reports
 *     rate-limit windows, so the collapsed form is the tightest window's
 *     remaining percentage, and the popover breaks every window down with a bar
 *     and a reset time. Codex additionally offers redeeming a rate-limit reset
 *     credit from there. A window past its reset shows "—" instead: the quota
 *     rolled over upstream, so the old percentage is wrong rather than merely
 *     old, and clicking refreshes (waking the agent if it was stopped).
 *   - a provider-declared account usage source shows the authoritative account
 *     number (quota / balance / subscription).
 *   - anything else hides the indicator.
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CircleAlert, Gauge, RefreshCw, TimerReset, Wallet } from 'lucide-react'
import {
  AccountUsageDetails,
  cancelOwnerFrame,
  formatUsagePrimaryAmount,
  formatUsageRemaining as formatRemainingPercent,
  formatUsageTime as formatAbsolute,
  isNodeLike,
  requestOwnerFrame,
  SubscriptionUsageDetails,
  UsageDetailsActionRow,
  UsageDetailsNote,
  UsageDetailsSurface,
  type UsageAmounts,
  type UsageResetLabels,
} from '@universe-editor/workbench-ui'
import {
  constObservable,
  generateUuid,
  IDialogService,
  INotificationService,
  localize,
  Severity,
  type AiAccountUsage,
} from '@universe-editor/platform'
import { useObservable, useOptionalService, useService } from '../useService.js'
import {
  ISubscriptionUsageService,
  type ResetCreditOutcome,
} from '../../services/usage/SubscriptionUsageService.js'
import { IAccountUsageService } from '../../services/usage/AccountUsageService.js'
import {
  hasWindowRolledOver,
  pickTightestWindow,
  resolveUsageDisplay,
  type AccountUsageState,
  type SubscriptionUsageSnapshot,
} from '../../services/usage/subscriptionUsage.js'
import type { IAcpSession } from '../../services/acp/session/acpSessionService.js'
import styles from './agents.module.css'

/** Stable fallbacks so the hooks below stay unconditional when a service is absent. */
const NO_SNAPSHOT = constObservable<SubscriptionUsageSnapshot | undefined>(undefined)
const NO_ACCOUNT = constObservable<AccountUsageState>({ hasSource: false })

/** How often the component re-evaluates staleness while nothing else changes. */
const STALE_RECHECK_MS = 30_000

function accountAmounts(usage: AiAccountUsage): UsageAmounts {
  return {
    currency: usage.currency,
    used: usage.usedUSD,
    limit: usage.limitUSD,
    remaining: usage.remainingUSD,
  }
}

function accountKindLabel(usage: AiAccountUsage): string {
  switch (usage.kind) {
    case 'quota':
      return localize('acp.accountUsage.kind.quota', 'Quota')
    case 'balance':
      return localize('acp.accountUsage.kind.balance', 'Balance')
    case 'subscription':
      return localize('acp.accountUsage.kind.subscription', 'Subscription')
  }
}

function usageResetLabels(): UsageResetLabels {
  return {
    now: localize('acp.subscriptionUsage.resetsNow', 'resetting now'),
    minutes: (minutes) =>
      localize('acp.subscriptionUsage.resetsInMinutes', 'resets in {minutes}m', { minutes }),
    hours: (hours) =>
      localize('acp.subscriptionUsage.resetsInHours', 'resets in {hours}h', { hours }),
    hoursMinutes: (hours, minutes) =>
      localize('acp.subscriptionUsage.resetsInHoursMinutes', 'resets in {hours}h {minutes}m', {
        hours,
        minutes,
      }),
    absolute: (at) => localize('acp.subscriptionUsage.resetsAt', 'resets {at}', { at }),
  }
}

/** "expires in 30m" / "expires in 2h 15m" / "expires in 3d" once far out / "expired". */
function formatExpiresAt(epochMs: number, now: number): string {
  const deltaMs = epochMs - now
  if (deltaMs <= 0) return localize('acp.subscriptionUsage.expired', 'expired')
  // Under a minute there is no useful countdown at the 60s refresh cadence.
  const minutes = Math.max(1, Math.round(deltaMs / 60_000))
  if (minutes < 60) {
    return localize('acp.subscriptionUsage.expiresInMinutes', 'expires in {minutes}m', { minutes })
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest === 0
      ? localize('acp.subscriptionUsage.expiresInHours', 'expires in {hours}h', { hours })
      : localize('acp.subscriptionUsage.expiresInHoursMinutes', 'expires in {hours}h {minutes}m', {
          hours,
          minutes: rest,
        })
  }
  return localize('acp.subscriptionUsage.expiresInDays', 'expires in {days}d', {
    days: Math.floor(minutes / (60 * 24)),
  })
}

export function UsageIndicator({ session }: { session: IAcpSession }) {
  const agentId = session.agentId
  // Credentials — and so both the plan and the account behind them — belong to
  // the host this session's agent runs on, not to the window.
  const authority = session.authority
  const subscription = useOptionalService(ISubscriptionUsageService)
  const account = useOptionalService(IAccountUsageService)

  const snapshotObservable = useMemo(
    () => subscription?.snapshotFor(agentId, authority) ?? NO_SNAPSHOT,
    [subscription, agentId, authority],
  )
  const snapshot = useObservable(snapshotObservable)

  const accountObservable = useMemo(
    () => account?.stateFor(agentId, authority) ?? NO_ACCOUNT,
    [account, agentId, authority],
  )
  const accountState = useObservable(accountObservable)

  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Without a live agent connection nothing pushes a new snapshot, so the "is it
  // still fresh?" answer has to be recomputed on our own clock.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), STALE_RECHECK_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    void subscription?.refresh(agentId, authority)
    void account?.refresh(agentId, authority)
  }, [subscription, account, agentId, authority])

  const display = resolveUsageDisplay({
    snapshot,
    account: accountState,
  })

  if (display === 'hidden') return null

  if (display === 'account' || display === 'unavailable') {
    const forceRefresh = () => void account?.refresh(agentId, authority, { force: true })
    if (display === 'account' && accountState.usage !== undefined) {
      return (
        <AccountIndicator
          agentId={agentId}
          authority={authority}
          usage={accountState.usage}
          onForceRefresh={forceRefresh}
        />
      )
    }
    return <UnavailableIndicator onForceRefresh={forceRefresh} />
  }

  // `display === 'subscription'` implies a snapshot exists.
  const usage = snapshot as SubscriptionUsageSnapshot
  const tightest = pickTightestWindow(usage)
  const stale = subscription?.isStale(usage, now) === true
  // Past its reset the window no longer exists, so its percentage is not merely
  // old but wrong — a placeholder beats a number that reads as current.
  const rolledOver = hasWindowRolledOver(tightest, now)
  // The button shows the bare number (width is tight); the "remaining" reading
  // is spelled out in the tooltip.
  const remaining =
    tightest === undefined || rolledOver ? '—' : formatRemainingPercent(tightest.usedPercent)

  const tooltip = rolledOver
    ? localize(
        'acp.subscriptionUsage.indicator.rolledOver',
        'Subscription usage — the quota reset; click to refresh',
      )
    : stale
      ? localize(
          'acp.subscriptionUsage.indicator.stale',
          'Subscription usage as of {at} — {pct} left — click for details',
          { at: formatAbsolute(usage.fetchedAt), pct: remaining },
        )
      : localize(
          'acp.subscriptionUsage.indicator',
          'Subscription usage — {pct} left — click for details',
          {
            pct: remaining,
          },
        )

  return (
    <div className={styles['usageWrap']}>
      <button
        type="button"
        className={styles['usageIndicator']}
        data-state="ok"
        data-stale={stale || rolledOver ? 'true' : undefined}
        data-tooltip={tooltip}
        onClick={() => {
          if (!open) void subscription?.refresh(agentId, authority, { force: true })
          setNow(Date.now())
          setOpen((v) => !v)
        }}
        data-testid="acp-usage-indicator"
      >
        <Gauge size={13} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles['usageIndicatorText']}>{remaining}</span>
      </button>
      {open ? (
        <SubscriptionUsagePopover
          agentId={agentId}
          authority={authority}
          snapshot={usage}
          stale={stale}
          now={now}
          onDismiss={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

/** Close on an outside click or Escape — shared by both popovers. */
function useDismissOnOutside(onDismiss: () => void) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const doc = containerRef.current?.ownerDocument
    if (!doc) return
    const handlePointer = (ev: MouseEvent) => {
      const el = containerRef.current
      if (!el) return
      if (isNodeLike(ev.target) && el.contains(ev.target)) return
      onDismiss()
    }
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onDismiss()
    }
    const raf = requestOwnerFrame(doc, () => {
      doc.addEventListener('mousedown', handlePointer)
      doc.addEventListener('keydown', handleKey)
    })
    return () => {
      cancelOwnerFrame(raf)
      doc.removeEventListener('mousedown', handlePointer)
      doc.removeEventListener('keydown', handleKey)
    }
  }, [onDismiss])

  return containerRef
}

function AccountIndicator({
  agentId,
  authority,
  usage,
  onForceRefresh,
}: {
  agentId: string
  authority: string | undefined
  usage: AiAccountUsage
  onForceRefresh: () => void
}) {
  const [open, setOpen] = useState(false)

  return (
    <div className={styles['usageWrap']}>
      <button
        type="button"
        className={styles['usageIndicator']}
        data-state="ok"
        data-tooltip={localize('acp.accountUsage.indicator', 'Account usage — click for details')}
        onClick={() => {
          if (!open) onForceRefresh()
          setOpen((v) => !v)
        }}
        data-testid="acp-usage-indicator"
      >
        <Wallet size={13} strokeWidth={1.75} aria-hidden="true" />
        <span className={styles['usageIndicatorText']}>
          {formatUsagePrimaryAmount(accountAmounts(usage))}
        </span>
      </button>
      {open ? (
        <AccountUsagePopover
          agentId={agentId}
          authority={authority}
          usage={usage}
          onDismiss={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}

function UnavailableIndicator({ onForceRefresh }: { onForceRefresh: () => void }) {
  return (
    <button
      type="button"
      className={styles['usageIndicator']}
      data-state="unavailable"
      data-tooltip={localize(
        'acp.accountUsage.unavailable.tooltip',
        'This provider declares an account usage source, but the authoritative number is not available right now. Local estimates are never shown here.',
      )}
      onClick={onForceRefresh}
      data-testid="acp-usage-indicator"
    >
      <CircleAlert size={13} strokeWidth={1.75} aria-hidden="true" />
      <span className={styles['usageIndicatorText']}>
        {localize('acp.accountUsage.unavailable', 'Unavailable')}
      </span>
    </button>
  )
}

function AccountUsagePopover({
  agentId,
  authority,
  usage,
  onDismiss,
}: {
  agentId: string
  authority: string | undefined
  usage: AiAccountUsage
  onDismiss: () => void
}) {
  const containerRef = useDismissOnOutside(onDismiss)
  const account = useService(IAccountUsageService)
  const [refreshing, setRefreshing] = useState(false)
  const now = Date.now()

  const refreshNow = useCallback(async () => {
    setRefreshing(true)
    try {
      await account.refresh(agentId, authority, { force: true })
    } finally {
      setRefreshing(false)
    }
  }, [account, agentId, authority])

  return (
    <UsageDetailsSurface
      surfaceRef={containerRef}
      className={styles['usagePopoverPosition']}
      label={localize('acp.accountUsage.popover', 'Account usage')}
    >
      <AccountUsageDetails
        title={accountKindLabel(usage)}
        amounts={accountAmounts(usage)}
        labels={{
          used: (amount) => localize('acp.accountUsage.used', 'Used: {amount}', { amount }),
          limit: (amount) => localize('acp.accountUsage.limit', 'Limit: {amount}', { amount }),
          remaining: (amount) =>
            localize('acp.accountUsage.remaining', 'Remaining: {amount}', { amount }),
        }}
        windows={usage.windows}
        now={now}
        resetLabels={usageResetLabels()}
        footer={
          <UsageDetailsActionRow
            action={localize('acp.accountUsage.refresh', 'Refresh')}
            disabled={refreshing}
            onAction={() => void refreshNow()}
            testId="acp-account-refresh"
            icon={<RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />}
          >
            {localize('acp.accountUsage.fetchedAt', 'Updated {at}', {
              at: formatAbsolute(usage.fetchedAt),
            })}
          </UsageDetailsActionRow>
        }
      />
    </UsageDetailsSurface>
  )
}

function SubscriptionUsagePopover({
  agentId,
  authority,
  snapshot,
  stale,
  now,
  onDismiss,
}: {
  agentId: string
  authority: string | undefined
  snapshot: SubscriptionUsageSnapshot
  stale: boolean
  now: number
  onDismiss: () => void
}) {
  const containerRef = useDismissOnOutside(onDismiss)
  const subscription = useService(ISubscriptionUsageService)
  const dialog = useService(IDialogService)
  const notification = useService(INotificationService)
  const [redeeming, setRedeeming] = useState(false)

  const availableCredits = snapshot.resetCredits?.availableCount ?? 0

  const redeem = useCallback(async () => {
    const result = await dialog.confirm({
      type: 'warning',
      message: localize('acp.subscriptionUsage.reset.confirm', 'Redeem a rate-limit reset credit?'),
      detail: localize(
        'acp.subscriptionUsage.reset.confirmDetail',
        'This consumes one of your {count} available credits and cannot be undone.',
        { count: availableCredits },
      ),
      primaryButton: localize('acp.subscriptionUsage.reset.confirmButton', 'Redeem'),
    })
    if (!result.confirmed) return

    // One user confirmation = one key. A retry of this same attempt must reuse it,
    // or the retry burns a second credit.
    const idempotencyKey = generateUuid()
    setRedeeming(true)
    let outcome: ResetCreditOutcome
    try {
      outcome = await subscription.consumeResetCredit(agentId, authority, idempotencyKey)
    } finally {
      setRedeeming(false)
    }
    notification.notify(resetCreditNotification(outcome))
  }, [agentId, authority, availableCredits, dialog, notification, subscription])

  return (
    <UsageDetailsSurface
      surfaceRef={containerRef}
      className={styles['usagePopoverPosition']}
      label={localize('acp.subscriptionUsage.popover', 'Subscription usage breakdown')}
    >
      <SubscriptionUsageDetails
        title={
          snapshot.planLabel === undefined
            ? localize('acp.subscriptionUsage.popover.title', 'Subscription usage')
            : localize('acp.subscriptionUsage.popover.titlePlan', 'Subscription usage · {plan}', {
                plan: snapshot.planLabel,
              })
        }
        empty={localize('acp.subscriptionUsage.noWindows', 'No rate-limit windows reported.')}
        windows={snapshot.windows}
        now={now}
        resetLabels={usageResetLabels()}
        extra={
          <>
            {snapshot.extraUsage?.enabled === true ? (
              <UsageDetailsNote>
                {snapshot.extraUsage.usedCredits === undefined
                  ? localize('acp.subscriptionUsage.extraUsage', 'Extra usage: on')
                  : localize(
                      'acp.subscriptionUsage.extraUsageSpend',
                      'Extra usage: {used} / {limit} {currency}',
                      {
                        used: snapshot.extraUsage.usedCredits,
                        limit: snapshot.extraUsage.monthlyLimit ?? '—',
                        currency: snapshot.extraUsage.currency ?? '',
                      },
                    )}
              </UsageDetailsNote>
            ) : null}

            {snapshot.resetCredits !== undefined ? (
              <UsageDetailsActionRow
                action={localize('acp.subscriptionUsage.reset.action', 'Reset limit')}
                disabled={availableCredits <= 0 || redeeming}
                onAction={() => void redeem()}
                testId="acp-usage-reset-credit"
                icon={<TimerReset size={12} strokeWidth={1.75} aria-hidden="true" />}
              >
                {snapshot.resetCredits.earliestExpiresAt === undefined
                  ? localize('acp.subscriptionUsage.resetCredits', 'Reset credits: {count}', {
                      count: availableCredits,
                    })
                  : localize(
                      'acp.subscriptionUsage.resetCreditsExpiring',
                      'Reset credits: {count} · {when}',
                      {
                        count: availableCredits,
                        when: formatExpiresAt(snapshot.resetCredits.earliestExpiresAt, now),
                      },
                    )}
              </UsageDetailsActionRow>
            ) : null}
          </>
        }
        footer={
          <UsageDetailsNote stale={stale}>
            {stale
              ? localize('acp.subscriptionUsage.staleFooter', 'Data as of {at} (no live session)', {
                  at: formatAbsolute(snapshot.fetchedAt),
                })
              : localize('acp.subscriptionUsage.freshFooter', 'Updated {at}', {
                  at: formatAbsolute(snapshot.fetchedAt),
                })}
          </UsageDetailsNote>
        }
      />
    </UsageDetailsSurface>
  )
}

function resetCreditNotification(outcome: ResetCreditOutcome): {
  severity: Severity
  message: string
} {
  switch (outcome) {
    case 'reset':
      return {
        severity: Severity.Info,
        message: localize('acp.subscriptionUsage.reset.done', 'Rate limit reset.'),
      }
    // The credit was already spent on this attempt — treat it as success rather
    // than tempting the user into a second redemption.
    case 'alreadyRedeemed':
      return {
        severity: Severity.Info,
        message: localize(
          'acp.subscriptionUsage.reset.alreadyRedeemed',
          'That reset credit was already redeemed.',
        ),
      }
    case 'nothingToReset':
      return {
        severity: Severity.Info,
        message: localize(
          'acp.subscriptionUsage.reset.nothingToReset',
          'No rate limit is currently hit — nothing to reset.',
        ),
      }
    case 'noCredit':
      return {
        severity: Severity.Warning,
        message: localize(
          'acp.subscriptionUsage.reset.noCredit',
          'No reset credit is available on this account.',
        ),
      }
    case 'unavailable':
      return {
        severity: Severity.Warning,
        message: localize(
          'acp.subscriptionUsage.reset.unavailable',
          'No live agent session to redeem through — send a message first.',
        ),
      }
    case 'failed':
      return {
        severity: Severity.Error,
        message: localize('acp.subscriptionUsage.reset.failed', 'Failed to redeem the credit.'),
      }
  }
}
