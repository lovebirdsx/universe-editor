import { describe, expect, it, vi } from 'vitest'
import {
  CancellationToken,
  ProgressLocation,
  URI,
  type IProgressOptions,
  type IProgressService,
  type IProgressStep,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { RemoteConnectIntentService } from '../../remote/RemoteConnectIntentService.js'
import { openFolderWithProgress } from '../openFolderWithProgress.js'

function makeProgress(seen: IProgressOptions[]): IProgressService {
  return {
    _serviceBrand: undefined,
    async withProgress<R>(
      options: IProgressOptions,
      task: (
        progress: { report(value: IProgressStep): void },
        token: CancellationToken,
      ) => Promise<R>,
    ): Promise<R> {
      seen.push(options)
      return task({ report() {} }, CancellationToken.None)
    },
  } as unknown as IProgressService
}

describe('openFolderWithProgress', () => {
  it('opens a local folder under window progress without recording a connect intent', async () => {
    const options: IProgressOptions[] = []
    const intents = new RemoteConnectIntentService()
    const beginSpy = vi.spyOn(intents, 'begin')
    const openFolder = vi.fn(async () => undefined)
    const workspace = { openFolder } as unknown as IWorkspaceService

    await openFolderWithProgress(
      { progress: makeProgress(options), workspace, connectIntents: intents },
      URI.file('X:/workspace/project'),
    )

    expect(openFolder).toHaveBeenCalledOnce()
    expect(options[0]?.location).toBe(ProgressLocation.Window)
    expect(beginSpy).not.toHaveBeenCalled()
  })

  it('records a connect intent for the remote authority for the duration of the open', async () => {
    const options: IProgressOptions[] = []
    const intents = new RemoteConnectIntentService()
    let intentDuringOpen = false
    const openFolder = vi.fn(async () => {
      intentDuringOpen = intents.has('alice@example.com')
    })
    const workspace = { openFolder } as unknown as IWorkspaceService

    await openFolderWithProgress(
      { progress: makeProgress(options), workspace, connectIntents: intents },
      URI.parse('remote-ssh://alice@example.com/home/u/proj'),
      'Opening proj…',
    )

    expect(intentDuringOpen).toBe(true)
    expect(intents.has('alice@example.com')).toBe(false)
    expect(options[0]?.title).toBe('Opening proj…')
  })

  it('clears the connect intent when opening fails', async () => {
    const options: IProgressOptions[] = []
    const intents = new RemoteConnectIntentService()
    const workspace = {
      openFolder: vi.fn(async () => {
        throw new Error('boom')
      }),
    } as unknown as IWorkspaceService

    await expect(
      openFolderWithProgress(
        { progress: makeProgress(options), workspace, connectIntents: intents },
        URI.parse('remote-ssh://alice@example.com/home/u/proj'),
      ),
    ).rejects.toThrow('boom')
    expect(intents.has('alice@example.com')).toBe(false)
  })
})
