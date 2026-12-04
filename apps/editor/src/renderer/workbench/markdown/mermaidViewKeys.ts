/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Vim-style key resolution for the expanded Mermaid viewer. Pure — no DOM, no
 *  zoom state — so the parsing rules are unit-testable in isolation; the hook
 *  applies the resolved command to the live zoom/pan controller.
 *
 *  Keys: i / + / = zoom in, o / - zoom out, r / 0 reset, h j k l pan,
 *  d / u pan half a viewport, q / Escape close. Numeric prefixes repeat, like
 *  Vim (`3j`, `3i`).
 *--------------------------------------------------------------------------------------------*/

export type MermaidViewCommand =
  | { readonly type: 'zoomIn'; readonly count: number }
  | { readonly type: 'zoomOut'; readonly count: number }
  | { readonly type: 'reset' }
  | { readonly type: 'pan'; readonly dx: number; readonly dy: number }
  | { readonly type: 'panHalfViewport'; readonly dir: 1 | -1; readonly count: number }
  | { readonly type: 'close' }

/** Pixels moved by one h/j/k/l keystroke. */
export const MERMAID_PAN_STEP = 40

export interface MermaidViewKeyState {
  /** Accumulated numeric count prefix (0 = none typed yet). */
  readonly count: number
}

export const INITIAL_MERMAID_VIEW_STATE: MermaidViewKeyState = { count: 0 }

export interface MermaidViewKeyResult {
  /** The command to run, if this keystroke completed one. */
  readonly command?: MermaidViewCommand
  /** State to carry into the next keystroke. */
  readonly state: MermaidViewKeyState
  /** True when the key was consumed (caller should preventDefault). */
  readonly handled: boolean
}

/**
 * Fold one key into the viewer state. `key` is a KeyboardEvent.key value;
 * modifier filtering (and IME) is the caller's job.
 */
export function reduceMermaidViewKey(
  state: MermaidViewKeyState,
  key: string,
): MermaidViewKeyResult {
  const count = state.count > 0 ? state.count : 1
  const normalized = key.length === 1 ? key.toLowerCase() : key

  // Numeric count prefix. A leading 0 is the reset command; after a prefix it
  // extends the count (Vim's rule).
  if (normalized.length === 1 && normalized >= '0' && normalized <= '9') {
    if (normalized === '0' && state.count === 0) return done({ type: 'reset' })
    return {
      state: { count: state.count * 10 + Number(normalized) },
      handled: true,
    }
  }

  switch (normalized) {
    case 'i':
    case '+':
    case '=':
      return done({ type: 'zoomIn', count })
    case 'o':
    case '-':
      return done({ type: 'zoomOut', count })
    case 'r':
      return done({ type: 'reset' })
    case 'h':
      // Viewport semantics: h/l move the view left/right, so the content moves
      // the opposite way. Same for j/k below (j reveals lower content).
      return done({ type: 'pan', dx: MERMAID_PAN_STEP * count, dy: 0 })
    case 'l':
      return done({ type: 'pan', dx: -MERMAID_PAN_STEP * count, dy: 0 })
    case 'j':
      return done({ type: 'pan', dx: 0, dy: -MERMAID_PAN_STEP * count })
    case 'k':
      return done({ type: 'pan', dx: 0, dy: MERMAID_PAN_STEP * count })
    case 'd':
      return done({ type: 'panHalfViewport', dir: -1, count })
    case 'u':
      return done({ type: 'panHalfViewport', dir: 1, count })
    case 'q':
    case 'Escape':
      return done({ type: 'close' })
    default:
      // Unhandled key: reset so a stray key doesn't strand a count prefix.
      return { state: INITIAL_MERMAID_VIEW_STATE, handled: false }
  }
}

function done(command: MermaidViewCommand): MermaidViewKeyResult {
  return { command, state: INITIAL_MERMAID_VIEW_STATE, handled: true }
}
