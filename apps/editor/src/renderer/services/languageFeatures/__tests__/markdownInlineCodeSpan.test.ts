/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { findInlineCodeSpanAt } from '../markdownInlineCodeSpan.js'

describe('findInlineCodeSpanAt', () => {
  it('finds the span under a position', () => {
    // "a `Foo` b": content starts at index 3 → column 4.
    expect(findInlineCodeSpanAt('a `Foo` b', 1, 4)).toEqual({
      text: 'Foo',
      lineNumber: 1,
      startColumn: 4,
      endColumn: 7,
    })
    expect(findInlineCodeSpanAt('a `Foo` b', 1, 6)?.text).toBe('Foo')
  })

  it('returns undefined on the delimiters and outside spans', () => {
    expect(findInlineCodeSpanAt('a `Foo` b', 1, 3)).toBeUndefined()
    expect(findInlineCodeSpanAt('a `Foo` b', 1, 7)).toBeUndefined()
    expect(findInlineCodeSpanAt('a `Foo` b', 1, 1)).toBeUndefined()
  })

  it('picks the second of several spans on one line', () => {
    expect(findInlineCodeSpanAt('`one` and `two`', 1, 12)?.text).toBe('two')
  })

  it('pairs double-backtick spans without stopping at a single tick', () => {
    expect(findInlineCodeSpanAt('``a ` b`` tail', 1, 5)?.text).toBe('a ` b')
  })

  it('leaves unmatched backticks literal', () => {
    expect(findInlineCodeSpanAt('a `unclosed', 1, 4)).toBeUndefined()
  })

  it('normalizes one leading/trailing space like the markdown parser', () => {
    expect(findInlineCodeSpanAt('` foo `', 1, 3)?.text).toBe('foo')
    expect(findInlineCodeSpanAt('`  `', 1, 2)?.text).toBe('  ')
  })

  it('ignores inline code inside fenced blocks', () => {
    expect(findInlineCodeSpanAt('```\n`Foo`\n```', 2, 3)).toBeUndefined()
    expect(findInlineCodeSpanAt('~~~ts\n`Foo`\n~~~', 2, 3)).toBeUndefined()
  })

  it('does not treat a fence delimiter line as inline code', () => {
    expect(findInlineCodeSpanAt('``` `Foo`', 1, 7)).toBeUndefined()
  })

  it('resumes scanning after a closed fence', () => {
    expect(findInlineCodeSpanAt('```\ncode\n```\n\n`Foo`', 5, 3)?.text).toBe('Foo')
  })

  it('handles CRLF documents and later lines', () => {
    expect(findInlineCodeSpanAt('line one\r\nx `Bar` y\r\n', 2, 5)?.text).toBe('Bar')
  })

  it('returns undefined past the end of the document', () => {
    expect(findInlineCodeSpanAt('`Foo`', 2, 1)).toBeUndefined()
  })
})
