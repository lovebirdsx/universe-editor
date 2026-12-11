/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  viewFocusMemory — module-level memory of the row a list/tree view was last
 *  focused on.
 *
 *  History entries only record *which* view to return to, so the row has to be
 *  remembered by the view itself. Component state dies when the sidebar swaps
 *  containers (the inactive view unmounts) and when a view is re-registered —
 *  exactly the moments `focusView` needs the row back. Module scope survives
 *  both, matching how SCM / ChangesTree keep their own cursor memory.
 *--------------------------------------------------------------------------------------------*/

const rowMemory = new Map<string, string>()
const surfaceMemory = new Map<string, string>()

export function rememberViewRow(memoryKey: string, rowKey: string): void {
  if (rowKey.length > 0) rowMemory.set(memoryKey, rowKey)
}

export function recallViewRow(memoryKey: string): string | undefined {
  return rowMemory.get(memoryKey)
}

export function rememberViewSurface(memoryKey: string, surface: string): void {
  surfaceMemory.set(memoryKey, surface)
}

export function recallViewSurface(memoryKey: string): string | undefined {
  return surfaceMemory.get(memoryKey)
}

export function resetViewFocusMemory(): void {
  rowMemory.clear()
  surfaceMemory.clear()
}
