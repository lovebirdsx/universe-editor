import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  MenuRegistry,
  getInvocationModifiers,
  type ICommandService,
  type IContextKeyService,
  type MenuId,
} from '@universe-editor/platform'
import { ContextMenu } from '../contextMenu/ContextMenu.js'

/** `MenuId` is a const enum of well-known ids; tests use ad-hoc ones. */
const asMenuId = (id: string): MenuId => id as unknown as MenuId

function makeCommandService(executed: unknown[][]): ICommandService {
  return {
    executeCommand: async (...args: unknown[]) => {
      executed.push(args)
    },
  } as unknown as ICommandService
}

/** Matches entries whose `when` key is listed in `truthy`. */
function makeContextKeyService(truthy: readonly string[]): IContextKeyService {
  return {
    contextMatchesRules: (expr: { keys?: () => string[] } | undefined) => {
      if (!expr) return true
      const keys = expr.keys?.() ?? []
      return keys.every((k) => truthy.includes(k))
    },
  } as unknown as IContextKeyService
}

/** The row the virtual focus points at, read back through the ARIA attribute. */
function activeLabel(menu: HTMLElement): string | null {
  const id = menu.getAttribute('aria-activedescendant')
  return id === null ? null : (menu.ownerDocument.getElementById(id)?.textContent ?? null)
}

/**
 * Lets Floating UI finish positioning the surface. Submenu panels stay hidden
 * until then (they would otherwise measure against a surface still parked at
 * `translate(0, 0)`), so any assertion on a panel's own geometry has to wait —
 * as it does in life, where a panel is hovered open long after the menu landed.
 */
async function settleSurface(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('ContextMenu submenus', () => {
  const disposables: { dispose(): void }[] = []

  afterEach(() => {
    cleanup()
    while (disposables.length) disposables.pop()?.dispose()
  })

  function track<T extends { dispose(): void }>(d: T): T {
    disposables.push(d)
    return d
  }

  it('renders a submenu row and reveals its children on hover', () => {
    const root = asMenuId('test.submenu.root1')
    const sub = asMenuId('test.submenu.child1')
    track(MenuRegistry.addMenuItem(root, { command: 'top.cmd', title: 'Top', group: '1_a' }))
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '2_b' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Top')).toBeDefined()
    const submenuRow = screen.getByText('More')
    // Children are not mounted until the row is hovered.
    expect(screen.queryByText('Nested')).toBeNull()

    fireEvent.mouseEnter(submenuRow)
    expect(screen.getByText('Nested')).toBeDefined()
  })

  it('executes a nested command and closes the menu', () => {
    const root = asMenuId('test.submenu.root2')
    const sub = asMenuId('test.submenu.child2')
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'nested.run', title: 'Run It' }))

    const executed: unknown[][] = []
    const onClose = vi.fn()
    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        args={[{ resource: '/ws/a.ts' }]}
        commandService={makeCommandService(executed)}
        onClose={onClose}
      />,
    )

    fireEvent.mouseEnter(screen.getByText('More'))
    fireEvent.click(screen.getByText('Run It'))

    expect(executed).toEqual([['nested.run', { resource: '/ws/a.ts' }]])
    expect(onClose).toHaveBeenCalled()
  })

  it('runs the command with the click modifiers as invocation modifiers', () => {
    const root = asMenuId('test.modifiers.root')
    track(MenuRegistry.addMenuItem(root, { command: 'graph.open', title: 'Open Graph' }))

    let seen: unknown
    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={
          {
            executeCommand: async () => {
              seen = getInvocationModifiers()
            },
          } as unknown as ICommandService
        }
        onClose={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByText('Open Graph'), { ctrlKey: true })

    expect(seen).toMatchObject({ ctrlKey: true, altKey: false })
    expect(getInvocationModifiers()).toBeUndefined()
  })

  it('drops a submenu whose children are all filtered out', () => {
    const root = asMenuId('test.submenu.root3')
    const sub = asMenuId('test.submenu.child3')
    track(MenuRegistry.addMenuItem(root, { command: 'stay.cmd', title: 'Stay' }))
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'Empty' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'hidden.cmd', title: 'Hidden', when: 'nope' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        contextKeyService={makeContextKeyService([])}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Stay')).toBeDefined()
    expect(screen.queryByText('Empty')).toBeNull()
  })

  it('drops a submenu with no children at all', () => {
    const root = asMenuId('test.submenu.root4')
    track(MenuRegistry.addMenuItem(root, { command: 'stay.cmd', title: 'Stay' }))
    track(
      MenuRegistry.addSubmenuItem(root, {
        submenu: asMenuId('test.submenu.nothing'),
        title: 'Nothing',
      }),
    )

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )

    expect(screen.queryByText('Nothing')).toBeNull()
  })

  it('applies when-clauses to nested items', () => {
    const root = asMenuId('test.submenu.root5')
    const sub = asMenuId('test.submenu.child5')
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'shown.cmd', title: 'Shown', when: 'yes' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'gone.cmd', title: 'Gone', when: 'no' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        contextKeyService={makeContextKeyService(['yes'])}
        onClose={vi.fn()}
      />,
    )

    fireEvent.mouseEnter(screen.getByText('More'))
    expect(screen.getByText('Shown')).toBeDefined()
    expect(screen.queryByText('Gone')).toBeNull()
  })

  it('survives a submenu that contributes into itself', () => {
    const root = asMenuId('test.submenu.cycle')
    track(MenuRegistry.addSubmenuItem(root, { submenu: root, title: 'Loop' }))
    track(MenuRegistry.addMenuItem(root, { command: 'plain.cmd', title: 'Plain' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )

    // The self-referencing row is dropped; the real item still renders.
    expect(screen.getByText('Plain')).toBeDefined()
    expect(screen.queryByText('Loop')).toBeNull()
  })

  it('falls back to command metadata for a nested row label', () => {
    const root = asMenuId('test.submenu.root6')
    const sub = asMenuId('test.submenu.child6')
    track(
      CommandsRegistry.registerCommand({
        id: 'described.cmd',
        handler: () => {},
        metadata: { description: 'Described Command' },
      }),
    )
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'described.cmd' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )

    fireEvent.mouseEnter(screen.getByText('More'))
    expect(screen.getByText('Described Command')).toBeDefined()
  })

  it('keeps the top-level group filter off nested items', () => {
    const root = asMenuId('test.submenu.root7')
    const sub = asMenuId('test.submenu.child7')
    track(MenuRegistry.addMenuItem(root, { command: 'nav.cmd', title: 'Nav', group: 'navigation' }))
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '1_x' }))
    // A nested item in the filtered-out group must still show: the filter targets
    // the top-level toolbar split, not submenu contents.
    track(
      MenuRegistry.addMenuItem(sub, { command: 'deep.cmd', title: 'Deep', group: 'navigation' }),
    )

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        groupFilter={(g) => g !== 'navigation'}
        onClose={vi.fn()}
      />,
    )

    expect(screen.queryByText('Nav')).toBeNull()
    fireEvent.mouseEnter(screen.getByText('More'))
    expect(screen.getByText('Deep')).toBeDefined()
  })

  it('expands a third level, deeper than the panel that hosts it', () => {
    const root = asMenuId('test.submenu.deep.root')
    const mid = asMenuId('test.submenu.deep.mid')
    const leaf = asMenuId('test.submenu.deep.leaf')
    track(MenuRegistry.addSubmenuItem(root, { submenu: mid, title: 'Level2' }))
    track(MenuRegistry.addSubmenuItem(mid, { submenu: leaf, title: 'Level3' }))
    track(MenuRegistry.addMenuItem(leaf, { command: 'deepest.cmd', title: 'Deepest' }))

    const executed: unknown[][] = []
    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService(executed)}
        onClose={vi.fn()}
      />,
    )

    fireEvent.mouseEnter(screen.getByText('Level2'))
    expect(screen.queryByText('Deepest')).toBeNull()

    // The nested submenu row used to be a dead end: no hover handler, no panel.
    fireEvent.mouseEnter(screen.getByText('Level3'))
    fireEvent.click(screen.getByText('Deepest'))
    expect(executed).toEqual([['deepest.cmd']])
  })

  it('positions a submenu panel without crashing on all-zero rects', async () => {
    const root = asMenuId('test.submenu.rects.root')
    const sub = asMenuId('test.submenu.rects.child')
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )
    await settleSurface()

    fireEvent.mouseEnter(screen.getByText('More'))
    const panel = screen.getByTestId('context-menu-submenu')
    // Measured, so it is no longer parked behind `visibility: hidden`.
    expect(panel.style.visibility).toBe('')
    expect(panel.style.top).toBe('0px')
    expect(panel.style.left).toBe('0px')
  })

  it('caps the panel height to the viewport so a tall submenu scrolls', async () => {
    const root = asMenuId('test.submenu.cap.root')
    const sub = asMenuId('test.submenu.cap.child')
    track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
    track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        onClose={vi.fn()}
      />,
    )
    await settleSurface()

    fireEvent.mouseEnter(screen.getByText('More'))
    const panel = screen.getByTestId('context-menu-submenu')
    // `.submenu` is `position: fixed`, so no ancestor's maxHeight constrains it —
    // without this cap a submenu taller than the window spills off the bottom.
    expect(panel.style.maxHeight).toBe(`${window.innerHeight - 16}px`)
  })

  describe('close grace period', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    function renderTwoLevels() {
      const root = asMenuId(`test.submenu.grace.${Math.random().toString(36).slice(2)}`)
      const sub = asMenuId(`${root}.child`)
      track(MenuRegistry.addMenuItem(root, { command: 'plain.cmd', title: 'Plain' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      fireEvent.mouseEnter(screen.getByText('More'))
      expect(screen.getByText('Nested')).toBeDefined()
    }

    it('keeps the panel open while the pointer sweeps over a sibling row', () => {
      vi.useFakeTimers()
      renderTwoLevels()

      fireEvent.mouseEnter(screen.getByText('Plain'))
      // Still up: a diagonal sweep into the panel crosses sibling rows.
      expect(screen.getByText('Nested')).toBeDefined()

      fireEvent.mouseEnter(screen.getByTestId('context-menu-submenu'))
      act(() => vi.advanceTimersByTime(400))
      expect(screen.getByText('Nested')).toBeDefined()
    })

    it('closes the panel when the pointer stays on a sibling row', () => {
      vi.useFakeTimers()
      renderTwoLevels()

      fireEvent.mouseEnter(screen.getByText('Plain'))
      act(() => vi.advanceTimersByTime(400))
      expect(screen.queryByText('Nested')).toBeNull()
    })

    it('drops the cursor back to the parent level when a deeper panel closes', () => {
      vi.useFakeTimers()
      const root = asMenuId('test.submenu.grace.cursor')
      const sub = asMenuId('test.submenu.grace.cursor.child')
      track(MenuRegistry.addMenuItem(root, { command: 'plain.cmd', title: 'Plain' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      fireEvent.mouseEnter(screen.getByText('More'))
      act(() => {
        fireEvent.keyDown(window, { key: 'ArrowRight' })
      })
      const panel = screen.getByTestId('context-menu-submenu')
      expect(activeLabel(panel)).toBe('Nested')

      // Resting on a sibling tears the panel down; the cursor follows the mouse
      // to that sibling rather than dangling at a row that no longer exists.
      fireEvent.mouseEnter(screen.getByText('Plain'))
      act(() => vi.advanceTimersByTime(400))
      expect(screen.queryByText('Nested')).toBeNull()
      expect(activeLabel(screen.getByRole('menu'))).toBe('Plain')
    })
  })

  describe('keyboard navigation', () => {
    const press = (key: string) =>
      act(() => {
        fireEvent.keyDown(window, { key })
      })

    /** Dispatches a stroke and reports whether the menu swallowed it. */
    const pressWith = (init: KeyboardEventInit): boolean => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      act(() => {
        window.dispatchEvent(event)
      })
      return event.defaultPrevented
    }

    it('moves with the arrow keys, skipping separators and wrapping', () => {
      const root = asMenuId('test.submenu.keys.move')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'B', group: '2_b' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      const menu = screen.getByRole('menu')

      press('ArrowDown')
      expect(activeLabel(menu)).toBe('A')
      // Index 1 is the group separator, so B is next.
      press('ArrowDown')
      expect(activeLabel(menu)).toBe('B')
      press('ArrowDown')
      expect(activeLabel(menu)).toBe('A')
      press('ArrowUp')
      expect(activeLabel(menu)).toBe('B')
    })

    it('jumps to the first and last item with Home and End', () => {
      const root = asMenuId('test.submenu.keys.homeend')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'B', group: '2_b' }))
      track(MenuRegistry.addMenuItem(root, { command: 'c.cmd', title: 'C', group: '3_c' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      const menu = screen.getByRole('menu')

      press('End')
      expect(activeLabel(menu)).toBe('C')
      press('Home')
      expect(activeLabel(menu)).toBe('A')
    })

    it('leaves a composing Enter to the IME', () => {
      const root = asMenuId('test.submenu.keys.ime')
      track(MenuRegistry.addMenuItem(root, { command: 'run.cmd', title: 'Run' }))

      const executed: unknown[][] = []
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          onClose={vi.fn()}
        />,
      )

      press('ArrowDown')
      act(() => {
        fireEvent.keyDown(window, { key: 'Enter', isComposing: true })
      })
      expect(executed).toEqual([])

      press('Enter')
      expect(executed).toEqual([['run.cmd']])
    })

    it('opens a submenu with ArrowRight and collapses it with ArrowLeft', () => {
      const root = asMenuId('test.submenu.keys.expand')
      const sub = asMenuId('test.submenu.keys.expand.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      press('ArrowDown')
      press('ArrowRight')
      const panel = screen.getByTestId('context-menu-submenu')
      expect(activeLabel(panel)).toBe('Nested')

      press('ArrowLeft')
      expect(screen.queryByText('Nested')).toBeNull()
    })

    it('steps with Ctrl+J and Ctrl+K, aliasing the arrow keys', () => {
      const root = asMenuId('test.submenu.keys.ctrlstep')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'B', group: '2_b' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      const menu = screen.getByRole('menu')

      expect(pressWith({ key: 'j', ctrlKey: true })).toBe(true)
      expect(activeLabel(menu)).toBe('A')
      // Index 1 is the group separator, so B is next.
      pressWith({ key: 'j', ctrlKey: true })
      expect(activeLabel(menu)).toBe('B')
      pressWith({ key: 'j', ctrlKey: true })
      expect(activeLabel(menu)).toBe('A')
      pressWith({ key: 'j', ctrlKey: true })
      expect(activeLabel(menu)).toBe('B')

      pressWith({ key: 'k', ctrlKey: true })
      expect(activeLabel(menu)).toBe('A')
      pressWith({ key: 'k', ctrlKey: true })
      expect(activeLabel(menu)).toBe('B')
      // CapsLock reports an upper-case letter with no Shift held.
      pressWith({ key: 'K', ctrlKey: true })
      expect(activeLabel(menu)).toBe('A')

      // Ctrl+N/P are not navigation aliases; they stay with the global commands.
      expect(pressWith({ key: 'n', ctrlKey: true })).toBe(false)
      expect(pressWith({ key: 'p', ctrlKey: true })).toBe(false)
      expect(activeLabel(menu)).toBe('A')
    })

    it('opens a submenu with Ctrl+L and collapses it with Ctrl+H', () => {
      const root = asMenuId('test.submenu.keys.ctrlexpand')
      const sub = asMenuId('test.submenu.keys.ctrlexpand.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      press('ArrowDown')
      expect(pressWith({ key: 'l', ctrlKey: true })).toBe(true)
      const panel = screen.getByTestId('context-menu-submenu')
      expect(activeLabel(panel)).toBe('Nested')

      expect(pressWith({ key: 'h', ctrlKey: true })).toBe(true)
      expect(screen.queryByText('Nested')).toBeNull()
    })

    it('swallows the aliases even when the menu can do nothing with them', () => {
      const root = asMenuId('test.submenu.keys.ctrlinert')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'B', group: '2_b' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      const menu = screen.getByRole('menu')
      press('ArrowDown')
      expect(activeLabel(menu)).toBe('A')

      // Nothing to expand (A is a plain item) and nothing to collapse (top
      // level). Unlike the arrows, which leak here so the tree underneath can
      // expand a folder, an alias must not — Ctrl+H would otherwise pop the
      // Replace widget on top of the open menu.
      expect(pressWith({ key: 'l', ctrlKey: true })).toBe(true)
      expect(screen.queryByTestId('context-menu-submenu')).toBeNull()
      expect(pressWith({ key: 'h', ctrlKey: true })).toBe(true)
      expect(activeLabel(menu)).toBe('A')
    })

    it('leaves every other modifier stripe to the workbench', () => {
      const root = asMenuId('test.submenu.keys.ctrlguard')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'B', group: '2_b' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )
      const menu = screen.getByRole('menu')
      press('ArrowDown')
      expect(activeLabel(menu)).toBe('A')

      // Bare letters aren't ours, and neither is any extra modifier stripe:
      // these must reach the workbench (command palette, new window, AltGr, …).
      // Ctrl+N/P are ordinary global commands again, never menu aliases.
      for (const init of [
        { key: 'n' },
        { key: 'p' },
        { key: 'h' },
        { key: 'l' },
        { key: 'n', ctrlKey: true },
        { key: 'p', ctrlKey: true },
        { key: 'p', ctrlKey: true, shiftKey: true },
        { key: 'n', ctrlKey: true, shiftKey: true },
        { key: 'h', ctrlKey: true, shiftKey: true },
        { key: 'p', ctrlKey: true, altKey: true },
        { key: 'p', metaKey: true },
        { key: 'ArrowDown', ctrlKey: true },
        { key: 'Enter', ctrlKey: true, shiftKey: true },
        { key: 'Enter', altKey: true, shiftKey: true },
        { key: 'Enter', metaKey: true, shiftKey: true },
      ] satisfies KeyboardEventInit[]) {
        expect(pressWith(init)).toBe(false)
      }
      expect(activeLabel(menu)).toBe('A')
    })

    it.each([
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
      { ctrlKey: true, altKey: true },
    ])('runs the highlighted item on a modified Enter (%o) and carries the modifiers', (mods) => {
      const root = asMenuId('test.submenu.keys.modifiedenter')
      track(MenuRegistry.addMenuItem(root, { command: 'run.cmd', title: 'Run' }))

      const executed: unknown[][] = []
      const ambient: unknown[] = []
      const onClose = vi.fn()
      const commandService = {
        executeCommand: async (...args: unknown[]) => {
          executed.push(args)
          ambient.push(getInvocationModifiers())
        },
      } as unknown as ICommandService
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={commandService}
          onClose={onClose}
        />,
      )

      press('ArrowDown')
      expect(pressWith({ key: 'Enter', ...mods })).toBe(true)

      expect(executed).toEqual([['run.cmd']])
      expect(ambient[0]).toMatchObject(mods)
      expect(onClose).toHaveBeenCalled()
      expect(getInvocationModifiers()).toBeUndefined()
    })

    it('swallows a modified Enter with nothing highlighted, never reaching the view below', () => {
      const root = asMenuId('test.submenu.keys.modifiedinert')
      track(MenuRegistry.addMenuItem(root, { command: 'run.cmd', title: 'Run' }))

      const executed: unknown[][] = []
      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          onClose={onClose}
        />,
      )

      const leaked = vi.fn()
      document.addEventListener('keydown', leaked, true)
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Enter',
        ctrlKey: true,
      })
      act(() => {
        document.body.dispatchEvent(event)
      })
      document.removeEventListener('keydown', leaked, true)

      expect(event.defaultPrevented).toBe(true)
      expect(leaked).not.toHaveBeenCalled()
      expect(executed).toEqual([])
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.getByRole('menu')).toBeDefined()
    })

    it('expands a highlighted submenu on a modified Enter instead of running it', () => {
      const root = asMenuId('test.submenu.keys.modifiedsubmenu')
      const sub = asMenuId('test.submenu.keys.modifiedsubmenu.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={onClose}
        />,
      )

      fireEvent.mouseEnter(screen.getByText('More'))
      expect(pressWith({ key: 'Enter', ctrlKey: true })).toBe(true)

      expect(screen.getByTestId('context-menu-submenu')).toBeDefined()
      expect(screen.getByText('Nested')).toBeDefined()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('swallows an auto-repeated modified Enter without running the row', () => {
      const root = asMenuId('test.submenu.keys.modifiedrepeat')
      track(MenuRegistry.addMenuItem(root, { command: 'run.cmd', title: 'Run' }))

      const executed: unknown[][] = []
      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          onClose={onClose}
        />,
      )

      press('ArrowDown')
      expect(pressWith({ key: 'Enter', ctrlKey: true, repeat: true })).toBe(true)

      expect(executed).toEqual([])
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.getByRole('menu')).toBeDefined()
    })

    it('swallows an alias or a modified Enter when the highlighted level stops resolving', () => {
      const root = asMenuId('test.submenu.keys.ctrlstale')
      const sub = asMenuId('test.submenu.keys.ctrlstale.child')
      // Row 0 is a submenu while `v1` holds and a plain item once `v2` does, so
      // re-resolving the menu under an expanded panel leaves `open` pointing at
      // a row that is no longer a submenu.
      track(
        MenuRegistry.addSubmenuItem(root, {
          submenu: sub,
          title: 'More',
          when: 'v1',
          group: '1_a',
        }),
      )
      track(
        MenuRegistry.addMenuItem(root, {
          command: 'plain.cmd',
          title: 'Plain',
          when: 'v2',
          group: '1_a',
        }),
      )
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      track(MenuRegistry.addMenuItem(root, { command: 'tail.cmd', title: 'Tail', group: '2_b' }))

      const view = (keys: readonly string[]) => (
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          contextKeyService={makeContextKeyService(keys)}
          onClose={vi.fn()}
        />
      )
      const { rerender } = render(view(['v1']))

      press('ArrowDown')
      press('ArrowRight')
      expect(activeLabel(screen.getByTestId('context-menu-submenu'))).toBe('Nested')

      rerender(view(['v2']))

      // The level the highlight sits on no longer has rows. An arrow keeps
      // falling through to the view underneath — that is how it reaches the tree
      // — but an alias stays swallowed, or Ctrl+J would toggle the panel on top
      // of a menu that is plainly still on screen.
      expect(pressWith({ key: 'ArrowDown' })).toBe(false)
      expect(pressWith({ key: 'j', ctrlKey: true })).toBe(true)
      // The same applies to the open gesture: there is no row to run, and it
      // must not reach the tree/list underneath.
      expect(pressWith({ key: 'Enter', ctrlKey: true })).toBe(true)
    })

    it('runs the active item on Enter', () => {
      const root = asMenuId('test.submenu.keys.enter')
      const sub = asMenuId('test.submenu.keys.enter.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.run', title: 'Run It' }))

      const executed: unknown[][] = []
      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          onClose={onClose}
        />,
      )

      press('ArrowDown')
      press('Enter')
      press('Enter')

      expect(executed).toEqual([['nested.run']])
      expect(onClose).toHaveBeenCalled()
    })

    it('peels off one submenu level per Escape before closing the menu', () => {
      const root = asMenuId('test.submenu.keys.escape')
      const sub = asMenuId('test.submenu.keys.escape.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))

      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={onClose}
        />,
      )

      fireEvent.mouseEnter(screen.getByText('More'))
      press('Escape')
      expect(screen.queryByText('Nested')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()

      press('Escape')
      expect(onClose).toHaveBeenCalled()
    })
  })

  describe('empty menu', () => {
    it('renders nothing, reports the close, and leaves arrow keys alone', () => {
      const root = asMenuId('test.empty.filtered')
      track(
        MenuRegistry.addMenuItem(root, { command: 'hidden.cmd', title: 'Hidden', when: 'nope' }),
      )

      const onClose = vi.fn()
      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          contextKeyService={makeContextKeyService([])}
          onClose={onClose}
        />,
      )

      expect(screen.queryByRole('menu')).toBeNull()
      // An empty menu never opens, so the host is told to drop its state right
      // away instead of keeping a null-rendering component mounted.
      expect(onClose).toHaveBeenCalled()

      // Regression: the navigation listener used to stay armed on an empty menu
      // and swallow ArrowUp/ArrowDown at the window capture phase (Left/Right
      // slipped through), leaving the tree underneath dead to vertical keys.
      const down = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })
      act(() => {
        window.dispatchEvent(down)
      })
      expect(down.defaultPrevented).toBe(false)
    })
  })

  describe('renderIcon', () => {
    const iconSlots = (): (string | null)[] =>
      Array.from(document.querySelectorAll('[role="menuitem"]')).map(
        (li) => li.firstElementChild?.textContent ?? null,
      )

    it('gives every row a slot — including rows with no icon — so labels align', () => {
      const root = asMenuId('test.icons.mixed')
      const sub = asMenuId('test.icons.mixed.child')
      track(
        MenuRegistry.addMenuItem(root, {
          command: 'a.cmd',
          title: 'With Icon',
          icon: 'discard',
          group: '1_a',
        }),
      )
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'Plain', group: '1_a' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '1_a' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'c.cmd', title: 'Nested' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          renderIcon={(icon) => (icon === undefined ? null : `[${icon}]`)}
          onClose={vi.fn()}
        />,
      )

      // Three rows, three slots: the icon-less one is an empty placeholder.
      expect(iconSlots()).toEqual(['[discard]', '', ''])
      // The label sits in its own element, so the row text is unchanged.
      expect(screen.getByText('With Icon')).toBeDefined()
    })

    it('renders no icon slot at all when the prop is omitted', () => {
      const root = asMenuId('test.icons.omitted')
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'A', icon: 'discard' }))

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      const row = screen.getByRole('menuitem')
      expect(row.children).toHaveLength(1)
      expect(row.textContent).toBe('A')
    })
  })

  describe('autoFocusFirst', () => {
    /** Root menu with a leading separator: `1_a` and `2_b` are distinct groups. */
    function twoGroups(id: string) {
      const root = asMenuId(id)
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'First', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'Second', group: '2_b' }))
      return root
    }

    it('highlights the first row on open so Enter runs it straight away', () => {
      const executed: unknown[][] = []
      render(
        <ContextMenu
          menuId={twoGroups('test.autofocus.on')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          autoFocusFirst
          onClose={vi.fn()}
        />,
      )

      const menu = screen.getByRole('menu')
      expect(activeLabel(menu)).toBe('First')

      act(() => {
        fireEvent.keyDown(window, { key: 'Enter' })
      })
      expect(executed[0]?.[0]).toBe('a.cmd')
    })

    it('leaves the arrow keys stepping on from the opening highlight', () => {
      render(
        <ContextMenu
          menuId={twoGroups('test.autofocus.separator')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          onClose={vi.fn()}
        />,
      )

      const menu = screen.getByRole('menu')
      expect(activeLabel(menu)).toBe('First')
      // The two entries are in different groups, so a separator sits between
      // them; the cursor steps over it rather than landing on it.
      act(() => {
        fireEvent.keyDown(window, { key: 'ArrowDown' })
      })
      expect(activeLabel(menu)).toBe('Second')
    })

    it('leaves nothing highlighted when omitted (mouse-opened menus)', () => {
      render(
        <ContextMenu
          menuId={twoGroups('test.autofocus.off')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBeNull()
      expect(document.querySelector('[role="menuitem"][data-active]')).toBeNull()
    })

    it('keeps the opening highlight against the hover a still cursor fires', () => {
      render(
        <ContextMenu
          menuId={twoGroups('test.autofocus.stillCursor')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          onClose={vi.fn()}
        />,
      )

      const menu = screen.getByRole('menu')
      const row = (name: string) => screen.getByRole('menuitem', { name })
      expect(row('First').getAttribute('data-active')).toBe('keyboard')

      // The menu can land directly under a stationary pointer, and the browser
      // then fires mouseenter on whatever row is beneath it — which must not
      // steal the highlight from the row Enter is about to run.
      act(() => {
        fireEvent.mouseEnter(row('Second'))
      })
      expect(activeLabel(menu)).toBe('First')
      expect(row('Second').getAttribute('data-active')).toBeNull()

      // A genuine pointer move arms hover again, and the cursor changes hands.
      act(() => {
        fireEvent.mouseMove(window)
        fireEvent.mouseEnter(row('Second'))
      })
      expect(activeLabel(menu)).toBe('Second')
      expect(row('Second').getAttribute('data-active')).toBe('mouse')
      expect(row('First').getAttribute('data-active')).toBeNull()
    })
  })

  describe('cursor source', () => {
    const press = (key: string) =>
      act(() => {
        fireEvent.keyDown(window, { key })
      })

    function twoRows(id: string) {
      const root = asMenuId(id)
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'First', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'Second', group: '2_b' }))
      return root
    }

    /** Root menu whose second group is a submenu holding one nested entry. */
    function oneSubmenu(id: string) {
      const root = asMenuId(id)
      const sub = asMenuId(`${id}.sub`)
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'First', group: '1_a' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '2_b' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      return root
    }

    const row = (name: string) => screen.getByRole('menuitem', { name })

    it('marks the keyboard cursor apart from the row under the pointer', () => {
      render(
        <ContextMenu
          menuId={twoRows('test.cursor.source')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          onClose={vi.fn()}
        />,
      )

      expect(row('First').getAttribute('data-active')).toBe('keyboard')

      press('ArrowDown')
      expect(row('Second').getAttribute('data-active')).toBe('keyboard')
      expect(row('First').getAttribute('data-active')).toBeNull()

      // The pointer hands the cursor over; the keyboard's row goes plain.
      act(() => {
        fireEvent.mouseMove(window)
        fireEvent.mouseEnter(row('First'))
      })
      expect(row('First').getAttribute('data-active')).toBe('mouse')
      expect(row('Second').getAttribute('data-active')).toBeNull()
    })

    it('marks the panel parent row as the trail, not the cursor', () => {
      render(
        <ContextMenu
          menuId={oneSubmenu('test.cursor.trail')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          onClose={vi.fn()}
        />,
      )

      press('ArrowDown')
      expect(row('More').getAttribute('data-active')).toBe('keyboard')

      // Expanding moves the cursor into the panel: the parent stays marked, but
      // as the way back rather than as the row Enter would run.
      press('ArrowRight')
      expect(row('More').getAttribute('data-active')).toBe('open')
      const panel = screen.getByTestId('context-menu-submenu')
      expect(panel.querySelector('[data-active]')?.getAttribute('data-active')).toBe('keyboard')
      expect(activeLabel(panel)).toBe('Nested')

      press('ArrowLeft')
      expect(row('More').getAttribute('data-active')).toBe('keyboard')
      expect(screen.queryByTestId('context-menu-submenu')).toBeNull()
    })

    it('lets the cursor outrank the trail when the pointer opens a panel', () => {
      render(
        <ContextMenu
          menuId={oneSubmenu('test.cursor.pointerPanel')}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          onClose={vi.fn()}
        />,
      )

      act(() => {
        fireEvent.mouseEnter(row('More'))
      })
      expect(row('More').getAttribute('data-active')).toBe('mouse')
      expect(row('More').getAttribute('aria-expanded')).toBe('true')
      expect(screen.getByTestId('context-menu-submenu')).toBeDefined()
    })
  })

  describe('memory (last executed)', () => {
    function twoGroups(id: string) {
      const root = asMenuId(id)
      track(MenuRegistry.addMenuItem(root, { command: 'a.cmd', title: 'First', group: '1_a' }))
      track(MenuRegistry.addMenuItem(root, { command: 'b.cmd', title: 'Second', group: '2_b' }))
      return root
    }

    function makeMemory(initial?: Record<string, string>) {
      const map = new Map(Object.entries(initial ?? {}))
      return {
        get: (menuId: MenuId, contextTag: string | undefined) =>
          map.get(`${String(menuId)}|${contextTag ?? ''}`),
        set: (menuId: MenuId, contextTag: string | undefined, commandId: string) => {
          map.set(`${String(menuId)}|${contextTag ?? ''}`, commandId)
        },
      }
    }

    it('pre-highlights the remembered row when opened by keyboard', () => {
      const root = twoGroups('test.memory.hit')
      const memory = makeMemory({ [`${root}|`]: 'b.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBe('Second')
    })

    it('falls back to the first row when the remembered command is gone', () => {
      const root = twoGroups('test.memory.miss')
      const memory = makeMemory({ [`${root}|`]: 'no.such.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBe('First')
    })

    it('leaves mouse-opened menus unhighlighted even when memory has a hit', () => {
      const root = twoGroups('test.memory.mouse')
      const memory = makeMemory({ [`${root}|`]: 'b.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBeNull()
    })

    it('scopes memory by contextTag', () => {
      const root = twoGroups('test.memory.tag')
      const memory = makeMemory({
        [`${root}|file`]: 'b.cmd',
        [`${root}|directory`]: 'a.cmd',
      })

      const { unmount } = render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          contextTag="file"
          onClose={vi.fn()}
        />,
      )
      expect(activeLabel(screen.getByRole('menu'))).toBe('Second')
      unmount()

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          contextTag="directory"
          onClose={vi.fn()}
        />,
      )
      expect(activeLabel(screen.getByRole('menu'))).toBe('First')
    })

    it('records the picked command into memory', () => {
      const root = twoGroups('test.memory.record')
      const memory = makeMemory()

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          contextTag="file"
          onClose={vi.fn()}
        />,
      )

      fireEvent.click(screen.getByRole('menuitem', { name: 'Second' }))
      expect(memory.get(root, 'file')).toBe('b.cmd')
      // Double-written under the tag-less bucket too — that is what powers the
      // cross-contextTag fallback on the next open.
      expect(memory.get(root, undefined)).toBe('b.cmd')
    })

    it('borrows the menuId-level memory when the contextTag bucket is empty', () => {
      const root = twoGroups('test.memory.tagfallback')
      // Only the tag-less bucket is populated: the user picked "Second" on a
      // *file* earlier, and now opens the menu on a *directory* for the first
      // time — the directory menu offers the same command, so it wins.
      const memory = makeMemory({ [`${root}|`]: 'b.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          contextTag="directory"
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBe('Second')
    })

    it('ignores the menuId-level memory when the command is absent from this menu', () => {
      const root = asMenuId('test.memory.tagfallback.miss')
      track(MenuRegistry.addMenuItem(root, { command: 'only.cmd', title: 'Only', group: '1_a' }))
      // "other.cmd" was picked under a different contextTag whose menu offered
      // it; *this* menu does not, so the open falls back to the first row.
      const memory = makeMemory({ [`${root}|`]: 'other.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          contextTag="directory"
          onClose={vi.fn()}
        />,
      )

      expect(activeLabel(screen.getByRole('menu'))).toBe('Only')
    })

    it('restores onto the nested row itself when the remembered command is in a submenu', () => {
      const root = asMenuId('test.memory.nested')
      const sub = asMenuId('test.memory.nested.child')
      track(MenuRegistry.addMenuItem(root, { command: 'top.cmd', title: 'Top', group: '1_a' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '2_b' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      const memory = makeMemory({ [`${root}|`]: 'nested.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      // The remembered row lives inside a submenu: the menu opens with that
      // panel already expanded and the highlight on the nested row itself, so
      // Enter runs it straight away. The virtual focus (`aria-activedescendant`)
      // lives on the deepest level only; the root menu instead marks the submenu
      // parent as its expanded row (`aria-expanded`) so the highlight reads as a
      // breadcrumb leading down to the command.
      const submenu = screen.getByTestId('context-menu-submenu')
      expect(activeLabel(submenu)).toBe('Nested')
      expect(screen.getByRole('menuitem', { name: 'More' }).getAttribute('aria-expanded')).toBe(
        'true',
      )
    })

    it('runs the remembered nested command on a bare Enter', () => {
      const root = asMenuId('test.memory.nested.enter')
      const sub = asMenuId('test.memory.nested.enter.child')
      track(MenuRegistry.addMenuItem(root, { command: 'top.cmd', title: 'Top', group: '1_a' }))
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More', group: '2_b' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      const executed: unknown[][] = []
      const memory = makeMemory({ [`${root}|`]: 'nested.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 0, y: 0 }}
          commandService={makeCommandService(executed)}
          autoFocusFirst
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      fireEvent.keyDown(window, { key: 'Enter' })
      expect(executed).toEqual([['nested.cmd']])
    })

    it('waits for the surface to be positioned before placing a pre-expanded panel', async () => {
      const root = asMenuId('test.memory.nested.placement')
      const sub = asMenuId('test.memory.nested.placement.child')
      track(MenuRegistry.addSubmenuItem(root, { submenu: sub, title: 'More' }))
      track(MenuRegistry.addMenuItem(sub, { command: 'nested.cmd', title: 'Nested' }))
      const memory = makeMemory({ [`${root}|`]: 'nested.cmd' })

      render(
        <ContextMenu
          menuId={root}
          anchor={{ x: 400, y: 300 }}
          commandService={makeCommandService([])}
          autoFocusFirst
          memory={memory}
          onClose={vi.fn()}
        />,
      )

      // Restoring onto a remembered *submenu* row mounts the panel in the very
      // first commit — the one where Floating UI still has the surface at
      // `translate(0, 0)`. Measuring then would anchor the panel to that stale
      // origin and, once the real transform landed, leave it pushed off-screen
      // by the anchor coordinates with nothing to re-place it.
      const panel = screen.getByTestId('context-menu-submenu')
      expect(panel.style.visibility).toBe('hidden')

      await settleSurface()
      expect(screen.getByTestId('context-menu-submenu').style.visibility).toBe('')
    })
  })

  it('renders hints resolved from command ids', () => {
    const root = asMenuId('test.hint.root')
    track(MenuRegistry.addMenuItem(root, { command: 'copy.cmd', title: 'Copy' }))
    track(MenuRegistry.addMenuItem(root, { command: 'plain.cmd', title: 'Plain' }))

    render(
      <ContextMenu
        menuId={root}
        anchor={{ x: 0, y: 0 }}
        commandService={makeCommandService([])}
        resolveHint={(commandId) => (commandId === 'copy.cmd' ? 'Ctrl+C' : undefined)}
        onClose={vi.fn()}
      />,
    )

    expect(screen.getByText('Ctrl+C')).toBeDefined()
  })
})
