import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ContextKeyService,
  Emitter,
  NullLogger,
  StorageScope,
  ViewContainerLocation,
  ViewContainerRegistry,
  ViewRegistry,
  type ILoggerService,
  type IStorageService,
  type IWorkspaceService,
  type StorageValueChange,
} from '@universe-editor/platform'
import { applyMergePatch } from '../../../../shared/storage/mergePatch.js'
import { ViewDescriptorService } from '../ViewDescriptorService.js'

function makeStorage(initial?: {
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
  const scope = new Emitter<void>()
  const service: IStorageService = {
    _serviceBrand: undefined,
    get: async <T>(key: string, storageScope?: StorageScope) =>
      bucket(storageScope).get(key) as T | undefined,
    set: async (key: string, value: unknown, storageScope?: StorageScope) => {
      bucket(storageScope).set(key, value)
    },
    remove: async (key: string, storageScope?: StorageScope) => {
      bucket(storageScope).delete(key)
    },
    onDidChangeWorkspaceScope: scope.event,
  }
  return { service, globalStore, workspaceStore, fireScope: () => scope.fire() }
}

function makeSharedStorage(initial?: {
  global?: Record<string, unknown>
  workspace?: Record<string, unknown>
}): {
  createClient: () => IStorageService
  globalStore: Map<string, unknown>
  workspaceStore: Map<string, unknown>
} {
  const globalStore = new Map<string, unknown>(Object.entries(initial?.global ?? {}))
  const workspaceStore = new Map<string, unknown>(Object.entries(initial?.workspace ?? {}))
  const bucket = (scope: StorageScope | undefined) =>
    scope === StorageScope.WORKSPACE ? workspaceStore : globalStore
  const clients: Array<{
    service: IStorageService
    onDidChangeValue: Emitter<StorageValueChange>
  }> = []
  let mergeChain: Promise<void> = Promise.resolve()

  const broadcast = (origin: IStorageService, key: string) => {
    for (const client of clients) {
      if (client.service === origin) continue
      client.onDidChangeValue.fire({ key, scope: StorageScope.GLOBAL })
    }
  }

  const createClient = (): IStorageService => {
    const scopeEmitter = new Emitter<void>()
    const valueEmitter = new Emitter<StorageValueChange>()
    const service: IStorageService = {
      _serviceBrand: undefined,
      get: async <T>(key: string, scope?: StorageScope) => bucket(scope).get(key) as T | undefined,
      set: async (key: string, value: unknown, scope?: StorageScope) => {
        bucket(scope).set(key, value)
        if (scope !== StorageScope.WORKSPACE) broadcast(service, key)
      },
      remove: async (key: string, scope?: StorageScope) => {
        bucket(scope).delete(key)
        if (scope !== StorageScope.WORKSPACE) broadcast(service, key)
      },
      mergeGlobal: async (key: string, patch: unknown) => {
        const task = mergeChain.then(async () => {
          const next = applyMergePatch(globalStore.get(key), patch)
          if (next === undefined) globalStore.delete(key)
          else globalStore.set(key, next)
          broadcast(service, key)
          return next
        })
        mergeChain = task.then(
          () => undefined,
          () => undefined,
        )
        return task
      },
      onDidChangeValue: valueEmitter.event,
      onDidChangeWorkspaceScope: scopeEmitter.event,
    }
    clients.push({ service, onDidChangeValue: valueEmitter })
    return service
  }

  return { createClient, globalStore, workspaceStore }
}

const hydratedWorkspace = { current: {} } as unknown as IWorkspaceService

const stubLoggerService = {
  createLogger: () => new NullLogger(),
} as unknown as ILoggerService

const disposables: Array<{ dispose: () => void }> = []

function registerContainer(id: string, location: ViewContainerLocation, order = 1) {
  disposables.push(
    ViewContainerRegistry.registerViewContainer({ id, label: id, icon: 'files', order, location }),
  )
}

function registerView(
  id: string,
  containerId: string,
  order = 1,
  canMoveView = true,
  when?: string,
) {
  disposables.push(
    ViewRegistry.registerView({
      id,
      name: id,
      containerId,
      componentKey: `${id}.component`,
      order,
      ...(canMoveView ? {} : { canMoveView: false }),
      ...(when !== undefined ? { when } : {}),
    }),
  )
}

function makeService(storage: IStorageService, contextKeys: ContextKeyService) {
  disposables.push(contextKeys)
  return new ViewDescriptorService(storage, hydratedWorkspace, contextKeys, stubLoggerService)
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('ViewDescriptorService', () => {
  beforeEach(() => {
    registerContainer('test.cA', ViewContainerLocation.SideBar, 1)
    registerContainer('test.cB', ViewContainerLocation.Panel, 2)
    registerView('test.v1', 'test.cA', 1)
    registerView('test.v2', 'test.cA', 2)
    registerView('test.v3', 'test.cB', 1)
  })

  afterEach(() => {
    while (disposables.length) disposables.pop()?.dispose()
  })

  it('resolves default container and location from the registry', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cA')
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v1', 'test.v2'])
    expect(svc.getViewContainerLocation('test.cA')).toBe(ViewContainerLocation.SideBar)
    svc.dispose()
  })

  it('moves a view to another container and reflects it in queries', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v2'])
    expect(svc.getViewsByContainer('test.cB').map((v) => v.id)).toContain('test.v1')
    svc.dispose()
  })

  it('refuses to move a view marked canMoveView: false', () => {
    registerView('test.locked', 'test.cA', 3, false)
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewsToContainer(['test.locked'], 'test.cB')
    expect(svc.getViewContainerByViewId('test.locked')?.id).toBe('test.cA')
    svc.dispose()
  })

  it('reorders views within a container', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewInContainer('test.cA', 'test.v2', 'test.v1')
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v2', 'test.v1'])
    svc.dispose()
  })

  it('generates a container when moving a view to a location, recycled when emptied', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewToLocation('test.v1', ViewContainerLocation.SecondarySideBar)

    const generated = svc.getViewContainersByLocation(ViewContainerLocation.SecondarySideBar)
    expect(generated).toHaveLength(1)
    const genId = generated[0]!.id
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe(genId)

    // Moving the only view away empties the generated container → it recycles.
    svc.moveViewsToContainer(['test.v1'], 'test.cA')
    expect(svc.getViewContainersByLocation(ViewContainerLocation.SecondarySideBar)).toHaveLength(0)
    expect(ViewContainerRegistry.getViewContainer(genId)).toBeUndefined()
    svc.dispose()
  })

  it('moves a whole container to another location', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewContainerToLocation('test.cA', ViewContainerLocation.Panel)
    expect(svc.getViewContainerLocation('test.cA')).toBe(ViewContainerLocation.Panel)
    expect(svc.getViewContainersByLocation(ViewContainerLocation.Panel).map((c) => c.id)).toContain(
      'test.cA',
    )
    svc.dispose()
  })

  it('persists layout customizations globally and collapse state per workspace', async () => {
    const { service, globalStore, workspaceStore } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    svc.setViewCollapsed('test.v2', true)
    await svc.save()
    svc.dispose()

    // Layout customizations live in the profile-wide GLOBAL key...
    expect(globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewLocations: { 'test.v1': 'test.cB' },
    })
    // ...while per-view collapse/size stays tied to the WORKSPACE bucket.
    expect(workspaceStore.get('workbench.viewStates')).toMatchObject({
      viewStates: { 'test.v2': { collapsed: true } },
    })
    expect(globalStore.has('workbench.viewStates')).toBe(false)
    expect(workspaceStore.has('workbench.viewCustomizations')).toBe(false)

    // A fresh service reading the same storage restores customizations.
    const svc2 = makeService(service, new ContextKeyService())
    await svc2.load()
    expect(svc2.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')
    expect(svc2.getViewState('test.v2').collapsed).toBe(true)
    svc2.dispose()
  })

  it('persists view and container order globally', async () => {
    const { service, globalStore } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewInContainer('test.cA', 'test.v2', 'test.v1')
    svc.moveViewContainerToLocation('test.cA', ViewContainerLocation.Panel)
    svc.moveContainerInLocation('test.cA', 'test.cB')
    await svc.save()

    expect(globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewOrders: { 'test.v1': 1, 'test.v2': 0 },
      containerLocations: { 'test.cA': ViewContainerLocation.Panel },
      containerOrders: { 'test.cA': 0, 'test.cB': 1 },
    })
    svc.dispose()
  })

  it('keeps global customizations across a workspace switch and reloads only workspace view state', async () => {
    const { service, workspaceStore, fireScope } = makeStorage({
      workspace: {
        'workbench.viewStates': {
          viewStates: { 'test.v1': { collapsed: true, size: 180 } },
        },
      },
    })
    const svc = makeService(service, new ContextKeyService())
    await svc.load()
    expect(svc.getViewState('test.v1').collapsed).toBe(true)
    expect(svc.getPersistedViewSize('test.v1')).toBe(180)

    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    svc.moveViewInContainer('test.cB', 'test.v1', 'test.v3')
    await svc.save()
    expect(svc.getViewsByContainer('test.cB').map((v) => v.id)).toEqual(['test.v1', 'test.v3'])

    // Switch workspace: the new bucket has its own view state and no layout key.
    workspaceStore.clear()
    workspaceStore.set('workbench.viewStates', {
      viewStates: { 'test.v2': { collapsed: true } },
    })
    fireScope()
    await tick()

    // Global layout customizations survive the switch...
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')
    expect(svc.getViewsByContainer('test.cB').map((v) => v.id)).toEqual(['test.v1', 'test.v3'])
    // ...while per-workspace view state is replaced by the new bucket's.
    expect(svc.getViewState('test.v1').collapsed).toBeUndefined()
    expect(svc.getPersistedViewSize('test.v1')).toBeUndefined()
    expect(svc.getViewState('test.v2').collapsed).toBe(true)
    svc.dispose()
  })

  it('reads customizations from GLOBAL and view states from WORKSPACE only', async () => {
    const { service } = makeStorage({
      global: {
        'workbench.viewStates': { viewStates: { 'test.v1': { collapsed: true } } },
      },
      workspace: {
        'workbench.viewCustomizations': { viewLocations: { 'test.v1': 'test.cB' } },
      },
    })
    const svc = makeService(service, new ContextKeyService())
    await svc.load()

    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cA')
    expect(svc.getViewState('test.v1').collapsed).toBeUndefined()
    svc.dispose()
  })

  it('flushes a pending global layout write on workspace switch', async () => {
    const { service, globalStore, workspaceStore, fireScope } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    await svc.load()
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    fireScope()
    await tick()

    expect(globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewLocations: { 'test.v1': 'test.cB' },
    })
    expect(workspaceStore.has('workbench.viewCustomizations')).toBe(false)
    svc.dispose()
  })

  it('keeps a GLOBAL customization made while the initial read is pending', async () => {
    const base = makeStorage()
    let resolveRead: ((value: unknown) => void) | undefined
    const pending = new Promise<unknown>((resolve) => {
      resolveRead = resolve
    })
    let deferred = false
    const service: IStorageService = {
      ...base.service,
      get: <T>(key: string, storageScope?: StorageScope): Promise<T | undefined> => {
        if (
          key === 'workbench.viewCustomizations' &&
          storageScope === StorageScope.GLOBAL &&
          !deferred
        ) {
          deferred = true
          return pending as Promise<T | undefined>
        }
        return base.service.get<T>(key, storageScope)
      },
    }
    const svc = makeService(service, new ContextKeyService())
    const reconcile = svc.reconcileFromStorage()
    await tick()

    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    resolveRead?.({ viewLocations: { 'test.v3': 'test.cA' } })
    await reconcile
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')
    expect(svc.getViewContainerByViewId('test.v3')?.id).toBe('test.cA')

    await svc.save()
    expect(base.globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewLocations: { 'test.v1': 'test.cB', 'test.v3': 'test.cA' },
    })
    svc.dispose()
  })

  it('reconcile replaces global customizations and recycles stale generated containers', async () => {
    const { service, globalStore } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewToLocation('test.v3', ViewContainerLocation.SideBar)
    const genId = svc
      .getViewContainersByLocation(ViewContainerLocation.SideBar)
      .find((c) => c.id !== 'test.cA')!.id
    await svc.save()

    await svc.reconcileFromStorage()
    expect(svc.getViewContainerByViewId('test.v3')?.id).toBe(genId)
    expect(ViewContainerRegistry.getViewContainer(genId)).toBeDefined()

    globalStore.delete('workbench.viewCustomizations')
    await svc.reconcileFromStorage()
    expect(svc.getViewContainerByViewId('test.v3')?.id).toBe('test.cB')
    expect(ViewContainerRegistry.getViewContainer(genId)).toBeUndefined()
    expect(svc.getViewContainersByLocation(ViewContainerLocation.SideBar).map((c) => c.id)).toEqual(
      ['test.cA'],
    )
    svc.dispose()
  })

  it('does not suspend persistence while a workspace-state read is in flight', async () => {
    const base = makeStorage()
    let resolveRead: ((value: unknown) => void) | undefined
    const pendingRead = new Promise<unknown>((resolve) => {
      resolveRead = resolve
    })
    let calls = 0
    const service: IStorageService = {
      ...base.service,
      get: <T>(key: string, storageScope?: StorageScope): Promise<T | undefined> => {
        if (
          key === 'workbench.viewStates' &&
          storageScope === StorageScope.WORKSPACE &&
          calls++ === 0
        ) {
          return pendingRead as Promise<T | undefined>
        }
        return base.service.get<T>(key, storageScope)
      },
    }
    const svc = makeService(service, new ContextKeyService())
    const reconcile = svc.reconcileFromStorage()
    await tick()

    // The workspace-state read is still pending; a GLOBAL layout mutation must
    // still be queued for persistence, and a WORKSPACE mutation must survive
    // the late load landing.
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    svc.setViewCollapsed('test.v2', true)
    resolveRead?.(undefined)
    await reconcile
    await new Promise((r) => setTimeout(r, 230))

    expect(svc.getViewState('test.v2').collapsed).toBe(true)
    expect(base.globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewLocations: { 'test.v1': 'test.cB' },
    })
    expect(base.workspaceStore.get('workbench.viewStates')).toMatchObject({
      viewStates: { 'test.v2': { collapsed: true } },
    })
    svc.dispose()
  })

  it('reloads when a workspace switch races the initial reconcile', async () => {
    const base = makeStorage({
      workspace: {
        'workbench.viewStates': { viewStates: { 'test.v1': { collapsed: true } } },
      },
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
          key === 'workbench.viewStates' &&
          storageScope === StorageScope.WORKSPACE &&
          calls++ === 0
        ) {
          return firstRead as Promise<T | undefined>
        }
        return base.service.get<T>(key, storageScope)
      },
    }
    const svc = makeService(service, new ContextKeyService())
    const reconcile = svc.reconcileFromStorage()
    await tick()

    // The workspace swaps while the old read is in flight; the pre-initial-load
    // guard swallows the event, so the loader must re-read on its own.
    base.workspaceStore.set('workbench.viewStates', {
      viewStates: { 'test.v3': { collapsed: true } },
    })
    base.fireScope()
    resolveFirst?.({ viewStates: { 'test.v1': { collapsed: true } } })
    await reconcile

    expect(svc.getViewState('test.v1').collapsed).toBeUndefined()
    expect(svc.getViewState('test.v3').collapsed).toBe(true)
    svc.dispose()
  })

  it('save() before reconcile does not overwrite persisted state with defaults', async () => {
    const { service, globalStore, workspaceStore } = makeStorage({
      global: {
        'workbench.viewCustomizations': { viewLocations: { 'test.v1': 'test.cB' } },
      },
    })
    const svc = makeService(service, new ContextKeyService())
    await svc.save()

    expect(globalStore.get('workbench.viewCustomizations')).toEqual({
      viewLocations: { 'test.v1': 'test.cB' },
    })
    expect(workspaceStore.has('workbench.viewStates')).toBe(false)
    svc.dispose()
  })

  it('setViewSizes persists only when asked (layout bookkeeping stays in memory)', async () => {
    const { service, globalStore, workspaceStore } = makeStorage()
    const svc = makeService(service, new ContextKeyService())

    // Default: bookkeeping only — no debounced persist even if the value
    // changed (first-layout even split, container resizes, corrections).
    svc.setViewSizes([{ id: 'test.v1', size: 200 }])
    expect(svc.getViewState('test.v1').size).toBe(200)
    await new Promise((r) => setTimeout(r, 250))
    expect(workspaceStore.has('workbench.viewStates')).toBe(false)
    expect(globalStore.has('workbench.viewCustomizations')).toBe(false)

    // persist: true marks a user action and flushes even when the in-memory
    // value already matches (disk may hold nothing or an older value).
    svc.setViewSizes([{ id: 'test.v1', size: 200 }], { persist: true })
    await new Promise((r) => setTimeout(r, 250))
    const persisted = workspaceStore.get('workbench.viewStates') as {
      viewStates: Record<string, { size?: number }>
    }
    expect(persisted.viewStates['test.v1']?.size).toBe(200)
    svc.dispose()
  })

  it('getPersistedViewSize is immune to layout bookkeeping overwrites', async () => {
    const { service, workspaceStore } = makeStorage()
    const svc = makeService(service, new ContextKeyService())

    // User sash drag-end persists the dragged sizes.
    svc.setViewSizes(
      [
        { id: 'test.v1', size: 420 },
        { id: 'test.v2', size: 300 },
      ],
      { persist: true },
    )
    expect(svc.getPersistedViewSize('test.v1')).toBe(420)

    // Layout noise (e.g. Allotment's greedy first-layout split) overwrites the
    // live bookkeeping, but never the authoritative persisted map.
    svc.setViewSizes([
      { id: 'test.v1', size: 632 },
      { id: 'test.v2', size: 88 },
    ])
    expect(svc.getViewState('test.v1').size).toBe(632)
    expect(svc.getPersistedViewSize('test.v1')).toBe(420)
    expect(svc.getPersistedViewSize('test.v2')).toBe(300)

    // An unrelated persist (collapse bumps and schedules a save) must
    // serialize the authoritative sizes, not the layout noise.
    svc.setViewCollapsed('test.v3', true)
    await new Promise((r) => setTimeout(r, 250))
    const persisted = workspaceStore.get('workbench.viewStates') as {
      viewStates: Record<string, { size?: number }>
    }
    expect(persisted.viewStates['test.v1']?.size).toBe(420)
    expect(persisted.viewStates['test.v2']?.size).toBe(300)
    svc.dispose()
  })

  it('reconcile rebuilds persisted sizes from storage', async () => {
    const { service } = makeStorage({
      workspace: {
        'workbench.viewStates': {
          viewStates: { 'test.v1': { size: 420 }, 'test.v2': { size: 300, collapsed: true } },
        },
      },
    })
    const svc = makeService(service, new ContextKeyService())
    await svc.load()
    expect(svc.getPersistedViewSize('test.v1')).toBe(420)
    expect(svc.getPersistedViewSize('test.v2')).toBe(300)

    // Live bookkeeping may move on; the persisted value stays authoritative.
    svc.setViewSizes([{ id: 'test.v1', size: 632 }])
    expect(svc.getViewState('test.v1').size).toBe(632)
    expect(svc.getPersistedViewSize('test.v1')).toBe(420)
    svc.dispose()
  })

  it('re-registers generated containers on load', async () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewToLocation('test.v3', ViewContainerLocation.SideBar)
    const genId = svc
      .getViewContainersByLocation(ViewContainerLocation.SideBar)
      .find((c) => c.id !== 'test.cA')!.id
    await svc.save()
    svc.dispose()

    const svc2 = makeService(service, new ContextKeyService())
    await svc2.load()
    expect(svc2.getViewContainerByViewId('test.v3')?.id).toBe(genId)
    expect(ViewContainerRegistry.getViewContainer(genId)).toBeDefined()
    svc2.dispose()
  })

  it('bumps version on mutation so observers re-read', () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    const before = svc.version.get()
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    expect(svc.version.get()).toBeGreaterThan(before)
    svc.dispose()
  })

  it('reset clears all customizations', async () => {
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    svc.moveViewsToContainer(['test.v1'], 'test.cB')
    svc.reset()
    expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cA')
    await tick()
    svc.dispose()
  })

  it('merges GLOBAL layout edits from two windows without overwriting each other', async () => {
    const shared = makeSharedStorage()
    const svcA = makeService(shared.createClient(), new ContextKeyService())
    const svcB = makeService(shared.createClient(), new ContextKeyService())
    await Promise.all([svcA.load(), svcB.load()])

    svcA.moveViewsToContainer(['test.v1'], 'test.cB')
    svcB.moveViewsToContainer(['test.v3'], 'test.cA')
    await Promise.all([svcA.save(), svcB.save()])
    await tick()

    for (const svc of [svcA, svcB]) {
      expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')
      expect(svc.getViewContainerByViewId('test.v3')?.id).toBe('test.cA')
    }
    expect(shared.globalStore.get('workbench.viewCustomizations')).toMatchObject({
      viewLocations: { 'test.v1': 'test.cB', 'test.v3': 'test.cA' },
    })
    svcA.dispose()
    svcB.dispose()
  })

  it('applies another window change in real time while preserving pending local edits', async () => {
    const shared = makeSharedStorage()
    const svcA = makeService(shared.createClient(), new ContextKeyService())
    const svcB = makeService(shared.createClient(), new ContextKeyService())
    await Promise.all([svcA.load(), svcB.load()])

    svcA.moveViewsToContainer(['test.v1'], 'test.cB')
    await svcA.save()
    await tick()
    expect(svcB.getViewContainerByViewId('test.v1')?.id).toBe('test.cB')

    // B still has an unsaved local move when A's next change arrives.
    svcB.moveViewsToContainer(['test.v3'], 'test.cA')
    svcA.moveViewsToContainer(['test.v2'], 'test.cB')
    await svcA.save()
    await tick()
    expect(svcB.getViewContainerByViewId('test.v2')?.id).toBe('test.cB')
    expect(svcB.getViewContainerByViewId('test.v3')?.id).toBe('test.cA')

    await svcB.save()
    await tick()
    expect(svcA.getViewContainerByViewId('test.v3')?.id).toBe('test.cA')
    expect(svcA.getViewContainerByViewId('test.v2')?.id).toBe('test.cB')
    svcA.dispose()
    svcB.dispose()
  })

  it('keeps distinct generated containers when two windows move views to empty locations', async () => {
    const shared = makeSharedStorage()
    const svcA = makeService(shared.createClient(), new ContextKeyService())
    const svcB = makeService(shared.createClient(), new ContextKeyService())
    await Promise.all([svcA.load(), svcB.load()])

    svcA.moveViewToLocation('test.v1', ViewContainerLocation.SecondarySideBar)
    svcB.moveViewToLocation('test.v3', ViewContainerLocation.SecondarySideBar)
    const genA = svcA.getViewContainerByViewId('test.v1')!.id
    const genB = svcB.getViewContainerByViewId('test.v3')!.id
    expect(genA).not.toBe(genB)

    await Promise.all([svcA.save(), svcB.save()])
    await tick()

    for (const svc of [svcA, svcB]) {
      expect(svc.getViewContainerByViewId('test.v1')?.id).toBe(genA)
      expect(svc.getViewContainerByViewId('test.v3')?.id).toBe(genB)
      expect(
        svc
          .getViewContainersByLocation(ViewContainerLocation.SecondarySideBar)
          .map((c) => c.id)
          .sort(),
      ).toEqual([genA, genB].sort())
    }
    const persisted = shared.globalStore.get('workbench.viewCustomizations') as {
      generatedContainers: Record<string, unknown>
    }
    expect(Object.keys(persisted.generatedContainers).sort()).toEqual([genA, genB].sort())
    svcA.dispose()
    svcB.dispose()
  })

  it('reset clears the GLOBAL customizations in the other window', async () => {
    const shared = makeSharedStorage()
    const svcA = makeService(shared.createClient(), new ContextKeyService())
    const svcB = makeService(shared.createClient(), new ContextKeyService())
    await Promise.all([svcA.load(), svcB.load()])

    svcA.moveViewToLocation('test.v1', ViewContainerLocation.SecondarySideBar)
    await svcA.save()
    await tick()
    expect(svcB.getViewContainerByViewId('test.v1')?.id).not.toBe('test.cA')

    svcB.reset()
    await svcB.save()
    await tick()

    expect(shared.globalStore.has('workbench.viewCustomizations')).toBe(false)
    for (const svc of [svcA, svcB]) {
      expect(svc.getViewContainerByViewId('test.v1')?.id).toBe('test.cA')
      expect(svc.getViewContainersByLocation(ViewContainerLocation.SecondarySideBar)).toHaveLength(
        0,
      )
    }
    svcA.dispose()
    svcB.dispose()
  })
})

describe('ViewDescriptorService when-clause gating', () => {
  beforeEach(() => {
    registerContainer('test.cA', ViewContainerLocation.SideBar, 1)
    registerContainer('test.cB', ViewContainerLocation.Panel, 2)
    registerView('test.v1', 'test.cA', 1)
    registerView('test.v2', 'test.cA', 2)
    registerView('test.v3', 'test.cB', 1)
  })

  afterEach(() => {
    while (disposables.length) disposables.pop()?.dispose()
  })

  it('gates a when=false view out of its container queries', () => {
    registerView('test.gated', 'test.cA', 3, true, 'testGate')
    const { service } = makeStorage()
    const svc = makeService(service, new ContextKeyService())
    // Nothing ever sets testGate: it resolves false, so the view stays hidden.
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v1', 'test.v2'])
    // Membership (used by move/reorder bookkeeping) is unaffected by gating.
    expect(svc.getViewContainerByViewId('test.gated')?.id).toBe('test.cA')
    svc.dispose()
  })

  it('reveals and re-hides the view as its context key flips, bumping version only on change', () => {
    registerView('test.gated', 'test.cA', 3, true, 'testGate')
    const contextKeys = new ContextKeyService()
    const { service } = makeStorage()
    const svc = makeService(service, contextKeys)

    const v0 = svc.version.get()
    // An unrelated key leaves both visibility and the version observable alone.
    contextKeys.set('unrelated', true)
    expect(svc.version.get()).toBe(v0)
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v1', 'test.v2'])

    contextKeys.set('testGate', true)
    expect(svc.version.get()).toBeGreaterThan(v0)
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual([
      'test.v1',
      'test.v2',
      'test.gated',
    ])

    const v1 = svc.version.get()
    contextKeys.set('testGate', false)
    expect(svc.version.get()).toBeGreaterThan(v1)
    expect(svc.getViewsByContainer('test.cA').map((v) => v.id)).toEqual(['test.v1', 'test.v2'])
    svc.dispose()
  })

  it('evaluates compound expressions key by key', () => {
    registerView('test.gated', 'test.cA', 3, true, 'testGate && testOther')
    const contextKeys = new ContextKeyService()
    const { service } = makeStorage()
    const svc = makeService(service, contextKeys)

    contextKeys.set('testGate', true)
    expect(svc.getViewsByContainer('test.cA')).toHaveLength(2)
    contextKeys.set('testOther', true)
    expect(svc.getViewsByContainer('test.cA')).toHaveLength(3)
    contextKeys.remove('testGate')
    expect(svc.getViewsByContainer('test.cA')).toHaveLength(2)
    svc.dispose()
  })

  it('drops a container left with no visible views and restores it on flip', () => {
    registerContainer('test.cC', ViewContainerLocation.SideBar, 9)
    registerView('test.onlyGated', 'test.cC', 1, true, 'testGate')
    const contextKeys = new ContextKeyService()
    const { service } = makeStorage()
    const svc = makeService(service, contextKeys)

    expect(svc.getViewContainersByLocation(ViewContainerLocation.SideBar).map((c) => c.id)).toEqual(
      ['test.cA'],
    )
    contextKeys.set('testGate', true)
    expect(svc.getViewContainersByLocation(ViewContainerLocation.SideBar).map((c) => c.id)).toEqual(
      ['test.cA', 'test.cC'],
    )
    contextKeys.set('testGate', false)
    expect(svc.getViewContainersByLocation(ViewContainerLocation.SideBar).map((c) => c.id)).toEqual(
      ['test.cA'],
    )
    svc.dispose()
  })
})
