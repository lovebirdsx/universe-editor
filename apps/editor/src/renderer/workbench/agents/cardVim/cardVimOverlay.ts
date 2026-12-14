/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Viewport-clipped overlay mounted inside `.chatBody` (outside virtualized rows
 *  whose `transform: translateY(...)` would hijack fixed containing blocks).
 *  Renders the card-local block cursor, Flash match highlights via `CSS.highlights`,
 *  prefix-free `.vim-flash-label` badges, and the bottom `.vim-flash-prompt` input.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import { getOwnerWindow } from '@universe-editor/workbench-ui'
import type { FlashTarget } from '../../editor/vim/flash/flashTypes.js'
import type { VimOperatorRange } from '../../editor/vim/vimOperators.js'
import type { VimMode, VimPosition } from '../../editor/vim/vimTypes.js'
import type { DomCardTextModel } from './domCardTextModel.js'
import './cardVim.css'

const FLASH_HIGHLIGHT_NAME = 'acp-card-vim-flash-match'
const YANK_HIGHLIGHT_NAME = 'acp-card-vim-yank'
const YANK_CLEAR_MS = 300
const DEFAULT_LABEL_HEIGHT_PX = 18

interface HighlightLike {
  add(range: Range): void
}

interface HighlightRegistryLike {
  set(name: string, highlight: HighlightLike): void
  delete(name: string): void
}

type HighlightCtor = new () => HighlightLike

function resolveHighlightApi(node: Node): {
  readonly registry: HighlightRegistryLike
  readonly Highlight: HighlightCtor
} | null {
  const win = getOwnerWindow(node) as
    | (Window & {
        CSS?: { highlights?: HighlightRegistryLike }
        Highlight?: HighlightCtor
      })
    | undefined
  if (win?.CSS?.highlights && win.Highlight) {
    return { registry: win.CSS.highlights, Highlight: win.Highlight }
  }
  const g = globalThis as unknown as {
    CSS?: { highlights?: HighlightRegistryLike }
    Highlight?: HighlightCtor
  }
  if (g.CSS?.highlights && g.Highlight) {
    return { registry: g.CSS.highlights, Highlight: g.Highlight }
  }
  return null
}

export interface CardFlashPromptHandlers {
  onInput(value: string): void
  onKeyDown(event: KeyboardEvent): void
  onBlur(): void
}

export interface CardVimOverlay {
  syncViewport(modelRoot?: HTMLElement | null): {
    readonly top: number
    readonly bottom: number
    readonly left: number
  }
  renderCursor(
    model: DomCardTextModel | null,
    position: VimPosition | null,
    mode: VimMode | null,
  ): void
  renderFlashTargets(
    model: DomCardTextModel | null,
    targets: readonly FlashTarget[],
    typed: string,
  ): void
  clearFlashTargets(): void
  /** Briefly mark the range a yank copied; the next `renderState` clears it. */
  renderYankHighlight(model: DomCardTextModel, target: VimOperatorRange): void
  clearYankHighlight(): void
  showPrompt(prefixText: string, hintText: string): void
  setPromptHint(hintText: string): void
  focusPrompt(): void
  hidePrompt(): void
  isPromptFocused(): boolean
  hideAll(): void
  dispose(): void
}

export function createCardVimOverlay(
  scrollContainer: HTMLElement,
  promptHandlers: CardFlashPromptHandlers,
): CardVimOverlay {
  const doc = scrollContainer.ownerDocument
  const overlayEl = doc.createElement('div')
  overlayEl.className = 'acp-card-vim-overlay'
  overlayEl.dataset.testid = 'acp-card-vim-overlay'
  overlayEl.dataset.findWidget = 'true'
  overlayEl.dataset.vimSkip = 'true'
  overlayEl.hidden = true

  const cursorEl = doc.createElement('div')
  cursorEl.className = 'acp-card-vim-cursor'
  cursorEl.dataset.testid = 'acp-card-vim-cursor'
  cursorEl.setAttribute('aria-hidden', 'true')
  cursorEl.hidden = true

  const labelsEl = doc.createElement('div')
  labelsEl.className = 'acp-card-vim-labels'
  labelsEl.setAttribute('aria-hidden', 'true')

  const promptEl = doc.createElement('div')
  promptEl.className = 'vim-flash-prompt'
  promptEl.dataset.testid = 'acp-card-vim-flash-prompt'
  promptEl.hidden = true

  const prefixEl = doc.createElement('span')
  prefixEl.className = 'vim-flash-prefix'
  const inputEl = doc.createElement('input')
  inputEl.className = 'vim-flash-input'
  inputEl.type = 'text'
  inputEl.spellcheck = false
  inputEl.autocomplete = 'off'
  inputEl.setAttribute('aria-label', localize('vim.flash.ariaLabel', 'Flash pattern'))
  const hintEl = doc.createElement('span')
  hintEl.className = 'vim-flash-hint'
  hintEl.setAttribute('role', 'status')
  hintEl.setAttribute('aria-live', 'polite')
  promptEl.append(prefixEl, inputEl, hintEl)

  overlayEl.append(cursorEl, labelsEl, promptEl)
  scrollContainer.appendChild(overlayEl)

  let composing = false
  let suppressingBlur = false
  let disposed = false
  let yankTimer: ReturnType<typeof setTimeout> | undefined

  inputEl.addEventListener('compositionstart', () => {
    composing = true
  })
  inputEl.addEventListener('compositionend', () => {
    composing = false
    if (!disposed) promptHandlers.onInput(inputEl.value)
  })
  inputEl.addEventListener('input', (event) => {
    if (composing || (event as InputEvent).isComposing === true) return
    if (!disposed) promptHandlers.onInput(inputEl.value)
  })
  inputEl.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (!disposed) promptHandlers.onKeyDown(event)
  })
  inputEl.addEventListener('blur', () => {
    if (!disposed && !suppressingBlur && !promptEl.hidden) {
      promptHandlers.onBlur()
    }
  })

  const updateOverlayVisibility = (): void => {
    const anyVisible = !cursorEl.hidden || labelsEl.childElementCount > 0 || !promptEl.hidden
    overlayEl.hidden = !anyVisible
  }

  const syncViewport = (
    modelRoot?: HTMLElement | null,
  ): {
    readonly top: number
    readonly bottom: number
    readonly left: number
  } => {
    const rect = scrollContainer.getBoundingClientRect()
    let top = rect.top
    let bottom = rect.bottom
    let left = rect.left
    let width = rect.width
    if (modelRoot && !scrollContainer.contains(modelRoot)) {
      const rootRect = modelRoot.getBoundingClientRect()
      if (rootRect.width > 0 || rootRect.height > 0) {
        top = Math.min(top, rootRect.top)
        bottom = Math.max(bottom, rootRect.bottom)
        left = Math.min(left, rootRect.left)
        width = Math.max(width, rootRect.right - left)
      }
    }
    const height = Math.max(0, bottom - top)
    if (width > 0 || height > 0) {
      overlayEl.style.left = `${left}px`
      overlayEl.style.top = `${top}px`
      overlayEl.style.width = `${width}px`
      overlayEl.style.height = `${height}px`
    } else {
      overlayEl.style.left = '0px'
      overlayEl.style.top = '0px'
      overlayEl.style.width = '0px'
      overlayEl.style.height = '0px'
    }
    return { top, bottom, left }
  }

  const clearHighlightRegistry = (): void => {
    const api = resolveHighlightApi(scrollContainer)
    api?.registry.delete(FLASH_HIGHLIGHT_NAME)
  }

  const clearYankHighlight = (): void => {
    if (yankTimer !== undefined) {
      clearTimeout(yankTimer)
      yankTimer = undefined
    }
    const api = resolveHighlightApi(scrollContainer)
    api?.registry.delete(YANK_HIGHLIGHT_NAME)
  }

  const renderYankHighlight = (model: DomCardTextModel, target: VimOperatorRange): void => {
    if (disposed) return
    clearYankHighlight()
    const api = resolveHighlightApi(scrollContainer)
    if (api === null) return
    const highlight = new api.Highlight()
    let count = 0
    for (const range of target.blocks ?? [target.range]) {
      const domRange = model.toDomRange(range)
      if (domRange !== null) {
        highlight.add(domRange)
        count += 1
      }
    }
    if (count === 0) return
    api.registry.set(YANK_HIGHLIGHT_NAME, highlight)
    yankTimer = setTimeout(() => {
      yankTimer = undefined
      api.registry.delete(YANK_HIGHLIGHT_NAME)
    }, YANK_CLEAR_MS)
  }

  const renderCursor = (
    model: DomCardTextModel | null,
    position: VimPosition | null,
    mode: VimMode | null,
  ): void => {
    if (disposed) return
    if (model === null || position === null || mode === null) {
      delete overlayEl.dataset.mode
      delete overlayEl.dataset.cursorLine
      delete overlayEl.dataset.cursorColumn
      cursorEl.hidden = true
      updateOverlayVisibility()
      return
    }
    overlayEl.dataset.mode = mode
    overlayEl.dataset.cursorLine = String(position.line)
    overlayEl.dataset.cursorColumn = String(position.column)
    const vp = syncViewport(model.root)
    const rect = model.getCharRect(position)
    cursorEl.dataset.line = String(position.line)
    cursorEl.dataset.column = String(position.column)
    cursorEl.classList.toggle(
      'acp-card-vim-cursor-visual',
      mode === 'visual' || mode === 'visual-line',
    )
    if (rect !== null) {
      cursorEl.style.left = `${rect.left - vp.left}px`
      cursorEl.style.top = `${rect.top - vp.top}px`
      cursorEl.style.width = `${rect.width}px`
      cursorEl.style.height = `${rect.height}px`
      cursorEl.hidden = false
    } else {
      // Headless tests have zero-sized rects; keep overlay state inspectable via dataset.
      cursorEl.hidden = false
      cursorEl.style.left = '0px'
      cursorEl.style.top = '0px'
      cursorEl.style.width = '8px'
      cursorEl.style.height = '18px'
    }
    updateOverlayVisibility()
  }

  const clearFlashTargets = (): void => {
    labelsEl.replaceChildren()
    clearHighlightRegistry()
    updateOverlayVisibility()
  }

  const renderFlashTargets = (
    model: DomCardTextModel | null,
    targets: readonly FlashTarget[],
    typed: string,
  ): void => {
    if (disposed) return
    labelsEl.replaceChildren()
    clearHighlightRegistry()
    if (model === null || targets.length === 0) {
      updateOverlayVisibility()
      return
    }
    const vp = syncViewport(model.root)
    const headless = vp.bottom <= vp.top
    const hlApi = resolveHighlightApi(scrollContainer)
    const highlight = hlApi ? new hlApi.Highlight() : null
    let highlightCount = 0

    for (const target of targets) {
      if (typed.length > 0 && !target.label.startsWith(typed)) continue
      const spanRange = model.getSpanRange(target.line, target.column, Math.max(1, target.length))
      if (spanRange && target.length > 0 && highlight) {
        highlight.add(spanRange)
        highlightCount++
      }
      const rawRect = spanRange?.getClientRects()[0] ?? spanRange?.getBoundingClientRect()
      const hasRect = rawRect !== undefined && (rawRect.width > 0 || rawRect.height > 0)
      if (!hasRect && !headless) continue

      const labelEl = doc.createElement('span')
      labelEl.className = 'vim-flash-label'
      labelEl.dataset.flashLabel = target.label
      labelEl.dataset.line = String(target.line)
      labelEl.dataset.column = String(target.landingColumn)
      if (typed.length > 0 && target.label.startsWith(typed)) {
        const prefixSpan = doc.createElement('span')
        prefixSpan.className = 'vim-flash-label-prefix'
        prefixSpan.textContent = typed
        labelEl.append(prefixSpan, target.label.slice(typed.length))
      } else {
        labelEl.textContent = target.label
      }
      if (hasRect && rawRect) {
        labelEl.style.left = `${rawRect.left - vp.left}px`
        labelEl.style.top = `${rawRect.top - vp.top}px`
        labelEl.style.height = `${rawRect.height > 0 ? rawRect.height : DEFAULT_LABEL_HEIGHT_PX}px`
      } else {
        labelEl.style.left = '0px'
        labelEl.style.top = '0px'
        labelEl.style.height = `${DEFAULT_LABEL_HEIGHT_PX}px`
      }
      labelsEl.appendChild(labelEl)
    }

    if (hlApi && highlight && highlightCount > 0) {
      hlApi.registry.set(FLASH_HIGHLIGHT_NAME, highlight)
    }
    updateOverlayVisibility()
  }

  const showPrompt = (prefixText: string, hintText: string): void => {
    if (disposed) return
    syncViewport()
    prefixEl.textContent = prefixText
    hintEl.textContent = hintText
    hintEl.title = hintText
    inputEl.value = ''
    promptEl.hidden = false
    updateOverlayVisibility()
  }

  const setPromptHint = (hintText: string): void => {
    hintEl.textContent = hintText
    hintEl.title = hintText
  }

  const focusPrompt = (): void => {
    if (disposed) return
    inputEl.focus({ preventScroll: true })
  }

  const hidePrompt = (): void => {
    suppressingBlur = true
    try {
      promptEl.hidden = true
      inputEl.value = ''
    } finally {
      suppressingBlur = false
    }
    updateOverlayVisibility()
  }

  const isPromptFocused = (): boolean => !disposed && doc.activeElement === inputEl

  const hideAll = (): void => {
    suppressingBlur = true
    try {
      promptEl.hidden = true
      inputEl.value = ''
      cursorEl.hidden = true
      labelsEl.replaceChildren()
      clearHighlightRegistry()
      clearYankHighlight()
      delete overlayEl.dataset.mode
      delete overlayEl.dataset.cursorLine
      delete overlayEl.dataset.cursorColumn
      overlayEl.hidden = true
    } finally {
      suppressingBlur = false
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    hideAll()
    try {
      overlayEl.remove()
    } catch {
      /* container already detached */
    }
  }

  return {
    syncViewport,
    renderCursor,
    renderFlashTargets,
    clearFlashTargets,
    renderYankHighlight,
    clearYankHighlight,
    showPrompt,
    setPromptHint,
    focusPrompt,
    hidePrompt,
    isPromptFocused,
    hideAll,
    dispose,
  }
}
