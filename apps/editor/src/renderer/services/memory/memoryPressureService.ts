/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Renderer memory watermark: observes the renderer's own V8 heap and orchestrates
 *  release of the caches that hold the most.
 *
 *  Why this exists: the crash that motivated it built ~3.8GB of live `lo_space` (large
 *  strings held by renderer caches) with nothing in the process watching. GC reclaimed
 *  0.0MB on the way down, so every byte was reachable, and the log went silent for the
 *  last 20-40s because the sampling that did exist lived in the main process and could
 *  not see the renderer's heap at all. This service is the missing observer, and the
 *  release it drives is what turns "the app dies" into "old content is dropped".
 *
 *  Scope: observation + orchestration only. It holds no cache of its own — every cache
 *  that can give memory back registers a releaser, which keeps the policy here and the
 *  data where it belongs.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  ILoggerService,
  createDecorator,
  createNamedLogger,
  observableValue,
  toDisposable,
  type Event,
  type IDisposable,
  type ILogger,
  type IObservable,
  type ITelemetryService,
} from '@universe-editor/platform'
import {
  MemoryPressureLevel,
  MEMORY_PRESSURE_LEVEL_NAMES,
  evaluatePressure,
  resolveMemoryThresholds,
  type MemorySample,
  type MemoryThresholds,
} from './memoryPressureLevels.js'
import { readHeapSample } from './rendererHeapSample.js'

/**
 * The heap reading a release was decided on. `used` is `usedJSHeapSize`, which includes
 * garbage the next GC will reclaim — a releaser weighing its own share against it is
 * deciding whether dropping its content can matter at all. 0 = no reading available.
 */
export interface MemoryHeapReading {
  readonly used: number
}

/** One cache that can hand memory back. */
export interface IMemoryReleaser {
  /** Stable id — attribution logs name it, so keep it recognisable. */
  readonly id: string
  /** Lower runs first. Ties keep registration order. */
  readonly priority?: number
  /**
   * Drop cache content and return the bytes actually released. The number is the
   * whole point: a releaser that reports nothing cannot be told apart from one that
   * freed nothing, and the attribution log becomes unreadable.
   */
  release(level: MemoryPressureLevel, heap: MemoryHeapReading): number
}

export interface MemoryReleaseReport {
  readonly id: string
  readonly freed: number
  /** Present when the releaser threw — one failure must not stop the others. */
  readonly error?: string
}

export interface MemoryPressureSample {
  readonly level: MemoryPressureLevel
  readonly previous: MemoryPressureLevel
  readonly used: number
  readonly limit: number
  readonly thresholds: MemoryThresholds
}

export interface IMemoryPressureService {
  readonly _serviceBrand: undefined
  readonly level: IObservable<MemoryPressureLevel>
  readonly onDidChangeLevel: Event<MemoryPressureLevel>
  readonly onDidSample: Event<MemoryPressureSample>
  /**
   * Fired after every release pass that actually ran. Lets resources whose
   * cleanup is asynchronous or not byte-measurable (UI subtrees) react; this
   * does not participate in `MemoryReleaseReport` totals.
   */
  readonly onDidRelease: Event<MemoryPressureLevel>
  /** Register a cache. Disposing the returned handle unregisters it. */
  registerReleaser(releaser: IMemoryReleaser): IDisposable
  /** Read the heap, re-evaluate, and release if a line was crossed. */
  sample(): MemoryPressureLevel
  /** Run every releaser at `level`, lowest priority first. */
  release(level: MemoryPressureLevel): readonly MemoryReleaseReport[]
  /** True once the heap is at or past the elevated line. Cheap; safe to poll. */
  isConstrained(): boolean
  /** Ids of the registered caches, registration order — for diagnostics and specs. */
  releaserIds(): readonly string[]
  /** One-line summary for logs and diagnostics bundles. */
  describe(): string
  start(): void
  stop(): void
}

export const IMemoryPressureService =
  createDecorator<IMemoryPressureService>('memoryPressureService')

/**
 * Sampling cadence. Deliberately not `requestIdleCallback`: this is the signal you want
 * *while* the main thread is being squeezed by GC, and an idle callback never fires in
 * that state — the observed crash went silent for 20-40s for exactly that reason. A
 * self-rescheduling `setTimeout` keeps running through it.
 */
export const MEMORY_SAMPLE_INTERVAL_MS = 5_000
/** Tighter cadence once a line is crossed, so the ramp is visible before it is fatal. */
export const MEMORY_SAMPLE_INTERVAL_PRESSURED_MS = 1_000

/**
 * How often a level that is *not* changing re-runs the releasers.
 *
 * Releasing once per crossing is one attempt, not a bound: the sampled crash sat above
 * the critical line for minutes, and at 1s sampling the level never changed again, so
 * every releaser ran exactly once while the heap climbed to the limit. Caches refill
 * from the work that is causing the pressure, which is why the attempt is worth
 * repeating — but not on every sample, since releasing costs work of its own and a
 * heap parked over the line reports the same level every time it is read.
 */
export const MEMORY_RELEASE_RETRY_MS = 5_000

/**
 * How often a reading is pushed to main. Deliberately slower than sampling: this is the
 * curve that has to outlive the process, not the one that drives releasing, and main
 * keeps it in a 32-slot ring. Under pressure it tightens, so the same ring covers the
 * last few minutes densely instead of the last half hour sparsely.
 */
export const RENDERER_HEAP_REPORT_INTERVAL_MS = 30_000
export const RENDERER_HEAP_REPORT_INTERVAL_PRESSURED_MS = 5_000

export interface MemoryPressureServiceOptions {
  readonly readSample?: () => MemorySample | undefined
  /** Test seam: the clock behind the cadence. */
  readonly setTimer?: (run: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  /**
   * Hand one reading to main, throttled. Absent = no reporting, which is what the tests
   * and any embedder without a diagnostics channel get.
   */
  readonly reportSample?: (sample: MemorySample, level: MemoryPressureLevel) => void
  /** Test seam: the clock behind the report throttle and the release retry. */
  readonly now?: () => number
}

export class MemoryPressureService extends Disposable implements IMemoryPressureService {
  declare readonly _serviceBrand: undefined

  private readonly _level = observableValue<MemoryPressureLevel>(
    'memoryPressureLevel',
    MemoryPressureLevel.Normal,
  )
  private readonly _onDidChangeLevel = this._register(
    // A listener that throws must not take the sampler (and with it the only
    // observer of the heap) down with it.
    new Emitter<MemoryPressureLevel>({ onListenerError: () => {} }),
  )
  private readonly _onDidSample = this._register(
    new Emitter<MemoryPressureSample>({ onListenerError: () => {} }),
  )
  private readonly _onDidRelease = this._register(
    new Emitter<MemoryPressureLevel>({ onListenerError: () => {} }),
  )
  readonly level: IObservable<MemoryPressureLevel> = this._level
  readonly onDidChangeLevel: Event<MemoryPressureLevel> = this._onDidChangeLevel.event
  readonly onDidSample: Event<MemoryPressureSample> = this._onDidSample.event
  readonly onDidRelease: Event<MemoryPressureLevel> = this._onDidRelease.event

  private readonly _releasers: { releaser: IMemoryReleaser; order: number }[] = []
  private readonly _logger: ILogger
  private readonly _readSample: () => MemorySample | undefined
  private readonly _setTimer: (run: () => void, ms: number) => unknown
  private readonly _clearTimer: (handle: unknown) => void
  private readonly _reportSample:
    | ((sample: MemorySample, level: MemoryPressureLevel) => void)
    | undefined
  private readonly _now: () => number
  // 0 rather than Date.now() so the first reading is always reported: a crash two minutes
  // after launch is exactly the case a 30s-throttled curve would otherwise miss entirely.
  private _reportedAt = 0

  private _order = 0
  // Seeded from the assumed cage, then replaced by the process's real limit on the
  // first sample that reports one. Deriving it per evaluation instead would let a
  // transient 0 flip the thresholds and flap the level.
  private _thresholds: MemoryThresholds = resolveMemoryThresholds(0)
  private _lastUsed = 0
  private _lastLimit = 0
  private _timer: unknown
  private _running = false
  private _releasing = false
  /** Clock reading of the last release, for the repeat-release interval. */
  private _releasedAt = 0

  constructor(
    loggerService: ILoggerService,
    private readonly _telemetry: ITelemetryService,
    options: MemoryPressureServiceOptions = {},
  ) {
    super()
    this._logger = createNamedLogger(loggerService, { id: 'memory', name: 'Memory' })
    this._readSample = options.readSample ?? readHeapSample
    this._setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms) as unknown)
    this._clearTimer =
      options.clearTimer ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>)
      })
    this._reportSample = options.reportSample
    this._now = options.now ?? Date.now
  }

  registerReleaser(releaser: IMemoryReleaser): IDisposable {
    const entry = { releaser, order: this._order++ }
    this._releasers.push(entry)
    return toDisposable(() => {
      const idx = this._releasers.indexOf(entry)
      if (idx !== -1) this._releasers.splice(idx, 1)
    })
  }

  isConstrained(): boolean {
    return this._level.get() !== MemoryPressureLevel.Normal
  }

  releaserIds(): readonly string[] {
    return this._releasers.map((entry) => entry.releaser.id)
  }

  describe(): string {
    const mb = (bytes: number): number => Math.round(bytes / (1024 * 1024))
    return (
      `memory ${MEMORY_PRESSURE_LEVEL_NAMES[this._level.get()]} ` +
      `used=${mb(this._lastUsed)}MB limit=${mb(this._lastLimit)}MB ` +
      `elevated=${mb(this._thresholds.elevated)}MB critical=${mb(this._thresholds.critical)}MB ` +
      `releasers=${this._releasers.length}`
    )
  }

  start(): void {
    if (this._running) return
    this._running = true
    this._schedule()
  }

  stop(): void {
    this._running = false
    if (this._timer !== undefined) {
      this._clearTimer(this._timer)
      this._timer = undefined
    }
  }

  private _maybeReport(sample: MemorySample, level: MemoryPressureLevel): void {
    const report = this._reportSample
    if (!report) return
    const at = this._now()
    const interval =
      level === MemoryPressureLevel.Normal
        ? RENDERER_HEAP_REPORT_INTERVAL_MS
        : RENDERER_HEAP_REPORT_INTERVAL_PRESSURED_MS
    if (at - this._reportedAt < interval) return
    this._reportedAt = at
    try {
      report(sample, level)
    } catch {
      // The reporter reaches across IPC. A throw here would take down the only observer
      // of this heap — the very thing the report exists to describe.
    }
  }

  sample(): MemoryPressureLevel {
    const sample = this._readSample()
    if (!sample) {
      // No observation available. Stay where we are rather than assuming health:
      // reporting `normal` here would let a blind process look calm.
      return this._level.get()
    }
    this._lastUsed = sample.used
    this._lastLimit = sample.limit
    if (sample.limit > 0) this._thresholds = resolveMemoryThresholds(sample.limit)

    const previous = this._level.get()
    const next = evaluatePressure(sample, previous, this._thresholds)
    this._onDidSample.fire({
      level: next,
      previous,
      used: sample.used,
      limit: sample.limit,
      thresholds: this._thresholds,
    })
    // Reported before the early return and before `release()`: the reading that matters
    // is the one taken while the heap was still in the state being described.
    this._maybeReport(sample, next)
    if (next === previous) {
      this._retryRelease(next)
      return next
    }

    this._level.set(next, undefined)
    this._onDidChangeLevel.fire(next)
    if (next !== MemoryPressureLevel.Normal) {
      // Snapshot before releasing: the pre-release state is the one worth having,
      // because that is the state the process was actually in when it went bad.
      this._snapshot(next, sample)
      this._releasedAt = this._now()
      this.release(next)
    }
    return next
  }

  /**
   * Re-run the releasers while the heap stays at a level instead of only on the
   * crossing that entered it — one release is not a bound on a heap that keeps
   * climbing. Rate-limited by `MEMORY_RELEASE_RETRY_MS`; a releaser that freed
   * nothing the first time is not spared a second look, because what it holds may
   * have been refilled by the very work causing the pressure.
   */
  private _retryRelease(level: MemoryPressureLevel): void {
    if (level === MemoryPressureLevel.Normal) return
    const at = this._now()
    if (at - this._releasedAt < MEMORY_RELEASE_RETRY_MS) return
    this._releasedAt = at
    this.release(level)
  }

  release(level: MemoryPressureLevel): readonly MemoryReleaseReport[] {
    // Re-entrancy guard: releasing drops observable content, and a subscriber that
    // reacts by touching a cache could otherwise re-enter this.
    if (this._releasing) return []
    this._releasing = true
    const reports: MemoryReleaseReport[] = []
    // Read fresh rather than reuse the last sample: a forced release (the e2e probe)
    // runs between samples, and the sampler's own path reads within the same tick.
    const heap: MemoryHeapReading = { used: this._readSample()?.used ?? this._lastUsed }
    try {
      const ordered = [...this._releasers].sort(
        (a, b) => (a.releaser.priority ?? 0) - (b.releaser.priority ?? 0) || a.order - b.order,
      )
      for (const { releaser } of ordered) {
        try {
          const freed = releaser.release(level, heap)
          // A releaser that reports a number it cannot stand behind makes the
          // attribution log unreadable — the one thing it exists for. Negative and
          // non-finite values are rejected loudly rather than folded into the total.
          if (!Number.isFinite(freed) || freed < 0) {
            const message = `releaser reported a non-finite release: ${freed}`
            reports.push({ id: releaser.id, freed: 0, error: message })
            this._logger.warn(`[memory] ${releaser.id} ${message}`)
            continue
          }
          if (freed > 0) reports.push({ id: releaser.id, freed })
        } catch (err) {
          // One bad releaser must not cost the others their turn — under memory
          // pressure the whole point is to release as much as possible.
          const message = err instanceof Error ? err.message : String(err)
          reports.push({ id: releaser.id, freed: 0, error: message })
          this._logger.warn(`[memory] releaser ${releaser.id} failed: ${message}`)
        }
      }
    } finally {
      this._releasing = false
    }
    if (reports.length > 0) {
      const total = reports.reduce((sum, r) => sum + r.freed, 0)
      const detail = reports
        .map((r) => `${r.id}=${Math.round(r.freed / 1024)}KiB${r.error ? '(failed)' : ''}`)
        .join(' ')
      this._logger.info(
        `[memory] released ${Math.round(total / 1024)}KiB at ${MEMORY_PRESSURE_LEVEL_NAMES[level]}: ${detail}`,
      )
    }
    this._onDidRelease.fire(level)
    return reports
  }

  private _schedule(): void {
    if (!this._running) return
    const interval = this.isConstrained()
      ? MEMORY_SAMPLE_INTERVAL_PRESSURED_MS
      : MEMORY_SAMPLE_INTERVAL_MS
    this._timer = this._setTimer(() => {
      this._timer = undefined
      this.sample()
      this._schedule()
    }, interval)
  }

  private _snapshot(level: MemoryPressureLevel, sample: MemorySample): void {
    const pct = sample.limit > 0 ? ((sample.used / sample.limit) * 100).toFixed(1) : '?'
    this._logger.warn(
      `[memory] ${MEMORY_PRESSURE_LEVEL_NAMES[level]} at ${pct}% — ${this.describe()}`,
    )
    this._telemetry.publicLogError('memoryPressure', {
      level: MEMORY_PRESSURE_LEVEL_NAMES[level],
      usedMb: Math.round(sample.used / (1024 * 1024)),
      limitMb: Math.round(sample.limit / (1024 * 1024)),
    })
  }

  override dispose(): void {
    this.stop()
    this._releasers.length = 0
    super.dispose()
  }
}
