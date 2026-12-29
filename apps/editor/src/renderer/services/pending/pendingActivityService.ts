/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Foreground pending-activity registry: surfaces react through `getPending`, and
 *  long-running work escalates to the existing progress service.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  Disposable,
  Emitter,
  Event,
  IProgressService,
  InstantiationType,
  INotificationService,
  localize,
  ProgressLocation,
  registerSingleton,
  Severity,
} from '@universe-editor/platform'

export interface PendingActivity {
  readonly key: string
  readonly label: string
}

export interface PendingActivitySpec {
  /** Activities with the same key share the in-flight promise. */
  readonly key: string
  readonly surfaces: readonly string[]
  readonly label: string
  /**
   * Delay before the surface becomes pending. Newly created tabs/panes pass 0
   * (they are new UI, not a flash); in-place rows/links keep the 150ms default.
   */
  readonly delayMs?: number
  /** When set, escalate to a status-bar or notification progress after this. */
  readonly escalateAfterMs?: number
  /** Notification progress with a cancel action instead of the status bar. */
  readonly cancellable?: boolean
}

export class PendingActivityCancelledError extends Error {
  constructor(readonly key: string) {
    super(`Pending activity cancelled: ${key}`)
    this.name = 'PendingActivityCancelledError'
  }
}

export function isPendingActivityCancelled(error: unknown): boolean {
  return error instanceof PendingActivityCancelledError
}

export interface IPendingActivityService {
  readonly _serviceBrand: undefined
  readonly onDidChange: Event<string>
  getPending(surfaceId: string): PendingActivity | undefined
  run<T>(spec: PendingActivitySpec, task: (signal: AbortSignal) => Promise<T>): Promise<T>
  /**
   * Register a pending state that is completed later by another call site (e.g.
   * an extension command opens a placeholder tab, then a second command fills
   * it). End it with {@link end} or {@link fail}.
   */
  begin(spec: PendingActivitySpec): void
  end(key: string): void
  /** Abort and clear the activity registered under `key` (no-op when absent). */
  cancel(key: string): void
}

export const IPendingActivityService =
  createDecorator<IPendingActivityService>('pendingActivityService')

export function pendingTabSurface(inputId: string): string {
  return `tab:${inputId}`
}

export function pendingPaneSurface(inputId: string): string {
  return `pane:${inputId}`
}

export function pendingItemSurface(scope: string, itemId: string): string {
  return `item:${scope}:${itemId}`
}

export function pendingLinkSurface(scope: string, linkId: string): string {
  return `link:${scope}:${linkId}`
}

const DEFAULT_DELAY_MS = 150

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface ActivityRecord {
  readonly key: string
  readonly label: string
  readonly surfaces: readonly string[]
  readonly controller: AbortController
  readonly done: Deferred<unknown> | undefined
  timers: ReturnType<typeof setTimeout>[]
  visible: boolean
  cancelled: boolean
  settled: boolean
  finishEscalation: (() => void) | undefined
}

export class PendingActivityService extends Disposable implements IPendingActivityService {
  declare readonly _serviceBrand: undefined

  private readonly _onDidChange = this._register(new Emitter<string>())
  readonly onDidChange: Event<string> = this._onDidChange.event

  private readonly _pendingBySurface = new Map<string, PendingActivity>()
  private readonly _records = new Set<ActivityRecord>()
  private readonly _byKey = new Map<string, ActivityRecord>()

  constructor(@IProgressService private readonly _progress: IProgressService) {
    super()
    this._register({
      dispose: () => {
        for (const record of [...this._records]) this._cancel(record)
      },
    })
  }

  getPending(surfaceId: string): PendingActivity | undefined {
    return this._pendingBySurface.get(surfaceId)
  }

  begin(spec: PendingActivitySpec): void {
    if (this._byKey.has(spec.key)) return
    this._start(spec, undefined)
  }

  end(key: string): void {
    const record = this._byKey.get(key)
    if (!record) return
    this._finish(record)
    record.done?.resolve(undefined)
  }

  cancel(key: string): void {
    const record = this._byKey.get(key)
    if (!record) return
    this._cancel(record)
  }

  private _start(spec: PendingActivitySpec, done: Deferred<unknown> | undefined): ActivityRecord {
    const record: ActivityRecord = {
      key: spec.key,
      label: spec.label,
      surfaces: [...spec.surfaces],
      controller: new AbortController(),
      done,
      timers: [],
      visible: false,
      cancelled: false,
      settled: false,
      finishEscalation: undefined,
    }
    this._records.add(record)
    this._byKey.set(record.key, record)

    for (const other of [...this._records]) {
      if (other === record) continue
      if (other.surfaces.some((surface) => record.surfaces.includes(surface))) this._cancel(other)
    }

    const delay = spec.delayMs ?? DEFAULT_DELAY_MS
    if (delay <= 0) this._show(record)
    else record.timers.push(setTimeout(() => this._show(record), delay))

    if (spec.escalateAfterMs !== undefined) {
      const escalateAfter = Math.max(delay, spec.escalateAfterMs)
      record.timers.push(setTimeout(() => this._escalate(record, spec), escalateAfter))
    }
    return record
  }

  run<T>(spec: PendingActivitySpec, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const existing = this._byKey.get(spec.key)
    if (existing?.done) return existing.done.promise as Promise<T>
    const done = deferred<unknown>()
    const record = this._start(spec, done)

    void (async () => {
      try {
        const result = await task(record.controller.signal)
        if (record.cancelled) return
        done.resolve(result)
      } catch (error) {
        if (record.cancelled) return
        done.reject(error)
      } finally {
        this._finish(record)
      }
    })()

    return done.promise as Promise<T>
  }

  private _show(record: ActivityRecord): void {
    if (record.settled || record.visible) return
    record.visible = true
    for (const surface of record.surfaces) {
      this._pendingBySurface.set(surface, { key: record.key, label: record.label })
      this._onDidChange.fire(surface)
    }
  }

  private _escalate(record: ActivityRecord, spec: PendingActivitySpec): void {
    if (record.settled) return
    const finish = deferred<void>()
    record.finishEscalation = () => finish.resolve()
    const location =
      spec.cancellable === true ? ProgressLocation.Notification : ProgressLocation.Window
    void this._progress
      .withProgress(
        {
          location,
          title: spec.label,
          delay: 0,
          ...(spec.cancellable === true ? { cancellable: true } : {}),
        },
        async (_progress, token) => {
          const sub = token.onCancellationRequested(() => this._cancel(record))
          try {
            await finish.promise
          } finally {
            sub.dispose()
          }
        },
      )
      .catch(() => undefined)
  }

  private _finish(record: ActivityRecord): void {
    if (record.settled) return
    record.settled = true
    for (const timer of record.timers) clearTimeout(timer)
    record.timers = []
    record.finishEscalation?.()
    record.finishEscalation = undefined
    for (const surface of record.surfaces) {
      if (this._pendingBySurface.get(surface)?.key === record.key) {
        this._pendingBySurface.delete(surface)
        this._onDidChange.fire(surface)
      }
    }
    this._records.delete(record)
    if (this._byKey.get(record.key) === record) this._byKey.delete(record.key)
  }

  private _cancel(record: ActivityRecord): void {
    if (record.settled) return
    record.cancelled = true
    record.controller.abort()
    this._finish(record)
    record.done?.reject(new PendingActivityCancelledError(record.key))
  }
}

export function notifyActionError(
  notification: INotificationService,
  title: string,
  error: unknown,
  retry?: () => void,
): void {
  const detail = error instanceof Error ? error.message : String(error)
  notification.notify({
    severity: Severity.Error,
    message: detail ? `${title}: ${detail}` : title,
    sticky: true,
    ...(retry !== undefined
      ? { actions: [{ label: localize('common.retry', 'Retry'), run: retry }] }
      : {}),
  })
}

registerSingleton(IPendingActivityService, PendingActivityService, InstantiationType.Delayed)
