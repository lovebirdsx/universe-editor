/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Global keydown → KeybindingsRegistry chord state machine → command execution.
 *  Supports single-stroke and 2-stroke chord bindings (e.g. Ctrl+K Ctrl+S),
 *  with transient status-bar feedback while a chord is pending.
 *--------------------------------------------------------------------------------------------*/

import { useLayoutEffect, useRef } from 'react'
import {
  isElementLike,
  isHTMLElementLike,
  isAltRemoveShortcut,
  setKeybindingChordPending,
} from '@universe-editor/workbench-ui'
import {
  ICommandService,
  IContextKeyService,
  IStatusBarService,
  CommandsRegistry,
  KeybindingsRegistry,
  KeybindingWeight,
  StatusBarAlignment,
  localize,
  type IKeybindingContext,
  type IDisposable,
} from '@universe-editor/platform'
import { useService } from './useService.js'
import { isEditableTarget } from './domUtils.js'
import { formatChord } from './titlebar/keybindingFormat.js'
import { IKeyboardDebugService } from '../services/keybinding/keyboardDebugService.js'
import { IUserKeybindingsService } from '../services/keybindings/UserKeybindingsService.js'
import { getEditorKeybindingContext } from './editor/monaco/editorKeybindingContext.js'
import { MonacoLoader } from './editor/monaco/MonacoLoader.js'
import { isVimViewportStroke } from './editor/vim/vimKeymap.js'
import { recordPerfPhase } from '../services/performance/perfPhases.js'
import {
  formatGuardStop,
  formatKeystrokeTrace,
  type KeyEventDiagnostics,
} from '../services/keybinding/keyboardDebugFormat.js'

import {
  buildKeyString,
  hasFunctionalModifier,
  isModifierOnly,
} from './keybindings/keyEventUtils.js'
import {
  isShellControlStroke,
  isTerminalSkipShellCommand,
} from './panel/terminal/terminalKeyRouting.js'

const CHORD_TIMEOUT_MS = 1500

const QUICK_INPUT_NATIVE_NAVIGATION_KEYS = new Set(['arrowleft', 'arrowright', 'home', 'end'])
const QUICK_INPUT_NATIVE_PRIMARY_SHORTCUTS = new Set(['a', 'c', 'v', 'x', 'z', 'y'])
const QUICK_INPUT_OWNED_KEYS = new Set(['enter', 'arrowup', 'arrowdown', 'pageup', 'pagedown'])
const QUICK_INPUT_PICKER_ALIASES = new Set(['j', 'k'])
const QUICK_INPUT_ALT_ALIAS_CODES = new Set(['KeyJ', 'KeyK'])

function isNativeEditableKey(e: KeyboardEvent): boolean {
  if (!isEditableTarget(e.target)) return false
  const key = e.key.toLowerCase()
  return key === 'delete' || key === 'backspace'
}

function isQuickInputNativeEditingKey(e: KeyboardEvent): boolean {
  if (!isEditableTarget(e.target)) return false

  const key = e.key.toLowerCase()
  if (e.key.length === 1 && !hasFunctionalModifier(e)) return true
  if (isNativeEditableKey(e)) return true

  if (QUICK_INPUT_NATIVE_NAVIGATION_KEYS.has(key)) return true

  const primaryModifier = e.ctrlKey || e.metaKey
  if (!primaryModifier) return false

  return QUICK_INPUT_NATIVE_PRIMARY_SHORTCUTS.has(key)
}

function isQuickInputOwnedKey(e: KeyboardEvent): boolean {
  const key = e.key.toLowerCase()
  if (QUICK_INPUT_OWNED_KEYS.has(key)) return true
  if (!isEditableTarget(e.target)) return false
  if (e.metaKey || e.shiftKey) return false

  // Every picker answers Ctrl+J/K. Ctrl+P/N stay ordinary global commands and
  // are swallowed by the quickInputVisible branch below (execute is suppressed
  // for non-Escape keys), so the modal cannot leak Quick Open / New File.
  if (e.ctrlKey && !e.altKey) return QUICK_INPUT_PICKER_ALIASES.has(key)

  // The Alt+S gesture keeps Alt held while J/K move. macOS Option+letter
  // composes a character (∆/˚), so also match the physical key. AltGr reports
  // Ctrl+Alt and must not count as Alt.
  if (e.altKey && !e.ctrlKey) {
    return QUICK_INPUT_PICKER_ALIASES.has(key) || QUICK_INPUT_ALT_ALIAS_CODES.has(e.code)
  }
  return false
}

// Modal dialogs rendered by RendererDialogService own their keyboard events
// entirely. Walk up from the event target to detect if we're inside one.
function isInsideRendererDialog(target: EventTarget | null): boolean {
  let el: Element | null = isElementLike(target) ? target : null
  while (el) {
    if (el.getAttribute?.('data-renderer-dialog') !== null) return true
    const parent = el.parentElement
    el = isElementLike(parent) ? parent : null
  }
  return false
}

// Floating UI popups (Select dropdowns, context menus) move focus into a
// body-level portal and run their own dismiss/navigation handlers on bubble.
// Claiming a key here would stop it before their handlers see it — Escape in
// particular, which a native <select> popup used to get from the browser.
function isInsideFloatingPopup(target: EventTarget | null): boolean {
  const el: Element | null = isElementLike(target) ? target : null
  return el?.closest?.('[data-floating-ui-portal]') != null
}

interface PendingChord {
  key: string
  entry: IDisposable
  timer: ReturnType<typeof setTimeout>
}

function diagTime(): string {
  const d = new Date()
  const pad = (n: number, len = 2) => String(n).padStart(len, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

function toDiagnostics(e: KeyboardEvent, builtKey: string): KeyEventDiagnostics {
  const targetTag = isHTMLElementLike(e.target) ? e.target.tagName : '<non-element>'
  return {
    time: diagTime(),
    code: e.code,
    key: e.key,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
    meta: e.metaKey,
    isComposing: e.isComposing,
    builtKey,
    targetTag,
    isEditable: isEditableTarget(e.target),
  }
}

export function useGlobalKeybindingHandler(targetDocument: Document = document): void {
  const commandService = useService(ICommandService)
  const contextKeyService = useService(IContextKeyService)
  const statusBarService = useService(IStatusBarService)
  const keyboardDebugService = useService(IKeyboardDebugService)
  const userKeybindings = useService(IUserKeybindingsService)
  const pendingRef = useRef<PendingChord | null>(null)

  // Layout effect: auxiliary windows must accept shortcuts as soon as their
  // content commits, not one passive-effect flush later.
  useLayoutEffect(() => {
    function clearChord() {
      setKeybindingChordPending(targetDocument, false)
      const p = pendingRef.current
      if (!p) return
      clearTimeout(p.timer)
      p.entry.dispose()
      pendingRef.current = null
    }

    function enterChord(key: string) {
      clearChord()
      // The Vim window-capture listeners run before this document-capture
      // dispatcher; tell them to yield the second stroke so `Ctrl+K Ctrl+J`
      // still completes instead of moving the cursor.
      setKeybindingChordPending(targetDocument, true)
      const entry = statusBarService.addEntry({
        text: localize('keybinding.chordPending', '({key}) was pressed. Waiting for second key…', {
          key: formatChord([key]),
        }),
        alignment: StatusBarAlignment.Left,
        priority: 10_000,
      })
      const timer = setTimeout(() => clearChord(), CHORD_TIMEOUT_MS)
      pendingRef.current = { key, entry, timer }
    }

    // Phase attribution for the interaction-perf watchdog: release logs showed
    // this capture handler blocking 120-260ms with no in-window phases, so the
    // resolve/dispatch split is recorded explicitly to localize the cost.
    const resolveWithPhase = (
      key: string,
      context: IKeybindingContext,
      pending?: readonly string[],
    ) =>
      recordPerfPhase('keybinding.resolve', () =>
        KeybindingsRegistry.resolveKeystroke(key, context, pending),
      )

    const executeWithPhase = (command: string, args: unknown) =>
      recordPerfPhase(`keybinding.command:${command}`, () => {
        void commandService.executeCommand(command, ...(args !== undefined ? [args] : []))
      })

    // Resolve the single-stroke binding for a skip-shell exemption. Chord-first
    // resolution is intentionally bypassed: Ctrl+K must stay a shell key even
    // though Ctrl+K Ctrl+S is bound.
    const terminalSkipCommand = (stroke: string): string | undefined => {
      const command = KeybindingsRegistry.resolveKeybinding(stroke, contextKeyService)
      if (command === undefined || !isTerminalSkipShellCommand(command)) return undefined
      return CommandsRegistry.getCommand(command) !== undefined ? command : undefined
    }

    // Single document capture-phase listener. It always runs *before* Monaco's
    // own dispatch, then decides per keystroke who wins — by consulting the one
    // registry (KeybindingsRegistry) for every key, focused editor or not.
    //
    // The registry is the single arbiter. Monaco's own default keys are mirrored
    // into it at the lowest tier (KeybindingWeight.MonacoDefault, gated on
    // `editorFocus`), so a winning binding falls into two cases:
    //
    //  - weight === MonacoDefault → the key is Monaco's. We *defer*: return
    //    without preventDefault so the event reaches Monaco's own context-aware
    //    dispatch (Find, ESC, IntelliSense, Ctrl+K chords keep working with
    //    Monaco's real internal when-clauses).
    //
    //  - weight > MonacoDefault → a project / extension / user / vscode binding
    //    outranks any Monaco default on this key. We claim it (preventDefault +
    //    stopPropagation) and run the command. A user override that *disables* a
    //    Monaco default is a negation entry in the registry, so the default no
    //    longer wins and the key falls through to Monaco as plain input.
    //
    // This removes the old bubble listener and its `e.defaultPrevented` probe:
    // "did Monaco consume this" is now answered by the registry's weight rather
    // than by inspecting Monaco's side effects.
    const runResolution = (e: KeyboardEvent) => {
      const dbg = keyboardDebugService.enabled
      // IME composition owns every keystroke until it commits. keyCode 229 is
      // the legacy "composition" sentinel Chromium reports while e.isComposing
      // is true, so guarding on either keeps multi-cursor / chord shortcuts from
      // misfiring mid-composition (matches VSCode's _dispatch IME guard).
      if (e.isComposing || e.keyCode === 229) {
        if (dbg) {
          keyboardDebugService.append(
            formatGuardStop(toDiagnostics(e, buildKeyString(e)), 'IME composition in progress'),
          )
        }
        return
      }
      if (isModifierOnly(e.key)) {
        if (dbg) {
          keyboardDebugService.append(
            formatGuardStop(
              toDiagnostics(e, e.key.toLowerCase()),
              'modifier key alone (no stroke)',
            ),
          )
        }
        return
      }
      // RendererDialogService dialogs handle their own keyboard events; never
      // intercept from inside them (would prevent Escape from closing dialogs).
      if (isInsideRendererDialog(e.target)) {
        if (dbg) {
          keyboardDebugService.append(
            formatGuardStop(
              toDiagnostics(e, buildKeyString(e)),
              'focus is inside a modal dialog (dialog owns its keys)',
            ),
          )
        }
        return
      }

      if (isInsideFloatingPopup(e.target)) {
        if (dbg) {
          keyboardDebugService.append(
            formatGuardStop(
              toDiagnostics(e, buildKeyString(e)),
              'focus is inside a floating popup (the popup owns its keys)',
            ),
          )
        }
        return
      }

      const context = getEditorKeybindingContext(contextKeyService, e.target)
      if (context.get('quickInputVisible') === true) {
        clearChord()
        const key = buildKeyString(e)
        if (isQuickInputNativeEditingKey(e) || isQuickInputOwnedKey(e) || isAltRemoveShortcut(e)) {
          if (dbg) {
            keyboardDebugService.append(
              formatGuardStop(
                toDiagnostics(e, key),
                'Quick Input is open and owns this key (native editing/navigation/row removal)',
              ),
            )
          }
          return
        }

        const result = resolveWithPhase(key, context)
        if (dbg) {
          const trace = KeybindingsRegistry.traceKeystroke(key, context, undefined)
          const note =
            result.kind === 'execute' && e.key.toLowerCase() !== 'escape'
              ? '\n  ⤫ Quick Input is open: only Escape is honored, command not run'
              : result.kind === 'no-match'
                ? '\n  ⤫ Quick Input is open: key not bound, passed to Quick Input'
                : ''
          keyboardDebugService.append(formatKeystrokeTrace(toDiagnostics(e, key), trace) + note)
        }
        if (result.kind === 'no-match') return

        e.preventDefault()
        e.stopPropagation()
        if (result.kind === 'execute' && e.key.toLowerCase() === 'escape') {
          executeWithPhase(result.command, result.args)
        }
        return
      }

      // The integrated terminal owns Ctrl+<letter> while it has DOM focus: those
      // are the shell's C0 control keys. Anchor on the host as well, so a stale
      // terminalFocus cannot swallow workbench shortcuts outside the terminal.
      const terminalOwnsKeyboard =
        context.get('terminalFocus') === true &&
        isElementLike(e.target) &&
        e.target.closest('[data-terminal-id]') != null

      if (terminalOwnsKeyboard) {
        // A chord started before focus moved into the terminal must not claim
        // the first shell stroke: the pending branch below is unconditional.
        if (pendingRef.current !== null) clearChord()

        if (isShellControlStroke(e)) {
          const stroke = buildKeyString(e)
          const skipCommand = terminalSkipCommand(stroke)
          if (skipCommand !== undefined) {
            if (dbg) {
              keyboardDebugService.append(
                formatGuardStop(
                  toDiagnostics(e, stroke),
                  `terminalFocus: ${skipCommand} kept (skip-shell list)`,
                ),
              )
            }
            e.preventDefault()
            e.stopPropagation()
            executeWithPhase(skipCommand, undefined)
            return
          }
          if (dbg) {
            keyboardDebugService.append(
              formatGuardStop(
                toDiagnostics(e, stroke),
                'terminalFocus: Ctrl+<letter> goes to the pty',
              ),
            )
          }
          // No preventDefault/stopPropagation: xterm's helper textarea emits the
          // control byte to the pty.
          return
        }
      }

      const pending = pendingRef.current
      if (pending) {
        // In chord mode — claim the second stroke unconditionally.
        // Prevents Monaco from also acting on the keystroke that completes
        // (or aborts) our chord.
        const secondKey = buildKeyString(e)
        const result = resolveWithPhase(secondKey, context, [pending.key])
        if (dbg) {
          const trace = KeybindingsRegistry.traceKeystroke(secondKey, context, [pending.key])
          const note =
            result.kind === 'no-match'
              ? '\n  ⤫ second key did not complete a chord — chord cancelled'
              : ''
          keyboardDebugService.append(
            formatKeystrokeTrace(toDiagnostics(e, secondKey), trace) + note,
          )
        }
        clearChord()
        if (result.kind === 'execute' && !CommandsRegistry.getCommand(result.command)) {
          if (dbg) {
            keyboardDebugService.append(
              formatGuardStop(
                toDiagnostics(e, secondKey),
                `command not registered: ${result.command}`,
              ),
            )
          }
          return
        }
        e.preventDefault()
        e.stopPropagation()
        if (result.kind === 'execute') {
          executeWithPhase(result.command, result.args)
        }
        return
      }

      const key = buildKeyString(e)

      // Vim Normal mode claims Ctrl+F/B/D/U/E/Y while a Vim-enabled editor
      // holds text focus. The registry's window-capture listener normally
      // consumes these first; this guard is the safety net for a controller
      // that is disabled or unfocused mid-flight, so Find / Toggle Panel /
      // Redo never fire in Normal mode. A User binding still wins: the Vim
      // dispatcher yielded to it, so fall through and execute it here.
      if (
        context.get('vimNormalMode') === true &&
        context.get('editorTextFocus') === true &&
        isVimViewportStroke(e) &&
        !KeybindingsRegistry.hasBindingAtOrAbove(key, KeybindingWeight.User, context)
      ) {
        if (dbg) {
          keyboardDebugService.append(
            formatGuardStop(toDiagnostics(e, key), 'Vim Normal mode owns this viewport stroke'),
          )
        }
        e.preventDefault()
        e.stopPropagation()
        return
      }

      const result = resolveWithPhase(key, context)
      const diag = dbg ? toDiagnostics(e, key) : undefined
      if (dbg && diag) {
        const trace = KeybindingsRegistry.traceKeystroke(key, context, undefined)
        keyboardDebugService.append(formatKeystrokeTrace(diag, trace))
        if (result.kind === 'no-match') {
          const all = KeybindingsRegistry.getAllKeybindings()
          const sameKey = all.filter(
            (kb) => (kb.chords ? kb.chords[0] : kb.key)?.toLowerCase() === key,
          )
          const d = userKeybindings.diagnostics
          const cmds = CommandsRegistry.getCommands()
          let editorActionCmds = 0
          for (const id of cmds.keys()) if (id.startsWith('editor.action.')) editorActionCmds++
          const hasCopy = cmds.has('editor.action.copyLinesDownAction')
          keyboardDebugService.append(
            `  diag: registry=${all.length} bindings | same-key(ignoring when)=${sameKey.length}` +
              ` | monaco bridged=${MonacoLoader.actionsBridged}` +
              ` | cmds total=${cmds.size} editor.action.*=${editorActionCmds} hasCopyLinesDown=${hasCopy}` +
              ` | vscode-keybindings: parsed=${d.vscodeParsedCount} registered=${d.vscodeRegisteredCount}` +
              ` path=${d.vscodeFilePath ?? '<unresolved>'}`,
          )
        }
      }
      if (result.kind === 'no-match') return

      // A Monaco default won unopposed: defer to Monaco's own dispatch. Don't
      // preventDefault — let the event reach Monaco so its context-aware
      // keybinding service runs the key with its real internal when-clauses
      // (find-widget ESC, IntelliSense, Ctrl+K chords). Any higher-weight
      // binding would have outranked this, so reaching here means no project /
      // extension / user binding claims the key.
      if (result.weight === KeybindingWeight.MonacoDefault) {
        if (dbg && diag) {
          keyboardDebugService.append(
            formatGuardStop(diag, 'Monaco default won unopposed: deferred to Monaco dispatch'),
          )
        }
        return
      }

      // Reserve printable single-character keys (without ctrl/alt/meta) and the
      // native editing keys (Delete/Backspace) for text input. A focused Monaco
      // editor counts as a text surface even though its EditContext host is not
      // a DOM-editable element — `editorTextFocus` (file editors) and
      // `acpPromptInputFocused` (the ACP prompt input) are the reliable signals —
      // so a global Delete binding (e.g. delete-file) never steals the editor's key.
      //
      // Vim Normal mode is the exception: those keys are commands there, and the
      // Vim dispatcher has already yielded explicitly for a User binding (it
      // claims every other Normal-mode stroke on window capture). Dropping them
      // here would honor neither side.
      const inTextSurface =
        isEditableTarget(e.target) ||
        context.get('editorTextFocus') === true ||
        context.get('acpPromptInputFocused') === true
      const inVimNormalSurface =
        (context.get('vimNormalMode') === true &&
          (context.get('editorTextFocus') === true ||
            // The ACP prompt is a Monaco editor surface too, but it deliberately
            // does not bridge `editorTextFocus`; its focus key is this one.
            context.get('acpPromptInputFocused') === true)) ||
        context.get('vimTerminalNormalMode') === true
      const userBindingOwnsKey = result.kind === 'execute' && result.weight >= KeybindingWeight.User
      const k = e.key.toLowerCase()
      const isVimUserCommand = inVimNormalSurface && userBindingOwnsKey
      const isPrintableTyping =
        e.key.length === 1 && !hasFunctionalModifier(e) && inTextSurface && !isVimUserCommand
      const isNativeEditing =
        inTextSurface && (k === 'delete' || k === 'backspace') && !isVimUserCommand
      if (isPrintableTyping || isNativeEditing) {
        if (dbg && diag) {
          keyboardDebugService.append(
            formatGuardStop(
              diag,
              'key reserved for text input (editable target, no functional modifier)',
            ),
          )
        }
        return
      }

      if (result.kind === 'execute' && !CommandsRegistry.getCommand(result.command)) {
        if (dbg && diag) {
          keyboardDebugService.append(
            formatGuardStop(diag, `command not registered: ${result.command}`),
          )
        }
        return
      }

      // A chord must never start while the terminal owns the keyboard. Every
      // shipped chord begins with Ctrl+K (a shell control key); this also covers
      // a future non-Ctrl prefix. A skip-shell single binding on the same key
      // still wins (e.g. a user rebind of the command palette).
      if (result.kind === 'enter-chord' && terminalOwnsKeyboard) {
        const skipCommand = terminalSkipCommand(key)
        if (skipCommand !== undefined) {
          if (dbg && diag) {
            keyboardDebugService.append(
              formatGuardStop(diag, `terminalFocus: ${skipCommand} kept (skip-shell list)`),
            )
          }
          e.preventDefault()
          e.stopPropagation()
          executeWithPhase(skipCommand, undefined)
          return
        }
        if (dbg && diag) {
          keyboardDebugService.append(formatGuardStop(diag, 'terminalFocus: chord not started'))
        }
        return
      }

      e.preventDefault()
      e.stopPropagation()
      if (result.kind === 'execute') {
        executeWithPhase(result.command, result.args)
      } else {
        recordPerfPhase('keybinding.chordEnter', () => enterChord(result.pending[0]!))
      }
    }

    // One capture-phase listener for the whole document. Editor-focus
    // arbitration lives inside runResolution (monacoDeferDecision), so there is
    // no second bubble listener and no dependency on e.defaultPrevented.
    const captureHandler = (e: KeyboardEvent) => {
      runResolution(e)
    }

    const view = targetDocument.defaultView ?? window
    const clearOnBlur = (): void => clearChord()
    // Focus moving into the terminal must drop a chord pending started elsewhere;
    // otherwise its timer would claim the first shell stroke.
    const chordClearOnTerminalFocus = contextKeyService.onDidChangeContext((ev) => {
      if (
        ev.affectsContextKey('terminalFocus') &&
        contextKeyService.get('terminalFocus') === true
      ) {
        clearChord()
      }
    })
    targetDocument.addEventListener('keydown', captureHandler, true)
    view.addEventListener('blur', clearOnBlur)
    return () => {
      targetDocument.removeEventListener('keydown', captureHandler, true)
      view.removeEventListener('blur', clearOnBlur)
      chordClearOnTerminalFocus.dispose()
      clearChord()
    }
  }, [
    commandService,
    contextKeyService,
    statusBarService,
    keyboardDebugService,
    userKeybindings,
    targetDocument,
  ])
}
