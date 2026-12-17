/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Test helper: records every focus request so tests can assert that a reveal
 *  path asked the OS window (not just the renderer activation) to follow.
 *--------------------------------------------------------------------------------------------*/

import type { IEditorGroup } from '@universe-editor/platform'
import type { IWindowFocusService } from '../windowFocusService.js'
import type { IWorkbenchWindow } from '../workbenchWindowService.js'

export class FakeWindowFocusService implements IWindowFocusService {
  declare readonly _serviceBrand: undefined

  readonly focusedWindows: IWorkbenchWindow[] = []
  readonly focusedGroups: IEditorGroup[] = []
  focusMainWindowCalls = 0

  constructor(
    private readonly _confirmFocus?: (win: IWorkbenchWindow) => void,
    private readonly _confirmGroup?: (group: IEditorGroup) => void,
  ) {}

  focusWindow(win: IWorkbenchWindow): void {
    this.focusedWindows.push(win)
    // Optionally let the fake OS accept activation at once. The request itself
    // does not claim ownership; confirming native focus does.
    this._confirmFocus?.(win)
  }

  focusGroup(group: IEditorGroup): void {
    this.focusedGroups.push(group)
    this._confirmGroup?.(group)
  }

  focusMainWindow(): void {
    this.focusMainWindowCalls++
    const main = { isMain: true, token: undefined } as unknown as IWorkbenchWindow
    this.focusedWindows.push(main)
    this._confirmFocus?.(main)
  }
}
