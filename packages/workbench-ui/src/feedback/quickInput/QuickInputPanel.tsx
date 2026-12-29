/*---------------------------------------------------------------------------------------------
 *  QuickInputPanel — presentational Quick Pick / Input Box body. Pure: renders a
 *  QuickPickState plus an onClose callback. Icon resolution is injected via
 *  renderIcon/renderStatusIcon so the library stays free of the host's icon sets.
 *  Filtering, navigation, virtualization and quick-navigate all live here; the
 *  host wrapper owns the service subscription, focus trap and Portal.
 *--------------------------------------------------------------------------------------------*/

import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useLayoutEffect,
  useMemo,
  useDeferredValue,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type {
  IKeyMods,
  IQuickItemHighlight,
  IQuickPickItem,
  IQuickPickItemHighlights,
  IQuickPickSeparator,
  QuickNavigateModifier,
  QuickPickFilterMode,
  QuickPickInput,
} from '@universe-editor/platform'
import { localize } from '@universe-editor/platform'
import { ctrlNavigationDirection, ctrlNavigationKey } from '../../keybinding/ctrlNavigation.js'
import { fuzzyScore, wordMatchField } from '../../text/fuzzyMatch.js'
import { isAltRemoveShortcut, isQuickNavigateRemoveShortcut } from './removeShortcut.js'
import type { QuickPickState } from './quickInputViewModel.js'
import type {
  QuickInputNavigationHandle,
  QuickInputNavigationOptions,
} from './quickInputNavigation.js'
import { QuickInputProgress } from './QuickInputProgress.js'
import styles from './QuickInput.module.css'

/** Resolve an icon id to an element. Returns null to render nothing. */
export type RenderQuickIcon = (
  iconId: string,
  size: number,
  className?: string | undefined,
) => ReactNode

export interface QuickInputPanelProps {
  state: QuickPickState
  onClose: () => void
  renderIcon?: RenderQuickIcon | undefined
  renderStatusIcon?: RenderQuickIcon | undefined
  /** Resolves a title-button icon id (right edge of the input row). */
  renderTitleButton?: RenderQuickIcon | undefined
  /**
   * 面板所在的 document（可能是辅助窗口）。quick-navigate 的按键释放与文本
   * 测量都必须跟随它，而不是主文档。
   */
  targetDocument?: Document | undefined
  /** 由宿主传入的导航模式文案与提示；传入即启用导航能力并发布 handle。 */
  navigation?: QuickInputNavigationOptions | undefined
  onNavigationHandle?: ((handle: QuickInputNavigationHandle | null) => void) | undefined
}

function wordItemMatches(
  item: IQuickPickItem,
  query: string,
  matchOnDescription: boolean,
  matchOnDetail: boolean,
): boolean {
  if (wordMatchField(item.label, query)) return true
  if (item.leadingLabel && wordMatchField(item.leadingLabel, query)) return true
  if (matchOnDescription && item.description && wordMatchField(item.description, query)) {
    return true
  }
  if (matchOnDetail && item.detail && wordMatchField(item.detail, query)) return true
  if (item.keywords?.some((k) => wordMatchField(k, query))) return true
  return false
}

/**
 * Fuzzy-match an item across its fields, returning a ranking score plus the
 * highlight ranges to render. `null` means no field matched. The label (and the
 * fixed leading column, folded into it) ranks highest; description/detail are
 * demoted so a name hit always outranks a path/detail hit. The matched ranges
 * are returned as highlights so ranking and highlighting can never disagree.
 */
function fuzzyItemMatch(
  item: IQuickPickItem,
  query: string,
  matchOnDescription: boolean,
  matchOnDetail: boolean,
): { score: number; highlights: IQuickPickItemHighlights | undefined } | null {
  const labelRes = fuzzyScore(item.label, query)
  const leadingRes = item.leadingLabel ? fuzzyScore(item.leadingLabel, query) : null
  const descRes =
    matchOnDescription && item.description ? fuzzyScore(item.description, query) : null
  const detailRes = matchOnDetail && item.detail ? fuzzyScore(item.detail, query) : null
  const keywordScore = item.keywords?.reduce<number | null>((best, k) => {
    const res = fuzzyScore(k, query)
    if (!res) return best
    return best === null || res.score > best ? res.score : best
  }, null)

  const scores: number[] = []
  if (labelRes) scores.push(labelRes.score)
  if (leadingRes) scores.push(leadingRes.score)
  if (descRes) scores.push(descRes.score - 1000)
  if (detailRes) scores.push(detailRes.score - 1000)
  if (keywordScore !== null && keywordScore !== undefined) scores.push(keywordScore - 2000)
  if (scores.length === 0) return null

  const highlights: { -readonly [K in keyof IQuickPickItemHighlights]: IQuickItemHighlight[] } = {}
  if (labelRes && labelRes.matches.length > 0) highlights.label = [...labelRes.matches]
  if (descRes && descRes.matches.length > 0) highlights.description = [...descRes.matches]

  return {
    score: Math.max(...scores),
    highlights: highlights.label || highlights.description ? highlights : undefined,
  }
}

function isSeparator(item: QuickPickInput<IQuickPickItem>): item is IQuickPickSeparator {
  return 'type' in item && item.type === 'separator'
}

/**
 * Fuzzy filter + relevance sort that respects separator grouping: each section
 * (the leading section and every separator-led one) is filtered and sorted by
 * score independently, empty sections drop out, and matched ranges are attached
 * as highlights. An empty query keeps the original order (all scores tie and the
 * sort is stable), preserving e.g. document order for the symbol picker. With
 * `keepOrder` the score/MRU sort is skipped entirely — sections stay in provider
 * order (e.g. a date-ordered commit list where recency must win over relevance).
 */
function fuzzyFilterAndSort(
  items: readonly QuickPickInput<IQuickPickItem>[],
  query: string,
  matchOnDescription: boolean,
  matchOnDetail: boolean,
  mruIds: readonly string[],
  keepOrder: boolean,
): QuickPickInput<IQuickPickItem>[] {
  const result: QuickPickInput<IQuickPickItem>[] = []
  let pendingSeparator: IQuickPickSeparator | undefined
  let section: { item: IQuickPickItem; score: number }[] = []

  const flushSection = (): void => {
    if (section.length === 0) return
    // Score-descending; ties (notably an empty query, where all score 0) fall
    // back to MRU so a "recently used" head is preserved.
    if (!keepOrder) section.sort((a, b) => b.score - a.score || compareMru(a.item, b.item, mruIds))
    if (pendingSeparator) result.push(pendingSeparator)
    for (const { item } of section) result.push(item)
    pendingSeparator = undefined
    section = []
  }

  for (const item of items) {
    if (isSeparator(item)) {
      flushSection()
      pendingSeparator = item
      continue
    }
    const match = fuzzyItemMatch(item, query, matchOnDescription, matchOnDetail)
    if (!match) continue
    const withHighlights = match.highlights ? { ...item, highlights: match.highlights } : item
    section.push({ item: withHighlights, score: match.score })
  }
  flushSection()

  return result
}

const PAGE_SIZE = 8

function selectableIndicesOf(items: readonly QuickPickInput<IQuickPickItem>[]): number[] {
  const indices: number[] = []
  for (let i = 0; i < items.length; i++) {
    if (isSelectable(items[i])) indices.push(i)
  }
  return indices
}

/**
 * Keys the panel still owns while navigation mode is active: everything with a
 * modifier (copy, remove shortcuts, Ctrl+J/K…), the list-navigation keys, and
 * Space when it toggles a multi-select row. Everything else must be swallowed —
 * `readOnly` only lands on the next render, so a printable key that slips
 * through would still be typed into the input before React commits.
 */
function isNavigationAllowedKey(
  e: Pick<KeyboardEvent<HTMLInputElement>, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>,
  canSelectMany: boolean,
  filterExternally: boolean,
): boolean {
  if (e.ctrlKey || e.altKey || e.metaKey) return true
  switch (e.key) {
    case 'Tab':
    case 'Enter':
    case 'ArrowUp':
    case 'ArrowDown':
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'PageUp':
    case 'PageDown':
    case 'Delete':
      return true
    case ' ':
      return canSelectMany && !filterExternally
    default:
      return false
  }
}

interface EnterConfirmContext {
  readonly focusedIdx: number
  readonly list: readonly QuickPickInput<IQuickPickItem>[]
  readonly listIsCurrent: boolean
  readonly getLiveList: () => readonly QuickPickInput<IQuickPickItem>[]
}

interface LiveFilterContext {
  readonly list: readonly QuickPickInput<IQuickPickItem>[]
  readonly filterText: string
  readonly options: DisplayListOptions
  readonly baseItems: readonly QuickPickInput<IQuickPickItem>[]
}

function isSelectable(item: QuickPickInput<IQuickPickItem> | undefined): item is IQuickPickItem {
  return item !== undefined && !isSeparator(item)
}

// `IQuickPickItem.labelColor` is a semantic id, mapped to a CSS class here so the
// platform layer never carries a concrete color. Unknown ids render uncolored.
function labelColorClass(labelColor: string | undefined): string {
  if (labelColor === 'modified') return styles['itemLabelModified'] ?? ''
  if (labelColor === 'orphan') return styles['itemLabelOrphan'] ?? ''
  if (labelColor === 'force') return styles['itemLabelForce'] ?? ''
  return ''
}

// A picker-wide `onItemRemove` handler opts every row into the remove affordance;
// an item sets `removable: false` to opt back out (e.g. the Ctrl+Tab switcher's
// view rows, which have nothing to close).
function canRemove(item: QuickPickInput<IQuickPickItem> | undefined): item is IQuickPickItem {
  return isSelectable(item) && item.removable !== false
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function compareMru(a: IQuickPickItem, b: IQuickPickItem, mruIds: readonly string[]): number {
  const ai = mruIds.indexOf(a.id)
  const bi = mruIds.indexOf(b.id)
  if (ai === -1 && bi === -1) return 0
  if (ai === -1) return 1
  if (bi === -1) return -1
  return ai - bi
}

function firstSelectableIndex(items: readonly QuickPickInput<IQuickPickItem>[]): number {
  const idx = items.findIndex((item) => !isSeparator(item))
  return idx === -1 ? 0 : idx
}

function normalizeSelectableIndex(
  items: readonly QuickPickInput<IQuickPickItem>[],
  index: number,
): number {
  if (isSelectable(items[index])) return index
  return firstSelectableIndex(items)
}

function nextSelectableIndex(
  items: readonly QuickPickInput<IQuickPickItem>[],
  current: number,
  direction: 1 | -1,
): number {
  if (items.length === 0) return 0
  let next = current
  for (let i = 0; i < items.length; i++) {
    next = (next + direction + items.length) % items.length
    if (isSelectable(items[next])) return next
  }
  return normalizeSelectableIndex(items, current)
}

function pagedSelectableIndex(
  items: readonly QuickPickInput<IQuickPickItem>[],
  current: number,
  direction: 1 | -1,
  pageSize: number,
): number {
  const selectable = items
    .map((item, index) => (isSeparator(item) ? -1 : index))
    .filter((index) => index >= 0)
  if (selectable.length === 0) return 0
  const normalized = normalizeSelectableIndex(items, current)
  const selectableOffset = Math.max(0, selectable.indexOf(normalized))
  const nextOffset =
    direction > 0
      ? Math.min(selectableOffset + pageSize, selectable.length - 1)
      : Math.max(selectableOffset - pageSize, 0)
  return selectable[nextOffset] ?? normalized
}

/** Row identity for list diffing. Separators carry their own id; the prefix keeps
 *  one from ever matching an item that reuses that id. */
function rowKeyOf(item: QuickPickInput<IQuickPickItem>): string {
  return isSeparator(item) ? `sep:${item.id}` : item.id
}

/**
 * Whether `next` is `prev` minus some rows — the shape a removal produces, whether
 * the panel hid the row itself (`removedIds`) or the host re-derived its items
 * after its own × button (the command palette). Typing never looks like this: a
 * fuzzy filter reorders the whole list and always moves the filter text, which is
 * the other half of the test.
 */
function isShrinkOf(
  prev: readonly QuickPickInput<IQuickPickItem>[],
  next: readonly QuickPickInput<IQuickPickItem>[],
): boolean {
  if (next.length >= prev.length) return false
  const keys = new Set(prev.map(rowKeyOf))
  return next.every((item) => keys.has(rowKeyOf(item)))
}

/** Nearest selectable row to `slot`. Searches forward first, so the row that slid
 *  up into a removed row's place wins over the one above it. */
function nearestSelectableIndex(
  items: readonly QuickPickInput<IQuickPickItem>[],
  slot: number,
): number {
  if (items.length === 0) return 0
  const start = Math.min(Math.max(slot, 0), items.length - 1)
  for (let i = start; i < items.length; i++) {
    const item = items[i]
    if (isSelectable(item)) return i
  }
  for (let i = start; i >= 0; i--) {
    const item = items[i]
    if (isSelectable(item)) return i
  }
  return firstSelectableIndex(items)
}

/**
 * Where the cursor lands when rows disappear: follow the highlighted row if it
 * survived (it may only have moved up), otherwise let the row that slid into its
 * slot take over. Never falls back to the top — that jump is what makes removing
 * a row feel like the whole list reset.
 */
function reconcileFocusIndex(
  next: readonly QuickPickInput<IQuickPickItem>[],
  prev: readonly QuickPickInput<IQuickPickItem>[],
  focusedIdx: number,
): number {
  const focused = prev[focusedIdx]
  if (isSelectable(focused)) {
    const moved = next.findIndex((item) => isSelectable(item) && item.id === focused.id)
    if (moved >= 0) return moved
  }
  return nearestSelectableIndex(next, focusedIdx)
}

function filterWithSeparators(
  items: readonly QuickPickInput<IQuickPickItem>[],
  query: string,
  matchOnDescription: boolean,
  matchOnDetail: boolean,
): QuickPickInput<IQuickPickItem>[] {
  const result: QuickPickInput<IQuickPickItem>[] = []
  let pendingSeparator: IQuickPickSeparator | undefined

  for (const item of items) {
    if (isSeparator(item)) {
      pendingSeparator = item
      continue
    }
    if (!wordItemMatches(item, query, matchOnDescription, matchOnDetail)) continue
    if (pendingSeparator) {
      result.push(pendingSeparator)
      pendingSeparator = undefined
    }
    result.push(item)
  }

  return result
}

interface DisplayListOptions {
  readonly prefixMissing: boolean
  readonly filterExternally: boolean
  readonly filterMode: QuickPickFilterMode
  readonly matchOnDescription: boolean
  readonly matchOnDetail: boolean
  readonly mruIds: readonly string[]
}

/**
 * The full filter+sort pipeline behind the rendered list. Shared between the
 * deferred render memo and the accept path, which must be able to re-run it
 * synchronously against the *live* filter text when the deferred value lags
 * (see the Enter handler).
 *
 * In filterExternally mode returns `baseItems` by reference — the focus-reset
 * effect keys off list identity, and a fresh array per keystroke would yank
 * focus back to the top while the host autocompletes.
 */
function buildDisplayList(
  baseItems: readonly QuickPickInput<IQuickPickItem>[],
  filterText: string,
  opts: DisplayListOptions,
): readonly QuickPickInput<IQuickPickItem>[] {
  if (opts.prefixMissing) return []
  if (opts.filterExternally) return baseItems
  if (opts.filterMode !== 'word') {
    return fuzzyFilterAndSort(
      baseItems,
      filterText,
      opts.matchOnDescription,
      opts.matchOnDetail,
      opts.mruIds,
      opts.filterMode === 'fuzzyKeepOrder',
    )
  }
  const filtered = filterWithSeparators(
    baseItems,
    filterText,
    opts.matchOnDescription,
    opts.matchOnDetail,
  )
  // Word mode keeps provider order per section; only a flat (separator-free)
  // list gets the MRU + alphabetical ordering.
  if (filtered.some(isSeparator)) return filtered
  return filtered.sort((a, b) => {
    if (isSeparator(a) || isSeparator(b)) return 0
    const mruCompare = compareMru(a, b, opts.mruIds)
    if (mruCompare !== 0) return mruCompare
    return a.label.localeCompare(b.label)
  })
}

function renderHighlightedText(
  text: string,
  highlights: readonly IQuickItemHighlight[] | undefined,
) {
  if (!highlights || highlights.length === 0) return text

  const normalized = highlights
    .map((highlight) => ({
      start: Math.max(0, Math.min(text.length, highlight.start)),
      end: Math.max(0, Math.min(text.length, highlight.end)),
    }))
    .filter((highlight) => highlight.start < highlight.end)
    .sort((a, b) => a.start - b.start)

  if (normalized.length === 0) return text

  const parts: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < normalized.length; i++) {
    const highlight = normalized[i]!
    if (highlight.start < cursor) continue
    if (highlight.start > cursor) {
      parts.push(text.slice(cursor, highlight.start))
    }
    parts.push(
      <mark key={`h-${i}`} className={styles['highlight']}>
        {text.slice(highlight.start, highlight.end)}
      </mark>,
    )
    cursor = highlight.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

// Column metrics, kept in sync with QuickInput.module.css. Used only to size the
// container to its content when a status column is present (the session
// switcher), so the box doesn't leave a wide gap on the right.
const ROW_H_PADDING = 24 // .item padding-left + padding-right (12 + 12)
const ICON_COL_WIDTH = 22 // .itemIconSlot width 16 + margin-right 6
const LEADING_CAP = 220 // .itemLeading max-width
const LEADING_MARGIN = 10 // .itemLeading margin-right
const LABEL_CAP = 360 // .itemLabelCapped max-width
const STATUS_GAP = 16 // min spacing before the trailing status icon
const STATUS_ICON_WIDTH = 14 // status glyph size
const MIN_CONTAINER_WIDTH = 360
const ITEM_FONT = 13 // .item font-size
const INPUT_FONT = 14 // .input font-size

const EMPTY_SELECTED_ITEMS: readonly IQuickPickItem[] = []
const EMPTY_PICK_LIST: readonly QuickPickInput<IQuickPickItem>[] = []

/** One panel at a time, so the hint's id can be a fixed target for aria-describedby. */
const HINT_ID = 'quick-input-hint'

/** Per modifier: the `KeyboardEvent.key` of its release, and its name in the hint. */
const QUICK_NAVIGATE_MODIFIERS: Record<
  QuickNavigateModifier,
  { readonly releaseKey: string; readonly label: string }
> = {
  ctrl: { releaseKey: 'Control', label: 'Ctrl' },
  alt: { releaseKey: 'Alt', label: 'Alt' },
}

/**
 * Whether the picker's own modifier is down and the other one is not. AltGr reports
 * as Ctrl+Alt on Windows/Linux, so a bare `altKey` test would read AltGr+S (a plain
 * character on many layouts) as the cycle key, and a bare `ctrlKey` test would read
 * AltGr as Ctrl.
 */
function isQuickNavigateModifierHeld(
  e: Pick<globalThis.KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey'>,
  modifier: QuickNavigateModifier,
): boolean {
  if (e.metaKey) return false
  return modifier === 'alt' ? e.altKey && !e.ctrlKey : e.ctrlKey && !e.altKey
}

/** The letter rows a locked quick-navigate picker walks with J/K. */
type QuickNavigateStep = 'up' | 'down'

/**
 * Direction for a locked quick-navigate picker. `requireAlt` selects the two
 * shapes the picker supports: the Alt+S gesture keeps Alt held, while a picker
 * opened without a modifier (the title-bar capsule) accepts bare letters.
 * macOS Option+letter composes a character (`∆`, `˚`), so fall back to `code`;
 * AltGr reports Ctrl+Alt and must never count as Alt.
 */
function quickNavigateStep(
  e: Pick<globalThis.KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  requireAlt: boolean,
): QuickNavigateStep | undefined {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return undefined
  if (requireAlt !== e.altKey) return undefined
  const key = e.key.toLowerCase()
  if (key === 'j') return 'down'
  if (key === 'k') return 'up'
  if (!e.altKey) return undefined
  switch (e.code) {
    case 'KeyJ':
      return 'down'
    case 'KeyK':
      return 'up'
    default:
      return undefined
  }
}

// 每个 document 一个测量 canvas：不同窗口的字体与 realm 不同。
const measureCanvases = new WeakMap<Document, HTMLCanvasElement>()
function measureText(
  doc: Document | undefined,
  text: string,
  fontSize: number,
  fontFamily: string,
): number {
  if (!doc) return 0
  let canvas = measureCanvases.get(doc)
  if (!canvas) {
    canvas = doc.createElement('canvas')
    measureCanvases.set(doc, canvas)
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return 0
  ctx.font = `${fontSize}px ${fontFamily}`
  return ctx.measureText(text).width
}

// Exported for unit tests so prefix / filtering behavior can be exercised
// without booting the full portal + service plumbing.
export function QuickPickPanel({
  state,
  onClose,
  renderIcon,
  renderStatusIcon,
  renderTitleButton,
  targetDocument,
  navigation,
  onNavigationHandle,
}: QuickInputPanelProps) {
  const doc = targetDocument ?? (typeof document !== 'undefined' ? document : undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const prefix = state.prefix ?? ''
  const prefixRef = useRef(prefix)
  prefixRef.current = prefix
  const [query, setQueryState] = useState(state.value ?? prefix)
  const queryRef = useRef(query)
  const liveCursorQueryRef = useRef<string | null>(null)
  const setQuery = useCallback((value: string) => {
    if (queryRef.current !== value) liveCursorQueryRef.current = null
    queryRef.current = value
    setQueryState(value)
  }, [])
  const quickNavigate = state.quickNavigate
  const [focusedIdx, setFocusedIdxState] = useState(quickNavigate?.initialSelectionIndex ?? 0)
  const focusedIdxRef = useRef(focusedIdx)
  const setFocusedIdx = useCallback((next: number | ((prev: number) => number)) => {
    const value = typeof next === 'function' ? next(focusedIdxRef.current) : next
    focusedIdxRef.current = value
    setFocusedIdxState(value)
  }, [])
  const initialNavigating = navigation?.initialNavigating === true
  const [navigating, setNavigatingState] = useState(initialNavigating)
  const navigatingRef = useRef(initialNavigating)
  // Quick navigate opens locked: the modifier is still held, so the field is read-only
  // until Enter hands it over. Tracked by identity rather than a boolean because a new
  // `pick()` mints a fresh `quickNavigate` object: should a host ever swap one picker
  // for another in place (React reuses this instance, useState initializers don't
  // re-run), the next one starts locked again instead of inheriting the unlocked state.
  const [unlockedFor, setUnlockedFor] = useState<QuickPickState['quickNavigate']>(undefined)
  const locked = quickNavigate !== undefined && unlockedFor !== quickNavigate
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set())
  // Rows whose removal handler has not settled yet: a second ✕ click / Delete
  // press must not re-run a confirmation flow that is already in flight.
  const pendingRemoveIdsRef = useRef<Set<string>>(new Set())
  // Identity of the pick this panel instance is rendering. An async removal may
  // settle after the host swapped in another picker (the service resolves the
  // old pick and React reuses this component), and its outcome must not hide a
  // same-id row in the new list.
  const pickStateRef = useRef(state)
  pickStateRef.current = state
  // A different picker owns a fresh row set — removals and in-flight requests
  // from the previous one must not leak into it (ids repeat across invocations
  // of the same picker).
  useEffect(() => {
    pendingRemoveIdsRef.current.clear()
    setRemovedIds((prev) => (prev.size === 0 ? prev : new Set()))
  }, [state])
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // True while an IME composition is in progress. During composition the panel
  // must not report value changes to the host (its path autocomplete would
  // rewrite the input mid-composition and duplicate the committed text) nor let
  // the controlled state.value/valueSelection write back to the DOM.
  const composingRef = useRef(false)
  const mruIds = state.mruIds ?? []
  const mruKey = mruIds.join(',')
  const filterMode = state.filterMode ?? 'fuzzy'
  const matchOnDescription = state.matchOnDescription === true
  const matchOnDetail = state.matchOnDetail === true
  const onItemRemove = state.onItemRemove
  const filterExternally = state.filterExternally === true
  const autoFocusFirstItem = state.autoFocusFirstItem !== false
  const canSelectMany = state.canSelectMany === true
  // Memoized so the no-selection case keeps one array identity: a fresh `[]`
  // every render would invalidate `checkedIds` and `toggleChecked` below.
  const selectedItems = useMemo(
    () => state.selectedItems ?? EMPTY_SELECTED_ITEMS,
    [state.selectedItems],
  )
  const checkedIds = useMemo(() => new Set(selectedItems.map((i) => i.id)), [selectedItems])
  const onSelectionChange = state.onSelectionChange
  const toggleChecked = useCallback(
    (item: IQuickPickItem) => {
      if (!onSelectionChange) return
      const next = checkedIds.has(item.id)
        ? selectedItems.filter((i) => i.id !== item.id)
        : [...selectedItems, item]
      onSelectionChange(next)
    },
    [onSelectionChange, checkedIds, selectedItems],
  )
  const compact = state.presentation === 'compact'
  const preserveDescription = state.preserveDescription === true
  const hasIconColumn = useMemo(
    () => (state.items ?? []).some((item) => !isSeparator(item) && item.iconId !== undefined),
    [state.items],
  )
  const hasStatusColumn = useMemo(
    () => (state.items ?? []).some((item) => !isSeparator(item) && item.statusIconId !== undefined),
    [state.items],
  )

  // Shrink the container to the width its columns actually need (status-column
  // pickers only — e.g. the session switcher). Measuring the longest leading /
  // label text lets the trailing status icons line up in a column with no dead
  // space to their right. Other pickers keep the CSS default width.
  const contentWidth = useMemo(() => {
    if (!hasStatusColumn || !doc) return undefined
    const family = doc.defaultView?.getComputedStyle(doc.body).fontFamily || 'sans-serif'
    let leadMax = 0
    let labelMax = 0
    for (const item of state.items ?? []) {
      if (isSeparator(item)) continue
      if (item.leadingLabel) {
        leadMax = Math.max(leadMax, measureText(doc, item.leadingLabel, ITEM_FONT, family))
      }
      labelMax = Math.max(labelMax, measureText(doc, item.label, ITEM_FONT, family))
    }
    const leadW = leadMax > 0 ? Math.min(LEADING_CAP, Math.ceil(leadMax) + 2) + LEADING_MARGIN : 0
    const labelW = Math.min(LABEL_CAP, Math.ceil(labelMax) + 2)
    const iconW = hasIconColumn ? ICON_COL_WIDTH : 0
    let total = ROW_H_PADDING + iconW + leadW + labelW + STATUS_GAP + STATUS_ICON_WIDTH
    if (state.placeholder) {
      total = Math.max(
        total,
        ROW_H_PADDING + Math.ceil(measureText(doc, state.placeholder, INPUT_FONT, family)) + 8,
      )
    }
    const max = (doc.defaultView?.innerWidth ?? 1000) * 0.9
    return Math.round(Math.max(MIN_CONTAINER_WIDTH, Math.min(total, max)))
  }, [hasStatusColumn, hasIconColumn, state.items, state.placeholder, doc])

  // An explicit host width (e.g. the commit picker's trailing author/time
  // column) wins over the measured shrink-to-fit width.
  const containerWidth = state.width ?? contentWidth

  useLayoutEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Controlled value: when the host drives state.value (the simple file dialog's
  // path autocomplete / directory navigation), follow it. The panel is otherwise
  // uncontrolled — typing updates `query` locally and reports via onValueChange.
  // Skipped during composition: writing back would clobber the IME's in-progress
  // text.
  useEffect(() => {
    if (composingRef.current) return
    if (state.value !== undefined && state.value !== queryRef.current) setQuery(state.value)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.value])

  // Controlled cursor / selection — applied once per host-driven value/selection
  // change, and only after the host value has landed in the local `query` (so
  // setSelectionRange isn't reset by React's value commit). Must NOT re-fire on
  // local typing: `query` changes on every keystroke, and re-applying a stale
  // prefill selection (e.g. '#' + word-under-cursor) would select the just-typed
  // text so the next keystroke replaces it instead of appending.
  const valueSelection = state.valueSelection
  const stateValue = state.value
  const lastAppliedSelectionRef = useRef<{ selection: unknown; value: unknown }>({
    selection: undefined,
    value: undefined,
  })
  useLayoutEffect(() => {
    if (composingRef.current) return
    if (!valueSelection) {
      lastAppliedSelectionRef.current = { selection: undefined, value: undefined }
      return
    }
    // Host value hasn't reached the DOM yet (the sync effect above will land it
    // and re-run this one); applying now would select within the stale text.
    if (stateValue !== undefined && query !== stateValue) return
    const last = lastAppliedSelectionRef.current
    if (last.selection === valueSelection && last.value === stateValue) return
    lastAppliedSelectionRef.current = { selection: valueSelection, value: stateValue }
    inputRef.current?.setSelectionRange(valueSelection[0], valueSelection[1])
  }, [valueSelection, query, stateValue])

  const prefixActive = prefix.length > 0 && query.startsWith(prefix)
  const prefixMissing = prefix.length > 0 && !query.startsWith(prefix)
  const filterText = prefixActive ? query.slice(prefix.length) : prefix.length > 0 ? '' : query

  // Only defer when the list is filtered locally. Externally-filtered pickers
  // (quick open, workspace/text search) never read the deferred value, so
  // deferring would just schedule a second render of the whole tree per
  // keystroke whose output is identical to the first.
  const filtersLocally = !filterExternally && !prefixMissing
  const deferredFilterText = useDeferredValue(filtersLocally ? filterText : '')

  // Base list with removed items filtered out, memoized on its inputs only. In
  // filterExternally mode this reference must stay stable as the user types (the
  // host autocompletes the value → `query` changes, items don't), otherwise the
  // focus-reset effect below would fire on every keystroke and fight host-driven
  // navigation.
  const baseItems = useMemo(
    () => (state.items ?? []).filter((item) => !removedIds.has(item.id)),
    [state.items, removedIds],
  )

  const displayListOptions = useMemo<DisplayListOptions>(
    () => ({
      prefixMissing,
      filterExternally,
      filterMode,
      matchOnDescription,
      matchOnDetail,
      mruIds,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prefixMissing, filterExternally, filterMode, matchOnDescription, matchOnDetail, mruKey],
  )

  const baseItemsRef = useRef(baseItems)
  baseItemsRef.current = baseItems
  const displayListOptionsRef = useRef(displayListOptions)
  displayListOptionsRef.current = displayListOptions

  const sortedFiltered = useMemo(
    () => buildDisplayList(baseItems, deferredFilterText, displayListOptions),
    [baseItems, deferredFilterText, displayListOptions],
  )

  // The imperative handle must be able to re-filter against the *live* query,
  // bypassing useDeferredValue's stale render.
  const deriveLiveContext = useCallback((queryText: string): LiveFilterContext => {
    const livePrefix = prefixRef.current
    const prefixMissing = livePrefix.length > 0 && !queryText.startsWith(livePrefix)
    const liveFilterText =
      livePrefix.length > 0 ? (prefixMissing ? '' : queryText.slice(livePrefix.length)) : queryText
    const options: DisplayListOptions = {
      ...displayListOptionsRef.current,
      prefixMissing,
    }
    const base = baseItemsRef.current
    return {
      list: buildDisplayList(base, liveFilterText, options),
      filterText: liveFilterText,
      options,
      baseItems: base,
    }
  }, [])

  const ITEM_HEIGHT = compact ? 24 : 32
  const SEPARATOR_HEIGHT = compact ? 26 : 30
  const estimateItemSize = (index: number): number => {
    const item = sortedFiltered[index]
    return item && isSeparator(item) ? SEPARATOR_HEIGHT : ITEM_HEIGHT
  }

  const virtualizer = useVirtualizer({
    count: sortedFiltered.length,
    getScrollElement: () => listRef.current,
    estimateSize: estimateItemSize,
    overscan: 5,
  })

  // What the focus effect last reconciled against. The list alone cannot say why
  // it changed, and "rows disappeared" needs a different answer from "the filter
  // changed" — see the effect below.
  const focusReconcileRef = useRef<{
    list: readonly QuickPickInput<IQuickPickItem>[]
    filterText: string
  }>({ list: EMPTY_PICK_LIST, filterText: deferredFilterText })
  // Set on the commit that follows a removal: the scroll effect still sees the
  // pre-reconcile `focusedIdx`, and since the row taking over the cursor sits in
  // the removed row's slot the viewport must not move at all.
  const skipScrollRef = useRef(false)

  // Reset focus to the first selectable item when the list itself changes. In
  // filterExternally mode (the simple file dialog) the host autocompletes the
  // value as the user types — that changes `query` but not the items, so this must
  // NOT depend on `query`, or the programmatic value update would yank focus back
  // to the top and fight host-driven navigation. Quick navigate is the third case:
  // `focusedIdx` already starts at `initialSelectionIndex` — the row a modifier
  // release must open — so it is only snapped off a separator.
  useEffect(() => {
    const prev = focusReconcileRef.current
    const listChanged = prev.list !== sortedFiltered
    const filterChanged = prev.filterText !== deferredFilterText
    focusReconcileRef.current = { list: sortedFiltered, filterText: deferredFilterText }
    if (!listChanged && !filterChanged) return

    // Rows went away without the filter moving: a removal. Keeping the cursor
    // where it was is the whole point — snapping back to the top is what made
    // removing a recent workspace feel like the list resetting.
    //
    // `filtersLocally` is what makes "the filter did not move" mean anything: an
    // externally filtered picker (Ctrl+P / Ctrl+T / text search) leaves the
    // deferred text pinned to '', so its list narrowing as the user types looks
    // exactly like a removal — and there the cursor must go back to the best
    // match at the top.
    if (
      listChanged &&
      !filterChanged &&
      filtersLocally &&
      autoFocusFirstItem &&
      isShrinkOf(prev.list, sortedFiltered)
    ) {
      skipScrollRef.current = true
      setFocusedIdx((idx) => reconcileFocusIndex(sortedFiltered, prev.list, idx))
      return
    }

    if (quickNavigate) {
      setFocusedIdx((idx) => normalizeSelectableIndex(sortedFiltered, idx))
      return
    }
    // A deferred filter commit landing while browsing must not yank a cursor the
    // host already moved through the navigation handle; keep it if it still maps
    // onto a selectable row, otherwise snap off a separator/out-of-range slot.
    if (navigatingRef.current) {
      setFocusedIdx((idx) => (idx < 0 ? idx : normalizeSelectableIndex(sortedFiltered, idx)))
      return
    }
    // Host-managed selection (simple file dialog): don't auto-highlight the first
    // row. Focus is placed only by the activeItems effect below or by user
    // arrow/mouse, so Enter on a trailing-separator path falls through to onOk
    // (open the folder) instead of acting on a stray first item.
    if (!autoFocusFirstItem) {
      setFocusedIdx(-1)
      return
    }
    setFocusedIdx(firstSelectableIndex(sortedFiltered))
  }, [deferredFilterText, quickNavigate, sortedFiltered, autoFocusFirstItem, setFocusedIdx])

  // Host-driven focus: when the host sets activeItems (path autocomplete /
  // directory navigation), move focus to the first matching item by id. Runs
  // after the reset effect above so it wins when both fire on a list change.
  // Quick navigate is the exception, and the guard below is what makes it one:
  // `initialSelectionIndex` is the only source of the highlight there, so an
  // `activeItemId` would be inert rather than a second opinion on where a release
  // lands.
  const activeItems = state.activeItems
  useEffect(() => {
    if (!activeItems || quickNavigate) return
    // Host explicitly cleared the highlight (file dialog: the typed trailing
    // segment stopped matching any entry). Drop focus so Enter resolves the typed
    // value via onOk instead of acting on the now-stale autocomplete highlight —
    // otherwise typing a new name that merely prefixes an existing entry and
    // hitting Enter would open that existing entry. Only under host-managed focus;
    // ordinary pickers keep their first-item focus.
    if (activeItems.length === 0) {
      if (!autoFocusFirstItem) setFocusedIdx(-1)
      return
    }
    const targetId = activeItems[0]?.id
    if (targetId === undefined) return
    const idx = sortedFiltered.findIndex((item) => !isSeparator(item) && item.id === targetId)
    if (idx >= 0) setFocusedIdx(idx)
  }, [activeItems, sortedFiltered, autoFocusFirstItem, quickNavigate, setFocusedIdx])

  useEffect(() => {
    // Removal commit: `focusedIdx` has not been reconciled yet, so the checks
    // below would read the removed row's slot against the new list and yank the
    // viewport. The cursor is about to land in that same slot — leave it alone.
    if (skipScrollRef.current) {
      skipScrollRef.current = false
      return
    }
    if (sortedFiltered.length > 0) {
      if (!isSelectable(sortedFiltered[focusedIdx])) {
        if (listRef.current) listRef.current.scrollTop = 0
        return
      }
      if (focusedIdx === firstSelectableIndex(sortedFiltered)) {
        if (listRef.current) listRef.current.scrollTop = 0
        return
      }
      virtualizer.scrollToIndex(focusedIdx, { align: 'auto' })
    }
  }, [focusedIdx, sortedFiltered, sortedFiltered.length, virtualizer])

  // Report the active (focused) item to the host for live preview. Deduped by id
  // so re-renders that keep the same focused item (e.g. typing, virtual scroll)
  // don't re-fire. No-op unless the host wired onActiveChange.
  const onActiveChange = state.onActiveChange
  const lastActiveIdRef = useRef<string | undefined>(undefined)
  const prevSortedRef = useRef(sortedFiltered)
  useEffect(() => {
    const listChanged = prevSortedRef.current !== sortedFiltered
    prevSortedRef.current = sortedFiltered
    if (!onActiveChange) return
    // Host-managed focus (autoFocusFirstItem=false): a list rebuild resets focus to
    // -1 via the effect above, but in this same commit `focusedIdx` is still the
    // pre-reset value. Reading it against the freshly-built list would report a
    // stray item — the entry that happens to land at the old index — and clobber
    // the host's input (e.g. entering a folder would auto-suggest its first child).
    // Skip this render; the post-reset render reports the real focus.
    if (listChanged && !autoFocusFirstItem) return
    const active = sortedFiltered[focusedIdx]
    const item = isSelectable(active) ? active : undefined
    if (item?.id === lastActiveIdRef.current) return
    lastActiveIdRef.current = item?.id
    onActiveChange(item)
  }, [onActiveChange, sortedFiltered, focusedIdx, autoFocusFirstItem])

  const accept = useCallback(
    (items: IQuickPickItem[], mods?: IKeyMods) => {
      state.onAccept?.(items, mods)
      if (!state.keepOpenOnAccept) onClose()
    },
    [state, onClose],
  )

  // Shared by the native Enter key and the navigation handle's accept():
  // multi-select confirms the whole checked set, single select accepts the
  // focused row (re-filtering against the live text when the list lags).
  const confirmEnter = (mods: IKeyMods, ctx: EnterConfirmContext): void => {
    // Locally-filtered multi-select (the perforce force-get picker): Enter
    // confirms the WHOLE checked set, same as the OK button — there is no
    // "accept the focused row" concept, the checked set IS the answer. The
    // file dialog (filterExternally) is exempt: there Enter toggles the focused
    // row's checkbox / navigates, and only its OK button confirms the set.
    if (canSelectMany && !filterExternally) {
      // Mirror the OK button's disabled guard: confirming an empty set is a
      // no-op the user almost certainly didn't intend (a force sync over zero
      // files). Esc still cancels.
      if (selectedItems.length === 0) return
      state.onOk?.(mods)
      // The `onOk` contract only fires the event — the consumer owns the
      // lifecycle — but nothing on the multi-select confirm path ever hides
      // the panel (`_pickMany.done` only disposes, which does not hide). So
      // mirror `accept()`'s "confirm closes the panel" here, gated on the
      // same keepOpenOnAccept flag.
      if (!state.keepOpenOnAccept) onClose()
      return
    }
    // The rendered list lags the input by design (useDeferredValue): typing then
    // hitting Enter before the low-priority re-render commits would accept a row
    // filtered by a STALE query (word mode sorts alphabetically, so e.g. "Focus
    // Next Group" could accept "Focus Above Group" matched by just "Focus").
    // Re-run the pipeline synchronously against the live text in that window and
    // accept its best match — same outcome the settled render would offer.
    //
    // The cursor lags one commit further than the list does: the deferred render
    // commits the shrunk list first, and only the reconcile effect after it pulls
    // `focusedIdx` back into range. An Enter landing in between reads a cursor past
    // the end of the list and accepts nothing at all — no accept, no onOk, and the
    // panel just sits there (the session switcher: filter, press Enter, nothing
    // happens). So an out-of-range cursor is one more stale input for the live
    // re-run, not a "nothing is selectable" answer.
    let liveBestMatch: QuickPickInput<IQuickPickItem> | undefined
    let liveBestComputed = false
    const getLiveBestMatch = (): QuickPickInput<IQuickPickItem> | undefined => {
      if (!liveBestComputed) {
        const latest = ctx.getLiveList()
        liveBestMatch = latest[firstSelectableIndex(latest)]
        liveBestComputed = true
      }
      return liveBestMatch
    }
    const cursorInRange = ctx.focusedIdx < ctx.list.length
    let acceptItem =
      ctx.listIsCurrent && cursorInRange ? ctx.list[ctx.focusedIdx] : getLiveBestMatch()
    // A host-driven list swap commits before the reconcile effect moves the
    // cursor, so an in-range index can still point at a now-separator row (text
    // search always renders `[file separator, ...matches]`) — same silent no-op.
    // Autofocus pickers accept the live best match; the file dialog keeps its
    // onOk path (autoFocusFirstItem=false, including its `focusedIdx === -1`
    // "no highlight" sentinel).
    if (!isSelectable(acceptItem) && autoFocusFirstItem) acceptItem = getLiveBestMatch()
    if (isSelectable(acceptItem)) accept([acceptItem], mods)
    // No selectable item (e.g. an empty directory in the file dialog): fall back
    // to the host's OK handler so a trailing-separator path can still be opened.
    else state.onOk?.(mods)
  }

  const hideRemovedItem = useCallback((id: string) => {
    setRemovedIds((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }, [])

  const removeItem = useCallback(
    (item: IQuickPickItem) => {
      if (!onItemRemove || !canRemove(item)) return
      if (pendingRemoveIdsRef.current.has(item.id)) return

      const pickState = pickStateRef.current
      pendingRemoveIdsRef.current.add(item.id)

      const settle = (removed: boolean): void => {
        // The panel has moved on to another picker: its id bookkeeping belongs
        // to the previous row set, which the state-change effect already reset.
        if (pickStateRef.current !== pickState) return
        pendingRemoveIdsRef.current.delete(item.id)
        if (removed) hideRemovedItem(item.id)
      }

      let outcome: ReturnType<typeof onItemRemove>
      try {
        outcome = onItemRemove(item)
      } catch (err) {
        pendingRemoveIdsRef.current.delete(item.id)
        throw err
      }

      // A promise defers the decision: the row stays visible until it settles,
      // then disappears unless the handler answered `false`. A rejection counts
      // as "not removed" so a failing handler can never silently drop the row.
      if (isPromiseLike(outcome)) {
        void Promise.resolve(outcome).then(
          (removed) => settle(removed !== false),
          () => settle(false),
        )
        return
      }
      settle(outcome !== false)
    },
    [onItemRemove, hideRemovedItem],
  )

  // Release-to-open (VSCode quick-navigate parity): while locked, letting go of the
  // modifier accepts the focused row — that is the whole point of the Ctrl+Tab flow,
  // and it is why the field stays read-only until Enter. The listener reads the list
  // and focus through a ref: a release landing right after a Tab keydown would
  // otherwise accept the row the keydown moved away from.
  const releaseAcceptRef = useRef<() => void>(() => undefined)
  useLayoutEffect(() => {
    releaseAcceptRef.current = () => {
      if (!locked) return
      // A removal (close confirmation / cross-window IPC) is still in flight:
      // releasing the modifier must not accept the row being closed, nor the
      // next row (Alt+S would re-reveal a session that is about to close).
      if (pendingRemoveIdsRef.current.size > 0) return
      const item = sortedFiltered[focusedIdx]
      if (isSelectable(item)) accept([item], { ctrl: false, alt: false })
    }
  })

  useEffect(() => {
    if (!locked || quickNavigate === undefined) return
    const host = targetDocument ?? (typeof document !== 'undefined' ? document : undefined)
    if (!host) return
    const releaseKey = QUICK_NAVIGATE_MODIFIERS[quickNavigate.modifier].releaseKey
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key !== releaseKey) return
      releaseAcceptRef.current()
    }
    host.addEventListener('keyup', onKeyUp)
    return () => host.removeEventListener('keyup', onKeyUp)
  }, [locked, quickNavigate, targetDocument])

  const handleKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // While an IME composition is active, Enter / arrows belong to the IME (e.g.
    // confirming a candidate). Handling them here — and calling preventDefault —
    // fights the composition and duplicates the committed text. Defer to the IME.
    if (e.nativeEvent.isComposing) return
    // Read the ref, not React state: the host flips navigation mode synchronously
    // and the very next keydown can arrive before the readOnly re-render lands.
    if (navigatingRef.current && !isNavigationAllowedKey(e, canSelectMany, filterExternally)) {
      e.preventDefault()
      return
    }
    const len = sortedFiltered.length
    if (locked) {
      // Enter hands the field over to the user instead of accepting, so a still-held
      // modifier cannot open a row mid-navigation.
      if (e.key === 'Enter') {
        e.preventDefault()
        setUnlockedFor(quickNavigate)
        inputRef.current?.focus()
        return
      }
      // Tapping the key that opened this picker walks the focus one row (Shift
      // reverses), so holding the modifier and tapping it repeatedly cycles the whole
      // list — the Alt+S counterpart of Ctrl+Tab's repeated Tab. Locked-only on
      // purpose: once Enter hands the field over, a bare `s` has to reach the filter.
      if (
        quickNavigate?.triggerKey !== undefined &&
        e.key.toLowerCase() === quickNavigate.triggerKey &&
        isQuickNavigateModifierHeld(e, quickNavigate.modifier)
      ) {
        e.preventDefault()
        if (len === 0) return
        setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, e.shiftKey ? -1 : 1))
        return
      }
      // Move the locked list with the same aliases as any picker: Ctrl+J/K.
      // The Alt+S gesture keeps Alt held, so it also accepts Alt+J/K; a
      // picker opened without a modifier (the title-bar capsule) accepts bare
      // J/K. Enter has already handed the field over before a bare letter
      // could reach this branch, so filtering is never stolen. Ctrl+P/N are not
      // aliases — the dispatcher's modal branch swallows them while the picker
      // is open, so they neither move nor reach Quick Open / New File.
      const ctrlStep = ctrlNavigationDirection(e)
      const heldStep =
        quickNavigate !== undefined && isQuickNavigateModifierHeld(e, quickNavigate.modifier)
          ? quickNavigateStep(e, true)
          : undefined
      const step =
        ctrlStep === 'up' || ctrlStep === 'down'
          ? ctrlStep
          : (heldStep ?? quickNavigateStep(e, false))
      if (step !== undefined) {
        e.preventDefault()
        if (len === 0) return
        setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, step === 'down' ? 1 : -1))
        return
      }
      // <opener modifier>+C removes the focused row, the close-gesture counterpart
      // of <modifier>+X. Locked-only: after Enter hands the field over, Ctrl+C is
      // a plain copy and a bare `c` must reach the filter.
      if (
        quickNavigate !== undefined &&
        onItemRemove !== undefined &&
        isQuickNavigateRemoveShortcut(e, quickNavigate.modifier)
      ) {
        const item = sortedFiltered[focusedIdx]
        const removeTarget = isSelectable(item) && canRemove(item) ? item : undefined
        if (removeTarget === undefined) {
          // Alt must swallow even without a target: macOS Option+C otherwise
          // composes "ç" into the read-only field. Ctrl+C falls through to the
          // native copy shortcut when nothing is removable (e.g. a view row).
          if (quickNavigate.modifier === 'alt') e.preventDefault()
          return
        }
        e.preventDefault()
        // Holding C auto-repeats; closing one editor/session per repeat would
        // cascade through the list after the highlighted row disappears.
        if (!e.repeat) removeItem(removeTarget)
        return
      }
      // Swallow printable characters (Space included): the field is readOnly, so they
      // would go nowhere anyway, and they must not double as the way out of the locked
      // state. Navigation keys, Delete, Ctrl+J/K and Ctrl+X fall through below.
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        return
      }
    }
    if (isAltRemoveShortcut(e)) {
      // 无可移除行时也阻止默认输入，避免 Option+C 插入字符。
      e.preventDefault()
      // The Alt+S picker uses Alt as its opener modifier: once Enter unlocked the
      // field, C belongs to typing and Alt+C must not close a session. Ctrl+Tab's
      // unlocked Alt+C stays as-is — that is a different modifier, not this gesture.
      if (quickNavigate?.modifier === 'alt' && !locked) return
      const item = sortedFiltered[focusedIdx]
      if (!isSelectable(item)) return
      if (onItemRemove && canRemove(item)) {
        removeItem(item)
        return
      }
      const removeButton = item.buttons?.find((button) => button.role === 'remove')
      if (removeButton) {
        state.onTriggerItemButton?.(item, removeButton, { ctrl: e.ctrlKey, alt: e.altKey })
      }
      return
    }
    if (quickNavigate && e.key === 'Tab') {
      e.preventDefault()
      if (len === 0) return
      if (e.shiftKey) setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, -1))
      else setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, 1))
      return
    }
    if (e.key === 'ArrowDown' || ctrlNavigationDirection(e) === 'down') {
      e.preventDefault()
      setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, 1))
    } else if (e.key === 'ArrowUp' || ctrlNavigationDirection(e) === 'up') {
      e.preventDefault()
      setFocusedIdx((i) => nextSelectableIndex(sortedFiltered, i, -1))
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      setFocusedIdx((i) => pagedSelectableIndex(sortedFiltered, i, 1, PAGE_SIZE))
    } else if (e.key === 'PageUp') {
      e.preventDefault()
      setFocusedIdx((i) => pagedSelectableIndex(sortedFiltered, i, -1, PAGE_SIZE))
    } else if (e.key === 'Delete' && onItemRemove) {
      e.preventDefault()
      const item = sortedFiltered[focusedIdx]
      if (canRemove(item)) removeItem(item)
    } else if (
      quickNavigate &&
      onItemRemove &&
      isQuickNavigateModifierHeld(e, quickNavigate.modifier) &&
      e.key.toLowerCase() === 'x'
    ) {
      // <modifier>+X removes the focused row in quick-navigate mode (the switcher,
      // where the modifier is already down). Gated on the modifier because the input
      // box is a live filter — a bare `x` must type, not close an editor.
      e.preventDefault()
      const item = sortedFiltered[focusedIdx]
      if (canRemove(item)) removeItem(item)
    } else if (e.key === ' ' && canSelectMany && !filterExternally) {
      // Multi-select pickers: Space toggles the focused row's checkbox (VSCode
      // parity). Externally-filtered pickers (the file dialog) are exempt — their
      // input box carries data (a path), not a filter query, so Space must type.
      e.preventDefault()
      const item = sortedFiltered[focusedIdx]
      if (isSelectable(item)) toggleChecked(item)
    } else if (e.key === 'Enter') {
      // preventDefault stops the native keydown from leaking to whichever element
      // receives focus after the panel closes (typically the Monaco editor), which
      // would otherwise cause an unwanted newline insertion.
      e.preventDefault()
      confirmEnter(
        { ctrl: e.ctrlKey, alt: e.altKey },
        {
          focusedIdx: focusedIdxRef.current,
          list: sortedFiltered,
          listIsCurrent: !filtersLocally || deferredFilterText === filterText,
          getLiveList: () => buildDisplayList(baseItems, filterText, displayListOptions),
        },
      )
    }
  }

  const navigationImplRef = useRef<QuickInputNavigationHandle | null>(null)
  const isFocusedIndexCurrent = (live: LiveFilterContext): boolean =>
    liveCursorQueryRef.current === queryRef.current ||
    !filtersLocally ||
    (deferredFilterText === filterText && live.filterText === filterText)
  const liveActiveOffset = (selectable: readonly number[], useFocused: boolean): number => {
    if (selectable.length === 0) return -1
    const focused = focusedIdxRef.current
    if (focused < 0) return -1
    // Stale cursor after a live-filter change: the next settled render snaps it
    // to the best match, so report/continue from the first selectable row.
    if (!useFocused) return 0
    const direct = selectable.indexOf(focused)
    return direct >= 0 ? direct : 0
  }
  const setLiveActiveIndex = (target: number): void => {
    liveCursorQueryRef.current = queryRef.current
    setFocusedIdx(target)
  }
  const navigationImpl: QuickInputNavigationHandle = {
    setNavigating: (active: boolean) => {
      navigatingRef.current = active
      setNavigatingState(active)
      inputRef.current?.focus()
    },
    isNavigating: () => navigatingRef.current,
    getElement: () => containerRef.current,
    getSelectableCount: () => {
      const { list } = deriveLiveContext(queryRef.current)
      let count = 0
      for (const item of list) {
        if (isSelectable(item)) count++
      }
      return count
    },
    getActiveIndex: () => {
      const live = deriveLiveContext(queryRef.current)
      const selectable = selectableIndicesOf(live.list)
      return liveActiveOffset(selectable, isFocusedIndexCurrent(live))
    },
    setActiveIndex: (index: number) => {
      const selectable = selectableIndicesOf(deriveLiveContext(queryRef.current).list)
      if (selectable.length === 0) return
      const numeric = Number.isFinite(index) ? Math.trunc(index) : 0
      const clamped = Math.min(Math.max(numeric, 0), selectable.length - 1)
      const target = selectable[clamped]
      if (target !== undefined) setLiveActiveIndex(target)
    },
    getPageSize: () => PAGE_SIZE,
    moveActive: (delta: number) => {
      const live = deriveLiveContext(queryRef.current)
      const selectable = selectableIndicesOf(live.list)
      if (selectable.length === 0) return
      const step = Number.isFinite(delta) ? Math.trunc(delta) : 0
      if (step === 0) return
      const current = liveActiveOffset(selectable, isFocusedIndexCurrent(live))
      if (current < 0) {
        const target = step > 0 ? selectable[0] : selectable[selectable.length - 1]
        if (target !== undefined) setLiveActiveIndex(target)
        return
      }
      const next = Math.min(Math.max(current + step, 0), selectable.length - 1)
      const target = selectable[next]
      if (target !== undefined) setLiveActiveIndex(target)
    },
    focusInput: () => inputRef.current?.focus(),
    accept: () => {
      const live = deriveLiveContext(queryRef.current)
      const listIsCurrent = isFocusedIndexCurrent(live)
      confirmEnter(
        { ctrl: false, alt: false },
        {
          focusedIdx: focusedIdxRef.current,
          list: live.list,
          listIsCurrent,
          getLiveList: () => live.list,
        },
      )
    },
    close: () => onClose(),
  }
  navigationImplRef.current = navigationImpl

  const navigationHandleRef = useRef<QuickInputNavigationHandle | null>(null)
  if (navigationHandleRef.current === null) {
    navigationHandleRef.current = {
      setNavigating: (active) => navigationImplRef.current?.setNavigating(active),
      isNavigating: () => navigationImplRef.current?.isNavigating() ?? false,
      getElement: () => navigationImplRef.current?.getElement() ?? null,
      getSelectableCount: () => navigationImplRef.current?.getSelectableCount() ?? 0,
      getActiveIndex: () => navigationImplRef.current?.getActiveIndex() ?? -1,
      setActiveIndex: (index) => navigationImplRef.current?.setActiveIndex(index),
      getPageSize: () => navigationImplRef.current?.getPageSize() ?? PAGE_SIZE,
      moveActive: (delta) => navigationImplRef.current?.moveActive(delta),
      focusInput: () => navigationImplRef.current?.focusInput(),
      accept: () => navigationImplRef.current?.accept(),
      close: () => navigationImplRef.current?.close(),
    }
  }

  // Externally-filtered pickers are path-input dialogs (SimpleFileDialog) unless
  // the host explicitly opts into row navigation. Never publish a navigation
  // handle that would flip such a picker read-only or swallow its typing.
  const navigationEnabled =
    navigation !== undefined && (!filterExternally || state.itemNavigation === true)
  const activeNavigation = navigationEnabled ? navigation : undefined
  const onNavigationHandleRef = useRef(onNavigationHandle)
  onNavigationHandleRef.current = onNavigationHandle
  useEffect(() => {
    if (!navigationEnabled) {
      navigatingRef.current = false
      setNavigatingState(false)
      return
    }
    const handle = navigationHandleRef.current
    if (handle) onNavigationHandleRef.current?.(handle)
    return () => {
      onNavigationHandleRef.current?.(null)
    }
  }, [navigationEnabled])

  const navigationHint =
    activeNavigation === undefined
      ? undefined
      : navigating
        ? activeNavigation.browseHint
        : activeNavigation.filterHint

  return (
    <div
      ref={containerRef}
      className={styles['container']}
      role="dialog"
      aria-modal
      data-testid="quick-input"
      data-navigation={
        activeNavigation !== undefined ? (navigating ? 'browse' : 'filter') : undefined
      }
      {...(containerWidth !== undefined ? { style: { width: containerWidth } } : {})}
    >
      {state.title !== undefined && state.title !== '' && (
        <div className={styles['titleBar']} data-testid="quick-input-title">
          {state.title}
        </div>
      )}
      <div className={styles['inputRow']}>
        {activeNavigation !== undefined && (
          <span className={styles['navigationLabel']} data-testid="quick-input-navigation-label">
            {navigating ? activeNavigation.browseLabel : activeNavigation.filterLabel}
          </span>
        )}
        <input
          ref={inputRef}
          className={`${styles['input']} ${locked || navigating ? styles['inputLocked'] : ''}`}
          value={query}
          readOnly={locked || navigating}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false
            // Navigating drops edits synchronously too: a late IME commit must
            // not rewrite the field or trigger the host's external filtering.
            if (navigatingRef.current) return
            // Report the final composed text once, now that the IME has committed,
            // so the host runs its autocomplete on the settled value.
            const value = e.currentTarget.value
            setQuery(value)
            state.onValueChange?.(value)
          }}
          onChange={(e) => {
            // Navigating is read-only even before the re-render lands; drop any
            // change event (e.g. an IME commit racing the keydown gate).
            if (navigatingRef.current) return
            const value = e.target.value
            setQuery(value)
            // Defer reporting until composition ends; reporting mid-composition
            // lets the host rewrite the input and duplicate the committed text.
            if (composingRef.current) return
            state.onValueChange?.(value)
          }}
          onKeyDown={handleKey}
          placeholder={
            state.placeholder ?? localize('quickInput.filter.placeholder', 'Type to filter…')
          }
          aria-label={
            state.placeholder ?? localize('quickInput.input.ariaLabel', 'Quick pick input')
          }
          // The locked field announces itself as read-only, so the hint row is the only
          // place a screen-reader user can learn how to get out of that state.
          aria-describedby={locked ? HINT_ID : undefined}
          spellCheck={false}
          data-testid="quick-input-field"
        />
        {(state.buttons ?? []).map((button, i) => (
          <button
            // Buttons are a small static toolbar; index keys are stable enough.
            key={`qp-btn-${i}`}
            type="button"
            className={styles['inputButton']}
            data-tooltip={button.tooltip}
            aria-label={
              button.tooltip ?? localize('quickInput.button.ariaLabel', 'Quick pick button')
            }
            data-testid="quick-input-button"
            onClick={() => {
              state.onTriggerButton?.(button)
              // Pull focus back to the input: the keyboard contract (Space
              // toggles, Enter confirms, arrows navigate) lives there, and a
              // focused toolbar button would re-trigger itself on Enter instead.
              // On the `pick()` path the handler above closes the panel, in which
              // case FocusScopeOverlay's restoreFocus returns focus to the opener
              // exactly as before.
              inputRef.current?.focus()
            }}
          >
            {renderTitleButton?.(button.iconId, 16)}
          </button>
        ))}
        {state.okLabel !== undefined && state.okLabel !== '' && (
          <button
            type="button"
            className={styles['okButton']}
            data-testid="quick-input-ok"
            // Locally-filtered multi-select with nothing checked: confirming an
            // empty set is a no-op the user almost certainly didn't intend (the
            // force-get picker would run a force sync over zero files), so disable
            // the button instead of letting them commit an empty selection. The
            // file dialog (filterExternally) is exempt: there an empty checked set
            // legitimately falls back to resolving the typed path. Esc still cancels.
            disabled={canSelectMany && !filterExternally && selectedItems.length === 0}
            onClick={() => {
              if (state.onOk) {
                state.onOk({ ctrl: false, alt: false })
                // Same as the Enter path: the `onOk` contract only fires the
                // event, no consumer ever hides the panel, so mirror
                // `accept()`'s "confirm closes the panel" here.
                if (!state.keepOpenOnAccept) onClose()
                return
              }
              const item = sortedFiltered[focusedIdx]
              if (isSelectable(item)) accept([item])
            }}
          >
            {state.okLabel}
          </button>
        )}
      </div>
      <QuickInputProgress busy={state.busy === true} />
      <div
        className={styles['list']}
        role="listbox"
        aria-busy={state.busy === true || undefined}
        ref={listRef}
      >
        {prefixMissing ? (
          <p className={styles['empty']}>
            {localize('quickInput.prefixHint', "Type '{prefix}' followed by a command name", {
              prefix,
            })}
          </p>
        ) : sortedFiltered.length === 0 ? (
          // While busy the list is still being computed — "No results" would be
          // a verdict the picker cannot give yet.
          <p className={styles['empty']}>
            {state.busy === true
              ? localize('quickInput.loading', 'Loading…')
              : localize('quickInput.noResults', 'No results')}
          </p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = sortedFiltered[virtualRow.index]!
              const idx = virtualRow.index
              const focused = idx === focusedIdx && isSelectable(item)
              return (
                <div
                  key={item.id}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  {isSeparator(item) ? (
                    <div
                      className={`${styles['separator']} ${compact ? styles['compactSeparator'] : ''}`}
                      role="presentation"
                      data-testid="quick-input-separator"
                    >
                      {item.label && <span className={styles['separatorLabel']}>{item.label}</span>}
                      {item.description && (
                        <span className={styles['separatorDesc']}>{item.description}</span>
                      )}
                    </div>
                  ) : (
                    <button
                      className={`${styles['item']} ${compact ? styles['compactItem'] : ''} ${
                        focused ? styles['focused'] : ''
                      }`}
                      role="option"
                      aria-selected={focused}
                      // Locally-filtered multi-select: clicking the row toggles its
                      // checkbox (VSCode parity), NOT accept — accept would close the
                      // whole picker (and, for consumers with no onDidAccept handler,
                      // silently resolve `undefined` as if cancelled). The file dialog
                      // (filterExternally) keeps accept-on-row-click: there clicking a
                      // row navigates into a folder / accepts the path.
                      onClick={(e) =>
                        canSelectMany && !filterExternally
                          ? toggleChecked(item)
                          : accept([item], { ctrl: e.ctrlKey, alt: e.altKey })
                      }
                      // Host-managed selection (file dialog): mouse hover must not
                      // move focus, or a stray mousemove over the re-rendered list
                      // after navigation would autocomplete the path input. Keyboard
                      // and click still drive selection; CSS :hover gives feedback.
                      {...(autoFocusFirstItem ? { onMouseMove: () => setFocusedIdx(idx) } : {})}
                    >
                      {!query && mruIds.includes(item.id) && <span className={styles['mruDot']} />}
                      {canSelectMany && (
                        <span
                          role="checkbox"
                          aria-checked={checkedIds.has(item.id)}
                          aria-label={localize(
                            'quickInput.toggleSelection.ariaLabel',
                            'Toggle selection',
                          )}
                          className={`${styles['itemCheckbox']} ${
                            checkedIds.has(item.id) ? styles['itemCheckboxChecked'] : ''
                          }`}
                          data-testid="quick-input-item-checkbox"
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleChecked(item)
                          }}
                        />
                      )}
                      {hasIconColumn && (
                        <span
                          className={styles['itemIconSlot']}
                          data-testid="quick-input-item-icon-slot"
                          data-icon-id={item.iconId ?? ''}
                          aria-hidden="true"
                        >
                          {item.iconId ? renderIcon?.(item.iconId, 14, styles['itemIcon']) : null}
                        </span>
                      )}
                      {item.leadingLabel && (
                        <span className={styles['itemLeading']}>{item.leadingLabel}</span>
                      )}
                      <span
                        className={`${styles['itemLabel']} ${
                          hasStatusColumn ? styles['itemLabelCapped'] : ''
                        } ${labelColorClass(item.labelColor)}`}
                      >
                        {renderHighlightedText(item.label, item.highlights?.label)}
                      </span>
                      {item.description && (
                        <span
                          className={`${styles['itemDesc']} ${preserveDescription ? styles['itemDescKeep'] : ''}`}
                        >
                          {renderHighlightedText(item.description, item.highlights?.description)}
                        </span>
                      )}
                      {item.keybinding && (
                        <span className={styles['itemKeybinding']}>{item.keybinding}</span>
                      )}
                      {item.statusIconId
                        ? renderStatusIcon?.(item.statusIconId, 14, styles['itemStatusIcon'])
                        : null}
                      {(item.buttons ?? []).map((btn, i) => (
                        <span
                          key={`ib-${i}`}
                          role="button"
                          aria-label={
                            btn.tooltip ??
                            localize('quickInput.itemButton.ariaLabel', 'Item action')
                          }
                          data-tooltip={btn.tooltip}
                          className={styles['itemButton']}
                          data-testid="quick-input-item-button"
                          data-icon-id={btn.iconId}
                          onClick={(e) => {
                            e.stopPropagation()
                            state.onTriggerItemButton?.(item, btn, {
                              ctrl: e.ctrlKey,
                              alt: e.altKey,
                            })
                          }}
                        >
                          {renderIcon?.(btn.iconId, 14, styles['itemButtonIcon'])}
                        </span>
                      ))}
                      {onItemRemove && canRemove(item) && (
                        <span
                          role="button"
                          aria-label={localize('quickInput.removeFromList', 'Remove from list')}
                          className={styles['itemRemove']}
                          data-testid="quick-input-item-remove"
                          onClick={(e) => {
                            e.stopPropagation()
                            removeItem(item)
                          }}
                        >
                          x
                        </span>
                      )}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {locked && quickNavigate && (
        <div id={HINT_ID} className={styles['hint']} data-testid="quick-input-hint">
          {localize(
            'quickInput.quickNavigateHint',
            'Release {modifier} to open · Enter to type a filter',
            { modifier: QUICK_NAVIGATE_MODIFIERS[quickNavigate.modifier].label },
          )}
          {onItemRemove !== undefined && (
            <>
              {' · '}
              {localize(
                'quickInput.quickNavigateRemoveHint',
                '{modifier}+C to close the highlighted item',
                { modifier: QUICK_NAVIGATE_MODIFIERS[quickNavigate.modifier].label },
              )}
            </>
          )}
        </div>
      )}
      {navigationHint !== undefined && navigationHint !== '' && (
        <div className={styles['navigationHint']} data-testid="quick-input-navigation-hint">
          {navigationHint}
        </div>
      )}
    </div>
  )
}

function InputPanel({ state, onClose }: { state: QuickPickState; onClose: () => void }) {
  const [value, setValue] = useState(state.inputValue ?? '')
  const [error, setError] = useState<string | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    inputRef.current?.focus()
  }, [])

  const handleKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter during an IME composition confirms a candidate; don't treat it as
    // submit (which would also swallow the composition and duplicate text).
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter') {
      e.preventDefault()
      const err = state.validateInput?.(value)
      if (err) {
        setError(err)
        return
      }
      state.onInput?.(value)
      onClose()
    } else {
      // The picker's list answers Ctrl+J/K. A plain text prompt has no list to
      // move, so it holds those rather than letting toggle panel (or the Ctrl+K
      // chord) fire behind the dialog. Ctrl+P/N are ordinary global commands;
      // the dispatcher's quickInputVisible branch swallows them while this
      // modal is open, so they never reach Quick Open / New File from here.
      if (ctrlNavigationKey(e) !== undefined) e.preventDefault()
    }
  }

  return (
    <div className={styles['container']} role="dialog" aria-modal data-testid="quick-input">
      {state.inputPrompt && <p className={styles['prompt']}>{state.inputPrompt}</p>}
      <div className={styles['inputRow']}>
        <input
          ref={inputRef}
          className={styles['input']}
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setError(undefined)
          }}
          onKeyDown={handleKey}
          placeholder={state.placeholder}
          aria-label={state.placeholder ?? localize('quickInput.inputBox.ariaLabel', 'Input')}
          aria-invalid={!!error}
          spellCheck={false}
          data-testid="quick-input-field"
        />
      </div>
      <QuickInputProgress busy={state.busy === true} />
      {error && (
        <p className={styles['empty']} style={{ color: '#f14c4c' }}>
          {error}
        </p>
      )}
    </div>
  )
}

/** Renders the Quick Pick or Input Box body depending on `state.type`. */
export function QuickInputPanel({
  state,
  onClose,
  renderIcon,
  renderStatusIcon,
  renderTitleButton,
  targetDocument,
  navigation,
  onNavigationHandle,
}: QuickInputPanelProps) {
  return state.type === 'pick' ? (
    <QuickPickPanel
      state={state}
      onClose={onClose}
      renderIcon={renderIcon}
      renderStatusIcon={renderStatusIcon}
      renderTitleButton={renderTitleButton}
      targetDocument={targetDocument}
      navigation={navigation}
      onNavigationHandle={onNavigationHandle}
    />
  ) : (
    <InputPanel state={state} onClose={onClose} />
  )
}
