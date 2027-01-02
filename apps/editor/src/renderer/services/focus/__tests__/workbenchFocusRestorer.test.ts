import { afterEach, describe, expect, it, vi } from 'vitest'
import { Window } from 'happy-dom'
import {
  ContextKeyService,
  EditorInput,
  Event,
  PartId,
  StorageScope,
  URI,
  ViewContainerLocation,
  observableValue,
  type IEditorGroup,
  type IEditorGroupsService,
  type ILayoutService,
  type IStorageService,
  type IViewDescriptorService,
  type IViewsService,
} from '@universe-editor/platform'
import { EXPLORER_TREE_VIEW_ID, restoreWorkbenchFocus } from '../workbenchFocusRestorer.js'
import { VIEW_FOCUS_STORAGE_KEY } from '../viewFocusMemory.js'
import {
  registerWorkbenchDocument,
  setActiveWorkbenchDocument,
} from '../../windows/workbenchDocuments.js'

class SelfFocusingInput extends EditorInput {
  constructor(private readonly _target: HTMLElement) {
    super()
  }

  override get typeId(): string {
    return 'test.selfFocus'
  }

  override get resource(): URI {
    return URI.from({ scheme: 'test', path: '/self-focus' })
  }

  override getName(): string {
    return 'Self Focus'
  }

  override focus(): boolean {
    this._target.focus()
    return true
  }
}

function makeGroup(id: number, activeEditor?: EditorInput): IEditorGroup {
  return {
    id,
    activeEditor,
  } as unknown as IEditorGroup
}

function makeGroupsService(
  activeGroup: IEditorGroup,
  groups: readonly IEditorGroup[] = [activeGroup],
): IEditorGroupsService {
  return {
    activeGroup,
    groups,
    activateGroup: vi.fn((group: IEditorGroup | number) =>
      typeof group === 'number'
        ? (groups.find((candidate) => candidate.id === group) ?? activeGroup)
        : group,
    ),
  } as unknown as IEditorGroupsService
}

interface LayoutOptions {
  readonly visible?: Partial<Record<PartId, boolean>>
}

function makeLayoutService(options: LayoutOptions = {}) {
  const explorer = document.createElement('div')
  explorer.tabIndex = 0
  explorer.setAttribute('data-view-id', EXPLORER_TREE_VIEW_ID)
  document.body.appendChild(explorer)

  const visible: Record<PartId, boolean> = {
    [PartId.ActivityBar]: true,
    [PartId.SideBar]: true,
    [PartId.SecondarySideBar]: false,
    [PartId.EditorArea]: true,
    [PartId.Panel]: false,
    [PartId.StatusBar]: true,
    ...options.visible,
  }

  const focusView = vi.fn(async (viewId: string) => {
    if (viewId === EXPLORER_TREE_VIEW_ID) explorer.focus()
    return true
  })
  const focusPart = vi.fn(async (partId: PartId) => {
    const body = document.querySelector<HTMLElement>('[data-testid="editor-group-body"]')
    if (partId === PartId.EditorArea && body) {
      body.focus()
      return true
    }
    return false
  })
  const layout = {
    visible: observableValue('test.layout.visible', visible),
    getVisible: (partId: PartId) => visible[partId] ?? false,
    focusView,
    focusPart,
  } as unknown as ILayoutService

  return { layout, explorer, focusView, focusPart }
}

function makeViewsService(
  activeContainers: string | Partial<Record<number, string>> | undefined = undefined,
): IViewsService {
  const map: Partial<Record<number, string>> =
    typeof activeContainers === 'string'
      ? { [ViewContainerLocation.SideBar]: activeContainers }
      : (activeContainers ?? {})
  return {
    getActiveViewContainerId: (location: number) => map[location],
  } as unknown as IViewsService
}

function makeStorageService(persisted?: string): IStorageService {
  return {
    _serviceBrand: undefined,
    get: vi.fn(async (key: string, scope?: StorageScope) =>
      key === VIEW_FOCUS_STORAGE_KEY && scope === StorageScope.WORKSPACE ? persisted : undefined,
    ),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    onDidChangeWorkspaceScope: Event.None,
  } as unknown as IStorageService
}

interface StubContainer {
  readonly id: string
  readonly location: ViewContainerLocation
}

interface StubView {
  readonly id: string
  readonly containerId: string
  readonly collapsed?: boolean
  readonly hidden?: boolean
}

function makeViewDescriptorService(
  spec: { containers?: readonly StubContainer[]; views?: readonly StubView[] } = {},
): IViewDescriptorService {
  const containers = new Map((spec.containers ?? []).map((container) => [container.id, container]))
  const views = spec.views ?? []
  return {
    getViewContainerByViewId: (viewId: string) => {
      const view = views.find((candidate) => candidate.id === viewId)
      return view ? containers.get(view.containerId) : undefined
    },
    getViewContainerLocation: (containerId: string) => containers.get(containerId)?.location,
    getViewsByContainer: (containerId: string) =>
      views
        .filter((view) => view.containerId === containerId && view.hidden !== true)
        .map((view) => ({ id: view.id })),
    getViewState: (viewId: string) => {
      const view = views.find((candidate) => candidate.id === viewId)
      return view?.collapsed === undefined ? {} : { collapsed: view.collapsed }
    },
  } as unknown as IViewDescriptorService
}

function focusTerminalHost(): HTMLElement {
  const panel = document.createElement('div')
  panel.setAttribute('data-testid', 'part-panel')
  const terminal = document.createElement('div')
  terminal.tabIndex = 0
  terminal.setAttribute('data-terminal-id', 't1')
  panel.appendChild(terminal)
  document.body.appendChild(panel)
  terminal.focus()
  return terminal
}

function focusSidebarView(viewId: string): HTMLElement {
  const sidebar = document.createElement('div')
  sidebar.setAttribute('data-testid', 'part-sidebar')
  const viewBody = document.createElement('div')
  viewBody.setAttribute('data-view-id', viewId)
  const target = document.createElement('input')
  viewBody.appendChild(target)
  sidebar.appendChild(viewBody)
  document.body.appendChild(sidebar)
  target.focus()
  return target
}

describe('restoreWorkbenchFocus', () => {
  let auxRegistration: { dispose(): void } | undefined

  afterEach(() => {
    auxRegistration?.dispose()
    auxRegistration = undefined
    document.body.innerHTML = ''
  })

  it('focuses Explorer when focus is dangling on body without touching terminalFocus', async () => {
    const context = new ContextKeyService()
    context.set('terminalFocus', true)
    const { layout, explorer, focusView } = makeLayoutService()

    expect(document.activeElement).toBe(document.body)

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService(),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'explorer', ok: true })
    expect(focusView).toHaveBeenCalledWith(EXPLORER_TREE_VIEW_ID, { source: 'restore' })
    expect(document.activeElement).toBe(explorer)
    expect(context.get('terminalFocus')).toBe(true)
  })

  it('keeps a non-Explorer side bar container the user already focused', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()
    const focused = focusSidebarView('workbench.view.search')

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.search'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [{ id: 'workbench.view.search', containerId: 'workbench.view.search' }],
      }),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'kept', ok: true })
    expect(focusView).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(focused)
  })

  it('keeps focus the user already placed inside the editor area (e.g. a find input)', async () => {
    const context = new ContextKeyService()
    const editorArea = document.createElement('div')
    editorArea.setAttribute('data-testid', 'part-editorArea')
    const findInput = document.createElement('input')
    editorArea.appendChild(findInput)
    document.body.appendChild(editorArea)
    findInput.focus()

    const editorTarget = document.createElement('button')
    document.body.appendChild(editorTarget)
    const editor = new SelfFocusingInput(editorTarget)
    const group = makeGroup(7, editor)
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(group),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService(),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'kept', ok: true })
    expect(document.activeElement).toBe(findInput)
    expect(focusView).not.toHaveBeenCalled()
  })

  it('focuses the active editor instead of a persisted view when one exists', async () => {
    const context = new ContextKeyService()
    context.set('terminalFocus', true)
    focusTerminalHost()
    const editorTarget = document.createElement('button')
    document.body.appendChild(editorTarget)
    const editor = new SelfFocusingInput(editorTarget)
    const group = makeGroup(7, editor)
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(group),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [{ id: 'workbench.view.search.results', containerId: 'workbench.view.search' }],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({
      target: 'editor',
      ok: true,
      groupId: 7,
      editorId: editor.id,
    })
    expect(focusView).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(editorTarget)
    expect(context.get('terminalFocus')).toBe(true)
  })

  it('marks a fallback group activation as preserving focus (restore never pulls a window forward)', async () => {
    const context = new ContextKeyService()
    const editorTarget = document.createElement('button')
    document.body.appendChild(editorTarget)
    const editor = new SelfFocusingInput(editorTarget)
    const empty = makeGroup(1)
    const other = makeGroup(2, editor)
    const preserve = vi.fn()
    ;(other as unknown as { preserveFocusOnActivation: unknown }).preserveFocusOnActivation =
      preserve
    const groups = makeGroupsService(empty, [empty, other])
    const { layout } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      groups,
      layout,
      context,
      makeViewsService(),
      makeViewDescriptorService(),
      makeStorageService(),
    )

    expect(result).toMatchObject({ target: 'editor', groupId: 2 })
    expect(preserve).toHaveBeenCalledWith(true)
    expect(preserve.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(groups.activateGroup).mock.invocationCallOrder[0]!,
    )
  })

  it('keeps a panel view the user already focused (e.g. the Output editor)', async () => {
    const context = new ContextKeyService()
    const panel = document.createElement('div')
    panel.setAttribute('data-testid', 'part-panel')
    const viewBody = document.createElement('div')
    viewBody.setAttribute('data-view-id', 'workbench.view.output.main')
    const editorTextarea = document.createElement('textarea')
    viewBody.appendChild(editorTextarea)
    panel.appendChild(viewBody)
    document.body.appendChild(panel)
    editorTextarea.focus()

    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService(),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'kept', ok: true })
    expect(document.activeElement).toBe(editorTextarea)
    expect(focusView).not.toHaveBeenCalled()
  })

  it('keeps focus the user already placed in the ActivityBar even with a persisted view', async () => {
    const context = new ContextKeyService()
    const activityBar = document.createElement('div')
    activityBar.setAttribute('data-testid', 'part-activitybar')
    const button = document.createElement('button')
    activityBar.appendChild(button)
    document.body.appendChild(activityBar)
    button.focus()

    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [{ id: 'workbench.view.search.results', containerId: 'workbench.view.search' }],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({ target: 'kept', ok: true })
    expect(focusView).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button)
  })

  it('reads the active element of an auxiliary window document', async () => {
    const context = new ContextKeyService()
    const aux = new Window()
    const auxDocument = aux.document as unknown as Document
    auxRegistration = registerWorkbenchDocument(auxDocument)
    setActiveWorkbenchDocument(auxDocument)

    const editorArea = auxDocument.createElement('div')
    editorArea.setAttribute('data-testid', 'part-editorArea')
    const findInput = auxDocument.createElement('input')
    editorArea.appendChild(findInput)
    auxDocument.body.appendChild(editorArea)
    findInput.focus()
    expect(auxDocument.activeElement).toBe(findInput)

    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService(),
      makeStorageService(),
    )

    // The main document's activeElement is <body> here; only the registered
    // auxiliary document shows the focus is already inside the editor area.
    expect(result).toEqual({ target: 'kept', ok: true })
    expect(focusView).not.toHaveBeenCalled()
  })

  it('restores the first expanded view of a non-Explorer active side bar container on body focus', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.scm'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.scm', location: ViewContainerLocation.SideBar }],
        views: [
          { id: 'scm.repositories', containerId: 'workbench.view.scm', collapsed: true },
          { id: 'scm.changes', containerId: 'workbench.view.scm' },
        ],
      }),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'scm.changes' })
    expect(focusView).toHaveBeenCalledWith('scm.changes', { source: 'restore' })
  })

  it('restores the persisted view when its container is active, visible and expanded', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService({
      visible: { [PartId.Panel]: true },
    })

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService({
        [ViewContainerLocation.SideBar]: 'workbench.view.search',
        [ViewContainerLocation.Panel]: 'workbench.view.output',
      }),
      makeViewDescriptorService({
        containers: [
          { id: 'workbench.view.search', location: ViewContainerLocation.SideBar },
          { id: 'workbench.view.output', location: ViewContainerLocation.Panel },
        ],
        views: [
          { id: 'workbench.view.search.results', containerId: 'workbench.view.search' },
          { id: 'workbench.view.output.main', containerId: 'workbench.view.output' },
        ],
      }),
      makeStorageService('workbench.view.output.main'),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'workbench.view.output.main' })
    expect(focusView).toHaveBeenCalledWith('workbench.view.output.main', { source: 'restore' })
  })

  it('falls back when the persisted view is collapsed', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.search'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [
          {
            id: 'workbench.view.search.results',
            containerId: 'workbench.view.search',
            collapsed: true,
          },
          { id: 'workbench.view.search.other', containerId: 'workbench.view.search' },
        ],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'workbench.view.search.other' })
    expect(focusView).toHaveBeenCalledWith('workbench.view.search.other', { source: 'restore' })
  })

  it('falls back when the persisted view is hidden by its when clause', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.search'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [
          {
            id: 'workbench.view.search.results',
            containerId: 'workbench.view.search',
            hidden: true,
          },
          { id: 'workbench.view.search.other', containerId: 'workbench.view.search' },
        ],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'workbench.view.search.other' })
    expect(focusView).toHaveBeenCalledWith('workbench.view.search.other', { source: 'restore' })
  })

  it('falls back to the next target when focusing the persisted view fails', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()
    focusView.mockImplementation(async (viewId: string) => {
      if (viewId === 'workbench.view.search.results') return false
      if (viewId === 'workbench.view.search.other') return true
      return false
    })

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.search'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [
          { id: 'workbench.view.search.results', containerId: 'workbench.view.search' },
          { id: 'workbench.view.search.other', containerId: 'workbench.view.search' },
        ],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'workbench.view.search.other' })
    expect(focusView).toHaveBeenNthCalledWith(1, 'workbench.view.search.results', {
      source: 'restore',
    })
    expect(focusView).toHaveBeenNthCalledWith(2, 'workbench.view.search.other', {
      source: 'restore',
    })
  })

  it('does not steal focus that lands while the persisted view is being read', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const baseStorage = makeStorageService('workbench.view.search.results')
    const storage = {
      ...baseStorage,
      get: vi.fn(async (key: string, scope?: StorageScope) => {
        await gate
        return key === VIEW_FOCUS_STORAGE_KEY && scope === StorageScope.WORKSPACE
          ? 'workbench.view.search.results'
          : undefined
      }),
    } as unknown as IStorageService

    const pending = restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.search'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.search', location: ViewContainerLocation.SideBar }],
        views: [{ id: 'workbench.view.search.results', containerId: 'workbench.view.search' }],
      }),
      storage,
    )
    const focused = focusSidebarView('workbench.view.search.results')
    release()

    expect(await pending).toEqual({ target: 'kept', ok: true })
    expect(focusView).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(focused)
  })

  it('falls back when the persisted view part is hidden', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.explorer'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.output', location: ViewContainerLocation.Panel }],
        views: [{ id: 'workbench.view.output.main', containerId: 'workbench.view.output' }],
      }),
      makeStorageService('workbench.view.output.main'),
    )

    expect(result).toEqual({ target: 'explorer', ok: true })
    expect(focusView).toHaveBeenCalledWith(EXPLORER_TREE_VIEW_ID, { source: 'restore' })
  })

  it('falls back when the persisted view container is not active for its location', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.scm'),
      makeViewDescriptorService({
        containers: [
          { id: 'workbench.view.search', location: ViewContainerLocation.SideBar },
          { id: 'workbench.view.scm', location: ViewContainerLocation.SideBar },
        ],
        views: [
          { id: 'workbench.view.search.results', containerId: 'workbench.view.search' },
          { id: 'scm.changes', containerId: 'workbench.view.scm' },
        ],
      }),
      makeStorageService('workbench.view.search.results'),
    )

    expect(result).toEqual({ target: 'view', ok: true, viewId: 'scm.changes' })
    expect(focusView).toHaveBeenCalledWith('scm.changes', { source: 'restore' })
  })

  it('falls back to Explorer when every view in the active side bar container is collapsed', async () => {
    const context = new ContextKeyService()
    const { layout, focusView } = makeLayoutService()

    const result = await restoreWorkbenchFocus(
      makeGroupsService(makeGroup(1)),
      layout,
      context,
      makeViewsService('workbench.view.scm'),
      makeViewDescriptorService({
        containers: [{ id: 'workbench.view.scm', location: ViewContainerLocation.SideBar }],
        views: [{ id: 'scm.changes', containerId: 'workbench.view.scm', collapsed: true }],
      }),
      makeStorageService(),
    )

    expect(result).toEqual({ target: 'explorer', ok: true })
    expect(focusView).toHaveBeenCalledWith(EXPLORER_TREE_VIEW_ID, { source: 'restore' })
  })
})
