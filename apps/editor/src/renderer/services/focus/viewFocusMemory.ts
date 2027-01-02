/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  View focus memory — resolves the view id a focus target belongs to and persists
 *  the last focused view per workspace so startup restore can land on it.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, PartId, StorageScope } from '@universe-editor/platform'
import { isHTMLElementLike } from '@universe-editor/workbench-ui'
import { closestAttr, closestPartId } from './FocusStackService.js'

export const VIEW_FOCUS_STORAGE_KEY = 'workbench.focusedView'

/** The ordinary view enclosing a focus target, or undefined for body/overlays/editor area. */
export function resolveViewIdForFocus(target: unknown): string | undefined {
  if (!isHTMLElementLike(target)) return undefined
  const part = closestPartId(target)
  if (part === undefined || part === PartId.EditorArea) return undefined
  const viewId = closestAttr(target, 'data-view-id')
  return viewId !== undefined && viewId.length > 0 ? viewId : undefined
}

export async function readPersistedViewFocus(
  storage: IStorageService,
): Promise<string | undefined> {
  try {
    const value = await storage.get<unknown>(VIEW_FOCUS_STORAGE_KEY, StorageScope.WORKSPACE)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

export async function writePersistedViewFocus(
  storage: IStorageService,
  viewId: string,
): Promise<boolean> {
  try {
    await storage.set(VIEW_FOCUS_STORAGE_KEY, viewId, StorageScope.WORKSPACE)
    return true
  } catch {
    // Persistence is best-effort; restore falls back when nothing is stored.
    return false
  }
}
