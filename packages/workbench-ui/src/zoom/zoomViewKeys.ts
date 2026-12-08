/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Vim-style key resolution for zoomable previews (expanded Mermaid viewer, image
 *  preview). Pure — no DOM, no zoom state — so the parsing rules are unit-testable
 *  in isolation; the hook applies the resolved command to a live zoom/pan controller.
 *
 *  Keys: i / + / = zoom in, o / - zoom out, r / 0 reset, h j k l pan,
 *  d / u pan half a viewport, q / Escape close (opt-in), 1 actual size (opt-in).
 *  Numeric prefixes repeat, like Vim (`3j`, `3i`).
 *--------------------------------------------------------------------------------------------*/

export type ZoomViewCommand =
  | { readonly type: 'zoomIn'; readonly count: number }
  | { readonly type: 'zoomOut'; readonly count: number }
  | { readonly type: 'reset' }
  | { readonly type: 'actualSize' }
  | { readonly type: 'pan'; readonly dx: number; readonly dy: number }
  | { readonly type: 'panHalfViewport'; readonly dir: 1 | -1; readonly count: number }
  | { readonly type: 'close' }

/** Pixels moved by one h/j/k/l keystroke. */
export const ZOOM_PAN_STEP = 40

export interface ZoomViewKeyOptions {
  /** Map q / Escape to `close` (modal viewers). */
  readonly enableClose?: boolean | undefined
  /** Map a bare 1 to `actualSize` (image preview). */
  readonly enableActualSize?: boolean | undefined
  readonly panStep?: number | undefined
}

export interface ZoomViewKeyState {
  /** Accumulated numeric count prefix (0 = none typed yet). */
  readonly count: number
}

export const INITIAL_ZOOM_VIEW_STATE: ZoomViewKeyState = { count: 0 }

export interface ZoomViewKeyResult {
  /** The command to run, if this keystroke completed one. */
  readonly command?: ZoomViewCommand
  /** State to carry into the next keystroke. */
  readonly state: ZoomViewKeyState
  /** True when the key was consumed (caller should preventDefault). */
  readonly handled: boolean
}

/**
 * Fold one key into the viewer state. `key` is a KeyboardEvent.key value;
 * modifier filtering (and IME) is the caller's job.
 */
export function reduceZoomViewKey(
  state: ZoomViewKeyState,
  key: string,
  options: ZoomViewKeyOptions = {},
): ZoomViewKeyResult {
  const count = state.count > 0 ? state.count : 1
  const normalized = key.length === 1 ? key.toLowerCase() : key
  const panStep = options.panStep ?? ZOOM_PAN_STEP

  // Numeric count prefix. A leading 0 is the reset command; after a prefix it
  // extends the count (Vim's rule). A bare 1 is actual-size when enabled.
  if (normalized.length === 1 && normalized >= '0' && normalized <= '9') {
    if (normalized === '0' && state.count === 0) return done({ type: 'reset' })
    if (normalized === '1' && state.count === 0 && options.enableActualSize === true) {
      return done({ type: 'actualSize' })
    }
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
      return done({ type: 'pan', dx: panStep * count, dy: 0 })
    case 'l':
      return done({ type: 'pan', dx: -panStep * count, dy: 0 })
    case 'j':
      return done({ type: 'pan', dx: 0, dy: -panStep * count })
    case 'k':
      return done({ type: 'pan', dx: 0, dy: panStep * count })
    case 'd':
      return done({ type: 'panHalfViewport', dir: -1, count })
    case 'u':
      return done({ type: 'panHalfViewport', dir: 1, count })
    case 'q':
    case 'Escape':
      if (options.enableClose === true) return done({ type: 'close' })
      return { state: INITIAL_ZOOM_VIEW_STATE, handled: false }
    default:
      // Unhandled key: reset so a stray key doesn't strand a count prefix.
      return { state: INITIAL_ZOOM_VIEW_STATE, handled: false }
  }
}

function done(command: ZoomViewCommand): ZoomViewKeyResult {
  return { command, state: INITIAL_ZOOM_VIEW_STATE, handled: true }
}
