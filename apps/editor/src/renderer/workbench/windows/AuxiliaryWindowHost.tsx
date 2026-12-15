/*---------------------------------------------------------------------------------------------
 *  AuxiliaryWindowHost — portals one editor-only workbench tree into every
 *  auxiliary window. React context/DI is inherited from the main tree, so the
 *  auxiliary window shares services, editor inputs and Monaco models while its
 *  DOM (and therefore every overlay) is owned by its own document.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  OwnerDocumentProvider,
  ResizeSeamDragGuard,
  TooltipProvider,
  useDragSessionDocument,
} from '@universe-editor/workbench-ui'
import { IWorkbenchWindowService } from '../../services/windows/workbenchWindowService.js'
import {
  IAuxiliaryEditorWindowService,
  type IAuxiliaryEditorWindow,
} from '../../services/windows/auxiliaryEditorWindowService.js'
import { useService } from '../useService.js'
import { LinkDetailsHost } from '../linkDetails/LinkDetailsHost.js'
import { useGlobalKeybindingHandler } from '../useGlobalKeybindingHandler.js'
import { useVimDispatcher } from '../vim/useVimDispatcher.js'
import { useWorkbenchVimFallback } from '../vim/useWorkbenchVimFallback.js'
import { resolveShortcut } from '../titlebar/keybindingFormat.js'
import { EditorArea } from '../editor/EditorArea.js'
import { AuxiliaryTitleBar } from './AuxiliaryTitleBar.js'
import styles from './AuxiliaryWindowHost.module.css'

function AuxiliaryWindowContent({ entry }: { entry: IAuxiliaryEditorWindow }) {
  useGlobalKeybindingHandler(entry.window.document)
  useVimDispatcher(entry.window.document)
  useWorkbenchVimFallback(entry.window.document)
  // The drag session context is shared through the portal, but each auxiliary
  // document needs its own terminal-event listeners: a drag dropped or
  // cancelled there never reaches the main window's document.
  useDragSessionDocument(entry.window.document)
  return (
    <>
      <ResizeSeamDragGuard />
      <TooltipProvider targetDocument={entry.window.document} resolveShortcut={resolveShortcut}>
        <div className={styles['root']}>
          <AuxiliaryTitleBar entry={entry} />
          <div className={styles['editor']}>
            <EditorArea editorPart={entry.part} />
          </div>
        </div>
        <LinkDetailsHost />
      </TooltipProvider>
    </>
  )
}

export function AuxiliaryWindowHost() {
  const windowsService = useService(IWorkbenchWindowService)
  const auxiliaryService = useService(IAuxiliaryEditorWindowService)
  const [, bumpVersion] = useState(0)

  useEffect(() => {
    const added = windowsService.onDidAddWindow(() => bumpVersion((v) => v + 1))
    const removed = windowsService.onDidRemoveWindow(() => bumpVersion((v) => v + 1))
    return () => {
      added.dispose()
      removed.dispose()
    }
  }, [windowsService])

  return (
    <>
      {auxiliaryService.windows.map((entry) => {
        const root = entry.window.document.getElementById('root') ?? entry.window.document.body
        return createPortal(
          <OwnerDocumentProvider key={entry.token} targetDocument={entry.window.document}>
            <AuxiliaryWindowContent entry={entry} />
          </OwnerDocumentProvider>,
          root,
          entry.token,
        )
      })}
    </>
  )
}
