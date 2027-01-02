import { describe, expect, it, vi } from 'vitest'
import { StorageScope, type IStorageService } from '@universe-editor/platform'
import {
  VIEW_FOCUS_STORAGE_KEY,
  readPersistedViewFocus,
  resolveViewIdForFocus,
  writePersistedViewFocus,
} from '../viewFocusMemory.js'

function chain(...levels: Array<Record<string, string>>): HTMLElement {
  let parent: HTMLElement | null = null
  for (const attrs of [...levels].reverse()) {
    parent = {
      nodeType: 1,
      tagName: 'DIV',
      getAttribute: (name: string) => attrs[name] ?? null,
      parentElement: parent,
    } as unknown as HTMLElement
  }
  return parent as HTMLElement
}

function makeStorage(value?: unknown) {
  const get = vi.fn(async () => value)
  const set = vi.fn(async () => {})
  const storage = {
    _serviceBrand: undefined,
    get,
    set,
    remove: vi.fn(async () => {}),
    onDidChangeWorkspaceScope: { on: () => ({ dispose() {} }) },
  } as unknown as IStorageService
  return { storage, get, set }
}

describe('resolveViewIdForFocus', () => {
  it('resolves the enclosing view id inside a view part', () => {
    const el = chain(
      {},
      { 'data-view-id': 'workbench.view.scm.changes' },
      { 'data-testid': 'part-sidebar' },
    )
    expect(resolveViewIdForFocus(el)).toBe('workbench.view.scm.changes')
  })

  it('returns undefined for body or elements outside every part', () => {
    expect(resolveViewIdForFocus(chain({}))).toBeUndefined()
    expect(resolveViewIdForFocus(chain({}, { 'data-view-id': 'floating.overlay' }))).toBeUndefined()
  })

  it('returns undefined for an element in a part without a view', () => {
    expect(
      resolveViewIdForFocus(chain({}, {}, { 'data-testid': 'part-activitybar' })),
    ).toBeUndefined()
  })

  it('ignores views inside the editor area', () => {
    const el = chain(
      {},
      { 'data-view-id': 'editor.trusted.view' },
      { 'data-testid': 'part-editorArea' },
    )
    expect(resolveViewIdForFocus(el)).toBeUndefined()
  })

  it('returns undefined for non-elements', () => {
    expect(resolveViewIdForFocus(null)).toBeUndefined()
    expect(resolveViewIdForFocus({ nodeType: 9 })).toBeUndefined()
    expect(resolveViewIdForFocus({ nodeType: 3, tagName: 'X' })).toBeUndefined()
  })
})

describe('view focus persistence helpers', () => {
  it('reads from WORKSPACE scope', async () => {
    const { storage, get } = makeStorage('workbench.view.scm.changes')
    await expect(readPersistedViewFocus(storage)).resolves.toBe('workbench.view.scm.changes')
    expect(get).toHaveBeenCalledWith(VIEW_FOCUS_STORAGE_KEY, StorageScope.WORKSPACE)
  })

  it('returns undefined for non-string or empty persisted values', async () => {
    await expect(readPersistedViewFocus(makeStorage('').storage)).resolves.toBeUndefined()
    await expect(readPersistedViewFocus(makeStorage(42).storage)).resolves.toBeUndefined()
    await expect(readPersistedViewFocus(makeStorage(undefined).storage)).resolves.toBeUndefined()
  })

  it('degrades to undefined when storage reads fail', async () => {
    const storage = {
      ...makeStorage().storage,
      get: vi.fn(async () => {
        throw new Error('storage offline')
      }),
    } as unknown as IStorageService
    await expect(readPersistedViewFocus(storage)).resolves.toBeUndefined()
  })

  it('writes to WORKSPACE scope and reports write failures', async () => {
    const { storage, set } = makeStorage()
    await expect(writePersistedViewFocus(storage, 'workbench.view.scm.changes')).resolves.toBe(true)
    expect(set).toHaveBeenCalledWith(
      VIEW_FOCUS_STORAGE_KEY,
      'workbench.view.scm.changes',
      StorageScope.WORKSPACE,
    )

    const failing = {
      ...makeStorage().storage,
      set: vi.fn(async () => {
        throw new Error('disk full')
      }),
    } as unknown as IStorageService
    await expect(writePersistedViewFocus(failing, 'workbench.view.scm.changes')).resolves.toBe(
      false,
    )
  })
})
