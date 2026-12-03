/*---------------------------------------------------------------------------------------------
 *  A persisted-paused host stays visible in the Remote Explorer but offers only
 *  Resume (plus Forget for a synthetic row) — clicking the row must not dial.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  ContextKeyService,
  Event,
  ICommandService,
  IContextKeyService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  observableValue,
  type ICommandService as ICommandServiceType,
  type IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import type {
  RemoteConnectionStatusDto,
  WslDistroDto,
} from '../../../../shared/ipc/remoteStatusService.js'
import {
  IRemoteExplorerService,
  type IRemoteExplorerService as IRemoteExplorerServiceType,
  type RemoteSshTarget,
} from '../../../services/remote/RemoteExplorerService.js'
import { ServicesContext } from '../../useService.js'
import { RemoteTargetsView } from '../RemoteTargetsView.js'

const disposables: { dispose(): void }[] = []

function setup(input: {
  sshTargets?: readonly RemoteSshTarget[]
  connections?: readonly RemoteConnectionStatusDto[]
  ignoredAuthorities?: readonly string[]
}): { executeCommand: ReturnType<typeof vi.fn> } {
  const executeCommand = vi.fn(() => Promise.resolve(undefined))
  const commandService = {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandServiceType

  const workspaceService = {
    _serviceBrand: undefined,
    recent: [],
    onDidChangeRecent: Event.None,
  } as unknown as IWorkspaceServiceType

  const explorerService: IRemoteExplorerServiceType = {
    _serviceBrand: undefined,
    sshTargets: observableValue<readonly RemoteSshTarget[]>('t.ssh', input.sshTargets ?? []),
    wslDistros: observableValue<readonly WslDistroDto[]>('t.wsl', []),
    connections: observableValue<readonly RemoteConnectionStatusDto[]>(
      't.conn',
      input.connections ?? [],
    ),
    ignoredAuthorities: observableValue<readonly string[]>(
      't.ignored',
      input.ignoredAuthorities ?? [],
    ),
    refresh: vi.fn(() => Promise.resolve()),
    addManualHost: vi.fn(() => Promise.resolve()),
    removeManualHost: vi.fn(() => Promise.resolve()),
  }

  const contextKeyService = new ContextKeyService()
  disposables.push(contextKeyService)

  const services = new ServiceCollection()
  services.set(ICommandService, commandService)
  services.set(IContextKeyService, contextKeyService)
  services.set(IWorkspaceService, workspaceService)
  services.set(IRemoteExplorerService, explorerService)

  render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <RemoteTargetsView />
    </ServicesContext.Provider>,
  )
  return { executeCommand }
}

afterEach(() => {
  cleanup()
  while (disposables.length > 0) disposables.pop()?.dispose()
})

describe('RemoteTargetsView paused host row', () => {
  it('shows the pause tooltip instead of the failure and offers only Resume', () => {
    setup({
      sshTargets: [{ host: 'pausedhost', manual: false }],
      connections: [
        {
          authority: 'pausedhost',
          state: 'failed',
          errorMessage: 'SSH connection failed: Connection refused',
        },
      ],
      ignoredAuthorities: ['pausedhost'],
    })

    const label = screen.getByText('pausedhost')
    expect(label.getAttribute('data-tooltip')).toBe('pausedhost (paused — host ignored)')
    expect(screen.getByRole('button', { name: 'Resume Connection' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry Connection' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close Connection' })).toBeNull()
  })

  it('does not dial or open a folder when the paused row is clicked', () => {
    const { executeCommand } = setup({
      sshTargets: [{ host: 'pausedhost', manual: false }],
      connections: [{ authority: 'pausedhost', state: 'connected' }],
      ignoredAuthorities: ['pausedhost'],
    })

    fireEvent.click(screen.getByText('pausedhost'))
    expect(executeCommand).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Resume Connection' }))
    expect(executeCommand).toHaveBeenCalledWith('remote.resumeConnection', 'pausedhost')
  })

  it('keeps Forget available on a paused authority that has no other source', () => {
    const { executeCommand } = setup({ ignoredAuthorities: ['forgotten-host'] })

    expect(screen.getByRole('button', { name: 'Resume Connection' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Forget' }))
    expect(executeCommand).toHaveBeenCalledWith('remote.removeManualHost', 'forgotten-host')
  })
})
