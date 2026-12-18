/*---------------------------------------------------------------------------------------------
 *  Tests for EditorContextMenuContribution — the built-in editor/context menu
 *  items land in MenuRegistry with the right command + when/group/order gating.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import {
  ContextKeyService,
  MenuId,
  MenuRegistry,
  type IDisposable,
} from '@universe-editor/platform'
import {
  AddSelectionToExistingAgentChatAction,
  AddSelectionToNewAgentChatAction,
} from '../../actions/agentContextActions.js'
import { NAVIGATION_COMMANDS } from '../../actions/gotoLocationActions.js'
import { ShowCommandsAction } from '../../actions/layoutActions.js'
import { EditorContextMenuContribution } from '../EditorContextMenuContribution.js'

const disposables: IDisposable[] = []

interface TestMenuItem {
  command: string
  group?: string
  order?: number
  title?: string
  icon?: string
}

function menuItemsFor(overrides: Record<string, unknown>): TestMenuItem[] {
  const ctx = new ContextKeyService().createScoped(overrides)
  disposables.push(ctx)
  return MenuRegistry.getMenuItems(MenuId.EditorContext, ctx).filter(
    (e): e is TestMenuItem => 'command' in e,
  )
}

function menuCommandsFor(overrides: Record<string, unknown>): string[] {
  return menuItemsFor(overrides).map((e) => e.command)
}

afterEach(() => {
  while (disposables.length) disposables.pop()!.dispose()
})

describe('EditorContextMenuContribution', () => {
  it('registers command palette, both agent entries and clipboard items', () => {
    disposables.push(new EditorContextMenuContribution())
    const commands = menuCommandsFor({ editorHasSelection: true })
    expect(commands).toContain(ShowCommandsAction.ID)
    expect(commands).toContain(AddSelectionToExistingAgentChatAction.ID)
    expect(commands).toContain(AddSelectionToNewAgentChatAction.ID)
    expect(commands).toContain('editor.action.clipboardCutAction')
    expect(commands).toContain('editor.action.clipboardCopyAction')
    expect(commands).toContain('editor.action.clipboardPasteAction')
  })

  it('orders the existing-chat entry first, both in the agent group', () => {
    disposables.push(new EditorContextMenuContribution())
    const agent = menuItemsFor({ editorHasSelection: true }).filter((e) =>
      e.command.startsWith('workbench.action.agent.addSelectionTo'),
    )
    expect(agent.map((e) => e.command)).toEqual([
      AddSelectionToExistingAgentChatAction.ID,
      AddSelectionToNewAgentChatAction.ID,
    ])
    expect(agent.map((e) => e.group)).toEqual(['1_agent', '1_agent'])
    expect(agent.map((e) => e.order)).toEqual([1, 2])
  })

  it('hides both agent entries without a selection', () => {
    disposables.push(new EditorContextMenuContribution())
    const commands = menuCommandsFor({ editorHasSelection: false })
    expect(commands).not.toContain(AddSelectionToExistingAgentChatAction.ID)
    expect(commands).not.toContain(AddSelectionToNewAgentChatAction.ID)
  })

  it('hides cut/paste in a read-only editor but keeps copy', () => {
    disposables.push(new EditorContextMenuContribution())
    const commands = menuCommandsFor({ editorReadonly: true })
    expect(commands).not.toContain('editor.action.clipboardCutAction')
    expect(commands).not.toContain('editor.action.clipboardPasteAction')
    expect(commands).toContain('editor.action.clipboardCopyAction')
  })

  it('offers the sort pair with a selection, ascending first', () => {
    disposables.push(new EditorContextMenuContribution())
    const sort = menuItemsFor({ editorHasSelection: true, editorReadonly: false }).filter((e) =>
      e.command.startsWith('editor.action.sortLines'),
    )
    expect(sort.map((e) => e.command)).toEqual([
      'editor.action.sortLinesAscending',
      'editor.action.sortLinesDescending',
    ])
    expect(sort.map((e) => e.group)).toEqual(['2_sort', '2_sort'])
    expect(sort.map((e) => e.order)).toEqual([1, 2])
  })

  it('hides the sort pair without a selection, and in a read-only editor', () => {
    disposables.push(new EditorContextMenuContribution())
    for (const context of [
      { editorHasSelection: false, editorReadonly: false },
      { editorHasSelection: true, editorReadonly: true },
    ]) {
      const commands = menuCommandsFor(context)
      expect(commands).not.toContain('editor.action.sortLinesAscending')
      expect(commands).not.toContain('editor.action.sortLinesDescending')
    }
  })

  it('registers every navigation command with its provider gate, icon and order', () => {
    disposables.push(new EditorContextMenuContribution())
    const items = menuItemsFor({
      editorHasDefinitionProvider: true,
      editorHasDeclarationProvider: true,
      editorHasTypeDefinitionProvider: true,
      editorHasImplementationProvider: true,
      editorHasReferenceProvider: true,
    })
    for (const def of NAVIGATION_COMMANDS) {
      const item = items.find((entry) => entry.command === def.id)
      expect(item, def.id).toBeDefined()
      expect(item?.title).toBe(def.title.value)
      expect(item?.group).toBe('0_navigation')
      expect(item?.order).toBe(NAVIGATION_COMMANDS.findIndex((d) => d.id === def.id) + 1)
      expect(item?.icon).toBeTruthy()
    }
  })

  it('shows navigation items only when their language provider is available', () => {
    disposables.push(new EditorContextMenuContribution())
    expect(menuCommandsFor({})).not.toContain('editor.action.revealDefinition')
    expect(menuCommandsFor({ editorHasDefinitionProvider: true })).toContain(
      'editor.action.revealDefinition',
    )
    expect(menuCommandsFor({ editorHasDefinitionProvider: true })).not.toContain(
      'editor.action.revealDeclaration',
    )
    expect(menuCommandsFor({ editorHasDeclarationProvider: true })).toContain(
      'editor.action.revealDeclaration',
    )
    expect(menuCommandsFor({ editorHasTypeDefinitionProvider: true })).toContain(
      'editor.action.goToTypeDefinition',
    )
    expect(menuCommandsFor({ editorHasImplementationProvider: true })).toContain(
      'editor.action.goToImplementation',
    )
    expect(menuCommandsFor({ editorHasReferenceProvider: true })).toContain(
      'editor.action.goToReferences',
    )
  })

  it('allows navigation in untitled and file buffers but hides it for snapshot and schema schemes', () => {
    disposables.push(new EditorContextMenuContribution())
    for (const resourceScheme of ['file', 'untitled']) {
      expect(
        menuCommandsFor({
          editorHasDefinitionProvider: true,
          editorHasDeclarationProvider: true,
          editorHasTypeDefinitionProvider: true,
          editorHasImplementationProvider: true,
          editorHasReferenceProvider: true,
          resourceScheme,
        }),
      ).toContain('editor.action.revealDefinition')
    }
    for (const resourceScheme of ['text-snapshot', 'schema-viewer']) {
      const commands = menuCommandsFor({
        editorHasDefinitionProvider: true,
        editorHasDeclarationProvider: true,
        editorHasTypeDefinitionProvider: true,
        editorHasImplementationProvider: true,
        editorHasReferenceProvider: true,
        resourceScheme,
      })
      for (const def of NAVIGATION_COMMANDS) {
        expect(commands, resourceScheme).not.toContain(def.id)
      }
    }
  })

  it('registers rename and formatting with provider, readonly and selection gates', () => {
    disposables.push(new EditorContextMenuContribution())
    const items = menuItemsFor({
      editorHasRenameProvider: true,
      editorHasDocumentFormattingProvider: true,
      editorHasDocumentSelectionFormattingProvider: true,
      editorHasSelection: true,
      editorReadonly: false,
    })
    const modification = items.filter((entry) => entry.group === '3_modification')
    expect(modification.map((entry) => entry.command)).toEqual([
      'editor.action.rename',
      'editor.action.formatDocument',
      'editor.action.formatSelection',
    ])
    expect(modification.map((entry) => entry.order)).toEqual([1, 2, 3])
    expect(modification.map((entry) => entry.title)).toEqual([
      'Rename Symbol',
      'Format Document',
      'Format Selection',
    ])

    expect(
      menuCommandsFor({
        editorHasRenameProvider: false,
        editorHasDocumentFormattingProvider: true,
        editorHasDocumentSelectionFormattingProvider: true,
        editorHasSelection: true,
      }),
    ).not.toContain('editor.action.rename')
    expect(
      menuCommandsFor({
        editorHasRenameProvider: true,
        editorHasDocumentFormattingProvider: false,
        editorHasDocumentSelectionFormattingProvider: true,
        editorHasSelection: true,
      }),
    ).not.toContain('editor.action.formatDocument')
    expect(
      menuCommandsFor({
        editorHasRenameProvider: true,
        editorHasDocumentFormattingProvider: true,
        editorHasDocumentSelectionFormattingProvider: false,
        editorHasSelection: true,
      }),
    ).not.toContain('editor.action.formatSelection')
    expect(
      menuCommandsFor({
        editorHasRenameProvider: true,
        editorHasDocumentFormattingProvider: true,
        editorHasDocumentSelectionFormattingProvider: true,
        editorHasSelection: false,
      }),
    ).not.toContain('editor.action.formatSelection')
    for (const command of [
      'editor.action.rename',
      'editor.action.formatDocument',
      'editor.action.formatSelection',
    ]) {
      expect(
        menuCommandsFor({
          editorHasRenameProvider: true,
          editorHasDocumentFormattingProvider: true,
          editorHasDocumentSelectionFormattingProvider: true,
          editorHasSelection: true,
          editorReadonly: true,
        }),
      ).not.toContain(command)
    }
  })
})
