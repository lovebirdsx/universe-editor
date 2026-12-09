import { describe, expect, it, vi } from 'vitest'
import { Separator, SubmenuAction, toAction } from 'monaco-editor/esm/vs/base/common/actions.js'
import { IMenuService, MenuId } from 'monaco-editor/esm/vs/platform/actions/common/actions.js'
import { IContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/common/contextkey.js'
import { IKeybindingService } from 'monaco-editor/esm/vs/platform/keybinding/common/keybinding.js'
import { IContextMenuService } from 'monaco-editor/esm/vs/platform/contextview/browser/contextView.js'
import { ContextKeyService, KeybindingsRegistry } from '@universe-editor/platform'
import type { SymbolNavigationContext } from '../../../../actions/gotoLocationActions.js'
import { adaptDiffMenuActions, showDiffSymbolContextMenu } from '../diffSymbolContextMenu.js'

const definition = 'editor.action.revealDefinition'
const peekDefinition = 'editor.action.peekDefinition'

function menu() {
  const copy = toAction({ id: 'copy', label: 'Copy', run: vi.fn() })
  const nativeDefinition = vi.fn()
  const go = toAction({ id: definition, label: 'Go to Definition', run: nativeDefinition })
  const peek = new SubmenuAction('peek', 'Peek', [
    toAction({ id: peekDefinition, label: 'Peek Definition', run: nativeDefinition }),
  ])
  return { copy, nativeDefinition, actions: [go, peek, new Separator(), copy] }
}

describe('Diff symbol context menu', () => {
  it('runs both top-level and nested navigation through the clicked pane action', async () => {
    const { copy, nativeDefinition, actions } = menu()
    const execute = vi.fn()
    const result = adaptDiffMenuActions(actions, (id) => () => execute(id))
    await result[0]?.run()
    const peek = result[1]
    expect(peek).toBeInstanceOf(SubmenuAction)
    if (peek instanceof SubmenuAction) await peek.actions[0]?.run()
    expect(execute.mock.calls).toEqual([[definition], [peekDefinition]])
    expect(nativeDefinition).not.toHaveBeenCalled()
    expect(result.at(-1)).toBe(copy)
  })

  it('removes navigation, empty submenus and their separator on snapshot panes', () => {
    const { copy, actions } = menu()
    expect(adaptDiffMenuActions(actions, undefined)).toEqual([copy])
  })

  it('keeps the menu source and the active binding after focus moves into the popup', async () => {
    const { copy, actions } = menu()
    const context = new ContextKeyService()
    const binding = KeybindingsRegistry.registerKeybinding({
      command: definition,
      key: 'ctrl+alt+g',
      when: 'editorTextFocus',
    })
    try {
      context.set('editorTextFocus', true)
      const scoped = {}
      const getMenuActions = vi.fn(() => [['navigation', actions]])
      const label = { getLabel: () => 'Ctrl+C' }
      const showContextMenu = vi.fn()
      const root = {}
      const ownerDocument = { getElementById: () => root }
      const services = new Map<unknown, unknown>([
        [IMenuService, { getMenuActions }],
        [IKeybindingService, { lookupKeybinding: () => label }],
        [IContextKeyService, scoped],
        [IContextMenuService, { showContextMenu }],
      ])
      const target = {
        groupId: 4,
        input: {},
        model: { uri: 'file:///ws/test.ts' },
        editor: {
          getDomNode: () => ({ ownerDocument }),
          invokeWithinContext: (fn: (accessor: unknown) => void) => fn(services),
        },
      } as unknown as SymbolNavigationContext
      const executeCommand = vi.fn()
      showDiffSymbolContextMenu(
        target,
        true,
        { x: 13, y: 20 },
        false,
        { executeCommand } as never,
        context,
      )
      expect(getMenuActions).toHaveBeenCalledWith(MenuId.EditorContext, scoped, {
        arg: target.model.uri,
      })
      context.set('editorTextFocus', false)
      const popup = showContextMenu.mock.calls[0]?.[0]
      expect(popup.domForShadowRoot).toBe(root)
      const go = popup.getActions()[0]
      expect(popup.getKeyBinding(go).getLabel()).toBe('Ctrl+Alt+G')
      expect(popup.getKeyBinding(copy)).toBe(label)
      await go.run()
      expect(executeCommand).toHaveBeenCalledWith(definition, target)
    } finally {
      binding.dispose()
      context.dispose()
    }
  })
})
