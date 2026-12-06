import { describe, expect, it } from 'vitest'
import { parseInline, parseMarkdown, type MdInline, type MdNode } from '../markdownRenderer.js'

const text = (value: string): MdInline => ({ type: 'text', text: value })

describe('setext headings', () => {
  it('parses = and - underlines', () => {
    expect(parseMarkdown('Title\n=====')).toEqual<readonly MdNode[]>([
      { type: 'heading', level: 1, children: [text('Title')], line: 0 },
    ])
    expect(parseMarkdown('Title\n-----')).toEqual<readonly MdNode[]>([
      { type: 'heading', level: 2, children: [text('Title')], line: 0 },
    ])
  })

  it('keeps multi-line paragraph content as soft breaks inside the heading', () => {
    expect(parseMarkdown('one\ntwo\n===')).toEqual<readonly MdNode[]>([
      {
        type: 'heading',
        level: 1,
        children: [text('one'), { type: 'softbreak' }, text('two')],
        line: 0,
      },
    ])
  })

  it('allows up to three leading spaces but not four', () => {
    expect(parseMarkdown('   Title\n   ---')).toEqual<readonly MdNode[]>([
      { type: 'heading', level: 2, children: [text('Title')], line: 0 },
    ])
    expect(parseMarkdown('Title\n    ---')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [text('Title'), { type: 'softbreak' }, text('    ---')],
        line: 0,
      },
    ])
  })

  it('does not turn a table delimiter into a setext underline', () => {
    expect(parseMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |')[0]!.type).toBe('table')
  })
})

describe('indented code blocks', () => {
  it('parses four-space and tab indentation', () => {
    expect(parseMarkdown('    a\n      b')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: '', code: 'a\n  b', line: 0 },
    ])
    expect(parseMarkdown('\ta')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: '', code: 'a', line: 0 },
    ])
    expect(parseMarkdown('  \ta')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: '', code: 'a', line: 0 },
    ])
  })

  it('keeps internal blank lines and trims trailing blanks', () => {
    expect(parseMarkdown('    a\n\n    b\n\n')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: '', code: 'a\n\nb', line: 0 },
    ])
  })

  it('does not interrupt a paragraph', () => {
    expect(parseMarkdown('a\n    b')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [text('a'), { type: 'softbreak' }, text('    b')],
        line: 0,
      },
    ])
  })

  it('works inside list items and blockquotes', () => {
    const list = parseMarkdown('- item\n\n      code')
    expect(list[0]).toEqual<MdNode>({
      type: 'list',
      ordered: false,
      items: [
        {
          inline: [text('item')],
          checked: null,
          children: [{ type: 'code_fence', lang: '', code: 'code', line: 2 }],
        },
      ],
      line: 0,
    })
    expect(parseMarkdown('>     code')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [{ type: 'code_fence', lang: '', code: 'code', line: 0 }],
        line: 0,
      },
    ])
  })
})

describe('hard breaks', () => {
  it('two or more trailing spaces produce a hard break', () => {
    expect(parseInline('a  \nb')).toEqual<readonly MdInline[]>([
      text('a'),
      { type: 'hardbreak' },
      text('b'),
    ])
    expect(parseInline('a   \nb')).toEqual<readonly MdInline[]>([
      text('a'),
      { type: 'hardbreak' },
      text('b'),
    ])
  })

  it('a backslash at end of line produces a hard break', () => {
    expect(parseInline('a\\\nb')).toEqual<readonly MdInline[]>([
      text('a'),
      { type: 'hardbreak' },
      text('b'),
    ])
  })

  it('one trailing space stays a soft break, and escaped backslash stays literal', () => {
    expect(parseInline('a \nb')).toEqual<readonly MdInline[]>([
      text('a '),
      { type: 'softbreak' },
      text('b'),
    ])
    expect(parseInline('a\\\\\nb')).toEqual<readonly MdInline[]>([
      text('a\\'),
      { type: 'softbreak' },
      text('b'),
    ])
  })

  it('does not create a trailing hard break at EOF', () => {
    expect(parseInline('a  ')).toEqual<readonly MdInline[]>([text('a  ')])
  })
})

describe('HTML entities', () => {
  it('decodes named, decimal and hex entities', () => {
    expect(parseInline('&amp; &copy; &#169; &#x1F600;')).toEqual<readonly MdInline[]>([
      text('& © © 😀'),
    ])
  })

  it('keeps unknown names and malformed references literal', () => {
    expect(parseInline('&unknown; &#; &#x;')).toEqual<readonly MdInline[]>([
      text('&unknown; &#; &#x;'),
    ])
  })

  it('does not decode inside code spans or math', () => {
    expect(parseInline('`&amp;`')).toEqual<readonly MdInline[]>([{ type: 'code', text: '&amp;' }])
    expect(parseInline('$&amp;$')).toEqual<readonly MdInline[]>([
      { type: 'math_inline', tex: '&amp;', display: false },
    ])
  })

  it('an escaped ampersand prevents decoding', () => {
    expect(parseInline('\\&amp;')).toEqual<readonly MdInline[]>([text('&amp;')])
  })

  it('rejects entity-obfuscated dangerous schemes', () => {
    // The entity is decoded before the scheme check, so the link is rejected;
    // the text then scans through and shows the decoded literal.
    expect(parseMarkdown('[x](&#x6a;avascript:alert(1))')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('[x](javascript:alert(1))')], line: 0 },
    ])
  })
})

describe('link titles', () => {
  it('parses double, single and parenthesized titles', () => {
    expect(parseMarkdown('[x](https://example.com "double")')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            href: 'https://example.com',
            title: 'double',
            children: [text('x')],
          },
        ],
        line: 0,
      },
    ])
    expect(parseInline("[x](https://example.com 'single')")[0]).toMatchObject({
      type: 'link',
      title: 'single',
    })
    expect(parseInline('[x](https://example.com (paren))')[0]).toMatchObject({
      type: 'link',
      title: 'paren',
    })
  })

  it('supports angle destinations with spaces and balanced parentheses', () => {
    expect(parseInline('[x](<https://example.com/a b> "t")')[0]).toMatchObject({
      type: 'link',
      href: 'https://example.com/a b',
      title: 't',
    })
    expect(parseInline('[x](https://example.com/a(b)c)')[0]).toMatchObject({
      type: 'link',
      href: 'https://example.com/a(b)c',
    })
  })

  it('rejects trailing junk and falls back to a bare URL', () => {
    expect(parseInline('[x](https://example.com "t" extra)')).toEqual<readonly MdInline[]>([
      text('[x]('),
      { type: 'link', href: 'https://example.com', children: [text('https://example.com')] },
      text(' "t" extra)'),
    ])
  })

  it('applies titles to images and explicit mailto links', () => {
    expect(parseInline('![alt](https://example.com/a.png "pic")')[0]).toEqual<MdInline>({
      type: 'image',
      src: 'https://example.com/a.png',
      alt: 'alt',
      title: 'pic',
    })
    expect(parseInline('[m](mailto:a@b.com)')[0]).toMatchObject({
      type: 'link',
      href: 'mailto:a@b.com',
    })
    expect(parseInline('![m](mailto:a@b.com)')).toEqual<readonly MdInline[]>([
      text('!'),
      { type: 'link', href: 'mailto:a@b.com', children: [text('m')] },
    ])
  })
})

describe('reference-style links', () => {
  it('resolves full, collapsed and shortcut forms', () => {
    expect(parseMarkdown('[text][r]\n\n[r]: https://example.com "t"')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            href: 'https://example.com',
            title: 't',
            children: [text('text')],
          },
        ],
        line: 0,
      },
    ])
    expect(parseMarkdown('[r][]\n\n[r]: https://example.com')[0]).toMatchObject({
      type: 'paragraph',
    })
    expect(parseMarkdown('[r]\n\n[R]: https://example.com')[0]).toMatchObject({
      type: 'paragraph',
      children: [{ type: 'link', href: 'https://example.com' }],
    })
  })

  it('resolves definitions with CRLF line endings', () => {
    expect(parseMarkdown('[x][r]\r\n\r\n[r]: https://example.com')[0]).toMatchObject({
      type: 'paragraph',
      children: [{ type: 'link', href: 'https://example.com' }],
    })
  })

  it('supports a title on the next indented line', () => {
    expect(parseMarkdown('[x][r]\n\n[r]: https://example.com\n    "t"')[0]).toMatchObject({
      type: 'paragraph',
      children: [{ type: 'link', href: 'https://example.com', title: 't', children: [text('x')] }],
      line: 0,
    })
  })

  it('normalizes case and whitespace in labels and keeps the first definition', () => {
    const nodes = parseMarkdown('[A B]\n\n[a  b]: https://example.com\n[a b]: https://other.com')
    expect(nodes[0]).toMatchObject({
      type: 'paragraph',
      children: [{ type: 'link', href: 'https://example.com' }],
    })
  })

  it('supports images and removes definition lines while keeping absolute line numbers', () => {
    const nodes = parseMarkdown('[x][r]\n\n[r]: https://example.com\n\n# h')
    expect(nodes).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [{ type: 'link', href: 'https://example.com', children: [text('x')] }],
        line: 0,
      },
      { type: 'heading', level: 1, children: [text('h')], line: 4 },
    ])
    expect(
      parseInline('![alt][r]', {
        definitions: new Map([['r', { destination: 'https://e/a.png' }]]),
      })[0],
    ).toEqual<MdInline>({ type: 'image', src: 'https://e/a.png', alt: 'alt' })
  })

  it('keeps unsafe destinations literal', () => {
    // The definition is still a definition (and is hidden); the reference link
    // itself is rejected by the href predicate and stays literal.
    expect(parseMarkdown('[x][r]\n\n[r]: javascript:alert(1)')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('[x][r]')], line: 0 },
    ])
  })

  it('does not treat a definition line inside a paragraph as a definition', () => {
    const nodes = parseMarkdown('a\n[r]: https://example.com')
    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.type).toBe('paragraph')
  })
})

describe('autolinks', () => {
  it('angle and bare email addresses become mailto links', () => {
    expect(parseInline('<test@example.com>')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: 'mailto:test@example.com',
        children: [text('test@example.com')],
      },
    ])
    expect(parseInline('联系test@example.com，')).toEqual<readonly MdInline[]>([
      text('联系'),
      {
        type: 'link',
        href: 'mailto:test@example.com',
        children: [text('test@example.com')],
      },
      text('，'),
    ])
  })

  it('bare www. links use http and stop at CJK punctuation', () => {
    expect(parseInline('看www.example.com。')).toEqual<readonly MdInline[]>([
      text('看'),
      { type: 'link', href: 'http://www.example.com', children: [text('www.example.com')] },
      text('。'),
    ])
  })

  it('does not linkify mid-word www.', () => {
    expect(parseInline('foo.www.example.com')).toEqual<readonly MdInline[]>([
      text('foo.www.example.com'),
    ])
  })
})

describe('ordered list ) markers', () => {
  it('parses ) markers and preserves the start number', () => {
    expect(parseMarkdown('3) a\n4) b')).toEqual<readonly MdNode[]>([
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          { inline: [text('a')], checked: null },
          { inline: [text('b')], checked: null },
        ],
        line: 0,
      },
    ])
  })

  it('supports nesting and blockquote containers', () => {
    expect(parseMarkdown('1) a\n   1) b')[0]!.type).toBe('list')
    expect(parseMarkdown('> 1) a')[0]!.type).toBe('blockquote')
  })
})

describe('single-tilde strikethrough', () => {
  it('accepts one or two tildes', () => {
    expect(parseInline('~x~')).toEqual<readonly MdInline[]>([
      { type: 'strike', children: [text('x')] },
    ])
    expect(parseInline('~~x~~')).toEqual<readonly MdInline[]>([
      { type: 'strike', children: [text('x')] },
    ])
  })

  it('keeps longer runs, home paths and intraword tildes literal', () => {
    expect(parseInline('~~~x~~~')).toEqual<readonly MdInline[]>([text('~~~x~~~')])
    expect(parseInline('~/path')).toEqual<readonly MdInline[]>([
      text('~'),
      { type: 'filepath', path: '/path' },
    ])
    expect(parseInline('foo~bar~baz')).toEqual<readonly MdInline[]>([text('foo~bar~baz')])
    expect(parseInline('\\~x\\~')).toEqual<readonly MdInline[]>([text('~x~')])
  })
})

describe('blockquote lazy continuation', () => {
  it('folds bare paragraph lines into the quote', () => {
    expect(parseMarkdown('> a\nb')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          {
            type: 'paragraph',
            children: [text('a'), { type: 'softbreak' }, text('b')],
            line: 0,
          },
        ],
        line: 0,
      },
    ])
  })

  it('keeps the same quote when a lazy line is followed by another > line', () => {
    expect(parseMarkdown('> a\nb\n> c')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          {
            type: 'paragraph',
            children: [
              text('a'),
              { type: 'softbreak' },
              text('b'),
              { type: 'softbreak' },
              text('c'),
            ],
            line: 0,
          },
        ],
        line: 0,
      },
    ])
  })

  it('stops at blank lines and block starts', () => {
    expect(parseMarkdown('> a\n\nb').map((n) => n.type)).toEqual(['blockquote', 'paragraph'])
    expect(parseMarkdown('> a\n# h').map((n) => n.type)).toEqual(['blockquote', 'heading'])
    expect(parseMarkdown('> a\n- b').map((n) => n.type)).toEqual(['blockquote', 'list'])
    expect(parseMarkdown('> a\n---').map((n) => n.type)).toEqual(['blockquote', 'hr'])
  })

  it('continues a list item inside the quote', () => {
    expect(parseMarkdown('> - a\nb')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          {
            type: 'list',
            ordered: false,
            items: [
              {
                inline: [text('a'), { type: 'softbreak' }, text('b')],
                checked: null,
              },
            ],
            line: 0,
          },
        ],
        line: 0,
      },
    ])
  })
})
