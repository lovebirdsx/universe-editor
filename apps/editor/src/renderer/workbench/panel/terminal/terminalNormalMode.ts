/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Terminal Normal Mode over the xterm scrollback. Unlike a plain list, the
 *  terminal has real text to navigate: the controller projects the buffer into a
 *  read-only `TerminalTextModel` and reuses the editor's pure Vim core (reducer,
 *  motions, text objects, Visual range math, registers). Write commands are
 *  refused; `y` (and its operator / Visual forms) copy to the system clipboard.
 *
 *  `Esc` in Insert mode enters Normal unless the terminal is showing the alternate
 *  screen (vim / less / tmux) — those applications own the key, so it passes
 *  through. `vim.terminal.escapeToNormal` can force `always`, `double` or `off`.
 *
 *  Input method: English is held while this terminal is in Normal mode AND has
 *  focus, through the window-wide owner API in `services/inputMethod/vimInputMethod.ts`.
 *  Focus also performs a one-shot English switch in Insert mode and immediately
 *  suspends the hold, so shell commands start in English but the user can switch
 *  back by hand. `dispose()` is a detach (reparent / unmount): it releases the
 *  input method but keeps the remembered mode, since the xterm holder and the
 *  mode outlive the view.
 *--------------------------------------------------------------------------------------------*/

import type {
  IVimPendingHint,
  IVimSurfaceActions,
  VimSurfaceMode,
} from '@universe-editor/workbench-ui'
import type { IVimModeService } from '../../../services/vim/vimModeService.js'
import type { IVimInputMethodService } from '../../../../shared/ipc/vimInputMethodService.js'
import {
  releaseInputMethod,
  requestInputMethod,
  suspendInputMethod,
} from '../../../services/inputMethod/vimInputMethod.js'
import { consumeEvent, isImeKeyEvent, toVimKeyInput } from '../../editor/vim/vimKeyUtils.js'
import { PREFIX_TABLES, formatPendingKeys, reduceVimKey } from '../../editor/vim/vimKeymap.js'
import {
  clampNormalPosition,
  firstNonBlankColumn,
  getVimMotion,
  type VimScreenOps,
} from '../../editor/vim/vimMotions.js'
import {
  linewiseOperatorRange,
  operatorText,
  resolveOperatorRange,
  type VimOperatorRange,
} from '../../editor/vim/vimOperators.js'
import { computeVimPendingHint } from '../../editor/vim/vimPendingHints.js'
import { isVimClipboardRegister, setVimRegister } from '../../editor/vim/vimRegisters.js'
import { findVimWordAtCursor } from '../../editor/vim/vimSearch.js'
import { extendVisualByTextObject, getVimTextObject } from '../../editor/vim/vimTextObjects.js'
import {
  INITIAL_VIM_STATE,
  comparePositions,
  isVisualMode,
  type VimCommand,
  type VimFindMotion,
  type VimMode,
  type VimMotion,
  type VimMotionArgs,
  type VimPosition,
  type VimState,
  type VimVisualMode,
} from '../../editor/vim/vimTypes.js'
import {
  orderedEnds,
  visualEolAfterMotion,
  visualOperatorRange,
  type VimVisualSelection,
} from '../../editor/vim/vimVisual.js'
import { createVimYankEvent, createVimYankEventFromRanges } from '../../editor/vim/vimYank.js'
import { TerminalTextModel, type TerminalBufferLike } from './terminalTextModel.js'
import type { TerminalVimOverlay } from './terminalVimOverlay.js'

export interface TerminalNormalModeBufferState {
  /** Cursor row relative to the bottom page (0 = `baseY`). */
  readonly cursorY: number
  /** Absolute buffer line at the top of the viewport. */
  readonly viewportY: number
  /** Absolute buffer line at the top of the bottom page. */
  readonly baseY: number
  readonly cursorX: number
  readonly type: 'normal' | 'alternate'
}

/** The subset of xterm's `Terminal` this layer touches. Structural, so a fake works. */
export interface TerminalNormalModeTarget {
  readonly cols: number
  readonly rows: number
  readonly buffer: { readonly active: TerminalNormalModeBufferState & TerminalBufferLike }
  scrollLines(amount: number): void
  scrollToLine(line: number): void
  getSelection(): string
  hasSelection(): boolean
  clearSelection(): void
  focus(): void
}

export interface TerminalNormalModeCopyTarget {
  hasSelection(): boolean
  getSelection(): string
}

export type TerminalNormalModeCopy = (target: TerminalNormalModeCopyTarget) => Promise<void>

/** Search UI owned by the view; the controller only routes `/ ? n N * #` into it. */
export interface TerminalSearchActions {
  open(direction: 'forward' | 'backward', count: number): void
  repeat(reverse: boolean, count: number): void
  searchWord(word: string, direction: 'forward' | 'backward', count: number): void
  clear(): void
}

export type TerminalEscapeToNormal = 'auto' | 'always' | 'double' | 'off'

export interface TerminalNormalModeOptions {
  readonly surfaceKey: string
  readonly target: TerminalNormalModeTarget
  /** DOM host of the terminal, used to find the controller that owns focus. */
  readonly getElement?: (() => HTMLElement | null) | undefined
  readonly vimModeService: Pick<
    IVimModeService,
    | 'getEnabled'
    | 'getMode'
    | 'setMode'
    | 'isSurfaceEnabled'
    | 'reportUnsupportedKey'
    | 'reportYank'
  >
  readonly inputMethodService?: IVimInputMethodService | undefined
  /** Reads `vim.autoSwitchInputMethod`; defaults to enabled when omitted. */
  readonly autoSwitchInputMethod?: (() => boolean) | undefined
  /** Reads `terminal.integrated.autoSwitchInputMethodOnFocus`; defaults to disabled. */
  readonly autoSwitchInputMethodOnFocus?: (() => boolean) | undefined
  readonly copySelection: TerminalNormalModeCopy
  /** Writes yanked text to the OS clipboard. Defaults to no-op. */
  readonly writeClipboard?: ((text: string) => void | Promise<void>) | undefined
  /** Reads `vim.useSystemClipboard`; terminal yanks default to the clipboard. */
  readonly readUseSystemClipboard?: (() => boolean) | undefined
  /** Reads `vim.yankFeedback`; defaults to enabled when omitted. */
  readonly readYankFeedback?: (() => boolean) | undefined
  /** Reads `vim.terminal.escapeToNormal`; defaults to `auto`. */
  readonly escapeToNormal?: (() => TerminalEscapeToNormal) | undefined
  readonly overlay?: TerminalVimOverlay | undefined
  readonly search?: TerminalSearchActions | undefined
  readonly isSearchFocused?: (() => boolean) | undefined
  readonly onPendingKeysChange?: ((keys: string) => void) | undefined
  readonly onSubModeChange?: ((mode: VimMode) => void) | undefined
  readonly contextMenu?: ((count: number) => void) | undefined
}

const NORMAL_MODE: VimSurfaceMode = 'terminal-normal'
const INSERT_MODE: VimSurfaceMode = 'insert'
const DOUBLE_ESCAPE_MS = 500
const END_OF_LINE_COLUMN = Number.MAX_SAFE_INTEGER
const UNSUPPORTED_LABELS: Readonly<Partial<Record<VimCommand['type'], string>>> = {
  'enter-insert': 'i',
  'exit-insert': 'i',
  'delete-char': 'x',
  paste: 'p',
  undo: 'u',
  redo: 'ctrl+r',
  'join-lines': 'J',
  'replace-char': 'r',
  'toggle-case': '~',
  'repeat-change': '.',
  'flash-jump': 's',
  'flash-operator': 'r',
  'substitute-char': 's',
  'surround-add': 'ys',
  'surround-add-visual': 'S',
  'surround-change': 'cs',
  'surround-delete': 'ds',
  'visual-block-insert': 'I',
  'multi-cursor-operator': 'd',
  'multi-cursor-collapse': 'esc',
  'editor-command': 'K',
  'platform-command': ']',
  'fold-goto': 'z',
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * The terminal's side of the generic Vim surface contract. With the editor core
 * driving the terminal, these stay for the generic `list.*` commands (and for
 * callers that do not have a KeyboardEvent): they now move the virtual cursor
 * instead of only scrolling the viewport.
 */
export interface TerminalSurfaceActionOptions {
  /** Open the terminal's Copy / Paste menu; `count` is the Vim count. */
  readonly contextMenu?: (count: number) => void
}

export function createTerminalSurfaceActions(
  controller: Pick<
    TerminalNormalModeController,
    | 'moveCursorBy'
    | 'scrollViewportLines'
    | 'scrollHalfPage'
    | 'scrollToTop'
    | 'scrollToBottom'
    | 'scrollToBufferLine'
    | 'exitNormalMode'
    | 'handleKeyDown'
    | 'enterNormalOnEscape'
    | 'isAwaitingCharArg'
    | 'takeCount'
    | 'getPendingHint'
    | 'releaseForEngine'
    | 'isSearchFocused'
  >,
  options: TerminalSurfaceActionOptions = {},
): IVimSurfaceActions {
  return {
    move: (direction, count) => controller.moveCursorBy(direction === 'down' ? 1 : -1, count),
    scrollViewport: (direction, count) =>
      controller.scrollViewportLines(direction === 'down' ? 1 : -1, count),
    page: (direction, count) => controller.scrollHalfPage(direction, count),
    // count 0 = none typed (`gg` / `G`); n >= 1 = buffer line n, like Vim's `nG`.
    first: (count) =>
      count >= 1 ? controller.scrollToBufferLine(count) : controller.scrollToTop(),
    last: (count) =>
      count >= 1 ? controller.scrollToBufferLine(count) : controller.scrollToBottom(),
    contextMenu: (count) => options.contextMenu?.(count),
    escape: () => {
      controller.exitNormalMode()
    },
    handleStroke: (event) => controller.handleKeyDown(event),
    enterNormalOnEscape: (event) => controller.enterNormalOnEscape(event),
    isAwaitingCharArg: () => controller.isAwaitingCharArg(),
    takeCount: () => controller.takeCount(),
    getPendingHint: () => controller.getPendingHint(),
    releaseForEngine: () => controller.releaseForEngine(),
    isVimTextInputFocused: () => controller.isSearchFocused(),
  }
}

export class TerminalNormalModeController {
  private readonly _options: TerminalNormalModeOptions
  private _state: VimState = INITIAL_VIM_STATE
  private _cursor: VimPosition = { line: 1, column: 1 }
  private _visual: VimVisualSelection | null = null
  private _pendingYankTarget: VimOperatorRange | null = null
  private _lastVisual: VimVisualSelection | null = null
  private _desiredColumn: { at: VimPosition; column: number } | null = null
  private _lastFind: { motion: VimFindMotion; char: string } | null = null
  private _lastReportedPending = ''
  private _lastInsertEscapeAt = 0
  private _lastLength = 0
  private _followOutput = true
  /** DOM focus is inside this terminal; English is only held while it is. */
  private _focused = false
  /** A focus arrival or a return from Normal may perform the one-shot English switch. */
  private _focusSwitchArmed = false
  /** The one-shot already ran for this Insert session; later syncs must not repeat it. */
  private _focusSwitchApplied = false

  constructor(options: TerminalNormalModeOptions) {
    this._options = options
    this._lastLength = this._bufferLength()
    this._cursor = this._initialCursor()
  }

  get surfaceKey(): string {
    return this._options.surfaceKey
  }

  getElement(): HTMLElement | null {
    return this._options.getElement?.() ?? null
  }

  getMode(): VimMode {
    return this._state.mode
  }

  getCursor(): VimPosition {
    return this._visual !== null ? this._visual.cursor : this._cursor
  }

  getVisual(): VimVisualSelection | null {
    return this._visual
  }

  isNormalMode(): boolean {
    const vim = this._options.vimModeService
    return (
      vim.getEnabled() &&
      vim.isSurfaceEnabled('terminal') &&
      vim.getMode(this._options.surfaceKey, INSERT_MODE) === NORMAL_MODE
    )
  }

  isSearchFocused(): boolean {
    return this._options.isSearchFocused?.() === true
  }

  /** Enter from insert. No-op when the global Vim switch is off. */
  enterNormalMode(): boolean {
    const vim = this._options.vimModeService
    if (!vim.getEnabled() || !vim.isSurfaceEnabled('terminal')) return false
    if (this.isNormalMode()) {
      this._focused = true
      this.syncInputMethod()
      this._options.target.focus()
      return true
    }
    this._state = INITIAL_VIM_STATE
    this._visual = null
    this._desiredColumn = null
    this._lastInsertEscapeAt = 0
    this._cursor = this._initialCursor()
    this._options.target.clearSelection()
    vim.setMode(this._options.surfaceKey, NORMAL_MODE)
    // Entering is only ever requested from the focused terminal (and focuses it).
    this._focused = true
    this._lastLength = this._bufferLength()
    this._followOutput = true
    this.syncInputMethod()
    this._options.target.focus()
    this.render()
    return true
  }

  /**
   * Esc / Ctrl+[ pressed while the shell owns the keyboard. The alternate screen
   * (vim / less / tmux, and most pagers) must keep its Esc, so only the normal
   * buffer enters Normal. Returns true when the stroke was consumed.
   */
  enterNormalOnEscape(_event?: KeyboardEvent): boolean {
    if (this.isNormalMode()) return false
    const vim = this._options.vimModeService
    if (!vim.getEnabled() || !vim.isSurfaceEnabled('terminal')) return false
    const policy = this._options.escapeToNormal?.() ?? 'auto'
    if (policy === 'off') return false
    if (policy === 'double') {
      const now = Date.now()
      if (now - this._lastInsertEscapeAt > DOUBLE_ESCAPE_MS) {
        this._lastInsertEscapeAt = now
        return false
      }
      this._lastInsertEscapeAt = 0
      return this.enterNormalMode()
    }
    if (policy === 'auto' && this._options.target.buffer.active.type === 'alternate') {
      return false
    }
    return this.enterNormalMode()
  }

  /**
   * Escape back to insert. An active Visual selection (or a mouse selection) is
   * cleared first and Normal mode is kept — that is Vim's "Esc leaves visual mode"
   * step.
   */
  exitNormalMode(): boolean {
    if (!this.isNormalMode()) return false
    if (this._visual !== null || this._options.target.hasSelection()) {
      this.cancelSelection()
      this._state = INITIAL_VIM_STATE
      this.render()
      return false
    }
    this._state = INITIAL_VIM_STATE
    this._visual = null
    this._desiredColumn = null
    // Returning to Insert is a fresh command-input session for this focus. Re-arm
    // before setMode: it fires onDidChangeMode synchronously and TerminalInstance
    // calls syncInputMethod() from that event. Without the re-arm the Insert branch
    // is skipped, sync falls through to release(), and main restores the layout
    // saved before Normal (usually Chinese). The focus one-shot is governed by
    // autoSwitchInputMethodOnFocus alone; vim.autoSwitchInputMethod only gates the
    // Normal hold in syncInputMethod().
    this.armFocusSwitch()
    this._options.vimModeService.setMode(this._options.surfaceKey, INSERT_MODE)
    this.syncInputMethod()
    this._options.target.focus()
    this.render()
    return true
  }

  /** DOM focus entered the terminal (also: the window regained focus). */
  handleFocusIn(): void {
    const wasFocused = this._focused
    this._focused = true
    // A real arrival starts a new focus session. Landing in (or already being
    // in) the search box also starts one: when it hands focus back to xterm,
    // the one-shot runs then.
    if (!wasFocused || this.isSearchFocused()) this.armFocusSwitch()
    this.syncInputMethod()
  }

  /** Start a fresh Insert session: the next sync may run the one-shot English switch. */
  private armFocusSwitch(): void {
    this._focusSwitchArmed = true
    this._focusSwitchApplied = false
  }

  /** DOM focus left the terminal (also: the window lost focus, e.g. Alt+Tab). */
  handleFocusOut(): void {
    this._focused = false
    this._focusSwitchArmed = false
    this._focusSwitchApplied = false
    this.syncInputMethod()
  }

  /** Drop a Visual selection without leaving Normal mode. */
  cancelSelection(): void {
    this._visual = null
    this._state = { ...INITIAL_VIM_STATE, mode: 'normal' }
    this._options.target.clearSelection()
    this.render()
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.isNormalMode() || isImeKeyEvent(event)) return false
    if (this.isSearchFocused()) return false

    const plain = !event.ctrlKey && !event.altKey && !event.metaKey
    if (
      plain &&
      event.key === 'q' &&
      this._state.pending === null &&
      this._state.pendingOperator === null
    ) {
      consumeEvent(event)
      this.exitNormalMode()
      return true
    }

    // A mouse-made terminal selection is still a yank when `y` has nothing else
    // in flight: keep the familiar "select, then y" flow without giving up `yw`.
    if (
      plain &&
      event.key === 'y' &&
      this._visual === null &&
      this._state.count === 0 &&
      this._state.operatorCount === 0 &&
      this._state.pending === null &&
      this._state.pendingOperator === null &&
      this._options.target.hasSelection()
    ) {
      consumeEvent(event)
      void this.copyMouseSelection()
      return true
    }

    const result = reduceVimKey(this._state, toVimKeyInput(event), PREFIX_TABLES, {
      multiCursor: 'none',
      selectionCount: 1,
      flashEnabled: false,
    })
    this._state = result.state

    if (!result.handled) {
      this.reportPending()
      return false
    }

    consumeEvent(event)
    if (result.unsupported !== undefined) {
      this._options.vimModeService.reportUnsupportedKey(result.unsupported)
    }
    if (result.command !== null) {
      this.runCommand(result.command, result.register)
    } else {
      this.render()
    }
    return true
  }

  isAwaitingCharArg(): boolean {
    const kind = this._state.pending?.kind
    return (
      kind === 'find' ||
      kind === 'replace' ||
      kind === 'register' ||
      kind === 'surround-find' ||
      kind === 'surround-delimiter'
    )
  }

  takeCount(): number | undefined {
    if (isVisualMode(this._state.mode)) return undefined
    const count = this._state.count
    if (count > 0 || this._state.pending !== null || this._state.pendingOperator !== null) {
      this._state = INITIAL_VIM_STATE
      this.reportPending()
    }
    return count
  }

  getPendingHint(): IVimPendingHint | undefined {
    if (!this.isNormalMode()) return undefined
    return computeVimPendingHint(this._state)
  }

  releaseForEngine(): void {
    if (
      this._state.pending !== null ||
      this._state.pendingOperator !== null ||
      this._state.count > 0 ||
      this._state.operatorCount > 0
    ) {
      this._state = { ...INITIAL_VIM_STATE, mode: this._state.mode }
      this.reportPending()
      this.render()
    }
  }

  /** Move the virtual cursor by `amount * count` lines (positive = down). */
  moveCursorBy(amount: number, count = 1): void {
    const lines = amount * Math.max(1, count)
    if (lines === 0) return
    const origin = this.getCursor()
    this._desiredColumn =
      this._desiredColumn !== null && comparePositions(this._desiredColumn.at, origin) === 0
        ? { at: origin, column: this._desiredColumn.column }
        : { at: origin, column: origin.column }
    this.moveToLine(origin.line + lines)
  }

  /** Scroll the viewport only; the virtual cursor stays on its buffer line. */
  scrollViewportLines(amount: number, count = 1): void {
    const lines = amount * Math.max(1, count)
    if (lines === 0) return
    this._options.target.scrollLines(lines)
    this.afterViewportChange()
  }

  /** Move the cursor by half a page in `direction`. */
  scrollHalfPage(direction: 'up' | 'down', count = 1): void {
    const lines = Math.max(1, Math.floor(this._options.target.rows / 2)) * Math.max(1, count)
    this.moveCursorBy(direction === 'down' ? 1 : -1, lines)
  }

  /** Move the cursor by a full page in `direction`. */
  scrollPage(direction: 'up' | 'down', count = 1): void {
    const lines = Math.max(1, this._options.target.rows) * Math.max(1, count)
    this.moveCursorBy(direction === 'down' ? 1 : -1, lines)
  }

  scrollToTop(): void {
    this.moveToLine(1)
  }

  scrollToBottom(): void {
    this.moveToLine(this._bufferLength())
  }

  /** `NG`: jump the virtual cursor to buffer line `line` (1-based, clamped). */
  scrollToBufferLine(line: number): void {
    this.moveToLine(clamp(Math.floor(line), 1, this._bufferLength()))
  }

  /** Start a linewise Visual selection at the virtual cursor. */
  startSelection(): void {
    if (!this.isNormalMode()) return
    this._visual = {
      mode: 'visual-line',
      anchor: this._cursor,
      cursor: this._cursor,
    }
    this._state = { ...INITIAL_VIM_STATE, mode: 'visual-line' }
    this.render()
  }

  /** Copy the current Visual selection or mouse selection; false when nothing to copy. */
  async copySelection(): Promise<boolean> {
    if (this._visual !== null) {
      const selection = this._visual
      const target = visualOperatorRange(this._model(), selection)
      const start = clampNormalPosition(this._model(), orderedEnds(selection)[0])
      this.performYank(target, null)
      this.leaveVisual(start)
      return true
    }
    const target = this._options.target
    if (!target.hasSelection() || target.getSelection().length === 0) return false
    try {
      await this._options.copySelection(target)
    } catch {
      return false
    }
    target.clearSelection()
    return true
  }

  /** Mouse click: put the virtual cursor on the clicked buffer line / cell. */
  handleMouseClick(line: number, cell: number): void {
    if (!this.isNormalMode()) return
    const model = this._model()
    const next = clampNormalPosition(model, {
      line: clamp(line, 1, this._bufferLength()),
      column: model.columnForCell(line, Math.max(0, cell)),
    })
    this.leaveVisual(next)
    this._desiredColumn = null
    this._cursor = next
    this.revealCursor()
    this.render()
  }

  /**
   * Called after xterm parsed a write. When the cursor was on the last line and
   * the viewport was tracking output, follow the new last line; otherwise leave
   * the cursor where it is so reading history is not yanked around.
   */
  refreshAfterWrite(): void {
    if (!this.isNormalMode()) return
    const length = this._bufferLength()
    if (this._followOutput && length > this._lastLength) {
      this._cursor = { line: length, column: this._cursor.column }
      this._cursor = clampNormalPosition(this._model(), this._cursor)
    } else if (this._cursor.line > length) {
      this._cursor = clampNormalPosition(this._model(), this._cursor)
    }
    this._lastLength = length
    this.revealCursor()
    this.render()
  }

  /** Re-render after a theme / resize change. */
  refresh(): void {
    if (this.isNormalMode()) {
      this._cursor = clampNormalPosition(this._model(), this._cursor)
      if (this._visual !== null) {
        this._visual = {
          ...this._visual,
          cursor: clampNormalPosition(this._model(), this._visual.cursor),
        }
      }
    }
    this.render()
  }

  /** Detach from the view. The remembered mode is kept on purpose. */
  dispose(): void {
    this._visual = null
    this._state = INITIAL_VIM_STATE
    this._focused = false
    this._focusSwitchArmed = false
    this._focusSwitchApplied = false
    // The coarse mode is remembered across a panel <-> editor reparent; a
    // leftover Visual sub-mode would make the status bar claim VISUAL until the
    // remounted controller's first stroke.
    this._options.onSubModeChange?.('normal')
    this.syncInputMethod()
    this._options.overlay?.clear()
  }

  /**
   * A non-Esc key reached the shell. Under the `double` Esc policy only two
   * *consecutive* presses may enter Normal, so any other stroke breaks the pair.
   */
  noteInsertKey(key: string): void {
    if (key !== 'Escape') this._lastInsertEscapeAt = 0
  }

  // -- commands -------------------------------------------------------------

  private runCommand(command: VimCommand, register: string | null): void {
    switch (command.type) {
      case 'motion':
        this.runMotion(command.motion, command.count, command.char)
        return

      case 'goto-viewport-line':
        this.runViewportLine(command.at, command.count)
        return

      case 'scroll-viewport':
        this.scrollViewportLines(command.direction === 'down' ? 1 : -1, command.count)
        return

      case 'reveal-line':
        this.revealLine(command.at, command.line)
        return

      case 'operator':
        if (command.operator !== 'y') {
          this.refuseReadOnly(command.operator)
          return
        }
        this.runOperator(command, register)
        return

      case 'operator-textobject':
        if (command.operator !== 'y') {
          this.refuseReadOnly(`${command.operator}${command.around ? 'a' : 'i'}${command.object}`)
          return
        }
        this.runOperatorTextObject(command, register)
        return

      case 'linewise':
        if (command.operator !== 'y') {
          this.refuseReadOnly(`${command.operator}${command.operator}`)
          return
        }
        this.runLinewiseYank(command.count, register)
        return

      case 'visual-enter':
        this.enterVisual(command.mode)
        return

      case 'visual-exit':
        this.leaveVisual()
        return

      case 'visual-swap': {
        if (this._visual === null) return
        this._visual = {
          ...this._visual,
          anchor: this._visual.cursor,
          cursor: this._visual.anchor,
          eol: false,
        }
        this.revealCursor()
        this.render()
        return
      }

      case 'visual-reselect': {
        const remembered = this._lastVisual
        if (remembered === null || remembered.mode === 'visual-block') return
        this._visual = {
          mode: remembered.mode,
          anchor: clampNormalPosition(this._model(), remembered.anchor),
          cursor: clampNormalPosition(this._model(), remembered.cursor),
          ...(remembered.eol === true ? { eol: true } : {}),
        }
        this._state = { ...INITIAL_VIM_STATE, mode: remembered.mode }
        this.revealCursor()
        this.render()
        return
      }

      case 'visual-textobject': {
        if (this._visual === null) return
        const next = extendVisualByTextObject({
          lines: this._model(),
          selection: this._visual,
          object: command.object,
          around: command.around,
          count: command.count,
        })
        if (next === null) return
        this._visual = next
        this._state = { ...this._state, mode: next.mode }
        this.revealCursor()
        this.render()
        return
      }

      case 'visual-action': {
        if (this._visual === null) return
        if (command.action !== 'yank') {
          this.refuseReadOnly(command.action)
          return
        }
        const selection = this._visual
        const target = visualOperatorRange(this._model(), selection, {
          linewise: command.linewise === true,
          toEol: command.toEol === true,
        })
        const start = clampNormalPosition(this._model(), orderedEnds(selection)[0])
        this.performYank(target, register)
        this.leaveVisual(start)
        return
      }

      case 'context-menu':
        this._options.contextMenu?.(1)
        this.render()
        return

      case 'search-open':
        this._options.search?.open(command.direction, command.count)
        this.render()
        return

      case 'search-repeat':
        this._options.search?.repeat(command.reverse, command.count)
        this.render()
        return

      case 'search-word': {
        const word = this.wordUnderCursor()
        if (word !== '') this._options.search?.searchWord(word, command.direction, command.count)
        this.render()
        return
      }

      case 'search-highlight-clear':
        // Normal-mode Esc with nothing in flight: like the editor, only drop
        // the search highlight. Leaving Normal stays on `i` / `a` / `q`.
        this._options.search?.clear()
        this.render()
        return

      case 'exit-insert':
        this.exitNormalMode()
        return

      case 'enter-insert':
        this.exitNormalMode()
        return

      default:
        this._options.vimModeService.reportUnsupportedKey(this.unsupportedLabel(command))
        this.render()
    }
  }

  private runMotion(motion: VimMotion, count: number, char?: string): void {
    const model = this._model()
    const origin = this.getCursor()

    if (
      motion === 'pageDown' ||
      motion === 'pageUp' ||
      motion === 'halfPageDown' ||
      motion === 'halfPageUp'
    ) {
      const rows = Math.max(1, this._options.target.rows)
      const half = Math.max(1, Math.floor(rows / 2))
      const unit = motion === 'halfPageDown' || motion === 'halfPageUp' ? half : rows
      const delta =
        motion === 'pageDown' || motion === 'halfPageDown'
          ? unit * Math.max(1, count)
          : -unit * Math.max(1, count)
      const nextLine = clamp(origin.line + delta, 1, this._bufferLength())
      const want =
        this._desiredColumn !== null && comparePositions(this._desiredColumn.at, origin) === 0
          ? this._desiredColumn.column
          : origin.column
      const landed = clampNormalPosition(model, {
        line: nextLine,
        column: want === END_OF_LINE_COLUMN ? model.getLineContent(nextLine).length : want,
      })
      this._desiredColumn = { at: landed, column: want }
      this._cursor = landed
      this.revealCursor()
      this.render()
      return
    }

    if (
      char !== undefined &&
      (motion === 'f' || motion === 'F' || motion === 't' || motion === 'T')
    ) {
      this._lastFind = { motion, char }
    }

    const args: VimMotionArgs = {
      ...(char !== undefined ? { char } : {}),
      ...(this._lastFind !== null ? { lastFind: this._lastFind } : {}),
    }

    const lineVertical = motion === 'j' || motion === 'k' || motion === 'gj' || motion === 'gk'
    const rememberedWant =
      lineVertical &&
      this._desiredColumn !== null &&
      comparePositions(this._desiredColumn.at, origin) === 0
        ? this._desiredColumn.column
        : lineVertical
          ? origin.column
          : null

    const motionFrom =
      rememberedWant === null
        ? origin
        : {
            line: origin.line,
            column:
              rememberedWant === END_OF_LINE_COLUMN
                ? Math.max(1, model.getLineContent(origin.line).length)
                : rememberedWant,
          }

    const def = getVimMotion(motion)
    const target = def.resolve(
      {
        lines: model,
        from: motionFrom,
        screen: this._screenOps(),
        ...args,
      },
      count,
    )
    if (target === null) return

    const landed = clampNormalPosition(model, target)
    if (motion === '$') {
      this._desiredColumn = { at: landed, column: END_OF_LINE_COLUMN }
    } else if (rememberedWant !== null) {
      this._desiredColumn = { at: landed, column: rememberedWant }
    } else {
      this._desiredColumn = null
    }

    const nextEol = this._visual !== null && visualEolAfterMotion(this._visual.eol === true, motion)
    this.setCursorPosition(landed, nextEol)
  }

  private runViewportLine(at: 'top' | 'middle' | 'bottom', count: number): void {
    const active = this._options.target.buffer.active
    const rows = Math.max(1, this._options.target.rows)
    const top = active.viewportY
    const bottom = Math.min(this._bufferLength() - 1, active.viewportY + rows - 1)
    let line: number
    if (at === 'top') {
      line = top + Math.max(0, count - 1)
    } else if (at === 'bottom') {
      line = bottom - Math.max(0, count - 1)
    } else {
      line = Math.floor((top + bottom) / 2)
    }
    const lineNumber = clamp(line + 1, 1, this._bufferLength())
    const text = this._model().getLineContent(lineNumber)
    this._desiredColumn = null
    this._cursor = { line: lineNumber, column: firstNonBlankColumn(text) }
    this.revealCursor()
    this.render()
  }

  private revealLine(at: 'top' | 'center' | 'bottom', line: number | null): void {
    const targetLine = clamp(line ?? this.getCursor().line, 1, this._bufferLength())
    const rows = Math.max(1, this._options.target.rows)
    const offset = at === 'top' ? 0 : at === 'bottom' ? rows - 1 : Math.floor(rows / 2)
    this._options.target.scrollToLine(Math.max(0, targetLine - 1 - offset))
    if (line !== null) {
      this._cursor = clampNormalPosition(this._model(), {
        line: targetLine,
        column: this._cursor.column,
      })
    }
    this.afterViewportChange()
  }

  private runOperator(
    command: Extract<VimCommand, { type: 'operator' }>,
    register: string | null,
  ): void {
    if (
      command.char !== undefined &&
      (command.motion === 'f' ||
        command.motion === 'F' ||
        command.motion === 't' ||
        command.motion === 'T')
    ) {
      this._lastFind = { motion: command.motion, char: command.char }
    }
    const args: VimMotionArgs = {
      ...(command.char !== undefined ? { char: command.char } : {}),
      ...(this._lastFind !== null ? { lastFind: this._lastFind } : {}),
    }
    const target = resolveOperatorRange(
      this._model(),
      this._cursor,
      command.motion,
      command.count,
      'y',
      args,
      this._screenOps(),
    )
    if (target === null) return
    this.performYank(target, register)
    this._cursor = clampNormalPosition(this._model(), {
      line: target.range.startLineNumber,
      column: target.range.startColumn,
    })
    this.render()
  }

  private runOperatorTextObject(
    command: Extract<VimCommand, { type: 'operator-textobject' }>,
    register: string | null,
  ): void {
    const model = this._model()
    const resolved = getVimTextObject(command.object).resolve({
      lines: model,
      cursor: this._cursor,
      around: command.around,
      count: command.count,
    })
    if (resolved === null) return
    const target: VimOperatorRange = resolved.linewise
      ? linewiseOperatorRange(model, resolved.start.line, resolved.end.line)
      : {
          range: {
            startLineNumber: resolved.start.line,
            startColumn: resolved.start.column,
            endLineNumber: resolved.end.line,
            endColumn: resolved.end.column,
          },
          linewise: false,
          startLine: resolved.start.line,
          endLine: resolved.end.line,
        }
    this.performYank(target, register)
    this._cursor = clampNormalPosition(model, resolved.start)
    this.render()
  }

  private runLinewiseYank(count: number, register: string | null): void {
    const model = this._model()
    const endLine = this._cursor.line + Math.max(1, count) - 1
    const target = linewiseOperatorRange(model, this._cursor.line, endLine)
    this.performYank(target, register)
    this.render()
  }

  private enterVisual(mode: VimVisualMode): void {
    if (mode === 'visual-block') {
      this._state = { ...INITIAL_VIM_STATE, mode: this._visual?.mode ?? 'normal' }
      this._options.vimModeService.reportUnsupportedKey('ctrl+v')
      this.render()
      return
    }
    const current = mode === 'visual-line' ? 'visual-line' : 'visual'
    if (this._visual !== null) {
      this._visual = { ...this._visual, mode: current }
    } else {
      const at = clampNormalPosition(this._model(), this._cursor)
      this._visual = { mode: current, anchor: at, cursor: at }
    }
    this._state = { ...this._state, mode: current }
    this.render()
  }

  private leaveVisual(nextCursor?: VimPosition): void {
    if (this._visual !== null) this._lastVisual = this._visual
    const target = nextCursor ?? this._visual?.cursor ?? this._cursor
    this._visual = null
    this._state = { ...INITIAL_VIM_STATE, mode: 'normal' }
    this._cursor = clampNormalPosition(this._model(), target)
    this._options.target.clearSelection()
    this.render()
  }

  private setCursorPosition(next: VimPosition, keepEol = false): void {
    const model = this._model()
    const clamped = clampNormalPosition(model, next)
    if (this._visual !== null) {
      this._visual = { ...this._visual, cursor: clamped, eol: keepEol }
    } else {
      this._cursor = clamped
    }
    this.revealCursor()
    this.render()
  }

  private moveToLine(line: number): void {
    const model = this._model()
    const targetLine = clamp(Math.floor(line), 1, this._bufferLength())
    let column = this._cursor.column
    if (this._desiredColumn !== null) {
      column =
        this._desiredColumn.column === END_OF_LINE_COLUMN
          ? model.getLineContent(targetLine).length
          : this._desiredColumn.column
    }
    const landed = clampNormalPosition(model, { line: targetLine, column })
    if (this._visual !== null) {
      this._visual = { ...this._visual, cursor: landed }
    } else {
      this._cursor = landed
    }
    this._desiredColumn = { at: landed, column }
    this.revealCursor()
    this.render()
  }

  private performYank(target: VimOperatorRange, register: string | null): void {
    const text = operatorText(this._model(), target)
    if (text === '' && !target.linewise) return
    const stored = setVimRegister({ text, linewise: target.linewise }, register, 'yank')
    if (stored === null) return
    const useClipboard = this._options.readUseSystemClipboard?.() ?? true
    if (isVimClipboardRegister(register) || (register === null && useClipboard)) {
      void Promise.resolve(this._options.writeClipboard?.(stored.text)).catch(() => {})
    }
    if (this._options.readYankFeedback?.() === false) return
    const yank = createVimYankEvent(stored, register, [target])
    this._options.vimModeService.reportYank({
      text: yank.text,
      register: yank.register,
      lineCount: yank.lineCount,
      charCount: yank.charCount,
      surfaceKey: this._options.surfaceKey,
    })
    this._pendingYankTarget = target
  }

  private async copyMouseSelection(): Promise<void> {
    const target = this._options.target
    if (!target.hasSelection()) return
    const text = target.getSelection()
    if (text.length === 0) return
    if (this._options.readYankFeedback?.() !== false) {
      // The native selection is gone, so there is no highlight range; the text went
      // straight to the system clipboard, which is Vim's `"*` register.
      const yank = createVimYankEventFromRanges({ text, linewise: false }, '*', [])
      this._options.vimModeService.reportYank({
        text: yank.text,
        register: yank.register,
        lineCount: yank.lineCount,
        charCount: yank.charCount,
        surfaceKey: this._options.surfaceKey,
      })
    }
    await Promise.resolve(this._options.writeClipboard?.(text)).catch(() => {})
    target.clearSelection()
    this.render()
  }

  private wordUnderCursor(): string {
    // Share Vim's keyword definition with the editor core (`*` / `#` use the
    // same `[A-Za-z0-9_$]` class there).
    return findVimWordAtCursor(this._model(), this._cursor)?.word ?? ''
  }

  private refuseReadOnly(key: string): void {
    this._options.vimModeService.reportUnsupportedKey(key)
    if (this._visual !== null) {
      this._state = { ...INITIAL_VIM_STATE, mode: this._visual.mode }
    } else {
      this._state = { ...INITIAL_VIM_STATE, mode: 'normal' }
    }
    this.render()
  }

  private unsupportedLabel(command: VimCommand): string {
    return UNSUPPORTED_LABELS[command.type] ?? command.type
  }

  // -- state / view helpers -------------------------------------------------

  private _model(): TerminalTextModel {
    return new TerminalTextModel(this._options.target.buffer.active)
  }

  private _bufferLength(): number {
    return Math.max(1, this._options.target.buffer.active.length)
  }

  private _initialCursor(): VimPosition {
    const active = this._options.target.buffer.active
    const length = Math.max(1, active.length)
    const line = clamp(active.baseY + active.cursorY + 1, 1, length)
    const model = this._model()
    const column = line > length ? 1 : model.columnForCell(line, Math.max(0, active.cursorX))
    return clampNormalPosition(model, { line, column })
  }

  private _screenOps(): VimScreenOps {
    const target = this._options.target
    return {
      advanceRows: (line, delta, steps) => clamp(line + delta * steps, 1, this._bufferLength()),
      pageRows: () => Math.max(1, target.rows),
      wrapsLines: () => false,
    }
  }

  private revealCursor(): void {
    const cursor = this.getCursor()
    this._revealLine(cursor.line)
  }

  private _revealLine(lineNumber: number): void {
    const rows = Math.max(1, this._options.target.rows)
    const index = lineNumber - 1
    const active = this._options.target.buffer.active
    const top = active.viewportY
    const bottom = top + rows - 1
    if (index < top) this._options.target.scrollToLine(index)
    else if (index > bottom) this._options.target.scrollToLine(index - rows + 1)
  }

  private afterViewportChange(): void {
    this._followOutput = false
    this.render()
  }

  private reportPending(): void {
    const text = formatPendingKeys(this._state)
    if (text === this._lastReportedPending) return
    this._lastReportedPending = text
    this._options.onPendingKeysChange?.(text)
  }

  private render(): void {
    if (!this.isNormalMode()) {
      this._pendingYankTarget = null
      this._options.overlay?.clear()
      this.reportPending()
      return
    }
    const model = this._model()
    const active = this._options.target.buffer.active
    const length = Math.max(1, active.length)
    const atBottom = active.viewportY + Math.max(1, this._options.target.rows) >= length
    this._followOutput = this.getCursor().line >= length && atBottom
    this._options.overlay?.render(this.getCursor(), this._state.mode, this._visual, model)
    const pendingYank = this._pendingYankTarget
    this._pendingYankTarget = null
    if (pendingYank !== null) this._options.overlay?.flashYank?.(pendingYank, model)
    this.reportPending()
    this._options.onSubModeChange?.(this._state.mode)
  }

  /** Re-derive the input method from mode + focus + config; idempotent. */
  syncInputMethod(): void {
    const service = this._options.inputMethodService
    if (service === undefined) return

    // Normal mode: keep the window-wide English hold. Entering Normal ends the
    // focus one-shot; exitNormalMode() re-arms it for the next Insert session.
    if (this._focused && !this.isSearchFocused() && this.isNormalMode()) {
      this._focusSwitchArmed = false
      this._focusSwitchApplied = false
      if (this._options.autoSwitchInputMethod?.() !== false) {
        requestInputMethod(this, service, 'english')
      } else {
        releaseInputMethod(this, service)
      }
      return
    }

    // Focused Insert: switch once, then drop the hold so the user can switch
    // back by hand. Runs on focus arrival and when leaving Normal; later syncs
    // in the same Insert session must not repeat or release.
    if (
      this._focused &&
      !this.isSearchFocused() &&
      !this.isNormalMode() &&
      this._focusSwitchArmed &&
      this._options.autoSwitchInputMethodOnFocus?.() === true
    ) {
      if (!this._focusSwitchApplied) {
        this._focusSwitchApplied = true
        requestInputMethod(this, service, 'english')
        suspendInputMethod(this, service, { preserveUserChoice: true })
      }
      return
    }

    this._focusSwitchApplied = false
    releaseInputMethod(this, service)
  }
}
