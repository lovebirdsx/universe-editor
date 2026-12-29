/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Workbench-wide Vim state. Mode memory is per surface instance (memory only,
 *  as decided), the active-surface snapshot feeds the root context keys and the
 *  status-bar entry, and the effective keymap merges the generic table, the app
 *  table, the active surface's own keys and `vim.keymap` user entries (see
 *  `vimKeymapMerge.ts`) under the configured leader. This service is the only
 *  writer of the `vim*` context keys.
 *
 *  It also owns the transient feedback shown while typing: the mode label
 *  (`NORMAL` / `VISUAL` / ...), pending keys, the brief `Unsupported: <key>` notice
 *  and the which-key state the overlay renders.
 *
 *  The service owns no DOM listeners: the dispatcher reports mode changes and
 *  the active surface here, and the service writes the observable keys.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  IConfigurationService,
  IContextKeyService,
  IStatusBarService,
  StatusBarAlignment,
  createDecorator,
  localize,
  type Event,
  type IContextKey,
  type IStatusBarEntry,
  type IStatusBarEntryAccessor,
} from '@universe-editor/platform'
import {
  VIM_DEFAULT_KEYMAP,
  describeInvalidVimToken,
  type IVimKeymapEntry,
  type VimSurfaceKind,
  type VimSurfaceMode,
} from '@universe-editor/workbench-ui'
import { VIM_APP_KEYMAP, VIM_CTRL_D_ADD_NEXT_ENTRY } from './vimAppKeymap.js'
import { VIM_CORE_KEYMAP_ENTRIES } from './vimCoreKeymap.js'
import { VIM_SURFACE_KEYMAPS } from './vimSurfaceKeymaps.js'
import {
  mergeVimKeymap,
  parseUserKeymap,
  replaceLeader,
  type IVimUserKeymapItem,
} from './vimKeymapMerge.js'
import {
  formatVimYankStatus,
  formatVimYankTooltip,
  VIM_YANK_DISPLAY_MS,
  type IVimYankSummary,
} from './vimYankFeedback.js'

export interface IVimActiveSurface {
  readonly surfaceKey: string
  readonly kind: VimSurfaceKind
  readonly id: string
  readonly defaultMode: VimSurfaceMode
  /** The surface has no IME controller; `VimImeCoordinator` owns English in Normal. */
  readonly coordinatorManagesInputMethod?: boolean | undefined
  /** Read live: an internal text input (Output find, Chat flash) takes focus. */
  readonly isTextInputFocused?: (() => boolean) | undefined
}

export interface IVimModeChangeEvent {
  readonly surfaceKey: string
  readonly mode: VimSurfaceMode
}

/**
 * The editor core's finer mode. The service stores it next to the coarse
 * `VimSurfaceMode`: every visual flavour is a `normal` mode as far as context keys
 * (`vimNormalMode`) and the dispatcher are concerned, and only the status bar and
 * `vimVisualMode` tell them apart.
 */
export type VimEditorMode = 'normal' | 'insert' | 'visual' | 'visual-line' | 'visual-block'

export interface IVimWhichKeyItem {
  /** Next key, already formatted for display (`e`, `<C-d>`). */
  readonly key: string
  /** Command title, or a `+N` label for a key that only opens a longer sequence. */
  readonly title: string
  /** True when the key only opens a longer sequence. */
  readonly isGroup: boolean
}

export interface IVimWhichKeyState {
  /** Sequence typed so far, formatted (`<Space>`, `<Space>w`). */
  readonly prefix: string
  readonly items: readonly IVimWhichKeyItem[]
}

export interface IVimModeService {
  readonly _serviceBrand: undefined
  readonly onDidChangeMode: Event<IVimModeChangeEvent>
  /** Fires when the surface that owns the keyboard changes (including to none). */
  readonly onDidChangeActiveSurface: Event<IVimActiveSurface | undefined>
  getEnabled(): boolean
  getMode(surfaceKey: string, defaultMode: VimSurfaceMode): VimSurfaceMode
  setMode(surfaceKey: string, mode: VimSurfaceMode): void
  /** Drop a surface's remembered mode, e.g. when its editor is closed. */
  forgetSurface(surfaceKey: string): void
  /** Report the surface that owns the keyboard, or undefined when none does. */
  activateSurface(surface: IVimActiveSurface | undefined): void
  readonly activeSurface: IVimActiveSurface | undefined
  /**
   * Keymap for a surface of `kind`. `surfaceKeymap` is what that surface
   * declared itself (`IActiveVimSurface.keymap`); it is merged in, tried first,
   * and the result is cached per array identity.
   */
  getEffectiveKeymap(
    kind: VimSurfaceKind,
    surfaceKeymap?: readonly IVimKeymapEntry[],
  ): readonly IVimKeymapEntry[]
  /** Parsed `vim.keymap` items (overrides, additions, unbinds), for diagnostics. */
  getUserKeymap(): readonly IVimUserKeymapItem[]
  /** Problems found while parsing `vim.keymap`; each is also logged once. */
  getUserKeymapIssues(): readonly string[]
  /**
   * Editor-core keymap compile problems (structural keys, unsupported shapes).
   * Keyed by owner so every controller can report without duplicating entries.
   */
  setEditorKeymapIssues?(owner: object, issues: readonly string[]): void
  clearEditorKeymapIssues?(owner: object): void
  readonly reservedKeys: readonly string[]
  getSequenceTimeoutMs(): number
  getPassThroughUnmappedKeys(): boolean
  getLeader(): string
  getShowStatusBar(): boolean
  isSurfaceEnabled(kind: VimSurfaceKind): boolean

  /** Editor core's pending sequence (counts, operators, `g` prefixes); `''` clears it. */
  setPendingKeys(keys: string): void
  /** The workbench sequence engine's pending count + prefix, reported by the dispatcher. */
  setSequencePendingKeys(keys: string): void
  /** What the status bar shows next to the mode: the editor core's keys win over the engine's. */
  readonly pendingKeys: string
  /**
   * Briefly show `Unsupported: <key>` in the status bar (throttled, no notification).
   * `key` is display-ready text and is shown verbatim, never re-formatted: callers
   * holding Vim tokens format them first (`formatVimKeys(['space', 'x'])` →
   * `<Space>x`); the editor core passes its raw key name (`q`, `F2`).
   */
  reportUnsupportedKey(key: string): void
  /** The key currently shown as unsupported-key feedback, or undefined. */
  readonly unsupportedKey: string | undefined
  /**
   * Briefly show the result of a yank (line / character count and target register) next to
   * the mode label. Ignored when Vim, the status bar or `vim.yankFeedback` is off, and when
   * `surfaceKey` does not match the active surface.
   */
  reportYank(summary: IVimYankSummary): void
  /** Caps Lock state reported by the dispatcher; drives the `CAPS` status entry. */
  reportCapsLock(open: boolean): void
  /**
   * Record the editor's Visual sub-mode. `surfaceKey` is explicit so a menu /
   * another surface holding the keyboard cannot make the update land on the
   * wrong surface; omitted falls back to the active editor.
   */
  setEditorSubMode(mode: VimEditorMode, surfaceKey?: string): void
  getEditorSubMode(surfaceKey: string): VimEditorMode
  /**
   * Record a Visual sub-mode without touching the coarse mode. Surfaces whose
   * coarse mode is not `normal` (the terminal's `terminal-normal`) use this so
   * the status bar and `vimVisualMode` can still distinguish Visual.
   */
  setSurfaceSubMode(mode: VimEditorMode, surfaceKey?: string): void
  getSurfaceSubMode(surfaceKey: string): VimEditorMode

  getWhichKeyEnabled(): boolean
  readonly whichKey: IVimWhichKeyState | undefined
  readonly onDidChangeWhichKey: Event<IVimWhichKeyState | undefined>
  setWhichKey(state: IVimWhichKeyState | undefined): void
}

export const IVimModeService = createDecorator<IVimModeService>('vimModeService')

const VIM_STATUS_ENTRY_ID = 'vim-mode'
const VIM_STATUS_PRIORITY = 5000
const VIM_FEEDBACK_ENTRY_ID = 'vim-feedback'
const VIM_CAPS_ENTRY_ID = 'vim-caps'
const VIM_YANK_ENTRY_ID = 'vim-yank'
const UNSUPPORTED_DISPLAY_MS = 1500
const UNSUPPORTED_THROTTLE_MS = 100
const DEFAULT_LEADER = 'space'
const DEFAULT_SEQUENCE_TIMEOUT_MS = 800
const DEFAULT_RESERVED_KEYS: readonly string[] = [
  'escape',
  'ctrl+[',
  'i',
  'a',
  ':',
  '/',
  '?',
  '<leader>',
]

const EDITOR_MODE_LABELS: Readonly<Record<VimEditorMode, string>> = {
  normal: 'NORMAL',
  insert: 'INSERT',
  visual: 'VISUAL',
  'visual-line': 'V-LINE',
  'visual-block': 'V-BLOCK',
}

/**
 * Every `vim.*` key this service reacts to. Listed by hand because
 * `affectsConfiguration` is an exact match; a unit test asserts it covers what
 * `SettingsContribution` registers (minus the editor-controller-only keys).
 */
export const VIM_SERVICE_CONFIG_KEYS = [
  'vim.enabled',
  'vim.showStatusBar',
  'vim.yankFeedback',
  'vim.autoSwitchInputMethod',
  'vim.leader',
  'vim.sequenceTimeoutMs',
  'vim.reservedKeys',
  'vim.passThroughUnmappedKeys',
  'vim.whichKey',
  'vim.keymap',
  'vim.multiCursor.ctrlD',
  'vim.surfaces.lists',
  'vim.surfaces.menus',
  'vim.quickPick.startMode',
  'vim.surfaces.overlays',
  'vim.surfaces.tabs',
  'vim.surfaces.activityBar',
  'vim.surfaces.terminalNormalMode',
  'vim.surfaces.editor',
  'vim.surfaces.fallback',
] as const

type SurfaceToggleName =
  | 'lists'
  | 'menus'
  | 'overlays'
  | 'tabs'
  | 'activityBar'
  | 'terminalNormalMode'
  | 'editor'
  | 'fallback'

const SURFACE_TOGGLE_NAMES: readonly SurfaceToggleName[] = [
  'lists',
  'menus',
  'overlays',
  'tabs',
  'activityBar',
  'terminalNormalMode',
  'editor',
  'fallback',
]

/** Which `vim.surfaces.*` switch governs each surface kind. */
const TOGGLE_BY_KIND: Readonly<Record<VimSurfaceKind, SurfaceToggleName | undefined>> = {
  list: 'lists',
  reader: 'lists',
  // Quick Pick reuses the list switch; no separate setting.
  quickPick: 'lists',
  menu: 'menus',
  overlay: 'overlays',
  tabs: 'tabs',
  activityBar: 'activityBar',
  viewContainerTabs: 'activityBar',
  terminal: 'terminalNormalMode',
  editor: 'editor',
  // The empty editor area is part of the editor surface as far as settings go.
  editorArea: 'editor',
  // The workbench fallback lends leader chords to regions with no surface of
  // their own; it has its own switch so it stays on even when editor Vim is off.
  fallback: 'fallback',
  // The dispatcher stays out of webviews; the kind exists only to mark the DOM.
  webview: undefined,
}

/** Entries `vim.keymap` may override, unbind or extend by id. */
const BUILT_IN_ENTRIES: readonly IVimKeymapEntry[] = [
  ...VIM_DEFAULT_KEYMAP,
  ...VIM_APP_KEYMAP,
  ...VIM_SURFACE_KEYMAPS,
  ...VIM_CORE_KEYMAP_ENTRIES,
  // Opt-in only, but users must still be able to override or unbind it by id.
  VIM_CTRL_D_ADD_NEXT_ENTRY,
]
const BASE_ENTRIES: readonly IVimKeymapEntry[] = [
  ...VIM_DEFAULT_KEYMAP,
  ...VIM_APP_KEYMAP,
  ...VIM_CORE_KEYMAP_ENTRIES,
]

function readStringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  // A non-array means "not configured" (fall back); an empty array is a real
  // user choice and must clear the list.
  if (!Array.isArray(value)) return fallback
  const out: string[] = []
  for (const item of value) if (typeof item === 'string') out.push(item)
  return out
}

function normalizeReservedToken(token: string): string {
  return token.length > 1 ? token.toLowerCase() : token
}

/**
 * `vim.leader` is typed by hand: `Space`, `<space>` and `<Space>` all mean the
 * `space` token. Returns undefined when the value can never match a keystroke.
 */
export function normalizeLeader(raw: string): string | undefined {
  if (raw === ' ') return DEFAULT_LEADER
  let token = raw.trim()
  const bracketed = /^<(.+)>$/.exec(token)
  if (bracketed !== null) token = bracketed[1]!
  if (token.length === 0) return undefined
  if (token.length > 1) token = token.toLowerCase()
  if (token === '<leader>' || describeInvalidVimToken(token) !== undefined) return undefined
  return token
}

export class VimModeService extends Disposable implements IVimModeService {
  declare readonly _serviceBrand: undefined

  private readonly _modeBySurface = new Map<string, VimSurfaceMode>()
  private readonly _subModeBySurface = new Map<string, VimEditorMode>()
  private readonly _onDidChangeMode = this._register(new Emitter<IVimModeChangeEvent>())
  readonly onDidChangeMode: Event<IVimModeChangeEvent> = this._onDidChangeMode.event
  private readonly _onDidChangeActiveSurface = this._register(
    new Emitter<IVimActiveSurface | undefined>(),
  )
  readonly onDidChangeActiveSurface: Event<IVimActiveSurface | undefined> =
    this._onDidChangeActiveSurface.event
  private readonly _onDidChangeWhichKey = this._register(
    new Emitter<IVimWhichKeyState | undefined>(),
  )
  readonly onDidChangeWhichKey: Event<IVimWhichKeyState | undefined> =
    this._onDidChangeWhichKey.event

  private readonly _vimEnabled: IContextKey<boolean>
  private readonly _vimMode: IContextKey<string>
  private readonly _vimNormalMode: IContextKey<boolean>
  private readonly _vimVisualMode: IContextKey<boolean>
  private readonly _vimSurface: IContextKey<string>
  private readonly _vimSurfaceId: IContextKey<string>
  private readonly _vimTerminalNormalMode: IContextKey<boolean>

  private _enabled: boolean
  private _showStatusBar = true
  private _yankFeedbackEnabled = true
  private _leader = DEFAULT_LEADER
  private _sequenceTimeoutMs = DEFAULT_SEQUENCE_TIMEOUT_MS
  private _reservedKeys: readonly string[] = DEFAULT_RESERVED_KEYS
  private _passThroughUnmappedKeys = false
  private _whichKeyEnabled = true
  private _multiCursorCtrlD: 'scroll' | 'addNext' = 'scroll'
  private _userKeymap: readonly IVimUserKeymapItem[] = []
  private _userKeymapIssues: readonly string[] = []
  private readonly _editorKeymapIssues = new Map<object, readonly string[]>()
  private _mergedUserKeymapIssues: readonly string[] | undefined
  private readonly _warnedIssues = new Set<string>()
  private _configVersion = 0
  private readonly _keymapCache = new Map<string, readonly IVimKeymapEntry[]>()
  private readonly _surfaceKeymapCache = new WeakMap<
    readonly IVimKeymapEntry[],
    { readonly key: string; readonly merged: readonly IVimKeymapEntry[] }
  >()
  private _surfaceToggles: Record<SurfaceToggleName, boolean> = {
    lists: true,
    menus: true,
    overlays: true,
    tabs: true,
    activityBar: true,
    terminalNormalMode: true,
    editor: true,
    fallback: true,
  }

  private _whichKey: IVimWhichKeyState | undefined
  private _editorPending = ''
  private _enginePending = ''
  private _unsupported: string | undefined
  private _unsupportedTimer: ReturnType<typeof setTimeout> | undefined
  private _unsupportedRefreshedAt = 0
  private _capsLock = false

  private _activeSurface: IVimActiveSurface | undefined
  private _statusEntry: IStatusBarEntryAccessor | undefined
  private _feedbackEntry: IStatusBarEntryAccessor | undefined
  private _capsEntry: IStatusBarEntryAccessor | undefined
  private _yankSummary: IVimYankSummary | undefined
  private _yankTimer: ReturnType<typeof setTimeout> | undefined
  private _yankEntry: IStatusBarEntryAccessor | undefined

  constructor(
    @IConfigurationService private readonly _configurationService: IConfigurationService,
    @IContextKeyService contextKeyService: IContextKeyService,
    @IStatusBarService private readonly _statusBarService: IStatusBarService,
  ) {
    super()
    this._vimEnabled = contextKeyService.createKey<boolean>('vimEnabled', false)
    this._vimMode = contextKeyService.createKey<string>('vimMode', '')
    this._vimNormalMode = contextKeyService.createKey<boolean>('vimNormalMode', false)
    this._vimVisualMode = contextKeyService.createKey<boolean>('vimVisualMode', false)
    this._vimSurface = contextKeyService.createKey<string>('vimSurface', '')
    this._vimSurfaceId = contextKeyService.createKey<string>('vimSurfaceId', '')
    this._vimTerminalNormalMode = contextKeyService.createKey<boolean>(
      'vimTerminalNormalMode',
      false,
    )
    this._enabled = this._configurationService.get<boolean>('vim.enabled') === true
    this.readConfiguration()
    this._vimEnabled.set(this._enabled)
    this._register(
      this._configurationService.onDidChangeConfiguration((event) => {
        for (const key of VIM_SERVICE_CONFIG_KEYS) {
          if (!event.affectsConfiguration(key)) continue
          console.debug(`[vim] configuration changed: ${key}`)
          this.readConfiguration()
          this._vimEnabled.set(this._enabled)
          this.applyActiveSurface()
          return
        }
      }),
    )
  }

  get activeSurface(): IVimActiveSurface | undefined {
    return this._activeSurface
  }

  getEnabled(): boolean {
    return this._enabled
  }

  getMode(surfaceKey: string, defaultMode: VimSurfaceMode): VimSurfaceMode {
    return this._modeBySurface.get(surfaceKey) ?? defaultMode
  }

  setMode(surfaceKey: string, mode: VimSurfaceMode): void {
    if (this.writeMode(surfaceKey, mode)) this.refreshIfActive(surfaceKey)
  }

  /** Stores the coarse mode; a change also drops a stale visual sub-mode. */
  private writeMode(surfaceKey: string, mode: VimSurfaceMode): boolean {
    if (this._modeBySurface.get(surfaceKey) === mode) return false
    this._modeBySurface.set(surfaceKey, mode)
    this._subModeBySurface.delete(surfaceKey)
    this._onDidChangeMode.fire({ surfaceKey, mode })
    console.debug(`[vim] mode ${surfaceKey} -> ${mode}`)
    return true
  }

  private refreshIfActive(surfaceKey: string): void {
    if (this._activeSurface?.surfaceKey === surfaceKey) this.applyActiveSurface()
  }

  forgetSurface(surfaceKey: string): void {
    const hadSub = this._subModeBySurface.delete(surfaceKey)
    if (!this._modeBySurface.delete(surfaceKey) && !hadSub) return
    console.debug(`[vim] mode forgotten: ${surfaceKey}`)
    this.refreshIfActive(surfaceKey)
  }

  setEditorSubMode(mode: VimEditorMode, surfaceKey?: string): void {
    const key =
      surfaceKey ??
      (this._activeSurface?.kind === 'editor' ? this._activeSurface.surfaceKey : undefined)
    if (key === undefined) return
    const changed = this.writeMode(key, mode === 'insert' ? 'insert' : 'normal')
    const before = this._subModeBySurface.get(key)
    const visual = mode !== 'normal' && mode !== 'insert'
    if (visual) {
      this._subModeBySurface.set(key, mode)
      console.debug(`[vim] sub-mode ${key} -> ${mode}`)
    } else {
      this._subModeBySurface.delete(key)
    }
    if (changed || before !== (visual ? mode : undefined)) this.refreshIfActive(key)
  }

  getEditorSubMode(surfaceKey: string): VimEditorMode {
    return this.getSurfaceSubMode(surfaceKey)
  }

  setSurfaceSubMode(mode: VimEditorMode, surfaceKey?: string): void {
    const key = surfaceKey ?? this._activeSurface?.surfaceKey
    if (key === undefined) return
    const visual = mode !== 'normal' && mode !== 'insert'
    const before = this._subModeBySurface.get(key)
    if (visual) {
      this._subModeBySurface.set(key, mode)
      console.debug(`[vim] sub-mode ${key} -> ${mode}`)
    } else {
      this._subModeBySurface.delete(key)
    }
    if (before !== (visual ? mode : undefined)) this.refreshIfActive(key)
  }

  getSurfaceSubMode(surfaceKey: string): VimEditorMode {
    const sub = this._subModeBySurface.get(surfaceKey)
    if (sub !== undefined) return sub
    return this._modeBySurface.get(surfaceKey) === 'insert' ? 'insert' : 'normal'
  }

  activateSurface(surface: IVimActiveSurface | undefined): void {
    const same =
      this._activeSurface?.surfaceKey === surface?.surfaceKey &&
      this._activeSurface?.kind === surface?.kind &&
      this._activeSurface?.id === surface?.id &&
      this._activeSurface?.coordinatorManagesInputMethod === surface?.coordinatorManagesInputMethod
    if (same) {
      // Refresh the snapshot even without a visible change: split views share a
      // surfaceKey, and callbacks captured here (isTextInputFocused) must belong
      // to the instance that most recently reported itself.
      this._activeSurface = surface
      return
    }
    const previous = this._activeSurface
    this._activeSurface = surface
    // Pending keys, the unsupported notice and which-key belong to the surface
    // that produced them.
    if (previous?.surfaceKey !== surface?.surfaceKey) this.resetFeedback()
    this._onDidChangeActiveSurface.fire(surface)
    if (previous !== undefined && surface === undefined) {
      console.debug(`[vim] surface inactive: ${previous.surfaceKey}`)
    } else if (surface !== undefined) {
      console.debug(`[vim] surface active: ${surface.kind}/${surface.surfaceKey}`)
    }
    this.applyActiveSurface()
  }

  get pendingKeys(): string {
    return this._editorPending || this._enginePending
  }

  get unsupportedKey(): string | undefined {
    return this._unsupported
  }

  setPendingKeys(keys: string): void {
    if (this._editorPending === keys) return
    this._editorPending = keys
    this.syncFeedback()
  }

  setSequencePendingKeys(keys: string): void {
    if (this._enginePending === keys) return
    this._enginePending = keys
    this.syncFeedback()
  }

  reportUnsupportedKey(key: string): void {
    if (!this._enabled || !this._showStatusBar || key.length === 0) return
    const text = key
    const now = Date.now()
    // Held-down keys repeat ~30 times a second: the same key only restarts the
    // display clock, and not even that more often than the throttle window.
    if (
      this._unsupported === text &&
      now - this._unsupportedRefreshedAt < UNSUPPORTED_THROTTLE_MS
    ) {
      return
    }
    this._unsupportedRefreshedAt = now
    if (this._unsupportedTimer !== undefined) clearTimeout(this._unsupportedTimer)
    this._unsupportedTimer = setTimeout(() => this.clearUnsupported(), UNSUPPORTED_DISPLAY_MS)
    if (this._unsupported === text) return
    this._unsupported = text
    console.debug(`[vim] unsupported key: ${text}`)
    this.syncFeedback()
  }

  reportYank(summary: IVimYankSummary): void {
    if (!this._enabled || !this._showStatusBar || !this._yankFeedbackEnabled) return
    const surface = this._activeSurface
    if (surface === undefined) return
    if (summary.surfaceKey !== undefined && summary.surfaceKey !== surface.surfaceKey) return
    if (this._yankTimer !== undefined) clearTimeout(this._yankTimer)
    this._yankSummary = summary
    this._yankTimer = setTimeout(() => this.clearYank(), VIM_YANK_DISPLAY_MS)
    this.syncYankFeedback()
  }

  private clearYank(): void {
    if (this._yankTimer !== undefined) {
      clearTimeout(this._yankTimer)
      this._yankTimer = undefined
    }
    if (this._yankSummary === undefined) return
    this._yankSummary = undefined
    this.syncYankFeedback()
  }

  private clearUnsupported(): void {
    if (this._unsupportedTimer !== undefined) clearTimeout(this._unsupportedTimer)
    this._unsupportedTimer = undefined
    if (this._unsupported === undefined) return
    this._unsupported = undefined
    this.syncFeedback()
  }

  private resetFeedback(): void {
    this._editorPending = ''
    this._enginePending = ''
    this.clearUnsupported()
    this.clearYank()
    this.setWhichKey(undefined)
    this.syncFeedback()
  }

  getWhichKeyEnabled(): boolean {
    return this._whichKeyEnabled
  }

  get whichKey(): IVimWhichKeyState | undefined {
    return this._whichKey
  }

  setWhichKey(state: IVimWhichKeyState | undefined): void {
    if (this._whichKey === state) return
    this._whichKey = state
    this._onDidChangeWhichKey.fire(state)
  }

  /**
   * Editor-only keys generated from settings. `Ctrl+D` stays Vim's half-page
   * scroll unless the user opts in; a user mapping on the same stroke still wins.
   * Quick Pick is isolated: its effective keymap is only the surface's own
   * declared entries (plus matching user entries), never the shared defaults,
   * leader or app-wide navigation chords, so unmapped keys reach the panel.
   */
  private baseEntriesFor(kind: VimSurfaceKind): readonly IVimKeymapEntry[] {
    if (kind === 'quickPick') return []
    if (kind !== 'editor' || this._multiCursorCtrlD !== 'addNext') return BASE_ENTRIES
    return [...BASE_ENTRIES, VIM_CTRL_D_ADD_NEXT_ENTRY]
  }

  /** Drop the opt-in when the merged table has another command on `ctrl+d`. */
  private respectUserCtrlD(
    kind: VimSurfaceKind,
    entries: readonly IVimKeymapEntry[],
  ): readonly IVimKeymapEntry[] {
    if (kind !== 'editor' || this._multiCursorCtrlD !== 'addNext') return entries
    const shadowed = entries.some(
      (entry) => entry.id !== VIM_CTRL_D_ADD_NEXT_ENTRY.id && entry.keys[0] === 'ctrl+d',
    )
    if (!shadowed) return entries
    return entries.filter((entry) => entry.id !== VIM_CTRL_D_ADD_NEXT_ENTRY.id)
  }

  getEffectiveKeymap(
    kind: VimSurfaceKind,
    surfaceKeymap?: readonly IVimKeymapEntry[],
  ): readonly IVimKeymapEntry[] {
    const key = `${kind}\u0000${this._leader}\u0000${this._configVersion}`
    if (surfaceKeymap === undefined || surfaceKeymap.length === 0) {
      const cached = this._keymapCache.get(key)
      if (cached !== undefined) return cached
      const merged = this.respectUserCtrlD(
        kind,
        mergeVimKeymap(
          kind,
          this.baseEntriesFor(kind),
          [],
          this._userKeymap,
          this._leader,
          VIM_SURFACE_KEYMAPS,
        ),
      )
      this._keymapCache.set(key, merged)
      return merged
    }
    const cached = this._surfaceKeymapCache.get(surfaceKeymap)
    if (cached !== undefined && cached.key === key) return cached.merged
    const merged = this.respectUserCtrlD(
      kind,
      mergeVimKeymap(
        kind,
        this.baseEntriesFor(kind),
        surfaceKeymap,
        this._userKeymap,
        this._leader,
        VIM_SURFACE_KEYMAPS,
      ),
    )
    this._surfaceKeymapCache.set(surfaceKeymap, { key, merged })
    return merged
  }

  getUserKeymap(): readonly IVimUserKeymapItem[] {
    return this._userKeymap
  }

  getUserKeymapIssues(): readonly string[] {
    if (this._editorKeymapIssues.size === 0) return this._userKeymapIssues
    if (this._mergedUserKeymapIssues !== undefined) return this._mergedUserKeymapIssues
    const merged = [...this._userKeymapIssues]
    for (const issues of this._editorKeymapIssues.values()) {
      for (const issue of issues) if (!merged.includes(issue)) merged.push(issue)
    }
    this._mergedUserKeymapIssues = merged
    return merged
  }

  setEditorKeymapIssues(owner: object, issues: readonly string[]): void {
    const previous = this._editorKeymapIssues.get(owner)
    if (
      previous !== undefined &&
      previous.length === issues.length &&
      previous.every((issue, index) => issue === issues[index])
    ) {
      return
    }
    if (issues.length === 0) this._editorKeymapIssues.delete(owner)
    else this._editorKeymapIssues.set(owner, issues)
    this._mergedUserKeymapIssues = undefined
    for (const issue of issues) this.warnOnce(issue)
  }

  clearEditorKeymapIssues(owner: object): void {
    if (this._editorKeymapIssues.delete(owner)) this._mergedUserKeymapIssues = undefined
  }

  get reservedKeys(): readonly string[] {
    return this._reservedKeys
  }

  getSequenceTimeoutMs(): number {
    return this._sequenceTimeoutMs
  }

  getPassThroughUnmappedKeys(): boolean {
    return this._passThroughUnmappedKeys
  }

  getLeader(): string {
    return this._leader
  }

  getShowStatusBar(): boolean {
    return this._showStatusBar
  }

  isSurfaceEnabled(kind: VimSurfaceKind): boolean {
    const toggle = TOGGLE_BY_KIND[kind]
    return toggle !== undefined && this._surfaceToggles[toggle]
  }

  private readConfiguration(): void {
    this._configVersion++
    this._keymapCache.clear()
    const config = this._configurationService
    this._enabled = config.get<boolean>('vim.enabled') === true
    this._showStatusBar = config.get<boolean>('vim.showStatusBar') !== false
    this._yankFeedbackEnabled = config.get<boolean>('vim.yankFeedback') !== false
    if (!this._yankFeedbackEnabled) this.clearYank()
    this._leader = this.readLeader(config.get<unknown>('vim.leader'))
    const timeout = config.get<number>('vim.sequenceTimeoutMs')
    this._sequenceTimeoutMs =
      typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_SEQUENCE_TIMEOUT_MS
    this._reservedKeys = readStringArray(
      config.get<unknown>('vim.reservedKeys'),
      DEFAULT_RESERVED_KEYS,
    ).map((token) => normalizeReservedToken(replaceLeader([token], this._leader)[0]!))
    this._passThroughUnmappedKeys = config.get<boolean>('vim.passThroughUnmappedKeys') === true
    this._whichKeyEnabled = config.get<boolean>('vim.whichKey') !== false
    this._multiCursorCtrlD =
      config.get<unknown>('vim.multiCursor.ctrlD') === 'addNext' ? 'addNext' : 'scroll'
    if (!this._whichKeyEnabled) this.setWhichKey(undefined)
    const parsed = parseUserKeymap(
      config.get<unknown>('vim.keymap'),
      BUILT_IN_ENTRIES,
      this._leader,
    )
    this._userKeymap = parsed.items
    this._userKeymapIssues = parsed.issues
    this._mergedUserKeymapIssues = undefined
    for (const issue of parsed.issues) this.warnOnce(issue)
    const toggles = {} as Record<SurfaceToggleName, boolean>
    for (const name of SURFACE_TOGGLE_NAMES) {
      toggles[name] = config.get<boolean>(`vim.surfaces.${name}`) !== false
    }
    this._surfaceToggles = toggles
  }

  private readLeader(raw: unknown): string {
    if (raw === undefined || raw === null) return DEFAULT_LEADER
    const leader = typeof raw === 'string' ? normalizeLeader(raw) : undefined
    if (leader !== undefined) return leader
    this.warnOnce(
      `vim.leader ${JSON.stringify(raw)} is not a valid Vim key; using '${DEFAULT_LEADER}'`,
    )
    return DEFAULT_LEADER
  }

  private warnOnce(issue: string): void {
    if (this._warnedIssues.has(issue)) return
    this._warnedIssues.add(issue)
    console.warn(`[vim] ${issue}`)
  }

  private applyActiveSurface(): void {
    const surface = this._activeSurface
    // A surface switched off in settings is as good as absent: its mode must not
    // leak into `vimNormalMode`, which the global paging safety net trusts.
    if (!this._enabled || surface === undefined || !this.isSurfaceEnabled(surface.kind)) {
      this._vimMode.set('')
      this._vimNormalMode.set(false)
      this._vimVisualMode.set(false)
      this._vimSurface.set('')
      this._vimSurfaceId.set('')
      this._vimTerminalNormalMode.set(false)
      this.resetFeedback()
      this.syncStatusBar()
      return
    }
    const mode = this.getMode(surface.surfaceKey, surface.defaultMode)
    this._vimMode.set(mode === 'insert' ? 'insert' : 'normal')
    // Visual flavours are normal-class: the global paging safety net and
    // `vimNormalMode` keybindings must keep treating them as Normal.
    this._vimNormalMode.set(mode === 'normal')
    this._vimVisualMode.set(
      (surface.kind === 'editor' || surface.kind === 'terminal') &&
        this.isVisual(surface.surfaceKey),
    )
    this._vimSurface.set(surface.kind)
    this._vimSurfaceId.set(surface.id)
    this._vimTerminalNormalMode.set(mode === 'terminal-normal')
    this.syncStatusBar()
  }

  private isVisual(surfaceKey: string): boolean {
    const sub = this._subModeBySurface.get(surfaceKey)
    return sub !== undefined && sub !== 'normal' && sub !== 'insert'
  }

  private modeLabel(surface: IVimActiveSurface, mode: VimSurfaceMode): string {
    if (mode === 'terminal-normal') {
      return this.isVisual(surface.surfaceKey)
        ? EDITOR_MODE_LABELS[this.getSurfaceSubMode(surface.surfaceKey)]
        : 'NORMAL'
    }
    if (surface.kind === 'quickPick') return mode === 'insert' ? 'FILTER' : 'BROWSE'
    if (surface.kind === 'editor') {
      return EDITOR_MODE_LABELS[this.getEditorSubMode(surface.surfaceKey)]
    }
    return mode === 'insert' ? 'INSERT' : 'NORMAL'
  }

  private modeTooltip(surface: IVimActiveSurface, mode: VimSurfaceMode): string {
    if (mode === 'terminal-normal') {
      if (this.isVisual(surface.surfaceKey)) {
        return this.getSurfaceSubMode(surface.surfaceKey) === 'visual-line'
          ? localize('vim.status.visualLine', 'Vim: Visual Line (click to toggle)')
          : localize('vim.status.visual', 'Vim: Visual (click to toggle)')
      }
      return localize('vim.status.terminalNormal', 'Vim: Normal (terminal, click to toggle)')
    }
    if (surface.kind === 'quickPick') {
      return mode === 'insert'
        ? localize('vim.status.quickPickFilter', 'Vim: Quick Pick filtering (click to toggle)')
        : localize('vim.status.quickPickBrowse', 'Vim: Quick Pick browsing (click to toggle)')
    }
    if (surface.kind === 'editor') {
      switch (this.getEditorSubMode(surface.surfaceKey)) {
        case 'visual':
          return localize('vim.status.visual', 'Vim: Visual (click to toggle)')
        case 'visual-line':
          return localize('vim.status.visualLine', 'Vim: Visual Line (click to toggle)')
        case 'visual-block':
          return localize('vim.status.visualBlock', 'Vim: Visual Block (click to toggle)')
        default:
          break
      }
    }
    return mode === 'insert'
      ? localize('vim.status.insert', 'Vim: Insert (click to toggle)')
      : localize('vim.status.normal', 'Vim: Normal (click to toggle)')
  }

  private statusEntry(surface: IVimActiveSurface, mode: VimSurfaceMode): IStatusBarEntry {
    return {
      id: VIM_STATUS_ENTRY_ID,
      text: this.modeLabel(surface, mode),
      icon: mode === 'insert' ? 'vim-insert' : 'vim-normal',
      tooltip: this.modeTooltip(surface, mode),
      alignment: StatusBarAlignment.Right,
      priority: VIM_STATUS_PRIORITY,
      command: 'workbench.action.toggleVimMode',
    }
  }

  /** Pending keys and the unsupported-key notice share one entry next to the mode. */
  reportCapsLock(open: boolean): void {
    if (this._capsLock === open) return
    this._capsLock = open
    this.syncStatusBar()
  }

  private syncCapsIndicator(): void {
    const surface = this._activeSurface
    const visible =
      this._enabled &&
      this._showStatusBar &&
      this._capsLock &&
      surface !== undefined &&
      this.isSurfaceEnabled(surface.kind) &&
      !this.isInsertMode(surface)
    if (!visible) {
      this._capsEntry?.dispose()
      this._capsEntry = undefined
      return
    }
    const entry: IStatusBarEntry = {
      id: VIM_CAPS_ENTRY_ID,
      text: '$(warning) CAPS',
      tooltip: localize(
        'vim.status.capsLockTooltip',
        'Caps Lock is on. Vim commands ignore it; Insert mode types uppercase.',
      ),
      alignment: StatusBarAlignment.Right,
      priority: VIM_STATUS_PRIORITY - 2,
    }
    if (this._capsEntry === undefined) this._capsEntry = this._statusBarService.addEntry(entry)
    else this._capsEntry.update(entry)
  }

  private isInsertMode(surface: IVimActiveSurface): boolean {
    if (surface.kind === 'editor') return this.getEditorSubMode(surface.surfaceKey) === 'insert'
    return this.getMode(surface.surfaceKey, surface.defaultMode) === 'insert'
  }

  private syncYankFeedback(): void {
    const surface = this._activeSurface
    const summary = this._yankSummary
    const visible =
      this._enabled &&
      this._showStatusBar &&
      this._yankFeedbackEnabled &&
      summary !== undefined &&
      surface !== undefined &&
      this.isSurfaceEnabled(surface.kind) &&
      (summary.surfaceKey === undefined || summary.surfaceKey === surface.surfaceKey)
    if (!visible) {
      this._yankEntry?.dispose()
      this._yankEntry = undefined
      return
    }
    const entry: IStatusBarEntry = {
      id: VIM_YANK_ENTRY_ID,
      text: formatVimYankStatus(summary),
      tooltip: formatVimYankTooltip(summary),
      alignment: StatusBarAlignment.Right,
      priority: VIM_STATUS_PRIORITY - 3,
    }
    if (this._yankEntry === undefined) this._yankEntry = this._statusBarService.addEntry(entry)
    else this._yankEntry.update(entry)
  }

  private syncFeedback(): void {
    const text =
      this._unsupported !== undefined
        ? localize('vim.status.unsupported', 'Unsupported: {key}', { key: this._unsupported })
        : this.pendingKeys
    if (text.length === 0 || this._statusEntry === undefined) {
      this._feedbackEntry?.dispose()
      this._feedbackEntry = undefined
      return
    }
    const entry: IStatusBarEntry = {
      id: VIM_FEEDBACK_ENTRY_ID,
      text,
      tooltip:
        this._unsupported !== undefined
          ? localize('vim.status.unsupportedTooltip', 'Vim: this key has no mapping here')
          : localize('vim.status.pendingTooltip', 'Vim: pending keys'),
      alignment: StatusBarAlignment.Right,
      priority: VIM_STATUS_PRIORITY - 1,
    }
    if (this._feedbackEntry === undefined) {
      this._feedbackEntry = this._statusBarService.addEntry(entry)
    } else {
      this._feedbackEntry.update(entry)
    }
  }

  private syncStatusBar(): void {
    const surface = this._activeSurface
    if (
      !this._enabled ||
      !this._showStatusBar ||
      surface === undefined ||
      !this.isSurfaceEnabled(surface.kind)
    ) {
      this._statusEntry?.dispose()
      this._statusEntry = undefined
      this.syncFeedback()
      this.syncCapsIndicator()
      this.syncYankFeedback()
      return
    }
    const entry = this.statusEntry(surface, this.getMode(surface.surfaceKey, surface.defaultMode))
    if (this._statusEntry === undefined) this._statusEntry = this._statusBarService.addEntry(entry)
    else this._statusEntry.update(entry)
    this.syncFeedback()
    this.syncCapsIndicator()
    this.syncYankFeedback()
  }

  override dispose(): void {
    if (this._unsupportedTimer !== undefined) clearTimeout(this._unsupportedTimer)
    this._unsupportedTimer = undefined
    if (this._yankTimer !== undefined) clearTimeout(this._yankTimer)
    this._yankTimer = undefined
    this._statusEntry?.dispose()
    this._statusEntry = undefined
    this._feedbackEntry?.dispose()
    this._feedbackEntry = undefined
    this._capsEntry?.dispose()
    this._capsEntry = undefined
    this._yankEntry?.dispose()
    this._yankEntry = undefined
    super.dispose()
  }
}
