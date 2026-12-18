/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  EditorContextMenu — the code editor right-click menu. Thin wrapper around the
 *  workbench-ui ContextMenu; items come from MenuRegistry (EditorContextMenuContribution
 *  registers built-ins at BlockStartup, extensions contribute via `contributes.menus['editor/context']`).
 *
 *  Seeds a scoped ContextKeyService from the *clicked* editor (selection, language,
 *  resource scheme/extname, read-only) so `when`-clauses gate against the editor
 *  under the cursor rather than the globally-active one. The first command arg is
 *  the clicked document URI (VSCode's editor/context contract); it is serialized
 *  to UriComponents across the extension-host RPC and revived on the other side.
 *--------------------------------------------------------------------------------------------*/

import {
  MenuId,
  type EditorInput,
  type ICommandService,
  type IContextKeyService,
  type URI,
} from '@universe-editor/platform'
import { ContextMenu } from '@universe-editor/workbench-ui'
import { isSymbolNavigationAction } from '../../actions/gotoLocationActions.js'
import type { monaco } from './monaco/MonacoLoader.js'
import { basenameOfResource, extensionOfBasename } from '../files/resourceInfo.js'
import { renderMenuIcon } from '../icons/menuIcon.js'
import { resolveShortcut } from '../titlebar/keybindingFormat.js'
import { useContextMenuMemory } from '../contextMenu/useContextMenuMemory.js'
import { useScopedContextKey } from '../useScopedContextKey.js'
import { getPaneContext, symbolProviderKeys } from './monaco/editorKeybindingContext.js'
import type { EditorActionTarget } from './monaco/editorActionTarget.js'
import { isMirroredMonacoCommand } from './monaco/monacoActionsBridge.js'

interface Props {
  readonly x: number
  readonly y: number
  readonly resource: URI
  readonly editor: monaco.editor.IStandaloneCodeEditor
  readonly isReadonly: boolean
  /** Raised with the ContextMenu key, so it opens with the first entry highlighted. */
  readonly keyboard: boolean
  readonly commandService: ICommandService
  readonly contextKeyService: IContextKeyService
  /** Clicked editor's input + group, used to route Monaco actions to it explicitly. */
  readonly input?: EditorInput | undefined
  readonly groupId?: number | undefined
  /** Document that owns the clicked Monaco editor (auxiliary window). */
  readonly targetDocument?: Document | undefined
  readonly onClose: () => void
}

export function EditorContextMenu({
  x,
  y,
  resource,
  editor,
  isReadonly,
  keyboard,
  commandService,
  contextKeyService,
  input,
  groupId,
  targetDocument,
  onClose,
}: Props) {
  const resourceScheme = resource.scheme
  const resourceExtname = extensionOfBasename(basenameOfResource(resource)) ?? ''
  // Block Visual is rendered as one selection per row; the primary one may be
  // empty on a short row while the others carry text, so inspect all of them.
  const hasSelection = editor.getSelections()?.some((selection) => !selection.isEmpty()) ?? false
  const paneContext = getPaneContext(editor)
  const providerOverrides: Record<string, boolean> = {}
  for (const key of symbolProviderKeys) {
    providerOverrides[key] =
      paneContext === undefined
        ? contextKeyService.get(key) === true
        : paneContext.getContextKeyValue(key) === true
  }

  const scopedContext = useScopedContextKey(contextKeyService, {
    ...providerOverrides,
    resourceScheme,
    resourceExtname,
    editorHasSelection: hasSelection,
    editorLangId: editor.getModel()?.getLanguageId() ?? '',
    editorReadonly: isReadonly,
  })
  const memory = useContextMenuMemory()
  const model = editor.getModel()
  const target: EditorActionTarget | undefined =
    input !== undefined &&
    groupId !== undefined &&
    model !== undefined &&
    model !== null &&
    typeof model.isDisposed === 'function' &&
    !model.isDisposed() &&
    editor.getModel() === model
      ? { input, groupId, editor, model }
      : undefined

  const executeCommand = (commandId: string): void => {
    if (isSymbolNavigationAction(commandId) || isMirroredMonacoCommand(commandId)) {
      const liveTarget =
        target !== undefined && !target.model.isDisposed() && editor.getModel() === target.model
          ? target
          : undefined
      if (liveTarget !== undefined) void commandService.executeCommand(commandId, liveTarget)
      return
    }
    void commandService.executeCommand(commandId, resource)
  }

  return (
    <ContextMenu
      menuId={MenuId.EditorContext}
      anchor={{ x, y }}
      args={[resource]}
      renderIcon={renderMenuIcon}
      resolveHint={resolveShortcut}
      autoFocusFirst={keyboard}
      {...(memory ? { memory } : {})}
      // copy/paste-style commands only exist in the selection bucket — keep
      // the two shapes from overwriting each other's last pick.
      contextTag={hasSelection ? 'selection' : 'noSelection'}
      commandService={commandService}
      executeCommand={executeCommand}
      contextKeyService={scopedContext}
      {...(targetDocument ? { targetDocument } : {})}
      onClose={onClose}
    />
  )
}
