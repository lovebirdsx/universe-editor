import { describe, expect, it } from 'vitest'
import type { VimOperatorRange } from '../vimOperators.js'
import { createVimYankEvent, createVimYankEventFromRanges } from '../vimYank.js'

function linewise(startLine: number, endLine: number): VimOperatorRange {
  return {
    range: {
      startLineNumber: startLine,
      startColumn: 1,
      endLineNumber: endLine + 1,
      endColumn: 1,
    },
    linewise: true,
    startLine,
    endLine,
  }
}

describe('createVimYankEvent', () => {
  it('describes a linewise yank with the trailing line break excluded from the line count', () => {
    const target = linewise(2, 2)
    const event = createVimYankEvent({ text: 'alpha\n', linewise: true }, null, [target])

    expect(event).toEqual({
      text: 'alpha\n',
      linewise: true,
      blockwise: false,
      register: null,
      lineCount: 1,
      charCount: 5,
      ranges: [target.range],
    })
  })

  it('counts every buffer line a charwise range touches', () => {
    const range = {
      startLineNumber: 3,
      startColumn: 2,
      endLineNumber: 5,
      endColumn: 2,
    }
    const event = createVimYankEventFromRanges({ text: 'bc\nde', linewise: false }, 'a', [range])

    expect(event.lineCount).toBe(3)
    expect(event.charCount).toBe(4)
    expect(event.register).toBe('a')
  })

  it('flattens Visual-block rows into highlight ranges and keeps blockwise metadata', () => {
    const blocks = [
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 },
      { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 3 },
    ]
    const target: VimOperatorRange = {
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 3 },
      linewise: false,
      startLine: 1,
      endLine: 2,
      blocks,
    }
    const event = createVimYankEvent({ text: 'ab\ncd', linewise: false, blockwise: true }, '+', [
      target,
    ])

    expect(event.ranges).toEqual(blocks)
    expect(event.lineCount).toBe(2)
    expect(event.charCount).toBe(4)
    expect(event.blockwise).toBe(true)
    expect(event.register).toBe('+')
  })

  it('counts overlapping multi-cursor targets once per line', () => {
    const first = linewise(1, 1)
    const second = linewise(1, 2)
    const event = createVimYankEvent({ text: 'one\ntwo\n', linewise: true }, null, [first, second])

    expect(event.lineCount).toBe(2)
    expect(event.ranges).toHaveLength(2)
  })

  it('does not count the column-1 end position as an extra line', () => {
    const event = createVimYankEventFromRanges({ text: 'a\nb\n', linewise: true }, null, [
      { startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 1 },
    ])

    expect(event.lineCount).toBe(2)
  })

  it('normalizes CRLF and counts code points without line breaks', () => {
    const event = createVimYankEventFromRanges({ text: 'a\r\n😀\r\n', linewise: false }, null, [])

    expect(event.text).toBe('a\n😀\n')
    expect(event.lineCount).toBe(2)
    expect(event.charCount).toBe(2)
  })

  it('falls back to the text line count when no range is available', () => {
    const event = createVimYankEventFromRanges({ text: 'one\ntwo', linewise: false }, '*', [])

    expect(event.lineCount).toBe(2)
    expect(event.ranges).toEqual([])
  })
})
