/*---------------------------------------------------------------------------------------------
 *  Portal → QuickPickVimService attachment contract: the panel handle is paired
 *  with the QuickInputService session id and a stale panel's cleanup must never
 *  clear the newer session's handle.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import {
  ContextKeyService,
  Event,
  IContextKeyService,
  IQuickInputService,
  IStorageService,
  InstantiationService,
  ServiceCollection,
  type IStorageService as IStorageServiceType,
} from '@universe-editor/platform'
import { QuickInputPortal } from '../QuickInput.js'
import { ServicesContext } from '../../useService.js'
import { QuickInputService } from '../../../services/quickInput/QuickInputService.js'
import { IQuickPickVimService } from '../../../services/quickInput/quickPickVimService.js'

class FakeStorage implements IStorageServiceType {
  declare readonly _serviceBrand: undefined
  private readonly _map = new Map<string, unknown>()
  readonly onDidChangeWorkspaceScope = Event.None
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this._map.get(key) as T | undefined
  }
  async set(key: string, value: unknown): Promise<void> {
    this._map.set(key, value)
  }
  async remove(key: string): Promise<void> {
    this._map.delete(key)
  }
}

function createFakeQuickPickVim(enabled = true, browsing = false) {
  return {
    onDidChangeBrowsing: Event.None,
    onDidChangeActive: Event.None,
    isActive: () => enabled,
    isBrowsing: () => browsing,
    isEnabledFor: () => enabled,
    attachPanel: vi.fn(),
  }
}

function renderPortal(enabled = true, browsing = false) {
  const services = new ServiceCollection()
  services.set(IStorageService, new FakeStorage())
  services.set(IContextKeyService, new ContextKeyService())
  const instantiation = new InstantiationService(services)
  const svc = instantiation.createInstance(QuickInputService)
  const quickPickVim = createFakeQuickPickVim(enabled, browsing)
  services.set(IQuickInputService, svc)
  services.set(IQuickPickVimService, quickPickVim as never)
  const view = render(
    <ServicesContext.Provider value={new InstantiationService(services)}>
      <QuickInputPortal />
    </ServicesContext.Provider>,
  )
  return { svc, quickPickVim, view }
}

const handlesOf = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.filter(([, handle]) => handle !== null) as [number, unknown][]

afterEach(() => cleanup())

describe('QuickInputPortal — Vim navigation handle attachment', () => {
  it('attaches the panel handle with the current session id and clears it on close', async () => {
    const { svc, quickPickVim } = renderPortal()

    await act(async () => {
      void svc.pick([{ id: 'a', label: 'Alpha' }])
    })
    const handles = handlesOf(quickPickVim.attachPanel)
    expect(handles.length).toBeGreaterThan(0)
    expect(handles.at(-1)?.[0]).toBe(svc.currentSessionId)
    expect(handles.at(-1)?.[1]).toBeTruthy()

    await act(async () => {
      svc.hide()
    })
    expect(quickPickVim.attachPanel).toHaveBeenLastCalledWith(svc.currentSessionId, null)
  })

  it('keeps the new session attached when an old panel unmounts', async () => {
    const { svc, quickPickVim } = renderPortal()

    await act(async () => {
      void svc.pick([{ id: 'a', label: 'Alpha' }])
    })
    const firstSession = svc.currentSessionId

    await act(async () => {
      svc.hide()
      void svc.pick([{ id: 'b', label: 'Beta' }])
    })
    const secondSession = svc.currentSessionId
    expect(secondSession).toBe(firstSession + 1)

    const handles = handlesOf(quickPickVim.attachPanel)
    expect(handles.at(-1)?.[0]).toBe(secondSession)
    expect(handles.at(-1)?.[1]).toBeTruthy()
    // The old panel's cleanup carries only the old session id.
    const currentHandles = handles.filter(([sessionId]) => sessionId === secondSession)
    expect(currentHandles.length).toBeGreaterThan(0)
    const attached = currentHandles.at(-1)?.[1] as { setNavigating(active: boolean): void }
    // StrictMode re-runs the effect, so the last call must leave the new handle attached.
    expect(quickPickVim.attachPanel).toHaveBeenLastCalledWith(secondSession, attached)
    // The old panel's cleanup only clears the old session id.
    const clears = quickPickVim.attachPanel.mock.calls.filter(([, handle]) => handle === null)
    expect(clears.some(([sessionId]) => sessionId === firstSession)).toBe(true)

    attached.setNavigating(true)
    await act(async () => {
      svc.hide()
    })
    expect(quickPickVim.attachPanel).toHaveBeenLastCalledWith(secondSession, null)
  })

  it('renders no Vim navigation chrome and attaches nothing for an excluded picker', async () => {
    const { svc, quickPickVim } = renderPortal(false)

    await act(async () => {
      void svc.pick([{ id: 'a', label: 'Alpha' }])
    })
    expect(screen.queryByTestId('quick-input')).toBeTruthy()
    expect(screen.queryByTestId('quick-input-navigation-label')).toBeNull()
    expect(screen.queryByTestId('quick-input-navigation-hint')).toBeNull()
    expect(quickPickVim.attachPanel).not.toHaveBeenCalled()
  })

  it('renders BROWSE from the first commit when the session starts browsing', async () => {
    const { svc } = renderPortal(true, true)

    await act(async () => {
      void svc.pick([{ id: 'a', label: 'Alpha' }])
    })
    expect(screen.getByTestId('quick-input').getAttribute('data-navigation')).toBe('browse')
    expect(screen.getByTestId('quick-input-navigation-label').textContent).toBe('BROWSE')
    const input = screen.getByTestId('quick-input-field') as HTMLInputElement
    expect(input.readOnly).toBe(true)
  })
})
