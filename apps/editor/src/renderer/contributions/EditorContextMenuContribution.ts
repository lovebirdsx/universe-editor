/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Populates the editor right-click menu (MenuId.EditorContext) with the core
 *  built-in items — command palette, the two add-selection-to-agent-chat
 *  entries (existing chat / new chat), the sort-selected-lines pair, and the
 *  Monaco clipboard actions (cut/copy/paste). Cut/paste and sort are hidden when
 *  the editor is read-only; the agent actions and sort only show with a non-empty
 *  selection. Extensions contribute further items to the same menu via
 *  `contributes.menus['editor/context']`.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  type IWorkbenchContribution,
  localize,
  MenuId,
  MenuRegistry,
} from '@universe-editor/platform'
import {
  AddSelectionToExistingAgentChatAction,
  AddSelectionToNewAgentChatAction,
} from '../actions/agentContextActions.js'
import { NAVIGATION_COMMANDS } from '../actions/gotoLocationActions.js'
import { ShowCommandsAction } from '../actions/layoutActions.js'

const NAVIGATION_ICONS = new Map<string, string>([
  ['editor.action.revealDefinition', 'go-to-definition'],
  ['editor.action.revealDefinitionAside', 'open-preview-side'],
  ['editor.action.revealDefinitionInNewWindow', 'open-preview'],
  ['editor.action.peekDefinition', 'open-preview'],
  ['editor.action.revealDeclaration', 'symbol-interface'],
  ['editor.action.peekDeclaration', 'open-preview'],
  ['editor.action.goToTypeDefinition', 'type-hierarchy'],
  ['editor.action.peekTypeDefinition', 'open-preview'],
  ['editor.action.goToImplementation', 'symbol-method'],
  ['editor.action.peekImplementation', 'open-preview'],
  ['editor.action.goToReferences', 'references'],
  ['editor.action.referenceSearch.trigger', 'open-preview'],
])

const NAVIGATION_BLOCKED_SCHEMES =
  "resourceScheme != 'text-snapshot' && resourceScheme != 'schema-viewer'"

export class EditorContextMenuContribution extends Disposable implements IWorkbenchContribution {
  constructor() {
    super()

    NAVIGATION_COMMANDS.forEach((def, index) => {
      this._register(
        MenuRegistry.addMenuItem(MenuId.EditorContext, {
          command: def.id,
          icon: NAVIGATION_ICONS.get(def.id) ?? 'go-to-definition',
          title: def.title.value,
          when: `${def.provider} && ${NAVIGATION_BLOCKED_SCHEMES}`,
          group: '0_navigation',
          order: index + 1,
        }),
      )
    })

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: ShowCommandsAction.ID,
        icon: 'list-view',
        title: localize('action.showAllCommands.title', 'Show All Commands'),
        group: 'navigation',
        order: 1,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: AddSelectionToExistingAgentChatAction.ID,
        icon: 'sparkle',
        title: localize(
          'action.agent.addSelectionToExistingChat',
          'Add Selection to Existing Agent Chat',
        ),
        when: 'editorHasSelection',
        group: '1_agent',
        order: 1,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: AddSelectionToNewAgentChatAction.ID,
        icon: 'add',
        title: localize('action.agent.addSelectionToNewChat', 'Add Selection to New Agent Chat'),
        when: 'editorHasSelection',
        group: '1_agent',
        order: 2,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.sortLinesAscending',
        icon: 'arrow-up',
        title: localize('action.sortLinesAscending.title', 'Sort Selected Lines: Ascending'),
        // Both keys are seeded into the scoped context by EditorContextMenu from
        // the *clicked* editor; the mirrored actions no-op on a read-only model.
        when: 'editorHasSelection && !editorReadonly',
        group: '2_sort',
        order: 1,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.sortLinesDescending',
        icon: 'arrow-down',
        title: localize('action.sortLinesDescending.title', 'Sort Selected Lines: Descending'),
        when: 'editorHasSelection && !editorReadonly',
        group: '2_sort',
        order: 2,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.rename',
        icon: 'edit',
        title: localize('action.renameSymbol.title', 'Rename Symbol'),
        when: '!editorReadonly && editorHasRenameProvider',
        group: '3_modification',
        order: 1,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.formatDocument',
        icon: 'wand',
        title: localize('action.formatDocument.title', 'Format Document'),
        when: '!editorReadonly && editorHasDocumentFormattingProvider',
        group: '3_modification',
        order: 2,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.formatSelection',
        icon: 'wand',
        title: localize('action.formatSelection.title', 'Format Selection'),
        when: '!editorReadonly && editorHasSelection && editorHasDocumentSelectionFormattingProvider',
        group: '3_modification',
        order: 3,
      }),
    )

    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.clipboardCutAction',
        icon: 'cut',
        title: localize('action.cut.title', 'Cut'),
        when: '!editorReadonly',
        group: '9_cutcopypaste',
        order: 1,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.clipboardCopyAction',
        icon: 'copy',
        title: localize('action.copy.title', 'Copy'),
        group: '9_cutcopypaste',
        order: 2,
      }),
    )
    this._register(
      MenuRegistry.addMenuItem(MenuId.EditorContext, {
        command: 'editor.action.clipboardPasteAction',
        icon: 'paste',
        title: localize('action.paste.title', 'Paste'),
        when: '!editorReadonly',
        group: '9_cutcopypaste',
        order: 3,
      }),
    )
  }
}
