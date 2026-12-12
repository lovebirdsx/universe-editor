/*---------------------------------------------------------------------------------------------
 *  ImageEditorFocusRegistry — tracks the live ImageEditor root backing each open
 *  ImageEditorInput, addressed by resource + editor group. The preview is a plain
 *  React tree with no Monaco registration, so `focusEditorInput` cannot reach it
 *  and would fall back to focusing the editor-group body — which sits outside the
 *  preview container and receives none of its local zoom keys.
 *
 *  A focus request can arrive before the preview mounts (the group's focus pass
 *  and the React commit are separate steps), so unmatched requests are queued and
 *  applied when the matching root registers.
 *--------------------------------------------------------------------------------------------*/

import { toDisposable, type IDisposable, type URI } from '@universe-editor/platform'
import { currentWorkbenchDocumentOrUndefined } from '../windows/workbenchDocuments.js'

export interface IImageEditorFocusController {
  focus(): void
}

export interface IImageEditorFocusRegistrationOptions {
  readonly groupId?: number | undefined
  readonly ownerDocument?: Document | undefined
}

interface ImageEditorFocusRegistration {
  readonly controller: IImageEditorFocusController
  readonly groupId: number | undefined
  readonly ownerDocument: Document | undefined
}

interface PendingFocus {
  readonly key: string
  readonly groupId: number | undefined
}

class ImageEditorFocusRegistryImpl {
  private readonly _map = new Map<string, ImageEditorFocusRegistration[]>()
  private readonly _pending: PendingFocus[] = []

  register(
    resource: URI,
    controller: IImageEditorFocusController,
    options?: IImageEditorFocusRegistrationOptions,
  ): IDisposable {
    const key = resource.toString()
    const list = this._map.get(key) ?? []
    list.push({
      controller,
      groupId: options?.groupId,
      ownerDocument: options?.ownerDocument,
    })
    this._map.set(key, list)
    for (let i = this._pending.length - 1; i >= 0; i--) {
      const pending = this._pending[i]
      if (!pending || pending.key !== key) continue
      if (pending.groupId !== undefined && pending.groupId !== options?.groupId) continue
      this._pending.splice(i, 1)
      controller.focus()
    }
    return toDisposable(() => this.unregister(key, controller))
  }

  private unregister(key: string, controller: IImageEditorFocusController): void {
    const list = this._map.get(key)
    if (!list) return
    const index = list.findIndex((r) => r.controller === controller)
    if (index === -1) return
    list.splice(index, 1)
    if (list.length === 0) this._map.delete(key)
  }

  private _resolve(
    list: readonly ImageEditorFocusRegistration[],
    groupId: number | undefined,
  ): ImageEditorFocusRegistration | undefined {
    if (groupId !== undefined) {
      // A request that names its group must never land in another group or
      // window: leave it pending until that group's preview registers.
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.groupId === groupId) return list[i]
      }
      return undefined
    }
    const activeDocument = currentWorkbenchDocumentOrUndefined()
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.ownerDocument === activeDocument) return list[i]
    }
    return list[list.length - 1]
  }

  /**
   * Focus the preview mounted for `resource`. Always returns true so
   * `focusEditorInput` treats the input as handled and does not fall back to the
   * group body; the request is queued when the preview has not mounted yet.
   */
  requestFocus(resource: URI, groupId?: number): boolean {
    const key = resource.toString()
    const list = this._map.get(key)
    const registration = list && list.length > 0 ? this._resolve(list, groupId) : undefined
    if (registration) {
      registration.controller.focus()
      return true
    }
    if (!this._pending.some((p) => p.key === key && p.groupId === groupId)) {
      this._pending.push({ key, groupId })
    }
    return true
  }

  _resetForTests(): void {
    this._map.clear()
    this._pending.length = 0
  }
}

export const ImageEditorFocusRegistry = new ImageEditorFocusRegistryImpl()
