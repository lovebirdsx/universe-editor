/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/main/services/remoteStatus/remoteStatusMainService.ts
 *  (stopServer window-close orchestration).
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { Emitter } from '@universe-editor/platform'
import { RemoteStatusMainService } from '../remoteStatusMainService.js'

function makeService() {
  const stopServer = vi.fn().mockResolvedValue(undefined)
  const closeConnection = vi.fn().mockResolvedValue(undefined)
  const retryConnection = vi.fn().mockResolvedValue(undefined)
  const clearIgnoredAuthority = vi.fn().mockResolvedValue(undefined)
  const getIgnoredAuthorities = vi.fn(() => ['paused-host'] as readonly string[])
  const ignoredEmitter = new Emitter<readonly string[]>()
  let resolveReady: (() => void) | undefined
  const whenIgnoredReady = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveReady = resolve
      }),
  )
  const remote = {
    onDidChangeState: new Emitter<never>().event,
    onDidChangeIgnored: ignoredEmitter.event,
    stopServer,
    closeConnection,
    retryConnection,
    whenIgnoredReady,
    getIgnoredAuthorities,
    clearIgnoredAuthority,
  }
  const environment = { isE2E: false }
  const svc = new RemoteStatusMainService(remote as never, environment as never)
  return {
    svc,
    stopServer,
    closeConnection,
    retryConnection,
    getIgnoredAuthorities,
    clearIgnoredAuthority,
    fireIgnored: (authorities: readonly string[]) => ignoredEmitter.fire(authorities),
    resolveReady: () => resolveReady?.(),
  }
}

describe('RemoteStatusMainService — stopServer', () => {
  it('stops the server directly when no windows participant is wired', async () => {
    const { svc, stopServer } = makeService()
    await expect(svc.stopServer('myhost')).resolves.toBe(true)
    expect(stopServer).toHaveBeenCalledWith('myhost')
  })

  it('closes the related windows first, then stops the server', async () => {
    const { svc, stopServer } = makeService()
    const closeWindowsForRemoteAuthority = vi.fn().mockResolvedValue(true)
    svc.setWindowsParticipant({ closeWindowsForRemoteAuthority })

    await expect(svc.stopServer('myhost')).resolves.toBe(true)

    expect(closeWindowsForRemoteAuthority).toHaveBeenCalledWith('myhost')
    expect(closeWindowsForRemoteAuthority.mock.invocationCallOrder[0]).toBeLessThan(
      stopServer.mock.invocationCallOrder[0]!,
    )
  })

  it('keeps the server running when the window close is vetoed', async () => {
    const { svc, stopServer } = makeService()
    svc.setWindowsParticipant({
      closeWindowsForRemoteAuthority: vi.fn().mockResolvedValue(false),
    })

    await expect(svc.stopServer('myhost')).resolves.toBe(false)

    expect(stopServer).not.toHaveBeenCalled()
  })
})

describe('RemoteStatusMainService — closeRemoteWorkspace', () => {
  it('disconnects directly when no windows participant is wired', async () => {
    const { svc, closeConnection } = makeService()
    await expect(svc.closeRemoteWorkspace('myhost')).resolves.toBe(true)
    expect(closeConnection).toHaveBeenCalledWith('myhost')
  })

  it('closes the related windows first, then disconnects the connection', async () => {
    const { svc, closeConnection } = makeService()
    const closeWindowsForRemoteAuthority = vi.fn().mockResolvedValue(true)
    svc.setWindowsParticipant({ closeWindowsForRemoteAuthority })

    await expect(svc.closeRemoteWorkspace('myhost')).resolves.toBe(true)

    expect(closeWindowsForRemoteAuthority).toHaveBeenCalledWith('myhost')
    expect(closeWindowsForRemoteAuthority.mock.invocationCallOrder[0]).toBeLessThan(
      closeConnection.mock.invocationCallOrder[0]!,
    )
  })

  it('keeps the connection up when the window close is vetoed', async () => {
    const { svc, closeConnection } = makeService()
    svc.setWindowsParticipant({
      closeWindowsForRemoteAuthority: vi.fn().mockResolvedValue(false),
    })

    await expect(svc.closeRemoteWorkspace('myhost')).resolves.toBe(false)

    expect(closeConnection).not.toHaveBeenCalled()
  })
})

describe('RemoteStatusMainService — persisted pause', () => {
  it('waits for the pause list to load before returning it', async () => {
    const { svc, getIgnoredAuthorities, resolveReady } = makeService()
    let resolved: readonly string[] | undefined
    const pending = svc.getIgnoredAuthorities().then((list) => {
      resolved = list
      return list
    })
    await Promise.resolve()
    expect(resolved).toBeUndefined()
    expect(getIgnoredAuthorities).not.toHaveBeenCalled()

    resolveReady()
    await expect(pending).resolves.toEqual(['paused-host'])
    expect(getIgnoredAuthorities).toHaveBeenCalledTimes(1)
  })

  it('forwards the ignore-change event to the renderer', () => {
    const { svc, fireIgnored } = makeService()
    const seen: (readonly string[])[] = []
    svc.onDidChangeIgnored((authorities) => seen.push(authorities))
    fireIgnored(['a', 'b'])
    expect(seen).toEqual([['a', 'b']])
  })

  it('forwards clearIgnoredAuthority without connecting', async () => {
    const { svc, clearIgnoredAuthority } = makeService()
    await svc.clearIgnoredAuthority('myhost')
    expect(clearIgnoredAuthority).toHaveBeenCalledWith('myhost')
  })

  it('awaits an explicit retry so a renderer host restart sees the new bring-up', async () => {
    const { svc, retryConnection } = makeService()
    await svc.retryConnection('myhost')
    expect(retryConnection).toHaveBeenCalledWith('myhost')
  })
})
