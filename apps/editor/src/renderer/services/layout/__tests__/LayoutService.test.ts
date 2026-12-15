import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  autorun,
  Emitter,
  Event,
  PartId,
  StorageScope,
  type IContextKeyService,
  type IEditorGroupsService,
  type IFocusableRegistry,
  type IStorageService,
  type IViewDescriptorService,
  type IViewsService,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { LayoutService } from '../LayoutService.js'
import { FakeWindowFocusService } from '../../windows/testing/fakeWindowFocusService.js'
import {
  IViewContainerMemoryService,
  ViewContainerMemoryService,
} from '../../focus/ViewContainerMemoryService.js'

interface FakeStorage extends IStorageService {
  readonly get: ReturnType<typeof vi.fn>
  readonly set: ReturnType<typeof vi.fn>
}

function makeStorage(initial: unknown = undefined): FakeStorage {
  const fake = {
    _serviceBrand: undefined,
    get: vi.fn().mockResolvedValue(initial),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    onDidChangeWorkspaceScope: Event.None,
  } as unknown as FakeStorage
  return fake
}

function makeScopedStorage(initial?: {
  global?: Record<string, unknown>
  workspace?: Record<string, unknown>
}): {
  service: IStorageService
  globalStore: Map<string, unknown>
  workspaceStore: Map<string, unknown>
  fireScope: () => void
} {
  const globalStore = new Map<string, unknown>(Object.entries(initial?.global ?? {}))
  const workspaceStore = new Map<string, unknown>(Object.entries(initial?.workspace ?? {}))
  const bucket = (scope: StorageScope | undefined) =>
    scope === StorageScope.WORKSPACE ? workspaceStore : globalStore
  const emitter = new Emitter<void>()
  const service: IStorageService = {
    _serviceBrand: undefined,
    get: async <T>(key: string, scope?: StorageScope) => bucket(scope).get(key) as T | undefined,
    set: async (key: string, value: unknown, scope?: StorageScope) => {
      bucket(scope).set(key, value)
    },
    remove: async (key: string, scope?: StorageScope) => {
      bucket(scope).delete(key)
    },
    onDidChangeWorkspaceScope: emitter.event,
  }
  return { service, globalStore, workspaceStore, fireScope: () => emitter.fire() }
}

function makeViewsService(): IViewsService {
  return {
    _serviceBrand: undefined,
    openViewContainer: vi.fn(),
    getActiveViewContainerId: vi.fn(),
  } as unknown as IViewsService
}

function makeFocusableRegistry(): IFocusableRegistry {
  return {
    _serviceBrand: undefined,
    register: vi.fn(() => ({ dispose() {} })),
    get: vi.fn(),
    onDidChange: Event.None,
  } as unknown as IFocusableRegistry
}

function makeViewContainerMemory(): IViewContainerMemoryService {
  return new ViewContainerMemoryService()
}

function makeEditorGroups(): IEditorGroupsService {
  return {
    _serviceBrand: undefined,
    activeGroup: { id: 0, activeEditor: undefined },
  } as unknown as IEditorGroupsService
}

function makeContextKeyService(): IContextKeyService {
  return {
    _serviceBrand: undefined,
    set: vi.fn(),
    get: vi.fn(),
  } as unknown as IContextKeyService
}

// current non-null keeps reconcileFromStorage() from waiting on the scope event.
function makeWorkspace(): IWorkspaceService {
  return { current: {} } as unknown as IWorkspaceService
}

/** The reads focusView/focusPart make; nothing here exercises collapsing. */
function makeViewDescriptors(): IViewDescriptorService {
  return {
    _serviceBrand: undefined,
    getViewsByContainer: vi.fn(() => []),
    getViewState: vi.fn(() => ({})),
    setViewCollapsed: vi.fn(),
  } as unknown as IViewDescriptorService
}

function newSvc(storage: IStorageService = makeStorage()): LayoutService {
  return new LayoutService(
    storage,
    makeViewsService(),
    makeFocusableRegistry(),
    makeViewContainerMemory(),
    makeEditorGroups(),
    makeContextKeyService(),
    makeWorkspace(),
    makeViewDescriptors(),
    new FakeWindowFocusService(),
  )
}

describe('LayoutService', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults primary parts to visible and panel to hidden', () => {
    const svc = newSvc()
    expect(svc.getVisible(PartId.ActivityBar)).toBe(true)
    expect(svc.getVisible(PartId.SideBar)).toBe(true)
    expect(svc.getVisible(PartId.Panel)).toBe(false)
    expect(svc.getVisible(PartId.SecondarySideBar)).toBe(false)
  })

  it('defaults sizes to sensible values', () => {
    const svc = newSvc()
    expect(svc.sizes.get()).toEqual({ sidebar: 240, secondarySidebar: 300, panel: 200 })
  })

  it('setVisible only notifies on actual change', () => {
    const svc = newSvc()
    const spy = vi.fn()
    const d = autorun((r) => {
      svc.visible.read(r)
      spy()
    })
    spy.mockClear()

    svc.setVisible(PartId.SideBar, true) // same value
    expect(spy).toHaveBeenCalledTimes(0)

    svc.setVisible(PartId.SideBar, false)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(svc.getVisible(PartId.SideBar)).toBe(false)
    d.dispose()
  })

  it('toggleVisible flips the part', () => {
    const svc = newSvc()
    svc.toggleVisible(PartId.Panel)
    expect(svc.getVisible(PartId.Panel)).toBe(true)
    svc.toggleVisible(PartId.Panel)
    expect(svc.getVisible(PartId.Panel)).toBe(false)
  })

  it('setVisible preserves other parts', () => {
    const svc = newSvc()
    svc.setVisible(PartId.SideBar, false)
    expect(svc.getVisible(PartId.ActivityBar)).toBe(true)
    expect(svc.getVisible(PartId.Panel)).toBe(false)
  })

  it('setSize updates observable and ignores no-op writes', () => {
    const svc = newSvc()
    const spy = vi.fn()
    const d = autorun((r) => {
      svc.sizes.read(r)
      spy()
    })
    spy.mockClear()

    svc.setSize('sidebar', 240) // same value
    expect(spy).toHaveBeenCalledTimes(0)

    svc.setSize('sidebar', 320)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(svc.sizes.get()).toEqual({ sidebar: 320, secondarySidebar: 300, panel: 200 })
    d.dispose()
  })

  it('load is a no-op when storage returns undefined', async () => {
    const svc = newSvc(makeStorage(undefined))
    await expect(svc.load()).resolves.toBeUndefined()
    expect(svc.sizes.get()).toEqual({ sidebar: 240, secondarySidebar: 300, panel: 200 })
  })

  it('load restores visible from WORKSPACE and sizes from GLOBAL', async () => {
    const { service, globalStore, workspaceStore } = makeScopedStorage({
      global: {
        'workbench.layoutSizes': {
          sizes: { sidebar: 333, secondarySidebar: 400, panel: 444 },
        },
      },
      workspace: {
        'workbench.layout': { visible: { [PartId.SideBar]: false } },
      },
    })
    const svc = newSvc(service)
    await svc.load()

    expect(svc.getVisible(PartId.SideBar)).toBe(false)
    expect(svc.sizes.get()).toEqual({ sidebar: 333, secondarySidebar: 400, panel: 444 })
    expect(globalStore.size).toBe(1)
    expect(workspaceStore.size).toBe(1)
    svc.dispose()
  })

  it('ignores layout keys stored in the wrong scope', async () => {
    const { service } = makeScopedStorage({
      global: { 'workbench.layout': { visible: { [PartId.SideBar]: false } } },
      workspace: { 'workbench.layoutSizes': { sizes: { sidebar: 333 } } },
    })
    const svc = newSvc(service)
    await svc.load()

    expect(svc.getVisible(PartId.SideBar)).toBe(true)
    expect(svc.sizes.get().sidebar).toBe(240)
    svc.dispose()
  })

  it('setSize triggers debounced save', async () => {
    const storage = makeStorage()
    const svc = newSvc(storage)
    svc.setSize('sidebar', 250)
    svc.setSize('sidebar', 260)
    svc.setSize('sidebar', 270)

    expect(storage.set).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(250)

    expect(storage.set).toHaveBeenCalledTimes(1)
    expect(storage.set).toHaveBeenCalledWith(
      'workbench.layoutSizes',
      expect.objectContaining({
        sizes: expect.objectContaining({ sidebar: 270, panel: 200 }),
      }),
      StorageScope.GLOBAL,
    )
  })

  it('stores pane sizes globally and visibility/maximized state per workspace', async () => {
    const storage = makeStorage()
    const svc = newSvc(storage)
    svc.setSize('sidebar', 320)
    svc.setVisible(PartId.Panel, true)
    svc.setPanelMaximized(true)
    await vi.advanceTimersByTimeAsync(250)

    expect(storage.set).toHaveBeenCalledWith(
      'workbench.layoutSizes',
      { sizes: expect.objectContaining({ sidebar: 320 }) },
      StorageScope.GLOBAL,
    )
    expect(storage.set).toHaveBeenCalledWith(
      'workbench.layout',
      expect.objectContaining({
        visible: expect.objectContaining({ [PartId.Panel]: true }),
        panelMaximized: true,
      }),
      StorageScope.WORKSPACE,
    )
  })

  it('keeps global pane sizes across a workspace switch while reloading visible state', async () => {
    const { service, workspaceStore, fireScope } = makeScopedStorage()
    const svc = newSvc(service)
    await svc.load()
    svc.setSize('sidebar', 350)
    svc.setVisible(PartId.Panel, true)
    svc.setPanelMaximized(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(svc.sizes.get().sidebar).toBe(350)

    // Switch to a workspace with no persisted layout: visible/maximized fall
    // back to defaults, while the global pane size stays as the user left it.
    workspaceStore.clear()
    fireScope()
    await vi.advanceTimersByTimeAsync(0)

    expect(svc.sizes.get().sidebar).toBe(350)
    expect(svc.getVisible(PartId.Panel)).toBe(false)
    expect(svc.panelMaximized.get()).toBe(false)
    svc.dispose()
  })

  it('flushes a pending global size write before dropping the debounce on workspace switch', async () => {
    const { service, globalStore, workspaceStore, fireScope } = makeScopedStorage()
    const svc = newSvc(service)
    await svc.load()
    svc.setSize('sidebar', 360)
    // Switch before the debounce fires: the size write belongs to no
    // workspace, so it must not be lost; no workspace state may leak either.
    fireScope()
    await vi.advanceTimersByTimeAsync(0)

    expect(globalStore.get('workbench.layoutSizes')).toEqual({
      sizes: expect.objectContaining({ sidebar: 360 }),
    })
    expect(workspaceStore.has('workbench.layout')).toBe(false)
    svc.dispose()
  })

  it('reloads non-empty workspace layout on switch while keeping global sizes', async () => {
    const { service, fireScope, workspaceStore } = makeScopedStorage({
      global: {
        'workbench.layoutSizes': {
          sizes: { sidebar: 333, secondarySidebar: 300, panel: 200 },
        },
      },
      workspace: {
        'workbench.layout': { visible: { [PartId.Panel]: true }, panelMaximized: false },
      },
    })
    const svc = newSvc(service)
    await svc.load()
    expect(svc.getVisible(PartId.Panel)).toBe(true)

    workspaceStore.set('workbench.layout', {
      visible: { [PartId.Panel]: false, [PartId.SecondarySideBar]: true },
      panelMaximized: true,
    })
    fireScope()
    await vi.advanceTimersByTimeAsync(0)

    expect(svc.sizes.get().sidebar).toBe(333)
    expect(svc.getVisible(PartId.Panel)).toBe(false)
    expect(svc.getVisible(PartId.SecondarySideBar)).toBe(true)
    expect(svc.panelMaximized.get()).toBe(true)
    svc.dispose()
  })

  it('reconcile replaces workspace layout and resets keys deleted from storage', async () => {
    const { service, workspaceStore } = makeScopedStorage({
      workspace: {
        'workbench.layout': {
          visible: { [PartId.SideBar]: false, [PartId.Panel]: true },
          panelMaximized: true,
        },
      },
    })
    const svc = newSvc(service)
    await svc.load()
    expect(svc.getVisible(PartId.SideBar)).toBe(false)
    expect(svc.panelMaximized.get()).toBe(true)

    workspaceStore.set('workbench.layout', { visible: { [PartId.Panel]: true } })
    await svc.reconcileFromStorage()

    expect(svc.getVisible(PartId.SideBar)).toBe(true)
    expect(svc.getVisible(PartId.Panel)).toBe(true)
    expect(svc.panelMaximized.get()).toBe(false)
    svc.dispose()
  })

  it('rechecks when a workspace switch races the initial layout read', async () => {
    const base = makeScopedStorage({
      workspace: { 'workbench.layout': { visible: { [PartId.SideBar]: false } } },
    })
    let resolveFirst: ((value: unknown) => void) | undefined
    const firstRead = new Promise<unknown>((resolve) => {
      resolveFirst = resolve
    })
    let calls = 0
    const service: IStorageService = {
      ...base.service,
      get: <T>(key: string, storageScope?: StorageScope): Promise<T | undefined> => {
        if (
          key === 'workbench.layout' &&
          storageScope === StorageScope.WORKSPACE &&
          calls++ === 0
        ) {
          return firstRead as Promise<T | undefined>
        }
        return base.service.get<T>(key, storageScope)
      },
    }
    const svc = newSvc(service)
    const reconcile = svc.reconcileFromStorage()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)

    base.workspaceStore.set('workbench.layout', { visible: { [PartId.Panel]: true } })
    base.fireScope()
    resolveFirst?.(undefined)
    await reconcile

    expect(svc.getVisible(PartId.Panel)).toBe(true)
    expect(svc.getVisible(PartId.SideBar)).toBe(true)
    svc.dispose()
  })

  it('save() before reconcile does not overwrite persisted state', async () => {
    const { service, globalStore, workspaceStore } = makeScopedStorage({
      global: {
        'workbench.layoutSizes': {
          sizes: { sidebar: 333, secondarySidebar: 300, panel: 200 },
        },
      },
      workspace: { 'workbench.layout': { visible: { [PartId.SideBar]: false } } },
    })
    const svc = newSvc(service)
    await svc.save()

    expect(globalStore.get('workbench.layoutSizes')).toEqual({
      sizes: { sidebar: 333, secondarySidebar: 300, panel: 200 },
    })
    expect(workspaceStore.get('workbench.layout')).toEqual({
      visible: { [PartId.SideBar]: false },
    })
    svc.dispose()
  })

  it('setVisible also triggers persist', async () => {
    const storage = makeStorage()
    const svc = newSvc(storage)
    svc.setVisible(PartId.Panel, true)
    await vi.advanceTimersByTimeAsync(250)

    expect(storage.set).toHaveBeenCalledTimes(1)
  })

  it('save() flushes pending debounce immediately', async () => {
    const storage = makeStorage()
    const svc = newSvc(storage)
    svc.setSize('panel', 300)
    await svc.save()

    expect(storage.set).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
    expect(storage.set).toHaveBeenCalledTimes(1)
  })

  it('round-trip: sidebar resize persists and is restored on next load', async () => {
    // Session 1: user drags sidebar to 350px, app saves on debounce
    let savedPayload: unknown
    const storage1 = makeStorage()
    storage1.set.mockImplementation((_key: string, value: unknown) => {
      savedPayload = value
      return Promise.resolve()
    })
    const svc1 = newSvc(storage1)
    svc1.setSize('sidebar', 350)
    await vi.advanceTimersByTimeAsync(250)
    expect(storage1.set).toHaveBeenCalledTimes(1)

    // Session 2: new LayoutService instance with same storage, loads persisted state
    const storage2 = makeStorage(savedPayload)
    const svc2 = newSvc(storage2)
    await svc2.load()

    expect(svc2.sizes.get().sidebar).toBe(350)
    expect(storage2.set).not.toHaveBeenCalled()
  })
})
