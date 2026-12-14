/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Shared DOM predicate for "the ACP prompt text input currently has focus".
 *  Kept next to the chat components (not inside chatContextSlot) because both
 *  the context-menu surface classifier and the global focus derivation need it.
 *--------------------------------------------------------------------------------------------*/

import { isElementLike } from '@universe-editor/workbench-ui'

/** The prompt input's root element (PromptInput's `<form>`). */
export const PROMPT_SURFACE_SELECTOR = '[data-testid="acp-prompt"]'

/**
 * Whether `active` is a prompt text surface. The prompt surface also contains
 * buttons and chips; only real text focus should reserve native editing keys
 * (Delete/Backspace) or count as `acpPromptInputFocused`. `.native-edit-context`
 * is Monaco's EditContext focus host; `.cm-editor` is the opt-in CodeMirror
 * composer.
 */
export function isAcpPromptInputFocused(active: Element | null): boolean {
  if (!isElementLike(active)) return false
  if (!active.closest(PROMPT_SURFACE_SELECTOR)) return false
  return active.closest('.monaco-editor, .native-edit-context, .cm-editor') !== null
}
