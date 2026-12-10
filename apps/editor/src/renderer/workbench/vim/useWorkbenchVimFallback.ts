/*---------------------------------------------------------------------------------------------
 *  Workbench Vim fallback surface.
 *
 *  Registers the document's content root (`#root`) as the lowest-priority Vim
 *  surface, so leader chords keep working where no widget declares a surface of
 *  its own: the image preview, pure React editors, side bar / panel background.
 *
 *  It deliberately claims very little: the leader table and entries that name
 *  `fallback` (the shared `Ctrl+O/I` history jumps) apply, unmapped keys pass
 *  through to the host's own handler, and counts are off so `3i` still reaches
 *  the image preview. The registration must stay dynamic: `useVimDispatcher`
 *  publishes the active surface on focusin
 *  without consulting the dispatcher, so webview and native-control focus have to
 *  make the surface inactive here, not only inside `dispatch`.
 *--------------------------------------------------------------------------------------------*/

import {
  isInteractiveElement,
  useVimSurface,
  type IVimSurfaceActions,
  type IVimSurfaceRegistration,
} from '@universe-editor/workbench-ui'
import { isWebviewFocus } from './webviewFocus.js'

const NO_ACTIONS: IVimSurfaceActions = {}

export function useWorkbenchVimFallback(targetDocument: Document): void {
  const registration: IVimSurfaceRegistration = {
    id: 'vim-workbench-fallback',
    kind: 'fallback',
    // The root wraps every part; `#root` rather than `body` because Quick Input,
    // dialogs and toasts portal to body and must not be covered by the fallback.
    focus: 'within',
    getElement: () => targetDocument.getElementById('root'),
    getSurfaceKey: () => 'fallback',
    defaultMode: 'normal',
    allowCounts: false,
    get enabled() {
      if (targetDocument.getElementById('root') === null) return false
      // iframe / `[data-vim-surface="webview"]`: the frame keeps every key.
      if (isWebviewFocus(targetDocument)) return false
      // Native controls own Space / Enter; the fallback only covers content.
      return !isInteractiveElement(targetDocument.activeElement)
    },
    actions: NO_ACTIONS,
  }
  useVimSurface(registration, targetDocument)
}
