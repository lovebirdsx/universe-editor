/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  AcpChatViewStateCache — in-memory store for the ACP ChatScroll view state
 *  (scroll position, bottom-stick flag, focused timeline item), keyed by session
 *  id. Mirrors EditorViewStateCache but scoped per session so switching editor
 *  tabs or sessions and coming back restores the scroll + selection instead of
 *  resetting to the bottom.
 *
 *  Also remembers which *surface* inside the chat last held keyboard focus
 *  (prompt input vs. timeline) — separately from the scroll view state, which
 *  persist() replaces wholesale on every scroll: an editor-tab round trip
 *  remounts the chat, and the focus restore needs the value the moment the new
 *  instance renders, before the outgoing instance's unmount flush runs.
 *--------------------------------------------------------------------------------------------*/

import { MermaidViewStateRegistry, type MermaidViewStateStore } from './acpMermaidViewState.js'

export type CollapseMode = 'default' | 'collapsed' | 'expanded' | 'hideThinking' | 'onlyMessage'

export interface AcpChatCollapseState {
  /** Baseline driven by the display-mode dropdown and Ctrl+Alt+F. */
  mode: CollapseMode
  /** Per-item explicit overrides (Alt+F / chevron click); serialized Map. */
  overrides: ReadonlyArray<readonly [string, boolean]>
  /**
   * The single sub-agent card left open (see `CollapseState.openSubagent` in
   * workbench/agents/timelineCollapse.ts). `null` — nothing open — is both the
   * initial state of every session and the state a session falls back to when
   * its open card is folded again.
   */
  openSubagent: string | null
}

/**
 * Logical scroll anchor: the slot at the top of the viewport plus the pixel
 * offset into it. Survives a coordinate-system change (estimated → measured
 * heights) that a raw `scrollTop` cannot — on restore we resolve the slot's
 * current offset and re-add `offset`, landing on the same message rather than
 * the same pixel.
 */
export interface AcpChatAnchor {
  key: string
  offset: number
  /**
   * Durable wire id (`AcpMessage.messageId`) when the anchor is a user message.
   * Message slot keys are per-AcpSession counters (`m:12`) that restart on the
   * replay of a resumed session, so they can point at a different row after a
   * close → resume; the wire id is the agent-side identity and survives.
   */
  wireId?: string
  /** Display index at capture time — the last-resort fallback when neither the slot key nor the wire id resolves. */
  index?: number
}

/**
 * Per-slot measured row heights (keyed by slotKey, the virtualizer's item key),
 * captured before unmount and fed back as `initialMeasurementsCache` so the
 * remounted virtualizer reconstructs the exact same total size / row offsets
 * instead of falling back to coarse estimates. This is what stops the scrollbar
 * from jumping and the "scrolled to bottom → switch away → switch back lands in
 * the middle" regression for already-visited sessions.
 */
export interface AcpChatMeasurement {
  key: string
  size: number
}

export interface AcpChatViewState {
  scrollTop: number
  stuck: boolean
  focusedKey: string | null
  collapse?: AcpChatCollapseState
  anchor?: AcpChatAnchor
  measurements?: ReadonlyArray<AcpChatMeasurement>
  /**
   * Keys whose *inner* content the user expanded — a long user message past its
   * max-height clamp, an execute tool call's terminal output. Distinct from
   * `collapse.overrides` (the outer per-slot fold); persisted so the expansion
   * survives an unmount → remount cycle instead of snapping back to the clamp.
   */
  contentExpandedKeys?: readonly string[]
}

/**
 * The compact slice of `AcpChatViewState` worth persisting across a close /
 * restart. Measurements, collapse overrides and inner-expansion state stay
 * in-memory: they are large and cheap to regenerate, while a wrong position is
 * what the user actually notices.
 */
export interface AcpChatScrollSnapshot {
  readonly scrollTop: number
  readonly stuck: boolean
  readonly anchor?: AcpChatAnchor
}

/**
 * Backing store for the durable half of the cache. Implemented by
 * `AcpChatScrollStateService` (WORKSPACE-scoped persisted state); kept as a
 * structural interface here so the cache stays free of DI and the service
 * import direction never cycles.
 */
export interface AcpChatScrollPersister {
  initialize(): Promise<void>
  get(sessionId: string): AcpChatScrollSnapshot | undefined
  save(sessionId: string, snapshot: AcpChatScrollSnapshot): void
}

/**
 * Sessions whose scroll state is kept. A state carries the virtualizer's per-slot
 * measurement array, which grows with the timeline, so an entry is not free even though
 * the value looks like UI trivia.
 */
const MAX_VIEW_STATES = 16

/**
 * Which surface inside the chat holds keyboard focus. `'prompt'` is the session
 * input; everything else inside the chat (message cards, the scroll container
 * Alt+J/K navigate, card buttons) counts as `'timeline'` — the surface a
 * focus restore falls back to when the input isn't where the user left off.
 */
export type AcpFocusSurface = 'prompt' | 'timeline'

/** Insert into a bounded LRU map, refreshing the entry's recency on every write. */
function lruSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_VIEW_STATES) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

class AcpChatViewStateCacheImpl {
  private readonly _map = new Map<string, AcpChatViewState>()
  private readonly _focusSurfaces = new Map<string, AcpFocusSurface>()
  private readonly _mermaidViews = new MermaidViewStateRegistry()
  private _persister: AcpChatScrollPersister | undefined
  /** Resolves once the attached persister's first load lands (or immediately when none is attached). */
  private _hydration: Promise<void> = Promise.resolve()

  /**
   * Wire the durable store. Called by `AcpChatScrollStateService` from its
   * constructor — the cache itself is a module singleton so the service can
   * attach without either side importing the other at runtime.
   */
  attachPersister(persister: AcpChatScrollPersister): void {
    this._persister = persister
    // Kick hydration here so a resumed session can await it via whenHydrated();
    // a failed load must not leave the promise pending forever.
    this._hydration = persister.initialize().catch(() => undefined)
  }

  detachPersister(persister?: AcpChatScrollPersister): void {
    if (persister !== undefined && this._persister !== persister) return
    this._persister = undefined
    this._hydration = Promise.resolve()
  }

  /**
   * Resolves when the persisted store has hydrated. `_resumeSessionInner` awaits
   * this alongside history hydration so the ChatScroll's first render reads a
   * complete `saved` — mounting earlier would seed the virtualizer from a miss
   * and the later restore effect would never re-read.
   */
  whenHydrated(): Promise<void> {
    return this._hydration
  }

  save(sessionId: string, state: AcpChatViewState): void {
    lruSet(this._map, sessionId, state)
    const snapshot: AcpChatScrollSnapshot = state.anchor
      ? { scrollTop: state.scrollTop, stuck: state.stuck, anchor: state.anchor }
      : { scrollTop: state.scrollTop, stuck: state.stuck }
    this._persister?.save(sessionId, snapshot)
  }

  load(sessionId: string): AcpChatViewState | undefined {
    const inMemory = this._map.get(sessionId)
    if (inMemory) return inMemory
    // Fallback to the durable snapshot (a session whose live entry was dropped
    // by closeSession or an editor restart). `focusedKey` is not persisted — the
    // restore falls back to no selection, same as a first visit.
    const persisted = this._persister?.get(sessionId)
    if (!persisted) return undefined
    return {
      scrollTop: persisted.scrollTop,
      stuck: persisted.stuck,
      focusedKey: null,
      ...(persisted.anchor ? { anchor: persisted.anchor } : {}),
    }
  }

  loadFocusSurface(sessionId: string): AcpFocusSurface | undefined {
    return this._focusSurfaces.get(sessionId)
  }

  setFocusSurface(sessionId: string, surface: AcpFocusSurface): void {
    // Written even when the surface is unchanged: every focus event inside a
    // chat is a use of that session, so it must refresh the LRU (a session whose
    // surface stays 'timeline' would otherwise be the first one evicted).
    lruSet(this._focusSurfaces, sessionId, surface)
  }

  /**
   * Mermaid state is kept per editor presentation as well as session: the same
   * session can be open in two split groups with different viewport sizes, and
   * reopening an expanded modal in the other view would be wrong. The handle
   * stops writing once the session closes or its entry is evicted.
   */
  mermaidViewState(sessionId: string, presentationKey: string): MermaidViewStateStore {
    return this._mermaidViews.getStore(sessionId, presentationKey)
  }

  clear(sessionId: string): void {
    this._map.delete(sessionId)
    this._focusSurfaces.delete(sessionId)
    this._mermaidViews.clearSession(sessionId)
  }

  _resetForTests(): void {
    this._map.clear()
    this._focusSurfaces.clear()
    this._mermaidViews._resetForTests()
    this._persister = undefined
    this._hydration = Promise.resolve()
  }
}

export const AcpChatViewStateCache = new AcpChatViewStateCacheImpl()
