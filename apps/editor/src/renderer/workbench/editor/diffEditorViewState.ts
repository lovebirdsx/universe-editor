/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  wireDiffEditorViewState — shared cursor/scroll persistence for Monaco diff
 *  editors, backed by EditorViewStateCache. Used by both the generic DiffEditor
 *  (git diff, Explorer compare) and the SwarmDiffEditor so that switching a diff
 *  tab away and back restores the exact scroll position — one mechanism, not two.
 *
 *  Save/restore is keyed by `${groupId}:${resourceKey}`. Pass `sharedCursorUri`
 *  to additionally mirror the modified-side cursor under a plain file URI, so a
 *  switch between a diff and the plain file editor for the same file carries the
 *  cursor over. Swarm diffs omit it: their sides are depot snapshots that drift
 *  from the local working copy, so a shared cursor would land on the wrong line.
 *--------------------------------------------------------------------------------------------*/

import { toDisposable, type IDisposable } from '@universe-editor/platform'
import type { monaco } from './monaco/MonacoLoader.js'
import type { RevealModifiedSelection } from '../../services/editor/DiffEditorRegistry.js'
import { EditorViewStateCache } from '../../services/editor/EditorViewStateCache.js'
import { applyEditorSelection } from '../../services/editor/revealEditorPosition.js'

export interface DiffViewStateOptions {
  /** The editor group id; when undefined, persistence is disabled (no-op). */
  readonly groupId: number | undefined
  /** Stable identity for this diff (usually `input.resource.toString()`). */
  readonly resourceKey: string
  /** Optional file URI to share the modified-side cursor across editor types. */
  readonly sharedCursorUri?: string
  /** A pending open still needs its real content before this session can settle. */
  readonly awaitingContent?: boolean
}

export interface DiffEditorViewStateWiring extends IDisposable {
  revealModifiedSelection: RevealModifiedSelection
  /** A pending open's real content has arrived (or its fetch settled without changing it). */
  contentReady(contentChanged: boolean): void
}

/**
 * Wire save/restore of the diff editor's view state. Returns a disposable that
 * flushes the current state and detaches all listeners; dispose it *before* the
 * Monaco instance so the final flush can still read a live editor.
 */
export function wireDiffEditorViewState(
  ed: monaco.editor.IStandaloneDiffEditor,
  options: DiffViewStateOptions,
): DiffEditorViewStateWiring {
  const { groupId, resourceKey, sharedCursorUri } = options
  let contentReady = !options.awaitingContent
  let settled = false
  // A placeholder's initial cursor/scroll events are not a user's reading
  // position. Persisting them before the opening settles would make the next
  // open restore the top and skip the first-change reveal.
  let canPersist = false

  const flushViewState = (): void => {
    if (!canPersist || groupId === undefined) return
    const state = ed.saveViewState()
    if (state) EditorViewStateCache.save(groupId, resourceKey, state)
    // Share the modified-side cursor under the real file URI so a switch to the
    // plain file editor for the same file lands on it. The original side is old
    // content, so it never drives the shared cursor.
    if (sharedCursorUri !== undefined) {
      const pos = ed.getModifiedEditor().getPosition()
      if (pos) {
        EditorViewStateCache.saveCursor(groupId, sharedCursorUri, {
          lineNumber: pos.lineNumber,
          column: pos.column,
        })
      }
    }
  }

  // Snapshot the shared cursor up front, for the same reason as the view state
  // below: the flush listeners fire while this editor initialises — most
  // reliably from the restoreViewState() call inside onDidUpdateDiff, which
  // synchronously moves the cursor to the diff's own restored position — and
  // would overwrite the fresher position the file editor left in the cache
  // before applySharedCursor gets to read it (re-opening an existing diff tab
  // then no longer follows the file editor's cursor).
  const sharedCursor =
    groupId !== undefined && sharedCursorUri !== undefined
      ? EditorViewStateCache.loadCursor(groupId, sharedCursorUri)
      : undefined

  // Apply the cursor another editor (the plain file editor) left for the same
  // file to the modified side. Returns whether it moved the cursor.
  const applySharedCursor = (): boolean => {
    if (!sharedCursor) return false
    const modified = ed.getModifiedEditor()
    const cur = modified.getPosition()
    if (cur && cur.lineNumber === sharedCursor.lineNumber && cur.column === sharedCursor.column) {
      return false
    }
    modified.setPosition(sharedCursor)
    modified.revealLineInCenter(sharedCursor.lineNumber)
    return true
  }

  // Snapshot the persisted view state up front. The cursor/scroll listeners
  // registered below fire synchronously while Monaco initialises the fresh
  // models, overwriting the cache with a top-of-file state before the diff is
  // even computed — so re-loading from the cache inside onDidUpdateDiff would
  // read that bogus state and skip the first-change reveal. Capture the
  // original saved state and re-apply that exact value instead.
  const savedViewState =
    groupId !== undefined
      ? (EditorViewStateCache.load(groupId, resourceKey) as
          | monaco.editor.IDiffEditorViewState
          | undefined)
      : undefined

  if (contentReady && savedViewState) ed.restoreViewState(savedViewState)

  const modified = ed.getModifiedEditor()
  let pending: { apply(): void; cancel(): void } | undefined
  let disposed = false
  let updateDiffSub: IDisposable | undefined

  // An open settles once: restore wins, then a fresher shared cursor, then an
  // explicit selection; only a fresh view may fall back to revealing the first
  // change. revealFirstDiff() waits for diff computation and layout internally.
  const finish = (allowReveal: boolean): void => {
    if (disposed || settled || !contentReady) return
    const changes = allowReveal ? ed.getLineChanges() : []
    if (changes === null) return
    if (savedViewState) ed.restoreViewState(savedViewState)
    // A more recent cursor from the plain file editor wins over the diff's own
    // (stale) viewState and over the default first-change reveal.
    const applied = applySharedCursor()
    if (pending) pending.apply()
    else if (allowReveal && !savedViewState && !applied && changes.length > 0) {
      ed.revealFirstDiff()
    }
    settled = true
    canPersist = true
    updateDiffSub?.dispose()
    updateDiffSub = undefined
  }

  updateDiffSub = ed.onDidUpdateDiff(() => {
    if (disposed || settled || !contentReady) return
    finish(true)
  })

  const original = ed.getOriginalEditor()
  const subs = [
    original.onDidChangeCursorPosition(flushViewState),
    modified.onDidChangeCursorPosition(flushViewState),
    original.onDidScrollChange(flushViewState),
    modified.onDidScrollChange(flushViewState),
  ]

  return {
    contentReady(contentChanged): void {
      if (disposed) return
      contentReady = true
      if (!contentChanged) finish(false)
    },
    revealModifiedSelection(selection, request): void {
      if (disposed || request.isDisposed) {
        request.dispose()
        return
      }
      const apply = (): void => {
        if (request.isDisposed) return
        try {
          applyEditorSelection(modified, selection, { focus: false })
        } finally {
          request.dispose()
        }
      }
      if (settled) {
        apply()
      } else {
        pending?.cancel()
        const next = { apply, cancel: () => request.dispose() }
        pending = next
        request.add(
          toDisposable(() => {
            if (pending === next) pending = undefined
          }),
        )
      }
    },
    dispose(): void {
      disposed = true
      pending?.cancel()
      flushViewState()
      updateDiffSub?.dispose()
      updateDiffSub = undefined
      for (const s of subs) s.dispose()
    },
  }
}
