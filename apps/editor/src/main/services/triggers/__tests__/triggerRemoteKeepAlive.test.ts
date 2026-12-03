/*---------------------------------------------------------------------------------------------
 *  Remote keep-alive controller: which authorities get dialed, when retries happen,
 *  and how an explicit user disconnect wins over the background policy.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { Event, type ILogger } from '@universe-editor/platform'
import type {
  IRemoteConnection,
  IRemoteConnectionService,
  RemoteConnectionState,
} from '../../remote/remoteConnectionMainService.js'
import type { RemoteFailureKind } from '../../remote/remoteFailure.js'
import type { TriggerClock } from '../triggerClock.js'
import { TriggerRemoteKeepAlive } from '../triggerRemoteKeepAlive.js'

class FakeClock implements TriggerClock {
  private _now = 1_000_000
  private _seq = 0
  private readonly _timers = new Map<number, { at: number; callback: () => void }>()

  now = (): number => this._now

  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = ++this._seq
    this._timers.set(id, { at: this._now + Math.max(0, ms), callback })
    return id
  }

  clearTimeout = (handle: unknown): void => {
    this._timers.delete(handle as number)
  }

  async advance(ms: number): Promise<void> {
    const target = this._now + ms
    for (;;) {
      const next = [...this._timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0]
      if (next === undefined) break
      this._timers.delete(next[0])
      this._now = Math.max(this._now, next[1].at)
      next[1].callback()
      await settle()
    }
    this._now = target
  }
}

class FakeConnections {
  state: RemoteConnectionState | undefined = 'idle'
  userDisconnected = false
  failureKind: RemoteFailureKind | undefined = undefined
  readonly calls: string[] = []
  readonly getConnection = vi.fn(async (authority: string): Promise<IRemoteConnection> => {
    this.calls.push(authority)
    return {} as IRemoteConnection
  })
  readonly getState = (_authority: string): RemoteConnectionState | undefined => this.state
  readonly isUserDisconnected = (_authority: string): boolean => this.userDisconnected
  readonly getFailureKind = (_authority: string): RemoteFailureKind | undefined => this.failureKind
  readonly onDidChangeState = Event.None
}

interface LogRecord {
  readonly level: 'trace' | 'debug' | 'info' | 'warn' | 'error'
  readonly message: string
}

function createLogger(records: LogRecord[] = []): ILogger {
  const log =
    (level: LogRecord['level']) =>
    (message: unknown): void => {
      records.push({ level, message: String(message) })
    }
  return {
    level: 0,
    onDidChangeLogLevel: () => ({ dispose: () => undefined }),
    setLevel: () => undefined,
    trace: log('trace'),
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    flush: () => undefined,
  } as unknown as ILogger
}

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** mockRejectedValue would replace the implementation and lose the call log. */
function failConnections(connections: FakeConnections): void {
  connections.getConnection.mockImplementation(async (authority: string) => {
    connections.calls.push(authority)
    throw new Error('unreachable')
  })
}

function createController(
  options: {
    authorities?: readonly string[]
    connections?: FakeConnections
    clock?: FakeClock
    records?: LogRecord[]
    notify?: (title: string, body: string) => void
    hasWindow?: (authority: string) => boolean
  } = {},
): {
  controller: TriggerRemoteKeepAlive
  connections: FakeConnections
  clock: FakeClock
  ready: string[]
  records: LogRecord[]
} {
  const connections = options.connections ?? new FakeConnections()
  const clock = options.clock ?? new FakeClock()
  const records = options.records ?? []
  const authorities = new Set(options.authorities ?? ['dev'])
  const ready: string[] = []
  const controller = new TriggerRemoteKeepAlive({
    logger: createLogger(records),
    clock,
    connections: connections as unknown as IRemoteConnectionService,
    desiredAuthorities: () => authorities,
    onAuthorityReady: (authority) => ready.push(authority),
    ...(options.notify !== undefined ? { notify: options.notify } : {}),
    ...(options.hasWindow !== undefined ? { hasWindow: options.hasWindow } : {}),
  })
  return { controller, connections, clock, ready, records }
}

describe('TriggerRemoteKeepAlive', () => {
  it('does nothing while disabled', async () => {
    const { controller, connections, ready } = createController()
    controller.sync()
    await settle()
    expect(controller.enabled).toBe(false)
    expect(connections.getConnection).not.toHaveBeenCalled()
    expect(ready).toEqual([])
  })

  it('does not dial an authority that is already connected', async () => {
    const connections = new FakeConnections()
    connections.state = 'connected'
    const { controller, ready } = createController({ connections })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.getConnection).not.toHaveBeenCalled()
    expect(ready).toEqual(['dev'])
  })

  it('brings up a windowless authority and reports it ready', async () => {
    const { controller, connections, ready } = createController()
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toEqual(['dev'])
    expect(ready).toEqual(['dev'])
  })

  it('respects an explicit user disconnect', async () => {
    const connections = new FakeConnections()
    connections.userDisconnected = true
    const { controller } = createController({ connections })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.getConnection).not.toHaveBeenCalled()
  })

  it('retries a failed bring-up with the capped backoff', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)

    await clock.advance(60_000)
    expect(connections.calls).toHaveLength(2)
    await clock.advance(120_000)
    expect(connections.calls).toHaveLength(3)
    await clock.advance(10 * 60_000)
    expect(connections.calls).toHaveLength(4)
    controller.dispose()
  })

  it('clears the retry timer once the authority becomes connected', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)

    controller.onConnectionStateChange({ authority: 'dev', state: 'connected' })
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)
    controller.dispose()
  })

  it('stagger-starts multiple authorities', async () => {
    const connections = new FakeConnections()
    connections.getConnection.mockImplementation(async (authority: string) => {
      connections.calls.push(authority)
      return {} as IRemoteConnection
    })
    const clock = new FakeClock()
    const { controller } = createController({
      connections,
      clock,
      authorities: ['alpha', 'beta'],
    })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toEqual(['alpha'])
    await clock.advance(2_000)
    expect(connections.calls).toEqual(['alpha', 'beta'])
    controller.dispose()
  })

  it('stops retrying and queued work when disabled', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)
    controller.setEnabled(false)
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)
  })

  it('drops authorities that leave the desired set', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const authorities = new Set(['dev'])
    const controller = new TriggerRemoteKeepAlive({
      logger: createLogger(),
      clock,
      connections: connections as unknown as IRemoteConnectionService,
      desiredAuthorities: () => authorities,
      onAuthorityReady: () => undefined,
    })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)
    authorities.delete('dev')
    controller.sync()
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)
    controller.dispose()
  })

  it('stops retrying a permanent failure and notifies once', async () => {
    const connections = new FakeConnections()
    connections.failureKind = 'authentication'
    failConnections(connections)
    const clock = new FakeClock()
    const notify = vi.fn()
    const records: LogRecord[] = []
    const { controller } = createController({ connections, clock, notify, records })
    controller.setEnabled(true)
    controller.sync()
    await settle()

    expect(connections.calls).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]?.[1]).toContain('close the connection in the Remote Explorer')
    expect(records.filter((record) => record.level === 'warn')).toHaveLength(1)
    expect(records.some((record) => record.message.includes('kind=authentication'))).toBe(true)

    controller.sync()
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('skips the native notification when a window shows the authority', async () => {
    const connections = new FakeConnections()
    connections.failureKind = 'platform'
    failConnections(connections)
    const notify = vi.fn()
    const { controller } = createController({
      connections,
      notify,
      hasWindow: () => true,
    })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)
    expect(notify).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('stops retrying on a permanent failed event without dialing', async () => {
    const connections = new FakeConnections()
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    connections.state = 'failed'
    connections.failureKind = 'authentication'
    controller.onConnectionStateChange({
      authority: 'dev',
      state: 'failed',
      error: 'Permission denied',
    })
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(0)
    controller.dispose()
  })

  it('resumes retrying after an explicit user retry clears the failure kind', async () => {
    const connections = new FakeConnections()
    connections.failureKind = 'platform'
    failConnections(connections)
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)

    // Retry/connect/close clear the kind before firing idle.
    connections.failureKind = undefined
    controller.onConnectionStateChange({ authority: 'dev', state: 'idle' })
    controller.sync()
    await clock.advance(2_000)
    expect(connections.calls).toHaveLength(2)
    controller.dispose()
  })

  it('clears permanent markers when disabled so re-enabling dials again', async () => {
    const connections = new FakeConnections()
    connections.failureKind = 'authentication'
    failConnections(connections)
    const clock = new FakeClock()
    const { controller } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)

    controller.setEnabled(false)
    connections.failureKind = undefined
    controller.setEnabled(true)
    controller.sync()
    await clock.advance(2_000)
    expect(connections.calls).toHaveLength(2)
    controller.dispose()
  })

  it('cancels a scheduled retry when the host joins the ignored set and dials again on resume', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const { controller, records } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)

    // The persisted pause is already visible through isUserDisconnected().
    connections.userDisconnected = true
    controller.onIgnoredChanged(new Set(['dev']))
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)
    expect(records.some((record) => record.message.includes('disconnected by the user'))).toBe(true)

    connections.userDisconnected = false
    controller.onIgnoredChanged(new Set())
    await settle()
    expect(connections.calls).toHaveLength(2)
    controller.dispose()
  })

  it('clears the permanent + notified markers when a host is ignored, so a resume can notify again', async () => {
    const connections = new FakeConnections()
    connections.failureKind = 'authentication'
    failConnections(connections)
    const clock = new FakeClock()
    const notify = vi.fn()
    const { controller } = createController({ connections, clock, notify })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    expect(connections.calls).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)

    connections.userDisconnected = true
    controller.onIgnoredChanged(new Set(['dev']))
    await clock.advance(60 * 60_000)
    expect(connections.calls).toHaveLength(1)

    connections.userDisconnected = false
    controller.onIgnoredChanged(new Set())
    await settle()
    expect(connections.calls).toHaveLength(2)
    expect(notify).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('keeps retrying a transient outage instead of treating it as a pause', async () => {
    const connections = new FakeConnections()
    failConnections(connections)
    const clock = new FakeClock()
    const { controller, records } = createController({ connections, clock })
    controller.setEnabled(true)
    controller.sync()
    await settle()

    await clock.advance(60_000)
    await clock.advance(120_000)
    expect(connections.calls).toHaveLength(3)
    expect(records.some((record) => record.message.includes('failed permanently'))).toBe(false)
    expect(controller.enabledFor('dev')).toBe(true)
    controller.dispose()
  })

  it('describes failure code and cause in the log', async () => {
    const connections = new FakeConnections()
    connections.getConnection.mockImplementation(async (authority: string) => {
      connections.calls.push(authority)
      const cause = new Error('banner exchange')
      throw Object.assign(new Error('connection closed'), { code: 255, cause })
    })
    const records: LogRecord[] = []
    const { controller } = createController({ connections, records })
    controller.setEnabled(true)
    controller.sync()
    await settle()
    const warn = records.find((record) => record.level === 'warn')
    expect(warn?.message).toContain('code=255')
    expect(warn?.message).toContain('cause=banner exchange')
    controller.dispose()
  })
})
