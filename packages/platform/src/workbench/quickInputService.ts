/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inspired by VSCode's IQuickInputService (platform/quickinput/common/quickInput.ts).
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../base/event.js'
import { IDisposable } from '../base/lifecycle.js'
import { createDecorator } from '../di/instantiation.js'

export interface IQuickPickItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly detail?: string
  readonly keybinding?: string
  /**
   * Optional string icon id rendered before the label. Resolved to a concrete
   * icon component by the renderer, keeping the platform layer icon-library free.
   */
  readonly iconId?: string
  /**
   * Optional fixed-width leading column rendered before the label. When set, the
   * row renders as aligned columns: `leadingLabel` (fixed) · `label` (flex,
   * truncates) · trailing icon. Also folded into fuzzy matching. Used by the
   * cross-window session switcher to align the workspace-name column.
   */
  readonly leadingLabel?: string
  /**
   * Optional string id of a trailing status icon, rendered right-aligned after
   * the label/description. Resolved to a concrete icon component by the renderer
   * (distinct from `iconId`'s agent-icon resolver).
   */
  readonly statusIconId?: string
  /**
   * Extra strings folded into filtering but never rendered and never highlighted.
   * Used e.g. by the command palette to match a command's English title and id
   * under a non-English display language. Mirrors VSCode's QuickPick `keywords`.
   */
  readonly keywords?: readonly string[]
  readonly highlights?: IQuickPickItemHighlights
  /**
   * Optional semantic color for the item's label text. The value is a semantic
   * id (e.g. `'modified'` / `'orphan'` / `'force'`), NOT a concrete color — the
   * renderer maps it to a theme-aware CSS class (`var(--vscode-*)`), keeping the
   * platform layer free of hardcoded colors. Used by pickers that mix item
   * sources and need the user to tell them apart at a glance (e.g. the perforce
   * force-get picker: modified files vs untracked orphans), or that must flag a
   * destructive row off from the rest of the list (perforce's `force` rows, which
   * overwrite local files).
   */
  readonly labelColor?: string
  /**
   * Multi-select pickers only: start the item checked (preselected). Read once
   * to seed the picker's initial `selectedItems`; afterwards the live selection
   * lives on `selectedItems`, not here. Ignored by single-pick.
   */
  readonly picked?: boolean
  /**
   * Inline buttons rendered at the right edge of the item row, revealed on
   * hover/focus (VSCode parity: the command palette's "Configure Keybinding"
   * gear). Triggering one fires the picker's `onDidTriggerItemButton`; the
   * picker does NOT dismiss itself — the handler owns the lifecycle (hide,
   * rewrite `items`, ...).
   */
  readonly buttons?: readonly IQuickPickItemButton[]
  /**
   * When false, the item opts out of the picker's remove affordance (no ✕
   * button, Delete / quick-navigate `x` are no-ops on it) even though the
   * picker has an `onItemRemove` handler. Defaults to true. Used by the
   * Ctrl+Tab switcher, where editors can be closed from the list but views
   * cannot.
   */
  readonly removable?: boolean
}

/**
 * A button rendered inside a quick pick item row. `iconId` is resolved to a
 * concrete icon by the renderer, same contract as `IQuickPickItem.iconId`.
 */
export interface IQuickPickItemButton {
  readonly iconId: string
  readonly tooltip?: string
  /** 显式标记行移除操作，供 Alt+C 触发，避免按图标推断语义。 */
  readonly role?: 'remove'
}

export interface IQuickPickItemButtonEvent<T extends IQuickPickItem = IQuickPickItem> {
  readonly button: IQuickPickItemButton
  readonly item: T
  readonly keyMods: IKeyMods
}

export interface IQuickPickSeparator {
  readonly type: 'separator'
  readonly id: string
  readonly label?: string
  readonly description?: string
}

/**
 * A button rendered at the right edge of the quick pick's input row (VSCode-style
 * title button). Triggering it dismisses the picker and invokes the handler.
 */
export interface IQuickInputButton {
  readonly id: string
  /** String icon id, resolved to a concrete component by the renderer. */
  readonly iconId: string
  readonly tooltip?: string
}

export interface IQuickItemHighlight {
  readonly start: number
  readonly end: number
}

export interface IQuickPickItemHighlights {
  readonly label?: readonly IQuickItemHighlight[]
  readonly description?: readonly IQuickItemHighlight[]
  readonly detail?: readonly IQuickItemHighlight[]
}

export type QuickPickInput<T extends IQuickPickItem = IQuickPickItem> = T | IQuickPickSeparator

/**
 * - `'fuzzy'`: fuzzy match + relevance sort (MRU tiebreak).
 * - `'word'`: substring match, sorted by MRU then label.
 * - `'fuzzyKeepOrder'`: fuzzy match (with highlights) but no re-sorting — the
 *   provider's item order is preserved (e.g. a date-ordered commit list).
 */
export type QuickPickFilterMode = 'fuzzy' | 'word' | 'fuzzyKeepOrder'
export type QuickPickPresentation = 'default' | 'compact'

/**
 * Modifier keys held at the moment a quick pick item is accepted. Passed as a
 * mutable out-param via `IPickOptions.keyMods`: the service writes the live
 * modifier state into it just before `pick` resolves, so callers can branch
 * (Ctrl+Enter → open to the side, Alt+Enter → open in a new auxiliary editor
 * window; Alt wins over Ctrl, so Ctrl+Alt+Enter also opens a new window).
 */
export interface IKeyMods {
  ctrl: boolean
  alt: boolean
}

/** Modifier driving a quick-navigate picker: `'ctrl'` = Ctrl+Tab, `'alt'` = Alt+S. */
export type QuickNavigateModifier = 'ctrl' | 'alt'

export interface IQuickNavigateOptions {
  readonly modifier: QuickNavigateModifier
  readonly initialSelectionIndex?: number
  /**
   * The key that opened this picker, held together with `modifier` (lowercase
   * `KeyboardEvent.key`, e.g. `'s'` for Alt+S). Tapping it again while the panel is
   * still locked walks the focus one row (Shift reverses), so holding the modifier
   * and tapping the trigger key repeatedly cycles the whole list while the read-only
   * field never sees a character. Omit when the picker has no such key (Ctrl+Tab's
   * Tab is handled by the panel's own Tab branch). Inert once Enter unlocks the
   * field — from then on a bare `s` must reach the filter box.
   */
  readonly triggerKey?: string
}

/**
 * Outcome of {@link IPickOptions.onItemRemove}. Returning nothing (or `true`)
 * removes the row from the visible list; returning `false` keeps it. A promise
 * defers the decision: the row stays visible while it is pending (further
 * remove requests for it are ignored), then disappears unless it resolved
 * `false`. A rejected promise keeps the row — a handler failure is treated as
 * "not removed", never as a removal.
 */
export type QuickPickItemRemoveResult = boolean | void | Promise<boolean | void>

export interface IPickOptions {
  readonly id?: string
  readonly placeholder?: string
  /**
   * Id of the item to highlight initially. The panel focuses the matching item
   * instead of auto-highlighting the first row. No-op if no item matches.
   */
  readonly activeItemId?: string
  readonly matchOnDescription?: boolean
  readonly matchOnDetail?: boolean
  readonly filterMode?: QuickPickFilterMode
  readonly presentation?: QuickPickPresentation
  /**
   * When the host filters the list itself (`filterExternally`), still allow
   * list navigation over the highlighted row (e.g. Vim browse mode). Defaults
   * to false.
   */
  readonly itemNavigation?: boolean
  /**
   * Optional prefix string identifying the picker's mode (VSCode-style quick
   * access, e.g. ">" for commands). When set, the input is prefilled with this
   * prefix and filtering only happens against the remainder; if the user wipes
   * the prefix away, the list is suppressed and a hint is shown instead.
   */
  readonly prefix?: string
  /** Initial busy state — useful when items are still being computed when `pick` is called. */
  readonly busy?: boolean
  /**
   * Enables VSCode-style "quick navigate" mode: Tab / Shift+Tab cycles the
   * focused item and the picker opens on `initialSelectionIndex` rather than the
   * first row. The picker opens *locked* — the modifier is still held, so the
   * input box is read-only (typing goes nowhere) and Enter hands the field over
   * for filtering; from then on the picker behaves like any other. Releasing the
   * modifier without pressing Enter accepts the focused item, which is what makes
   * Ctrl+Tab a one-gesture switch. Used by Ctrl+Tab editor/view switching ('ctrl')
   * and Alt+S session switching ('alt'); the printed hint names the modifier.
   */
  readonly quickNavigate?: IQuickNavigateOptions
  /**
   * Mutable out-param. When provided, the service writes the modifier state held
   * at acceptance time into it right before `pick` resolves.
   */
  readonly keyMods?: IKeyMods
  /**
   * When provided, each item gains an inline remove affordance (a ✕ button and
   * the Delete / Alt+C keys on the focused item). Invoked without closing the
   * picker; the item is removed from the visible list locally unless the handler
   * returns `false` (or a promise resolving `false`), which keeps the row —
   * used by flows that confirm the removal first and must leave the row in
   * place when the user cancels.
   */
  readonly onItemRemove?: (item: IQuickPickItem) => QuickPickItemRemoveResult
  /**
   * Fires when an item-level button (`IQuickPickItem.buttons`) is triggered.
   * The picker stays open; the handler owns the lifecycle.
   */
  readonly onDidTriggerItemButton?: (event: IQuickPickItemButtonEvent) => void
  /**
   * Buttons shown at the right edge of the input row. Triggering one dismisses
   * the picker (so `pick` resolves `undefined`) and invokes `onDidTriggerButton`.
   */
  readonly buttons?: readonly IQuickInputButton[]
  readonly onDidTriggerButton?: (button: IQuickInputButton) => void
}

export interface IInputOptions {
  readonly id?: string
  readonly placeholder?: string
  readonly prompt?: string
  readonly value?: string
  readonly validateInput?: (value: string) => string | undefined
}

/**
 * A toolbar button rendered in the quick pick's input row (e.g. the simple file
 * dialog's "toggle hidden files"). `iconId` is resolved to a concrete icon by the
 * renderer, same contract as `IQuickPickItem.iconId`.
 */
export interface IQuickInputButton {
  readonly iconId: string
  readonly tooltip?: string
}

export interface IQuickPick<T extends IQuickPickItem> extends IDisposable {
  placeholder: string | undefined
  items: readonly QuickPickInput<T>[]
  value: string
  /**
   * Routing/display prefix (e.g. '@', '>'). When set, the panel strips it off the
   * input before filtering and shows a hint if the user deletes it. Defaults to ''.
   */
  prefix: string
  /**
   * Ids of recently-accepted items, most-recent-first. The panel sorts matching
   * items by this order (and marks them) so a quick access mode can surface a
   * "recently used" ranking. Defaults to []. Providers own the persistence.
   */
  mruIds: readonly string[]
  filterExternally: boolean
  /**
   * When the host filters the list itself (`filterExternally`), still allow
   * list navigation over the highlighted row (e.g. Vim browse mode). Defaults
   * to false.
   */
  itemNavigation?: boolean
  /** Panel-side filtering algorithm when `filterExternally` is false. Defaults to 'fuzzy'. */
  filterMode: QuickPickFilterMode
  /** Also match the query against each item's description. Defaults to false. */
  matchOnDescription: boolean
  /** Also match the query against each item's detail. Defaults to false. */
  matchOnDetail: boolean
  presentation: QuickPickPresentation
  /**
   * Container width in px, overriding the CSS default. Used by pickers whose
   * rows carry wide trailing metadata (e.g. the `#` commit picker). Defaults
   * to undefined (CSS default).
   */
  width?: number | undefined
  /**
   * When true, each row's description keeps its content width (capped at 45%
   * of the row) and the label truncates first. Defaults to false — the
   * description collapses first, tuned for file-picker paths.
   */
  preserveDescription?: boolean
  /**
   * When true, the picker UI shows an indeterminate progress bar at the top.
   * Used while resolving items asynchronously (search results, dynamic completion, ...).
   */
  busy: boolean
  /**
   * Controlled cursor / selection in the input box as `[start, end]` offsets.
   * Used by the simple file dialog to select the autocompleted path segment.
   * `undefined` leaves the cursor under DOM control. Defaults to undefined.
   */
  valueSelection: [number, number] | undefined
  /**
   * Programmatically set the active (highlighted) item(s). The panel moves focus
   * to the first matching item. Used for path autocomplete / directory navigation.
   * Defaults to [].
   */
  activeItems: readonly T[]
  /** Optional title bar text shown above the input. Defaults to undefined. */
  title: string | undefined
  /** Toolbar buttons rendered in the input row. Defaults to []. */
  buttons: readonly IQuickInputButton[]
  /**
   * When set, a confirm button with this label is shown; clicking it accepts the
   * focused item (same as Enter). Defaults to undefined.
   */
  okLabel: string | undefined
  /**
   * When true, accepting an item (Enter / click) fires `onDidAccept` but does NOT
   * dismiss the panel — the consumer owns the lifecycle and calls `hide()` itself.
   * Used by the simple file dialog, where accepting a folder navigates into it
   * rather than closing. Defaults to false (accept auto-closes).
   */
  keepOpenOnAccept: boolean
  /**
   * When false, the list does not auto-highlight the first item as items change;
   * focus is driven solely by `activeItems` and user arrow/mouse. Used by the
   * simple file dialog so that Enter on a path with no explicit selection resolves
   * the typed value (open the folder) instead of acting on a stray first row.
   * Defaults to true (auto-highlight the first item).
   */
  autoFocusFirstItem?: boolean
  /**
   * When true, each row renders a checkbox and the picker tracks a checked set
   * (mirrors VSCode's `QuickPick.canSelectMany`). Toggling a checkbox fires
   * `onDidChangeSelection`; the consumer owns the checked state and reflects it
   * back through `selectedItems`. Defaults to false.
   */
  canSelectMany: boolean
  /**
   * The checked rows (only meaningful with `canSelectMany`). Programmatic sets
   * re-render the checkboxes; the panel matches rows by item id.
   */
  selectedItems: readonly T[]

  /**
   * Modifier keys held at the most recent accept (Enter / click). Read inside an
   * `onDidAccept` handler to branch on Ctrl+Enter vs Alt+Enter (Alt wins when
   * both are held). Mirrors VSCode's `picker.keyMods`. Defaults to
   * `{ ctrl: false, alt: false }`.
   */
  readonly keyMods: IKeyMods

  readonly onDidAccept: Event<T[]>
  readonly onDidHide: Event<void>
  readonly onDidChangeValue: Event<string>
  /**
   * Fires when the user toggles a row's checkbox (`canSelectMany` pickers only).
   * Carries the proposed next checked set; the consumer validates it and writes
   * the accepted set back to `selectedItems`.
   */
  readonly onDidChangeSelection: Event<T[]>
  /**
   * Fires when the focused (active) item changes — on keyboard navigation, mouse
   * hover, or list re-filtering. Carries the active item, or `undefined` when the
   * list is empty / has no selectable item. Used for live preview (e.g. Go to
   * Symbol revealing the symbol as you move through results).
   */
  readonly onDidChangeActive: Event<T | undefined>
  /** Fires when a toolbar button is triggered. */
  readonly onDidTriggerButton: Event<IQuickInputButton>
  /**
   * Fires when an item-level button (`IQuickPickItem.buttons`) is triggered.
   * Does NOT dismiss the picker — the handler owns the lifecycle (`hide()`,
   * rewriting `items`, ...). Deviation from VSCode's `TriggerAction` enum:
   * providers here hold the picker directly, so CLOSE_PICKER = `hide()` and
   * REMOVE_ITEM = rewriting `items` need no intermediate enum.
   */
  readonly onDidTriggerItemButton: Event<IQuickPickItemButtonEvent<T>>
  /** Fires when the confirm (OK) button is clicked, or Enter falls through with
   *  no selectable item. Carries the modifier held at that moment.
   *
   *  The renderer confirms-then-closes synchronously: after firing this event it
   *  immediately hides the panel (unless `keepOpenOnAccept`). Handlers must
   *  therefore settle their result synchronously inside the listener — an `await`
   *  before resolving means the hide fires `onDidHide` first and a "cancelled"
   *  (`undefined`) result wins over the real one. */
  readonly onDidTriggerOk: Event<IKeyMods>

  show(): void
  hide(): void
}

export interface IQuickInputService {
  readonly _serviceBrand: undefined

  createQuickPick<T extends IQuickPickItem>(): IQuickPick<T>

  /** Convenience: show a quick pick and resolve with the selected item(s). */
  pick<T extends IQuickPickItem>(
    items: readonly QuickPickInput<T>[],
    options?: IPickOptions,
  ): Promise<T | undefined>

  /** Convenience: show an input box and resolve with the entered text. */
  input(options?: IInputOptions): Promise<string | undefined>

  /**
   * Dismiss the currently visible panel (if any). Fires the panel's
   * `onHide` callback and clears the `quickInputVisible` ContextKey.
   * No-op when nothing is shown.
   */
  hide(): void
}

export const IQuickInputService = createDecorator<IQuickInputService>('quickInputService')
