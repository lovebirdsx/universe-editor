/*---------------------------------------------------------------------------------------------
 *  QuickPickState — the view model the QuickInput panel renders. Pure data + the
 *  callbacks the host wires to its QuickInput service. Lives in workbench-ui so the
 *  panel is presentational; the host re-exports this type from its service module.
 *--------------------------------------------------------------------------------------------*/

import type {
  IKeyMods,
  IQuickInputButton,
  IQuickNavigateOptions,
  IQuickPickItem,
  IQuickPickItemButton,
  QuickPickFilterMode,
  QuickPickInput,
  QuickPickItemRemoveResult,
  QuickPickPresentation,
} from '@universe-editor/platform'

export interface QuickPickState {
  type: 'pick' | 'input'
  items?: readonly QuickPickInput<IQuickPickItem>[]
  value?: string | undefined
  mruIds?: readonly string[]
  placeholder?: string | undefined
  prefix?: string | undefined
  matchOnDescription?: boolean | undefined
  matchOnDetail?: boolean | undefined
  filterMode?: QuickPickFilterMode | undefined
  presentation?: QuickPickPresentation | undefined
  /** Container width in px, overriding the CSS default. */
  width?: number | undefined
  /** When true, row descriptions keep their content width and the label truncates first. */
  preserveDescription?: boolean | undefined
  filterExternally?: boolean | undefined
  /**
   * Host filters items itself but still allows list navigation over the
   * highlighted row (e.g. Vim browse mode). Defaults to false.
   */
  itemNavigation?: boolean | undefined
  /** Locked (modifier still held) until Enter; releasing the modifier accepts the
   *  focused row. The panel owns the lock state — the host only declares the mode. */
  quickNavigate?: IQuickNavigateOptions | undefined
  /** Show an indeterminate progress bar at the top of the panel. */
  busy?: boolean | undefined
  /** Controlled cursor / selection in the input box as `[start, end]` offsets. */
  valueSelection?: [number, number] | undefined
  /** Programmatically highlight item(s); the panel focuses the first match. */
  activeItems?: readonly IQuickPickItem[] | undefined
  /** Title bar text shown above the input. */
  title?: string | undefined
  /** Toolbar buttons rendered in the input row. */
  buttons?: readonly IQuickInputButton[] | undefined
  /** When set, a confirm button with this label accepts the focused item. */
  okLabel?: string | undefined
  /**
   * When true, accepting an item fires `onAccept` but the panel stays open — the
   * host owns closing (used by the simple file dialog's directory navigation).
   */
  keepOpenOnAccept?: boolean | undefined
  /**
   * When true, each row renders a checkbox and the picker tracks a checked set
   * (VSCode `QuickPick.canSelectMany` parity).
   */
  canSelectMany?: boolean | undefined
  /** Currently checked rows (matched by item id); only meaningful with canSelectMany. */
  selectedItems?: readonly IQuickPickItem[] | undefined
  /** Fires when the user toggles a row's checkbox; payload is the proposed next set. */
  onSelectionChange?: ((items: IQuickPickItem[]) => void) | undefined
  /**
   * When false, the list does not auto-highlight the first item as items change;
   * focus is driven solely by `activeItems` and user arrow/mouse. Defaults to true.
   */
  autoFocusFirstItem?: boolean | undefined
  onAccept?: (items: IQuickPickItem[], mods?: IKeyMods) => void
  onItemRemove?: ((item: IQuickPickItem) => QuickPickItemRemoveResult) | undefined
  onValueChange?: (value: string) => void
  /** Fires when the focused (active) item changes; `undefined` when none. */
  onActiveChange?: (item: IQuickPickItem | undefined) => void
  /** Fires when a toolbar button is triggered. */
  onTriggerButton?: ((button: IQuickInputButton) => void) | undefined
  /** 鼠标点击行按钮，或 Alt+C 触发标记为 role: 'remove' 的按钮时调用。 */
  onTriggerItemButton?:
    | ((item: IQuickPickItem, button: IQuickPickItemButton, mods: IKeyMods) => void)
    | undefined
  /** Fires when the confirm (OK) button is clicked, or Enter falls through with
   *  no selectable item. Carries the modifier held at that moment. */
  onOk?: ((mods: IKeyMods) => void) | undefined
  onInput?: (value: string) => void
  onHide?: () => void
  validateInput?: ((value: string) => string | undefined) | undefined
  inputValue?: string | undefined
  inputPrompt?: string | undefined
}
