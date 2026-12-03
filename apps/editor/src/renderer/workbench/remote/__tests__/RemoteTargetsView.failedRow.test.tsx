/*---------------------------------------------------------------------------------------------
 *  A failed Remote Explorer target row must offer both recovery paths (Retry +
 *  Close) and surface why it failed — otherwise a permanently failing background
 *  keep-alive has no user-visible way to stop dialing.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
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

function setup(
  sshTargets: readonly RemoteSshTarget[],
  connections: readonly RemoteConnectionStatusDto[],
): void {
  const commandService = {
    _serviceBrand: undefined,
    executeCommand: vi.fn(() => Promise.resolve(undefined)),
  } as unknown as ICommandServiceType

  const workspaceService = {
    _serviceBrand: undefined,
    recent: [],
    onDidChangeRecent: Event.None,
  } as unknown as IWorkspaceServiceType

  const explorerService: IRemoteExplorerServiceType = {
    _serviceBrand: undefined,
    sshTargets: observableValue<readonly RemoteSshTarget[]>('t.ssh', sshTargets),
    wslDistros: observableValue<readonly WslDistroDto[]>('t.wsl', []),
    connections: observableValue<readonly RemoteConnectionStatusDto[]>('t.conn', connections),
    ignoredAuthorities: observableValue<readonly string[]>('t.ignored', []),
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
}

afterEach(() => {
  cleanup()
  while (disposables.length > 0) disposables.pop()?.dispose()
})

describe('RemoteTargetsView failed row', () => {
  it('offers Retry + Close and shows the failure reason in the tooltip', () => {
    setup(
      [{ host: 'deadhost', manual: false }],
      [
        {
          authority: 'deadhost',
          state: 'failed',
          errorMessage: 'SSH connection failed: Connection refused',
        },
      ],
    )

    const label = screen.getByText('deadhost')
    expect(label.getAttribute('data-tooltip')).toBe(
      'deadhost (connection failed)\nSSH connection failed: Connection refused',
    )
    expect(screen.getByRole('button', { name: 'Retry Connection' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close Connection' })).toBeTruthy()
  })
})
