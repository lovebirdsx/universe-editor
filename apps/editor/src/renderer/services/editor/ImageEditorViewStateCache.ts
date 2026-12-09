/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  ImageEditorViewStateCache — in-memory store for an image preview's zoom/pan
 *  transform, keyed by the image resource URI. EditorGroupView renders only the
 *  active editor, so switching tabs unmounts the preview and would otherwise
 *  reset it to "fit window" on every return. Mirrors
 *  MarkdownPreviewViewStateCache.
 *--------------------------------------------------------------------------------------------*/

import type { ZoomTransform } from '@universe-editor/workbench-ui'

class ImageEditorViewStateCacheImpl {
  private readonly _map = new Map<string, ZoomTransform>()

  save(key: string, transform: ZoomTransform): void {
    this._map.set(key, transform)
  }

  load(key: string): ZoomTransform | undefined {
    return this._map.get(key)
  }

  /** Move the cached transform to a new resource URI (file renamed/moved). */
  move(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return
    const transform = this._map.get(fromKey)
    if (transform === undefined) return
    this._map.delete(fromKey)
    this._map.set(toKey, transform)
  }

  clear(key: string): void {
    this._map.delete(key)
  }

  _resetForTests(): void {
    this._map.clear()
  }
}

export const ImageEditorViewStateCache = new ImageEditorViewStateCacheImpl()
