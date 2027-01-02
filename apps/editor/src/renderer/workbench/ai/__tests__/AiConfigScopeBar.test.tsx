/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AiConfigScopeBar hook tests — persisted layer / target selection, target
 *  identity matching across async sub-project loads, and invalid-value fallback.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import {
  Emitter,
  IStorageService,
  IWorkspaceService,
  InstantiationService,
  ServiceCollection,
  StorageScope,
  URI,
  type IWorkspace,
} from '@universe-editor/platform'
import {
  ISubProjectService,
  type SubProjectScope,
} from '../../../services/acp/session/acpSubProjectService.js'
import type { ReactNode } from 'react'
import { ServicesContext } from '../../useService.js'
import { useAiConfigScope } from '../AiConfigScopeBar.js'

afterEach(() => cleanup())

const ROOT: SubProjectScope = {
  cwd: '/repo',
  authority: 'dev-host',
  source: 'workspace',
  label: 'Workspace root',
}
const APP: SubProjectScope = {
  cwd: '/repo/apps/web',
  authority: 'dev-host',
  source: 'configured',
  label: 'apps/web',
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

function makeSubProjectService(initial: readonly SubProjectScope[]) {
  const scopes = initial
  return {
    _serviceBrand: undefined,
    async getScopes(): Promise<SubProjectScope[]> {
      return [...scopes]
    },
    onDidChange: new Emitter<void>().event,
  } as unknown as ISubProjectService
}

function makeWorkspaceService(folder: URI | null) {
  let current: IWorkspace | null = folder ? { folder, name: folder.fsPath } : null
  const emitter = new Emitter<IWorkspace | null>()
  const service = {
    _serviceBrand: undefined,
    get current() {
      return current
    },
    onDidChangeWorkspace: emitter.event,
  } as unknown as IWorkspaceService
  return {
    service,
    setFolder(next: URI | null) {
      current = next ? { folder: next, name: next.fsPath } : null
      emitter.fire(current)
    },
  }
}

function renderScopeHook(
  subProjects: ISubProjectService,
  workspace: IWorkspaceService,
  storage: FakeStorage,
) {
  const services = new ServiceCollection()
  services.set(ISubProjectService, subProjects)
  services.set(IWorkspaceService, workspace)
  services.set(IStorageService, storage as unknown as IStorageService)
  const instantiation = new InstantiationService(services)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ServicesContext.Provider value={instantiation}>{children}</ServicesContext.Provider>
  )
  return renderHook(() => useAiConfigScope(), { wrapper })
}

describe('useAiConfigScope persistence', () => {
  it('restores the persisted layer and target folder', async () => {
    const workspace = makeWorkspaceService(URI.file('/repo'))
    const storage = new FakeStorage({
      'ai.settings.scope.layer': 'local',
      'ai.settings.scope.target': { cwd: '/repo/apps/web', authority: 'dev-host' },
    })
    const { result } = renderScopeHook(
      makeSubProjectService([ROOT, APP]),
      workspace.service,
      storage,
    )
    await waitFor(() => expect(result.current.scopes).toHaveLength(2))
    await waitFor(() => expect(result.current.layer).toBe('local'))
    await waitFor(() => expect(result.current.scopeIndex).toBe(1))
    expect(result.current.context).toEqual({ cwd: '/repo/apps/web', authority: 'dev-host' })
  })

  it('persists layer and target folder selections', async () => {
    const workspace = makeWorkspaceService(URI.file('/repo'))
    const storage = new FakeStorage()
    const { result } = renderScopeHook(
      makeSubProjectService([ROOT, APP]),
      workspace.service,
      storage,
    )
    await waitFor(() => expect(result.current.scopes).toHaveLength(2))

    act(() => result.current.setLayer('workspace'))
    act(() => result.current.setScopeIndex(1))

    expect(storage.set).toHaveBeenCalledWith(
      'ai.settings.scope.layer',
      'workspace',
      StorageScope.GLOBAL,
    )
    expect(storage.set).toHaveBeenCalledWith(
      'ai.settings.scope.target',
      { cwd: '/repo/apps/web', authority: 'dev-host' },
      StorageScope.GLOBAL,
    )
    expect(result.current.scopeIndex).toBe(1)
  })

  it('ignores invalid persisted values and falls back to workspace root', async () => {
    const workspace = makeWorkspaceService(URI.file('/repo'))
    const storage = new FakeStorage({
      'ai.settings.scope.layer': 'bogus',
      'ai.settings.scope.target': { cwd: 42 },
    })
    const { result } = renderScopeHook(
      makeSubProjectService([ROOT, APP]),
      workspace.service,
      storage,
    )
    await waitFor(() => expect(result.current.scopes).toHaveLength(2))

    expect(result.current.layer).toBe('global')
    expect(result.current.scopeIndex).toBe(0)
    expect(result.current.context?.cwd).toBe('/repo')
  })

  it('keeps the persisted layer for when a workspace opens later', async () => {
    const workspace = makeWorkspaceService(null)
    const storage = new FakeStorage({ 'ai.settings.scope.layer': 'workspace' })
    const { result } = renderScopeHook(makeSubProjectService([ROOT]), workspace.service, storage)
    await waitFor(() => expect(storage.get).toHaveBeenCalled())
    expect(result.current.layer).toBe('global')

    act(() => workspace.setFolder(URI.file('/repo')))
    await waitFor(() => expect(result.current.layer).toBe('workspace'))
  })
})
