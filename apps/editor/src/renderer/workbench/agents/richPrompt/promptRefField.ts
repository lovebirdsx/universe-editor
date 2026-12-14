/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  CodeMirror counterpart of PromptRefTracker: a StateField maps the tracked
 *  @/# pill ranges across edits. The raw display text stays in the document, so
 *  submission still slices the same offsets; only the pill decoration and its
 *  bookkeeping live here.
 *
 *  Undo/redo follow the same contract as the Monaco tracker: undo suspends a
 *  pill whose text the inverse edit removed, redo re-mounts one when the change
 *  brings its snapshot back. A plain edit drops the redo branch for good.
 *--------------------------------------------------------------------------------------------*/

import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
  type Transaction,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import type { PromptRef } from '../../../services/acp/promptRef.js'

export interface PromptRefEntry {
  readonly ref: PromptRef
  readonly from: number
  readonly to: number
  /** The exact display text inserted; a range whose text drifts from this is dead. */
  readonly snapshot: string
}

interface SuspendedRef {
  readonly ref: PromptRef
  readonly snapshot: string
}

export interface PromptRefFieldState {
  readonly entries: readonly PromptRefEntry[]
  readonly suspended: readonly SuspendedRef[]
}

const EMPTY_STATE: PromptRefFieldState = { entries: [], suspended: [] }

/** Replace every tracked pill (draft restore / submit clear). */
export const replacePromptRefs = StateEffect.define<readonly PromptRefEntry[] | null>()
/** Add one pill; positions are in the transaction's new document. */
export const addPromptRef = StateEffect.define<PromptRefEntry>()

const PILL = Decoration.mark({ class: 'acp-prompt-ref-pill' })

function mapEntry(entry: PromptRefEntry, tr: Transaction): PromptRefEntry | null {
  const from = tr.changes.mapPos(entry.from, 1)
  const to = tr.changes.mapPos(entry.to, -1)
  if (to <= from) return null
  if (tr.newDoc.sliceString(from, to) !== entry.snapshot) return null
  return { ref: entry.ref, from, to, snapshot: entry.snapshot }
}

/**
 * Redo re-inserts the pill's display text in the same change that carries the
 * surrounding text. Mirror the Monaco tracker: look for each suspended snapshot
 * inside the inserted chunks, preferring the longest at a given offset so
 * `@main.ts` does not claim the prefix of `@main.tsx`.
 */
function restoreSuspended(
  tr: Transaction,
  suspended: readonly SuspendedRef[],
): { entries: PromptRefEntry[]; suspended: SuspendedRef[] } {
  if (suspended.length === 0 || !tr.docChanged) {
    return { entries: [], suspended: [...suspended] }
  }
  const pending = [...suspended]
  const entries: PromptRefEntry[] = []
  tr.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted: Text) => {
    const text = inserted.toString()
    if (text.length === 0) return
    let searchFrom = 0
    while (searchFrom < text.length) {
      let bestIndex = -1
      let at = -1
      for (let i = 0; i < pending.length; i++) {
        const candidate = pending[i]!
        const found = text.indexOf(candidate.snapshot, searchFrom)
        if (found < 0) continue
        const better =
          bestIndex < 0 ||
          found < at ||
          (found === at && candidate.snapshot.length > pending[bestIndex]!.snapshot.length)
        if (better) {
          bestIndex = i
          at = found
        }
      }
      if (bestIndex < 0) break
      const [candidate] = pending.splice(bestIndex, 1)
      if (candidate === undefined) break
      const from = fromB + at
      const to = from + candidate.snapshot.length
      if (tr.newDoc.sliceString(from, to) === candidate.snapshot) {
        entries.push({ ref: candidate.ref, from, to, snapshot: candidate.snapshot })
      } else {
        pending.push(candidate)
      }
      searchFrom = at + candidate.snapshot.length
    }
  })
  return { entries, suspended: pending }
}

const promptRefFieldState = StateField.define<PromptRefFieldState>({
  create: () => EMPTY_STATE,
  update(value, tr) {
    let entries: readonly PromptRefEntry[] = value.entries
    let suspended: readonly SuspendedRef[] = value.suspended

    if (tr.docChanged) {
      const isUndo = tr.isUserEvent('undo')
      const isRedo = tr.isUserEvent('redo')
      if (isRedo) {
        const alive: PromptRefEntry[] = []
        for (const entry of entries) {
          const mapped = mapEntry(entry, tr)
          if (mapped !== null) alive.push(mapped)
        }
        const restored = restoreSuspended(tr, suspended)
        entries = [...alive, ...restored.entries]
        suspended = restored.suspended
      } else if (isUndo) {
        const alive: PromptRefEntry[] = []
        const nextSuspended: SuspendedRef[] = [...suspended]
        for (const entry of entries) {
          const mapped = mapEntry(entry, tr)
          if (mapped !== null) alive.push(mapped)
          else nextSuspended.push({ ref: entry.ref, snapshot: entry.snapshot })
        }
        entries = alive
        suspended = nextSuspended
      } else {
        const next: PromptRefEntry[] = []
        for (const entry of entries) {
          const mapped = mapEntry(entry, tr)
          if (mapped !== null) next.push(mapped)
        }
        entries = next
        // A plain edit closes the redo branch.
        suspended = []
      }
    }

    for (const effect of tr.effects) {
      if (effect.is(replacePromptRefs)) {
        entries = effect.value === null ? [] : effect.value
        suspended = []
      } else if (effect.is(addPromptRef)) {
        const entry = effect.value
        if (
          entry.to > entry.from &&
          entry.to <= tr.newDoc.length &&
          tr.newDoc.sliceString(entry.from, entry.to) === entry.snapshot
        ) {
          entries = [...entries, entry]
        }
      }
    }

    if (entries === value.entries && suspended === value.suspended) return value
    const sorted = [...entries].sort((a, b) => a.from - b.from)
    return { entries: sorted, suspended }
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value: PromptRefFieldState): DecorationSet => {
      if (value.entries.length === 0) return Decoration.none
      return Decoration.set(
        value.entries.map((entry) => PILL.range(entry.from, entry.to)),
        true,
      )
    }),
})

export function readPromptRefs(state: EditorState): readonly PromptRefEntry[] {
  return state.field(promptRefFieldState, false)?.entries ?? []
}

interface BrokenRange {
  readonly from: number
  readonly to: number
}

/**
 * A plain user edit that damages a pill drops its entry in the state field but
 * cannot edit the document. Mirror PromptRefTracker.reconcile by deleting the
 * orphaned display fragment once the update settles, so stale `@`/`#` text is
 * neither shown nor submitted.
 */
function brokenRangesFor(update: ViewUpdate): BrokenRange[] {
  const oldEntries = readPromptRefs(update.startState)
  if (oldEntries.length === 0) return []
  const newEntries = readPromptRefs(update.state)
  const broken: BrokenRange[] = []
  for (const entry of oldEntries) {
    if (newEntries.some((candidate) => candidate.ref === entry.ref)) continue
    const from = update.changes.mapPos(entry.from, 1)
    const to = update.changes.mapPos(entry.to, -1)
    if (to <= from) continue
    if (update.state.sliceDoc(from, to) === entry.snapshot) continue
    broken.push({ from, to })
  }
  return broken
}

class PromptRefCleanupPlugin {
  private pending: BrokenRange[] = []
  private scheduled = false

  constructor(private readonly view: EditorView) {}

  update(update: ViewUpdate): void {
    if (this.pending.length > 0 && update.docChanged) {
      this.pending = this.pending
        .map((range) => ({
          from: update.changes.mapPos(range.from, -1),
          to: update.changes.mapPos(range.to, 1),
        }))
        .filter((range) => range.to > range.from)
    }
    if (!update.docChanged) return
    const userEdit = update.transactions.some(
      (tr) => tr.isUserEvent('input') || tr.isUserEvent('delete'),
    )
    if (!userEdit) return
    const broken = brokenRangesFor(update)
    if (broken.length === 0) return
    const merged = [...this.pending, ...broken].sort((a, b) => a.from - b.from)
    const pending: BrokenRange[] = []
    for (const range of merged) {
      const last = pending[pending.length - 1]
      if (last !== undefined && range.from < last.to) continue
      pending.push(range)
    }
    this.pending = pending
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => this.flush())
  }

  private flush(): void {
    this.scheduled = false
    if ((this.view as unknown as { destroyed?: boolean }).destroyed === true) return
    const pending = this.pending
    this.pending = []
    if (pending.length === 0) return
    const docLength = this.view.state.doc.length
    const changes = pending
      .filter((range) => range.from >= 0 && range.to <= docLength && range.to > range.from)
      .map((range) => ({ from: range.from, to: range.to, insert: '' }))
    if (changes.length === 0) return
    try {
      this.view.dispatch({ changes, userEvent: 'delete' })
    } catch {
      // View disposed between scheduling and flush.
    }
  }

  destroy(): void {
    this.pending = []
  }
}

export const promptRefField: Extension = [
  promptRefFieldState,
  ViewPlugin.fromClass(PromptRefCleanupPlugin),
]
