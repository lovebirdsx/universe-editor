import { describe, expect, it, vi } from 'vitest'
import {
  Emitter,
  StorageScope,
  type IFocusChangeEvent,
  type IFocusTrackerService,
  type IStorageService,
} from '@universe-editor/platform'
import { ViewFocusMemoryContribution } from '../ViewFocusMemoryContribution.js'
import { VIEW_FOCUS_STORAGE_KEY } from '../../services/focus/viewFocusMemory.js'

function node(attrs: Record<string, string>, parent: HTMLElement | null): HTMLElement {
  return {
    nodeType: 1,
    tagName: 'DIV',
    getAttribute: (name: string) => attrs[name] ?? null,
    parentElement: parent,
  } as unknown as HTMLElement
}

function viewElement(viewId: string, partTestId = 'part-sidebar'): HTMLElement {
  const part = node({ 'data-testid': partTestId }, null)
  const view = node({ 'data-view-id': viewId }, part)
  return node({}, view)
}

function elementInPart(partTestId: string): HTMLElement {
  return node({}, node({ 'data-testid': partTestId }, null))
}

interface StorageOptions {
  readonly persisted?: unknown
  readonly deferredGet?: boolean
}

function makeStorage(options: StorageOptions = {}) {
  const store = new Map<string, unknown>()
  if (options.persisted !== undefined) store.set(VIEW_FOCUS_STORAGE_KEY, options.persisted)
  const writes: Array<{ key: string; value: unknown; scope: StorageScope | undefined }> = []
  const reads: Array<{ key: string; scope: StorageScope | undefined }> = []
  const scopeEmitter = new Emitter<void>()
  let releaseGet!: () => void
  const getGate = options.deferredGet
    ? new Promise<void>((resolve) => {
        releaseGet = resolve
      })
    : Promise.resolve()
  const storage = {
    _serviceBrand: undefined,
    get: vi.fn(async (key: string, scope?: StorageScope) => {
      await getGate
      reads.push({ key, scope })
      return store.get(key)
    }),
    set: vi.fn(async (key: string, value: unknown, scope?: StorageScope) => {
      writes.push({ key, value, scope })
      store.set(key, value)
    }),
    remove: vi.fn(async () => {}),
    onDidChangeWorkspaceScope: scopeEmitter.event,
  } as unknown as IStorageService
  return {
    storage,
    store,
    writes,
    reads,
    fireScopeChange: () => scopeEmitter.fire(),
    releaseGet: () => releaseGet(),
  }
}

function makeFocusTracker() {
  const emitter = new Emitter<IFocusChangeEvent>()
  const tracker = {
    _serviceBrand: undefined,
    current: null,
    onDidFocusChange: emitter.event,
    trackElement: () => ({ dispose() {} }),
  } as unknown as IFocusTrackerService
  return {
    tracker,
    focus: (target: unknown) => emitter.fire({ current: target as never, previous: null }),
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('ViewFocusMemoryContribution', () => {
  it('persists the focused view id to WORKSPACE storage', async () => {
    const storageCtx = makeStorage()
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)
    await flush()

    trackerCtx.focus(viewElement('workbench.view.scm.changes'))
    await flush()

    expect(storageCtx.writes).toEqual([
      {
        key: VIEW_FOCUS_STORAGE_KEY,
        value: 'workbench.view.scm.changes',
        scope: StorageScope.WORKSPACE,
      },
    ])
    expect(storageCtx.reads[0]?.scope).toBe(StorageScope.WORKSPACE)
    contribution.dispose()
  })

  it('ignores body, overlays, part chrome and editor area views', async () => {
    const storageCtx = makeStorage()
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)
    await flush()

    trackerCtx.focus({ nodeType: 1, tagName: 'BODY' })
    trackerCtx.focus({})
    trackerCtx.focus(elementInPart('part-activitybar'))
    trackerCtx.focus(node({}, node({ 'data-view-id': 'floating.overlay' }, null)))
    trackerCtx.focus(viewElement('editor.trusted.view', 'part-editorArea'))
    await flush()

    expect(storageCtx.writes).toEqual([])
    contribution.dispose()
  })

  it('deduplicates repeated focus in the same view', async () => {
    const storageCtx = makeStorage()
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)
    await flush()

    trackerCtx.focus(viewElement('view.a'))
    trackerCtx.focus(viewElement('view.a'))
    await flush()
    expect(storageCtx.writes.map((write) => write.value)).toEqual(['view.a'])

    trackerCtx.focus(viewElement('view.b'))
    await flush()
    trackerCtx.focus(viewElement('view.a'))
    await flush()
    expect(storageCtx.writes.map((write) => write.value)).toEqual(['view.a', 'view.b', 'view.a'])
    contribution.dispose()
  })

  it('does not rewrite the hydrated persisted view', async () => {
    const storageCtx = makeStorage({ persisted: 'view.a' })
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)
    await flush()

    trackerCtx.focus(viewElement('view.a'))
    await flush()
    expect(storageCtx.writes).toEqual([])

    trackerCtx.focus(viewElement('view.b'))
    await flush()
    expect(storageCtx.writes.map((write) => write.value)).toEqual(['view.b'])
    contribution.dispose()
  })

  it('queues a focus that lands before hydration and persists it afterwards', async () => {
    const storageCtx = makeStorage({ deferredGet: true })
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)

    trackerCtx.focus(viewElement('view.b'))
    await flush()
    expect(storageCtx.writes).toEqual([])

    storageCtx.releaseGet()
    await flush()
    expect(storageCtx.writes.map((write) => write.value)).toEqual(['view.b'])
    contribution.dispose()
  })

  it('re-reads the persisted value when the workspace scope switches', async () => {
    const storageCtx = makeStorage({ persisted: 'view.a' })
    const trackerCtx = makeFocusTracker()
    const contribution = new ViewFocusMemoryContribution(storageCtx.storage, trackerCtx.tracker)
    await flush()

    storageCtx.store.set(VIEW_FOCUS_STORAGE_KEY, 'view.b')
    storageCtx.fireScopeChange()
    await flush()

    trackerCtx.focus(viewElement('view.b'))
    await flush()
    expect(storageCtx.writes).toEqual([])

    trackerCtx.focus(viewElement('view.a'))
    await flush()
    expect(storageCtx.writes.map((write) => write.value)).toEqual(['view.a'])
    contribution.dispose()
  })
})
