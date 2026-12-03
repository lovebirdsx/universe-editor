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
  readonly calls: string[] = []
  readonly getConnection = vi.fn(async (authority: string): Promise<IRemoteConnection> => {
    this.calls.push(authority)
    return {} as IRemoteConnection
  })
  readonly getState = (_authority: string): RemoteConnectionState | undefined => this.state
  readonly isUserDisconnected = (_authority: string): boolean => this.userDisconnected
  readonly onDidChangeState = Event.None
}

function createLogger(): ILogger {
  return {
    level: 0,
    onDidChangeLogLevel: () => ({ dispose: () => undefined }),
    setLevel: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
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
  } = {},
): {
  controller: TriggerRemoteKeepAlive
  connections: FakeConnections
  clock: FakeClock
  ready: string[]
} {
  const connections = options.connections ?? new FakeConnections()
  const clock = options.clock ?? new FakeClock()
  const authorities = new Set(options.authorities ?? ['dev'])
  const ready: string[] = []
  const controller = new TriggerRemoteKeepAlive({
    logger: createLogger(),
    clock,
    connections: connections as unknown as IRemoteConnectionService,
    desiredAuthorities: () => authorities,
    onAuthorityReady: (authority) => ready.push(authority),
  })
  return { controller, connections, clock, ready }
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
})
