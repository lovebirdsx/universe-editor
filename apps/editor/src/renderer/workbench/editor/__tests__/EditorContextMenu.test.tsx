/*---------------------------------------------------------------------------------------------
 *  Tests for EditorContextMenu — seeds a scoped ContextKeyService from the
 *  clicked editor and passes the document URI as the first command arg.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CommandsRegistry,
  ContextKeyService,
  MenuId,
  MenuRegistry,
  URI,
  type ICommandService,
} from '@universe-editor/platform'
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
})
