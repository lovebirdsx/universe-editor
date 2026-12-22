/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Project Action2 wrappers for Monaco's symbol-navigation commands (Go to /
 *  Peek Definition, Type Definition, Implementations, References).
 *
 *  Monaco registers these via `registerAction2` into its *internal* platform
 *  registries (not the EditorExtensionsRegistry that `editor.getAction()` reads
 *  from), so they never surface in our command palette or Keyboard Shortcuts
 *  editor on their own. We mirror them as real project commands here — same
 *  pattern as the Find wrappers in searchActions.ts.
 *
 *  Dispatch goes through `editor.trigger()` (the unified entry that falls back
 *  to Monaco's commandService for action2 ids; `editor.getAction()` returns
 *  null for them). We `focus()` first because the underlying action2 resolves
 *  its target via `getFocusedCodeEditor() || getActiveCodeEditor()`, and the
 *  command palette has taken focus away from the editor by run time.
 *--------------------------------------------------------------------------------------------*/

import {
  Action2,
  IEditorGroupsService,
  IProgressService,
  MenuId,
  ProgressLocation,
  localize,
  localize2,
  type IAction2Options,
  type ILocalizedString,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { FileEditorRegistry } from '../services/editor/FileEditorRegistry.js'
import { DiffEditorInput } from '../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../services/editor/DiffEditorRegistry.js'
import { ILanguageFeaturesService } from '../services/languageFeatures/LanguageFeaturesService.js'
import { MonacoLoader } from '../workbench/editor/monaco/MonacoLoader.js'
import {
  getMountedEditorGroupId,
  getPaneContext,
} from '../workbench/editor/monaco/editorKeybindingContext.js'
import {
  isEditorActionTarget,
  isLiveEditorActionTarget,
  type EditorActionTarget,
  type EditorActionTargetGroup,
} from '../workbench/editor/monaco/editorActionTarget.js'

export type SymbolNavigationContext = EditorActionTarget

export interface NavCommandDef {
  /** Monaco/VSCode command id, reused verbatim as our Action2 id. */
  readonly id: string
  readonly provider: string
  readonly title: ILocalizedString
  /**
   * Project default keybinding, mirroring Monaco's. A 2-element tuple expresses a
   * chord (e.g. Ctrl+K F12). Omitted when Monaco has no default key.
   */
  readonly keybinding?: string | readonly [string, string]
}

// Command ids / default keys mirror VSCode's goToCommands.js verbatim. Definition,
// Declaration, Type Definition, Implementation and References each get a Go-to +
// Peek pair; Definition additionally has "Open to the Side" (Ctrl+K F12).
export const NAVIGATION_COMMANDS: readonly NavCommandDef[] = [
  {
    id: 'editor.action.revealDefinition',
    provider: 'editorHasDefinitionProvider',
    title: localize2('action.revealDefinition.title', 'Go to Definition'),
    keybinding: 'f12',
  },
  {
    id: 'editor.action.revealDefinitionAside',
    provider: 'editorHasDefinitionProvider',
    title: localize2('action.revealDefinitionAside.title', 'Open Definition to the Side'),
    keybinding: ['ctrl+k', 'f12'],
  },
  {
    id: 'editor.action.revealDefinitionInNewWindow',
    provider: 'editorHasDefinitionProvider',
    title: localize2(
      'action.revealDefinitionInNewWindow.title',
      'Open Definition in Auxiliary Window',
    ),
  },
  {
    id: 'editor.action.peekDefinition',
    provider: 'editorHasDefinitionProvider',
    title: localize2('action.peekDefinition.title', 'Peek Definition'),
    keybinding: 'alt+f12',
  },
  {
    id: 'editor.action.revealDeclaration',
    provider: 'editorHasDeclarationProvider',
    title: localize2('action.revealDeclaration.title', 'Go to Declaration'),
  },
  {
    id: 'editor.action.peekDeclaration',
    provider: 'editorHasDeclarationProvider',
    title: localize2('action.peekDeclaration.title', 'Peek Declaration'),
  },
  {
    id: 'editor.action.goToTypeDefinition',
    provider: 'editorHasTypeDefinitionProvider',
    title: localize2('action.goToTypeDefinition.title', 'Go to Type Definition'),
  },
  {
    id: 'editor.action.peekTypeDefinition',
    provider: 'editorHasTypeDefinitionProvider',
    title: localize2('action.peekTypeDefinition.title', 'Peek Type Definition'),
  },
  {
    id: 'editor.action.goToImplementation',
    provider: 'editorHasImplementationProvider',
    title: localize2('action.goToImplementation.title', 'Go to Implementations'),
    keybinding: 'ctrl+f12',
  },
  {
    id: 'editor.action.peekImplementation',
    provider: 'editorHasImplementationProvider',
    title: localize2('action.peekImplementation.title', 'Peek Implementations'),
    keybinding: 'ctrl+shift+f12',
  },
  {
    id: 'editor.action.goToReferences',
    provider: 'editorHasReferenceProvider',
    title: localize2('action.goToReferences.title', 'Go to References'),
    keybinding: 'shift+f12',
  },
  {
    id: 'editor.action.referenceSearch.trigger',
    provider: 'editorHasReferenceProvider',
    title: localize2('action.peekReferences.title', 'Peek References'),
  },
]

/** In-flight "starting" progress, so concurrent navigation commands share one
 *  spinner instead of stacking a duplicate per F12 press. */
let navStartingProgress: Promise<void> | undefined

export function isSymbolNavigationAction(id: string): boolean {
  return NAVIGATION_COMMANDS.some((command) => command.id === id)
}

function runMonacoNavAction(
  accessor: ServicesAccessor,
  def: NavCommandDef,
  source?: unknown,
): void {
  const groups = accessor.get(IEditorGroupsService)
  const explicit =
    source && typeof source === 'object' && 'input' in source
      ? (source as Partial<SymbolNavigationContext>)
      : undefined
  const focused = !explicit ? MonacoLoader.getFocusedCodeEditor() : undefined
  const groupId = explicit?.groupId ?? (focused && getMountedEditorGroupId(focused))
  const group =
    groupId === undefined || groupId === groups.activeGroup.id
      ? groups.activeGroup
      : groups.getGroup(groupId)
  if (!group) return
  const active = group.activeEditor
  const resolveEditor = () =>
    active instanceof DiffEditorInput
      ? DiffEditorRegistry.getSymbolNavigationEditor(active, group.id)
      : active
        ? FileEditorRegistry.get(active, group.id)
        : undefined
  const editor = resolveEditor()
  if (!editor) return
  if (explicit) {
    if (
      !isEditorActionTarget(explicit) ||
      !isLiveEditorActionTarget(explicit, group as EditorActionTargetGroup, () => editor)
    )
      return
  } else {
    if (focused && (focused !== editor || !focused.hasTextFocus())) return
    if (!focused && editor.hasWidgetFocus?.() && !editor.hasTextFocus()) return
  }

  const languageFeatures = accessor.get(ILanguageFeaturesService)
  const progress = accessor.get(IProgressService)
  const context = getPaneContext(editor)
  if (context && !context.getContextKeyValue(def.provider)) return
  editor.focus()
  editor.trigger('universe', def.id, {})

  // A registered proxy provider waits for its language server's initialize handshake.
  // Only show the progress indicator while a server is actually starting.
  if (!languageFeatures.hasStartingLanguageServer()) return
  if (navStartingProgress !== undefined) return

  const clear = (): void => {
    navStartingProgress = undefined
  }
  navStartingProgress = progress
    .withProgress(
      {
        location: ProgressLocation.Window,
        title: localize('lsp.starting', 'Starting language service…'),
        delay: 500,
      },
      () => languageFeatures.whenLanguageServersSettled(),
    )
    .then(clear, clear)
}

function createNavAction(def: NavCommandDef): new () => Action2 {
  const available = `(activeEditorTypeId == 'file' || activeEditorTypeId == 'untitled' || diffEditorHasSymbolNavigation) && ${def.provider}`
  const options: IAction2Options = {
    id: def.id,
    title: def.title,
    category: localize2('command.category.go', 'Go'),
    precondition: 'hasActiveEditor',
    menu: { id: MenuId.CommandPalette, when: available },
    ...(def.keybinding !== undefined
      ? {
          keybinding: {
            primary: def.keybinding,
            when: `(editorTextFocus && ${available}) || (diffEditorTextFocus && !diffEditorHasSymbolNavigation)`,
          },
        }
      : {}),
  }
  return class extends Action2 {
    constructor() {
      super(options)
    }
    override run(accessor: ServicesAccessor, source?: unknown): void {
      runMonacoNavAction(accessor, def, source)
    }
  }
}

/** Action2 ctors for every navigation command, ready for `registerAction2`. */
export const gotoLocationActions: readonly (new () => Action2)[] =
  NAVIGATION_COMMANDS.map(createNavAction)
