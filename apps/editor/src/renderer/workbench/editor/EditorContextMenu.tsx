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
  type ICommandService,
  type IContextKeyService,
  type URI,
} from '@universe-editor/platform'
import { ContextMenu } from '@universe-editor/workbench-ui'
import type { monaco } from './monaco/MonacoLoader.js'
import { basenameOfResource, extensionOfBasename } from '../files/resourceInfo.js'
import { renderMenuIcon } from '../icons/menuIcon.js'
import { useContextMenuMemory } from '../contextMenu/useContextMenuMemory.js'
import { useScopedContextKey } from '../useScopedContextKey.js'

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
  targetDocument,
  onClose,
}: Props) {
  const resourceScheme = resource.scheme
  const resourceExtname = extensionOfBasename(basenameOfResource(resource)) ?? ''
  // Block Visual is rendered as one selection per row; the primary one may be
  // empty on a short row while the others carry text, so inspect all of them.
  const hasSelection = editor.getSelections()?.some((selection) => !selection.isEmpty()) ?? false

  const scopedContext = useScopedContextKey(contextKeyService, {
    resourceScheme,
    resourceExtname,
    editorHasSelection: hasSelection,
    editorLangId: editor.getModel()?.getLanguageId() ?? '',
    editorReadonly: isReadonly,
  })
  const memory = useContextMenuMemory()

  return (
    <ContextMenu
      menuId={MenuId.EditorContext}
      anchor={{ x, y }}
      args={[resource]}
      renderIcon={renderMenuIcon}
      autoFocusFirst={keyboard}
      {...(memory ? { memory } : {})}
      // copy/paste-style commands only exist in the selection bucket — keep
      // the two shapes from overwriting each other's last pick.
      contextTag={hasSelection ? 'selection' : 'noSelection'}
      commandService={commandService}
      contextKeyService={scopedContext}
      {...(targetDocument ? { targetDocument } : {})}
      onClose={onClose}
    />
  )
}
