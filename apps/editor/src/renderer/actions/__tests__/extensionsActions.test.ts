/*---------------------------------------------------------------------------------------------
 *  Tests for the manual extension-host restart command: it drives the shared
 *  refreshExtensions() primitive and then offers a one-click Reload Window.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CancellationToken,
  CommandsRegistry,
  ICommandService,
  INotificationService,
  IProgressService,
  InstantiationService,
  ServiceCollection,
  Severity,
  registerAction2,
  type IDisposable,
  type ICommandService as ICommandServiceType,
  type INotificationService as INotificationServiceType,
  type IProgressService as IProgressServiceType,
} from '@universe-editor/platform'
import { IExtensionHostClientService } from '../../services/extensions/ExtensionHostClientService.js'
import { RestartExtensionHostAction } from '../extensionsActions.js'

const disposables: IDisposable[] = []

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.dispose()
  vi.restoreAllMocks()
})

interface NotifyOptions {
  severity: Severity
  message: string
  actions?: readonly { label: string; run: () => void }[]
}

function setup(refreshExtensions = vi.fn(async () => {})) {
  const notify = vi.fn((_options: NotifyOptions) => ({ id: 'n1', dispose: vi.fn() }))
  const executeCommand = vi.fn(async () => undefined)
  const services = new ServiceCollection()
  services.set(IExtensionHostClientService, {
    _serviceBrand: undefined,
    refreshExtensions,
  } as unknown as IExtensionHostClientService)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify,
  } as unknown as INotificationServiceType)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandServiceType)
  services.set(IProgressService, {
    _serviceBrand: undefined,
    withProgress: async (_options: unknown, task: (...args: never[]) => Promise<unknown>) =>
      task({ report() {} } as never, CancellationToken.None as never),
  } as unknown as IProgressServiceType)
  return { inst: new InstantiationService(services), notify, executeCommand, refreshExtensions }
}

async function execute(inst: InstantiationService): Promise<void> {
  await inst.invokeFunction(async (accessor) => {
    const command = CommandsRegistry.getCommand(RestartExtensionHostAction.ID)
    await command!.handler(accessor)
  })
}

describe('RestartExtensionHostAction', () => {
  it('restarts the host through the shared primitive', async () => {
    disposables.push(registerAction2(RestartExtensionHostAction))
    const { inst, refreshExtensions } = setup()

    await execute(inst)

    expect(refreshExtensions).toHaveBeenCalledOnce()
  })

  it('offers a Reload Window action after the restart', async () => {
    disposables.push(registerAction2(RestartExtensionHostAction))
    const { inst, notify } = setup()

    await execute(inst)

    expect(notify).toHaveBeenCalledOnce()
    const options = notify.mock.calls[0]![0]
    expect(options.severity).toBe(Severity.Info)
    expect(options.actions?.map((a) => a.label)).toEqual(['Reload Window'])
  })

  it('surfaces a retryable error when the restart throws', async () => {
    disposables.push(registerAction2(RestartExtensionHostAction))
    const refreshExtensions = vi.fn(async () => {
      throw new Error('boom')
    })
    const { inst, notify } = setup(refreshExtensions)

    await execute(inst)

    expect(notify).toHaveBeenCalledOnce()
    const options = notify.mock.calls[0]![0]
    expect(options.severity).toBe(Severity.Error)
    expect(options.message).toContain('Failed to restart the extension host')
    expect(options.message).toContain('boom')
    expect(options.actions?.map((a) => a.label)).toEqual(['Retry'])
  })

  it('runs the Reload Window command from the notification action', async () => {
    disposables.push(registerAction2(RestartExtensionHostAction))
    const { inst, notify, executeCommand } = setup()

    await execute(inst)

    const options = notify.mock.calls[0]![0]
    options.actions?.[0]?.run()
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow')
  })
})
