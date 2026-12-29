/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  IQuickInputService implementation using React portals.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  IContextKeyService,
  IQuickInputService,
  IStorageService,
  InstantiationType,
  registerSingleton,
  type Event,
  type IContextKey,
} from '@universe-editor/platform'
import type {
  IQuickPick,
  IQuickPickItem,
  IQuickInputButton,
  IKeyMods,
  IPickOptions,
  IInputOptions,
  IQuickPickItemButtonEvent,
  QuickPickFilterMode,
  QuickPickInput,
  QuickPickPresentation,
} from '@universe-editor/platform'
import type { QuickPickState } from '@universe-editor/workbench-ui'
import {
  currentWorkbenchDocumentOrUndefined,
  isWorkbenchDocumentActive,
  onDidChangeActiveWorkbenchDocument,
  onDidRemoveWorkbenchDocument,
  workbenchDocumentOrMain,
} from '../windows/workbenchDocuments.js'
// Side-effect: keeps the Quick Pick Vim controller's registerSingleton in the
// bootstrap descriptor table through services/index.ts -> QuickInputService.
import './quickPickVimService.js'

export type { QuickPickState }

export class QuickInputService extends Disposable implements IQuickInputService {
  declare readonly _serviceBrand: undefined

  private readonly _onDidChangeState = new Emitter<QuickPickState | null>()
  readonly onDidChangeState: Event<QuickPickState | null> = this._onDidChangeState.event

  private _currentState: QuickPickState | null = null
  private _currentSessionId = 0
  private _currentDocument: Document | undefined
  private _currentOnHide: (() => void) | undefined
  /**
   * Owner of `_currentOnHide`. There is one panel at a time, so opening a new
   * one used to just overwrite the previous hide callback — silently stranding
   * whoever was waiting on it. That is a hung promise for `pick()`/`input()`,
   * and for an extension's async `showQuickPick` it crosses RPC: the host (and
   * so the extension's `resolve`) would never settle. Displacing a *different*
   * owner now fires the old callback first; re-`show()`ing the same panel (the
   * picker legitimately calls `show()` on itself) must not cancel it.
   */
  private _currentOwner: object | undefined
  private readonly _visibleKey: IContextKey<boolean>

  constructor(
    @IStorageService private readonly _storage: IStorageService,
    @IContextKeyService contextKeyService: IContextKeyService,
  ) {
    super()
    this._visibleKey = contextKeyService.createKey<boolean>('quickInputVisible', false)
    // The panel is portalled into the document captured when it opened. If that
    // window closes while the panel is up, hide it: the host would otherwise
    // keep portalling into a dead document, and pick()/input() would never settle.
    this._register(
      onDidRemoveWorkbenchDocument((doc) => {
        if (this._currentDocument === doc) this.hide()
      }),
    )
    // The panel stays in the document that opened it, but `quickInputVisible`
    // gates every window's keymap. Only the window the panel is portalled into
    // may see it as visible; elsewhere Escape/arrows must keep their own meaning.
    this._register(onDidChangeActiveWorkbenchDocument(() => this._syncVisibleKey()))
  }

  get currentState(): QuickPickState | null {
    return this._currentState
  }

  /** Increments whenever a panel opens after having none; same-panel updates keep it. */
  get currentSessionId(): number {
    return this._currentSessionId
  }

  /** Document the visible panel belongs to; captured when it opens. */
  get currentDocument(): Document | undefined {
    return this._currentDocument
  }

  private _setState(state: QuickPickState | null, ownerDocument?: Document): void {
    if (state !== null && this._currentState === null) {
      this._currentSessionId++
      // `pick()`/`input()` capture the owner before their storage await so a
      // window switch during that await cannot move the panel. Resolve it again
      // here: a window that closed meanwhile must fall back to the main one
      // instead of portalling into a dead document.
      this._currentDocument =
        ownerDocument === undefined
          ? currentWorkbenchDocumentOrUndefined()
          : workbenchDocumentOrMain(ownerDocument)
    } else if (state === null) {
      this._currentDocument = undefined
    }
    this._currentState = state
    this._syncVisibleKey()
    this._onDidChangeState.fire(state)
  }

  private _syncVisibleKey(): void {
    const visible =
      this._currentState !== null &&
      (this._currentDocument === undefined || isWorkbenchDocumentActive(this._currentDocument))
    this._visibleKey.set(visible)
  }

  /**
   * Take over the single panel slot, cancelling the previous owner's wait.
   *
   * The outgoing panel is detached *before* it is notified: its own onHide
   * handler may call `hide()` on itself (SimpleFileDialog does), and that call
   * must not find — and fire — the callback we are about to install. Same order
   * as `hide()` itself, so the slot always belongs to the published panel.
   */
  private _claim(owner: object, onHide: () => void): void {
    const previous = this._currentOnHide
    const previousOwner = this._currentOwner
    if (previous !== undefined && previousOwner !== owner) {
      this._currentOnHide = undefined
      this._currentOwner = undefined
      this._setState(null)
      previous()
    }
    this._currentOnHide = onHide
    this._currentOwner = owner
  }

  /** Release the slot if `owner` still holds it (a newer panel may have taken over). */
  private _release(owner: object): void {
    if (this._currentOwner !== owner) return
    this._currentOnHide = undefined
    this._currentOwner = undefined
  }

  hide(): void {
    if (!this._currentState) return
    const onHide = this._currentOnHide
    this._currentOnHide = undefined
    this._currentOwner = undefined
    this._setState(null)
    onHide?.()
  }

  createQuickPick<T extends IQuickPickItem>(): IQuickPick<T> {
    const onDidAccept = new Emitter<T[]>()
    const onDidHide = new Emitter<void>()
    const onDidChangeValue = new Emitter<string>()
    const onDidChangeActive = new Emitter<T | undefined>()
    const onDidTriggerButton = new Emitter<IQuickInputButton>()
    const onDidTriggerItemButton = new Emitter<IQuickPickItemButtonEvent<T>>()
    const onDidTriggerOk = new Emitter<IKeyMods>()
    const onDidChangeSelection = new Emitter<T[]>()
    let _items: readonly QuickPickInput<T>[] = []
    let _placeholder: string | undefined
    let _value = ''
    let _prefix = ''
    let _mruIds: readonly string[] = []
    let _busy = false
    let _filterExternally = false
    let _itemNavigation = false
    let _filterMode: QuickPickFilterMode = 'fuzzy'
    let _matchOnDescription = false
    let _matchOnDetail = false
    let _presentation: QuickPickPresentation = 'default'
    let _width: number | undefined
    let _preserveDescription = false
    let _valueSelection: [number, number] | undefined
    let _activeItems: readonly T[] = []
    let _title: string | undefined
    let _buttons: readonly IQuickInputButton[] = []
    let _okLabel: string | undefined
    let _keepOpenOnAccept = false
    let _autoFocusFirstItem = true
    let _canSelectMany = false
    let _selectedItems: readonly T[] = []
    let _keyMods: IKeyMods = { ctrl: false, alt: false }
    let _visible = false

    const pushState = (): void => {
      if (!_visible) return
      this._setState({
        type: 'pick',
        items: _items,
        value: _value,
        prefix: _prefix,
        mruIds: _mruIds,
        placeholder: _placeholder,
        busy: _busy,
        filterExternally: _filterExternally,
        itemNavigation: _itemNavigation,
        filterMode: _filterMode,
        matchOnDescription: _matchOnDescription,
        matchOnDetail: _matchOnDetail,
        presentation: _presentation,
        width: _width,
        preserveDescription: _preserveDescription,
        valueSelection: _valueSelection,
        activeItems: _activeItems,
        title: _title,
        buttons: _buttons,
        okLabel: _okLabel,
        keepOpenOnAccept: _keepOpenOnAccept,
        autoFocusFirstItem: _autoFocusFirstItem,
        canSelectMany: _canSelectMany,
        selectedItems: _selectedItems,
        onSelectionChange: (items) => onDidChangeSelection.fire(items as T[]),
        onAccept: (selected, mods) => {
          if (mods) _keyMods = mods
          onDidAccept.fire(selected as T[])
        },
        onValueChange: (value) => {
          _value = value
          // A user edit consumes any host-pushed valueSelection (e.g. the '#'
          // prefill's select-all): without this, the next pushState (busy/items)
          // would keep broadcasting the stale selection and the panel would
          // re-apply it over the just-typed text. Providers that autocomplete
          // on each keystroke (file dialog) re-set their selection right after,
          // synchronously, so this never clobbers a fresh one.
          _valueSelection = undefined
          onDidChangeValue.fire(value)
        },
        onActiveChange: (item) => onDidChangeActive.fire(item as T | undefined),
        onTriggerButton: (button) => onDidTriggerButton.fire(button),
        onTriggerItemButton: (item, button, mods) =>
          onDidTriggerItemButton.fire({ item: item as T, button, keyMods: mods }),
        onOk: (mods) => onDidTriggerOk.fire(mods),
        onHide: () => onDidHide.fire(),
      })
    }

    const qp: IQuickPick<T> = {
      get placeholder() {
        return _placeholder
      },
      set placeholder(v) {
        _placeholder = v
        pushState()
      },
      get items() {
        return _items
      },
      set items(v) {
        _items = v
        pushState()
      },
      get value() {
        return _value
      },
      set value(v) {
        _value = v
        pushState()
      },
      get prefix() {
        return _prefix
      },
      set prefix(v) {
        _prefix = v
        pushState()
      },
      get mruIds() {
        return _mruIds
      },
      set mruIds(v) {
        _mruIds = v
        pushState()
      },
      get filterExternally() {
        return _filterExternally
      },
      set filterExternally(v) {
        _filterExternally = v
        pushState()
      },
      get itemNavigation() {
        return _itemNavigation
      },
      set itemNavigation(v) {
        _itemNavigation = v ?? false
        pushState()
      },
      get filterMode() {
        return _filterMode
      },
      set filterMode(v) {
        _filterMode = v
        pushState()
      },
      get matchOnDescription() {
        return _matchOnDescription
      },
      set matchOnDescription(v) {
        _matchOnDescription = v
        pushState()
      },
      get matchOnDetail() {
        return _matchOnDetail
      },
      set matchOnDetail(v) {
        _matchOnDetail = v
        pushState()
      },
      get presentation() {
        return _presentation
      },
      set presentation(v) {
        _presentation = v
        pushState()
      },
      get width() {
        return _width
      },
      set width(v) {
        _width = v
        pushState()
      },
      get preserveDescription() {
        return _preserveDescription
      },
      set preserveDescription(v) {
        _preserveDescription = v
        pushState()
      },
      get busy() {
        return _busy
      },
      set busy(v) {
        _busy = v
        pushState()
      },
      get valueSelection() {
        return _valueSelection
      },
      set valueSelection(v) {
        _valueSelection = v
        pushState()
      },
      get activeItems() {
        return _activeItems
      },
      set activeItems(v) {
        _activeItems = v
        pushState()
      },
      get title() {
        return _title
      },
      set title(v) {
        _title = v
        pushState()
      },
      get buttons() {
        return _buttons
      },
      set buttons(v) {
        _buttons = v
        pushState()
      },
      get okLabel() {
        return _okLabel
      },
      set okLabel(v) {
        _okLabel = v
        pushState()
      },
      get keepOpenOnAccept() {
        return _keepOpenOnAccept
      },
      set keepOpenOnAccept(v) {
        _keepOpenOnAccept = v
        pushState()
      },
      get autoFocusFirstItem() {
        return _autoFocusFirstItem
      },
      set autoFocusFirstItem(v) {
        _autoFocusFirstItem = v ?? true
        pushState()
      },
      get canSelectMany() {
        return _canSelectMany
      },
      set canSelectMany(v) {
        _canSelectMany = v
        pushState()
      },
      get selectedItems() {
        return _selectedItems
      },
      set selectedItems(v) {
        _selectedItems = v
        pushState()
      },
      get keyMods() {
        return _keyMods
      },
      onDidAccept: onDidAccept.event,
      onDidHide: onDidHide.event,
      onDidChangeValue: onDidChangeValue.event,
      onDidChangeActive: onDidChangeActive.event,
      onDidTriggerButton: onDidTriggerButton.event,
      onDidTriggerItemButton: onDidTriggerItemButton.event,
      onDidTriggerOk: onDidTriggerOk.event,
      onDidChangeSelection: onDidChangeSelection.event,
      show: () => {
        _visible = true
        this._claim(qp, () => onDidHide.fire())
        pushState()
      },
      hide: () => {
        _visible = false
        this.hide()
      },
      dispose: () => {
        onDidAccept.dispose()
        onDidHide.dispose()
        onDidChangeValue.dispose()
        onDidChangeActive.dispose()
        onDidTriggerButton.dispose()
        onDidTriggerItemButton.dispose()
        onDidTriggerOk.dispose()
        onDidChangeSelection.dispose()
      },
    }
    return qp
  }

  async pick<T extends IQuickPickItem>(
    items: readonly QuickPickInput<T>[],
    options?: IPickOptions,
  ): Promise<T | undefined> {
    const ownerDocument = currentWorkbenchDocumentOrUndefined()
    const id = options?.id
    let mruIds: string[] = []
    if (id) {
      mruIds = (await this._storage.get<string[]>(`quickinput.mru.${id}`)) ?? []
    }

    return new Promise((resolve) => {
      const owner = {}
      this._claim(owner, () => resolve(undefined))
      this._setState(
        {
          type: 'pick',
          items,
          mruIds,
          placeholder: options?.placeholder,
          activeItems: options?.activeItemId
            ? items.filter((it): it is T => !('type' in it) && it.id === options.activeItemId)
            : undefined,
          prefix: options?.prefix,
          matchOnDescription: options?.matchOnDescription,
          matchOnDetail: options?.matchOnDetail,
          filterMode: options?.filterMode,
          presentation: options?.presentation,
          itemNavigation: options?.itemNavigation ?? false,
          quickNavigate: options?.quickNavigate,
          busy: options?.busy,
          onItemRemove: options?.onItemRemove,
          onTriggerItemButton: options?.onDidTriggerItemButton
            ? (item, button, mods) =>
                options.onDidTriggerItemButton?.({ item, button, keyMods: mods })
            : undefined,
          buttons: options?.buttons,
          onTriggerButton: options?.onDidTriggerButton
            ? (button) => {
                this._release(owner)
                this._setState(null)
                resolve(undefined)
                options.onDidTriggerButton?.(button)
              }
            : undefined,
          onAccept: (selected, mods) => {
            this._release(owner)
            this._setState(null)
            if (options?.keyMods && mods) {
              options.keyMods.ctrl = mods.ctrl
              options.keyMods.alt = mods.alt
            }
            const item = selected[0] as T | undefined
            if (id && item?.id) {
              const newMru = [item.id, ...mruIds.filter((x) => x !== item.id)].slice(0, 20)
              void this._storage.set(`quickinput.mru.${id}`, newMru)
            }
            resolve(item)
          },
        },
        ownerDocument,
      )
    })
  }

  async input(options?: IInputOptions): Promise<string | undefined> {
    const ownerDocument = currentWorkbenchDocumentOrUndefined()
    const id = options?.id
    let storedValue: string | undefined
    if (id) {
      storedValue = await this._storage.get<string>(`quickinput.lastValue.${id}`)
    }

    return new Promise((resolve) => {
      const owner = {}
      this._claim(owner, () => resolve(undefined))
      this._setState(
        {
          type: 'input',
          placeholder: options?.placeholder,
          inputPrompt: options?.prompt,
          inputValue: options?.value ?? storedValue ?? '',
          validateInput: options?.validateInput,
          onInput: (value) => {
            this._release(owner)
            this._setState(null)
            if (id) void this._storage.set(`quickinput.lastValue.${id}`, value)
            resolve(value)
          },
        },
        ownerDocument,
      )
    })
  }
}

registerSingleton(IQuickInputService, QuickInputService, InstantiationType.Delayed)
