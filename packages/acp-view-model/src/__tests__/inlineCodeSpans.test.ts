/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { scanInlineCodeSpans } from '../inlineCodeSpans.js'

function texts(input: string): readonly string[] {
  return scanInlineCodeSpans(input).map((span) => span.text)
}

describe('scanInlineCodeSpans', () => {
  it('returns ranges and normalized text for several spans on a line', () => {
    expect(scanInlineCodeSpans('a `Foo` b `Bar()`')).toEqual([
      { start: 2, end: 7, contentStart: 3, contentEnd: 6, text: 'Foo' },
      { start: 10, end: 17, contentStart: 11, contentEnd: 16, text: 'Bar()' },
    ])
  })

  it('pairs equal backtick runs and ignores a single tick inside', () => {
    expect(texts('``a ` b`` tail')).toEqual(['a ` b'])
  })

  it('normalizes one leading/trailing space and keeps all-space content', () => {
    expect(texts('` foo ` and `  `')).toEqual(['foo', '  '])
  })

  it('skips unmatched ticks and keeps scanning after them', () => {
    expect(texts('a `unclosed and ```')).toEqual([])
    expect(texts('a `unclosed\n`Foo`')).toEqual(['Foo'])
  })

  it('scans each line separately with document offsets', () => {
    const spans = scanInlineCodeSpans('`A`\r\nno\n`B`')
    expect(spans.map((span) => span.text)).toEqual(['A', 'B'])
    expect(spans.map((span) => span.start)).toEqual([0, 8])
  })
})
