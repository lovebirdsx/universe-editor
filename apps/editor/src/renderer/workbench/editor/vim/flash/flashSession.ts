/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  One flash session. Pattern-driven modes (`jump` / `remote` / `search`) own a
 *  pattern; `find` / `word` start with a fixed pattern and capture label keys
 *  directly in the editor. Targets freeze when the label stage starts, so labels
 *  never move under the user's fingers; scrolling only repositions them.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'
import { generateHintLabels, sanitizeHintChars } from '@universe-editor/workbench-ui'
import { resolveVimSearchPattern } from '../vimSearch.js'
import { collectFlashTargets } from './flashTargets.js'
import { completeFlashLabel, flashLabelMatches } from './flashLabelState.js'
import { createFlashHost, type FlashEditorEntry, type FlashHost } from './flashHost.js'
import { createFlashPrompt, type FlashPrompt } from './flashPrompt.js'
import type {
  FlashConfig,
  FlashMode,
  FlashSessionSpec,
  FlashStage,
  FlashTarget,
} from './flashTypes.js'
import type { VimEditor, VimPosition } from '../vimTypes.js'

export interface FlashSessionOptions {
  readonly source: VimEditor
  readonly getEditors: () => readonly FlashEditorEntry[]
  readonly config: () => FlashConfig
  readonly onPick: (target: FlashTarget, editor: VimEditor, spec: FlashSessionSpec) => void
  /**
   * The session closed without handing focus back to the source editor (the box
   * was clicked away or cancelled elsewhere). A held input method must then be
   * released so it does not leak English into the surface that took the focus.
   */
  readonly onDismiss?: () => void
}

export interface FlashSession {
  /** Starts a session; false when it has nothing to label and the caller must fall back. */
  start(spec: FlashSessionSpec): boolean
  readonly active: boolean
  readonly mode: FlashMode | null
  readonly stage: FlashStage | null
  readonly pattern: string
  readonly typed: string
  /** True when find labels started together with a jump to the first match. */
  readonly autoJumped: boolean
  readonly targets: readonly FlashTarget[]
  /** Remove the target the auto-jump landed on and regenerate the labels for the rest. */
  dropLandedTarget(position: VimPosition): void
  /** True while the editor (not an input) must own the next keys. */
  capturesKeys(): boolean
  /**
   * True after the automatic jump while no label was typed: the stroke may be the
   * user's next Vim / workbench command, so the leader and mapped chords go first.
   */
  yieldsToSequence(): boolean
  /** True while the pattern box owns the keyboard, so the window dispatcher leaves keys to it. */
  inputFocused(): boolean
  handleDirectKey(event: KeyboardEvent): boolean
  handlePromptInput(value: string): void
  handlePromptKey(event: KeyboardEvent): boolean
  updateSearch(pattern: string, caseSensitive: boolean, wholeWord: boolean): void
  enterLabelStage(): boolean
  handleLabelKey(event: KeyboardEvent): boolean
  refresh(): void
  cancel(): void
  dispose(): void
}

// Resolved on use, not at module load: the NLS tables are configured after the
// renderer's module graph (including this file) has been imported.
const patternHint = (): string =>
  localize('vim.flash.hint.pattern', 'Type a pattern · Tab: labels · Enter: first · Esc: cancel')
const labelHint = (): string =>
  localize('vim.flash.hint.label', 'Type a label · Backspace: back · Esc: cancel')
const noMatchHint = (): string => localize('vim.flash.hint.noMatches', 'No matches')

export function createFlashSession(options: FlashSessionOptions): FlashSession {
  let spec: FlashSessionSpec | null = null
  let mode: FlashMode | null = null
  let stage: FlashStage | null = null
  let pattern = ''
  let typed = ''
  let targets: readonly FlashTarget[] = []
  let searchCaseSensitive = true
  let searchWholeWord = false
  let autoJumped = false
  let host: FlashHost | null = null
  let prompt: FlashPrompt | null = null
  let disposed = false

  function start(next: FlashSessionSpec): boolean {
    cancel()
    if (disposed) return false
    const config = options.config()
    if (!config.enabled) return false
    if (next.mode === 'find' && !config.findEnabled) return false
    if ((next.mode === 'search' || next.mode === 'word') && !config.searchEnabled) return false
    spec = next
    mode = next.mode
    pattern = next.find?.char ?? next.search?.pattern ?? ''
    searchCaseSensitive = next.search?.caseSensitive ?? isSmartCaseSensitive(pattern)
    searchWholeWord = next.search?.wholeWord ?? false
    typed = ''
    autoJumped = false
    host = createFlashHost({
      source: options.source,
      getEditors: options.getEditors,
      onViewportChange: () => refresh(),
    })
    if (mode === 'find' || mode === 'word') {
      stage = 'label'
      targets = collect()
      // One visible match keeps the original motion/search behavior; labels only pay off with a choice.
      if (targets.length < 2) {
        cancel()
        return false
      }
      autoJumped = mode === 'find' && config.findJumpToFirst
      host.render(targets, '')
      return true
    }
    stage = 'pattern'
    if (mode === 'jump' || mode === 'remote') {
      prompt = createFlashPrompt(options.source, {
        onInput: (value) => handlePromptInput(value),
        onKeyDown: (event) => {
          handlePromptKey(event)
        },
        onBlur: () => cancel(),
      })
      prompt.setPrefix(next.mode === 'remote' ? `${next.operator ?? ''}r` : 's')
      prompt.setHint(patternHint())
      prompt.show()
      prompt.focus()
    }
    refresh()
    return true
  }

  function collect(): FlashTarget[] {
    if (spec === null || host === null) return []
    const config = options.config()
    if (!config.enabled) return []
    const crossSplit =
      config.crossSplit && spec.visual !== true && (spec.mode === 'jump' || spec.mode === 'search')
    if (spec.mode === 'find') {
      const find = spec.find
      if (find === undefined) return []
      return collectFlashTargets({
        editors: [options.source],
        origin: spec.origin,
        crossSplit: false,
        maxTargets: config.maxTargets,
        labelChars: config.labelChars,
        kind: { type: 'find', motion: find.motion, char: find.char },
      })
    }
    if (pattern.length === 0) return []
    const caseSensitive =
      spec.mode === 'search' || spec.mode === 'word'
        ? searchCaseSensitive
        : isSmartCaseSensitive(pattern)
    return collectFlashTargets({
      editors: host.entries().map((entry) => entry.editor),
      origin: spec.origin,
      crossSplit,
      maxTargets: config.maxTargets,
      labelChars: config.labelChars,
      excludeOrigin: spec.search?.exclude,
      kind: {
        type: 'search',
        pattern,
        caseSensitive,
        wholeWord: spec.mode === 'word' ? true : searchWholeWord,
      },
    })
  }

  function isSmartCaseSensitive(text: string): boolean {
    return resolveVimSearchPattern(text, 'smart', null).caseSensitive
  }

  function refresh(): void {
    if (!active() || host === null) return
    if (stage === 'label') {
      host.render(targets, typed)
      updatePromptHint()
      return
    }
    targets = collect()
    typed = ''
    host.render(targets, '')
    updatePromptHint()
  }

  function updatePromptHint(): void {
    if (prompt === null) return
    if (stage === 'label') {
      prompt.setHint(labelHint())
    } else if (pattern.length === 0) {
      prompt.setHint(patternHint())
    } else {
      prompt.setHint(targets.length === 0 ? noMatchHint() : patternHint())
    }
  }

  function enterLabelStage(): boolean {
    if (!active() || stage !== 'pattern' || targets.length === 0) return false
    stage = 'label'
    typed = ''
    host?.render(targets, '')
    updatePromptHint()
    return true
  }

  function backToPattern(): void {
    if (!active() || stage !== 'label') return
    stage = 'pattern'
    typed = ''
    refresh()
  }

  function dropLandedTarget(position: VimPosition): void {
    if (!active() || mode !== 'find' || !autoJumped || typed !== '') return
    const index = targets.findIndex(
      (target) =>
        target.editorIndex === 0 &&
        target.line === position.line &&
        target.landingColumn === position.column,
    )
    if (index < 0) return
    // Rebuild the labels for what is left: the pre-drop set is never painted, and
    // the canonical set for N-1 targets reads better than one with gaps.
    const remaining = [...targets.slice(0, index), ...targets.slice(index + 1)]
    const labels = generateHintLabels(
      remaining.length,
      sanitizeHintChars(options.config().labelChars),
    )
    targets = remaining.map((target, i) => ({ ...target, label: labels[i] ?? '' }))
    host?.render(targets, typed)
  }

  function feedLabel(char: string): void {
    if (!active()) return
    if (Array.from(char).length !== 1) {
      cancelForKeyboard()
      return
    }
    const next = typed + char
    if (flashLabelMatches(targets, next).length === 0) {
      // In the search box the labels sit on top of an input the user is still
      // driving; dropping the session would leave the box open with no way back
      // into the label stage. Ignore the key and keep the labels.
      if (mode !== 'search') cancelForKeyboard()
      return
    }
    typed = next
    const picked = completeFlashLabel(targets, typed)
    if (picked !== null) {
      pick(picked)
      return
    }
    host?.render(targets, typed)
  }

  /** Enter without a label: the `count`-th target along the mode's direction, Vim-style. */
  function pickFirst(count: number): void {
    if (!active() || spec === null) return
    const target = targetsInDirection(spec)[Math.max(0, Math.max(1, count) - 1)]
    if (target !== undefined) pick(target)
  }

  function targetsInDirection(current: FlashSessionSpec): FlashTarget[] {
    const backwards =
      current.mode === 'find'
        ? current.find?.motion === 'F' || current.find?.motion === 'T'
        : current.search?.direction === 'backward'
    const origin = current.origin
    const source = targets.filter((target) => target.editorIndex === 0)
    const ahead = source.filter((target) =>
      backwards
        ? target.line < origin.line ||
          (target.line === origin.line && target.column < origin.column)
        : target.line > origin.line ||
          (target.line === origin.line && target.column > origin.column),
    )
    if (ahead.length === 0) return [...targets]
    const ordered = backwards ? [...ahead].reverse() : ahead
    return [...ordered, ...targets.filter((target) => target.editorIndex !== 0)]
  }

  function pick(target: FlashTarget): void {
    if (!active()) return
    const entry = host?.entries()[target.editorIndex]
    const editor = entry?.editor ?? options.source
    const pickedSpec = spec
    cleanup(false)
    if (pickedSpec !== null) options.onPick(target, editor, pickedSpec)
  }

  function handlePromptInput(value: string): void {
    if (!active() || (mode !== 'jump' && mode !== 'remote') || stage !== 'pattern') return
    pattern = value
    refresh()
  }

  function handlePromptKey(event: KeyboardEvent): boolean {
    if (!active() || (mode !== 'jump' && mode !== 'remote')) return false
    if (event.isComposing || event.keyCode === 229) return false
    if (isFindKey(event)) {
      swallow(event)
      return true
    }
    if (event.key === 'Escape') {
      swallow(event)
      cancelForKeyboard()
      return true
    }
    if (event.key === 'Tab') {
      swallow(event)
      return enterLabelStage()
    }
    if (event.key === 'Enter') {
      swallow(event)
      pickFirst(spec === null ? 1 : spec.count)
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

  function handleDirectKey(event: KeyboardEvent): boolean {
    if (!active() || (mode !== 'find' && mode !== 'word')) return false
    if (event.isComposing || event.keyCode === 229) return false
    if (event.key === 'Escape') {
      swallow(event)
      cancelForKeyboard()
      return true
    }
    if (event.key === 'Backspace') {
      swallow(event)
      typed = typed.slice(0, -1)
      host?.render(targets, typed)
      return true
    }
    if (event.key === 'Enter') {
      swallow(event)
      if (autoJumped) cancelForKeyboard()
      else pickFirst(1)
      return true
    }
    if (isPrintable(event)) {
      // The cursor already jumped to the first match; a key that starts no label
      // is the user's next Vim command, not a mistyped label.
      if (
        mode === 'find' &&
        autoJumped &&
        typed === '' &&
        flashLabelMatches(targets, event.key).length === 0
      ) {
        cancelForKeyboard()
        return false
      }
      swallow(event)
      feedLabel(event.key)
      return true
    }
    swallow(event)
    cancel()
    return true
  }

  function handleLabelKey(event: KeyboardEvent): boolean {
    if (!active() || stage !== 'label') return false
    if (event.isComposing || event.keyCode === 229) return false
    if (event.key === 'Escape') {
      swallow(event)
      cancelForKeyboard()
      return true
    }
    if (event.key === 'Backspace') {
      swallow(event)
      backToPattern()
      return true
    }
    if (event.key === 'Enter') {
      swallow(event)
      pickFirst(spec === null ? 1 : spec.count)
      return true
    }
    if (isPrintable(event)) {
      swallow(event)
      feedLabel(event.key)
      return true
    }
    return false
  }

  function updateSearch(next: string, caseSensitive: boolean, wholeWord: boolean): void {
    if (!active() || mode !== 'search' || spec === null) return
    pattern = next
    searchCaseSensitive = caseSensitive
    searchWholeWord = wholeWord
    // Pick reads the spec, so it must carry the pattern typed into the search box.
    spec = {
      ...spec,
      search: {
        pattern: next,
        caseSensitive,
        wholeWord,
        direction: spec.search?.direction ?? 'forward',
      },
    }
    stage = 'pattern'
    typed = ''
    refresh()
  }

  function cancel(): void {
    if (!active()) return
    cleanup(false)
  }

  /** Keyboard cancel from the prompt: hand focus back to the editor so the next key reaches Vim. */
  function cancelForKeyboard(): void {
    if (!active()) return
    cleanup(prompt !== null)
  }

  function cleanup(restoreFocus: boolean): void {
    const dismissed = prompt !== null
    prompt?.dispose()
    prompt = null
    host?.dispose()
    host = null
    spec = null
    mode = null
    stage = null
    pattern = ''
    typed = ''
    autoJumped = false
    targets = []
    if (restoreFocus) {
      try {
        options.source.focus()
      } catch {
        /* editor already disposed */
      }
    } else if (dismissed) {
      options.onDismiss?.()
    }
  }

  function active(): boolean {
    return !disposed && spec !== null
  }

  function dispose(): void {
    if (disposed) return
    cancel()
    disposed = true
  }

  return {
    start,
    get active() {
      return active()
    },
    get mode() {
      return mode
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
    get autoJumped() {
      return autoJumped
    },
    get targets() {
      return targets
    },
    dropLandedTarget,
    capturesKeys: () => active() && (mode === 'find' || mode === 'word'),
    yieldsToSequence: () => active() && mode === 'find' && autoJumped && typed === '',
    inputFocused: () => active() && prompt !== null,
    handleDirectKey,
    handlePromptInput,
    handlePromptKey,
    updateSearch,
    enterLabelStage,
    handleLabelKey,
    refresh,
    cancel,
    dispose,
  }
}

function isPrintable(event: KeyboardEvent): boolean {
  return !event.ctrlKey && !event.altKey && !event.metaKey && Array.from(event.key).length === 1
}

function isFindKey(event: KeyboardEvent): boolean {
  const ctrl = event.ctrlKey || event.metaKey
  if (!ctrl || event.altKey || event.shiftKey) return event.key === 'F3'
  const key = event.key.toLowerCase()
  return key === 'f' || key === 'h'
}

function swallow(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}
