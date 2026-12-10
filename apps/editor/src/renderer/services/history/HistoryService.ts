/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  HistoryService — back/forward navigation history. Pure renderer state; no
 *  persistence (matches vscode). Records are inserted via `record()` from the
 *  active-editor autorun, the FileEditor Monaco cursor listener, and the
 *  code-editor open handler (jump origins/targets). With Vim mode on, the
 *  contribution also inserts *view* entries via `recordView()`, so Ctrl+O /
 *  Ctrl+I walk editor positions and view focus as one jump list.
 *  `goBack`/`goForward` fire `onWillNavigate` before touching the stack, then
 *  return the entry and open a short *suppression window* keyed to the target
 *  resource: a single navigation fires several records for that resource (the
 *  synchronous active-editor change plus the debounced cursor flush ~250ms
 *  later), and all of them must be ignored — otherwise the trailing flush would
 *  clear the freshly-built forward stack. Windows are tracked per resource (a
 *  second navigation can land inside the first one's window); the navigation
 *  action calls `settleNavigation` once the reveal completes to extend the
 *  target's window past a slow editor mount. A record for a *different*
 *  resource inside a window is genuine user navigation and passes through
 *  (closing every open window). Stack depth is bounded; consecutive same-line
 *  entries on the same file collapse into one, except for explicit jumps.
 *
 *  Direction asymmetry: goBack runs the flush first and *rebuilds* `_forward`
 *  from the popped entries afterwards, so a record fired by the flush cannot
 *  break it. goForward instead snapshots `_forward` before firing: the flush's
 *  record clears the stack, and that side effect must not cancel the user's
 *  forward intent.
 *--------------------------------------------------------------------------------------------*/

import {
  Disposable,
  Emitter,
  IHistoryService,
  IUriIdentityService,
  InstantiationType,
  registerSingleton,
  type IHistoryEntry,
  type IHistoryNavigateOptions,
  type IHistorySelection,
  type IHistoryStackEntry,
  type IHistoryViewEntry,
  URI,
} from '@universe-editor/platform'

const MAX_DEPTH = 50

// How long after a goBack/goForward we keep swallowing records for the target
// resource. Must outlast the cursor listener's debounce (250ms) plus the
// editor (re)open + setPosition round-trip, so the trailing flush lands inside
// the window and does not clear the forward stack.
const SUPPRESS_WINDOW_MS = 1000

// Extra life granted by settleNavigation once the reveal completes. Must exceed
// HistoryContribution's 250ms cursor debounce so the flush the reveal itself
// triggers still lands inside the window.
const SUPPRESS_SETTLE_MS = 350

type EditorEntryInput = Omit<IHistoryEntry, 'timestamp'>

function isViewEntry(entry: IHistoryStackEntry): entry is IHistoryViewEntry {
  return entry.kind === 'view'
}

function normalizeCount(count: number | undefined): number {
  return typeof count === 'number' && Number.isFinite(count) && count > 1 ? Math.floor(count) : 1
}

function sameFile(
  uriIdentity: IUriIdentityService,
  a: IHistoryEntry,
  b: EditorEntryInput,
): boolean {
  return uriIdentity.isEqual(a.resource, b.resource)
}

/**
 * Collapse `newer` onto `older` (same file + line) — merge per field: a record
 * lacking a field must not wipe what the older entry carries. A placeholder
 * record (no selection) would otherwise drop the position a jump record just
 * wrote, and a cursor record (no typeId) would drop the typeId/serialized the
 * placeholder needs to rebuild the input.
 */
function mergeEditorPair(older: IHistoryEntry, newer: EditorEntryInput): IHistoryEntry {
  return {
    ...newer,
    ...(newer.selection === undefined &&
      older.selection !== undefined && { selection: older.selection }),
    ...(newer.typeId === undefined && older.typeId !== undefined && { typeId: older.typeId }),
    ...(newer.serialized === undefined &&
      older.serialized !== undefined && { serialized: older.serialized }),
    ...(newer.editorId === undefined &&
      older.editorId !== undefined && { editorId: older.editorId }),
    ...(newer.groupId === undefined && older.groupId !== undefined && { groupId: older.groupId }),
    timestamp: Date.now(),
  }
}

function sameLine(a: IHistoryEntry, b: EditorEntryInput): boolean {
  const as = a.selection
  const bs = b.selection
  if (as === bs) return true
  // Treat "no selection" as matching any line on the same file — lets a cursor
  // record upgrade an initial placeholder without growing the stack.
  if (!as || !bs) return true
  return as.startLine === bs.startLine
}

function sameSelection(a: IHistorySelection, b: IHistorySelection): boolean {
  return (
    a.startLine === b.startLine &&
    a.startColumn === b.startColumn &&
    a.endLine === b.endLine &&
    a.endColumn === b.endColumn
  )
}

export class HistoryService extends Disposable implements IHistoryService {
  declare readonly _serviceBrand: undefined

  private readonly _back: IHistoryStackEntry[] = []
  private readonly _forward: IHistoryStackEntry[] = []
  private readonly _jumpEntries = new WeakSet<EditorEntryInput>()
  private _openingTarget: URI | undefined
  // Resources we are currently navigating to (via goBack/goForward), each with
  // the wall-clock deadline until which records for it are swallowed. A single
  // navigation produces multiple records for its target; all are ignored until
  // the deadline. A second navigation inside the first one's window adds its
  // own target without disturbing the first. A record for a resource that is
  // NOT suppressed is real user navigation — it closes every open window and
  // records normally.
  private readonly _suppressed = new Map<string, number>()

  private readonly _onDidChange = this._register(new Emitter<void>())
  readonly onDidChange = this._onDidChange.event

  private readonly _onWillNavigate = this._register(new Emitter<void>())
  readonly onWillNavigate = this._onWillNavigate.event

  constructor(@IUriIdentityService private readonly _uriIdentity: IUriIdentityService) {
    super()
  }

  openJumpTarget<T>(resource: URI, open: () => T): T {
    const previous = this._openingTarget
    this._openingTarget = resource
    try {
      return open()
    } finally {
      this._openingTarget = previous
    }
  }

  record(entry: EditorEntryInput): void {
    const reviveResource =
      entry.resource instanceof URI ? entry.resource : (URI.revive(entry.resource) as URI)
    if (!reviveResource) return
    if (!entry.selection && this._uriIdentity.isEqual(reviveResource, this._openingTarget)) return
    // Closing a failed destination reactivates the tab we are still on in history.
    // A placeholder for that same stop must not invalidate Forward.
    const current = this._back.at(-1)
    if (
      !entry.selection &&
      this._forward.length &&
      current &&
      !isViewEntry(current) &&
      this._canMerge(current, entry)
    )
      return
    const key = reviveResource.toString()
    const deadline = this._suppressed.get(key)
    if (deadline !== undefined) {
      if (Date.now() <= deadline) {
        // A record for the navigation target inside the window — swallow it so
        // the trailing cursor flush cannot clear the forward stack.
        return
      }
      this._suppressed.delete(key)
    }
    if (this._suppressed.size > 0) {
      // A record for any unsuppressed resource (or an expired window) is real
      // user navigation: stop suppressing everything.
      this._suppressed.clear()
    }
    this._appendEditor({ ...entry, resource: reviveResource, selection: entry.selection })
    this._finishRecord()
  }

  recordJump(
    origin: EditorEntryInput & { selection: IHistorySelection },
    target: EditorEntryInput & { selection: IHistorySelection },
  ): void {
    if (
      this._uriIdentity.isEqual(origin.resource, target.resource) &&
      origin.editorId === target.editorId &&
      origin.groupId === target.groupId &&
      sameSelection(origin.selection, target.selection)
    )
      return
    this._suppressed.clear()
    this._appendEditor(origin, true)
    this._appendEditor(target, true)
    this._finishRecord()
  }

  private _appendEditor(next: EditorEntryInput, jump = false): void {
    const top = this._back[this._back.length - 1]
    if (top && !isViewEntry(top) && this._canMerge(top, next)) {
      this._back[this._back.length - 1] = this._merge(top, next, jump)
      return
    }
    const entry = { ...next, timestamp: Date.now() }
    if (jump) this._jumpEntries.add(entry)
    this._back.push(entry)
    if (this._back.length > MAX_DEPTH) this._back.shift()
  }

  private _finishRecord(): void {
    this._forward.length = 0
    this._onDidChange.fire()
  }

  private _canMerge(older: IHistoryEntry, newer: EditorEntryInput): boolean {
    if (!sameFile(this._uriIdentity, older, newer)) return false
    if (
      older.editorId !== undefined &&
      newer.editorId !== undefined &&
      older.editorId !== newer.editorId
    )
      return false
    if (
      older.groupId !== undefined &&
      newer.groupId !== undefined &&
      older.groupId !== newer.groupId
    )
      return false
    if (
      older.selection &&
      newer.selection &&
      (this._jumpEntries.has(older) || this._jumpEntries.has(newer))
    ) {
      return sameSelection(older.selection, newer.selection)
    }
    return sameLine(older, newer)
  }

  private _merge(older: IHistoryEntry, newer: EditorEntryInput, jump = false): IHistoryEntry {
    const merged = mergeEditorPair(older, newer)
    if (jump || this._jumpEntries.has(older) || this._jumpEntries.has(newer)) {
      this._jumpEntries.add(merged)
    }
    return merged
  }

  updateCurrent(resource: URI, selection: IHistorySelection, groupId?: number): void {
    if (groupId === undefined) {
      this._rewriteCurrent(
        this._findCurrent(resource, () => true),
        selection,
      )
      return
    }
    // Split / auxiliary-window copies of one file each have their own stop;
    // a sub-threshold move in one must not slide the other's position.
    const sameGroup = this._findCurrent(resource, (entry) => entry.groupId === groupId)
    if (sameGroup !== -1) {
      this._rewriteCurrent(sameGroup, selection)
      return
    }
    // Entries recorded before group identity was tracked belong to no window.
    const ungrouped = this._findCurrent(resource, (entry) => entry.groupId === undefined)
    if (ungrouped !== -1) {
      this._rewriteCurrent(ungrouped, selection, groupId)
      return
    }
    // Only stops recorded in other groups exist: slide the newest one but keep
    // its group — that window is still where GoBack/GoForward should land.
    this._rewriteCurrent(
      this._findCurrent(resource, () => true),
      selection,
    )
  }

  private _findCurrent(resource: URI, predicate: (entry: IHistoryEntry) => boolean): number {
    for (let i = this._back.length - 1; i >= 0; i--) {
      const entry = this._back[i]
      if (
        entry &&
        !isViewEntry(entry) &&
        this._uriIdentity.isEqual(entry.resource, resource) &&
        predicate(entry)
      ) {
        return i
      }
    }
    return -1
  }

  private _rewriteCurrent(index: number, selection: IHistorySelection, groupId?: number): void {
    const entry = this._back[index]
    if (!entry || isViewEntry(entry)) return
    const updated: IHistoryEntry = {
      ...entry,
      selection,
      ...(groupId !== undefined && { groupId }),
      timestamp: Date.now(),
    }
    if (this._jumpEntries.has(entry)) this._jumpEntries.add(updated)
    this._back[index] = updated
    this._onDidChange.fire()
  }

  recordView(viewId: string): void {
    const top = this._back[this._back.length - 1]
    // Landing on the view goForward just restored re-records it; clearing the
    // forward stack there would break the next Ctrl+I.
    if (top && isViewEntry(top) && top.viewId === viewId) return
    // One entry per view: drop the older occurrence so bouncing between the
    // editor and a view does not grow the stack. Suppression windows stay —
    // a navigation target's late cursor flush must still be swallowed.
    const back = this._compact(this._back, (e) => isViewEntry(e) && e.viewId === viewId)
    back.push({ kind: 'view', viewId, timestamp: Date.now() })
    if (back.length > MAX_DEPTH) back.splice(0, back.length - MAX_DEPTH)
    this._back.splice(0, this._back.length, ...back)
    if (this._forward.length > 0) this._forward.length = 0
    this._onDidChange.fire()
  }

  removeViewEntries(): void {
    const back = this._compact(this._back, isViewEntry)
    const forward = this._forward.filter((e) => !isViewEntry(e))
    if (back.length === this._back.length && forward.length === this._forward.length) return
    this._back.splice(0, this._back.length, ...back)
    this._forward.splice(0, this._forward.length, ...forward)
    this._onDidChange.fire()
  }

  goBack(options?: IHistoryNavigateOptions): IHistoryStackEntry | undefined {
    // Fire before the depth check: listeners flush a pending debounced cursor
    // record here, so a significant move made moments ago becomes the "current"
    // entry and this pop returns to the real origin instead of losing it.
    this._onWillNavigate.fire()
    const isStale = options?.isStale
    const targetIndex = this._findLanding(
      this._back,
      this._back.length - 2,
      normalizeCount(options?.count),
      isStale,
    )
    if (targetIndex === undefined) return undefined
    for (let i = this._back.length - 1; i > targetIndex; i--) {
      const e = this._back[i]
      if (e && !isStale?.(e)) this._forward.push(e)
    }
    this._back.length = targetIndex + 1
    if (this._forward.length > MAX_DEPTH) {
      this._forward.splice(0, this._forward.length - MAX_DEPTH)
    }
    return this._land(this._back[targetIndex])
  }

  goForward(options?: IHistoryNavigateOptions): IHistoryStackEntry | undefined {
    // onWillNavigate listeners flush a pending cursor move / view focus into
    // the back stack. That record clears `_forward` by design (a record is user
    // navigation), but here it is a side effect of preparing this very
    // navigation — it must not cancel the forward intent. Snapshot the stack
    // first; goBack does not need this because it rebuilds `_forward` after the
    // event.
    const forward = this._forward.slice()
    this._onWillNavigate.fire()
    const isStale = options?.isStale
    const targetIndex = this._findLanding(
      forward,
      forward.length - 1,
      normalizeCount(options?.count),
      isStale,
    )
    if (targetIndex === undefined) return undefined
    for (let i = forward.length - 1; i >= targetIndex; i--) {
      const e = forward[i]
      if (e && !isStale?.(e)) this._back.push(e)
    }
    // Mutate in place so getForwardStack() keeps returning the same array.
    this._forward.splice(0, this._forward.length, ...forward.slice(0, targetIndex))
    if (this._back.length > MAX_DEPTH) this._back.splice(0, this._back.length - MAX_DEPTH)
    return this._land(this._back[this._back.length - 1])
  }

  /**
   * Index of the `count`-th live entry walking down from `from`, or of the
   * furthest one when fewer exist. Stale entries do not consume the count;
   * undefined means there is nowhere to go and nothing may be mutated.
   */
  private _findLanding(
    stack: readonly IHistoryStackEntry[],
    from: number,
    count: number,
    isStale: IHistoryNavigateOptions['isStale'],
  ): number | undefined {
    let found: number | undefined
    let remaining = count
    for (let i = from; i >= 0 && remaining > 0; i--) {
      const e = stack[i]
      if (!e || isStale?.(e)) continue
      found = i
      remaining--
    }
    return found
  }

  private _land(target: IHistoryStackEntry | undefined): IHistoryStackEntry | undefined {
    if (target && !isViewEntry(target)) this._suppress(target.resource)
    this._onDidChange.fire()
    return target
  }

  /**
   * Drop the matching entries and fold editor entries that become adjacent on
   * the same file + line, as `record()` would have done had they arrived in a
   * row.
   */
  private _compact(
    list: readonly IHistoryStackEntry[],
    drop: (entry: IHistoryStackEntry) => boolean,
  ): IHistoryStackEntry[] {
    const out: IHistoryStackEntry[] = []
    for (const entry of list) {
      if (drop(entry)) continue
      const last = out[out.length - 1]
      if (last && !isViewEntry(last) && !isViewEntry(entry) && this._canMerge(last, entry)) {
        out[out.length - 1] = this._merge(last, entry)
        continue
      }
      out.push(entry)
    }
    return out
  }

  private _suppress(resource: URI): void {
    this._suppressed.set(resource.toString(), Date.now() + SUPPRESS_WINDOW_MS)
  }

  settleNavigation(resource: URI): void {
    const key = resource.toString()
    const deadline = this._suppressed.get(key)
    if (deadline !== undefined) {
      // Extend, never shorten: a fast reveal must not replace the 1000ms window
      // with the shorter settle window.
      this._suppressed.set(key, Math.max(deadline, Date.now() + SUPPRESS_SETTLE_MS))
    }
  }

  canGoBack(): boolean {
    return this._back.length >= 2
  }

  canGoForward(): boolean {
    return this._forward.length > 0
  }

  getBackStack(): readonly IHistoryStackEntry[] {
    return this._back
  }

  getForwardStack(): readonly IHistoryStackEntry[] {
    return this._forward
  }

  clear(): void {
    if (this._back.length === 0 && this._forward.length === 0) return
    this._back.length = 0
    this._forward.length = 0
    this._suppressed.clear()
    this._onDidChange.fire()
  }
}

export type { IHistorySelection }

registerSingleton(IHistoryService, HistoryService, InstantiationType.Eager)
