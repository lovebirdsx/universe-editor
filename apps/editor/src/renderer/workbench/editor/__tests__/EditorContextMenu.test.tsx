/*---------------------------------------------------------------------------------------------
 *  Tests for EditorContextMenu — seeds a scoped ContextKeyService from the
 *  clicked editor and passes the document URI as the first command arg.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  ContextKeyService,
  KeybindingsRegistry,
  MenuId,
  MenuRegistry,
  URI,
  type EditorInput,
  type ICommandService,
} from '@universe-editor/platform'
import { initializeEditorKeybindingContext } from '../monaco/editorKeybindingContext.js'
import { bridgeMonacoActionsForTests } from '../monaco/monacoActionsBridge.js'
import type { monaco } from '../monaco/MonacoLoader.js'
import { EditorContextMenu } from '../EditorContextMenu.js'

class FakeCommandService {
  readonly _serviceBrand = undefined
  readonly calls: Array<{ id: string; args: unknown[] }> = []

  async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
    this.calls.push({ id, args })
    return undefined
  }
}

function fakeEditor(
  overrides: {
    selectionEmpty?: boolean
    selectionsEmpty?: readonly boolean[]
    langId?: string
  } = {},
) {
  const selections = (overrides.selectionsEmpty ?? [overrides.selectionEmpty ?? false]).map(
    (isEmpty) => ({ isEmpty: () => isEmpty }),
  )
  const editor = {
    getSelection: () => selections[0],
    getSelections: () => selections,
    getModel: () => ({ getLanguageId: () => overrides.langId ?? 'plaintext' }),
  }
  return editor as unknown as monaco.editor.IStandaloneCodeEditor
}

afterEach(() => cleanup())

beforeAll(async () => {
  await initializeEditorKeybindingContext()
})

describe('EditorContextMenu', () => {
  it('passes the document URI as the first arg and executes on click', () => {
    const cmdId = 'test.editorContext.action'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'Do It' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: cmdId,
      title: 'Do It',
    })

    try {
      const commandService = new FakeCommandService()
      const resource = URI.file('/ws/src/main.ts')

      render(
        <EditorContextMenu
          x={10}
          y={20}
          resource={resource}
          editor={fakeEditor()}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={new ContextKeyService()}
          onClose={() => {}}
        />,
      )

      fireEvent.click(screen.getByText('Do It'))

      expect(commandService.calls).toHaveLength(1)
      expect(commandService.calls[0]?.id).toBe(cmdId)
      expect(commandService.calls[0]?.args).toHaveLength(1)
      expect((commandService.calls[0]?.args[0] as URI).toString()).toBe(resource.toString())
    } finally {
      menu.dispose()
      cmd.dispose()
    }
  })

  it('seeds editorHasSelection so selection-gated items show only with a selection', () => {
    const cmdId = 'test.editorContext.hasSelection'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'With Sel' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: cmdId,
      title: 'With Sel',
      when: 'editorHasSelection',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const resource = URI.file('/ws/src/main.ts')

      const { unmount } = render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={fakeEditor({ selectionEmpty: true })}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.queryByText('With Sel')).toBeNull()
      unmount()

      render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={fakeEditor({ selectionEmpty: false })}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('With Sel')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      menu.dispose()
      cmd.dispose()
    }
  })

  it('shows selection-gated items when only a secondary selection is non-empty', () => {
    const cmdId = 'test.editorContext.secondarySelection'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'With Sel' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: cmdId,
      title: 'With Sel',
      when: 'editorHasSelection',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={URI.file('/ws/src/main.ts')}
          // Block Visual may leave the primary selection empty on a short row.
          editor={fakeEditor({ selectionsEmpty: [true, false] })}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('With Sel')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      menu.dispose()
      cmd.dispose()
    }
  })

  it('seeds editorReadonly, resourceScheme, resourceExtname and editorLangId', () => {
    const readonlyCmd = 'test.editorContext.readonly'
    const readonly = CommandsRegistry.registerCommand(readonlyCmd, () => {}, {
      description: 'Readonly Only',
    })
    const readonlyMenu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: readonlyCmd,
      title: 'Readonly Only',
      when: 'editorReadonly && resourceScheme == file && resourceExtname == .ts && editorLangId == typescript',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const resource = URI.file('/ws/src/main.ts')

      render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={fakeEditor({ langId: 'typescript' })}
          isReadonly={true}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Readonly Only')).toBeDefined()
    } finally {
      contextKeyService.dispose()
      readonlyMenu.dispose()
      readonly.dispose()
    }
  })

  it('portals into the clicked editor document, not the main document', () => {
    const cmdId = 'test.editorContext.auxDoc'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'Aux Doc' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: cmdId,
      title: 'Aux Doc',
    })
    const auxDoc = document.implementation.createHTMLDocument('aux')

    try {
      const commandService = new FakeCommandService()
      render(
        <EditorContextMenu
          x={10}
          y={20}
          resource={URI.file('/ws/src/main.ts')}
          editor={fakeEditor()}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={new ContextKeyService()}
          targetDocument={auxDoc}
          onClose={() => {}}
        />,
      )
      expect(auxDoc.querySelector('[role="menu"]')).not.toBeNull()
      expect(document.querySelector('[role="menu"]')).toBeNull()
    } finally {
      menu.dispose()
      cmd.dispose()
    }
  })

  it('keyboard opens with the first entry highlighted; the mouse does not', () => {
    const cmdId = 'test.editorContext.autofocus'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'First' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, { command: cmdId, title: 'First' })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const props = {
        x: 0,
        y: 0,
        resource: URI.file('/ws/src/main.ts'),
        editor: fakeEditor(),
        isReadonly: false,
        commandService: commandService as unknown as ICommandService,
        contextKeyService,
        onClose: () => {},
      }
      const active = (): Element | null => document.querySelector('[role="menuitem"][data-active]')

      // A right-click has a pointer to aim; an unsolicited highlight there reads
      // as a pending action.
      const mouse = render(<EditorContextMenu {...props} keyboard={false} />)
      expect(active()).toBeNull()
      mouse.unmount()

      render(<EditorContextMenu {...props} keyboard={true} />)
      expect(active()?.textContent).toBe('First')
    } finally {
      contextKeyService.dispose()
      menu.dispose()
      cmd.dispose()
    }
  })

  it('reads language provider keys from the clicked pane context over the root fallback', () => {
    const cmdId = 'test.editorContext.paneProvider'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'Provider' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: cmdId,
      title: 'Provider Only',
      when: 'editorHasRenameProvider',
    })
    const contextKeyService = new ContextKeyService()
    contextKeyService.set('editorHasRenameProvider', false)
    const makeEditor = (paneValue: boolean | undefined) =>
      ({
        getSelection: () => ({ isEmpty: () => false }),
        getSelections: () => [{ isEmpty: () => false }],
        getModel: () => ({ getLanguageId: () => 'typescript' }),
        invokeWithinContext: (fn: (accessor: { get(id: unknown): unknown }) => unknown) =>
          fn({
            get: () => ({
              getContextKeyValue: (key: string) =>
                key === 'editorHasRenameProvider' ? paneValue : undefined,
              getContext: () => ({ getValue: () => false }),
              onDidChangeContext: () => ({ dispose: () => {} }),
            }),
          }),
      }) as unknown as monaco.editor.IStandaloneCodeEditor

    try {
      const commandService = new FakeCommandService()
      const renderWith = (editor: monaco.editor.IStandaloneCodeEditor) =>
        render(
          <EditorContextMenu
            x={0}
            y={0}
            resource={URI.file('/ws/src/main.ts')}
            editor={editor}
            isReadonly={false}
            keyboard={false}
            commandService={commandService as unknown as ICommandService}
            contextKeyService={contextKeyService}
            onClose={() => {}}
          />,
        )

      const enabled = renderWith(makeEditor(true))
      expect(screen.getByText('Provider Only')).toBeDefined()
      enabled.unmount()
      // Pane context wins even when the root context says true.
      contextKeyService.set('editorHasRenameProvider', true)
      const disabledByPane = renderWith(makeEditor(false))
      expect(screen.queryByText('Provider Only')).toBeNull()
      disabledByPane.unmount()
      // An explicit pane context treats an unset key as no provider.
      const paneUnset = renderWith(makeEditor(undefined))
      expect(screen.queryByText('Provider Only')).toBeNull()
      paneUnset.unmount()
      // Without any pane context the root key is the fallback.
      const rootFallback = renderWith(fakeEditor({ langId: 'typescript' }))
      expect(screen.getByText('Provider Only')).toBeDefined()
      rootFallback.unmount()
      contextKeyService.set('editorHasRenameProvider', false)
      const rootDisabled = renderWith(fakeEditor({ langId: 'typescript' }))
      expect(screen.queryByText('Provider Only')).toBeNull()
      rootDisabled.unmount()
    } finally {
      contextKeyService.dispose()
      menu.dispose()
      cmd.dispose()
    }
  })

  it('routes navigation and mirrored commands to the clicked editor target', () => {
    const mirroredId = 'editor.action.testMirroredMenuCommand'
    const mirrored = bridgeMonacoActionsForTests(
      { getEditorActions: () => [{ id: mirroredId, label: 'Mirrored' }] },
      [],
      'linux',
      [],
    )
    const navId = 'editor.action.revealDefinition'
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: navId,
      title: 'Go to Definition',
    })
    const menuMirrored = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: mirroredId,
      title: 'Mirrored Action',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      const model = {
        getLanguageId: () => 'typescript',
        isDisposed: () => false,
      }
      const editor = {
        getSelection: () => ({ isEmpty: () => false }),
        getSelections: () => [{ isEmpty: () => false }],
        getModel: () => model,
      } as unknown as monaco.editor.IStandaloneCodeEditor
      const input = {} as EditorInput
      const resource = URI.file('/ws/src/main.ts')

      const view = render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={editor}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          input={input}
          groupId={4}
          onClose={() => {}}
        />,
      )
      fireEvent.click(screen.getByText('Go to Definition'))
      const target = commandService.calls.at(-1)?.args[0] as {
        input?: unknown
        groupId?: number
        editor?: unknown
        model?: unknown
      }
      expect(target).toEqual({ input, groupId: 4, editor, model })

      fireEvent.click(screen.getByText('Mirrored Action'))
      expect(commandService.calls.at(-1)?.args[0]).toEqual({
        input,
        groupId: 4,
        editor,
        model,
      })
      view.unmount()
    } finally {
      contextKeyService.dispose()
      menuMirrored.dispose()
      menu.dispose()
      mirrored.dispose()
    }
  })

  it('keeps the resource argument for regular commands and drops navigation commands without a live target', () => {
    const navId = 'editor.action.revealDefinition'
    const plainId = 'test.editorContext.plain'
    const navMenu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: navId,
      title: 'Go to Definition',
    })
    const plainMenu = MenuRegistry.addMenuItem(MenuId.EditorContext, {
      command: plainId,
      title: 'Plain',
    })
    const contextKeyService = new ContextKeyService()

    try {
      const commandService = new FakeCommandService()
      let disposed = false
      const model = {
        getLanguageId: () => 'typescript',
        isDisposed: () => disposed,
      }
      const editor = {
        getSelection: () => ({ isEmpty: () => false }),
        getSelections: () => [{ isEmpty: () => false }],
        getModel: () => model,
      } as unknown as monaco.editor.IStandaloneCodeEditor
      const input = {} as EditorInput
      const resource = URI.file('/ws/src/main.ts')

      const view = render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={editor}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          input={input}
          groupId={4}
          onClose={() => {}}
        />,
      )
      fireEvent.click(screen.getByText('Plain'))
      expect(commandService.calls).toHaveLength(1)
      expect((commandService.calls[0]?.args[0] as URI).toString()).toBe(resource.toString())

      disposed = true
      fireEvent.click(screen.getByText('Go to Definition'))
      expect(commandService.calls).toHaveLength(1)
      view.unmount()

      disposed = false
      render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={resource}
          editor={editor}
          isReadonly={false}
          keyboard={false}
          commandService={commandService as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      fireEvent.click(screen.getByText('Go to Definition'))
      expect(commandService.calls).toHaveLength(1)
    } finally {
      contextKeyService.dispose()
      plainMenu.dispose()
      navMenu.dispose()
    }
  })

  it('renders shortcut hints from the platform keybinding registry', () => {
    const cmdId = 'test.editorContext.hint'
    const cmd = CommandsRegistry.registerCommand(cmdId, () => {}, { description: 'Hinted' })
    const menu = MenuRegistry.addMenuItem(MenuId.EditorContext, { command: cmdId, title: 'Hinted' })
    const binding = KeybindingsRegistry.registerKeybinding({ command: cmdId, key: 'ctrl+alt+h' })
    const contextKeyService = new ContextKeyService()

    try {
      render(
        <EditorContextMenu
          x={0}
          y={0}
          resource={URI.file('/ws/src/main.ts')}
          editor={fakeEditor()}
          isReadonly={false}
          keyboard={false}
          commandService={new FakeCommandService() as unknown as ICommandService}
          contextKeyService={contextKeyService}
          onClose={() => {}}
        />,
      )
      expect(screen.getByText('Ctrl+Alt+H')).toBeDefined()
    } finally {
      binding.dispose()
      contextKeyService.dispose()
      menu.dispose()
      cmd.dispose()
    }
  })
})
