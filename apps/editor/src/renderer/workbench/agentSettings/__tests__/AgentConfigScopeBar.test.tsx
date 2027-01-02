/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AgentConfigScopeBar tests — layer / target-directory selection, disabled
 *  project/local layers without a workspace, and effective/inherited hints.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import {
  Emitter,
  IStorageService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  StorageScope,
  URI,
} from '@universe-editor/platform'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../../../services/acp/session/acpSubProjectService.js'
import { ServicesContext } from '../../useService.js'
import {
  AgentConfigLayerHint,
  AgentConfigScopeBar,
  useAgentConfigScope,
  type AgentConfigScopeState,
} from '../AgentConfigScopeBar.js'

afterEach(() => cleanup())

const WORKSPACE: SubProjectScope = {
  cwd: '/repo',
  authority: 'dev-host',
  source: 'workspace',
  label: 'Workspace',
}
const CONFIGURED: SubProjectScope = {
  cwd: '/repo/apps/web',
  authority: 'dev-host',
  source: 'configured',
  label: 'apps/web',
}
const DETECTED: SubProjectScope = {
  cwd: '/repo/packages/lib',
  authority: 'dev-host',
  source: 'detected',
  label: 'packages/lib',
}

function makeSubProjectService(initial: readonly SubProjectScope[]) {
  let scopes = initial
  const emitter = new Emitter<void>()
  const service = {
    _serviceBrand: undefined,
    async getScopes(): Promise<SubProjectScope[]> {
      return [...scopes]
    },
    onDidChange: emitter.event,
  } as unknown as ISubProjectService
  return {
    service,
    setScopes(next: readonly SubProjectScope[]) {
      scopes = next
      emitter.fire()
    },
  }
}

class FakeStorage {
  readonly records = new Map<string, unknown>()
  readonly get = vi.fn(async (key: string) => this.records.get(key))
  readonly set = vi.fn(async (key: string, value: unknown) => {
    this.records.set(key, value)
  })
  readonly remove = vi.fn(async (key: string) => {
    this.records.delete(key)
  })

  constructor(initial?: Readonly<Record<string, unknown>>) {
    for (const [key, value] of Object.entries(initial ?? {})) this.records.set(key, value)
  }
}

function renderScopeHook(
  service: ISubProjectService,
  workspace?: IWorkspaceService,
  storage?: FakeStorage,
) {
  const services = new ServiceCollection()
  services.set(ISubProjectService, service)
  if (workspace) services.set(IWorkspaceService, workspace)
  if (storage) services.set(IStorageService, storage as unknown as IStorageService)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  return renderHook(() => useAgentConfigScope(), { wrapper })
}

function makeWorkspaceService(initialFolder: URI | null) {
  let current: { folder: URI; name: string } | null = initialFolder
    ? { folder: initialFolder, name: initialFolder.fsPath }
    : null
  const emitter = new Emitter<{ folder: URI; name: string } | null>()
  const service = {
    _serviceBrand: undefined,
    get current() {
      return current
    },
    onDidChangeWorkspace: emitter.event,
  } as unknown as IWorkspaceService
  return {
    service,
    switchTo(folder: URI | null) {
      current = folder ? { folder, name: folder.fsPath } : null
      emitter.fire(current)
    },
  }
}

function makeDeferredSubProjectService() {
  const pending: { resolve: (scopes: SubProjectScope[]) => void }[] = []
  const emitter = new Emitter<void>()
  const service = {
    _serviceBrand: undefined,
    getScopes(): Promise<SubProjectScope[]> {
      return new Promise((resolve) => pending.push({ resolve }))
    },
    onDidChange: emitter.event,
  } as unknown as ISubProjectService
  return { service, pending }
}

function makeState(overrides: Partial<AgentConfigScopeState> = {}): AgentConfigScopeState {
  return {
    scope: 'project',
    cwd: '/repo',
    authority: 'dev-host',
    scopes: [WORKSPACE, CONFIGURED, DETECTED],
    workspaceAvailable: true,
    setScope: vi.fn(),
    setTarget: vi.fn(),
    ...overrides,
  }
}

describe('useAgentConfigScope', () => {
  it('defaults the target directory to the workspace root', async () => {
    const fake = makeSubProjectService([DETECTED, WORKSPACE, CONFIGURED])
    const { result } = renderScopeHook(fake.service)
    await waitFor(() => expect(result.current.scopes).toHaveLength(3))

    expect(result.current.scope).toBe('user')
    expect(result.current.workspaceAvailable).toBe(true)
    expect(result.current.cwd).toBe('/repo')
    expect(result.current.authority).toBe('dev-host')

    act(() => result.current.setScope('project'))
    expect(result.current.scope).toBe('project')
    act(() => result.current.setTarget('/repo/apps/web', 'dev-host'))
    expect(result.current.cwd).toBe('/repo/apps/web')
    expect(result.current.authority).toBe('dev-host')
  })

  it('resets a stale target when the scope list changes', async () => {
    const fake = makeSubProjectService([WORKSPACE, CONFIGURED])
    const { result } = renderScopeHook(fake.service)
    await waitFor(() => expect(result.current.scopes).toHaveLength(2))
    act(() => {
      result.current.setScope('local')
      result.current.setTarget('/repo/apps/web', 'dev-host')
    })
    expect(result.current.cwd).toBe('/repo/apps/web')

    act(() => fake.setScopes([WORKSPACE]))
    await waitFor(() => expect(result.current.cwd).toBe('/repo'))
  })

  it('immediately retargets to the new workspace root while scopes are still loading', async () => {
    const workspace = makeWorkspaceService(URI.from({ scheme: 'file', path: '/repoA' }))
    const subProjects = makeDeferredSubProjectService()
    const { result } = renderScopeHook(subProjects.service, workspace.service)
    await waitFor(() => expect(subProjects.pending.length).toBeGreaterThan(0))
    const initialPending = subProjects.pending.length
    expect(result.current.cwd).toBe('/repoA')
    expect(result.current.workspaceAvailable).toBe(true)

    act(() => result.current.setScope('project'))
    expect(result.current.scope).toBe('project')

    act(() => workspace.switchTo(URI.from({ scheme: 'file', path: '/repoB' })))
    // Before the new getScopes resolves, the target must already be the new root.
    expect(result.current.cwd).toBe('/repoB')
    await waitFor(() => expect(subProjects.pending.length).toBeGreaterThan(initialPending))
    const nextPending = subProjects.pending.slice(initialPending)

    // A stale response for the previous workspace must be dropped.
    await act(async () => {
      for (const entry of subProjects.pending.slice(0, initialPending)) {
        entry.resolve([WORKSPACE, CONFIGURED])
      }
    })
    expect(result.current.cwd).toBe('/repoB')
    expect(result.current.scopes).toEqual([
      expect.objectContaining({ cwd: '/repoB', source: 'workspace' }),
    ])

    await act(async () => {
      for (const entry of nextPending) {
        entry.resolve([
          { cwd: '/repoB', source: 'workspace', label: 'Workspace' },
          { cwd: '/repoB/apps/web', source: 'configured', label: 'apps/web' },
        ])
      }
    })
    expect(result.current.scopes).toHaveLength(2)
    expect(result.current.cwd).toBe('/repoB')
    act(() => result.current.setTarget('/repoB/apps/web', undefined))
    expect(result.current.cwd).toBe('/repoB/apps/web')
  })

  it('updates the target authority immediately when switching remote workspaces', async () => {
    const folderA = URI.from({ scheme: 'remote-ssh', authority: 'host-a', path: '/repo' })
    const folderB = URI.from({ scheme: 'remote-ssh', authority: 'host-b', path: '/repo' })
    const workspace = makeWorkspaceService(folderA)
    const subProjects = makeDeferredSubProjectService()
    const { result } = renderScopeHook(subProjects.service, workspace.service)
    await waitFor(() => expect(subProjects.pending.length).toBeGreaterThan(0))
    expect(result.current.authority).toBe('host-a')

    act(() => workspace.switchTo(folderB))
    expect(result.current.authority).toBe('host-b')
    expect(result.current.cwd).toBe('/repo')
  })

  it('restores the persisted layer and target directory', async () => {
    const fake = makeSubProjectService([WORKSPACE, CONFIGURED])
    const storage = new FakeStorage({
      'agent.settings.scope.layer': 'local',
      'agent.settings.scope.target': { cwd: '/repo/apps/web', authority: 'dev-host' },
    })
    const { result } = renderScopeHook(fake.service, undefined, storage)
    await waitFor(() => expect(result.current.scope).toBe('local'))
    await waitFor(() => expect(result.current.cwd).toBe('/repo/apps/web'))
  })

  it('persists layer and target directory changes', async () => {
    const fake = makeSubProjectService([WORKSPACE, CONFIGURED])
    const storage = new FakeStorage()
    const { result } = renderScopeHook(fake.service, undefined, storage)
    await waitFor(() => expect(result.current.scopes).toHaveLength(2))

    act(() => result.current.setScope('project'))
    act(() => result.current.setTarget('/repo/apps/web', 'dev-host'))

    expect(storage.set).toHaveBeenCalledWith(
      'agent.settings.scope.layer',
      'project',
      StorageScope.GLOBAL,
    )
    expect(storage.set).toHaveBeenCalledWith(
      'agent.settings.scope.target',
      { cwd: '/repo/apps/web', authority: 'dev-host' },
      StorageScope.GLOBAL,
    )
  })

  it('ignores invalid persisted values', async () => {
    const fake = makeSubProjectService([DETECTED, WORKSPACE, CONFIGURED])
    const storage = new FakeStorage({
      'agent.settings.scope.layer': 'invalid',
      'agent.settings.scope.target': { cwd: '' },
    })
    const { result } = renderScopeHook(fake.service, undefined, storage)
    await waitFor(() => expect(result.current.scopes).toHaveLength(3))

    expect(result.current.scope).toBe('user')
    expect(result.current.cwd).toBe('/repo')
  })

  it('falls back to user when no workspace is open', async () => {
    const fake = makeSubProjectService([])
    const { result } = renderScopeHook(fake.service)
    await waitFor(() => expect(result.current.scopes).toEqual([]))
    expect(result.current.workspaceAvailable).toBe(false)
    expect(result.current.cwd).toBeUndefined()

    act(() => result.current.setScope('project'))
    expect(result.current.scope).toBe('user')
  })
})

describe('AgentConfigScopeBar', () => {
  it('switches the layer and picks a sub-project target directory', () => {
    const state = makeState()
    render(<AgentConfigScopeBar state={state} />)

    fireEvent.click(screen.getByTestId('agent-config-scope-select'))
    fireEvent.click(screen.getByRole('option', { name: 'Local (this machine only)' }))
    expect(state.setScope).toHaveBeenCalledWith('local')

    fireEvent.click(screen.getByTestId('agent-config-target-select'))
    fireEvent.click(screen.getByRole('option', { name: 'apps/web — Configured project' }))
    expect(state.setTarget).toHaveBeenCalledWith('/repo/apps/web', 'dev-host')
  })

  it('hides the target directory picker on the user layer', () => {
    render(<AgentConfigScopeBar state={makeState({ scope: 'user' })} />)
    expect(screen.queryByTestId('agent-config-target-select')).toBeNull()
  })

  it('disables project/local layers without a workspace', () => {
    const state = makeState({
      scope: 'user',
      cwd: undefined,
      authority: undefined,
      scopes: [],
      workspaceAvailable: false,
    })
    render(<AgentConfigScopeBar state={state} />)

    fireEvent.click(screen.getByTestId('agent-config-scope-select'))
    const project = screen.getByRole('option', { name: 'Project (shared in working directory)' })
    const local = screen.getByRole('option', { name: 'Local (this machine only)' })
    expect(project.getAttribute('aria-disabled')).toBe('true')
    expect(local.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(project)
    expect(state.setScope).not.toHaveBeenCalled()
    expect(screen.getByText(/Open a workspace folder/)).toBeTruthy()
  })
})

describe('AgentConfigLayerHint', () => {
  it('shows the inherited value for an empty project/local field', () => {
    render(
      <AgentConfigLayerHint
        scope="project"
        own={undefined}
        effective="user-model"
        effectiveSource="user"
        inherited="user-model"
        inheritedSource="user"
      />,
    )
    expect(screen.getByText('Inherited: user-model (User)')).toBeTruthy()
    expect(screen.queryByText('Effective: user-model (User)')).toBeNull()
  })

  it('hides the effective line when the edited layer itself supplies it', () => {
    render(
      <AgentConfigLayerHint
        scope="project"
        own="project-model"
        effective="project-model"
        effectiveSource="project"
        inherited="user-model"
        inheritedSource="user"
      />,
    )
    expect(screen.queryByTestId('agent-config-layer-hint')).toBeNull()
  })

  it('shows the effective value when a higher layer overrides the edited one', () => {
    render(
      <AgentConfigLayerHint
        scope="project"
        own={undefined}
        effective="local-model"
        effectiveSource="local"
        inherited="user-model"
        inheritedSource="user"
      />,
    )
    expect(screen.getByText('Inherited: user-model (User)')).toBeTruthy()
    expect(screen.getByText('Effective: local-model (Local)')).toBeTruthy()
  })
})
