/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Owner-arbitrated boolean context keys.
 *
 *  Markdown reader surfaces can be mounted in several workbench documents at
 *  once (main + auxiliary windows) and share key names like
 *  `markdownLinkHintsAvailable`. When the active document changes, each host
 *  re-derives its own focus state; a plain `set(false)` from the host that lost
 *  focus can land after the newly focused host's `set(true)` and clobber it
 *  (listener/cleanup order is not guaranteed to match window order). The owner
 *  token makes ownership explicit: only the host that most recently published
 *  `true` may clear the key.
 *--------------------------------------------------------------------------------------------*/

import type { IContextKeyService } from '@universe-editor/platform'

export interface IExclusiveBooleanContextKey {
  /** Publish a value while claiming (true) or releasing (false, current owner only). */
  setOwned(value: boolean): void
  /** Write a default only while nobody owns the key (mount-time seeding). */
  seed(value: boolean): void
  /** Release ownership and clear the key if this handle still owns it. Reusable. */
  dispose(): void
}

interface OwnerCell {
  owner: object | undefined
}

const cellsByService = new WeakMap<IContextKeyService, Map<string, OwnerCell>>()

function cellFor(contextKeyService: IContextKeyService, name: string): OwnerCell {
  let cells = cellsByService.get(contextKeyService)
  if (!cells) {
    cells = new Map()
    cellsByService.set(contextKeyService, cells)
  }
  let cell = cells.get(name)
  if (!cell) {
    cell = { owner: undefined }
    cells.set(name, cell)
  }
  return cell
}

export function createExclusiveBooleanContextKey(
  contextKeyService: IContextKeyService,
  name: string,
): IExclusiveBooleanContextKey {
  const cell = cellFor(contextKeyService, name)
  const token = {}
  return {
    setOwned(value: boolean): void {
      if (value) {
        cell.owner = token
        contextKeyService.set(name, true)
        return
      }
      if (cell.owner !== token) return
      cell.owner = undefined
      contextKeyService.set(name, false)
    },
    seed(value: boolean): void {
      if (cell.owner !== undefined) return
      contextKeyService.set(name, value)
    },
    // Deliberately not a permanent "disposed" latch: React StrictMode runs the
    // effect cleanup and immediately re-runs it with the same handle.
    dispose(): void {
      if (cell.owner !== token) return
      cell.owner = undefined
      contextKeyService.set(name, false)
    },
  }
}
