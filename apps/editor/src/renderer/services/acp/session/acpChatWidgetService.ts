/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpChatWidgetService — renderer-side registry of mounted ACP ChatBody widgets.
 *  Each ChatBody registers its DOM container plus `moveTimeline` / `focusInput`
 *  callbacks; the service listens for focusin/focusout on those containers and
 *  exposes `lastFocusedWidget` so commands can target one specific instance
 *  instead of broadcasting to every mounted chat.
 *
 *  Owns the root `acpChatFocused` contextKey: true iff any registered widget
 *  currently contains DOM focus. Action `when` clauses gate on this so Alt+J
 *  doesn't fire from the Explorer.
 *
 *  Also routes *which surface* a focus request lands on: `focusSession` restores
 *  the surface the user last used (timeline card vs. prompt input, remembered in
 *  AcpChatViewStateCache), while `focusSessionInput` always targets the input.
 *
 *  Also owns the `acpPromptPopupVisible` contextKey: true iff the *focused*
 *  widget has its slash/mention popover open. Per-widget popover state is pushed
 *  via `setPopoverOpen` and aggregated against focus the same way as
 *  `acpChatFocused`. The SelectNext/Prev/Accept/Hide suggestion commands gate
 *  their keybindings on it (mirroring VSCode's `suggestWidgetVisible`).
 *
 *  And `acpChatFindVisible`: true iff the *focused* widget's in-session find
 *  widget is open. Pushed via `setFindVisible`, aggregated like the popover key;
 *  the FindNext/FindPrevious/FindClose commands (F3 / Shift+F3 / Escape) gate on
 *  it (mirroring VSCode's `findWidgetVisible`).
 *
 *  And `acpChatTurnRunning`: true iff the *focused* widget's session is running
 *  a turn. Pushed via `setTurnRunning`, aggregated the same way; the
 *  CancelAgentTurn Shift+Escape binding gates on it so Shift+Esc stops the
 *  turn only while focus sits inside the chat of the running session.
 *
 *  And the `acpChatContext*` group: what a timeline context menu was raised on —
 *  the fragment under the cursor (`setContextTarget`) and the card it sits in
 *  (`setSlotTarget`). Pushed by the host just before the menu opens and cleared
 *  on close; the menu items' `when` clauses read them.
 *
 *  And `acpChatSessionAutomation`: true at context-menu time when the menu's
 *  session was started by an agent trigger. Set alongside the other menu keys;
 *  gates the "View Report" row.
 *--------------------------------------------------------------------------------------------*/

import {
  createDecorator,
  Disposable,
  DisposableStore,
  IContextKeyService,
  IEditorGroupsService,
  toDisposable,
  type IContextKey,
  type IDisposable,
} from '@universe-editor/platform'
import { isElementLike } from '@universe-editor/workbench-ui'
import type { AcpChatSlot } from '../chatContextTarget.js'
import {
  currentWorkbenchDocumentOrUndefined,
  isElementFocusedInActiveDocument,
  onDidChangeActiveWorkbenchDocument,
} from '../../windows/workbenchDocuments.js'
import { AcpChatViewStateCache, type AcpFocusSurface } from './acpChatViewStateCache.js'

export type AcpTimelineMoveDirection = 'next' | 'prev' | 'first' | 'last'

export type AcpTimelineLevelDirection = 'in' | 'out'

export type AcpSubagentMoveDirection = 'next' | 'prev'

export type AcpTimelineScrollTarget = 'top' | 'bottom' | 'pageUp' | 'pageDown' | 'up' | 'down'

export interface AcpFocusTimelineOptions {
  /** When the timeline is pinned to the bottom, land the newest row's top just
   *  below the sticky header instead of leaving the viewport where it is —
   *  Ctrl+Alt+I from the prompt input should read the last reply from its first
   *  line, not require a few pages of scrolling up. */
  revealLastItem?: boolean
}

export interface AcpChatWidget {
  readonly sessionId?: string
  readonly container: HTMLElement
  moveTimeline(direction: AcpTimelineMoveDirection): void
  /** One nesting level step (Alt+L / Alt+H), the tree's Right/Left arrow: a
   *  folded card unfolds in place first, and only then does 'in' step into the
   *  first child; 'out' folds the card in place first, and only then steps back
   *  to its parent card. */
  moveTimelineLevel(direction: AcpTimelineLevelDirection): void
  /** Move to the next/previous top-level sub-agent card. Focuses the card
   *  header and reveals it; the target's collapse state is left untouched. */
  moveSubagent(direction: AcpSubagentMoveDirection): void
  scrollTimeline(target: AcpTimelineScrollTarget): void
  /** Move keyboard focus into the prompt input. Returns whether focus landed. */
  focusInput(): boolean
  /** Move keyboard focus onto the timeline scroll container — the surface
   *  Alt+J/K navigate, where a message card selection lives. Returns whether
   *  focus landed. */
  focusTimeline(options?: AcpFocusTimelineOptions): boolean
  /**
   * Open the config bar entry at `index` (0-based, in bar order) and move the
   * cursor inside it. An entry the bar could not fit expands inside the "…"
   * panel instead of its inline popover. Returns whether an entry exists at that
   * index — the caller reports the miss, so a silent no-op never masquerades as
   * a broken binding.
   */
  activateConfigEntry(index: number): boolean
  /** Which surface inside this chat last held keyboard focus. */
  getFocusSurface(): AcpFocusSurface
  /** Reveal the latest ExitPlanMode plan card (a `switch_mode` tool call). */
  jumpToPlan(): void
  /** Toggle the collapsed state of the currently focused timeline item. */
  toggleCollapse(): void
  /** Deterministic collapse write for the *card* a context-menu command named —
   *  the menu rows read "Collapse Card" / "Expand Card", so the command must set
   *  the stated end state rather than flip whatever is current. Takes a map so
   *  "Collapse Card and Children" folds a whole sub-agent subtree in one state
   *  update (one render, one persist). */
  setSlotCollapsed(overrides: ReadonlyMap<string, boolean>): void
  /** Collapse state of a (possibly composite) card key, read from the same store
   *  {@link setSlotCollapsed} writes — so a command never acts on a snapshot
   *  taken when the menu opened. */
  isSlotCollapsed(key: string): boolean
  /** Expand a folded card just long enough to capture it, returning a callback
   *  that restores the exact override (an absent override deletes rather than
   *  pinning `true`, so a mode-default fold keeps following the mode). */
  expandSlotTemporarily(key: string): () => void
  /** Cycle the whole timeline: by-kind default → all collapsed → all expanded. */
  cycleCollapseMode(): void
  /** Plain text of the currently focused timeline message; undefined when none. */
  getFocusedText(): string | undefined
  /** Move selection to the next item in the open slash/mention popover. */
  popoverSelectNext(): void
  /** Move selection to the previous item in the open slash/mention popover. */
  popoverSelectPrev(): void
  /** Accept the highlighted slash/mention popover item. */
  popoverAccept(): void
  /** Dismiss the open slash/mention popover. */
  popoverHide(): void
  /**
   * Undo/redo the last attached prompt images. Return whether an entry was
   * consumed; the prompt input gates its history on the text model's version, so
   * false also means "let Monaco's own undo handle the key".
   */
  undoPromptImage(): boolean
  redoPromptImage(): boolean
  /** Open the in-session find widget (focuses its input). */
  openFind(): void
  /** Close the in-session find widget and clear highlights. */
  closeFind(): void
  /** Move to the next find match. */
  findNext(): void
  /** Move to the previous find match. */
  findPrev(): void
  /** Enter single-card Vim mode (`n` Normal / `s` Flash jump / `v` / `V` Visual) on the focused card. */
  enterCardVim(mode: 'normal' | 'jump' | 'visual' | 'visual-line'): boolean
  /** Exit single-card Vim mode back to the chat timeline list surface. */
  exitCardVim(): void
  /** Whether single-card Vim mode is currently active in this chat widget. */
  isCardVimActive(): boolean
  /** Active Visual selection text inside single-card Vim mode (empty when none). */
  getCardVimSelectedText(): string
}

export interface IAcpChatWidgetService {
  readonly _serviceBrand: undefined
  readonly lastFocusedWidget: AcpChatWidget | undefined
  register(widget: AcpChatWidget): IDisposable
  /**
   * Focus the chat's *remembered* surface — the timeline (message card) when that
   * is where the user left off, the prompt input otherwise. This is what the
   * editor-group focus pass (`EditorInput.focus()`) wants: re-activating a
   * session tab must not yank the user out of the card they were reading.
   * Returns false when no widget is mounted yet; the mounting ChatBody restores
   * the surface itself in that case.
   */
  focusSession(sessionId: string): boolean
  /**
   * Focus the prompt input explicitly (Alt+T / deep link / reveal-from-list).
   * Unlike {@link focusSession} the caller's intent wins over the remembered
   * surface — so the intent is recorded too, or a ChatBody mounting in the same
   * tick would restore the timeline over it.
   */
  focusSessionInput(sessionId: string): boolean
  /** The registered widget for a session id, or undefined if none is mounted.
   *  Used to route session-scoped commands (timeline nav / find / copy) to the
   *  widget behind the active session editor even when DOM focus never landed
   *  inside it (e.g. a read-only foreign session). When the same session is
   *  mounted in several groups (split), the copy in the active group wins. */
  widgetForSession(sessionId: string): AcpChatWidget | undefined
  /** Push a widget's popover open/closed state; the service flips
   *  `acpPromptPopupVisible` on iff the *focused* widget's popover is open. */
  setPopoverOpen(widget: AcpChatWidget, open: boolean): void
  /** Push a widget's find open/closed state; the service flips
   *  `acpChatFindVisible` on iff the *focused* widget's find widget is open. */
  setFindVisible(widget: AcpChatWidget, open: boolean): void
  /** Push a widget's turn-running state; the service flips
   *  `acpChatTurnRunning` on iff the *focused* widget's session is running. */
  setTurnRunning(widget: AcpChatWidget, running: boolean): void
  /** Push a widget's image undo/redo availability; the service flips
   *  `acpPromptImageUndoAvailable` / `acpPromptImageRedoAvailable` on iff the
   *  *focused* widget can consume the key. */
  setImageUndoState(widget: AcpChatWidget, state: { canUndo: boolean; canRedo: boolean }): void
  /** Set `acpChatHasSelection` — true when text is selected at context-menu time. */
  setHasSelection(hasSelection: boolean): void
  /** Set `acpChatReadOnly` — true at context-menu time when the session is read-only. */
  setReadOnly(readOnly: boolean): void
  /**
   * Set `acpChatForkSupported` — true at context-menu time when the menu's
   * session is writable (not a read-only foreign preview) and its agent
   * advertises fork support. Gates the "New Side Task" menu item.
   */
  setForkSupported(forkSupported: boolean): void
  /**
   * Set `acpChatRewindSupported` — the rewind counterpart of
   * {@link setForkSupported}. Gates the "Rewind to Here" menu item.
   */
  setRewindSupported(rewindSupported: boolean): void
  /**
   * Set `acpChatSessionAutomation` — true at context-menu time when the menu's
   * session was started by an agent trigger. Gates the "View Report" item.
   */
  setSessionAutomation(automation: boolean): void
  /**
   * Set the `acpChatContextCard*` group in one call — the shape of the card the
   * timeline menu was raised on (the *slot*), which is orthogonal to
   * {@link setContextTarget}'s fragment: right-clicking a selection inside a
   * sub-agent card sets both. One setter for the whole group is what keeps the
   * two hosts (ChatBody, the sticky user-message bar) from writing divergent
   * shapes. `undefined` = the click was not on a card.
   */
  setSlotTarget(slot: AcpChatSlot | undefined): void
  /**
   * Set the `acpChatContextImage` / `acpChatContextPath` / `acpChatContextChipText`
   * group in one call — the timeline context menu resolves exactly one target
   * kind, so the keys always flip as a set and never show two items at once.
   */
  setContextTarget(kind: 'image' | 'path' | 'text' | undefined): void
  /**
   * Set the `acpPromptContextImage` / `acpPromptContextRef` /
   * `acpPromptContextChipText` group in one call — same one-of-N semantics as
   * {@link setContextTarget}, for the prompt input's attachment chips.
   */
  setPromptContextTarget(kind: 'image' | 'ref' | 'text' | undefined): void
}

export const IAcpChatWidgetService = createDecorator<IAcpChatWidgetService>('acpChatWidgetService')

function isChatWidgetVisible(widget: AcpChatWidget): boolean {
  const slot = widget.container.closest('[data-editor-slot]')
  if (slot === null) return true
  return slot.getAttribute('data-slot-visible') !== 'false' && !slot.hasAttribute('hidden')
}

interface Entry {
  widget: AcpChatWidget
  focused: boolean
  popoverOpen: boolean
  findVisible: boolean
  turnRunning: boolean
  imageUndo: boolean
  imageRedo: boolean
  onFocusIn: (e: FocusEvent) => void
  onFocusOut: (e: FocusEvent) => void
}

export class AcpChatWidgetService extends Disposable implements IAcpChatWidgetService {
  declare readonly _serviceBrand: undefined

  private readonly _entries = new Map<AcpChatWidget, Entry>()
  private _lastFocusedWidget: AcpChatWidget | undefined
  private readonly _key: IContextKey<boolean>
  private readonly _popupKey: IContextKey<boolean>
  private readonly _findKey: IContextKey<boolean>
  private readonly _runningKey: IContextKey<boolean>
  private readonly _imageUndoKey: IContextKey<boolean>
  private readonly _imageRedoKey: IContextKey<boolean>
  private readonly _selectionKey: IContextKey<boolean>
  private readonly _readOnlyKey: IContextKey<boolean>
  private readonly _forkSupportedKey: IContextKey<boolean>
  private readonly _rewindSupportedKey: IContextKey<boolean>
  private readonly _sessionAutomationKey: IContextKey<boolean>
  private readonly _contextImageKey: IContextKey<boolean>
  private readonly _contextPathKey: IContextKey<boolean>
  private readonly _contextChipTextKey: IContextKey<boolean>
  private readonly _slotCardKey: IContextKey<boolean>
  private readonly _slotMessageKey: IContextKey<boolean>
  private readonly _slotCollapsedKey: IContextKey<boolean>
  private readonly _slotUserMessageKey: IContextKey<boolean>
  private readonly _slotCompactionKey: IContextKey<boolean>
  private readonly _slotSubAgentKey: IContextKey<boolean>
  private readonly _slotNestedKey: IContextKey<boolean>
  private readonly _slotCreatedPreviewKey: IContextKey<boolean>
  private readonly _slotCreatedFileKey: IContextKey<boolean>
  private readonly _promptContextImageKey: IContextKey<boolean>
  private readonly _promptContextRefKey: IContextKey<boolean>
  private readonly _promptContextChipTextKey: IContextKey<boolean>

  // Roots every registration's cleanup under this (singleton-rooted) service so
  // the leak detector doesn't report a still-mounted ChatBody's registration
  // when `beforeunload` fires before React flushes the useEffect cleanup.
  private readonly _registrations = this._register(new DisposableStore())

  constructor(
    @IContextKeyService contextKeyService: IContextKeyService,
    @IEditorGroupsService private readonly _editorGroups: IEditorGroupsService,
  ) {
    super()
    this._key = contextKeyService.createKey<boolean>('acpChatFocused', false)
    this._popupKey = contextKeyService.createKey<boolean>('acpPromptPopupVisible', false)
    this._findKey = contextKeyService.createKey<boolean>('acpChatFindVisible', false)
    this._runningKey = contextKeyService.createKey<boolean>('acpChatTurnRunning', false)
    this._imageUndoKey = contextKeyService.createKey<boolean>('acpPromptImageUndoAvailable', false)
    this._imageRedoKey = contextKeyService.createKey<boolean>('acpPromptImageRedoAvailable', false)
    this._selectionKey = contextKeyService.createKey<boolean>('acpChatHasSelection', false)
    this._readOnlyKey = contextKeyService.createKey<boolean>('acpChatReadOnly', false)
    this._forkSupportedKey = contextKeyService.createKey<boolean>('acpChatForkSupported', false)
    this._rewindSupportedKey = contextKeyService.createKey<boolean>('acpChatRewindSupported', false)
    this._sessionAutomationKey = contextKeyService.createKey<boolean>(
      'acpChatSessionAutomation',
      false,
    )
    this._contextImageKey = contextKeyService.createKey<boolean>('acpChatContextImage', false)
    this._contextPathKey = contextKeyService.createKey<boolean>('acpChatContextPath', false)
    this._contextChipTextKey = contextKeyService.createKey<boolean>('acpChatContextChipText', false)
    this._slotCardKey = contextKeyService.createKey<boolean>('acpChatContextCard', false)
    this._slotMessageKey = contextKeyService.createKey<boolean>('acpChatContextMessage', false)
    this._slotCollapsedKey = contextKeyService.createKey<boolean>(
      'acpChatContextCardCollapsed',
      false,
    )
    this._slotUserMessageKey = contextKeyService.createKey<boolean>(
      'acpChatContextUserMessage',
      false,
    )
    this._slotCompactionKey = contextKeyService.createKey<boolean>(
      'acpChatContextCompaction',
      false,
    )
    this._slotSubAgentKey = contextKeyService.createKey<boolean>('acpChatContextSubAgent', false)
    this._slotNestedKey = contextKeyService.createKey<boolean>('acpChatContextNestedCard', false)
    this._slotCreatedPreviewKey = contextKeyService.createKey<boolean>(
      'acpChatContextCreatedPreview',
      false,
    )
    this._slotCreatedFileKey = contextKeyService.createKey<boolean>(
      'acpChatContextCreatedFile',
      false,
    )
    this._promptContextImageKey = contextKeyService.createKey<boolean>(
      'acpPromptContextImage',
      false,
    )
    this._promptContextRefKey = contextKeyService.createKey<boolean>('acpPromptContextRef', false)
    this._promptContextChipTextKey = contextKeyService.createKey<boolean>(
      'acpPromptContextChipText',
      false,
    )
    // Switching OS windows never fires focusout in the old document; re-derive
    // every widget's focus (and the keys aggregated from it) from the new
    // active document's activeElement.
    this._register(onDidChangeActiveWorkbenchDocument(() => this._syncFocusFromActiveDocument()))
  }

  get lastFocusedWidget(): AcpChatWidget | undefined {
    const widget = this._lastFocusedWidget
    if (!widget) return undefined
    // Commands run in the active window must not target a chat that lives in
    // another one (background documents keep their last activeElement).
    const activeDocument = currentWorkbenchDocumentOrUndefined()
    if (activeDocument !== undefined && widget.container.ownerDocument !== activeDocument) {
      return undefined
    }
    return widget
  }

  register(widget: AcpChatWidget): IDisposable {
    if (this._entries.has(widget)) {
      throw new Error('AcpChatWidget already registered')
    }
    const onFocusIn = (_e: FocusEvent): void => {
      // Programmatic focus in a background window still fires focusin; only the
      // active document may claim the keybinding-visible focus state.
      if (!isElementFocusedInActiveDocument(widget.container)) return
      this._setFocused(widget, true)
    }
    const onFocusOut = (e: FocusEvent): void => {
      // Descendant→descendant focus shift within the same container: keep
      // focused=true. Only flip to false when focus exits the container.
      const next = e.relatedTarget
      if (isElementLike(next) && widget.container.contains(next)) return
      this._setFocused(widget, false)
    }
    const entry: Entry = {
      widget,
      focused: false,
      popoverOpen: false,
      findVisible: false,
      turnRunning: false,
      imageUndo: false,
      imageRedo: false,
      onFocusIn,
      onFocusOut,
    }
    widget.container.addEventListener('focusin', onFocusIn)
    widget.container.addEventListener('focusout', onFocusOut)
    this._entries.set(widget, entry)
    // If the container already contains the active element in the active
    // document (e.g. registered mid-stream after PromptInput auto-focused), seed
    // the focused state. A background window's stale activeElement must not.
    if (isElementFocusedInActiveDocument(widget.container)) {
      this._setFocused(widget, true)
    }
    const sub = toDisposable(() => {
      this._registrations.deleteAndLeak(sub)
      this._unregister(widget)
    })
    return this._registrations.add(sub)
  }

  focusSession(sessionId: string): boolean {
    const target = this.widgetForSession(sessionId)
    // No widget: the chat is still mounting (or is parked on a resumer). Don't
    // claim the focus — report failure so `focusEditorInput` falls back to the
    // group body, exactly as before this surface routing existed.
    if (!target) return false
    if (target.getFocusSurface() === 'timeline') return target.focusTimeline()
    // Read-only chats have no prompt input, and a hidden/detached input can
    // refuse focus; fall back to the timeline instead of dropping focus on the
    // group body now that the widget no longer remounts on every tab switch.
    return target.focusInput() || target.focusTimeline()
  }

  focusSessionInput(sessionId: string): boolean {
    // Explicit input focus is authoritative: record it before routing so a
    // ChatBody mounting in this same tick reads 'prompt' and leaves the input
    // focused instead of restoring the remembered timeline surface over it.
    AcpChatViewStateCache.setFocusSurface(sessionId, 'prompt')
    const target = this.widgetForSession(sessionId)
    if (!target) return false
    return target.focusInput()
  }

  widgetForSession(sessionId: string): AcpChatWidget | undefined {
    const matches: AcpChatWidget[] = []
    for (const entry of this._entries.values()) {
      if (entry.widget.sessionId === sessionId) matches.push(entry.widget)
    }
    if (matches.length <= 1) return matches[0]
    // Keep-alive session tabs leave their widget registered while hidden; a
    // hidden duplicate must not hijack focus/commands routed to the visible one.
    const visibleMatches = matches.filter((widget) => isChatWidgetVisible(widget))
    const candidates = visibleMatches.length > 0 ? visibleMatches : matches
    if (candidates.length <= 1) return candidates[0]
    // One session editor can be split across groups: resolve to the copy in
    // the *active* group — the fallback copy must not hijack routed commands.
    // focusSessionInput runs right after the target group was activated, so
    // activeGroup already points at the destination here.
    const activeGroupId = String(this._editorGroups.activeGroup.id)
    const inActive = candidates.find(
      (w) =>
        w.container.closest('[data-group-id]')?.getAttribute('data-group-id') === activeGroupId,
    )
    return inActive ?? candidates.at(-1)
  }

  // The popover gates its commands on the *focused* widget, so a blurred input
  // that still has its popover open (state survives blur) does not steal the
  // keys — only when it regains focus does `acpPromptPopupVisible` flip back on.
  setPopoverOpen(widget: AcpChatWidget, open: boolean): void {
    const entry = this._entries.get(widget)
    if (!entry || entry.popoverOpen === open) return
    entry.popoverOpen = open
    this._recomputePopupKey()
  }

  // Same plumbing as the popover key: gates the find navigation commands on the
  // *focused* widget's find visibility, so a blurred-but-still-open find widget
  // doesn't steal F3 from another chat.
  setFindVisible(widget: AcpChatWidget, open: boolean): void {
    const entry = this._entries.get(widget)
    if (!entry || entry.findVisible === open) return
    entry.findVisible = open
    this._recomputeFindKey()
  }

  // Same plumbing again for turn-running: gates the Esc cancel binding on the
  // *focused* widget's session, so Esc in another chat (or outside any chat)
  // never cancels a turn it isn't looking at.
  setTurnRunning(widget: AcpChatWidget, running: boolean): void {
    const entry = this._entries.get(widget)
    if (!entry || entry.turnRunning === running) return
    entry.turnRunning = running
    this._recomputeRunningKey()
  }

  setImageUndoState(widget: AcpChatWidget, state: { canUndo: boolean; canRedo: boolean }): void {
    const entry = this._entries.get(widget)
    if (!entry) return
    if (entry.imageUndo === state.canUndo && entry.imageRedo === state.canRedo) return
    entry.imageUndo = state.canUndo
    entry.imageRedo = state.canRedo
    this._recomputeImageUndoKeys()
  }

  setHasSelection(hasSelection: boolean): void {
    this._selectionKey.set(hasSelection)
  }

  setReadOnly(readOnly: boolean): void {
    this._readOnlyKey.set(readOnly)
  }

  setForkSupported(forkSupported: boolean): void {
    this._forkSupportedKey.set(forkSupported)
  }

  setRewindSupported(rewindSupported: boolean): void {
    this._rewindSupportedKey.set(rewindSupported)
  }

  setSessionAutomation(automation: boolean): void {
    this._sessionAutomationKey.set(automation)
  }

  setSlotTarget(slot: AcpChatSlot | undefined): void {
    this._slotCardKey.set(slot?.card === true)
    this._slotMessageKey.set(slot?.message === true)
    this._slotCollapsedKey.set(slot?.card === true && slot.collapsed)
    this._slotUserMessageKey.set(slot?.userMessage === true)
    this._slotCompactionKey.set(slot?.compactionAnchor !== undefined)
    this._slotSubAgentKey.set(slot?.subAgent === true)
    this._slotNestedKey.set(slot?.nested === true)
    this._slotCreatedPreviewKey.set(slot?.createdFile === 'preview')
    this._slotCreatedFileKey.set(slot?.createdFile === 'open')
  }

  setContextTarget(kind: 'image' | 'path' | 'text' | undefined): void {
    this._contextImageKey.set(kind === 'image')
    this._contextPathKey.set(kind === 'path')
    this._contextChipTextKey.set(kind === 'text')
  }

  setPromptContextTarget(kind: 'image' | 'ref' | 'text' | undefined): void {
    this._promptContextImageKey.set(kind === 'image')
    this._promptContextRefKey.set(kind === 'ref')
    this._promptContextChipTextKey.set(kind === 'text')
  }

  private _syncFocusFromActiveDocument(): void {
    let focusedWidget: AcpChatWidget | undefined
    for (const entry of this._entries.values()) {
      const focused = isElementFocusedInActiveDocument(entry.widget.container)
      entry.focused = focused
      if (focused) focusedWidget = entry.widget
    }
    // No focused widget (the new window holds focus somewhere else) keeps the
    // previous MRU; the getter filters it out when it belongs to another window.
    if (focusedWidget) this._lastFocusedWidget = focusedWidget
    this._recomputeAll()
  }

  private _unregister(widget: AcpChatWidget): void {
    const entry = this._entries.get(widget)
    if (!entry) return
    widget.container.removeEventListener('focusin', entry.onFocusIn)
    widget.container.removeEventListener('focusout', entry.onFocusOut)
    this._entries.delete(widget)
    if (this._lastFocusedWidget === widget) {
      this._lastFocusedWidget = undefined
    }
    this._recomputeAll()
  }

  private _setFocused(widget: AcpChatWidget, focused: boolean): void {
    const entry = this._entries.get(widget)
    if (!entry) return
    if (entry.focused === focused) return
    entry.focused = focused
    if (focused) {
      this._lastFocusedWidget = widget
    }
    this._recomputeAll()
  }

  private _recomputeAll(): void {
    this._recomputeKey()
    this._recomputePopupKey()
    this._recomputeFindKey()
    this._recomputeRunningKey()
    this._recomputeImageUndoKeys()
  }

  private _recomputeKey(): void {
    let any = false
    for (const entry of this._entries.values()) {
      if (entry.focused) {
        any = true
        break
      }
    }
    this._key.set(any)
  }

  private _recomputePopupKey(): void {
    let visible = false
    for (const entry of this._entries.values()) {
      if (entry.focused && entry.popoverOpen) {
        visible = true
        break
      }
    }
    this._popupKey.set(visible)
  }

  private _recomputeFindKey(): void {
    let visible = false
    for (const entry of this._entries.values()) {
      if (entry.focused && entry.findVisible) {
        visible = true
        break
      }
    }
    this._findKey.set(visible)
  }

  private _recomputeRunningKey(): void {
    let running = false
    for (const entry of this._entries.values()) {
      if (entry.focused && entry.turnRunning) {
        running = true
        break
      }
    }
    this._runningKey.set(running)
  }

  private _recomputeImageUndoKeys(): void {
    let undo = false
    let redo = false
    for (const entry of this._entries.values()) {
      if (!entry.focused) continue
      undo ||= entry.imageUndo
      redo ||= entry.imageRedo
    }
    this._imageUndoKey.set(undo)
    this._imageRedoKey.set(redo)
  }
}
