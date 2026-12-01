import { describe, expect, it, vi } from 'vitest'
import type { monaco } from '../../editor/monaco/MonacoLoader.js'
import {
  escapeHtmlText,
  languageIdOfPath,
  splitColorizedHtml,
  splitHighlightLines,
} from '../syntaxHighlight.js'

vi.mock('../../editor/monaco/languageId.js', () => ({
  resolveLanguageId: (tag: string) => (tag === 'ts' ? 'typescript' : undefined),
}))

const monacoNs = {} as typeof monaco

describe('splitHighlightLines', () => {
  it('matches computeLineDiff: one trailing newline is not a line', () => {
    expect(splitHighlightLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitHighlightLines('a\nb')).toEqual(['a', 'b'])
    expect(splitHighlightLines('')).toEqual([])
    expect(splitHighlightLines('\n')).toEqual([''])
  })

  it('normalizes CRLF before splitting', () => {
    expect(splitHighlightLines('a\r\nb\r\n')).toEqual(['a', 'b'])
  })
})

describe('splitColorizedHtml', () => {
  // Monaco appends a <br/> after every line, including the last.
  it('drops the trailing separator Monaco emits after the last line', () => {
    expect(splitColorizedHtml('<span>a</span><br/><span>b</span><br/>', ['a', 'b'])).toEqual([
      '<span>a</span>',
      '<span>b</span>',
    ])
  })

  it('keeps blank lines aligned', () => {
    expect(splitColorizedHtml('<span>a</span><br/><br/>', ['a', ''])).toEqual([
      '<span>a</span>',
      '',
    ])
  })

  it('falls back to escaped text when the line count drifts', () => {
    expect(splitColorizedHtml('<span>a</span><br/><span>b</span><br/>', ['<x>'])).toEqual([
      '&lt;x&gt;',
    ])
  })
})

describe('escapeHtmlText', () => {
  it('escapes & < >', () => {
    expect(escapeHtmlText('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
  })
})

describe('languageIdOfPath', () => {
  it('resolves the extension through Monaco tables', () => {
    expect(languageIdOfPath('src/app.ts', monacoNs)).toBe('typescript')
    expect(languageIdOfPath('X:\\ws\\app.ts', monacoNs)).toBe('typescript')
  })

  it('ignores extensionless files and dotfiles', () => {
    expect(languageIdOfPath('src/Makefile', monacoNs)).toBeUndefined()
    expect(languageIdOfPath('src/.gitignore', monacoNs)).toBeUndefined()
    expect(languageIdOfPath('src/app.unknownext', monacoNs)).toBeUndefined()
  })
})
