/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Read-only single-card Vim controller. Reuses the editor's pure reducer,
 *  motions, word motions, text objects, Visual range math and register store
 *  over a `DomCardTextModel`, driving native DOM `Selection` + `CardVimOverlay`.
 *--------------------------------------------------------------------------------------------*/

import {
  getOwnerWindow,
  isContextMenuKey,
  type IVimPendingHint,
} from '@universe-editor/workbench-ui'
import { consumeEvent, isImeKeyEvent, toVimKeyInput } from '../../editor/vim/vimKeyUtils.js'
import { PREFIX_TABLES, formatPendingKeys, reduceVimKey } from '../../editor/vim/vimKeymap.js'
import {
  clampNormalPosition,
  createPlainScreenOps,
  getVimMotion,
} from '../../editor/vim/vimMotions.js'
import {
  linewiseOperatorRange,
  operatorText,
  resolveOperatorRange,
  type VimOperatorRange,
} from '../../editor/vim/vimOperators.js'
import { computeVimPendingHint } from '../../editor/vim/vimPendingHints.js'
import { isVimClipboardRegister, setVimRegister } from '../../editor/vim/vimRegisters.js'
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
import { createVimYankEvent } from '../../editor/vim/vimYank.js'
import type { IVimYankSummary } from '../../../services/vim/vimYankFeedback.js'
import {
  createCardFlashSession,
  type CardFlashConfig,
  type CardFlashSpec,
} from './cardFlashSession.js'
import { createCardVimOverlay, type CardVimOverlay } from './cardVimOverlay.js'
import { buildDomCardTextModel, type DomCardTextModel } from './domCardTextModel.js'
import type { FlashTarget } from '../../editor/vim/flash/flashTypes.js'

export type CardVimEntryMode = 'normal' | 'jump' | 'visual' | 'visual-line'

export interface CardContextMenuAnchor {
  readonly cardKey: string
  readonly position: VimPosition
  readonly targetElement: HTMLElement
  readonly clientX: number
  readonly clientY: number
  readonly selectedText: string
}

export interface CardVimControllerOptions {
  readonly scrollContainer: HTMLElement
  readonly surfaceKey: () => string
  readonly readFlashConfig: () => CardFlashConfig
  readonly readUseSystemClipboard?: () => boolean
  readonly writeClipboard: (text: string) => void | Promise<void>
  /** A yank actually wrote a register; the host forwards it to `IVimModeService.reportYank`. */
  readonly onYank?: (summary: IVimYankSummary) => void
  /** Reads `vim.yankFeedback`; defaults to enabled when omitted. */
  readonly readYankFeedback?: () => boolean
  readonly onPendingKeysChange?: (keys: string) => void
  readonly onUnsupportedKey?: (key: string) => void
  readonly onSubModeChange?: (mode: VimMode, surfaceKey: string) => void
  readonly onActiveChange?: (active: boolean, cardKey: string | null) => void
  readonly onRequestContextMenu?: (anchor: CardContextMenuAnchor) => boolean
}

export interface CardVimExitOptions {
  readonly clearSelection?: boolean
  readonly focusContainer?: boolean
}

export interface CardVimController {
  readonly active: boolean
  readonly cardKey: string | null
  readonly mode: VimMode
  readonly cursor: VimPosition
  readonly visual: VimVisualSelection | null
  readonly flashActive: boolean
  enter(cardKey: string, cardRoot: HTMLElement, entryMode: CardVimEntryMode): boolean
  exit(options?: CardVimExitOptions): void
  handleKeyDown(event: KeyboardEvent): boolean
  isAwaitingCharArg(): boolean
  isTextInputFocused(): boolean
  releaseForEngine(): void
  takeCount(): number | undefined
  getPendingHint(): IVimPendingHint | undefined
  getSelectedText(): string
  notifyContextMenuOpened(): void
  notifyContextMenuClosed(restoreFocus: boolean): void
  syncViewport(): void
  refreshModel(): void
  dispose(): void
}

const SCROLL_STEP_PX = 22
const REVEAL_MARGIN_PX = 16
const DEFAULT_PAGE_LINES = 20
// `$` in Normal mode: a sentinel the next vertical motion resolves against the
// target line's own end (matches the editor controller's private constant).
const END_OF_LINE_COLUMN = Number.MAX_SAFE_INTEGER

export function createCardVimController(options: CardVimControllerOptions): CardVimController {
  let activeCardKey: string | null = null
  let model: DomCardTextModel | null = null
  let state: VimState = INITIAL_VIM_STATE
  let cursor: VimPosition = { line: 1, column: 1 }
  let desiredColumn: { readonly at: VimPosition; readonly column: number } | null = null
  let visual: VimVisualSelection | null = null
  let pendingYankTarget: VimOperatorRange | null = null
  let lastFind: { readonly motion: VimFindMotion; readonly char: string } | null = null
  let lastReportedPending = ''
  let preservedMenuRange: Range | null = null
  let menuOpen = false
  let disposed = false

  const lastCursorByCard = new Map<string, VimPosition>()
  const lastVisualByCard = new Map<string, VimVisualSelection>()

  const overlay: CardVimOverlay = createCardVimOverlay(options.scrollContainer, {
    onInput: (value) => flash.handlePromptInput(value),
    onKeyDown: (event) => {
      flash.handlePromptKey(event)
    },
    onBlur: () => flash.onPromptBlur(),
  })

  const restoreContainerFocus = (): void => {
    if (disposed) return
    options.scrollContainer.focus({ preventScroll: true })
  }

  const flash = createCardFlashSession({
    getModel: () => model,
    getOverlay: () => overlay,
    readConfig: options.readFlashConfig,
    restoreFocus: restoreContainerFocus,
    onPick: handleFlashPick,
    onCancel: () => {
      renderState()
    },
  })

  const isActive = (): boolean => !disposed && activeCardKey !== null && model !== null

  const getActiveCursor = (): VimPosition => (visual !== null ? visual.cursor : cursor)

  const getSelectionObject = (): Selection | null => {
    const win = getOwnerWindow(options.scrollContainer)
    return win?.getSelection() ?? options.scrollContainer.ownerDocument.getSelection()
  }

  const computeVisualDomRange = (): Range | null => {
    if (model === null || visual === null) return null
    if (visual.mode === 'visual-line') {
      const startLine = Math.min(visual.anchor.line, visual.cursor.line)
      const endLine = Math.max(visual.anchor.line, visual.cursor.line)
      return model.toDomRange({
        startLineNumber: startLine,
        startColumn: 1,
        endLineNumber: endLine,
        endColumn: model.getLineContent(endLine).length + 1,
      })
    }
    const opRange = visualOperatorRange(model, visual)
    return model.toDomRange(opRange.range)
  }

  const applyDomRange = (range: Range | null): void => {
    const sel = getSelectionObject()
    if (!sel) return
    try {
      sel.removeAllRanges()
      if (range !== null) sel.addRange(range)
    } catch {
      /* detached range in teardown */
    }
  }

  const syncDomSelection = (): void => {
    if (visual !== null && model !== null) {
      const domRange = computeVisualDomRange()
      if (menuOpen && domRange !== null) {
        preservedMenuRange = domRange.cloneRange()
      }
      applyDomRange(domRange)
      return
    }
    if (!menuOpen) {
      applyDomRange(null)
    }
  }

  const reportPending = (): void => {
    const text = isActive() ? formatPendingKeys(state) : ''
    if (text === lastReportedPending) return
    lastReportedPending = text
    options.onPendingKeysChange?.(text)
  }

  const reportSubMode = (): void => {
    const modeToReport: VimMode = isActive() ? state.mode : 'normal'
    options.onSubModeChange?.(modeToReport, options.surfaceKey())
  }

  const renderState = (): void => {
    if (!isActive() || model === null) {
      pendingYankTarget = null
      overlay.hideAll()
      reportPending()
      return
    }
    overlay.clearYankHighlight()
    const activePos = getActiveCursor()
    if (activeCardKey !== null) {
      lastCursorByCard.set(activeCardKey, activePos)
    }
    syncDomSelection()
    overlay.renderCursor(model, activePos, state.mode)
    const pending = pendingYankTarget
    pendingYankTarget = null
    if (pending !== null) overlay.renderYankHighlight(model, pending)
    reportPending()
    reportSubMode()
  }

  const revealPositionIfNeeded = (pos: VimPosition): void => {
    if (model === null) return
    const vp = options.scrollContainer.getBoundingClientRect()
    if (vp.height <= 0) return
    const rect = model.getCharRect(pos)
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return
    const topLimit = vp.top + REVEAL_MARGIN_PX
    const bottomLimit = vp.bottom - REVEAL_MARGIN_PX
    const rectBottom = rect.top + rect.height
    if (rect.top < topLimit) {
      options.scrollContainer.scrollTop = Math.max(
        0,
        options.scrollContainer.scrollTop - (topLimit - rect.top),
      )
    } else if (rectBottom > bottomLimit) {
      options.scrollContainer.scrollTop += rectBottom - bottomLimit
    }
  }

  const setCursorPosition = (next: VimPosition, keepEol = false): void => {
    if (model === null) return
    const clamped = clampNormalPosition(model, next)
    if (visual !== null) {
      visual = {
        ...visual,
        cursor: clamped,
        // Overwrite rather than only adding `true`: a previous `$` must be
        // dropped by the next motion, otherwise `v$w` keeps the line break.
        eol: keepEol,
      }
    } else {
      cursor = clamped
    }
    revealPositionIfNeeded(clamped)
    renderState()
  }

  const performYank = (target: VimOperatorRange, register: string | null): void => {
    if (model === null) return
    const text = operatorText(model, target)
    if (text === '' && !target.linewise) return
    const stored = setVimRegister({ text, linewise: target.linewise }, register, 'yank')
    if (stored === null) return
    const useClipboard = options.readUseSystemClipboard?.() ?? true
    if (isVimClipboardRegister(register) || (register === null && useClipboard)) {
      void Promise.resolve(options.writeClipboard(stored.text)).catch(() => {
        /* clipboard errors are handled by caller */
      })
    }
    if (options.readYankFeedback?.() === false) return
    const yank = createVimYankEvent(stored, register, [target])
    options.onYank?.({
      text: yank.text,
      register: yank.register,
      lineCount: yank.lineCount,
      charCount: yank.charCount,
      surfaceKey: options.surfaceKey(),
    })
    pendingYankTarget = target
  }

  function handleFlashPick(target: FlashTarget, picked: CardFlashSpec): void {
    if (!isActive() || model === null || !model.isConnected()) return
    const landing = clampNormalPosition(model, {
      line: target.line,
      column: target.landingColumn,
    })
    if (picked.mode === 'remote') {
      if (picked.operator === 'y') {
        const endCol = Math.max(1, target.column + Math.max(1, target.length) - 1)
        const endPos = clampNormalPosition(model, { line: target.line, column: endCol })
        const [start, end] =
          comparePositions(picked.origin, endPos) <= 0
            ? [picked.origin, endPos]
            : [endPos, picked.origin]
        const opRange: VimOperatorRange = {
          range: {
            startLineNumber: start.line,
            startColumn: start.column,
            endLineNumber: end.line,
            endColumn: Math.min(model.getLineContent(end.line).length + 1, end.column + 1),
          },
          linewise: false,
          startLine: start.line,
          endLine: end.line,
        }
        performYank(opRange, picked.register ?? null)
      } else if (picked.operator !== undefined) {
        options.onUnsupportedKey?.(`${picked.operator}r`)
      }
      renderState()
      return
    }
    desiredColumn = null
    if (visual !== null) {
      visual = { ...visual, cursor: landing }
    } else {
      cursor = landing
    }
    revealPositionIfNeeded(landing)
    renderState()
  }

  const leaveVisual = (nextCursor?: VimPosition): void => {
    if (visual !== null && activeCardKey !== null) {
      lastVisualByCard.set(activeCardKey, visual)
    }
    const targetCursor = nextCursor ?? (visual !== null ? visual.cursor : cursor)
    visual = null
    state = { ...INITIAL_VIM_STATE, mode: 'normal' }
    if (model !== null) {
      cursor = clampNormalPosition(model, targetCursor)
    }
    renderState()
  }

  const estimateVisiblePageLines = (): number => {
    if (model === null) return DEFAULT_PAGE_LINES
    const vp = overlay.syncViewport(model.root)
    if (vp.bottom <= vp.top) return DEFAULT_PAGE_LINES
    const ranges = model.getVisibleLineRanges(vp)
    let total = 0
    for (const r of ranges) {
      total += Math.max(0, r.endLineNumber - r.startLineNumber + 1)
    }
    return Math.max(2, total || Math.floor((vp.bottom - vp.top) / SCROLL_STEP_PX))
  }

  const runMotion = (motion: VimMotion, count: number, char?: string): void => {
    if (model === null) return
    const origin = getActiveCursor()

    if (
      motion === 'pageDown' ||
      motion === 'pageUp' ||
      motion === 'halfPageDown' ||
      motion === 'halfPageUp'
    ) {
      const pageLines = estimateVisiblePageLines()
      const unit =
        motion === 'halfPageDown' || motion === 'halfPageUp'
          ? Math.max(1, Math.floor(pageLines / 2))
          : Math.max(1, pageLines - 2)
      const steps = Math.max(1, count) * unit
      const delta = motion === 'pageDown' || motion === 'halfPageDown' ? steps : -steps
      const nextLine = Math.max(1, Math.min(model.getLineCount(), origin.line + delta))
      const want =
        desiredColumn !== null && comparePositions(desiredColumn.at, origin) === 0
          ? desiredColumn.column
          : origin.column
      const landed = clampNormalPosition(model, {
        line: nextLine,
        column: want === END_OF_LINE_COLUMN ? model.getLineContent(nextLine).length + 1 : want,
      })
      desiredColumn = { at: landed, column: want }
      setCursorPosition(
        landed,
        visual !== null && visualEolAfterMotion(visual.eol === true, motion),
      )
      return
    }

    if (
      char !== undefined &&
      (motion === 'f' || motion === 'F' || motion === 't' || motion === 'T')
    ) {
      lastFind = { motion, char }
    }

    const args: VimMotionArgs = {
      ...(char !== undefined ? { char } : {}),
      ...(lastFind !== null ? { lastFind } : {}),
    }

    const lineVertical = motion === 'j' || motion === 'k' || motion === 'gj' || motion === 'gk'
    const rememberedWant =
      lineVertical && desiredColumn !== null && comparePositions(desiredColumn.at, origin) === 0
        ? desiredColumn.column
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
        screen: createPlainScreenOps(model),
        ...args,
      },
      count,
    )
    if (target === null) return

    const landed = clampNormalPosition(model, target)
    if (motion === '$') {
      desiredColumn = { at: landed, column: END_OF_LINE_COLUMN }
    } else if (rememberedWant !== null) {
      desiredColumn = { at: landed, column: rememberedWant }
    } else {
      desiredColumn = null
    }

    const nextEol = visual !== null && visualEolAfterMotion(visual.eol === true, motion)
    setCursorPosition(landed, nextEol)
  }

  const openContextMenu = (): boolean => {
    if (!isActive() || model === null || activeCardKey === null) return false
    const anchorPos: VimPosition =
      visual !== null
        ? visual.mode === 'visual-line'
          ? { line: orderedEnds(visual)[0].line, column: 1 }
          : orderedEnds(visual)[0]
        : cursor
    const targetElement = model.getElementAt(anchorPos) ?? model.root
    const charRect = model.getCharRect(anchorPos)
    const elRect = targetElement.getBoundingClientRect()
    const clientX = charRect ? charRect.left : elRect.left
    const clientY = charRect
      ? charRect.top + charRect.height
      : elRect.top + Math.min(elRect.height, 20)

    const domRange = visual !== null ? computeVisualDomRange() : null
    preservedMenuRange = domRange ? domRange.cloneRange() : null

    const selectedText = getSelectedText()
    const opened =
      options.onRequestContextMenu?.({
        cardKey: activeCardKey,
        position: anchorPos,
        targetElement,
        clientX,
        clientY,
        selectedText,
      }) === true

    if (!opened) {
      preservedMenuRange = null
      options.onUnsupportedKey?.('m')
    }
    return opened
  }

  const refuseReadOnly = (keyLabel: string): void => {
    // Visual actions reset the reducer mode to `normal`. Restore it so the
    // selection (and the `y` that *is* allowed) survives the refusal.
    if (visual !== null) {
      state = { ...INITIAL_VIM_STATE, mode: visual.mode }
      renderState()
    } else if (state.mode !== 'normal') {
      state = { ...INITIAL_VIM_STATE, mode: 'normal' }
      renderState()
    }
    options.onUnsupportedKey?.(keyLabel)
  }

  const runCommand = (command: VimCommand, register: string | null): void => {
    if (!isActive() || model === null) return

    switch (command.type) {
      case 'motion':
        runMotion(command.motion, command.count, command.char)
        return

      case 'goto-viewport-line': {
        const vp = overlay.syncViewport(model.root)
        const visible = model.getVisibleLineRanges(vp)
        const topLine = visible[0]?.startLineNumber ?? 1
        const bottomLine = visible[visible.length - 1]?.endLineNumber ?? model.getLineCount()
        let targetLine: number
        if (command.at === 'top') {
          targetLine = Math.min(bottomLine, topLine + Math.max(0, command.count - 1))
        } else if (command.at === 'bottom') {
          targetLine = Math.max(topLine, bottomLine - Math.max(0, command.count - 1))
        } else {
          targetLine = Math.floor((topLine + bottomLine) / 2)
        }
        desiredColumn = null
        const firstNonBlank = model.getLineContent(targetLine).search(/\S/)
        setCursorPosition({
          line: targetLine,
          column: firstNonBlank >= 0 ? firstNonBlank + 1 : 1,
        })
        return
      }

      case 'scroll-viewport': {
        const delta =
          (command.direction === 'down' ? 1 : -1) * Math.max(1, command.count) * SCROLL_STEP_PX
        options.scrollContainer.scrollTop = Math.max(0, options.scrollContainer.scrollTop + delta)
        renderState()
        return
      }

      case 'reveal-line': {
        const activePos = getActiveCursor()
        const vp = options.scrollContainer.getBoundingClientRect()
        const rect = model.getCharRect(activePos)
        if (vp.height > 0 && rect) {
          if (command.at === 'top') {
            options.scrollContainer.scrollTop += rect.top - (vp.top + REVEAL_MARGIN_PX)
          } else if (command.at === 'bottom') {
            options.scrollContainer.scrollTop +=
              rect.top + rect.height - (vp.bottom - REVEAL_MARGIN_PX)
          } else {
            options.scrollContainer.scrollTop +=
              rect.top + rect.height / 2 - (vp.top + vp.height / 2)
          }
        }
        renderState()
        return
      }

      case 'visual-enter': {
        if (command.mode === 'visual-block') {
          state = {
            ...INITIAL_VIM_STATE,
            mode: visual !== null ? visual.mode : 'normal',
          }
          options.onUnsupportedKey?.('ctrl+v')
          renderState()
          return
        }
        const nextMode: Exclude<VimVisualMode, 'visual-block'> = command.mode
        if (visual !== null) {
          visual = { ...visual, mode: nextMode }
        } else {
          const at = clampNormalPosition(model, cursor)
          visual = { mode: nextMode, anchor: at, cursor: at }
        }
        state = { ...state, mode: nextMode }
        renderState()
        return
      }

      case 'visual-exit':
        leaveVisual()
        return

      case 'visual-swap': {
        if (visual === null) return
        visual = {
          ...visual,
          anchor: visual.cursor,
          cursor: visual.anchor,
          eol: false,
        }
        revealPositionIfNeeded(visual.cursor)
        renderState()
        return
      }

      case 'visual-reselect': {
        if (activeCardKey === null) return
        const remembered = lastVisualByCard.get(activeCardKey)
        if (!remembered || remembered.mode === 'visual-block') return
        if (visual !== null) {
          lastVisualByCard.set(activeCardKey, visual)
        }
        visual = {
          mode: remembered.mode,
          anchor: clampNormalPosition(model, remembered.anchor),
          cursor: clampNormalPosition(model, remembered.cursor),
          ...(remembered.eol === true ? { eol: true } : {}),
        }
        state = { ...INITIAL_VIM_STATE, mode: remembered.mode }
        revealPositionIfNeeded(visual.cursor)
        renderState()
        return
      }

      case 'visual-textobject': {
        if (visual === null) return
        const next = extendVisualByTextObject({
          lines: model,
          selection: visual,
          object: command.object,
          around: command.around,
          count: command.count,
        })
        if (next === null) return
        visual = next
        state = { ...state, mode: next.mode }
        revealPositionIfNeeded(next.cursor)
        renderState()
        return
      }

      case 'visual-action': {
        if (visual === null) return
        if (command.action !== 'yank') {
          refuseReadOnly(command.action)
          return
        }
        const selection = visual
        const target = visualOperatorRange(model, selection, {
          linewise: command.linewise === true,
          toEol: command.toEol === true,
        })
        const startPos = clampNormalPosition(model, orderedEnds(selection)[0])
        performYank(target, register)
        leaveVisual(startPos)
        return
      }

      case 'operator': {
        if (command.operator !== 'y') {
          refuseReadOnly(command.operator)
          return
        }
        if (
          command.char !== undefined &&
          (command.motion === 'f' ||
            command.motion === 'F' ||
            command.motion === 't' ||
            command.motion === 'T')
        ) {
          lastFind = { motion: command.motion, char: command.char }
        }
        const args: VimMotionArgs = {
          ...(command.char !== undefined ? { char: command.char } : {}),
          ...(lastFind !== null ? { lastFind } : {}),
        }
        const target = resolveOperatorRange(model, cursor, command.motion, command.count, 'y', args)
        if (target === null) return
        performYank(target, register)
        cursor = clampNormalPosition(model, {
          line: target.range.startLineNumber,
          column: target.range.startColumn,
        })
        renderState()
        return
      }

      case 'operator-textobject': {
        if (command.operator !== 'y') {
          refuseReadOnly(`${command.operator}${command.around ? 'a' : 'i'}${command.object}`)
          return
        }
        const objDef = getVimTextObject(command.object)
        const resolved = objDef.resolve({
          lines: model,
          cursor,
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
        performYank(target, register)
        cursor = clampNormalPosition(model, resolved.start)
        renderState()
        return
      }

      case 'linewise': {
        if (command.operator !== 'y') {
          refuseReadOnly(`${command.operator}${command.operator}`)
          return
        }
        const endLine = cursor.line + Math.max(1, command.count) - 1
        const target = linewiseOperatorRange(model, cursor.line, endLine)
        performYank(target, register)
        renderState()
        return
      }

      case 'flash-jump': {
        const started = flash.start({
          mode: 'jump',
          origin: getActiveCursor(),
          count: command.count,
          visual: visual !== null,
        })
        if (!started) {
          options.onUnsupportedKey?.('s')
        }
        return
      }

      case 'flash-operator': {
        if (command.operator !== 'y') {
          refuseReadOnly(`${command.operator}r`)
          return
        }
        // `command.count` is already `operatorCount × count` (vimKeymap's
        // `effectiveCount`); multiplying again would square the operator count.
        const started = flash.start({
          mode: 'remote',
          origin: cursor,
          count: Math.max(1, command.count || 1),
          operator: 'y',
          register,
        })
        if (!started) {
          options.onUnsupportedKey?.('yr')
        }
        return
      }

      case 'context-menu':
        openContextMenu()
        return

      case 'search-highlight-clear':
        // Idle Escape in card Normal mode exits back to the chat timeline list surface.
        exit({ clearSelection: true, focusContainer: true })
        return

      default:
        refuseReadOnly(unsupportedLabelFor(command))
        return
    }
  }

  const chooseInitialCursor = (cardKey: string, nextModel: DomCardTextModel): VimPosition => {
    const remembered = lastCursorByCard.get(cardKey)
    const vp = overlay.syncViewport(nextModel.root)
    const visible = nextModel.getVisibleLineRanges(vp)
    if (remembered !== undefined) {
      const clamped = clampNormalPosition(nextModel, remembered)
      if (
        vp.bottom <= vp.top ||
        visible.some((r) => clamped.line >= r.startLineNumber && clamped.line <= r.endLineNumber)
      ) {
        return clamped
      }
    }
    const firstVisibleLine = visible[0]?.startLineNumber ?? 1
    const text = nextModel.getLineContent(firstVisibleLine)
    const firstNonBlank = text.search(/\S/)
    return clampNormalPosition(nextModel, {
      line: firstVisibleLine,
      column: firstNonBlank >= 0 ? firstNonBlank + 1 : 1,
    })
  }

  const enter = (cardKey: string, cardRoot: HTMLElement, entryMode: CardVimEntryMode): boolean => {
    if (disposed || !cardRoot.isConnected) return false
    const nextModel = buildDomCardTextModel(cardRoot)
    if (!nextModel.hasContent) return false

    flash.cancel(false)
    preservedMenuRange = null
    menuOpen = false

    activeCardKey = cardKey
    model = nextModel
    desiredColumn = null
    cursor = chooseInitialCursor(cardKey, nextModel)

    if (entryMode === 'visual' || entryMode === 'visual-line') {
      visual = { mode: entryMode, anchor: cursor, cursor }
      state = { ...INITIAL_VIM_STATE, mode: entryMode }
      options.onActiveChange?.(true, cardKey)
      restoreContainerFocus()
      revealPositionIfNeeded(cursor)
      renderState()
      return true
    }

    visual = null
    state = INITIAL_VIM_STATE
    options.onActiveChange?.(true, cardKey)
    restoreContainerFocus()
    revealPositionIfNeeded(cursor)
    renderState()

    if (entryMode === 'jump') {
      flash.start({
        mode: 'jump',
        origin: cursor,
        count: 1,
        visual: false,
      })
    }
    return true
  }

  const exit = (exitOptions: CardVimExitOptions = {}): void => {
    if (!isActive()) return
    const clearSelection = exitOptions.clearSelection !== false
    const focusContainer = exitOptions.focusContainer === true

    if (visual !== null && activeCardKey !== null) {
      lastVisualByCard.set(activeCardKey, visual)
    }
    flash.cancel(false)
    preservedMenuRange = null
    menuOpen = false
    visual = null
    state = INITIAL_VIM_STATE
    desiredColumn = null
    activeCardKey = null
    model = null

    if (clearSelection) {
      applyDomRange(null)
    }
    overlay.hideAll()
    reportPending()
    options.onSubModeChange?.('normal', options.surfaceKey())
    options.onActiveChange?.(false, null)
    if (focusContainer) {
      restoreContainerFocus()
    }
  }

  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (!isActive() || isImeKeyEvent(event)) return false

    if (flash.active) {
      return flash.handlePromptKey(event)
    }

    if (isContextMenuKey(event) && !(event.ctrlKey && event.shiftKey && event.key === 'F10')) {
      consumeEvent(event)
      openContextMenu()
      return true
    }

    const input = toVimKeyInput(event)
    const result = reduceVimKey(state, input, PREFIX_TABLES, {
      multiCursor: 'none',
      selectionCount: 1,
      flashEnabled: options.readFlashConfig().enabled,
    })

    state = result.state
    if (!result.handled) {
      reportPending()
      return false
    }

    consumeEvent(event)
    if (result.unsupported !== undefined) {
      options.onUnsupportedKey?.(result.unsupported)
    }
    if (result.command !== null) {
      runCommand(result.command, result.register)
    } else {
      renderState()
    }
    return true
  }

  const isAwaitingCharArg = (): boolean => {
    if (!isActive()) return false
    const kind = state.pending?.kind
    return (
      kind === 'find' ||
      kind === 'replace' ||
      kind === 'register' ||
      kind === 'surround-find' ||
      kind === 'surround-delimiter'
    )
  }

  const releaseForEngine = (): void => {
    if (!isActive()) return
    if (flash.active) flash.cancel(false)
    if (state.pending !== null || state.pendingOperator !== null || state.count > 0) {
      state = { ...INITIAL_VIM_STATE, mode: state.mode }
      renderState()
    }
  }

  const takeCount = (): number | undefined => {
    if (!isActive() || isVisualMode(state.mode)) return undefined
    const count = state.count
    if (count > 0 || state.pending !== null || state.pendingOperator !== null) {
      state = INITIAL_VIM_STATE
      reportPending()
    }
    return count
  }

  const getPendingHint = (): IVimPendingHint | undefined => {
    if (!isActive() || flash.active) return undefined
    return computeVimPendingHint(state)
  }

  const getSelectedText = (): string => {
    if (!isActive() || model === null || visual === null) {
      const selText = getSelectionObject()?.toString() ?? ''
      return selText
    }
    const target = visualOperatorRange(model, visual)
    const raw = operatorText(model, target)
    // Linewise yanks carry a synthetic trailing newline for the register; menu
    // consumers (quote / side task) want the text without it.
    return visual.mode === 'visual-line' && raw.endsWith('\n') ? raw.slice(0, -1) : raw
  }

  const notifyContextMenuOpened = (): void => {
    if (!isActive()) return
    menuOpen = true
    if (visual !== null && preservedMenuRange === null) {
      preservedMenuRange = computeVisualDomRange()?.cloneRange() ?? null
    }
    const snapshot = preservedMenuRange
    if (snapshot !== null) {
      // ContextMenu steals focus on mount; re-assert the DOM Range so native Copy /
      // New Side Task / Quote Selection to Input always observe a live Selection.
      queueMicrotask(() => {
        if (menuOpen && preservedMenuRange !== null) applyDomRange(preservedMenuRange)
      })
      const win = getOwnerWindow(options.scrollContainer)
      win?.requestAnimationFrame(() => {
        if (menuOpen && preservedMenuRange !== null) applyDomRange(preservedMenuRange)
      })
    }
  }

  const notifyContextMenuClosed = (shouldRestoreFocus: boolean): void => {
    menuOpen = false
    preservedMenuRange = null
    if (!isActive()) return
    if (visual !== null) {
      // If a menu action consumed the selection (e.g. Quote to Input called exit()),
      // `isActive()` is already false above. Otherwise keep Visual selection intact.
      syncDomSelection()
    }
    if (shouldRestoreFocus) {
      restoreContainerFocus()
    }
    renderState()
  }

  const syncViewport = (): void => {
    if (!isActive() || model === null) return
    if (!model.isConnected()) {
      exit({ clearSelection: true, focusContainer: false })
      return
    }
    overlay.renderCursor(model, getActiveCursor(), state.mode)
    if (flash.active) {
      flash.refresh()
    }
  }

  const refreshModel = (): void => {
    if (!isActive() || model === null) return
    const root = model.root
    if (!root.isConnected) {
      exit({ clearSelection: true, focusContainer: false })
      return
    }
    const nextModel = buildDomCardTextModel(root)
    if (!nextModel.hasContent) {
      exit({ clearSelection: true, focusContainer: true })
      return
    }
    model = nextModel
    cursor = clampNormalPosition(nextModel, cursor)
    if (visual !== null) {
      visual = {
        ...visual,
        anchor: clampNormalPosition(nextModel, visual.anchor),
        cursor: clampNormalPosition(nextModel, visual.cursor),
      }
    }
    if (flash.active) {
      if (flash.stage === 'label') {
        flash.cancel(true)
      } else {
        flash.refresh()
      }
    }
    renderState()
  }

  const dispose = (): void => {
    if (disposed) return
    exit({ clearSelection: true, focusContainer: false })
    disposed = true
    flash.dispose()
    overlay.dispose()
  }

  return {
    get active() {
      return isActive()
    },
    get cardKey() {
      return activeCardKey
    },
    get mode() {
      return state.mode
    },
    get cursor() {
      return getActiveCursor()
    },
    get visual() {
      return visual
    },
    get flashActive() {
      return flash.active
    },
    enter,
    exit,
    handleKeyDown,
    isAwaitingCharArg,
    isTextInputFocused: () => flash.isInputFocused(),
    releaseForEngine,
    takeCount,
    getPendingHint,
    getSelectedText,
    notifyContextMenuOpened,
    notifyContextMenuClosed,
    syncViewport,
    refreshModel,
    dispose,
  }
}

function unsupportedLabelFor(command: VimCommand): string {
  switch (command.type) {
    case 'enter-insert':
      return command.placement === 'new-line-below'
        ? 'o'
        : command.placement === 'new-line-above'
          ? 'O'
          : 'i'
    case 'delete-char':
      return command.backward ? 'X' : 'x'
    case 'substitute-char':
      return 's'
    case 'replace-char':
      return 'r'
    case 'toggle-case':
      return '~'
    case 'paste':
      return command.before ? 'P' : 'p'
    case 'undo':
      return 'u'
    case 'redo':
      return 'ctrl+r'
    case 'join-lines':
      return 'J'
    case 'repeat-change':
      return '.'
    case 'search-open':
      return command.direction === 'forward' ? '/' : '?'
    case 'search-repeat':
      return command.reverse ? 'N' : 'n'
    case 'search-word':
      return command.direction === 'forward' ? '*' : '#'
    default:
      return command.type
  }
}
