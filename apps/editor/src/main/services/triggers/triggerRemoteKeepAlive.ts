/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Keeps registered remote workspaces connected while `triggers.remote.keepAlive` is
 *  on. This is the only place that dials a remote host without a window; it must
 *  respect an explicit user disconnect, stagger authorities and back off failures so
 *  a dead SSH host or a stopped WSL distro cannot hammer the machine at startup.
 *  Scheduling/attach afterwards is the catalog's job; this controller only decides
 *  which authorities should be up and when to retry.
 *--------------------------------------------------------------------------------------------*/

import { localize, normalizeRemoteAuthority, type ILogger } from '@universe-editor/platform'
import { nextBackoffMs } from '../../../shared/triggers/backoff.js'
import type {
  IRemoteConnectionService,
  IRemoteConnectionStateChange,
} from '../remote/remoteConnectionMainService.js'
import { isPermanentFailureKind, type RemoteFailureKind } from '../remote/remoteFailure.js'
import { unrefTimer, type TriggerClock, type TriggerTimerHandle } from './triggerClock.js'

/** Failed bring-ups back off to this cap (not the 1h run-failure cap). */
const RETRY_MAX_DELAY_MS = 10 * 60_000
/** Start the next authority this long after the previous one. */
const STAGGER_MS = 2_000
/** Concurrent bring-ups; an SSH deploy can upload a bundle and run npm install. */
const MAX_CONCURRENT_BRING_UPS = 2

export interface TriggerRemoteKeepAliveOptions {
  readonly logger: ILogger
  readonly clock: TriggerClock
  readonly connections: IRemoteConnectionService | undefined
  /** Authorities that currently have at least one registered remote workspace. */
  readonly desiredAuthorities: () => ReadonlySet<string>
  /** The authority is connected; reload/attach its registered workspaces. */
  readonly onAuthorityReady: (authority: string) => void
  /** Native notification for a permanent failure on a windowless authority. */
  readonly notify?: (title: string, body: string) => void
  /** Whether any window is showing this authority (its own failed toast suffices). */
  readonly hasWindow?: (authority: string) => boolean
}

export class TriggerRemoteKeepAlive {
  private readonly _logger: ILogger
  private readonly _clock: TriggerClock
  private readonly _connections: IRemoteConnectionService | undefined
  private readonly _desiredAuthorities: () => ReadonlySet<string>
  private readonly _onAuthorityReady: (authority: string) => void
  private readonly _notify: ((title: string, body: string) => void) | undefined
  private readonly _hasWindow: ((authority: string) => boolean) | undefined

  private _enabled = false
  private _disposed = false
  private readonly _attempts = new Map<string, number>()
  private readonly _timers = new Map<string, TriggerTimerHandle>()
  private readonly _inflight = new Map<string, Promise<void>>()
  /** Retrying cannot fix these; stop dialing until the user retries or closes. */
  private readonly _permanent = new Set<string>()
  private readonly _notified = new Set<string>()
  private readonly _queue: string[] = []
  private _running = 0
  private _lastStartAt = 0
  private _staggerTimer: TriggerTimerHandle | undefined

  constructor(options: TriggerRemoteKeepAliveOptions) {
    this._logger = options.logger
    this._clock = options.clock
    this._connections = options.connections
    this._desiredAuthorities = options.desiredAuthorities
    this._onAuthorityReady = options.onAuthorityReady
    this._notify = options.notify
    this._hasWindow = options.hasWindow
  }

  get enabled(): boolean {
    return this._enabled
  }

  enabledFor(authority: string): boolean {
    if (!this._enabled) return false
    return this._desiredAuthorities().has(normalizeRemoteAuthority(authority))
  }

  /** Returns whether the value changed. Disabling never closes connections. */
  setEnabled(enabled: boolean): boolean {
    const next = enabled === true
    if (this._enabled === next) return false
    this._enabled = next
    if (!next) {
      this._clearAllTimers()
      this._attempts.clear()
      this._permanent.clear()
      this._notified.clear()
      this._queue.length = 0
    }
    return true
  }

  /** Recompute the desired authorities and bring up whatever is not connected yet. */
  sync(): void {
    if (this._disposed || !this._enabled || this._connections === undefined) return
    const desired = this._desired()
    for (const authority of [...this._attempts.keys()]) {
      if (!desired.has(authority)) {
        this._clearRetry(authority)
        this._attempts.delete(authority)
        this._permanent.delete(authority)
        this._notified.delete(authority)
      }
    }
    const queued = new Set(this._queue)
    for (const authority of [...desired].sort()) {
      if (this._connections.getState(authority) === 'connected') {
        this._clearRetry(authority)
        this._permanent.delete(authority)
        this._notified.delete(authority)
        this._onAuthorityReady(authority)
        continue
      }
      if (this._permanent.has(authority)) continue
      if (queued.has(authority)) continue
      this._queue.push(authority)
    }
    this._pump()
  }

  /**
   * The persisted pause set changed. Newly ignored authorities drop every retry
   * artifact (including the in-memory permanent stop and its "already notified"
   * marker, so a later resume + permanent failure can notify again); unignored
   * ones re-enter the normal queue via sync.
   */
  onIgnoredChanged(ignored: ReadonlySet<string>): void {
    if (this._disposed || !this._enabled) return
    for (const authority of ignored) {
      this._clearRetry(authority)
      this._permanent.delete(authority)
      this._notified.delete(authority)
      const index = this._queue.indexOf(authority)
      if (index >= 0) this._queue.splice(index, 1)
    }
    this.sync()
  }

  onConnectionStateChange(change: IRemoteConnectionStateChange): void {
    if (this._disposed || !this._enabled) return
    const authority = normalizeRemoteAuthority(change.authority)
    if (change.state === 'connected') {
      this._clearRetry(authority)
      this._permanent.delete(authority)
      this._notified.delete(authority)
      return
    }
    if (change.state === 'failed') {
      if (this._connections?.isUserDisconnected(authority)) return
      const kind = this._connections?.getFailureKind(authority)
      if (kind !== undefined && isPermanentFailureKind(kind)) {
        this._stopForPermanent(authority, kind, change.error ?? 'connection failed')
        return
      }
      this._scheduleRetry(authority)
      return
    }
    if (change.state === 'idle') {
      if (this._connections?.isUserDisconnected(authority) === true) {
        this._clearRetry(authority)
        this._attempts.delete(authority)
        const index = this._queue.indexOf(authority)
        if (index >= 0) this._queue.splice(index, 1)
        return
      }
      // An explicit retry/connect/close clears the kind before firing idle.
      if (this._connections?.getFailureKind(authority) === undefined) {
        this._permanent.delete(authority)
        this._notified.delete(authority)
      }
    }
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._clearAllTimers()
    this._permanent.clear()
    this._notified.clear()
    this._queue.length = 0
    this._inflight.clear()
  }

  private _desired(): Set<string> {
    const result = new Set<string>()
    for (const authority of this._desiredAuthorities())
      result.add(normalizeRemoteAuthority(authority))
    return result
  }

  private _pump(): void {
    if (this._disposed || !this._enabled || this._connections === undefined) return
    const desired = this._desired()
    while (this._queue.length > 0) {
      const authority = this._queue[0]!
      if (!desired.has(authority)) {
        this._queue.shift()
        continue
      }
      if (this._permanent.has(authority)) {
        this._queue.shift()
        continue
      }
      if (this._inflight.has(authority) || this._connections.getState(authority) === 'connected') {
        this._queue.shift()
        if (this._connections.getState(authority) === 'connected') {
          this._clearRetry(authority)
          this._onAuthorityReady(authority)
        }
        continue
      }
      if (this._running >= MAX_CONCURRENT_BRING_UPS) return
      const wait = this._lastStartAt + STAGGER_MS - this._clock.now()
      if (wait > 0) {
        if (this._staggerTimer === undefined) {
          this._staggerTimer = this._clock.setTimeout(() => {
            this._staggerTimer = undefined
            this._pump()
          }, wait)
          unrefTimer(this._staggerTimer)
        }
        return
      }
      this._queue.shift()
      this._start(authority)
    }
  }

  private _start(authority: string): void {
    const connections = this._connections
    if (connections === undefined || this._inflight.has(authority)) return
    if (this._permanent.has(authority)) return
    if (connections.isUserDisconnected(authority)) {
      this._logger.info(`remote trigger keep-alive: '${authority}' was disconnected by the user`)
      return
    }
    const attempt = this._attempts.get(authority) ?? 0
    this._running++
    this._lastStartAt = this._clock.now()
    const connecting = `remote trigger keep-alive: connecting '${authority}'`
    if (attempt === 0) this._logger.info(connecting)
    else this._logger.debug(`${connecting} (attempt ${attempt + 1})`)
    let failed = false
    const task = connections
      .getConnection(authority)
      .then(() => {
        this._clearRetry(authority)
        this._permanent.delete(authority)
        this._notified.delete(authority)
        this._logger.info(`remote trigger keep-alive: '${authority}' connected`)
        // The connection-state event also reloads the catalog; this call keeps the
        // controller useful with fakes that resolve without firing events.
        this._onAuthorityReady(authority)
      })
      .catch((err: unknown) => {
        failed = true
        if (this._disposed || !this._enabled) return
        const kind = connections.getFailureKind(authority)
        const message = `remote trigger keep-alive: '${authority}' failed: ${describeError(err)}`
        if (kind !== undefined && isPermanentFailureKind(kind)) {
          this._stopForPermanent(authority, kind, describeError(err))
        } else if (attempt === 0) this._logger.warn(message)
        else this._logger.debug(`${message} (attempt ${attempt + 1})`)
      })
      .finally(() => {
        this._running--
        this._inflight.delete(authority)
        // Must run after the in-flight entry is gone; _scheduleRetry skips in-flight
        // authorities so an event-driven call cannot stack on an active attempt.
        if (failed) this._scheduleRetry(authority)
        this._pump()
      })
    this._inflight.set(authority, task)
  }

  private _scheduleRetry(authority: string): void {
    if (this._disposed || !this._enabled || this._connections === undefined) return
    if (this._permanent.has(authority)) return
    if (!this._desired().has(authority)) return
    if (this._connections.isUserDisconnected(authority)) return
    if (this._timers.has(authority) || this._inflight.has(authority)) return
    const attempt = (this._attempts.get(authority) ?? 0) + 1
    this._attempts.set(authority, attempt)
    const delay = Math.min(nextBackoffMs(attempt), RETRY_MAX_DELAY_MS)
    this._timers.set(
      authority,
      this._clock.setTimeout(() => {
        this._timers.delete(authority)
        if (this._disposed || !this._enabled) return
        if (!this._desired().has(authority)) return
        if (this._connections?.isUserDisconnected(authority)) return
        if (!this._queue.includes(authority)) this._queue.push(authority)
        this._pump()
      }, delay),
    )
    unrefTimer(this._timers.get(authority))
    this._logger.debug(`remote trigger keep-alive: retrying '${authority}' in ${delay}ms`)
  }

  /**
   * Credentials / platform / config / protocol failures never fix themselves.
   * Stop dialing; the user retries (which clears the kind on the connection
   * entry) or closes the connection. In-memory only: a restart tries once more.
   */
  private _stopForPermanent(authority: string, kind: RemoteFailureKind, reason: string): void {
    if (this._permanent.has(authority)) return
    this._permanent.add(authority)
    this._clearRetry(authority)
    const index = this._queue.indexOf(authority)
    if (index >= 0) this._queue.splice(index, 1)
    this._logger.warn(
      `remote trigger keep-alive: '${authority}' failed permanently (kind=${kind}); automatic retry stopped: ${reason}`,
    )
    if (this._notified.has(authority)) return
    this._notified.add(authority)
    // A window showing this authority already surfaces a failed toast.
    if (this._notify === undefined || this._hasWindow?.(authority) === true) return
    try {
      this._notify(
        localize('triggers.notification.remoteKeepAliveFailed.title', 'Remote keep-alive stopped'),
        localize(
          'triggers.notification.remoteKeepAliveFailed.body',
          'Unable to keep the connection to {authority}: {reason}. Automatic retries have stopped; run "Remote-SSH: Retry Connection" after fixing it, or close the connection in the Remote Explorer to pause this host.',
          { authority, reason },
        ),
      )
    } catch (err) {
      this._logger.warn(`remote trigger keep-alive: notification failed: ${describeError(err)}`)
    }
  }

  private _clearRetry(authority: string): void {
    const timer = this._timers.get(authority)
    if (timer !== undefined) {
      this._clock.clearTimeout(timer)
      this._timers.delete(authority)
    }
    this._attempts.delete(authority)
  }

  private _clearAllTimers(): void {
    for (const timer of this._timers.values()) this._clock.clearTimeout(timer)
    this._timers.clear()
    if (this._staggerTimer !== undefined) {
      this._clock.clearTimeout(this._staggerTimer)
      this._staggerTimer = undefined
    }
  }
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const code = (err as { code?: unknown }).code
  const cause = err.cause
  const parts = [err.message]
  if (code !== undefined) parts.push(`code=${String(code)}`)
  if (cause !== undefined) {
    parts.push(`cause=${cause instanceof Error ? cause.message : String(cause)}`)
  }
  return parts.join('; ')
}
