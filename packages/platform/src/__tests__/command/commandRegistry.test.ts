/*---------------------------------------------------------------------------------------------
 *  Tests for packages/platform/src/command/
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { CommandsRegistry, waitForCommand } from '../../command/commandRegistry.js'
import { type IMenuItem, MenuId, MenuRegistry } from '../../command/menuRegistry.js'
import { KeybindingsRegistry } from '../../command/keybindingRegistry.js'
import { ContextKeyService } from '../../command/contextKey.js'

// Need a fresh registry for each test to avoid cross-test interference.
// CommandsRegistry is a singleton, so tests share state.

describe('CommandsRegistry', () => {
  it('registers and retrieves a command', () => {
    const handler = vi.fn()
    const d = CommandsRegistry.registerCommand('test.cmd1', handler)
    const cmd = CommandsRegistry.getCommand('test.cmd1')
    expect(cmd).toBeDefined()
    expect(cmd?.id).toBe('test.cmd1')
    d.dispose()
  })

  it('unregistering removes the command', () => {
    const d = CommandsRegistry.registerCommand('test.cmd2', vi.fn())
    d.dispose()
    expect(CommandsRegistry.getCommand('test.cmd2')).toBeUndefined()
  })

  it('later registrations take priority (stack semantics)', () => {
    const handler1 = vi.fn().mockReturnValue('first')
    const handler2 = vi.fn().mockReturnValue('second')

    const d1 = CommandsRegistry.registerCommand('test.cmd3', handler1)
    const d2 = CommandsRegistry.registerCommand('test.cmd3', handler2)

    const cmd = CommandsRegistry.getCommand('test.cmd3')
    expect(cmd?.handler).toBe(handler2)

    d2.dispose()
    d1.dispose()
  })

  it('getCommands returns all registered commands', () => {
    const d = CommandsRegistry.registerCommand('test.cmd4', vi.fn())
    const commands = CommandsRegistry.getCommands()
    expect(commands.has('test.cmd4')).toBe(true)
    d.dispose()
  })

  it('supports metadata', () => {
    const d = CommandsRegistry.registerCommand('test.cmd5', vi.fn(), {
      description: 'A test command',
      category: 'Test',
    })
    const cmd = CommandsRegistry.getCommand('test.cmd5')
    expect(cmd?.metadata?.description).toBe('A test command')
    d.dispose()
  })

  it('fires onDidChangeCommands on register and dispose', () => {
    const spy = vi.fn()
    const sub = CommandsRegistry.onDidChangeCommands(spy)
    const d = CommandsRegistry.registerCommand('test.cmd6', vi.fn())
    expect(spy).toHaveBeenCalledTimes(1)
    d.dispose()
    expect(spy).toHaveBeenCalledTimes(2)
    sub.dispose()
  })

  it('warns when a duplicate id overrides an existing command', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = CommandsRegistry.registerCommand('test.dup', vi.fn())
    const d2 = CommandsRegistry.registerCommand('test.dup', vi.fn())
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('test.dup')
    d2.dispose()
    d1.dispose()
    warn.mockRestore()
  })

  describe('waitForCommand', () => {
    it('resolves immediately when already registered', async () => {
      const d = CommandsRegistry.registerCommand('test.wait.now', vi.fn())
      try {
        await expect(waitForCommand('test.wait.now')).resolves.toBe(true)
      } finally {
        d.dispose()
      }
    })

    it('resolves when registered later, or false on timeout / abort', async () => {
      const pending = waitForCommand('test.wait.late')
      const d = CommandsRegistry.registerCommand('test.wait.late', vi.fn())
      try {
        await expect(pending).resolves.toBe(true)
      } finally {
        d.dispose()
      }

      await expect(waitForCommand('test.wait.absent', undefined, 20)).resolves.toBe(false)

      const controller = new AbortController()
      const aborted = waitForCommand('test.wait.aborted', controller.signal, 5000)
      controller.abort()
      await expect(aborted).resolves.toBe(false)
    })
  })

  it('allowOverride suppresses the duplicate warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = CommandsRegistry.registerCommand('test.dup2', vi.fn())
    const d2 = CommandsRegistry.registerCommand('test.dup2', vi.fn(), undefined, {
      allowOverride: true,
    })
    expect(warn).not.toHaveBeenCalled()
    d2.dispose()
    d1.dispose()
    warn.mockRestore()
  })

  it('dispose of the override falls back to the previous handler', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first = vi.fn()
    const second = vi.fn()
    const d1 = CommandsRegistry.registerCommand('test.dup3', first)
    const d2 = CommandsRegistry.registerCommand('test.dup3', second)
    expect(CommandsRegistry.getCommand('test.dup3')?.handler).toBe(second)
    d2.dispose()
    expect(CommandsRegistry.getCommand('test.dup3')?.handler).toBe(first)
    d1.dispose()
    warn.mockRestore()
  })
})

describe('MenuRegistry', () => {
  it('registers and retrieves menu items', () => {
    const d = MenuRegistry.addMenuItem(MenuId.CommandPalette, {
      command: 'test.menu1',
      group: 'navigation',
    })
    const items = MenuRegistry.getMenuItems(MenuId.CommandPalette)
    expect(items.some((i) => 'command' in i && i.command === 'test.menu1')).toBe(true)
    d.dispose()
  })

  it('unregistering removes the item', () => {
    const d = MenuRegistry.addMenuItem(MenuId.EditorTitle, {
      command: 'test.menu2',
    })
    d.dispose()
    const items = MenuRegistry.getMenuItems(MenuId.EditorTitle)
    expect(items.some((i) => 'command' in i && i.command === 'test.menu2')).toBe(false)
  })

  it('items are sorted by group then order', () => {
    const d1 = MenuRegistry.addMenuItem(MenuId.TitleBar, {
      command: 'z-cmd',
      group: 'b',
      order: 2,
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.TitleBar, {
      command: 'a-cmd',
      group: 'a',
      order: 1,
    })
    const d3 = MenuRegistry.addMenuItem(MenuId.TitleBar, {
      command: 'b-cmd',
      group: 'b',
      order: 1,
    })

    const items = MenuRegistry.getMenuItems(MenuId.TitleBar)
      .filter((i): i is IMenuItem => 'command' in i)
      .filter((i) => ['a-cmd', 'b-cmd', 'z-cmd'].includes(i.command))

    expect(items.map((i) => i.command)).toEqual(['a-cmd', 'b-cmd', 'z-cmd'])

    d1.dispose()
    d2.dispose()
    d3.dispose()
  })

  it('fires onDidChangeMenu when item is added', () => {
    const spy = vi.fn()
    const sub = MenuRegistry.onDidChangeMenu(spy)
    const d = MenuRegistry.addMenuItem(MenuId.StatusBar, { command: 'x' })
    expect(spy).toHaveBeenCalled()
    d.dispose()
    sub.dispose()
  })

  it('addSubmenuItem inserts a submenu entry alongside command items', () => {
    const d1 = MenuRegistry.addMenuItem(MenuId.MenubarFileMenu, {
      command: 'sub.test.cmd',
      group: '1_a',
    })
    const d2 = MenuRegistry.addSubmenuItem(MenuId.MenubarFileMenu, {
      submenu: MenuId.MenubarFileOpenRecentMenu,
      title: 'Open Recent',
      group: '1_a',
      order: 5,
    })
    const items = MenuRegistry.getMenuItems(MenuId.MenubarFileMenu)
    const subs = items.filter((i): i is { submenu: MenuId; title: string } => 'submenu' in i)
    expect(subs.some((s) => s.submenu === MenuId.MenubarFileOpenRecentMenu)).toBe(true)
    expect(subs.find((s) => s.submenu === MenuId.MenubarFileOpenRecentMenu)?.title).toBe(
      'Open Recent',
    )
    d1.dispose()
    d2.dispose()
  })

  it('addSubmenuItem entries can be disposed independently', () => {
    const d = MenuRegistry.addSubmenuItem(MenuId.MenubarViewMenu, {
      submenu: MenuId.MenubarFileOpenRecentMenu,
      title: 'Disposable Sub',
    })
    expect(
      MenuRegistry.getMenuItems(MenuId.MenubarViewMenu).some(
        (i) => 'submenu' in i && i.title === 'Disposable Sub',
      ),
    ).toBe(true)
    d.dispose()
    expect(
      MenuRegistry.getMenuItems(MenuId.MenubarViewMenu).some(
        (i) => 'submenu' in i && i.title === 'Disposable Sub',
      ),
    ).toBe(false)
  })

  it('addSubmenuItem fires onDidChangeMenu', () => {
    const spy = vi.fn()
    const sub = MenuRegistry.onDidChangeMenu(spy)
    const d = MenuRegistry.addSubmenuItem(MenuId.MenubarHelpMenu, {
      submenu: MenuId.MenubarFileOpenRecentMenu,
      title: 'X',
    })
    expect(spy).toHaveBeenCalled()
    d.dispose()
    sub.dispose()
  })

  it('warns on an exact duplicate (same command, group and order)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: 'menu.dup',
      group: 'g',
      order: 1,
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: 'menu.dup',
      group: 'g',
      order: 1,
    })
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]?.[0]).toContain('menu.dup')
    d1.dispose()
    d2.dispose()
    warn.mockRestore()
  })

  it('same command in different group/order is not a duplicate', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = MenuRegistry.addMenuItem(MenuId.EditorTabContext, {
      command: 'menu.multi',
      group: 'a',
      order: 1,
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.EditorTabContext, {
      command: 'menu.multi',
      group: 'b',
      order: 2,
    })
    expect(warn).not.toHaveBeenCalled()
    d1.dispose()
    d2.dispose()
    warn.mockRestore()
  })

  it('same command/group/order with mutually exclusive when-clauses is not a duplicate', () => {
    // The Lock/Unlock Editor Group pattern: one slot, two entries gated on
    // opposite context keys.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = MenuRegistry.addMenuItem(MenuId.EditorTitle, {
      command: 'menu.lockedPair',
      group: '9_lock',
      order: 10,
      when: '!activeEditorGroupLocked',
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.EditorTitle, {
      command: 'menu.lockedPair',
      group: '9_lock',
      order: 10,
      when: 'activeEditorGroupLocked',
    })
    expect(warn).not.toHaveBeenCalled()
    d1.dispose()
    d2.dispose()
    warn.mockRestore()
  })

  it('same command/group/order with the same when-clause is a duplicate', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const d1 = MenuRegistry.addMenuItem(MenuId.EditorTitle, {
      command: 'menu.sameWhen',
      group: 'g',
      order: 1,
      when: 'hasActiveEditor',
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.EditorTitle, {
      command: 'menu.sameWhen',
      group: 'g',
      order: 1,
      when: 'hasActiveEditor',
    })
    expect(warn).toHaveBeenCalledOnce()
    d1.dispose()
    d2.dispose()
    warn.mockRestore()
  })
})

describe('KeybindingsRegistry', () => {
  it('registers and resolves a keybinding', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+k',
      command: 'test.keybind1',
    })
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+k')).toBe('test.keybind1')
    d.dispose()
  })

  it('normalizes key format', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      key: 'SHIFT+CTRL+P',
      command: 'test.keybind2',
    })
    // Normalized: ctrl+shift+p
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+shift+p')).toBe('test.keybind2')
    d.dispose()
  })

  it('unregistering removes the binding', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      key: 'f5',
      command: 'test.keybind3',
    })
    d.dispose()
    expect(KeybindingsRegistry.resolveKeybinding('f5')).toBeUndefined()
  })

  it('newer registration takes priority', () => {
    const d1 = KeybindingsRegistry.registerKeybinding({ key: 'f6', command: 'first' })
    const d2 = KeybindingsRegistry.registerKeybinding({ key: 'f6', command: 'second' })
    expect(KeybindingsRegistry.resolveKeybinding('f6')).toBe('second')
    d2.dispose()
    d1.dispose()
  })
})

describe('ContextKeyService', () => {
  it('sets and gets a key', () => {
    const svc = new ContextKeyService()
    svc.set('myKey', 'hello')
    expect(svc.get('myKey')).toBe('hello')
    svc.dispose()
  })

  it('evaluate: bare key truthy check', () => {
    const svc = new ContextKeyService()
    svc.set('isReady', true)
    expect(svc.evaluate('isReady')).toBe(true)
    svc.set('isReady', false)
    expect(svc.evaluate('isReady')).toBe(false)
    svc.dispose()
  })

  it('evaluate: equality check', () => {
    const svc = new ContextKeyService()
    svc.set('lang', 'json')
    expect(svc.evaluate("lang == 'json'")).toBe(true)
    expect(svc.evaluate("lang == 'lua'")).toBe(false)
    svc.dispose()
  })

  it('evaluate: inequality check', () => {
    const svc = new ContextKeyService()
    svc.set('lang', 'json')
    expect(svc.evaluate("lang != 'lua'")).toBe(true)
    svc.dispose()
  })

  it('evaluate: negation', () => {
    const svc = new ContextKeyService()
    svc.set('focused', false)
    expect(svc.evaluate('!focused')).toBe(true)
    svc.dispose()
  })

  it('remove() deletes a key', () => {
    const svc = new ContextKeyService()
    svc.set('x', 1)
    svc.remove('x')
    expect(svc.get('x')).toBeUndefined()
    svc.dispose()
  })

  it('createScoped() inherits parent keys', () => {
    const parent = new ContextKeyService()
    parent.set('parentKey', 'yes')
    const scoped = parent.createScoped()
    expect(scoped.get('parentKey')).toBe('yes')
    scoped.dispose()
    parent.dispose()
  })

  it('createScoped() overrides parent keys', () => {
    const parent = new ContextKeyService()
    parent.set('color', 'red')
    const scoped = parent.createScoped({ color: 'blue' })
    expect(scoped.get('color')).toBe('blue')
    scoped.dispose()
    parent.dispose()
  })

  it('fires onDidChangeContext when value changes', () => {
    const svc = new ContextKeyService()
    const spy = vi.fn()
    svc.onDidChangeContext(spy)
    svc.set('x', 42)
    expect(spy).toHaveBeenCalledOnce()
    svc.dispose()
  })
})

describe('MenuRegistry — when filtering', () => {
  it('filters items whose when-clause evaluates to false', () => {
    const svc = new ContextKeyService()
    svc.set('isVisible', true)
    const d1 = MenuRegistry.addMenuItem(MenuId.MenubarViewMenu, {
      command: 'when.test.visible',
      when: 'isVisible',
    })
    const d2 = MenuRegistry.addMenuItem(MenuId.MenubarViewMenu, {
      command: 'when.test.hidden',
      when: '!isVisible',
    })

    const items = MenuRegistry.getMenuItems(MenuId.MenubarViewMenu, svc)
      .filter((i): i is IMenuItem => 'command' in i)
      .map((i) => i.command)
    expect(items).toContain('when.test.visible')
    expect(items).not.toContain('when.test.hidden')

    d1.dispose()
    d2.dispose()
    svc.dispose()
  })

  it('without contextKeyService returns all items (backward compat)', () => {
    const d1 = MenuRegistry.addMenuItem(MenuId.MenubarFileMenu, {
      command: 'when.compat.a',
      when: 'never',
    })
    const items = MenuRegistry.getMenuItems(MenuId.MenubarFileMenu)
      .filter((i): i is IMenuItem => 'command' in i)
      .map((i) => i.command)
    expect(items).toContain('when.compat.a')
    d1.dispose()
  })
})

describe('KeybindingsRegistry — when filtering', () => {
  it('resolveKeybinding picks the binding whose when matches', () => {
    const svc = new ContextKeyService()
    svc.set('mode', 'edit')
    const d1 = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+w',
      command: 'cmd.edit',
      when: "mode == 'edit'",
    })
    const d2 = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+w',
      command: 'cmd.view',
      when: "mode == 'view'",
    })
    // newer-first iteration: cmd.view registered last, but its when fails →
    // falls back to cmd.edit.
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+w', svc)).toBe('cmd.edit')
    svc.set('mode', 'view')
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+w', svc)).toBe('cmd.view')
    d2.dispose()
    d1.dispose()
    svc.dispose()
  })

  it('without contextKeyService preserves legacy behaviour', () => {
    const d1 = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+y',
      command: 'cmd.legacy',
      when: 'something',
    })
    // No service → when-clause ignored, binding resolves.
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+y')).toBe('cmd.legacy')
    d1.dispose()
  })
})

describe('KeybindingsRegistry — chord bindings', () => {
  it('registers a chord and reports enter-chord on first stroke', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.openKeybindings',
    })
    const r = KeybindingsRegistry.resolveKeystroke('ctrl+k')
    expect(r.kind).toBe('enter-chord')
    if (r.kind === 'enter-chord') expect(r.pending).toEqual(['ctrl+k'])
    d.dispose()
  })

  it('matches the second stroke when pending is supplied', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.openKeybindings',
    })
    const r = KeybindingsRegistry.resolveKeystroke('ctrl+s', undefined, ['ctrl+k'])
    expect(r).toMatchObject({ kind: 'execute', command: 'chord.openKeybindings' })
    d.dispose()
  })

  it('second stroke mismatch yields no-match (no fallback)', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.openKeybindings',
    })
    const r = KeybindingsRegistry.resolveKeystroke('ctrl+x', undefined, ['ctrl+k'])
    expect(r.kind).toBe('no-match')
    d.dispose()
  })

  it('chord-first: chord prefix shadows a single-stroke on the same first key', () => {
    // VSCode behaviour: if a chord starts with the pressed key, always enter
    // chord mode — even when a single-stroke binding shares that key.
    const d1 = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.cmd',
    })
    const d2 = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+k',
      command: 'single.cmd',
    })
    // Pressing ctrl+k should enter chord mode, not execute single.cmd.
    const r = KeybindingsRegistry.resolveKeystroke('ctrl+k')
    expect(r.kind).toBe('enter-chord')
    // Second stroke completes the chord.
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+s', undefined, ['ctrl+k'])).toMatchObject({
      kind: 'execute',
      command: 'chord.cmd',
    })
    // After removing the chord, the single-stroke is reachable again.
    d1.dispose()
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k')).toMatchObject({
      kind: 'execute',
      command: 'single.cmd',
    })
    d2.dispose()
  })

  it('single-stroke fires when chord when-clause is not satisfied', () => {
    // If the chord's when-clause is false, its first key no longer blocks
    // the single-stroke binding.
    const svc = new ContextKeyService()
    svc.set('chord.active', false)
    const d1 = KeybindingsRegistry.registerKeybinding({
      key: 'ctrl+k',
      command: 'single.cmd',
    })
    const d2 = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.cmd',
      when: 'chord.active',
    })
    // when-clause false → chord not reachable → single-stroke fires
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k', svc)).toMatchObject({
      kind: 'execute',
      command: 'single.cmd',
    })
    // when-clause true → chord shadows single-stroke
    svc.set('chord.active', true)
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k', svc).kind).toBe('enter-chord')
    d2.dispose()
    d1.dispose()
    svc.dispose()
  })

  it('single-stroke fires when no chord exists for that key', () => {
    const d = KeybindingsRegistry.registerKeybinding({ key: 'ctrl+k', command: 'single.only' })
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k')).toMatchObject({
      kind: 'execute',
      command: 'single.only',
    })
    d.dispose()
  })

  it('legacy resolveKeybinding ignores chord items', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+m'],
      command: 'chord.only',
    })
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+k')).toBeUndefined()
    d.dispose()
  })

  it('when-clause filters chord candidates', () => {
    const svc = new ContextKeyService()
    svc.set('chord.allowed', false)
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+t'],
      command: 'chord.guarded',
      when: 'chord.allowed',
    })
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k', svc).kind).toBe('no-match')
    svc.set('chord.allowed', true)
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k', svc).kind).toBe('enter-chord')
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+t', svc, ['ctrl+k'])).toMatchObject({
      kind: 'execute',
      command: 'chord.guarded',
    })
    d.dispose()
    svc.dispose()
  })

  it('chord lookup normalizes case and modifier order', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['Ctrl+K', 'SHIFT+CTRL+P'],
      command: 'chord.norm',
    })
    const r1 = KeybindingsRegistry.resolveKeystroke('ctrl+k')
    expect(r1.kind).toBe('enter-chord')
    expect(
      KeybindingsRegistry.resolveKeystroke('ctrl+shift+p', undefined, ['ctrl+k']),
    ).toMatchObject({
      kind: 'execute',
      command: 'chord.norm',
    })
    d.dispose()
  })

  it('dispose removes chord; later strokes no-match', () => {
    const d = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+q'],
      command: 'chord.gone',
    })
    d.dispose()
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+k').kind).toBe('no-match')
  })

  it('two chords sharing a first key both addressable', () => {
    const d1 = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+s'],
      command: 'chord.s',
    })
    const d2 = KeybindingsRegistry.registerKeybinding({
      chords: ['ctrl+k', 'ctrl+o'],
      command: 'chord.o',
    })
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+s', undefined, ['ctrl+k'])).toMatchObject({
      kind: 'execute',
      command: 'chord.s',
    })
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+o', undefined, ['ctrl+k'])).toMatchObject({
      kind: 'execute',
      command: 'chord.o',
    })
    d2.dispose()
    d1.dispose()
  })

  it('no pending and unknown first key returns no-match', () => {
    expect(KeybindingsRegistry.resolveKeystroke('ctrl+unused').kind).toBe('no-match')
  })
})
