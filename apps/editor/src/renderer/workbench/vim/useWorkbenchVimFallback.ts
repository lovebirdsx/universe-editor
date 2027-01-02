/*---------------------------------------------------------------------------------------------
 *  Workbench Vim fallback surface.
 *
 *  Registers a document's content root (`#root`) as the lowest-priority Vim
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
 *
 *  The factory is shared with the expanded Mermaid viewer, which portals to
 *  `body` (outside `#root`) and registers the same fallback semantics on its
 *  own panel while keeping its local zoom keyboard.
 *--------------------------------------------------------------------------------------------*/

import {
  isInteractiveElement,
  useVimSurface,
  type IVimSurfaceActions,
  type IVimSurfaceRegistration,
} from '@universe-editor/workbench-ui'
import { isWebviewFocus } from './webviewFocus.js'

const NO_ACTIONS: IVimSurfaceActions = {}

export interface FallbackVimSurfaceOptions {
  readonly id: string
  readonly surfaceKey: string
  readonly getElement: () => HTMLElement | null
  /** Extra gate read on every stroke (e.g. link hints own the keyboard). */
  readonly isInactive?: () => boolean
  /**
   * Claim the document while no element is focused (activeElement is body):
   * only the workbench root uses this, so portal panels do not steal focusless
   * keys from it.
   */
  readonly claimUnfocusedDocument?: boolean
  readonly actions?: IVimSurfaceActions
}

export function createFallbackSurfaceRegistration(
  targetDocument: Document,
  options: FallbackVimSurfaceOptions,
): IVimSurfaceRegistration {
  return {
    id: options.id,
    kind: 'fallback',
    // The root wraps every part; `#root` rather than `body` because Quick Input,
    // dialogs and toasts portal to body and must not be covered by the fallback.
    focus: 'within',
    ...(options.claimUnfocusedDocument === true ? { claimsUnfocusedDocument: true } : {}),
    getElement: options.getElement,
    getSurfaceKey: () => options.surfaceKey,
    defaultMode: 'normal',
    allowCounts: false,
    get enabled() {
      if (options.getElement() === null) return false
      if (options.isInactive?.() === true) return false
      // iframe / `[data-vim-surface="webview"]`: the frame keeps every key.
      if (isWebviewFocus(targetDocument)) return false
      // Native controls own Space / Enter; the fallback only covers content.
      return !isInteractiveElement(targetDocument.activeElement)
    },
    actions: options.actions ?? NO_ACTIONS,
  }
}

export function useWorkbenchVimFallback(targetDocument: Document): void {
  const registration = createFallbackSurfaceRegistration(targetDocument, {
    id: 'vim-workbench-fallback',
    surfaceKey: 'fallback',
    getElement: () => targetDocument.getElementById('root'),
    claimUnfocusedDocument: true,
  })
  useVimSurface(registration, targetDocument)
}
