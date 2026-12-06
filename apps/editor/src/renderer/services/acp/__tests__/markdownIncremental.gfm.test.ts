import { describe, expect, it, vi } from 'vitest'
import {
  hasLinkReferenceDefinitions,
  mathBlockMask,
  parseMarkdown,
  type MdNode,
} from '../markdownRenderer.js'
import { createMarkdownStreamCache, parseMarkdownStreaming } from '../markdownIncremental.js'

function streamChars(final: string, cache = createMarkdownStreamCache()): readonly MdNode[] {
  let last: readonly MdNode[] = []
  for (let i = 1; i <= final.length; i++) {
    last = parseMarkdownStreaming(final.slice(0, i), cache)
  }
  return last
}

describe('parseMarkdownStreaming — GFM/CommonMark equivalence', () => {
  const cases: Record<string, string> = {
    'setext heading after a blank': 'intro\n\nTitle\n=====\n\noutro',
    'indented code with internal blank lines':
      'before\n\n    const a = 1\n\n    const b = 2\n\nafter',
    'hard break with trailing spaces': 'first  \nsecond\n\nthird',
    'hard break with backslash': 'first\\\nsecond\n\nthird',
    'entities and decoded text': '&amp; &#169; &#x1F600;\n\ntext',
    'link title': '[x](https://example.com "title")\n\npara',
    'reference-style link with definition': '[x][r]\n\n[r]: https://example.com "t"\n\nafter',
    'reference shortcut with definition after use': '[r]\n\n[r]: https://example.com',
    'ordered ) list': '3) a\n4) b\n\npara',
    'single-tilde strikethrough': '~x~ and ~~y~~\n\npara',
    'blockquote lazy continuation': '> a\nb\n\npara',
    'blockquote lazy list continuation': 'para\n\n> - a\nb',
  }

  for (const [name, input] of Object.entries(cases)) {
    it(`final output matches parseMarkdown: ${name}`, () => {
      const cache = createMarkdownStreamCache()
      expect(parseMarkdownStreaming(input, cache)).toEqual(parseMarkdown(input))
    })

    it(`char-by-char streaming matches parseMarkdown: ${name}`, () => {
      expect(streamChars(input)).toEqual(parseMarkdown(input))
    })
  }
})

describe('parseMarkdownStreaming — reference definitions fall back to a full parse', () => {
  it('never seals a prefix while definitions are present', () => {
    const input = '[x][r]\n\n[r]: https://example.com\n\nafter'
    const cache = createMarkdownStreamCache()
    for (let i = 1; i <= input.length; i++) {
      parseMarkdownStreaming(input.slice(0, i), cache)
    }
    expect(cache.sealedText).toBe('')
    expect(cache.sealedNodes).toEqual([])
    expect(cache.sealedLineCount).toBe(0)
  })

  it('passes the whole accumulated text to the parser on every chunk', () => {
    const input = '[x][r]\n\n[r]: https://example.com'
    const cache = createMarkdownStreamCache()
    const parse = vi.fn(parseMarkdown)
    for (let i = 1; i <= input.length; i++) {
      const text = input.slice(0, i)
      parseMarkdownStreaming(text, cache, parse)
      if (hasLinkReferenceDefinitions(text)) {
        expect(parse).toHaveBeenLastCalledWith(text)
      }
    }
  })
})

describe('mathBlockMask — indented code', () => {
  it('keeps blank lines inside indented code masked', () => {
    const mask = mathBlockMask(['    a', '', '    b'], true)
    expect(mask.insideIndentedCode).toEqual([true, true, true])
  })

  it('ends the mask at a dedented non-blank line', () => {
    const mask = mathBlockMask(['    a', '', 'b'], true)
    expect(mask.insideIndentedCode).toEqual([true, true, false])
  })

  it('does not treat a 4-space paragraph continuation as a block start for splitting', () => {
    const mask = mathBlockMask(['para', '    continuation', '', 'next'], true)
    // Conservative over-masking is safe; the blank is still not a split point.
    expect(mask.insideIndentedCode[2]).toBe(true)
  })
})
