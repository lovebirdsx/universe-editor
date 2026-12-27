/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Shared DOM predicate for "the ACP prompt text input currently has focus".
 *  Kept next to the chat components (not inside chatContextSlot) because both
 *  the context-menu surface classifier and the global focus derivation need it.
 *--------------------------------------------------------------------------------------------*/

import { isEditableElement, isElementLike } from '@universe-editor/workbench-ui'

/** The prompt input's root element (PromptInput's `<form>`). */
export const PROMPT_SURFACE_SELECTOR = '[data-testid="acp-prompt"]'

/** Monaco / CodeMirror text hosts; `.native-edit-context` is Monaco's EditContext focus div. */
const TEXT_SURFACE_SELECTOR = '.monaco-editor, .native-edit-context, .cm-editor'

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
  return active.closest(TEXT_SURFACE_SELECTOR) !== null
}

/**
 * Whether focus already sits on some text input surface (native editable
 * control or Monaco/CodeMirror host). A prompt editor whose mount finishes
 * asynchronously (lazy Monaco / CodeMirror chunk load) must skip its
 * auto-focus when this holds, or it steals focus — and the keystrokes of an
 * in-flight fill/typing — from the field the user already focused (e.g. a
 * permission card's steer box).
 */
export function isTextSurfaceFocused(active: Element | null): boolean {
  if (!isElementLike(active)) return false
  const doc = active.ownerDocument
  if (active === doc.body || active === doc.documentElement) return false
  if (isEditableElement(active)) return true
  return active.closest(TEXT_SURFACE_SELECTOR) !== null
}
