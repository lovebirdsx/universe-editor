import {
  ICommandService,
  IFileSearchService,
  IFileService,
  INotificationService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  URI,
} from '@universe-editor/platform'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { ServicesContext } from '../../useService.js'
import { useMarkdownRevealFileLink } from '../useMarkdownRevealFileLink.js'

const REVEAL_COMMAND = 'workbench.files.action.revealInOsExplorer'
const ROOT = URI.from({ scheme: 'remote-ssh', authority: 'wsl+ubuntu2004', path: '/repo/docs' })

function mount(options: {
  exists?: (uri: URI) => boolean
  workspace?: URI
  relPaths?: readonly string[]
}) {
  const executeCommand = vi.fn().mockResolvedValue(undefined)
  const notify = vi.fn()
  const services = new ServiceCollection()
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  services.set(IFileService, {
    _serviceBrand: undefined,
    exists: async (uri: URI) => options.exists?.(uri) ?? false,
  } as never)
  services.set(INotificationService, { _serviceBrand: undefined, notify } as never)
  if (options.workspace) {
    services.set(IWorkspaceService, {
      _serviceBrand: undefined,
      current: { folder: options.workspace, name: 'proj' },
      onDidChangeWorkspace: () => ({ dispose: () => {} }),
    } as never)
  }
  if (options.relPaths) {
    services.set(IFileSearchService, {
      _serviceBrand: undefined,
      search: async () => ({
        relPaths: options.relPaths,
        limitHit: false,
        filesWalked: 0,
        directoriesWalked: 0,
        durationMs: 0,
      }),
    } as never)
  }
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  const { result } = renderHook(() => useMarkdownRevealFileLink(ROOT), { wrapper })
  return { reveal: result.current, executeCommand, notify }
}

afterEach(cleanup)

describe('useMarkdownRevealFileLink', () => {
  it('resolves a relative link and reveals it through the existing command', async () => {
    const { reveal, executeCommand } = mount({
      exists: (uri) => uri.path.endsWith('/repo/docs/src/a.ts'),
    })

    reveal('src/a.ts')

    await waitFor(() => expect(executeCommand).toHaveBeenCalled())
    expect(executeCommand.mock.calls[0]?.[0]).toBe(REVEAL_COMMAND)
    const uri = executeCommand.mock.calls[0]?.[1] as URI
    expect(uri.path).toBe('/repo/docs/src/a.ts')
  })

  it('reports a missing file without invoking the command', async () => {
    const { reveal, executeCommand, notify } = mount({ exists: () => false })

    reveal('missing.ts')

    await waitFor(() => expect(notify).toHaveBeenCalled())
    expect(executeCommand).not.toHaveBeenCalled()
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining('File does not exist'),
    })
  })

  it('reports an ambiguous suffix match instead of guessing', async () => {
    const { reveal, executeCommand, notify } = mount({
      exists: () => false,
      workspace: ROOT,
      relPaths: ['a/x.ts', 'b/x.ts'],
    })

    reveal('x.ts')

    await waitFor(() => expect(notify).toHaveBeenCalled())
    expect(executeCommand).not.toHaveBeenCalled()
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining('Multiple files match'),
    })
  })
})
