/*---------------------------------------------------------------------------------------------
 *  Tests for TriggerWindowHub ready acknowledgements. A forward IPC ack cannot
 *  identify its caller, so the per-window channel must stamp the sender; a plain
 *  workspace-name ack must never mark another window of the same workspace.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { URI, type ILogger, type IOpenWindowInfo } from '@universe-editor/platform'
import type { ITriggerRunHost } from '../../../../shared/ipc/triggerService.js'
import type { RoutedTrigger } from '../triggerTypes.js'
import { TriggerWindowHub } from '../triggerWindowHub.js'

const WORKSPACE = URI.file('X:/workspace')
const REMOTE_WORKSPACE = URI.from({
  scheme: 'remote-ssh',
  authority: 'dev',
  path: '/home/testuser/proj',
})

function remoteTrigger(): RoutedTrigger {
  return {
    id: 'remote-a',
    key: 'remote-a',
    workspace: REMOTE_WORKSPACE.toString(),
    workspaceUri: REMOTE_WORKSPACE,
  } as unknown as RoutedTrigger
}

function host(): ITriggerRunHost {
  return {
    _serviceBrand: undefined,
    startRun: vi.fn(async () => ({ sessionId: 'session-1' })),
    cancelRun: vi.fn(async () => undefined),
    isWorkspaceTrusted: vi.fn(async () => true),
  }
}

function createHub(onHostReady = vi.fn()): TriggerWindowHub {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as ILogger
  return new TriggerWindowHub({
    logger,
    hostWaitTimeoutMs: 10,
    hostWaitPollMs: 1,
    isRemoteIoAllowed: () => true,
    mayOpenRemoteWindow: () => false,
    failRunsForWindow: () => undefined,
    onWorkspaceFolder: () => undefined,
    onHostRegistered: () => undefined,
    onHostReady,
    onWindowFoldersChanged: () => undefined,
  })
}

describe('TriggerWindowHub ready ack', () => {
  it('marks only the acknowledging window when two windows share a workspace', () => {
    const hub = createHub()
    hub.registerHost(1, host(), WORKSPACE)
    hub.registerHost(2, host(), WORKSPACE)
    expect(hub.isHostReady(1)).toBe(false)
    expect(hub.isHostReady(2)).toBe(false)

    hub.markHostReady(WORKSPACE.toString(), 1)
    expect(hub.isHostReady(1)).toBe(true)
    expect(hub.isHostReady(2)).toBe(false)

    hub.markHostReady(WORKSPACE.toString(), 2)
    expect(hub.isHostReady(2)).toBe(true)
  })

  it('ignores an ack stamped with a window that has no registered host', () => {
    const hub = createHub()
    hub.registerHost(1, host(), WORKSPACE)

    hub.markHostReady(WORKSPACE.toString(), 99)
    expect(hub.isHostReady(99)).toBe(false)
  })

  it('does not broadcast an unidentified ack to multiple same-workspace windows', () => {
    const hub = createHub()
    hub.registerHost(1, host(), WORKSPACE)
    hub.registerHost(2, host(), WORKSPACE)

    hub.markHostReady(WORKSPACE.toString())
    expect(hub.isHostReady(1)).toBe(false)
    expect(hub.isHostReady(2)).toBe(false)
  })

  it('marks a sole same-workspace window for backward-compatible direct callers', () => {
    const onHostReady = vi.fn()
    const hub = createHub(onHostReady)
    hub.registerHost(1, host(), WORKSPACE)

    hub.markHostReady(WORKSPACE.toString())
    expect(hub.isHostReady(1)).toBe(true)
    expect(onHostReady).toHaveBeenCalledTimes(1)
  })
})

function createRemoteHub(
  options: {
    remoteIoAllowed?: boolean
    mayOpenRemoteWindow?: boolean
  } = {},
): {
  hub: TriggerWindowHub
  openWindow: ReturnType<typeof vi.fn>
  windows: IOpenWindowInfo[]
} {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as ILogger
  const windows: IOpenWindowInfo[] = []
  const openWindow = vi.fn(async (_folder: URI): Promise<void> => undefined)
  const hub = new TriggerWindowHub({
    logger,
    hostWaitTimeoutMs: 100,
    hostWaitPollMs: 10,
    isRemoteIoAllowed: () => options.remoteIoAllowed ?? true,
    mayOpenRemoteWindow: () => options.mayOpenRemoteWindow ?? true,
    failRunsForWindow: () => undefined,
    onWorkspaceFolder: () => undefined,
    onHostRegistered: () => undefined,
    onHostReady: () => undefined,
    onWindowFoldersChanged: () => undefined,
  })
  openWindow.mockImplementation(async (folder: URI) => {
    windows.push({ id: 1, folder: folder.toJSON(), name: 'remote' })
    hub.registerHost(1, host(), folder)
    hub.markHostReady(folder.toString(), 1)
  })
  hub.setProvider({
    getOpenWindowInfos: () => windows,
    openWindowForFolderInBackground: openWindow,
  })
  return { hub, openWindow, windows }
}

describe('TriggerWindowHub remote keep-alive', () => {
  it('defers instead of opening a window while the authority is not connected', async () => {
    const { hub, openWindow } = createRemoteHub({ remoteIoAllowed: false })

    await expect(hub.resolveHost(remoteTrigger())).rejects.toThrow(/not connected/)
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('defers without opening a window when keep-alive is off', async () => {
    const { hub, openWindow } = createRemoteHub({ mayOpenRemoteWindow: false })

    await expect(hub.resolveHost(remoteTrigger())).rejects.toThrow(/no open window/)
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('opens the remote workspace window and waits for its host when keep-alive allows it', async () => {
    const { hub, openWindow } = createRemoteHub()

    const { windowId } = await hub.resolveHost(remoteTrigger())

    expect(windowId).toBe(1)
    expect(openWindow).toHaveBeenCalledTimes(1)
    expect(openWindow.mock.calls[0]![0].toString()).toBe(REMOTE_WORKSPACE.toString())
  })

  it('coalesces concurrent opens of the same remote workspace', async () => {
    const { hub, openWindow, windows } = createRemoteHub()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    openWindow.mockImplementationOnce(async (folder: URI) => {
      windows.push({ id: 1, folder: folder.toJSON(), name: 'remote' })
      await gate
    })

    const first = hub.resolveHost(remoteTrigger())
    const second = hub.resolveHost(remoteTrigger())
    expect(openWindow).toHaveBeenCalledTimes(1)

    hub.registerHost(1, host(), REMOTE_WORKSPACE)
    hub.markHostReady(REMOTE_WORKSPACE.toString(), 1)
    release()

    await expect(first).resolves.toEqual({ host: expect.anything(), windowId: 1 })
    await expect(second).resolves.toEqual({ host: expect.anything(), windowId: 1 })
    expect(openWindow).toHaveBeenCalledTimes(1)
  })
})
