/*---------------------------------------------------------------------------------------------
 *  Tests for PendingActivityService — delay, same-key dedupe, surface supersede,
 *  escalation to progress, cancellation and cleanup.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CancellationTokenSource,
  ProgressLocation,
  type CancellationToken,
  type IProgress,
  type IProgressOptions,
  type IProgressService,
  type IProgressStep,
} from '@universe-editor/platform'
import { isPendingActivityCancelled, PendingActivityService } from '../pendingActivityService.js'

class StubProgressService implements IProgressService {
  declare readonly _serviceBrand: undefined
  readonly calls: IProgressOptions[] = []
  readonly tasks: Array<{
    options: IProgressOptions
    token: CancellationToken
    cts: CancellationTokenSource
  }> = []
  withProgress<R>(
    options: IProgressOptions,
    task: (progress: IProgress<IProgressStep>, token: CancellationToken) => Promise<R>,
  ): Promise<R> {
    this.calls.push(options)
    const cts = new CancellationTokenSource()
    this.tasks.push({ options, token: cts.token, cts })
    return task({ report: () => undefined }, cts.token)
  }
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined)
}

describe('PendingActivityService', () => {
  let progress: StubProgressService
  let service: PendingActivityService

  beforeEach(() => {
    vi.useFakeTimers()
    progress = new StubProgressService()
    service = new PendingActivityService(progress)
  })

  afterEach(() => {
    service.dispose()
    vi.useRealTimers()
  })

  it('shows the surface after the default delay, not before', async () => {
    void service
      .run({ key: 'a', surfaces: ['row:1'], label: 'Loading A' }, () => never())
      .catch(() => undefined)
    expect(service.getPending('row:1')).toBeUndefined()
    vi.advanceTimersByTime(149)
    expect(service.getPending('row:1')).toBeUndefined()
    vi.advanceTimersByTime(1)
    expect(service.getPending('row:1')?.label).toBe('Loading A')
  })

  it('shows immediately when delayMs is 0', () => {
    void service
      .run({ key: 'a', surfaces: ['tab:1'], label: 'Loading', delayMs: 0 }, () => never())
      .catch(() => undefined)
    expect(service.getPending('tab:1')?.key).toBe('a')
  })

  it('shares the in-flight promise for the same key', async () => {
    let calls = 0
    const task = () => {
      calls++
      return never<number>()
    }
    const a = service.run({ key: 'same', surfaces: ['row:1'], label: 'L' }, task)
    const b = service.run({ key: 'same', surfaces: ['row:1'], label: 'L' }, task)
    expect(a).toBe(b)
    expect(calls).toBe(1)
    void a.catch(() => undefined)
  })

  it('supersedes an activity on the same surface', async () => {
    const firstSignal: AbortSignal[] = []
    const first = service.run(
      { key: 'first', surfaces: ['pane:changes'], label: 'First', delayMs: 0 },
      (signal) => {
        firstSignal.push(signal)
        return never<string>()
      },
    )
    expect(service.getPending('pane:changes')?.key).toBe('first')
    void service
      .run({ key: 'second', surfaces: ['pane:changes'], label: 'Second', delayMs: 0 }, () =>
        never<string>(),
      )
      .catch(() => undefined)
    expect(firstSignal[0]?.aborted).toBe(true)
    expect(service.getPending('pane:changes')?.key).toBe('second')
    await expect(first).rejects.toSatisfy(isPendingActivityCancelled)
  })

  it('escalates to a window status bar after the threshold', () => {
    void service
      .run(
        { key: 'a', surfaces: ['row:1'], label: 'Fetching', delayMs: 0, escalateAfterMs: 1000 },
        () => never(),
      )
      .catch(() => undefined)
    vi.advanceTimersByTime(999)
    expect(progress.calls).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(progress.calls[0]?.location).toBe(ProgressLocation.Window)
    expect(progress.calls[0]?.title).toBe('Fetching')
  })

  it('uses notification progress with cancel for cancellable activities', async () => {
    const promise = service.run(
      {
        key: 'a',
        surfaces: ['link:foo'],
        label: 'Searching',
        delayMs: 0,
        escalateAfterMs: 100,
        cancellable: true,
      },
      () => never(),
    )
    vi.advanceTimersByTime(100)
    expect(progress.calls[0]?.location).toBe(ProgressLocation.Notification)
    expect(progress.calls[0]?.cancellable).toBe(true)
    progress.tasks[0]?.cts.cancel()
    await expect(promise).rejects.toSatisfy(isPendingActivityCancelled)
    expect(service.getPending('link:foo')).toBeUndefined()
  })

  it('clears the surface and rejects when the task fails', async () => {
    const promise = service.run(
      { key: 'a', surfaces: ['row:1'], label: 'L', delayMs: 0 },
      async () => {
        throw new Error('boom')
      },
    )
    await expect(promise).rejects.toThrow('boom')
    expect(service.getPending('row:1')).toBeUndefined()
  })

  it('cancels a running activity by key and aborts its signal', async () => {
    const signals: AbortSignal[] = []
    const promise = service.run(
      { key: 'a', surfaces: ['row:1'], label: 'L', delayMs: 0 },
      (signal) => {
        signals.push(signal)
        return never()
      },
    )
    expect(service.getPending('row:1')?.key).toBe('a')

    service.cancel('a')

    expect(signals[0]?.aborted).toBe(true)
    expect(service.getPending('row:1')).toBeUndefined()
    await expect(promise).rejects.toSatisfy(isPendingActivityCancelled)
  })

  it('ignores cancel for an unknown key', () => {
    expect(() => service.cancel('missing')).not.toThrow()
  })

  it('clears the surface after success', async () => {
    const promise = service.run(
      { key: 'a', surfaces: ['row:1'], label: 'L', delayMs: 0 },
      async () => 'ok',
    )
    await expect(promise).resolves.toBe('ok')
    expect(service.getPending('row:1')).toBeUndefined()
  })
})
