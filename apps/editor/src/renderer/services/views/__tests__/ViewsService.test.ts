import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import {
  Emitter,
  Event,
  ViewContainerLocation,
  ViewContainerRegistry,
  constObservable,
  observableValue,
  type IStorageService,
  type IViewDescriptorService,
  type IWorkspaceService,
} from '@universe-editor/platform'
import { ViewsService } from '../ViewsService.js'

const stubStorage: IStorageService = {
  _serviceBrand: undefined,
  get: async () => undefined,
  set: async () => {},
  remove: async () => {},
  onDidChangeWorkspaceScope: Event.None,
}

// Most tests exercise synchronous in-memory selection and never call load(),
// so a hydrated workspace (current non-null) keeps load() from waiting.
const stubWorkspace = { current: {} } as unknown as IWorkspaceService

// Stub the mapping layer with the static registry defaults — these tests predate
// runtime view↔container customization and only need each container's home
// location, which the registry already records.
const stubViewDescriptors = {
  _serviceBrand: undefined,
  version: constObservable(0),
  getViewContainerLocation: (id: string) => ViewContainerRegistry.getViewContainer(id)?.location,
  getViewContainersByLocation: (location: ViewContainerLocation) =>
    ViewContainerRegistry.getViewContainers(location),
} as unknown as IViewDescriptorService

function makeService(
  storage: IStorageService = stubStorage,
  workspace: IWorkspaceService = stubWorkspace,
  viewDescriptors: IViewDescriptorService = stubViewDescriptors,
): ViewsService {
  return new ViewsService(storage, workspace, viewDescriptors)
}

function descriptorsWithHost(viewId: string, containerId: string): IViewDescriptorService {
  return {
    ...stubViewDescriptors,
    getViewContainerByViewId: (id: string) =>
      id === viewId ? ({ id: containerId } as never) : undefined,
    getViewContainerLocation: (id: string) =>
      id === containerId ? ViewContainerLocation.SideBar : undefined,
  } as unknown as IViewDescriptorService
}

describe('ViewsService', () => {
  it('openViewContainer sets the active container for the location', () => {
    const svc = makeService()
    svc.openViewContainer('explorer')
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
  })

  it('openViewContainer replaces previously active container at the same location', () => {
    const svc = makeService()
    svc.openViewContainer('explorer')
    svc.openViewContainer('search')
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('search')
  })

  it('openViewContainerForView opens the runtime container that hosts the view', () => {
    const svc = makeService(
      undefined,
      undefined,
      descriptorsWithHost('test.view', 'workbench.view.generated.sidebar.1'),
    )

    expect(svc.openViewContainerForView('test.view')).toBe('workbench.view.generated.sidebar.1')
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
      'workbench.view.generated.sidebar.1',
    )
  })

  it('openViewContainerForView follows the runtime mapping, not the static home', () => {
    const svc = makeService(undefined, undefined, descriptorsWithHost('test.view', 'test.host'))

    svc.openViewContainerForView('test.view')
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('test.host')
  })

  it('openViewContainerForView returns undefined and keeps the active container for an unknown view', () => {
    const svc = makeService(undefined, undefined, descriptorsWithHost('test.known', 'test.host'))
    svc.openViewContainer('explorer')

    expect(svc.openViewContainerForView('test.unknown')).toBeUndefined()
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
  })

  it('closeViewContainer clears active when matching, otherwise no-op', () => {
    const svc = makeService()
    svc.openViewContainer('explorer')

    svc.closeViewContainer('search') // not active, no-op
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')

    svc.closeViewContainer('explorer')
    expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBeUndefined()
  })

  describe('secondary sidebar location resolution', () => {
    let cleanup: (() => void) | undefined

    afterEach(() => {
      cleanup?.()
      cleanup = undefined
    })

    it('routes registered secondary sidebar containers to the correct location', () => {
      const disposable = ViewContainerRegistry.registerViewContainer({
        id: 'test.outline',
        label: 'Outline',
        icon: 'search',
        order: 1,
        location: ViewContainerLocation.SecondarySideBar,
      })
      cleanup = () => disposable.dispose()

      const svc = makeService()
      svc.openViewContainer('test.outline')

      expect(svc.getActiveViewContainerId(ViewContainerLocation.SecondarySideBar)).toBe(
        'test.outline',
      )
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBeUndefined()
    })

    it('primary and secondary sidebar containers are independent', () => {
      const d = ViewContainerRegistry.registerViewContainer({
        id: 'test.outline2',
        label: 'Outline',
        icon: 'search',
        order: 1,
        location: ViewContainerLocation.SecondarySideBar,
      })
      cleanup = () => d.dispose()

      const svc = makeService()
      svc.openViewContainer('explorer')
      svc.openViewContainer('test.outline2')

      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SecondarySideBar)).toBe(
        'test.outline2',
      )
    })
  })

  describe('extension host restart', () => {
    const disposables: { dispose(): void }[] = []

    function register(id: string, order: number): { dispose(): void } {
      const disposable = ViewContainerRegistry.registerViewContainer({
        id,
        label: id,
        icon: 'pulse',
        order,
        location: ViewContainerLocation.SideBar,
      })
      disposables.push(disposable)
      return disposable
    }

    afterEach(() => {
      for (const d of disposables.splice(0)) d.dispose()
    })

    it('restores the active contributed container when it re-registers', () => {
      register('test.restart.default', 1)
      let extension = register('test.restart.plugin', 2)
      const svc = makeService()
      svc.openViewContainer('test.restart.plugin')
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.plugin',
      )

      // Host restart: contributions are torn down, then re-translated.
      extension.dispose()
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.default',
      )
      extension = register('test.restart.plugin', 2)
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.plugin',
      )
    })

    it('does not override a container the user picked while the extension was down', () => {
      register('test.restart.default2', 1)
      const extension = register('test.restart.plugin2', 2)
      const svc = makeService()
      svc.openViewContainer('test.restart.plugin2')

      extension.dispose()
      svc.openViewContainer('test.restart.default2')
      register('test.restart.plugin2', 2)

      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.default2',
      )
    })

    it('forgets the deregister memory when load() re-reads the layout', async () => {
      register('test.restart.default4', 1)
      const extension = register('test.restart.plugin4', 2)
      const svc = makeService()
      svc.openViewContainer('test.restart.plugin4')

      extension.dispose()
      await svc.load()
      register('test.restart.plugin4', 2)
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.default4',
      )
    })

    it('forgets the deregister memory on a workspace switch', async () => {
      const emitter = new Emitter<void>()
      const storage: IStorageService = {
        ...stubStorage,
        onDidChangeWorkspaceScope: emitter.event,
      }
      register('test.restart.default5', 1)
      const extension = register('test.restart.plugin5', 2)
      const svc = makeService(storage)
      await svc.load()

      svc.openViewContainer('test.restart.plugin5')
      extension.dispose()
      emitter.fire() // workspace switch → reload + clear memory
      await new Promise((resolve) => setTimeout(resolve, 0))
      register('test.restart.plugin5', 2)

      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.default5',
      )
    })

    it('keeps waiting while the re-registered container has no visible views yet', () => {
      // The translator registers a contributed container before its views, so
      // the container is briefly filtered out of getViewContainersByLocation.
      // That must not be mistaken for "moved to another location".
      register('test.restart.default3', 1)
      const extension = register('test.restart.plugin3', 2)
      const hidden = new Set<string>()
      const version = observableValue('test.views.version', 0)
      const descriptors = {
        _serviceBrand: undefined,
        version,
        getViewContainerLocation: (id: string) =>
          ViewContainerRegistry.getViewContainer(id)?.location,
        getViewContainersByLocation: (location: ViewContainerLocation) =>
          ViewContainerRegistry.getViewContainers(location).filter((c) => !hidden.has(c.id)),
      } as unknown as IViewDescriptorService
      const svc = new ViewsService(stubStorage, stubWorkspace, descriptors)
      svc.openViewContainer('test.restart.plugin3')

      extension.dispose()
      hidden.add('test.restart.plugin3')
      register('test.restart.plugin3', 2)
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.default3',
      )

      hidden.delete('test.restart.plugin3')
      version.set(version.get() + 1, undefined)
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe(
        'test.restart.plugin3',
      )
    })
  })

  describe('cold-start workspace scope settle', () => {
    const tick = () => new Promise((r) => setTimeout(r, 0))
    const disposables: { dispose(): void }[] = []

    // Loading validates the persisted selection against the live registry, so
    // the ids these tests persist must be registered for real. Built-in
    // containers do this during BlockStartup, before the load runs.
    beforeEach(() => {
      disposables.push(
        ViewContainerRegistry.registerViewContainer({
          id: 'explorer',
          label: 'Explorer',
          icon: 'files',
          order: 1,
          location: ViewContainerLocation.SideBar,
        }),
        ViewContainerRegistry.registerViewContainer({
          id: 'search',
          label: 'Search',
          icon: 'search',
          order: 2,
          location: ViewContainerLocation.SideBar,
        }),
      )
    })

    afterEach(() => {
      for (const d of disposables.splice(0)) d.dispose()
    })

    it('waits for the first scope event before loading, then reloads on genuine switches', async () => {
      let persisted: { activeContainerByLocation: Record<number, string> } | undefined = {
        activeContainerByLocation: { [ViewContainerLocation.SideBar]: 'search' },
      }
      const emitter = new Emitter<void>()
      const storage: IStorageService = {
        ...stubStorage,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        get: async () => persisted as any,
        onDidChangeWorkspaceScope: emitter.event,
      }
      const workspace = { current: null } as unknown as IWorkspaceService
      const svc = new ViewsService(storage, workspace, stubViewDescriptors)

      const loadPromise = svc.load()
      emitter.fire() // hydration lands; consumed by load()'s settle, not a reload
      await loadPromise
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('search')

      // genuine runtime workspace switch: new scope carries a different selection
      persisted = { activeContainerByLocation: { [ViewContainerLocation.SideBar]: 'explorer' } }
      emitter.fire()
      await tick()
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
    })

    it('a runtime selection survives the cold-start scope event', async () => {
      const emitter = new Emitter<void>()
      const storage: IStorageService = {
        ...stubStorage,
        onDidChangeWorkspaceScope: emitter.event,
      }
      const workspace = { current: null } as unknown as IWorkspaceService
      const svc = new ViewsService(storage, workspace, stubViewDescriptors)

      const loadPromise = svc.load()
      emitter.fire()
      await loadPromise

      svc.openViewContainer('explorer')
      await tick()
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
    })

    it('keeps the runtime selection when switching to a workspace with no persisted views', async () => {
      // No persisted PersistedViews for either scope (fresh mkdtemp folder in
      // the search e2e). A runtime-activated container must NOT be clobbered
      // back to the default when the workspace scope switches.
      const emitter = new Emitter<void>()
      const storage: IStorageService = {
        ...stubStorage,
        get: async () => undefined,
        onDidChangeWorkspaceScope: emitter.event,
      }
      const workspace = { current: null } as unknown as IWorkspaceService
      const svc = new ViewsService(storage, workspace, stubViewDescriptors)

      const loadPromise = svc.load()
      emitter.fire()
      await loadPromise

      svc.openViewContainer('search')
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('search')

      // Genuine runtime workspace switch to an empty-storage folder.
      emitter.fire()
      await tick()
      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('search')
    })

    it('drops a persisted container that no longer registers and falls back to the default', async () => {
      // Regression: a persisted pointer to a container that has since been
      // renamed (e.g. the old `workbench.view.agents`) used to survive the
      // load, because the `version` autorun that reconciles it had already
      // fired during BlockStartup. The part then rendered no content.
      const emitter = new Emitter<void>()
      const persisted = {
        activeContainerByLocation: { [ViewContainerLocation.SideBar]: 'workbench.view.agents' },
      }
      const storage: IStorageService = {
        ...stubStorage,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        get: async () => persisted as any,
        onDidChangeWorkspaceScope: emitter.event,
      }
      const workspace = { current: null } as unknown as IWorkspaceService
      const svc = new ViewsService(storage, workspace, stubViewDescriptors)

      const loadPromise = svc.load()
      emitter.fire()
      await loadPromise

      expect(svc.getActiveViewContainerId(ViewContainerLocation.SideBar)).toBe('explorer')
    })
  })
})
