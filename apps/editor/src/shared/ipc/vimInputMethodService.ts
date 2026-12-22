/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Cross-process contract for switching the OS input method around Vim mode.
 *  Renderer keystrokes cannot suppress IME composition — `preventDefault()` on a
 *  `keyCode === 229` keydown is a no-op, and a readonly textarea does not stop
 *  Chromium from composing either (both were verified against a live IME). Normal
 *  mode therefore has to leave the IME alone: the main process switches the
 *  focused window to English, and Insert mode restores whatever was active.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '@universe-editor/platform'

export interface SuspendInputMethodOptions {
  /**
   * Skip restoring the saved input method on the next restore when the user
   * switched the input method by hand while the hold was suspended. Defaults
   * to false (always restore).
   */
  preserveUserChoice?: boolean
}

export interface IVimInputMethodService {
  readonly _serviceBrand: undefined
  /**
   * Ensure the focused window uses an English input method. Resolves to whether
   * English is active — true when it already was or the switch succeeded, false
   * when the platform is unsupported or the switch failed (callers retry).
   */
  switchToEnglish(): Promise<boolean>
  /**
   * Stop holding English while a Vim-owned text input owns focus, so the user
   * may switch by hand. The input method saved for Insert is kept untouched; the
   * next {@link switchToEnglish} re-holds English without replacing it.
   */
  suspend(options?: SuspendInputMethodOptions): Promise<void>
  /** Restore the input method saved by the last {@link switchToEnglish}. */
  restore(): Promise<void>
}

export const IVimInputMethodService =
  createDecorator<IVimInputMethodService>('vimInputMethodService')
