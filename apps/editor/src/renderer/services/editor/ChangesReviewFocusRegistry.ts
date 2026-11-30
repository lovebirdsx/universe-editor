/*---------------------------------------------------------------------------------------------
 *  ChangesReviewFocusRegistry — focus handles for the React-only changes review
 *  editor. The editor is a plain scroll container with no Monaco instance, so
 *  `EditorInput.focus()` needs a per-mount handle. Split groups (and auxiliary
 *  windows) can mount the same input twice, so a registration records its group
 *  and owner document; resolution prefers the requested group, then the active
 *  workbench document, then the most recent mount.
 *--------------------------------------------------------------------------------------------*/

import { toDisposable, type IDisposable } from '@universe-editor/platform'
import { currentWorkbenchDocumentOrUndefined } from '../windows/workbenchDocuments.js'

interface ChangesReviewFocusRegistration {
  readonly groupId: number | undefined
  readonly ownerDocument: Document | undefined
  readonly focus: () => void
}

class ChangesReviewFocusRegistryImpl {
  private readonly _map = new Map<string, ChangesReviewFocusRegistration[]>()

  register(
    inputId: string,
    focus: () => void,
    options: { readonly groupId: number | undefined; readonly ownerDocument: Document },
  ): IDisposable {
    const registration: ChangesReviewFocusRegistration = {
      groupId: options.groupId,
      ownerDocument: options.ownerDocument,
      focus,
    }
    const list = this._map.get(inputId) ?? []
    list.push(registration)
    this._map.set(inputId, list)
    return toDisposable(() => {
      const current = this._map.get(inputId)
      if (!current) return
      const index = current.indexOf(registration)
      if (index === -1) return
      current.splice(index, 1)
      if (current.length === 0) this._map.delete(inputId)
    })
  }

  focus(inputId: string, groupId?: number): boolean {
    const list = this._map.get(inputId)
    if (!list || list.length === 0) return false
    if (groupId !== undefined) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.groupId === groupId) {
          list[i]!.focus()
          return true
        }
      }
    }
    const activeDocument = currentWorkbenchDocumentOrUndefined()
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.ownerDocument === activeDocument) {
        list[i]!.focus()
        return true
      }
    }
    list[list.length - 1]!.focus()
    return true
  }

  _resetForTests(): void {
    this._map.clear()
  }
}

export const ChangesReviewFocusRegistry = new ChangesReviewFocusRegistryImpl()
