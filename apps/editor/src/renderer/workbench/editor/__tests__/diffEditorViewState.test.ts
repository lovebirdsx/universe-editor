/*---------------------------------------------------------------------------------------------
 *  Tests for wireDiffEditorViewState's shared-cursor handoff.
 *
 *  The fake diff editor mirrors the real Monaco behaviours the bug depends on:
 *  setPosition / restoreViewState fire the cursor and scroll listeners
 *  synchronously. Re-opening an existing diff tab restores its saved view state
 *  inside onDidUpdateDiff, which flushes the diff's own (stale) cursor into the
 *  shared-cursor cache — clobbering the fresher position the file editor wrote —
 *  before applySharedCursor reads it. The suite pins the fix: the shared cursor
 *  is snapshotted at wiring time, like the view state already was.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { DisposableStore } from '@universe-editor/platform'
import { EditorViewStateCache } from '../../../services/editor/EditorViewStateCache.js'
import { wireDiffEditorViewState } from '../diffEditorViewState.js'
import type { monaco } from '../monaco/MonacoLoader.js'

type Listener = () => void

interface FakePosition {
  lineNumber: number
  column: number
}

interface FakeViewState {
  pos: FakePosition
  scrollTop: number
}

function makeFakeSideEditor() {
  const cursorListeners = new Set<Listener>()
  const scrollListeners = new Set<Listener>()
  let position: FakePosition = { lineNumber: 1, column: 1 }
  const revealed: number[] = []
  return {
    revealed,
    onDidChangeCursorPosition(listener: Listener) {
      cursorListeners.add(listener)
      return { dispose: () => cursorListeners.delete(listener) }
    },
    onDidScrollChange(listener: Listener) {
      scrollListeners.add(listener)
      return { dispose: () => scrollListeners.delete(listener) }
    },
    getPosition: (): FakePosition => ({ ...position }),
    setPosition(pos: FakePosition) {
      position = { ...pos }
      for (const l of [...cursorListeners]) l()
    },
    revealLineInCenter(line: number) {
      revealed.push(line)
    },
    setSelection: vi.fn((range: monaco.IRange) => {
      position = { lineNumber: range.endLineNumber, column: range.endColumn }
      for (const l of [...cursorListeners]) l()
    }),
    revealRangeInCenterIfOutsideViewport: vi.fn(),
    focus: vi.fn(),
    fireScroll() {
      for (const l of [...scrollListeners]) l()
    },
  }
}

function makeFakeDiffEditor() {
  const original = makeFakeSideEditor()
  const modified = makeFakeSideEditor()
  const updateDiffListeners = new Set<Listener>()
  let scrollTop = 0
  let lineChanges: unknown[] = [{}]
  return {
    original,
    modified,
    revealFirstDiffCalls: 0,
    getOriginalEditor: () => original,
    getModifiedEditor: () => modified,
    saveViewState(): FakeViewState {
      return { pos: modified.getPosition(), scrollTop }
    },
    restoreViewState(state: FakeViewState) {
      scrollTop = state.scrollTop
      modified.setPosition(state.pos)
      modified.fireScroll()
    },
    onDidUpdateDiff(listener: Listener) {
      updateDiffListeners.add(listener)
      return { dispose: () => updateDiffListeners.delete(listener) }
    },
    getLineChanges: () => lineChanges,
    setLineChanges(next: unknown[]) {
      lineChanges = next
    },
    revealFirstDiff() {
      this.revealFirstDiffCalls++
    },
    fireUpdateDiff() {
      for (const l of [...updateDiffListeners]) l()
    },
  }
}

type FakeDiffEditor = ReturnType<typeof makeFakeDiffEditor>

function wire(
  ed: FakeDiffEditor,
  groupId: number,
  resourceKey: string,
  sharedCursorUri: string,
  awaitingContent = false,
) {
  return wireDiffEditorViewState(ed as unknown as monaco.editor.IStandaloneDiffEditor, {
    groupId,
    resourceKey,
    sharedCursorUri,
    awaitingContent,
  })
}

const groupId = 1
const fileUri = 'file:///ws/a.txt'
const resourceKey = 'diff:file:///ws/a.txt'
const historicalSelection = { startLineNumber: 18, startColumn: 2, endLineNumber: 18, endColumn: 6 }

afterEach(() => {
  EditorViewStateCache._resetForTests()
})

describe('wireDiffEditorViewState history selection', () => {
  it('applies the full selection after the saved state and shared cursor, without focusing', () => {
    EditorViewStateCache.save(groupId, resourceKey, {
      pos: { lineNumber: 100, column: 1 },
      scrollTop: 800,
    })
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 40, column: 2 })
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri)
    const request = new DisposableStore()
    wiring.revealModifiedSelection(historicalSelection, request)
    expect(ed.modified.getPosition()).toEqual({ lineNumber: 100, column: 1 })

    ed.fireUpdateDiff()
    expect(ed.modified.revealed).toEqual([40])
    expect(ed.modified.setSelection).toHaveBeenCalledOnce()
    expect(ed.modified.setSelection).toHaveBeenCalledWith(historicalSelection)
    expect(ed.modified.revealRangeInCenterIfOutsideViewport).toHaveBeenCalledWith(
      historicalSelection,
    )
    expect(ed.modified.focus).not.toHaveBeenCalled()
    expect(request.isDisposed).toBe(true)
    expect(ed.original.setSelection).not.toHaveBeenCalled()
    wiring.dispose()
  })

  it('skips the first hunk for a pending reveal and applies later requests immediately', () => {
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri)
    wiring.revealModifiedSelection(historicalSelection, new DisposableStore())
    ed.fireUpdateDiff()
    expect(ed.revealFirstDiffCalls).toBe(0)

    const next = { ...historicalSelection, endColumn: 9 }
    wiring.revealModifiedSelection(next, new DisposableStore())
    expect(ed.modified.setSelection).toHaveBeenLastCalledWith(next)
    wiring.dispose()
  })

  it('lets normal first-hunk reveal proceed when the pending request is cancelled', () => {
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri)
    const request = new DisposableStore()
    wiring.revealModifiedSelection(historicalSelection, request)
    request.dispose()
    ed.fireUpdateDiff()

    expect(ed.revealFirstDiffCalls).toBe(1)
    expect(ed.modified.setSelection).not.toHaveBeenCalled()
    wiring.dispose()
  })

  it('disposes a pending request when its mount goes away', () => {
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri)
    const request = new DisposableStore()
    wiring.revealModifiedSelection(historicalSelection, request)
    wiring.dispose()
    ed.fireUpdateDiff()

    expect(request.isDisposed).toBe(true)
    expect(ed.modified.setSelection).not.toHaveBeenCalled()
  })
})

describe('wireDiffEditorViewState pending open', () => {
  it('waits through placeholder diffs and reveals the first change only after content arrives', () => {
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri, true)

    ed.fireUpdateDiff()
    ed.fireUpdateDiff()
    expect(ed.revealFirstDiffCalls).toBe(0)

    wiring.contentReady(true)
    ed.fireUpdateDiff()
    ed.fireUpdateDiff()

    expect(ed.revealFirstDiffCalls).toBe(1)
    wiring.dispose()
  })

  it('settles at the top when the delivered content has no changes', () => {
    const ed = makeFakeDiffEditor()
    ed.setLineChanges([])
    const wiring = wire(ed, groupId, resourceKey, fileUri, true)

    wiring.contentReady(true)
    ed.fireUpdateDiff()
    expect(ed.revealFirstDiffCalls).toBe(0)

    ed.setLineChanges([{}])
    ed.fireUpdateDiff()
    expect(ed.revealFirstDiffCalls).toBe(0)
    wiring.dispose()
  })

  it('does not persist placeholder or pre-diff state', () => {
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri, true)

    ed.modified.fireScroll()
    expect(EditorViewStateCache.load(groupId, resourceKey)).toBeUndefined()

    wiring.contentReady(true)
    ed.modified.fireScroll()
    expect(EditorViewStateCache.load(groupId, resourceKey)).toBeUndefined()

    ed.fireUpdateDiff()
    ed.modified.fireScroll()
    expect(EditorViewStateCache.load(groupId, resourceKey)).toBeDefined()
    wiring.dispose()
  })

  it('defers a saved view state until content arrives', () => {
    const saved = { pos: { lineNumber: 100, column: 1 }, scrollTop: 800 }
    EditorViewStateCache.save(groupId, resourceKey, saved)
    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri, true)

    expect(ed.modified.getPosition()).toEqual({ lineNumber: 1, column: 1 })
    wiring.contentReady(true)
    ed.fireUpdateDiff()

    expect(ed.modified.getPosition()).toEqual(saved.pos)
    expect(ed.revealFirstDiffCalls).toBe(0)
    wiring.dispose()
  })
})

describe('wireDiffEditorViewState shared cursor', () => {
  it('re-open applies the file editor cursor although restoring the view state flushes first', () => {
    // The diff tab was last closed with its cursor at the bottom …
    EditorViewStateCache.save(groupId, resourceKey, {
      pos: { lineNumber: 100, column: 1 },
      scrollTop: 800,
    })
    // … and the file editor has since moved the shared cursor to the top.
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 1, column: 1 })

    const ed = makeFakeDiffEditor()
    wire(ed, groupId, resourceKey, fileUri)
    ed.fireUpdateDiff()

    expect(ed.modified.getPosition()).toEqual({ lineNumber: 1, column: 1 })
    expect(ed.modified.revealed).toEqual([1])
  })

  it('keeps the restored view-state cursor when the shared cursor is not newer', () => {
    EditorViewStateCache.save(groupId, resourceKey, {
      pos: { lineNumber: 100, column: 1 },
      scrollTop: 800,
    })
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 100, column: 1 })

    const ed = makeFakeDiffEditor()
    wire(ed, groupId, resourceKey, fileUri)
    ed.fireUpdateDiff()

    expect(ed.modified.getPosition()).toEqual({ lineNumber: 100, column: 1 })
    expect(ed.modified.revealed).toEqual([])
    expect(ed.revealFirstDiffCalls).toBe(0)
  })

  it('fresh open lands on the file editor cursor and skips the first-diff reveal', () => {
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 42, column: 7 })

    const ed = makeFakeDiffEditor()
    wire(ed, groupId, resourceKey, fileUri)
    ed.fireUpdateDiff()

    expect(ed.modified.getPosition()).toEqual({ lineNumber: 42, column: 7 })
    expect(ed.revealFirstDiffCalls).toBe(0)
  })

  it('layout scroll noise before the first diff does not clobber the shared cursor', () => {
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 5, column: 2 })

    const ed = makeFakeDiffEditor()
    wire(ed, groupId, resourceKey, fileUri)
    // automaticLayout settles while the diff is still computing: the flush
    // listeners run with the cursor still at the top of the fresh model.
    ed.modified.fireScroll()
    ed.fireUpdateDiff()

    expect(ed.modified.getPosition()).toEqual({ lineNumber: 5, column: 2 })
  })

  it('dispose flushes the diff cursor into the shared slot for the way back', () => {
    EditorViewStateCache.saveCursor(groupId, fileUri, { lineNumber: 3, column: 1 })

    const ed = makeFakeDiffEditor()
    const wiring = wire(ed, groupId, resourceKey, fileUri)
    ed.fireUpdateDiff()
    ed.modified.setPosition({ lineNumber: 77, column: 4 })
    wiring.dispose()

    expect(EditorViewStateCache.loadCursor(groupId, fileUri)).toEqual({
      lineNumber: 77,
      column: 4,
    })
  })
})
