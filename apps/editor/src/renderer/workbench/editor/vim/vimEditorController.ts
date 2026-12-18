/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Binds the pure Vim core to one Monaco instance. The controller owns the
 *  Normal/Insert/Visual state, mirrors the mode onto the `vimMode` / `vimNormalMode`
 *  context keys, and dispatches each command to the module that implements it:
 *    vimEdits.ts       operators, paste, join, Visual actions, Insert entry/exit, undo grouping
 *    vimViewport.ts    folds, screen-row motions, zt/zz/zb, H/M/L, Ctrl+E/Y
 *    vimSearchController.ts  `/` `?` `n` `N` `*` `#` and hlsearch highlights
 *    vimInputMethod.ts window-wide IME ownership
 *  It never installs DOM listeners itself — the registry routes keystrokes here
 *  on window capture.
 *
 *  Beyond the per-keystroke dispatch it keeps what a single keystroke cannot:
 *  the Visual anchor/cursor pair (rendered into Monaco selections, never read back),
 *  the Insert session that `.` needs to replay, the block cursor, and the registers
 *  that live on the system clipboard.
 *
 *  New command: add its type to `VimCommand` (vimTypes.ts); `COMMAND_HANDLERS`
 *  is a `Record` over every type, so the compiler lists what is still missing.
 *--------------------------------------------------------------------------------------------*/

import {
  type IConfigurationService,
  type IContextKeyService,
  type IDisposable,
} from '@universe-editor/platform'
import {
  VIM_DEFAULT_KEYMAP,
  readClipboardText,
  writeClipboardText,
  type IVimPendingHint,
} from '@universe-editor/workbench-ui'
import type { monaco } from '../monaco/MonacoLoader.js'
import { isSymbolNavigationAction } from '../../../actions/gotoLocationActions.js'
import type { IVimModeService } from '../../../services/vim/vimModeService.js'
import { VIM_APP_KEYMAP, VIM_CTRL_D_ADD_NEXT_ENTRY } from '../../../services/vim/vimAppKeymap.js'
import { VIM_CORE_IDS, VIM_CORE_KEYMAP_ENTRIES } from '../../../services/vim/vimCoreKeymap.js'
import { formatVimKeys } from '../../../services/vim/vimKeyFormat.js'
import {
  LEADER_TOKEN,
  isModifierChord,
  resolveUserEditorEntries,
} from '../../../services/vim/vimKeymapMerge.js'
import { matchesWhen } from '../../../services/vim/vimKeymapRuntime.js'
import { VIM_SURFACE_KEYMAPS } from '../../../services/vim/vimSurfaceKeymaps.js'
import type { IVimInputMethodService } from '../../../../shared/ipc/vimInputMethodService.js'
import { affectsBridgedEditorOption } from '../monaco/editorOptionsFromConfig.js'
import { dismissContentHover, isShowHoverCommand } from './vimEditorHover.js'
import { createVimEdits, visualStartPosition } from './vimEdits.js'
import { createVimYankHighlight } from './vimYankHighlight.js'
import { createFlashSession } from './flash/flashSession.js'
import type { FlashConfig, FlashSessionSpec, FlashTarget } from './flash/flashTypes.js'
import type { FlashEditorEntry } from './flash/flashHost.js'
import {
  reassertInputMethod,
  releaseInputMethod,
  requestInputMethod,
  suspendInputMethod,
} from '../../../services/inputMethod/vimInputMethod.js'
import { consumeEvent, isImeKeyEvent, toVimKeyInput } from './vimKeyUtils.js'
import {
  buildPrefixTables,
  effectiveCount,
  formatPendingKeys,
  idle,
  isAwaitingCharArg,
  reduceVimKey,
  type VimCoreKeymapOverrides,
  type VimCoreRemap,
} from './vimKeymap.js'
import { computeVimPendingHint } from './vimPendingHints.js'
import type { VimCoreUserMapping } from './vimUserKeymap.js'
import {
  compileVimCoreUserKeymap,
  filterVimCoreUserMappings,
  type VimCoreUserKeymap,
} from './vimUserKeymapCompile.js'
import { clampNormalPosition } from './vimMotions.js'
import {
  caretSelection,
  dedupePositions,
  multiCursorKind,
  readSelections,
  selectionCaret,
  selectionRange,
} from './vimSelections.js'
import { getVimRegister, isVimClipboardRegister, type VimRegisterContent } from './vimRegisters.js'
import { createVimSearchController } from './vimSearchController.js'
import {
  getLastVimChange,
  getLastVimFind,
  getLastVimInsertReplay,
  insertReplayText,
  isRepeatableChange,
  isWriteCommand,
  recordFind,
  setLastVimChange,
  withCount,
  type VimInsertOp,
  type VimInsertReplay,
} from './vimSession.js'
import { extendVisualByTextObject } from './vimTextObjects.js'
import {
  INITIAL_VIM_STATE,
  comparePositions,
  isVisualMode,
  type VimCommand,
  type VimEditor,
  type VimEditorSelection,
  type VimLastChange,
  type VimMode,
  type MultiCursorKind,
  type VimMotion,
  type VimMotionArgs,
  type VimPosition,
  type VimState,
  type VimTextModel,
} from './vimTypes.js'
import {
  selectionFromExtent,
  visualEolAfterMotion,
  visualExtent,
  visualMonacoSelections,
  type VimVisualSelection,
} from './vimVisual.js'
import { createVimViewport } from './vimViewport.js'

/** Normal-mode Escape with nothing to cancel hands focus to the editor tab strip. */
const FOCUS_EDITOR_TABS_COMMAND = 'workbench.action.focusEditorTabs'

/** Flash options are read live; changing any of them abandons the labels in flight. */
const FLASH_CONFIG_KEYS = [
  'vim.flash.enabled',
  'vim.flash.find.enabled',
  'vim.flash.find.jumpToFirst',
  'vim.flash.search.enabled',
  'vim.flash.crossSplit',
  'vim.flash.labelChars',
  'vim.flash.maxTargets',
] as const

const DEFAULT_CURSOR_STYLE = 'line'

/** Built-in catalog used to resolve `vim.keymap` overrides/inheritance for the core. */
const CORE_BUILT_IN_ENTRIES = [
  ...VIM_DEFAULT_KEYMAP,
  ...VIM_APP_KEYMAP,
  ...VIM_SURFACE_KEYMAPS,
  ...VIM_CORE_KEYMAP_ENTRIES,
  VIM_CTRL_D_ADD_NEXT_ENTRY,
]

type CursorStyle = NonNullable<monaco.editor.IEditorOptions['cursorStyle']>

export interface IVimEditorController extends IDisposable {
  readonly editor: VimEditor
  /** Vim is on globally and for the editor surface. */
  isEnabled(): boolean
  /** Whether this editor is the one currently holding Monaco's text focus. */
  hasTextFocus(): boolean
  /** Route one keydown; returns true when Vim consumed it. */
  handleKeyDown(event: KeyboardEvent): boolean
  /**
   * End Visual mode when Monaco's live selection no longer matches the one Vim
   * rendered (a menu command, a mouse click, an external edit). Safe to call at
   * any time; a no-op when nothing changed or the controller is disposed.
   */
  dropStaleVisual(): void
  /** The next key is consumed as the argument of `f`/`t`/`r`/`"`/`i`/`a` (a leader key must not steal it). */
  isAwaitingCharArg(): boolean
  /** The shared engine is about to take a leader / chord stroke: drop flash labels the core only overlays. */
  releaseForEngine(): void
  /** A Vim-owned text input (flash prompt, search box) holds the keyboard. */
  isTextInputFocused(): boolean
  /** Count typed before a workbench chord the engine takes over; undefined keeps the stroke in the core. */
  takeCount(): number | undefined
  /** Which-key candidates for the core's pending prefix; undefined while Insert or idle. */
  getPendingHint(): IVimPendingHint | undefined
}

export interface VimClipboard {
  readText(): Promise<string>
  writeText(text: string): Promise<void>
}

export interface VimFlashOptions {
  /** Mounted editors, in registration order; the source editor is added by the controller. */
  readonly getEditors: () => readonly FlashEditorEntry[]
  /** Focus a picked editor (and its group) before moving the cursor. */
  readonly focusEditor?: (editor: VimEditor, groupId?: number) => void
}

export interface IVimEditorControllerOptions {
  readonly editor: VimEditor
  /**
   * Identifies this editor surface for per-surface mode memory. A function is
   * re-read when the Monaco model changes, so one editor instance reused across
   * tabs follows the active input's key without being rebuilt.
   */
  readonly surfaceKey: string | (() => string)
  readonly configService: IConfigurationService
  readonly contextKeyService: IContextKeyService
  readonly vimModeService: IVimModeService
  readonly inputMethodService: IVimInputMethodService
  /**
   * Executes workbench command ids that are not Monaco actions (`]c` / `[c`,
   * and the idle-Escape `workbench.action.focusEditorTabs`). Monaco actions go
   * through `editor.trigger` instead so the controller keeps working when the
   * commands registry is not ready yet.
   */
  readonly executeCommand?: (id: string, args?: unknown) => unknown
  readonly executeSymbolNavigation?: (id: string) => unknown
  /**
   * Editor-surface hook for `m`. Receives the Normal caret or the Visual
   * selection's top-left corner. Return true when a menu was opened; false
   * makes the key report `Unsupported` instead of being swallowed silently.
   */
  readonly showContextMenu?: (anchor: VimPosition) => boolean
  /**
   * Monaco's configured line height. Only the sticky-scroll row math needs it;
   * call sites pass `editor.getOption(EditorOption.lineHeight)` and fakes may
   * omit it.
   */
  readonly getLineHeight?: () => number
  /** The system clipboard behind `"+` / `"*` and `vim.useSystemClipboard`; defaults to the host clipboard. */
  readonly clipboard?: VimClipboard
  /** Flash label jumping; absent in surfaces that must keep `s` as substitute-char. */
  readonly flash?: VimFlashOptions
  /** The typed-so-far sequence (`2d`, `"a`, `g`) changed; `''` means nothing is pending. */
  readonly onPendingKeysChange?: (keys: string) => void
  /** A printable key was swallowed because Vim has no command for it. */
  readonly onUnsupportedKey?: (key: string) => void
  /**
   * The editor's Normal/Insert/Visual sub-mode changed. `surfaceKey` is the
   * controller's own key (it follows the model swap), not the host's current
   * input: during a tab switch the host may already report the next file while
   * this controller still drives the previous one.
   */
  readonly onSubModeChange?: (mode: VimMode, surfaceKey: string) => void
  /** The buffer cannot be edited right now: write commands are refused and Insert is left. */
  readonly isReadOnly?: () => boolean
  /**
   * Mode a surface with no stored memory starts in. File editors start in
   * Normal; the agent prompt input starts in Insert so it is typeable on focus.
   */
  readonly defaultMode?: 'normal' | 'insert'
  /**
   * Workbench command an idle Normal Escape runs when there is nothing to
   * cancel. Defaults to the editor tab strip; the agent prompt hands focus
   * back to the chat timeline instead.
   */
  readonly idleEscapeCommand?: string
}

interface CommandContext {
  /** The `"x` register selected for this command. */
  readonly register: string | null
}

type CommandHandlers = {
  readonly [K in VimCommand['type']]: (
    command: Extract<VimCommand, { type: K }>,
    context: CommandContext,
  ) => void
}

/** What is needed to replay and finish the Insert session a command opened. */
interface InsertRecording {
  readonly start: VimPosition
  readonly command: VimCommand | null
  /** Set when the session's text should be stored for `.`. */
  readonly change: VimLastChange | null
  /** The keystrokes of the session, replayed through Monaco so auto-indent / auto-close fire again. */
  ops: VimInsertOp[]
  /** Something the key stream cannot reproduce happened (IME, Ctrl chord, paste): replay the net text. */
  opaque: boolean
  /** The caret was moved by arrow keys; Vim's `.` only repeats what was typed afterwards. */
  movedAway: boolean
  /** The session started with several cursors: no `.` replay, no counted insert. */
  readonly multi: boolean
}

/** The same cursor column that j / k keep, remembered together with where we left the cursor. */
interface DesiredColumn {
  readonly column: number
  readonly at: VimPosition
}

/** `gj` / `gk`'s screen column: an offset inside a display row, kept across short rows. */
interface DesiredDisplayOffset {
  readonly offset: number
  readonly at: VimPosition
}

const END_OF_LINE_COLUMN = Number.MAX_SAFE_INTEGER
const MOVE_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])
const IGNORED_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'])

function toMonaco(position: VimPosition): { lineNumber: number; column: number } {
  return { lineNumber: position.line, column: position.column }
}

const defaultClipboard: VimClipboard = {
  readText: () => readClipboardText(),
  writeText: (text) => writeClipboardText(text),
}

export function createVimEditorController(
  options: IVimEditorControllerOptions,
): IVimEditorController {
  const {
    editor,
    surfaceKey,
    configService,
    contextKeyService,
    vimModeService,
    inputMethodService,
    executeCommand: runPlatformCommand,
    showContextMenu,
    getLineHeight,
    clipboard = defaultClipboard,
    flash: flashOptions,
    onPendingKeysChange,
    onUnsupportedKey,
    onSubModeChange,
    isReadOnly,
    defaultMode = 'normal',
    idleEscapeCommand = FOCUS_EDITOR_TABS_COMMAND,
  } = options
  const resolveSurfaceKey = typeof surfaceKey === 'function' ? surfaceKey : () => surfaceKey
  // The key follows the model: until Monaco swaps models the controller is still
  // driving the old input, so writes must not land on the newly active key.
  let currentSurfaceKey = resolveSurfaceKey()
  // A surface returns in the mode it left (focus may sit in a list meanwhile).
  let state: VimState = { ...INITIAL_VIM_STATE, mode: readStoredMode() }
  // Keymap snapshots are compared lazily on every key / hint request: the
  // configuration event order and leader changes both stay out of the picture.
  let userKeymapSnapshot = vimModeService.getUserKeymap()
  let leaderSnapshot = vimModeService.getLeader()
  let prefixTables = buildPrefixTables(readCoreOverrides())
  let coreUserKeymap: VimCoreUserKeymap = compileCoreKeymap()
  const keymapIssueOwner = {}
  let reportedCoreIssues: readonly string[] = []
  reportCoreIssues()

  function compileCoreKeymap(): VimCoreUserKeymap {
    const entries = resolveUserEditorEntries(
      CORE_BUILT_IN_ENTRIES,
      userKeymapSnapshot,
      leaderSnapshot,
    ).filter(({ entry }) => !VIM_CORE_IDS.has(entry.id))
    return compileVimCoreUserKeymap(entries, prefixTables)
  }

  function reportCoreIssues(): void {
    const issues = coreUserKeymap.issues
    if (
      issues.length === reportedCoreIssues.length &&
      issues.every((issue, index) => issue === reportedCoreIssues[index])
    ) {
      return
    }
    reportedCoreIssues = issues
    vimModeService.setEditorKeymapIssues?.(keymapIssueOwner, issues)
  }

  function refreshCoreKeymap(): void {
    const entries = vimModeService.getUserKeymap()
    const leader = vimModeService.getLeader()
    if (entries === userKeymapSnapshot && leader === leaderSnapshot) return
    userKeymapSnapshot = entries
    leaderSnapshot = leader
    prefixTables = buildPrefixTables(readCoreOverrides())
    coreUserKeymap = compileCoreKeymap()
    reportCoreIssues()
  }

  function activeCoreMappings(): readonly VimCoreUserMapping[] {
    refreshCoreKeymap()
    return filterVimCoreUserMappings(coreUserKeymap, (when) => matchesWhen(contextKeyService, when))
  }

  function readCoreOverrides(): VimCoreKeymapOverrides {
    const disabled = new Set<string>()
    const remapped = new Map<string, VimCoreRemap>()
    const leader = vimModeService.getLeader()
    for (const item of vimModeService.getUserKeymap()) {
      if (item.id === undefined || !VIM_CORE_IDS.has(item.id)) continue
      if (item.unbind) {
        disabled.add(item.id)
        continue
      }
      const keys = item.keys
      const first = keys?.[0]
      if (keys === undefined || first === undefined) continue
      const second = keys[1]
      if (keys.length === 2 && second !== undefined && (first === '[' || first === ']')) {
        remapped.set(item.id, { kind: first, key: second })
        continue
      }
      if (first === LEADER_TOKEN || first === leader || isModifierChord(first)) {
        // A workbench alias replaces the core key; mergeVimKeymap adds the alias.
        disabled.add(item.id)
        continue
      }
      console.warn(
        `[vim] ${item.id}: core entries take a "[x" / "]x" sequence or a leader/modifier alias; ignoring`,
      )
    }
    return { disabled, remapped }
  }
  let enabled = configService.get<boolean>('vim.enabled') === true
  let surfaceEnabled = configService.get<boolean>('vim.surfaces.editor') !== false
  let autoSwitchInputMethod = configService.get<boolean>('vim.autoSwitchInputMethod') !== false
  let flashEnglishInputMethod = configService.get<boolean>('vim.flash.englishInputMethod') !== false
  let useSystemClipboard = configService.get<boolean>('vim.useSystemClipboard') === true
  let deleteCharToBlackHole = configService.get<boolean>('vim.deleteCharToBlackHole') === true
  let textFocused = false
  const disposables: IDisposable[] = []

  // Visual selection: the controller owns it; Monaco only renders it.
  let visual: VimVisualSelection | null = null
  let lastVisual: VimVisualSelection | null = null
  let renderedSelectionKey: string | null = null
  // Monaco keeps a tracked selection identical across an equal-length edit, so
  // an external change (Sort, replace) needs the content version to be noticed.
  let renderedContentVersion = 0

  // `.` bookkeeping.
  let replaying = false
  let currentChange: VimLastChange | null = null
  let currentCommand: VimCommand | null = null
  let commandFailed = false
  let insertRecording: InsertRecording | null = null

  let deferredChange = false
  let desiredColumn: DesiredColumn | null = null
  let desiredDisplayOffset: DesiredDisplayOffset | null = null
  // Async clipboard paste: a result is applied only if nothing moved on meanwhile.
  let pasteGeneration = 0
  let contentVersion = 0
  let unwantedComposition: {
    readonly contentVersion: number
    readonly visual: VimVisualSelection | null
    readonly selections: readonly VimEditorSelection[] | null
  } | null = null

  let lastReportedPending = ''
  let cursorStyleApplied: 'block' | 'user' | null = null
  let disposed = false
  // Identity for the window-wide input-method ownership (see vimInputMethod.ts).
  const imeOwner = {}

  function readStoredMode(): VimMode {
    return vimModeService.getMode(currentSurfaceKey, defaultMode) === 'insert' ? 'insert' : 'normal'
  }

  function readFlashConfig(): FlashConfig {
    return {
      enabled:
        flashOptions !== undefined && configService.get<boolean>('vim.flash.enabled') !== false,
      findEnabled: configService.get<boolean>('vim.flash.find.enabled') !== false,
      findJumpToFirst: configService.get<boolean>('vim.flash.find.jumpToFirst') !== false,
      searchEnabled: configService.get<boolean>('vim.flash.search.enabled') !== false,
      crossSplit: configService.get<boolean>('vim.flash.crossSplit') !== false,
      labelChars: configService.get<string>('vim.flash.labelChars') ?? 'asdfghjkl',
      maxTargets: configService.get<number>('vim.flash.maxTargets') ?? 300,
    }
  }

  function flashEnabled(): boolean {
    return readFlashConfig().enabled
  }

  /** Vim is on for this editor: globally enabled and the editor surface not switched off. */
  function active(): boolean {
    return enabled && surfaceEnabled
  }

  /** Renderer keystrokes cannot suppress IME composition: Normal mode leaves the input method. */
  function syncInputMethod(): void {
    // A surface without text focus never asks for anything: it only gives back
    // the English it may still hold, so a background editor cannot fight the focused one.
    if (!textFocused) {
      // The flash pattern box is still a Normal-mode surface: start it in
      // English, but drop the lock so the user may switch by hand. The start
      // (`s`) itself asked for English, so the box reuses that layout. This is
      // part of the auto-switch feature: without it Normal never holds English.
      if (autoSwitchInputMethod && flashEnglishInputMethod && flash.inputFocused()) {
        suspendInputMethod(imeOwner, inputMethodService)
        return
      }
      releaseInputMethod(imeOwner, inputMethodService)
      return
    }
    const english = active() && autoSwitchInputMethod && state.mode !== 'insert'
    requestInputMethod(imeOwner, inputMethodService, english ? 'english' : 'native')
  }

  function userCursorStyle(): string {
    return configService.get<string>('editor.cursorStyle') ?? DEFAULT_CURSOR_STYLE
  }

  /** Block cursor in Normal/Visual; the user's own `editor.cursorStyle` comes back for Insert. */
  function syncCursorStyle(force = false): void {
    if (editor.updateOptions === undefined) return
    const target = active() && state.mode !== 'insert' ? 'block' : 'user'
    if (!force && cursorStyleApplied === target) return
    if (target === 'user' && cursorStyleApplied === null) return
    cursorStyleApplied = target
    editor.updateOptions({
      cursorStyle: (target === 'block' ? 'block' : userCursorStyle()) as CursorStyle,
    })
  }

  function syncContextKeys(): void {
    syncInputMethod()
    syncCursorStyle()
    // Never gate this on text focus: a menu (or another surface) may own the
    // keyboard while this editor's Visual state is being cleaned up. Writing the
    // controller's own key only updates its memory; refreshIfActive decides
    // whether the root context keys / status bar need to follow.
    vimModeService.setMode(currentSurfaceKey, state.mode === 'insert' ? 'insert' : 'normal')
    onSubModeChange?.(state.mode, currentSurfaceKey)
  }

  function reportPending(): void {
    const text = formatPendingKeys(state)
    if (text === lastReportedPending) return
    lastReportedPending = text
    onPendingKeysChange?.(text)
  }

  function getPendingHint(): IVimPendingHint | undefined {
    if (disposed || !active() || state.mode === 'insert') return undefined
    if (flash.active) return undefined
    const mappings = activeCoreMappings()
    return computeVimPendingHint(state, prefixTables, mappings)
  }

  function editorPosition(): VimPosition {
    const selection = readSelections(editor)[0]
    if (selection === undefined) return { line: 1, column: 1 }
    return selectionCaret(selection)
  }

  /** What the live Monaco selections mean for this keystroke; Visual keeps its own single range. */
  function readMultiCursorKind(): MultiCursorKind {
    return visual !== null ? 'none' : multiCursorKind(readSelections(editor))
  }

  /**
   * Commands that cannot run per cursor are refused only for real multi-cursor
   * states. One non-empty mouse selection still routes `d/c/y` to the selection
   * operator, but keeps the ordinary Normal meaning for everything else.
   */
  function multiCursorCommandsKind(): MultiCursorKind {
    const kind = readMultiCursorKind()
    return kind === 'selections' && readSelections(editor).length <= 1 ? 'none' : kind
  }

  /** In Visual mode the cursor is the selection's moving end, not Monaco's caret. */
  function getCursor(): VimPosition {
    return visual !== null ? visual.cursor : editorPosition()
  }

  /** `m` opens its menu at the Visual selection's top-left, or under the Normal caret. */
  function contextMenuAnchor(): VimPosition {
    if (visual === null) return getCursor()
    const at = visualStartPosition(visual)
    // A linewise selection starts at column 1 even when the anchor was placed
    // mid-line; the menu belongs at the line's left edge.
    return visual.mode === 'visual-line' ? { line: at.line, column: 1 } : at
  }

  function selectionKey(): string {
    return JSON.stringify(editor.getSelections() ?? [])
  }

  function renderVisual(): void {
    const model = editor.getModel()
    if (model === null || visual === null) return
    editor.setSelections(visualMonacoSelections(model, visual), 'vim')
    renderedSelectionKey = selectionKey()
    renderedContentVersion = contentVersion
    editor.revealPosition({
      lineNumber: visual.cursor.line,
      column: visual.cursor.column,
    })
  }

  function moveCursor(position: VimPosition): void {
    if (visual !== null) {
      const model = editor.getModel()
      visual = {
        ...visual,
        cursor: model === null ? position : clampNormalPosition(model, position),
      }
      renderVisual()
      return
    }
    const monacoPosition = { lineNumber: position.line, column: position.column }
    editor.setPosition(monacoPosition, 'vim')
    editor.revealPosition(monacoPosition)
  }

  /** One caret per position, deduped and clamped; a single position keeps the old scroll behaviour. */
  function setCursors(positions: readonly VimPosition[]): void {
    const model = editor.getModel()
    const clamped = dedupePositions(
      positions.map((position) =>
        model === null ? position : clampNormalPosition(model, position),
      ),
    )
    const first = clamped[0]
    if (first === undefined) return
    if (clamped.length === 1) {
      moveCursor(first)
      return
    }
    editor.setSelections(clamped.map(caretSelection), 'vim')
    editor.revealPosition(toMonaco(first))
  }

  /** Esc with several cursors: keep the primary one, drop the rest. */
  function collapseMultiCursor(): void {
    const selection = readSelections(editor)[0]
    if (selection === undefined) return
    setCursors([selectionCaret(selection)])
  }

  /** Something other than Vim moved the caret in Visual mode (H/M/L, a click): follow it. */
  function followEditorCursor(): void {
    if (visual === null || selectionKey() === renderedSelectionKey) return
    const model = editor.getModel()
    const at = editorPosition()
    visual = { ...visual, cursor: model === null ? at : clampNormalPosition(model, at) }
    renderVisual()
  }

  function leaveVisual(): void {
    if (visual === null) return
    lastVisual = visual
    const cursor = visual.cursor
    visual = null
    renderedSelectionKey = null
    moveCursor(cursor)
  }

  function setMode(mode: VimMode): void {
    if (mode === 'insert') unwantedComposition = null
    if (mode === 'insert' && state.mode !== 'insert') {
      insertRecording = {
        start: getCursor(),
        command: currentCommand,
        change: currentChange,
        ops: [],
        opaque: false,
        movedAway: false,
        multi: readMultiCursorKind() !== 'none',
      }
    }
    state = { ...state, mode }
    syncContextKeys()
  }

  // ── registers ──────────────────────────────────────────────────────────────

  function reportClipboardFailure(action: string, error: unknown): void {
    console.debug(`[vim] system clipboard ${action} failed`, error)
  }

  function writeToClipboard(content: VimRegisterContent, register: string | null): void {
    if (!isVimClipboardRegister(register) && !(register === null && useSystemClipboard)) return
    void clipboard.writeText(content.text).catch((error: unknown) => {
      reportClipboardFailure('write', error)
    })
  }

  function contentFromClipboard(text: string): VimRegisterContent | null {
    const normalized = text.replace(/\r\n?/g, '\n')
    if (normalized === '') return null
    // Text we wrote ourselves keeps its shape (linewise / blockwise) across the round trip.
    const own = getVimRegister(null)
    if (own !== null && own.text === normalized) return own
    return { text: normalized, linewise: normalized.endsWith('\n') }
  }

  /** What `p` should put: synchronous for ordinary registers, a promise when the clipboard is involved. */
  function resolvePasteContent(
    register: string | null,
  ): VimRegisterContent | null | Promise<VimRegisterContent | null> {
    if (!isVimClipboardRegister(register) && !(register === null && useSystemClipboard)) {
      return getVimRegister(register)
    }
    return clipboard.readText().then(contentFromClipboard, (error: unknown) => {
      reportClipboardFailure('read', error)
      return register === null ? getVimRegister(null) : null
    })
  }

  /**
   * Put register content. A synchronous register applies at once; the system
   * clipboard answers later, so its result is dropped when the editor moved on
   * (another key, an edit, a model swap, disposal) and `.` is only recorded once the
   * paste really happened.
   */
  function withPasteContent(
    register: string | null,
    apply: (content: VimRegisterContent | null) => boolean,
    change: VimLastChange | null,
  ): void {
    const content = resolvePasteContent(register)
    if (!(content instanceof Promise)) {
      if (!apply(content)) commandFailed = true
      return
    }
    deferredChange = true
    const generation = ++pasteGeneration
    const version = contentVersion
    const at = selectionKey()
    void content.then((resolved) => {
      if (
        disposed ||
        generation !== pasteGeneration ||
        version !== contentVersion ||
        at !== selectionKey()
      ) {
        console.debug('[vim] dropped a stale clipboard paste')
        return
      }
      if (apply(resolved) && change !== null) setLastVimChange(change)
      followEditorCursor()
    })
  }

  // ── collaborators ──────────────────────────────────────────────────────────

  const viewport = createVimViewport({ editor, getLineHeight, getCursor })
  const yankHighlight = createVimYankHighlight(editor)
  const edits = createVimEdits({
    editor,
    getCursor,
    moveCursor,
    setCursors,
    setMode,
    onRegisterWrite: writeToClipboard,
    onYank: (event) => {
      if (configService.get<boolean>('vim.yankFeedback') === false) return
      yankHighlight.show(event)
      vimModeService.reportYank({
        text: event.text,
        register: event.register,
        lineCount: event.lineCount,
        charCount: event.charCount,
        surfaceKey: currentSurfaceKey,
      })
    },
    closedFoldAt: viewport.closedFoldAt,
    createScreenOps: viewport.createScreenOps,
  })
  const flash = createFlashSession({
    source: editor,
    getEditors: () => flashOptions?.getEditors() ?? [],
    config: readFlashConfig,
    onPick: handleFlashPick,
    // The box was clicked away instead of handing focus back: give English back
    // so the surface that took the focus does not inherit it.
    onDismiss: () => releaseInputMethod(imeOwner, inputMethodService),
  })
  const search = createVimSearchController({
    editor,
    configService,
    contextKeyService,
    isEnabled: active,
    getCursor,
    moveCursor,
    ...(flashOptions === undefined
      ? {}
      : {
          flash: {
            start: (origin, direction, count) => {
              flash.start({
                mode: 'search',
                origin,
                count,
                search: {
                  pattern: '',
                  caseSensitive: true,
                  wholeWord: false,
                  direction,
                },
                ...(visual === null ? {} : { visual: true }),
              })
            },
            update: (pattern, caseSensitive, wholeWord) => {
              flash.updateSearch(pattern, caseSensitive, wholeWord)
            },
            enterLabelStage: () => flash.enterLabelStage(),
            isLabelStage: () => flash.active && flash.mode === 'search' && flash.stage === 'label',
            handleLabelKey: (event) => flash.handleLabelKey(event),
            cancel: () => flash.cancel(),
          },
        }),
  })

  // ── `.` repeat ─────────────────────────────────────────────────────────────

  function motionArgs(char: string | undefined): VimMotionArgs {
    return { ...(char === undefined ? {} : { char }), lastFind: getLastVimFind() }
  }

  /** The text typed since the Insert session opened, `\n`-normalized. */
  function typedSince(start: VimPosition): string {
    const model = editor.getModel()
    const end = editorPosition()
    if (model === null || comparePositions(end, start) <= 0) return ''
    return model
      .getValueInRange({
        startLineNumber: start.line,
        startColumn: start.column,
        endLineNumber: end.line,
        endColumn: end.column,
      })
      .replace(/\r\n?/g, '\n')
  }

  /** `3ifoo<Esc>` types foo three times; `3o` opens three lines. */
  function repeatInsertedText(command: VimCommand | null, text: string): void {
    if (command?.type !== 'enter-insert' || text === '') return
    const extra = (command.count ?? 1) - 1
    if (extra <= 0) return
    const opensLine =
      command.placement === 'new-line-below' || command.placement === 'new-line-above'
    edits.typeText(`${opensLine ? '\n' : ''}${text}`.repeat(extra))
  }

  function finishInsertSession(): void {
    const recording = insertRecording
    insertRecording = null
    // A multi-cursor Insert has no single text to replay with `.`.
    if (recording !== null && !recording.multi) {
      const { literal, replay } = summarizeInsert(recording)
      repeatInsertedText(recording.command, literal)
      if (recording.change !== null && !replaying) {
        setLastVimChange({ ...recording.change, insertedText: literal }, replay)
      }
    }
    edits.exitInsert()
  }

  /** The net typed text and what `.` replays for it: the key stream when it can be trusted. */
  function summarizeInsert(recording: InsertRecording): {
    literal: string
    replay: VimInsertReplay | null
  } {
    const keyed: VimInsertReplay = { keys: recording.ops }
    const literal = recording.movedAway ? insertReplayText(keyed) : typedSince(recording.start)
    if (recording.ops.length === 0 || recording.opaque) {
      return { literal, replay: literal === '' ? null : { literal } }
    }
    return { literal, replay: keyed }
  }

  /** Remember the keystroke of an Insert session that Monaco is about to handle itself. */
  function recordInsertKey(event: KeyboardEvent): void {
    const recording = insertRecording
    if (recording === null || replaying) return
    if (IGNORED_KEYS.has(event.key)) return
    if (MOVE_KEYS.has(event.key)) {
      recording.ops = []
      recording.movedAway = true
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      recording.opaque = true
      return
    }
    const op = insertOpFor(event)
    if (op === null) {
      recording.opaque = true
      return
    }
    const previous = recording.ops[recording.ops.length - 1]
    // A line break stays its own op: Monaco auto-indents per typed character.
    if (
      op.kind === 'type' &&
      previous?.kind === 'type' &&
      op.text !== '\n' &&
      previous.text !== '\n'
    ) {
      recording.ops[recording.ops.length - 1] = { kind: 'type', text: previous.text + op.text }
    } else {
      recording.ops.push(op)
    }
  }

  function insertOpFor(event: KeyboardEvent): VimInsertOp | null {
    switch (event.key) {
      case 'Enter':
        return { kind: 'type', text: '\n' }
      case 'Backspace':
        return { kind: 'delete-left' }
      case 'Delete':
        return { kind: 'delete-right' }
      case 'Tab':
        return event.shiftKey ? null : { kind: 'tab' }
      default:
        return Array.from(event.key).length === 1 ? { kind: 'type', text: event.key } : null
    }
  }

  function repeatChange(count: number): void {
    const last = getLastVimChange()
    if (last === null || replaying) return
    const lastReplay = getLastVimInsertReplay()
    const command = count > 0 ? withCount(last.command, count) : last.command
    replaying = true
    try {
      if (last.visualExtent !== undefined) {
        const model = editor.getModel()
        if (model === null) return
        const from = clampNormalPosition(model, getCursor())
        visual = selectionFromExtent(model, from, last.visualExtent)
      }
      runCommand(command, last.register)
      if (state.mode === 'insert') {
        const text = last.insertedText ?? ''
        if (lastReplay !== null) edits.replayInsert(lastReplay)
        repeatInsertedText(command, text)
        insertRecording = null
        edits.exitInsert()
        setMode('normal')
      }
    } finally {
      replaying = false
      insertRecording = null
    }
    // `3.` makes the next `.` repeat three, like Vim.
    if (count > 0) setLastVimChange({ ...last, command }, lastReplay)
  }

  // ── flash ──────────────────────────────────────────────────────────────────

  function handleFlashPick(
    target: FlashTarget,
    targetEditor: VimEditor,
    picked: FlashSessionSpec,
  ): void {
    // The target split may have been closed or swapped to another file while the
    // labels were up; never move a dead editor (or an unrelated buffer).
    if (targetEditor.getModel() === null || !targetEditor.getContainerDomNode().isConnected) return
    const landing = { line: target.line, column: target.landingColumn }
    const focusTarget = (): void => {
      const entry = flashOptions?.getEditors().find((item) => item.editor === targetEditor)
      if (flashOptions?.focusEditor !== undefined) {
        flashOptions.focusEditor(targetEditor, entry?.groupId)
      } else {
        targetEditor.focus()
      }
    }
    if (picked.mode === 'search' && picked.search !== undefined) {
      const local = targetEditor === editor
      search.acceptFlashPick(
        {
          pattern: picked.search.pattern,
          caseSensitive: picked.search.caseSensitive,
          wholeWord: picked.search.wholeWord,
          direction: picked.search.direction,
        },
        local ? landing : undefined,
      )
      if (!local) {
        focusTarget()
        targetEditor.setPosition(toMonaco(landing), 'vim')
        targetEditor.revealPositionInCenterIfOutsideViewport(toMonaco(landing))
      }
      return
    }
    focusTarget()
    if (picked.mode === 'remote') {
      const operator = picked.operator ?? 'd'
      const to = { line: target.line, column: target.column + target.length - 1 }
      const linewise = operator === '>' || operator === '<'
      if (
        !edits.runOperatorRange(
          operator,
          picked.origin,
          to,
          linewise ? 'linewise' : 'inclusive',
          picked.register ?? null,
        )
      ) {
        commandFailed = true
      }
      return
    }
    if (picked.mode === 'word' && picked.search !== undefined) {
      const local = targetEditor === editor
      search.acceptFlashPick(
        {
          pattern: picked.search.pattern,
          caseSensitive: picked.search.caseSensitive,
          wholeWord: true,
          direction: picked.search.direction,
        },
        local ? landing : undefined,
      )
      if (!local) {
        focusTarget()
        targetEditor.setPosition(toMonaco(landing), 'vim')
        targetEditor.revealPositionInCenterIfOutsideViewport(toMonaco(landing))
      }
      return
    }
    if (targetEditor !== editor) {
      targetEditor.setPosition(toMonaco(landing), 'vim')
      targetEditor.revealPositionInCenterIfOutsideViewport(toMonaco(landing))
      return
    }
    if (picked.mode === 'find' && picked.find !== undefined) {
      recordFind(picked.find.motion, picked.find.char)
    }
    moveCursor(landing)
  }

  // ── commands ───────────────────────────────────────────────────────────────

  const FIND_MOTIONS: ReadonlySet<VimMotion> = new Set(['f', 'F', 't', 'T'])

  type FindFlashStart = 'none' | 'labels' | 'jump'

  /**
   * `f/F/t/T` with several visible hits become a label pick. When jumpToFirst is
   * on the caller keeps running the native motion after the labels are up.
   */
  function maybeStartFindFlash(command: {
    readonly motion: VimMotion
    readonly count: number
    readonly char?: string
  }): FindFlashStart {
    const config = readFlashConfig()
    if (!config.enabled || !config.findEnabled) return 'none'
    // No typed count is 0; only `3fa` opts out of labels.
    if (command.count > 1 || command.char === undefined) return 'none'
    if (!FIND_MOTIONS.has(command.motion)) return 'none'
    if (readMultiCursorKind() !== 'none') return 'none'
    const started = flash.start({
      mode: 'find',
      origin: getCursor(),
      count: Math.max(1, command.count),
      find: { motion: command.motion as 'f' | 'F' | 't' | 'T', char: command.char },
      ...(visual === null ? {} : { visual: true }),
    })
    if (!started) return 'none'
    return flash.autoJumped ? 'jump' : 'labels'
  }

  /** `* / #` with several visible hits become a label pick; otherwise the search controller runs. */
  function maybeStartWordFlash(direction: 'forward' | 'backward', count: number): boolean {
    const config = readFlashConfig()
    if (!config.enabled || !config.searchEnabled) return false
    if (flashOptions === undefined || readMultiCursorKind() !== 'none') return false
    const word = search.prepareWordFlash()
    if (word === null) return false
    const spec = {
      pattern: word.pattern,
      caseSensitive: word.caseSensitive,
      wholeWord: true,
      direction,
      exclude: word.span,
    }
    const started = flash.start({
      mode: 'word',
      origin: word.origin,
      count,
      search: spec,
    })
    // `n` / `N` must repeat the word search even if the label session is cancelled.
    if (started) search.rememberSearch(spec)
    return started
  }

  /** Handlers fetch the model themselves so a model-less editor is a no-op, not a crash. */
  const COMMAND_HANDLERS: CommandHandlers = {
    motion(command) {
      const model = editor.getModel()
      if (model === null) return
      const findFlash = maybeStartFindFlash(command)
      // Recorded even if the user cancels: `;` repeats the `f` they just typed.
      recordFind(command.motion, command.char)
      // `jump` keeps running the native motion below; labels only overlay it.
      if (findFlash === 'labels') return
      const baseArgs = motionArgs(command.char)
      if (readMultiCursorKind() !== 'none') {
        setCursors(
          readSelections(editor).map((selection) => {
            const cursor = motionOrigin(selection, command.motion)
            const resolved = resolveMotionAt(model, command.motion, command.count, baseArgs, cursor)
            // A motion that cannot move from one caret leaves that caret where it was.
            return resolved.target ?? cursor
          }),
        )
        desiredColumn = null
        desiredDisplayOffset = null
        return
      }
      const cursor = getCursor()
      const { target, display, lineVertical, want } = resolveMotionAt(
        model,
        command.motion,
        command.count,
        baseArgs,
        cursor,
      )
      if (target === null) return
      moveCursor(target)
      // The target under the cursor no longer needs a label; rebuild the labels for the rest.
      if (findFlash === 'jump') flash.dropLandedTarget(getCursor())
      if (visual !== null) {
        const eol = visualEolAfterMotion(visual.eol === true, command.motion)
        if (eol !== (visual.eol === true)) {
          visual = { ...visual, eol }
          renderVisual()
        }
      }
      const after = getCursor()
      if (display !== null) {
        // Remember the requested offset, not the landing column: a short display
        // row may clamp this move, but the next gj/gk must return to the column.
        desiredDisplayOffset = { offset: display.offset, at: after }
        if (display.offset === END_OF_LINE_COLUMN) {
          desiredColumn = { column: END_OF_LINE_COLUMN, at: after }
        }
      } else if (lineVertical) {
        desiredColumn = { column: want ?? cursor.column, at: after }
      } else if (command.motion === '$') {
        desiredColumn = { column: END_OF_LINE_COLUMN, at: after }
        desiredDisplayOffset = null
      }
    },
    operator(command, { register }) {
      recordFind(command.motion, command.char)
      const model = editor.getModel()
      const baseArgs = motionArgs(command.char)
      if (multiCursorCommandsKind() !== 'none') {
        const display = model === null ? null : displayMotion(model, command.motion, getCursor())
        const done = edits.runOperatorAtCursors(
          command.operator,
          command.motion,
          command.count,
          register,
          display === null ? baseArgs : { ...baseArgs, displayOffset: display.offset },
        )
        if (!done) commandFailed = true
        return
      }
      const display = model === null ? null : displayMotion(model, command.motion, getCursor())
      const done = edits.runOperator(
        command.operator,
        command.motion,
        command.count,
        register,
        display === null ? baseArgs : { ...baseArgs, displayOffset: display.offset },
      )
      if (!done) commandFailed = true
    },
    'multi-cursor-operator'(command, { register }) {
      if (!edits.runSelectionOperator(command.operator, command.count, register)) {
        commandFailed = true
      }
    },
    'multi-cursor-collapse': () => collapseMultiCursor(),
    'operator-textobject'(command, { register }) {
      const done = edits.runOperatorTextObject(
        command.operator,
        command.object,
        command.around,
        command.count,
        register,
      )
      if (!done) commandFailed = true
    },
    linewise(command, { register }) {
      if (!edits.runLinewise(command.operator, command.count, register)) commandFailed = true
    },
    'surround-add'(command) {
      if (!edits.surroundAdd(command.target, command.open, command.close, command.count)) {
        commandFailed = true
      }
    },
    'surround-add-visual'(command) {
      const selection = visual
      const model = editor.getModel()
      if (selection === null || model === null) return
      lastVisual = selection
      visual = null
      renderedSelectionKey = null
      editor.setPosition(
        toMonaco(clampNormalPosition(model, visualStartPosition(selection))),
        'vim',
      )
      if (!edits.surroundAddVisual(selection, command.open, command.close, command.count)) {
        commandFailed = true
      }
    },
    'surround-change'(command) {
      if (!edits.surroundChange(command.old, command.open, command.close)) commandFailed = true
    },
    'surround-delete'(command) {
      if (!edits.surroundDelete(command.delimiter)) commandFailed = true
    },
    'enter-insert': (command) => edits.enterInsert(command.placement),
    'exit-insert': () => finishInsertSession(),
    'delete-char'(command, { register }) {
      const target = deleteCharToBlackHole && register === null ? '_' : register
      if (!edits.deleteChars(command.count, command.backward, target)) commandFailed = true
    },
    'substitute-char'(command, { register }) {
      if (!edits.substituteChar(command.count, register)) commandFailed = true
    },
    paste: (command, { register }) =>
      withPasteContent(
        register,
        (content) => edits.paste(content, command.count, command.before),
        currentChange,
      ),
    undo: () => edits.undo(),
    redo: () => edits.redo(),
    'join-lines'(command) {
      if (!edits.joinLines(command.count, command.keepSpacing === true)) commandFailed = true
    },
    'replace-char'(command) {
      if (!edits.replaceChar(command.char, command.count)) commandFailed = true
    },
    'toggle-case'(command) {
      if (!edits.toggleCase(command.count)) commandFailed = true
    },
    'repeat-change': (command) => repeatChange(command.count),
    'search-open': (command) => search.open(command.direction, command.count),
    'search-repeat': (command) => search.repeat(command.reverse, command.count),
    'search-word': (command) => {
      if (!maybeStartWordFlash(command.direction, command.count)) {
        search.searchWord(command.direction, command.count)
      }
    },
    'flash-jump'(command, { register }) {
      if (
        !flash.start({
          mode: 'jump',
          origin: getCursor(),
          count: command.count,
          ...(visual === null ? {} : { visual: true }),
        })
      ) {
        // Flash unavailable (disabled mid-session): Normal `s` still substitutes.
        if (visual === null && !edits.substituteChar(command.count, register)) {
          commandFailed = true
        }
      }
    },
    'flash-operator'(command, { register }) {
      if (
        !flash.start({
          mode: 'remote',
          origin: getCursor(),
          count: command.count,
          operator: command.operator,
          register,
        })
      ) {
        commandFailed = true
      }
    },
    'search-highlight-clear'() {
      // Check the hover before clearHighlights(): that call mutates suppression
      // state and cancels timers even when it returns false.
      if (dismissContentHover(editor)) return
      if (search.clearHighlights()) return
      console.debug(`[vim] Escape with nothing to clear; running ${idleEscapeCommand}`)
      void runPlatformCommand?.(idleEscapeCommand)
    },
    'editor-command'({ commandId }) {
      if (options.executeSymbolNavigation && isSymbolNavigationAction(commandId)) {
        void options.executeSymbolNavigation(commandId)
      } else {
        editor.trigger('vim', commandId, null)
      }
    },
    'platform-command'(command) {
      const steps = Math.max(1, command.count)
      for (let index = 0; index < steps; index++) void runPlatformCommand?.(command.commandId)
    },
    'user-command'(command) {
      const selection = visual
      const renderedKey = renderedSelectionKey
      if (selection !== null) {
        lastVisual = selection
        visual = null
        renderedSelectionKey = null
      }
      const reportFailure = (): void => onUnsupportedKey?.(formatVimKeys(command.keys))
      if (runPlatformCommand === undefined) {
        reportFailure()
      } else {
        try {
          void Promise.resolve(runPlatformCommand(command.commandId, command.args)).catch(
            reportFailure,
          )
        } catch {
          reportFailure()
        }
      }
      // The command reads Monaco's live selection; fold it to the Visual start
      // afterwards, unless the command itself changed or cleared it.
      if (selection !== null && renderedKey !== null && selectionKey() === renderedKey) {
        const model = editor.getModel()
        if (model !== null) {
          editor.setPosition(
            toMonaco(clampNormalPosition(model, visualStartPosition(selection))),
            'vim',
          )
        }
      }
    },
    'scroll-viewport': (command) => viewport.scrollViewport(command),
    'reveal-line'(command) {
      const model = editor.getModel()
      if (model !== null) viewport.revealLine(command, model)
    },
    'goto-viewport-line'(command) {
      const model = editor.getModel()
      if (model !== null) viewport.gotoViewportLine(command, model)
    },
    'fold-goto'(command) {
      const model = editor.getModel()
      if (model !== null) viewport.foldGoto(command, model)
    },
    'visual-enter'(command) {
      if (visual !== null) {
        visual = { ...visual, mode: command.mode }
      } else {
        const model = editor.getModel()
        const at = model === null ? editorPosition() : clampNormalPosition(model, editorPosition())
        visual = { mode: command.mode, anchor: at, cursor: at }
      }
      renderVisual()
    },
    'visual-exit': () => leaveVisual(),
    'visual-swap'(command) {
      if (visual === null) return
      const { anchor, cursor } = visual
      visual =
        !command.corner && visual.mode === 'visual-block'
          ? {
              ...visual,
              anchor: { line: anchor.line, column: cursor.column },
              cursor: { line: cursor.line, column: anchor.column },
            }
          : { ...visual, anchor: cursor, cursor: anchor }
      renderVisual()
    },
    'visual-reselect'() {
      const previous = lastVisual
      const model = editor.getModel()
      if (previous === null || model === null) return
      if (visual !== null) lastVisual = visual
      // The buffer may have shrunk since the selection was remembered.
      visual = {
        ...previous,
        anchor: clampNormalPosition(model, previous.anchor),
        cursor: clampNormalPosition(model, previous.cursor),
      }
      setMode(previous.mode)
      renderVisual()
    },
    'visual-action'(command, { register }) {
      const selection = visual
      const model = editor.getModel()
      if (selection === null || model === null) return
      lastVisual = selection
      visual = null
      renderedSelectionKey = null
      // Monaco keeps the Visual range selected until something replaces it. Collapse
      // it first so an async paste, an empty register or a failed action cannot leave
      // it behind, and undo records a caret instead of the whole range.
      editor.setPosition(
        toMonaco(clampNormalPosition(model, visualStartPosition(selection))),
        'vim',
      )
      const run = (content: VimRegisterContent | null | undefined): boolean =>
        edits.visualAction(selection, command.action, {
          linewise: command.linewise,
          toEol: command.toEol,
          char: command.char,
          count: command.count,
          register,
          content,
        })
      if (command.action === 'paste' || command.action === 'paste-keep') {
        withPasteContent(register, run, currentChange)
      } else if (!run(undefined)) {
        commandFailed = true
      }
    },
    'visual-textobject'(command) {
      const model = editor.getModel()
      if (visual === null || model === null) return
      const next = extendVisualByTextObject({
        lines: model,
        selection: visual,
        object: command.object,
        around: command.around,
        count: command.count,
      })
      if (next === null) return
      visual = next
      setMode(next.mode)
      renderVisual()
    },
    'visual-block-insert'(command) {
      const selection = visual
      if (selection === null) return
      lastVisual = selection
      visual = null
      renderedSelectionKey = null
      edits.visualBlockInsert(selection, command.at)
    },
    'context-menu': () => {
      let opened = false
      try {
        opened = showContextMenu?.(contextMenuAnchor()) === true
      } catch (error) {
        console.error('[vim] showContextMenu failed', error)
      }
      if (!opened) onUnsupportedKey?.('m')
    },
  }

  /** The change `.` would replay for this command, or null when it is not repeatable. */
  function changeFor(command: VimCommand, register: string | null): VimLastChange | null {
    if (replaying || !isRepeatableChange(command)) return null
    // Multi-cursor changes have no single-cursor replay; `.` stays with the last one.
    if (multiCursorCommandsKind() !== 'none') return null
    if (command.type !== 'visual-action' && command.type !== 'surround-add-visual') {
      return { command, register, insertedText: null }
    }
    if (visual === null) return null
    // Block `c` leaves one cursor per row, which `.` cannot type into.
    if (
      command.type === 'visual-action' &&
      command.action === 'change' &&
      visual.mode === 'visual-block'
    ) {
      return null
    }
    return { command, register, insertedText: null, visualExtent: visualExtent(visual) }
  }

  function readOnly(): boolean {
    return isReadOnly?.() === true
  }

  /** The reducer already moved to Insert / left Visual for a command a read-only buffer refuses. */
  function refuseWrite(command: VimCommand): void {
    console.debug(`[vim] "${command.type}" refused: the buffer is read-only`)
    if (state.mode === 'insert') state = { ...state, mode: 'normal' }
    insertRecording = null
    if (visual !== null) leaveVisual()
    if (state.mode !== 'normal') state = { ...state, mode: 'normal' }
  }

  function currentDesiredColumn(cursor: VimPosition): number | null {
    const remembered = desiredColumn
    return remembered !== null && comparePositions(remembered.at, cursor) === 0
      ? remembered.column
      : null
  }

  function currentDesiredDisplayOffset(cursor: VimPosition): number | null {
    const remembered = desiredDisplayOffset
    return remembered !== null && comparePositions(remembered.at, cursor) === 0
      ? remembered.offset
      : null
  }

  /** The screen column `gj`/`gk` should target, or null when the display path does not apply. */
  function displayMotion(
    model: VimTextModel,
    motion: VimMotion,
    cursor: VimPosition,
  ): { readonly offset: number } | null {
    if (motion !== 'gj' && motion !== 'gk') return null
    const screen = viewport.createScreenOps(model)
    if (screen.wrapsLines?.() !== true || screen.advanceDisplayRows === undefined) return null
    const eol = visual?.eol === true || currentDesiredColumn(cursor) === END_OF_LINE_COLUMN
    const offset = eol
      ? END_OF_LINE_COLUMN
      : (currentDesiredDisplayOffset(cursor) ?? screen.displayOffsetAt?.(cursor) ?? 0)
    return { offset }
  }

  interface ResolvedMotion {
    readonly target: VimPosition | null
    readonly display: { readonly offset: number } | null
    readonly lineVertical: boolean
    readonly want: number | null
  }

  /** One motion from one cursor; the controller keeps the column/display memory for the landing. */
  function resolveMotionAt(
    model: VimTextModel,
    motion: VimMotion,
    count: number,
    args: VimMotionArgs,
    cursor: VimPosition,
  ): ResolvedMotion {
    const display = displayMotion(model, motion, cursor)
    // A wrapped `gj`/`gk` keeps its own screen column; everywhere else it is
    // the j/k path (including when soft wrapping is off).
    const lineVertical =
      motion === 'j' || motion === 'k' || ((motion === 'gj' || motion === 'gk') && display === null)
    // j / k aim for the column the cursor had before a short line clamped it.
    const want = lineVertical ? (currentDesiredColumn(cursor) ?? cursor.column) : null
    const target = viewport.resolveScreenMotion(
      model,
      want === null ? cursor : { line: cursor.line, column: want },
      motion,
      count,
      display === null ? args : { ...args, displayOffset: display.offset },
    )
    return { target, display, lineVertical, want }
  }

  /**
   * Where a live selection folds to before a Normal-mode motion. Monaco's native
   * ArrowDown / ArrowUp start a vertical move from the selection's normalized
   * end / start (`cursorMoveOperations.moveDown/moveUp`); matching that makes
   * `j`/`k` and the arrows behave the same with Vim on. Every other motion keeps
   * the direction-carrying caret; empty selections fold identically either way.
   */
  function motionOrigin(selection: VimEditorSelection, motion: VimMotion): VimPosition {
    if (motion !== 'j' && motion !== 'gj' && motion !== 'k' && motion !== 'gk') {
      return selectionCaret(selection)
    }
    const range = selectionRange(selection)
    return motion === 'j' || motion === 'gj'
      ? { line: range.endLineNumber, column: range.endColumn }
      : { line: range.startLineNumber, column: range.startColumn }
  }

  /**
   * The key label for a command that has no multi-cursor meaning yet, or null
   * when it runs normally. `d/c/y` are handled per cursor; linewise, text
   * objects, paste, `.`, search, surround and Visual commands are deferred.
   */
  function multiCursorRefusal(command: VimCommand, kind: MultiCursorKind): string | null {
    if (kind === 'none') return null
    switch (command.type) {
      case 'motion':
      case 'multi-cursor-operator':
      case 'multi-cursor-collapse':
      case 'delete-char':
      case 'substitute-char':
      case 'replace-char':
      case 'toggle-case':
      case 'exit-insert':
      case 'undo':
      case 'redo':
      case 'editor-command':
      case 'search-highlight-clear':
      case 'scroll-viewport':
      case 'platform-command':
      case 'user-command':
      case 'visual-enter':
      case 'visual-exit':
      case 'visual-reselect':
      case 'context-menu':
        return null
      // These move Monaco's single primary cursor, silently dropping the rest.
      case 'goto-viewport-line':
        return 'H/M/L'
      case 'reveal-line':
        return 'z'
      case 'fold-goto':
        return '[z/]z'
      case 'flash-jump':
        return 's'
      case 'flash-operator':
        return `${command.operator}r`
      case 'operator':
        return kind === 'carets' &&
          (command.operator === 'd' || command.operator === 'c' || command.operator === 'y')
          ? null
          : command.operator
      case 'enter-insert':
        if (command.placement === 'new-line-below') return 'o'
        if (command.placement === 'new-line-above') return 'O'
        return null
      case 'linewise':
        return `${command.operator}${command.operator}`
      case 'operator-textobject':
        return `${command.operator}${command.around ? 'a' : 'i'}${command.object}`
      case 'paste':
        return command.before ? 'P' : 'p'
      case 'join-lines':
        return command.keepSpacing === true ? 'gJ' : 'J'
      case 'repeat-change':
        return '.'
      case 'search-open':
        return command.direction === 'forward' ? '/' : '?'
      case 'search-repeat':
        return command.reverse ? 'N' : 'n'
      case 'search-word':
        return command.direction === 'forward' ? '*' : '#'
      case 'surround-add':
        return 'ys'
      case 'surround-add-visual':
        return 'S'
      case 'surround-change':
        return 'cs'
      case 'surround-delete':
        return 'ds'
      case 'visual-action':
      case 'visual-textobject':
      case 'visual-block-insert':
      case 'visual-swap':
        return 'v'
    }
  }

  /** Undo the reducer's state change for a command multi-cursor mode cannot run. */
  function refuseMultiCursor(command: VimCommand, key: string): void {
    console.debug(`[vim] "${command.type}" has no multi-cursor meaning yet; reporting ${key}`)
    if (visual !== null) leaveVisual()
    state = { ...idle(state), mode: state.mode === 'insert' ? 'normal' : state.mode }
    insertRecording = null
    onUnsupportedKey?.(key)
  }

  function runCommand(command: VimCommand, register: string | null): void {
    if (isWriteCommand(command) && readOnly()) {
      refuseWrite(command)
      return
    }
    const refusal = multiCursorRefusal(command, multiCursorCommandsKind())
    if (refusal !== null) {
      refuseMultiCursor(command, refusal)
      return
    }
    const change = changeFor(command, register)
    currentCommand = command
    currentChange = change
    commandFailed = false
    deferredChange = false
    try {
      // The union is correlated with its handler by `type`; TS cannot see that.
      const handler = COMMAND_HANDLERS[command.type] as (
        command: VimCommand,
        context: CommandContext,
      ) => void
      handler(command, { register })
    } finally {
      currentCommand = null
      currentChange = null
    }
    // A change that opened an Insert session is stored when the session ends.
    const openedInsert = insertRecording !== null && insertRecording.change === change
    if (change !== null && !commandFailed && !openedInsert && !deferredChange) {
      setLastVimChange(change)
    }
    followEditorCursor()
  }

  function resetTransient(): void {
    visual = null
    lastVisual = null
    renderedSelectionKey = null
    insertRecording = null
    desiredColumn = null
    desiredDisplayOffset = null
    unwantedComposition = null
    pasteGeneration++
  }

  /** A mouse click, an external selection change or an external edit ends Visual mode, like Vim. */
  function dropStaleVisual(): void {
    if (disposed) return
    if (visual === null || renderedSelectionKey === null) return
    if (selectionKey() === renderedSelectionKey && contentVersion === renderedContentVersion) return
    const at = editorPosition()
    // `gv` still finds what the user had selected, as after `<Esc>`.
    lastVisual = visual
    visual = null
    renderedSelectionKey = null
    state = { ...idle(state), mode: 'normal' }
    editor.setPosition({ lineNumber: at.line, column: at.column }, 'vim')
    syncContextKeys()
    reportPending()
  }

  function handleKeyDown(event: KeyboardEvent): boolean {
    if (!active() || !textFocused) return false
    if (isImeKeyEvent(event)) {
      // Composition bypasses the key stream; `.` falls back to the net text.
      if (insertRecording !== null) insertRecording.opaque = true
      return false
    }
    // A find/word flash session owns the next keys while the editor keeps text focus.
    if (active() && flash.capturesKeys() && flash.handleDirectKey(event)) {
      reportPending()
      return true
    }
    if (state.mode === 'insert' && readOnly()) {
      insertRecording = null
      state = { ...state, mode: 'normal' }
      syncContextKeys()
    }
    const wasInsert = state.mode === 'insert'
    dropStaleVisual()
    const selections = readSelections(editor)
    const userMappings = activeCoreMappings()
    const result = reduceVimKey(
      state,
      toVimKeyInput(event),
      prefixTables,
      {
        multiCursor: readMultiCursorKind(),
        selectionCount: selections.length,
        flashEnabled: flashEnabled(),
      },
      userMappings,
    )
    // An unhandled key still resets a half-typed prefix (`d` then Ctrl+Z).
    state = result.state
    // Monaco never sees the Escape that leaves Insert (we consume it), so the
    // suggest widget would otherwise stay open behind Normal-mode which-key.
    if (wasInsert && state.mode !== 'insert') editor.trigger('vim', 'hideSuggestWidget', null)
    if (!result.handled) {
      if (state.mode === 'insert') recordInsertKey(event)
      reportPending()
      return false
    }
    consumeEvent(event)
    if (result.unsupported !== undefined) onUnsupportedKey?.(result.unsupported)
    const command = result.command
    // Vim consumes the keydown before Monaco sees it, so the hover controller's
    // own dismiss never runs. K / gh own the hover; idle Esc decides below.
    if (!isShowHoverCommand(command) && command?.type !== 'search-highlight-clear') {
      dismissContentHover(editor)
    }
    if (command !== null) runCommand(command, result.register)
    syncContextKeys()
    reportPending()
    return true
  }

  /** A mapped workbench chord (`Ctrl+O`) is leaving for the engine: hand over the count. */
  function takeCount(): number | undefined {
    if (!active() || !textFocused || state.mode === 'insert') return undefined
    dropStaleVisual()
    if (state.mode !== 'normal') return undefined
    // Like a core command, the chord ends any half-typed operator / prefix.
    const count = effectiveCount(state)
    state = idle(state)
    reportPending()
    return count
  }

  /** Back to a pristine state in the surface's default mode: nothing in flight, no selection, no search UI. */
  function deactivate(): void {
    if (state.mode === 'insert') editor.trigger('vim', 'hideSuggestWidget', null)
    state = { ...INITIAL_VIM_STATE, mode: defaultMode }
    if (visual !== null) {
      const at = visual.cursor
      visual = null
      editor.setPosition({ lineNumber: at.line, column: at.column }, 'vim')
    }
    resetTransient()
    search.onDisabled()
    flash.cancel()
    reportPending()
  }

  disposables.push(
    editor.onDidFocusEditorText(() => {
      textFocused = true
      syncContextKeys()
    }),
    editor.onDidBlurEditorText(() => {
      textFocused = false
      // The prompt owns text focus in jump/remote; a direct session must not survive the editor losing it.
      if (flash.capturesKeys()) flash.cancel()
      // Keep the mode so returning focus resumes it; only the in-flight prefix
      // belongs to the focus that was lost.
      state = idle(state)
      syncContextKeys()
      reportPending()
    }),
    editor.onDidChangeModel(() => {
      currentSurfaceKey = resolveSurfaceKey()
      state = { ...INITIAL_VIM_STATE, mode: readStoredMode() }
      resetTransient()
      flash.cancel()
      search.onModelChange()
      syncContextKeys()
      reportPending()
    }),
    editor.onDidChangeModelContent(() => {
      contentVersion++
      // Labels point into text that may have just changed: frozen targets are
      // stale, while a pattern-stage preview can simply be recollected.
      if (flash.mode === 'search') {
        if (flash.stage === 'label') flash.cancel()
        else flash.refresh()
      } else if (flash.active) flash.cancel()
      search.onContentChange()
      // A menu command / external edit changed the buffer under a Visual range;
      // Vim's own Visual actions clear `visual` before editing, so this only
      // catches changes made by someone else. Defer until the edit finished.
      if (visual !== null && unwantedComposition === null) queueMicrotask(dropStaleVisual)
    }),
    configService.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('vim.useSystemClipboard')) {
        useSystemClipboard = configService.get<boolean>('vim.useSystemClipboard') === true
      }
      if (event.affectsConfiguration('vim.deleteCharToBlackHole')) {
        deleteCharToBlackHole = configService.get<boolean>('vim.deleteCharToBlackHole') === true
      }
      if (event.affectsConfiguration('vim.keymap') || event.affectsConfiguration('vim.leader')) {
        // The service's own listener may run after this one; re-read once all fired.
        queueMicrotask(() => {
          if (!disposed) refreshCoreKeymap()
        })
      }
      let reevaluate = false
      if (event.affectsConfiguration('vim.surfaces.editor')) {
        const next = configService.get<boolean>('vim.surfaces.editor') !== false
        if (next !== surfaceEnabled) {
          surfaceEnabled = next
          if (!surfaceEnabled) deactivate()
          reevaluate = true
        }
      }
      if (event.affectsConfiguration('vim.enabled')) {
        const next = configService.get<boolean>('vim.enabled') === true
        if (next !== enabled) {
          enabled = next
          if (!enabled) deactivate()
          reevaluate = true
        }
      }
      if (event.affectsConfiguration('vim.autoSwitchInputMethod')) {
        autoSwitchInputMethod = configService.get<boolean>('vim.autoSwitchInputMethod') !== false
        reevaluate = true
      }
      if (event.affectsConfiguration('vim.flash.englishInputMethod')) {
        flashEnglishInputMethod =
          configService.get<boolean>('vim.flash.englishInputMethod') !== false
        reevaluate = true
      }
      if (reevaluate) syncContextKeys()
      if (FLASH_CONFIG_KEYS.some((key) => event.affectsConfiguration(key))) flash.cancel()
      // The editor option bridge re-applies `editor.cursorStyle` with any bridged
      // option; take the block cursor back once it has finished.
      if (
        cursorStyleApplied === 'block' &&
        (event.affectsConfiguration('editor.cursorStyle') || affectsBridgedEditorOption(event))
      ) {
        queueMicrotask(() => {
          if (!disposed) syncCursorStyle(true)
        })
      }
      search.onConfigChange(event)
    }),
  )
  if (editor.onDidCompositionStart !== undefined && editor.onDidCompositionEnd !== undefined) {
    disposables.push(
      editor.onDidCompositionStart(() => {
        if (
          !active() ||
          !textFocused ||
          state.mode === 'insert' ||
          flash.inputFocused() ||
          search.isInputFocused()
        ) {
          unwantedComposition = null
          return
        }
        if (!readOnly()) editor.pushUndoStop()
        unwantedComposition = {
          contentVersion,
          visual:
            visual === null
              ? null
              : {
                  ...visual,
                  anchor: { ...visual.anchor },
                  cursor: { ...visual.cursor },
                },
          selections: editor.getSelections()?.map((selection) => ({ ...selection })) ?? null,
        }
        if (autoSwitchInputMethod) {
          reassertInputMethod(imeOwner, inputMethodService)
        }
      }),
      editor.onDidCompositionEnd(() => {
        const snapshot = unwantedComposition
        unwantedComposition = null
        if (snapshot === null || disposed || !active() || state.mode === 'insert') return
        if (!readOnly() && contentVersion !== snapshot.contentVersion) {
          editor.pushUndoStop()
          editor.trigger('vim', 'undo', null)
        }
        if (snapshot.visual !== null && isVisualMode(state.mode)) {
          visual = snapshot.visual
          renderVisual()
        } else if (snapshot.selections !== null && snapshot.selections.length > 0) {
          editor.setSelections([...snapshot.selections], 'vim')
        }
        if (autoSwitchInputMethod && textFocused) {
          reassertInputMethod(imeOwner, inputMethodService)
        }
      }),
    )
  }

  syncContextKeys()

  return {
    editor,
    isEnabled: active,
    hasTextFocus: () => textFocused,
    handleKeyDown,
    dropStaleVisual,
    isAwaitingCharArg: () =>
      active() &&
      textFocused &&
      (isAwaitingCharArg(state) || (flash.capturesKeys() && !flash.yieldsToSequence())),
    releaseForEngine: () => {
      if (flash.yieldsToSequence()) flash.cancel()
    },
    isTextInputFocused: () => active() && (flash.inputFocused() || search.isInputFocused()),
    takeCount,
    getPendingHint,
    dispose: () => {
      if (disposed) return
      disposed = true
      vimModeService.clearEditorKeymapIssues?.(keymapIssueOwner)
      unwantedComposition = null
      pasteGeneration++
      for (const disposable of disposables) disposable.dispose()
      disposables.length = 0
      yankHighlight.dispose()
      flash.dispose()
      search.dispose()
      if (cursorStyleApplied === 'block') {
        // The editor may already be disposed (DiffEditor tears the pair down first).
        try {
          editor.updateOptions?.({ cursorStyle: userCursorStyle() as CursorStyle })
        } catch (error) {
          console.debug('[vim] could not restore the cursor style on dispose', error)
        }
      }
      if (lastReportedPending !== '') onPendingKeysChange?.('')
      // Only the owner that switched to English may switch back: main's saved input
      // method is shared, so a background group's disposal must not yank Chinese
      // back under the focused group.
      releaseInputMethod(imeOwner, inputMethodService)
    },
  }
}
