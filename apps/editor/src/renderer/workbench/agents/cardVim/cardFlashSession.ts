/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Card-scoped Flash `s` jump state machine. Mirrors the editor's two-stage
 *  `pattern → label` flow (`s` + pattern → `Tab` to freeze labels + label key,
 *  or `Enter` to pick the `count`-th match forward, `Backspace` to return to
 *  pattern editing, `Esc` / `Ctrl+[` to cancel).
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import { collectFlashTargets } from '../../editor/vim/flash/flashTargets.js'
import { completeFlashLabel, flashLabelMatches } from '../../editor/vim/flash/flashLabelState.js'
import type { FlashStage, FlashTarget } from '../../editor/vim/flash/flashTypes.js'
import { resolveVimSearchPattern } from '../../editor/vim/vimSearch.js'
import type { VimOperator, VimPosition } from '../../editor/vim/vimTypes.js'
import type { DomCardTextModel } from './domCardTextModel.js'
import type { CardVimOverlay } from './cardVimOverlay.js'

export interface CardFlashConfig {
  readonly enabled: boolean
  readonly labelChars: string
  readonly maxTargets: number
}

export interface CardFlashSpec {
  readonly mode: 'jump' | 'remote'
  readonly origin: VimPosition
  readonly count: number
  readonly operator?: VimOperator
  readonly register?: string | null
  readonly visual?: boolean
}

export interface CardFlashSessionOptions {
  readonly getModel: () => DomCardTextModel | null
  readonly getOverlay: () => CardVimOverlay | null
  readonly readConfig: () => CardFlashConfig
  readonly restoreFocus: () => void
  readonly onPick: (target: FlashTarget, spec: CardFlashSpec) => void
  readonly onCancel?: () => void
}

export interface CardFlashSession {
  start(spec: CardFlashSpec): boolean
  readonly active: boolean
  readonly stage: FlashStage | null
  readonly pattern: string
  readonly typed: string
  readonly targets: readonly FlashTarget[]
  isInputFocused(): boolean
  handlePromptInput(value: string): void
  handlePromptKey(event: KeyboardEvent): boolean
  refresh(): void
  onPromptBlur(): void
  cancel(restoreFocus?: boolean): void
  dispose(): void
}

const patternHint = (): string =>
  localize('vim.flash.hint.pattern', 'Type a pattern · Tab: labels · Enter: first · Esc: cancel')
const labelHint = (): string =>
  localize('vim.flash.hint.label', 'Type a label · Backspace: back · Esc: cancel')
const noMatchHint = (): string => localize('vim.flash.hint.noMatches', 'No matches')

export function createCardFlashSession(options: CardFlashSessionOptions): CardFlashSession {
  let spec: CardFlashSpec | null = null
  let stage: FlashStage | null = null
  let pattern = ''
  let typed = ''
  let targets: readonly FlashTarget[] = []
  let disposed = false

  const isActive = (): boolean => !disposed && spec !== null

  const collect = (): FlashTarget[] => {
    if (spec === null) return []
    const model = options.getModel()
    const overlay = options.getOverlay()
    if (model === null || overlay === null) return []
    const config = options.readConfig()
    if (!config.enabled || pattern.length === 0) return []
    const vp = overlay.syncViewport(model.root)
    const caseSensitive = resolveVimSearchPattern(pattern, 'smart', null).caseSensitive
    return collectFlashTargets({
      editors: [
        {
          getModel: () => model,
          getVisibleRanges: () => model.getVisibleLineRanges(vp),
        },
      ],
      origin: spec.origin,
      crossSplit: false,
      maxTargets: config.maxTargets,
      labelChars: config.labelChars,
      kind: {
        type: 'search',
        pattern,
        caseSensitive,
        wholeWord: false,
      },
    })
  }

  const updateHint = (): void => {
    const overlay = options.getOverlay()
    if (overlay === null) return
    if (stage === 'label') {
      overlay.setPromptHint(labelHint())
    } else if (pattern.length === 0) {
      overlay.setPromptHint(patternHint())
    } else {
      overlay.setPromptHint(targets.length === 0 ? noMatchHint() : patternHint())
    }
  }

  const refresh = (): void => {
    if (!isActive()) return
    const overlay = options.getOverlay()
    const model = options.getModel()
    if (overlay === null || model === null) return
    if (stage === 'label') {
      overlay.renderFlashTargets(model, targets, typed)
      updateHint()
      return
    }
    targets = collect()
    typed = ''
    overlay.renderFlashTargets(model, targets, '')
    updateHint()
  }

  const cleanup = (shouldRestoreFocus: boolean, notifyCancel: boolean): void => {
    const wasActive = spec !== null
    spec = null
    stage = null
    pattern = ''
    typed = ''
    targets = []
    const overlay = options.getOverlay()
    overlay?.hidePrompt()
    overlay?.clearFlashTargets()
    if (shouldRestoreFocus) {
      options.restoreFocus()
    }
    if (wasActive && notifyCancel) {
      options.onCancel?.()
    }
  }

  const pick = (target: FlashTarget): void => {
    if (!isActive() || spec === null) return
    const pickedSpec = spec
    cleanup(true, false)
    options.onPick(target, pickedSpec)
  }

  const pickDirectional = (count: number): void => {
    if (!isActive() || spec === null || targets.length === 0) return
    const origin = spec.origin
    const ahead = targets.filter(
      (t) => t.line > origin.line || (t.line === origin.line && t.column > origin.column),
    )
    const ordered = ahead.length > 0 ? ahead : targets
    const idx = Math.max(0, Math.min(ordered.length - 1, Math.max(1, count) - 1))
    const chosen = ordered[idx]
    if (chosen !== undefined) pick(chosen)
  }

  const enterLabelStage = (): boolean => {
    if (!isActive() || stage !== 'pattern' || targets.length === 0) return false
    stage = 'label'
    typed = ''
    const overlay = options.getOverlay()
    overlay?.renderFlashTargets(options.getModel(), targets, '')
    updateHint()
    return true
  }

  const backToPattern = (): void => {
    if (!isActive() || stage !== 'label') return
    stage = 'pattern'
    typed = ''
    refresh()
  }

  const feedLabel = (char: string): void => {
    if (!isActive()) return
    if (Array.from(char).length !== 1) {
      cleanup(true, true)
      return
    }
    const next = typed + char
    if (flashLabelMatches(targets, next).length === 0) {
      cleanup(true, true)
      return
    }
    typed = next
    const completed = completeFlashLabel(targets, typed)
    if (completed !== null) {
      pick(completed)
      return
    }
    options.getOverlay()?.renderFlashTargets(options.getModel(), targets, typed)
  }

  const start = (nextSpec: CardFlashSpec): boolean => {
    cleanup(false, false)
    if (disposed) return false
    const config = options.readConfig()
    const overlay = options.getOverlay()
    const model = options.getModel()
    if (!config.enabled || overlay === null || model === null) return false

    spec = nextSpec
    stage = 'pattern'
    pattern = ''
    typed = ''
    targets = []
    const prefix = nextSpec.mode === 'remote' ? `${nextSpec.operator ?? ''}r` : 's'
    overlay.showPrompt(prefix, patternHint())
    overlay.focusPrompt()
    refresh()
    return true
  }

  const handlePromptInput = (value: string): void => {
    if (!isActive() || stage !== 'pattern') return
    pattern = value
    refresh()
  }

  const handlePromptKey = (event: KeyboardEvent): boolean => {
    if (!isActive()) return false
    if (event.isComposing || event.keyCode === 229) return false
    if (isCancelKey(event)) {
      swallow(event)
      cleanup(true, true)
      return true
    }
    if (event.key === 'Tab') {
      swallow(event)
      return enterLabelStage()
    }
    if (event.key === 'Enter') {
      swallow(event)
      pickDirectional(spec?.count ?? 1)
      return true
    }
    if (stage === 'label') {
      swallow(event)
      if (event.key === 'Backspace') {
        backToPattern()
      } else if (isPrintable(event)) {
        feedLabel(event.key)
      }
      return true
    }
    return false
  }

  const onPromptBlur = (): void => {
    if (isActive()) {
      cleanup(false, true)
    }
  }

  const cancel = (shouldRestoreFocus = false): void => {
    if (!isActive()) return
    cleanup(shouldRestoreFocus, true)
  }

  const dispose = (): void => {
    if (disposed) return
    cleanup(false, false)
    disposed = true
  }

  return {
    start,
    get active() {
      return isActive()
    },
    get stage() {
      return stage
    },
    get pattern() {
      return pattern
    },
    get typed() {
      return typed
    },
    get targets() {
      return targets
    },
    isInputFocused: () => isActive() && (options.getOverlay()?.isPromptFocused() ?? false),
    handlePromptInput,
    handlePromptKey,
    refresh,
    onPromptBlur,
    cancel,
    dispose,
  }
}

function isCancelKey(event: KeyboardEvent): boolean {
  if (event.key === 'Escape') return true
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key === '['
}

function isPrintable(event: KeyboardEvent): boolean {
  return !event.ctrlKey && !event.altKey && !event.metaKey && Array.from(event.key).length === 1
}

function swallow(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}
