/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for the imperative Vim list surface over Monaco's references tree.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MonacoListService } from '../../workbench/editor/monaco/MonacoLoader.js'
import {
  createPeekTreeVimRegistration,
  type PeekTreeExecuteCommand,
} from '../peekTreeVimSurface.js'

interface FakeItem {
  readonly id: string
  readonly collapsible?: boolean
  readonly collapsed?: boolean
}

function makeHarness(items: readonly FakeItem[]) {
  const root = document.createElement('div')
  root.className = 'ref-tree'
  const host = document.createElement('div')
  host.tabIndex = 0
  root.append(host)
  document.body.append(root)
  host.focus()

  let focusIndex = 0
  const selected = (): unknown[] => (items[focusIndex] === undefined ? [] : [items[focusIndex]])
  const move = (delta: number): void => {
    focusIndex = Math.max(0, Math.min(items.length - 1, focusIndex + delta))
  }
  const tree = {
    getFocus: selected,
    setSelection: vi.fn(),
    focusNext: vi.fn((count = 1) => move(Math.max(1, count))),
    focusPrevious: vi.fn((count = 1) => move(-Math.max(1, count))),
    focusFirst: vi.fn(() => {
      focusIndex = items.length === 0 ? 0 : 0
    }),
    focusLast: vi.fn(() => {
      focusIndex = Math.max(0, items.length - 1)
    }),
    onLeftArrow: vi.fn(),
    onRightArrow: vi.fn(),
  }
  const list = {
    getFocus: selected,
    setSelection: vi.fn(),
    onDidChangeFocus: () => ({ dispose: () => {} }),
    reveal: vi.fn(),
    getHTMLElement: () => host,
    tree,
    getNode: (element: unknown) =>
      items.find((item) => item === element) as
        | { readonly collapsible?: boolean; readonly collapsed?: boolean }
        | undefined,
    collapse: vi.fn(),
    expand: vi.fn(),
  }
  const exec = vi.fn(async () => undefined)
  const armFocusSync = vi.fn()
  const registration = createPeekTreeVimRegistration({
    doc: document,
    getListService: () => ({ lastFocusedList: list }) as unknown as MonacoListService,
    getExecuteCommand: () => exec as unknown as PeekTreeExecuteCommand,
    armFocusSync,
  })
  return {
    root,
    host,
    list,
    tree,
    exec,
    armFocusSync,
    registration,
    actions: registration.actions,
    setFocus(index: number) {
      focusIndex = index
    },
    get focusIndex() {
      return focusIndex
    },
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('peek tree Vim surface', () => {
  it('registers as a list surface whose element is the focused tree', () => {
    const h = makeHarness([{ id: 'a' }])
    const registration = h.registration

    expect(registration.kind).toBe('list')
    expect(registration.getElement?.()).toBe(h.root)
    h.host.blur()
    expect(registration.getElement?.()).toBeNull()
  })

  it('moves focus by count and mirrors it into the selection', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    const h = makeHarness(items)

    h.actions.move?.('down', 2)

    expect(h.focusIndex).toBe(2)
    expect(h.tree.focusNext).toHaveBeenCalledWith(2, false, expect.any(KeyboardEvent))
    expect(h.list.setSelection).toHaveBeenCalledWith([items[2]], expect.any(KeyboardEvent))
    expect(h.list.reveal).toHaveBeenCalledWith(items[2])
  })

  it('selects with the triggering key stroke so Monaco treats it as keyboard navigation', () => {
    const items = [{ id: 'a' }, { id: 'b' }]
    const h = makeHarness(items)
    const event = new KeyboardEvent('keydown', { key: 'j', bubbles: true })

    h.actions.beforeCommand?.('list.focusDown', event)
    h.actions.move?.('down', 1)

    expect(h.list.setSelection).toHaveBeenCalledWith([items[1]], event)
    expect(h.armFocusSync).not.toHaveBeenCalled()
  })

  it('waits for the focus change when the tree lands it asynchronously', () => {
    const items = [{ id: 'a' }, { id: 'b' }]
    const h = makeHarness(items)
    const event = new KeyboardEvent('keydown', { key: 'j', bubbles: true })
    h.tree.focusNext.mockImplementation(() => {})

    h.actions.beforeCommand?.('list.focusDown', event)
    h.actions.move?.('down', 1)

    expect(h.list.setSelection).not.toHaveBeenCalled()
    expect(h.armFocusSync).toHaveBeenCalledWith(h.list, event)
  })

  it('uses monaco tree navigation for left/right', () => {
    const h = makeHarness([{ id: 'a' }, { id: 'b' }])
    h.tree.onRightArrow.mockImplementation(() => h.setFocus(1))

    h.actions.move?.('right', 3)

    expect(h.tree.onRightArrow).toHaveBeenCalledTimes(1)
    expect(h.list.setSelection).toHaveBeenCalledWith([{ id: 'b' }], expect.any(KeyboardEvent))
  })

  it('gg and G jump to the edges', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    const h = makeHarness(items)

    h.actions.last?.(0)
    expect(h.focusIndex).toBe(2)
    h.actions.first?.(0)
    expect(h.focusIndex).toBe(0)
  })

  it('Ngg and NG jump to the Nth visible row', () => {
    const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
    const h = makeHarness(items)

    h.actions.first?.(3)
    expect(h.focusIndex).toBe(2)
    expect(h.list.setSelection).toHaveBeenLastCalledWith([items[2]], expect.any(KeyboardEvent))

    h.actions.last?.(2)
    expect(h.focusIndex).toBe(1)
  })

  it('pages by the shared list page step', () => {
    const items = Array.from({ length: 30 }, (_, index) => ({ id: String(index) }))
    const h = makeHarness(items)

    h.actions.page?.('down', 2)

    expect(h.tree.focusNext).toHaveBeenCalledWith(20, false, expect.any(KeyboardEvent))
    expect(h.focusIndex).toBe(20)
  })

  it('scrolls the tree viewport without moving focus', () => {
    const h = makeHarness([{ id: 'a' }])
    const scroller = document.createElement('div')
    scroller.className = 'monaco-scrollable-element'
    scroller.scrollTop = 0
    h.host.append(scroller)

    h.actions.scrollViewport?.('down', 2)

    expect(scroller.scrollTop).toBe(44)
    expect(h.list.setSelection).not.toHaveBeenCalled()
  })

  it('expands and collapses only collapsible focused nodes', () => {
    const header = { id: 'file', collapsible: true, collapsed: true }
    const leaf = { id: 'line' }
    const h = makeHarness([header, leaf])

    h.actions.expand?.(1)
    expect(h.list.expand).toHaveBeenCalledWith(header)

    h.actions.toggle?.(1)
    expect(h.list.expand).toHaveBeenCalledTimes(2)

    h.setFocus(1)
    h.actions.expand?.(1)
    expect(h.list.expand).toHaveBeenCalledTimes(2)
  })

  it('collapses through the tree left-arrow handler and mirrors a parent move', () => {
    const items = [{ id: 'a' }, { id: 'b' }]
    const h = makeHarness(items)
    h.setFocus(1)
    h.tree.onLeftArrow.mockImplementation(() => h.setFocus(0))

    h.actions.collapse?.(1)

    expect(h.tree.onLeftArrow).toHaveBeenCalledTimes(1)
    expect(h.list.setSelection).toHaveBeenCalledWith([items[0]], expect.any(KeyboardEvent))
  })

  it('opens a leaf reference, toggles a group header and keeps preview on p', () => {
    const items = [{ id: 'file', collapsible: true, collapsed: true }, { id: 'line' }]
    const h = makeHarness(items)

    h.actions.activate?.(1, false)
    expect(h.list.expand).toHaveBeenCalledWith(items[0])
    expect(h.exec).not.toHaveBeenCalled()

    h.setFocus(1)
    h.actions.activate?.(1, true)
    expect(h.exec).not.toHaveBeenCalled()
    expect(h.list.setSelection).toHaveBeenCalledWith([items[1]], expect.any(KeyboardEvent))

    h.actions.activate?.(1, false)
    expect(h.exec).toHaveBeenCalledWith('openReference')
  })

  it('closes the peek on escape', () => {
    const h = makeHarness([{ id: 'a' }])

    expect(h.actions.escape?.(1)).toBe(true)
    expect(h.exec).toHaveBeenCalledWith('closeReferenceSearch')
  })

  it('does nothing while an editable control inside the tree owns focus', () => {
    const h = makeHarness([{ id: 'a' }])
    const input = document.createElement('input')
    h.host.append(input)
    input.focus()

    h.actions.move?.('down', 1)

    expect(h.tree.focusNext).not.toHaveBeenCalled()
    expect(h.list.setSelection).not.toHaveBeenCalled()
  })
})
