/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Adapter for Monaco's `createDecorationsCollection()` API, which the Vim
 *  search/yank/flash painters reuse unchanged. CM6 forbids dispatching from an
 *  update listener, and the Vim controller reacts to content changes from
 *  inside one, so a dispatch that would land mid-update is deferred to a
 *  microtask instead of throwing.
 *--------------------------------------------------------------------------------------------*/

import {
  RangeSet,
  StateEffect,
  StateField,
  type Range,
  type TransactionSpec,
} from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import type { monaco } from '../../editor/monaco/MonacoLoader.js'

interface ExternalDecorations {
  readonly sets: ReadonlyMap<number, RangeSet<Decoration>>
}

const setExternalDecorations = StateEffect.define<{
  readonly id: number
  readonly decorations: RangeSet<Decoration> | null
}>()

const externalDecorationsField = StateField.define<ExternalDecorations>({
  create: () => ({ sets: new Map() }),
  update(value, tr) {
    let sets: ReadonlyMap<number, RangeSet<Decoration>> = value.sets
    if (tr.docChanged) {
      const mappedSets = new Map<number, RangeSet<Decoration>>()
      for (const [id, set] of value.sets) {
        const mapped = set.map(tr.changes)
        if (mapped.size > 0) mappedSets.set(id, mapped)
      }
      sets = mappedSets
    }
    for (const effect of tr.effects) {
      if (!effect.is(setExternalDecorations)) continue
      if (sets === value.sets) sets = new Map(value.sets)
      const next = new Map(sets)
      if (effect.value.decorations === null) next.delete(effect.value.id)
      else next.set(effect.value.id, effect.value.decorations)
      sets = next
    }
    return sets === value.sets ? value : { sets }
  },
  provide: (field) =>
    EditorView.decorations.from(field, (value: ExternalDecorations) => {
      const sets = [...value.sets.values()]
      if (sets.length === 0) return Decoration.none
      if (sets.length === 1) return sets[0]!
      return RangeSet.join(sets)
    }),
})

let nextCollectionId = 1

interface UpdateInternals {
  updateState?: number
  destroyed?: boolean
}

function isViewDestroyed(view: EditorView): boolean {
  return (view as unknown as UpdateInternals).destroyed === true
}

/**
 * Build the transaction at dispatch time (not call time), so a deferred edit
 * maps against the current document instead of a stale RangeSet.
 */
function safeDispatch(view: EditorView, buildSpec: () => TransactionSpec): void {
  if (isViewDestroyed(view)) return
  const internals = view as unknown as UpdateInternals
  // 0 = idle. Anything else means an update/measure pass is in progress and a
  // synchronous dispatch would throw. CM6 resets this before update listeners,
  // so the catch below also covers listeners that dispatch mid-update.
  if (internals.updateState === 0) {
    try {
      view.dispatch(buildSpec())
      return
    } catch {
      // fall through to the deferred retry
    }
  }
  queueMicrotask(() => {
    if (isViewDestroyed(view)) return
    try {
      view.dispatch(buildSpec())
    } catch {
      // The view was torn down or is still mid-update; decorations are
      // transient paint state, so dropping this update is safe.
    }
  })
}

function toOffset(view: EditorView, lineNumber: number, column: number): number {
  const doc = view.state.doc
  const lineNo = Math.max(1, Math.min(doc.lines, lineNumber))
  const line = doc.line(lineNo)
  const col = Math.max(1, Math.min(line.length + 1, column))
  return line.from + col - 1
}

function buildRanges(
  view: EditorView,
  decorations: readonly monaco.editor.IModelDeltaDecoration[],
): readonly Range<Decoration>[] {
  const ranges: Range<Decoration>[] = []
  for (const decoration of decorations) {
    const from = toOffset(view, decoration.range.startLineNumber, decoration.range.startColumn)
    const to = toOffset(view, decoration.range.endLineNumber, decoration.range.endColumn)
    if (to <= from) continue
    const className = decoration.options.inlineClassName
    if (className === undefined || className === null || className.length === 0) continue
    ranges.push(Decoration.mark({ class: className }).range(from, to))
  }
  return ranges
}

export function createPromptDecorationsCollection(
  view: EditorView,
): monaco.editor.IEditorDecorationsCollection {
  const id = nextCollectionId++
  const collection: monaco.editor.IEditorDecorationsCollection = {
    onDidChange: () => ({ dispose: () => undefined }),
    get length() {
      return view.state.field(externalDecorationsField, false)?.sets.get(id)?.size ?? 0
    },
    getRange: () => null,
    getRanges: () => [],
    has: () => false,
    set: (decorations) => {
      safeDispatch(view, () => ({
        effects: setExternalDecorations.of({
          id,
          decorations: Decoration.set(buildRanges(view, decorations), true),
        }),
      }))
      return []
    },
    append: (decorations) => {
      safeDispatch(view, () => {
        const current = view.state.field(externalDecorationsField, false)?.sets.get(id)
        const added = buildRanges(view, decorations)
        const next =
          current === undefined
            ? Decoration.set(added, true)
            : current.update({ add: added, sort: true })
        return { effects: setExternalDecorations.of({ id, decorations: next }) }
      })
      return []
    },
    clear: () => {
      safeDispatch(view, () => ({
        effects: setExternalDecorations.of({ id, decorations: null }),
      }))
    },
  }
  return collection
}

export const promptExternalDecorations = [externalDecorationsField]
