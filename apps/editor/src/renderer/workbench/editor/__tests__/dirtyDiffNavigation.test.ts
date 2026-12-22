import { describe, expect, it, vi } from 'vitest'
import type { DirtyDiffRegion } from '../../../contributions/dirtyDiff.js'
import type { monaco } from '../monaco/MonacoLoader.js'
import { jumpToDirtyDiffChange } from '../dirtyDiffNavigation.js'

const regions = [
  { startLine: 40, endLine: 40 },
  { startLine: 80, endLine: 80 },
] as unknown as DirtyDiffRegion[]

function fakeEditor(startLine: number) {
  let line = startLine
  const reveal = vi.fn()
  return {
    editor: {
      getPosition: () => ({ lineNumber: line, column: 1 }),
      setPosition: (position: { lineNumber: number }) => {
        line = position.lineNumber
      },
      revealLineInCenterIfOutsideViewport: reveal,
    } as unknown as monaco.editor.ICodeEditor,
    line: () => line,
    reveal,
  }
}

describe('jumpToDirtyDiffChange', () => {
  it('jumps to the adjacent change and wraps around', () => {
    const state = fakeEditor(1)
    expect(jumpToDirtyDiffChange(state.editor, regions, 'next')).toBe(true)
    expect(state.line()).toBe(40)
    expect(state.reveal).toHaveBeenCalledWith(40)

    expect(jumpToDirtyDiffChange(state.editor, regions, 'next')).toBe(true)
    expect(state.line()).toBe(80)
    expect(jumpToDirtyDiffChange(state.editor, regions, 'next')).toBe(true)
    expect(state.line()).toBe(40)
    expect(jumpToDirtyDiffChange(state.editor, regions, 'previous')).toBe(true)
    expect(state.line()).toBe(80)
  })

  it('does nothing without regions', () => {
    const state = fakeEditor(10)
    expect(jumpToDirtyDiffChange(state.editor, [], 'next')).toBe(false)
    expect(state.line()).toBe(10)
    expect(state.reveal).not.toHaveBeenCalled()
  })
})
