/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Auto-recovery shared primitives: the observable state the UI renders
 *  (retry / reconnect progress, countdown, exhausted), the backoff schedule,
 *  and a small tracker that owns the pending-attempt timer so both recovery
 *  tiers (in-place prompt retry on the session, service-driven reconnect)
 *  share one cancellation + countdown implementation.
 *
 *  Two tiers produce these states:
 *    - `retrying`    — the connection is alive but the turn failed transiently
 *                      (429 / overloaded / 5xx / an upstream gateway policy
 *                      rejection); the session re-dispatches the prompt after a
 *                      backoff — seconds for a blip, minutes for a rate limit or
 *                      a gateway project-pool outage (see {@link retryBudgetFor}).
 *    - `reconnecting`— the agent process died (or stalled); the service is
 *                      re-handshaking (spawn + session/resume) in place.
 *    - `exhausted`   — automatic attempts ran out; the timeline shows the
 *                      error and the UI offers a manual retry.
 *--------------------------------------------------------------------------------------------*/

import { observableValue, type ISettableObservable } from '@universe-editor/platform'
import type { AcpErrorVerdict } from './acpErrorClassify.js'

export type AcpRecoveryPhase = 'retrying' | 'reconnecting' | 'exhausted'

export interface AcpRecoveryState {
  readonly phase: AcpRecoveryPhase
  /** 1-based attempt currently in flight (or scheduled). */
  readonly attempt: number
  readonly maxAttempts: number
  /**
   * Short machine-ish reason for display/telemetry. A stable token where the UI
   * branches on it (`rate_limited`, `restart`, `wake`, `crash`), otherwise the
   * classifier's kind (e.g. `http_503`).
   */
  readonly reason: string
  /**
   * Epoch ms when the next attempt fires; drives the UI countdown. Absent while
   * the scheduled attempt is already on the wire (and in terminal states), so
   * the UI shows no countdown there.
   */
  readonly nextAttemptAt?: number
}

/**
 * Max automatic attempts for an in-place retry on the `transient` schedule, and
 * for one reconnect episode (the service drives that tier). Both want the same
 * few-second patience — do not raise this to lengthen a longer retry tier,
 * which has its own constant ({@link RATE_LIMIT_MAX_ATTEMPTS} /
 * {@link UPSTREAM_POLICY_MAX_ATTEMPTS}).
 */
export const MAX_RECOVERY_ATTEMPTS = 3

/** In-place retry budget: which backoff schedule, and how many attempts it allows. */
export type AcpRetryProfile = 'transient' | 'rate_limit' | 'upstream_policy'

export interface AcpRetryBudget {
  readonly profile: AcpRetryProfile
  readonly maxAttempts: number
}

/**
 * Budget for an error that may be retried in place; `undefined` = do not retry.
 * The verdict (not just its class) picks the schedule: a throttle and a gateway
 * policy rejection both need a different order of magnitude than a blip, and
 * they differ from each other — codex's own retry loop exhausts itself within
 * seconds, while the gateway's project pool can stay unhealthy for tens of
 * minutes. Only the exact `upstream_policy` kind gets the long gateway budget;
 * every other transient failure keeps the few-second one.
 */
export function retryBudgetFor(verdict: AcpErrorVerdict): AcpRetryBudget | undefined {
  if (verdict.cls === 'rate_limited') {
    return { profile: 'rate_limit', maxAttempts: RATE_LIMIT_MAX_ATTEMPTS }
  }
  if (verdict.cls !== 'transient') return undefined
  if (verdict.kind === 'upstream_policy') {
    return { profile: 'upstream_policy', maxAttempts: UPSTREAM_POLICY_MAX_ATTEMPTS }
  }
  return { profile: 'transient', maxAttempts: MAX_RECOVERY_ATTEMPTS }
}

/** Attempts allowed for one rate-limit episode (7 waits, 8 turns on the wire). */
export const RATE_LIMIT_MAX_ATTEMPTS = 8

/**
 * Attempts allowed for one upstream-gateway policy-rejection episode (7 waits,
 * 8 turns on the wire). Each attempt can itself run for minutes before the
 * gateway answers, so the outage window — not the backoff — is what exhausts a
 * short budget; 3 attempts covered only ~15–18 minutes of a real 33-minute
 * episode, forcing two manual retries.
 */
export const UPSTREAM_POLICY_MAX_ATTEMPTS = 8

/** Backoff per attempt (index 0 = wait before attempt 2); the last entry clamps. */
const BACKOFF_MS: Record<AcpRetryProfile, readonly number[]> = {
  transient: [2_000, 8_000, 20_000],
  // Same first two hops as `transient`: a one-off gateway rejection usually
  // clears in seconds. The long tail rides out a project-pool outage measured
  // in tens of minutes (waits total 2+8+20+45+60×3 = 255s ≈ 4min). The 60s cap
  // keeps the countdown from reading as a hang; more attempts beat a longer gap.
  upstream_policy: [2_000, 8_000, 20_000, 45_000, 60_000, 60_000, 60_000],
  // Cumulative wait 5+15+30+60×4 = 290s ≈ 5min. The single hop is capped at 60s:
  // a minute-long countdown still reads as "waiting" rather than as a hang, and
  // since a throttle window clears on the provider's schedule, more attempts
  // beat a longer gap.
  rate_limit: [5_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000],
}

/**
 * Test-only override for the backoff schedule so recovery tests don't wait real
 * seconds. Receives the same `(nextAttempt, profile)` the real schedule does, so
 * a test can also assert which schedule the caller asked for. Production never
 * sets this; pass `undefined` to restore the real schedule.
 */
let backoffOverride: ((nextAttempt: number, profile: AcpRetryProfile) => number) | undefined
export function __setRecoveryBackoffForTests(
  fn: ((nextAttempt: number, profile: AcpRetryProfile) => number) | undefined,
): void {
  backoffOverride = fn
}

/** Delay before attempt `nextAttempt` (1-based: pass the attempt about to run). */
export function recoveryBackoffMs(
  nextAttempt: number,
  profile: AcpRetryProfile = 'transient',
): number {
  if (backoffOverride) return backoffOverride(nextAttempt, profile)
  const table = BACKOFF_MS[profile]
  const base = table[Math.min(Math.max(nextAttempt - 2, 0), table.length - 1)]!
  // ±25% jitter so several sessions limited at the same instant don't retry in
  // lockstep. Clamped to `base`: the table value is a ceiling the UI promises
  // ("at most a minute"), so jitter only pulls a hop earlier, never pushes it
  // past the cap the countdown text relies on.
  return Math.min(Math.round(base * (0.75 + Math.random() * 0.5)), base)
}

/**
 * Owns the recovery observable + the single pending-attempt timer for one
 * session. The session and the service both drive it; cancellation (user
 * pressed Stop/取消, or the session closed) rejects the pending sleep so the
 * in-progress recovery loop unwinds immediately instead of firing late.
 */
export class SessionRecovery {
  readonly state: ISettableObservable<AcpRecoveryState | undefined> = observableValue<
    AcpRecoveryState | undefined
  >('acp.session.recovery', undefined)

  private _timer: ReturnType<typeof setTimeout> | undefined
  private _rejectSleep: ((err: Error) => void) | undefined
  private _outputClearCount = 0

  /** Publish (or patch) the current recovery state. */
  set(state: AcpRecoveryState): void {
    this.state.set(state, undefined)
  }

  /**
   * The backoff wait ended and the scheduled attempt is now on the wire: drop
   * the countdown but keep the episode visible until the attempt proves the
   * agent is back. The session clears it from the attempt's first visible
   * output instead of waiting for the whole prompt RPC to settle — a long turn
   * (or a vendor turn that never resolves) would otherwise keep the bar up for
   * minutes after the agent has demonstrably recovered.
   */
  markAttemptDispatched(): void {
    const state = this.state.get()
    if (state?.phase !== 'retrying' || state.nextAttemptAt === undefined) return
    // Rebuild instead of spreading: `exactOptionalPropertyTypes` forbids
    // assigning `undefined` to an optional property.
    this.set({
      phase: state.phase,
      attempt: state.attempt,
      maxAttempts: state.maxAttempts,
      reason: state.reason,
    })
  }

  /** Recovery succeeded (or a fresh user action superseded it) — clear state. */
  clear(): void {
    this._cancelTimer()
    if (this.state.get() !== undefined) this.state.set(undefined, undefined)
  }

  /**
   * Episodes ended by an attempt's own visible output. The retry loop samples
   * this around one dispatch: a bump means the failure that follows starts a
   * fresh episode with a full budget, not the next attempt of the old one.
   */
  get outputClearCount(): number {
    return this._outputClearCount
  }

  /**
   * An in-flight retried attempt streamed visible output: the agent is back, so
   * end the episode. Output that arrives during the backoff wait is a late frame
   * from the failed attempt — clearing there would cancel the pending retry, and
   * counting it would refill a budget that never recovered.
   */
  clearByOutput(): boolean {
    const state = this.state.get()
    if (state?.phase !== 'retrying' || state.nextAttemptAt !== undefined) return false
    this._outputClearCount++
    this.clear()
    return true
  }

  /** Cancel the pending sleep, if any. Does NOT clear the visible state. */
  cancelPending(): void {
    this._cancelTimer()
  }

  get hasPending(): boolean {
    return this._timer !== undefined
  }

  /**
   * Cancellable sleep used between attempts. Rejects with {@link err} (or an
   * Error) when {@link cancelPending}/{@link clear} runs, letting the awaiting
   * recovery loop bail out without racing a late timer fire.
   */
  sleep(ms: number): Promise<void> {
    this._cancelTimer()
    return new Promise<void>((resolve, reject) => {
      this._rejectSleep = reject
      this._timer = setTimeout(() => {
        this._timer = undefined
        this._rejectSleep = undefined
        resolve()
      }, ms)
    })
  }

  dispose(): void {
    this._cancelTimer()
  }

  private _cancelTimer(): void {
    if (this._timer !== undefined) {
      clearTimeout(this._timer)
      this._timer = undefined
    }
    const reject = this._rejectSleep
    this._rejectSleep = undefined
    reject?.(new Error('recovery cancelled'))
  }
}
