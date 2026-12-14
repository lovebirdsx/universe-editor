/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Shared contract between the two session-input editors: the existing Monaco
 *  implementation and the opt-in CodeMirror 6 rich-Markdown composer. Keeping
 *  these types Monaco-free is what lets PromptInput lazy-load CM6 without
 *  pulling Monaco into the rich path.
 *--------------------------------------------------------------------------------------------*/

import type { PlacedRef, PromptRef } from '../../services/acp/promptRef.js'
import type { IVimModeService } from '../../services/vim/vimModeService.js'
import type { IVimInputMethodService } from '../../../shared/ipc/vimInputMethodService.js'

/**
 * Origin of a content/caret change. `user` = a keystroke/IME/paste inside the
 * editor; `program` = an imperative `setText`/`replaceRange`/caret call from the
 * host; `undo`/`redo` = the editor's own history. The host relies on this to
 * keep programmatic writes (history nav, accept-pick, draft restore) from being
 * mistaken for typing — and to keep undo/redo from re-triggering `@@`/`@#`
 * pickers.
 */
export type PromptChangeSource = 'user' | 'program' | 'undo' | 'redo'

/**
 * Whether a change event carried a genuine text edit (`content`) or was only a
 * caret/selection move (`cursor`). The host must not run content-dependent side
 * effects (history close, `@@` picker, popover dismissal resets) for a bare
 * cursor move.
 */
export type PromptChangeKind = 'content' | 'cursor'

/** Everything the prompt needs to become a Vim surface. */
export interface PromptVimOptions {
  readonly surfaceKey: string
  readonly vimModeService: IVimModeService
  readonly inputMethodService: IVimInputMethodService
  readonly executeCommand: (id: string, args?: unknown) => unknown
}

/** Imperative surface <PromptInput> uses in place of a textarea DOM node. */
export interface PromptEditorHandle {
  focus(): boolean
  getText(): string
  /** Replace the whole buffer and place the caret (default: end). */
  setText(text: string, caret?: number): void
  /**
   * Replace the whole buffer as ONE undoable edit. Unlike `setText`, the
   * undo/redo stack survives: Ctrl+Z restores the previous text and Ctrl+Y
   * reapplies this one. Does NOT fire `onDidResetHistory`.
   */
  setTextUndoable(text: string, caret?: number): void
  /**
   * Drop undo/redo history and every tracked ref, keeping the current text.
   * `setText` is a no-op when the text is unchanged, so callers that need a
   * guaranteed hard reset (submit) use this.
   */
  clearHistory(): void
  getCaret(): number
  setCaret(offset: number): void
  /** Textarea-compatible collapsed/selection caret set (start===end → caret). */
  setSelectionRange(start: number, end: number): void
  /** Replace `[start, end)` with `insert`, leaving the caret after the insert. */
  replaceRange(start: number, end: number, insert: string): void
  /** True when the caret sits on the first visual line (history ↑ gating). */
  isCaretOnFirstLine(): boolean
  /**
   * Replace `[start, end)` with `ref`'s display text, painted as a tracked pill,
   * then append a trailing space if `trailingSpace` and none follows. Leaves the
   * caret after the inserted text (past the space).
   */
  insertRef(ref: PromptRef, start: number, end: number, trailingSpace?: boolean): void
  /**
   * Insert several refs at `at` as ONE undo step (a multi-file drop). Each pill
   * gets its own trailing space; the caret lands after the last one.
   */
  insertRefs(refs: readonly PromptRef[], at?: number): void
  /** Live placed refs (range-tracked), ordered by start offset. */
  listRefs(): PlacedRef[]
  /**
   * The ref whose tracked pill range contains the given viewport point
   * (context-menu hit test), or undefined when the point hits no pill.
   */
  refAtClientPoint(x: number, y: number): PromptRef | undefined
  /** Rebuild pills over already-present display text (draft restore). */
  restoreRefs(placed: readonly PlacedRef[]): void
  /** Drop all pills + tracking (after submit clears the buffer). */
  clearRefs(): void
  /**
   * A monotonic version id that only text edits move. Undo/redo walk it back
   * and forth, so it interleaves text history with the image-undo stack.
   */
  getAlternativeVersionId(): number | undefined
}

/** Callbacks/props the two editor implementations share. */
export interface PromptEditorCommonProps {
  readonly placeholder: string
  readonly autoFocus?: boolean
  /** Seed text (restored draft), applied once on mount. */
  readonly initialText?: string
  /** Caret offset for the seed text (default: end). */
  readonly initialCaret?: number
  /** Fired on every content/cursor change with the full text, caret offset, origin, and kind. */
  readonly onChange: (
    text: string,
    caret: number,
    source: PromptChangeSource,
    kind: PromptChangeKind,
  ) => void
  /** Enter with no modifier and no open popover: submit. Returns true if consumed. */
  readonly onEnter: () => boolean
  /** ArrowUp on the first line with no popover: open history. Returns true if consumed. */
  readonly onArrowUp?: () => boolean
  /** Fired after the buffer was hard-reset (history discarded). */
  readonly onDidResetHistory?: () => void
  /** IME composition start/end; the host defers remote draft applies while composing. */
  readonly onCompositionChange?: (composing: boolean) => void
  readonly onEditorReady?: () => void
  /** Present when the workbench has Vim services; absent leaves the input a plain editor. */
  readonly vim?: PromptVimOptions | undefined
}
