/*---------------------------------------------------------------------------------------------
 *  Tests for the markdown parser used to render agent output. Covers:
 *    - block-level shapes (paragraph, heading, code fence, list, blockquote, hr)
 *    - inline shapes (text, bold, italic, code, link, autolink, softbreak)
 *    - safety: no raw HTML, only allow-listed link schemes
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  inlineToText,
  isAnchorHref,
  isImageDataUrl,
  isImageSrc,
  isSafeHref,
  matchMarkdownLinkAt,
  parseInline,
  parseMarkdown,
  slugifyHeading,
  type MdInline,
  type MdNode,
} from '../markdownRenderer.js'
import headingSlugCases from '../../../../shared/releaseNotes/__tests__/fixtures/headingSlugCases.json' with { type: 'json' }

const text = (s: string): MdInline => ({ type: 'text', text: s })

describe('parseMarkdown — block layer', () => {
  it('returns an empty array for empty input', () => {
    expect(parseMarkdown('')).toEqual([])
  })

  it('parses a single paragraph', () => {
    expect(parseMarkdown('hello world')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('hello world')], line: 0 },
    ])
  })

  it('treats consecutive non-blank lines as one paragraph with softbreaks', () => {
    expect(parseMarkdown('line one\nline two')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [text('line one'), { type: 'softbreak' }, text('line two')],
        line: 0,
      },
    ])
  })

  it('splits paragraphs at blank lines', () => {
    expect(parseMarkdown('p1\n\np2')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('p1')], line: 0 },
      { type: 'paragraph', children: [text('p2')], line: 2 },
    ])
  })

  it('parses headings 1-6', () => {
    const md = '# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6'
    const nodes = parseMarkdown(md)
    expect(nodes).toHaveLength(6)
    expect(nodes.map((n) => (n.type === 'heading' ? n.level : null))).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('tolerates trailing hashes in an ATX heading', () => {
    expect(parseMarkdown('## title ##')).toEqual<readonly MdNode[]>([
      { type: 'heading', level: 2, children: [text('title')], line: 0 },
    ])
  })

  it('parses a fenced code block with a language', () => {
    expect(parseMarkdown('```ts\nconst x = 1\n```')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'ts', code: 'const x = 1', line: 0 },
    ])
  })

  it('parses a fenced code block without a language', () => {
    expect(parseMarkdown('```\nplain\ntext\n```')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: '', code: 'plain\ntext', line: 0 },
    ])
  })

  it('handles an unterminated code fence by closing it at EOF', () => {
    expect(parseMarkdown('```js\nstill open')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'js', code: 'still open', line: 0 },
    ])
  })

  it('allows whitespace between the fence and its info string', () => {
    expect(parseMarkdown('``` json\n"a": 1\n```')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'json', code: '"a": 1', line: 0 },
    ])
  })

  it('keeps only the first word of a multi-word info string as the language', () => {
    expect(parseMarkdown('```ts title="a.ts"\nconst x = 1\n```')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'ts', code: 'const x = 1', line: 0 },
    ])
  })

  it('parses a tilde fence', () => {
    expect(parseMarkdown('~~~py\nx = 1\n~~~')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'py', code: 'x = 1', line: 0 },
    ])
  })

  it('lets a longer fence wrap shorter fences verbatim', () => {
    expect(parseMarkdown('````md\n```ts\nx\n```\n````')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'md', code: '```ts\nx\n```', line: 0 },
    ])
  })

  it('parses a fence indented by up to three spaces', () => {
    expect(parseMarkdown('   ```ts\nconst x = 1\n   ```')).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'ts', code: 'const x = 1', line: 0 },
    ])
  })

  it('does not treat inline backticks as a fence', () => {
    const nodes = parseMarkdown('use ```code``` here')
    expect(nodes[0]?.type).toBe('paragraph')
  })

  it('parses unordered lists with -, *, +', () => {
    const md = '- one\n* two\n+ three'
    const nodes = parseMarkdown(md)
    expect(nodes).toHaveLength(1)
    const list = nodes[0]!
    expect(list.type).toBe('list')
    if (list.type === 'list') {
      expect(list.ordered).toBe(false)
      expect(list.items).toHaveLength(3)
    }
  })

  it('parses ordered lists', () => {
    expect(parseMarkdown('1. a\n2. b')).toEqual<readonly MdNode[]>([
      {
        type: 'list',
        ordered: true,
        start: 1,
        items: [
          { inline: [text('a')], checked: null },
          { inline: [text('b')], checked: null },
        ],
        line: 0,
      },
    ])
  })

  it('keeps the start number of an ordered list not beginning at 1', () => {
    expect(parseMarkdown('3. a\n4. b')).toEqual<readonly MdNode[]>([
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

  it('tracks the start of each list split apart by intervening paragraphs', () => {
    const nodes = parseMarkdown('1. title1\n\nContent1\n\n2. title2\n\nContent2')
    const lists = nodes.filter((n) => n.type === 'list')
    expect(lists.map((l) => (l.type === 'list' ? l.start : undefined))).toEqual([1, 2])
  })

  it('keeps loose ordered lists as one list', () => {
    expect(parseMarkdown('1. a\n\n2. b\n\n3. c')).toEqual<readonly MdNode[]>([
      {
        type: 'list',
        ordered: true,
        start: 1,
        items: [
          { inline: [text('a')], checked: null },
          { inline: [text('b')], checked: null },
          { inline: [text('c')], checked: null },
        ],
        line: 0,
      },
    ])
  })

  it('keeps ordered list items with continuation lines in one list', () => {
    expect(parseMarkdown('1. a\nplain\n\n2. b\nplain')).toEqual<readonly MdNode[]>([
      {
        type: 'list',
        ordered: true,
        start: 1,
        items: [
          { inline: [text('a'), { type: 'softbreak' }, text('plain')], checked: null },
          { inline: [text('b'), { type: 'softbreak' }, text('plain')], checked: null },
        ],
        line: 0,
      },
    ])
  })

  it('nests an indented sublist under its parent item (blank-separated)', () => {
    expect(parseMarkdown('1. 子项1\n   - a\n   - b\n\n2. 子项2')).toEqual<readonly MdNode[]>([
      {
        type: 'list',
        ordered: true,
        start: 1,
        items: [
          {
            inline: [text('子项1')],
            checked: null,
            children: [
              {
                type: 'list',
                ordered: false,
                items: [
                  { inline: [text('a')], checked: null },
                  { inline: [text('b')], checked: null },
                ],
                line: 1,
              },
            ],
          },
          { inline: [text('子项2')], checked: null },
        ],
        line: 0,
      },
    ])
  })

  it('nests a tight (blank-free) sublist under its parent item', () => {
    const nodes = parseMarkdown('1. 子项1\n   - a\n   - b\n2. 子项2')
    expect(nodes).toHaveLength(1)
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.items).toHaveLength(2)
    expect(list.items[0]?.children?.[0]).toMatchObject({ type: 'list', ordered: false })
    expect(list.items[1]?.children).toBeUndefined()
  })

  it('nests an ordered sublist inside an unordered item', () => {
    const nodes = parseMarkdown('- top\n  1. x\n  2. y\n- top2')
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.ordered).toBe(false)
    expect(list.items).toHaveLength(2)
    expect(list.items[0]?.children?.[0]).toMatchObject({ type: 'list', ordered: true })
  })

  it('nests three levels deep by indentation', () => {
    const nodes = parseMarkdown('- a\n  - b\n    - c')
    const top = nodes[0]!
    if (top.type !== 'list') throw new Error('expected list')
    const b = top.items[0]?.children?.[0]
    expect(b).toMatchObject({ type: 'list' })
    if (b?.type !== 'list') throw new Error('expected nested list')
    expect(b.items[0]?.children?.[0]).toMatchObject({ type: 'list' })
  })

  it('keeps an indented code fence as a child block of the item', () => {
    const nodes = parseMarkdown('- item\n  ```ts\n  const x = 1\n  ```\n- next')
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.items).toHaveLength(2)
    expect(list.items[0]?.children).toEqual<readonly MdNode[]>([
      { type: 'code_fence', lang: 'ts', code: 'const x = 1', line: 1 },
    ])
  })

  it('keeps a second paragraph as a child block of the item', () => {
    const nodes = parseMarkdown('- p1\n\n  p2\n- next')
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.items[0]?.inline).toEqual([text('p1')])
    expect(list.items[0]?.children).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('p2')], line: 2 },
    ])
  })

  it('ends a list when a blank line is not followed by another list item', () => {
    const md = '- a\n- b\n\nparagraph'
    const nodes = parseMarkdown(md)
    expect(nodes).toHaveLength(2)
    expect(nodes[0]?.type).toBe('list')
    expect(nodes[1]?.type).toBe('paragraph')
  })

  it('parses blockquotes', () => {
    expect(parseMarkdown('> quoted\n> more')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          {
            type: 'paragraph',
            children: [text('quoted'), { type: 'softbreak' }, text('more')],
            line: 0,
          },
        ],
        line: 0,
      },
    ])
  })

  it('splits blockquote content into separate blocks at `>` blank lines', () => {
    expect(parseMarkdown('> para one\n>\n> para two')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          { type: 'paragraph', children: [text('para one')], line: 0 },
          { type: 'paragraph', children: [text('para two')], line: 2 },
        ],
        line: 0,
      },
    ])
  })

  it('parses block-level structures (lists) inside blockquotes', () => {
    expect(parseMarkdown('> intro\n>\n> - item A\n> - item B')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          { type: 'paragraph', children: [text('intro')], line: 0 },
          {
            type: 'list',
            ordered: false,
            items: [
              { inline: [text('item A')], checked: null },
              { inline: [text('item B')], checked: null },
            ],
            line: 2,
          },
        ],
        line: 0,
      },
    ])
  })

  it('parses nested blockquotes recursively', () => {
    expect(parseMarkdown('> outer\n> > inner')).toEqual<readonly MdNode[]>([
      {
        type: 'blockquote',
        children: [
          { type: 'paragraph', children: [text('outer')], line: 0 },
          {
            type: 'blockquote',
            children: [{ type: 'paragraph', children: [text('inner')], line: 1 }],
            line: 1,
          },
        ],
        line: 0,
      },
    ])
  })

  it('parses horizontal rules', () => {
    expect(parseMarkdown('---')).toEqual<readonly MdNode[]>([{ type: 'hr', line: 0 }])
    expect(parseMarkdown('***')).toEqual<readonly MdNode[]>([{ type: 'hr', line: 0 }])
    expect(parseMarkdown('___')).toEqual<readonly MdNode[]>([{ type: 'hr', line: 0 }])
  })

  it('normalizes CRLF and CR line endings', () => {
    expect(parseMarkdown('a\r\nb\rc')).toEqual<readonly MdNode[]>([
      {
        type: 'paragraph',
        children: [text('a'), { type: 'softbreak' }, text('b'), { type: 'softbreak' }, text('c')],
        line: 0,
      },
    ])
  })
})

// The preview's scroll map (collectEntries) assumes every data-line grows with
// its pixel top; nested blocks must therefore carry ABSOLUTE source lines, not
// the line offset inside their container's re-parsed slice. A nested block with
// a small relative line but a large pixel top is a backwards control point that
// breaks the piecewise interpolation and makes the Outline's active heading lag
// behind the viewport. These cases pin every nested shape to absolute lines.
describe('parseMarkdown — absolute source line of nested blocks', () => {
  it('blockquote children keep absolute lines when the quote starts below the doc head', () => {
    expect(parseMarkdown('para\n\n> q\n> r')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('para')], line: 0 },
      {
        type: 'blockquote',
        children: [
          {
            type: 'paragraph',
            children: [text('q'), { type: 'softbreak' }, text('r')],
            line: 2,
          },
        ],
        line: 2,
      },
    ])
  })

  it('nested sublist keeps absolute lines when the list starts below the doc head', () => {
    const nodes = parseMarkdown('para\n\n- a\n  - b')
    expect(nodes[0]).toEqual<MdNode>({ type: 'paragraph', children: [text('para')], line: 0 })
    const list = nodes[1]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.line).toBe(2)
    expect(list.items[0]?.children?.[0]).toMatchObject({ type: 'list', line: 3 })
  })

  it('tracks absolute lines across three nesting levels', () => {
    const nodes = parseMarkdown('- a\n  - b\n    - c')
    const top = nodes[0]!
    if (top.type !== 'list') throw new Error('expected list')
    expect(top.line).toBe(0)
    const b = top.items[0]?.children?.[0]
    if (b?.type !== 'list') throw new Error('expected nested list')
    expect(b.line).toBe(1)
    expect(b.items[0]?.children?.[0]).toMatchObject({ type: 'list', line: 2 })
  })

  it('blockquote nested in a list item keeps absolute lines', () => {
    const nodes = parseMarkdown('- x\n  > q\n  > r')
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    expect(list.line).toBe(0)
    expect(list.items[0]?.children?.[0]).toEqual<MdNode>({
      type: 'blockquote',
      children: [
        {
          type: 'paragraph',
          children: [text('q'), { type: 'softbreak' }, text('r')],
          line: 1,
        },
      ],
      line: 1,
    })
  })

  it('list nested in a blockquote keeps absolute lines when the quote starts below the doc head', () => {
    expect(parseMarkdown('para\n\n> intro\n>\n> - a')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('para')], line: 0 },
      {
        type: 'blockquote',
        children: [
          { type: 'paragraph', children: [text('intro')], line: 2 },
          {
            type: 'list',
            ordered: false,
            items: [{ inline: [text('a')], checked: null }],
            line: 4,
          },
        ],
        line: 2,
      },
    ])
  })

  it('childStart skips lazy continuation lines before the first child block', () => {
    const nodes = parseMarkdown('- a\ncont\n  - b')
    const list = nodes[0]!
    if (list.type !== 'list') throw new Error('expected list')
    // 'cont' (line 1) is a lazy continuation of the item text, not a child block;
    // the nested sublist starts on source line 2.
    expect(list.items[0]?.children?.[0]).toMatchObject({ type: 'list', line: 2 })
  })
})

describe('parseMarkdown — YAML frontmatter', () => {
  it('treats a leading --- block as an hr when frontmatter is off (default)', () => {
    const nodes = parseMarkdown('---\ntitle: hi\n---\n\n# Body\n')
    expect(nodes.some((n) => n.type === 'frontmatter')).toBe(false)
    expect(nodes[0]?.type).toBe('hr')
  })

  it('parses a leading --- block into a frontmatter node when enabled', () => {
    const nodes = parseMarkdown('---\ntitle: hi\ncount: 3\n---\n\n# Body\n', {
      frontmatter: true,
    })
    expect(nodes[0]).toEqual<MdNode>({
      type: 'frontmatter',
      entries: [
        ['title', 'hi'],
        ['count', '3'],
      ],
      line: 0,
    })
    expect(nodes[1]).toEqual<MdNode>({
      type: 'heading',
      level: 1,
      children: [text('Body')],
      line: 5,
    })
  })

  it('keeps bracket values verbatim (no link parsing) and skips comments', () => {
    const nodes = parseMarkdown('---\n# a comment\ndescription: [hello]\n---\n', {
      frontmatter: true,
    })
    expect(nodes[0]).toEqual<MdNode>({
      type: 'frontmatter',
      entries: [['description', '[hello]']],
      line: 0,
    })
  })

  it('folds nested/indented lines into the preceding key value', () => {
    const nodes = parseMarkdown('---\nmeta:\n  a: 1\n  b: 2\n---\n', { frontmatter: true })
    expect(nodes[0]).toEqual<MdNode>({
      type: 'frontmatter',
      entries: [['meta', 'a: 1\nb: 2']],
      line: 0,
    })
  })

  it('does not treat a --- block as frontmatter when not on the first line', () => {
    const nodes = parseMarkdown('# Title\n\n---\ntitle: hi\n---\n', { frontmatter: true })
    expect(nodes.some((n) => n.type === 'frontmatter')).toBe(false)
  })
})

describe('parseMarkdown — GFM tables', () => {
  it('parses a basic pipe table with header and data rows', () => {
    expect(parseMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |')).toEqual<
      readonly MdNode[]
    >([
      {
        type: 'table',
        align: [null, null],
        header: [[text('A')], [text('B')]],
        rows: [
          [[text('1')], [text('2')]],
          [[text('3')], [text('4')]],
        ],
        line: 0,
      },
    ])
  })

  it('parses column alignment from the delimiter row', () => {
    const nodes = parseMarkdown('| L | C | R | D |\n| :-- | :-: | --: | --- |\n| a | b | c | d |')
    expect(nodes[0]?.type).toBe('table')
    expect(nodes[0]).toMatchObject({ align: ['left', 'center', 'right', null] })
  })

  it('parses inline syntax inside cells', () => {
    const nodes = parseMarkdown('| H |\n| --- |\n| **bold** |')
    expect(nodes[0]).toMatchObject({
      type: 'table',
      rows: [[[{ type: 'bold', children: [text('bold')] }]]],
    })
  })

  it('treats an escaped pipe as a literal cell character', () => {
    const nodes = parseMarkdown('| A | B |\n| --- | --- |\n| x \\| y | z |')
    expect(nodes[0]).toMatchObject({
      type: 'table',
      rows: [[[text('x | y')], [text('z')]]],
    })
  })

  it('normalizes ragged rows against the header column count', () => {
    const nodes = parseMarkdown('| A | B |\n| --- | --- |\n| only |\n| 1 | 2 | 3 |')
    expect(nodes[0]).toMatchObject({
      type: 'table',
      rows: [
        [[text('only')], []],
        [[text('1')], [text('2')]],
      ],
    })
  })

  it('ends the preceding paragraph when a table starts', () => {
    const nodes = parseMarkdown('intro text\n| A | B |\n| --- | --- |\n| 1 | 2 |')
    expect(nodes[0]).toEqual<MdNode>({ type: 'paragraph', children: [text('intro text')], line: 0 })
    expect(nodes[1]?.type).toBe('table')
  })

  it('does not treat pipe text without a delimiter row as a table', () => {
    expect(parseMarkdown('a | b | c')).toEqual<readonly MdNode[]>([
      { type: 'paragraph', children: [text('a | b | c')], line: 0 },
    ])
  })
})

describe('parseInline — inline layer', () => {
  it('returns plain text untouched', () => {
    expect(parseInline('hello')).toEqual<readonly MdInline[]>([text('hello')])
  })

  it('parses bold with ** and __', () => {
    expect(parseInline('a **b** c')).toEqual<readonly MdInline[]>([
      text('a '),
      { type: 'bold', children: [text('b')] },
      text(' c'),
    ])
    expect(parseInline('__b__')).toEqual<readonly MdInline[]>([
      { type: 'bold', children: [text('b')] },
    ])
  })

  it('parses italic with * and _', () => {
    expect(parseInline('*x*')).toEqual<readonly MdInline[]>([
      { type: 'italic', children: [text('x')] },
    ])
    expect(parseInline('_x_')).toEqual<readonly MdInline[]>([
      { type: 'italic', children: [text('x')] },
    ])
  })

  it('does not treat intraword underscores as emphasis (GFM rule)', () => {
    expect(parseInline('foo_bar_1')).toEqual<readonly MdInline[]>([text('foo_bar_1')])
    expect(parseInline('foo__bar__baz')).toEqual<readonly MdInline[]>([text('foo__bar__baz')])
    expect(parseInline('a_b_c_d')).toEqual<readonly MdInline[]>([text('a_b_c_d')])
  })

  it('still applies underscore emphasis at word boundaries', () => {
    expect(parseInline('an _italic_ word')).toEqual<readonly MdInline[]>([
      text('an '),
      { type: 'italic', children: [text('italic')] },
      text(' word'),
    ])
    expect(parseInline('a __bold__ word')).toEqual<readonly MdInline[]>([
      text('a '),
      { type: 'bold', children: [text('bold')] },
      text(' word'),
    ])
  })

  it('still applies intraword emphasis with asterisks', () => {
    expect(parseInline('foo*bar*baz')).toEqual<readonly MdInline[]>([
      text('foo'),
      { type: 'italic', children: [text('bar')] },
      text('baz'),
    ])
  })

  it('parses inline code, escaping special markdown inside', () => {
    expect(parseInline('see `**raw**` not bold')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'code', text: '**raw**' },
      text(' not bold'),
    ])
  })

  it('parses code spans delimited by double backticks with inner single backticks', () => {
    expect(parseInline('see `` `true` `` now')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'code', text: '`true`' },
      text(' now'),
    ])
  })

  it('parses links', () => {
    expect(parseInline('[Click](https://example.com)')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: 'https://example.com',
        children: [text('Click')],
      },
    ])
  })

  it('keeps an authored link title on the link node', () => {
    expect(parseInline('[Click](https://example.com "Read more")')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: 'https://example.com',
        title: 'Read more',
        children: [text('Click')],
      },
    ])
  })

  it('allows parentheses inside a quoted link title', () => {
    expect(parseInline('[x](https://example.com "smile :)")')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: 'https://example.com',
        title: 'smile :)',
        children: [text('x')],
      },
    ])
    expect(parseInline('[x](https://example.com "a (b")')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: 'https://example.com',
        title: 'a (b',
        children: [text('x')],
      },
    ])
  })

  it('does not treat trailing parenthesized folders in spaced paths as titles', () => {
    expect(parseInline('[x](C:/Program Files (x86))')).toEqual<readonly MdInline[]>([
      { type: 'link', href: 'C:/Program Files (x86)', children: [text('x')] },
    ])
    expect(parseInline('[x](./my dir (copy))')).toEqual<readonly MdInline[]>([
      { type: 'link', href: './my dir (copy)', children: [text('x')] },
    ])
  })

  it('strips a title from an image destination', () => {
    expect(parseInline('![alt](pic.png "caption")')).toEqual<readonly MdInline[]>([
      { type: 'image', src: 'pic.png', alt: 'alt' },
    ])
  })

  it('drops links with unsafe schemes (javascript:, data:)', () => {
    // Falls back to literal text so the user can still see what was attempted.
    const r = parseInline('[Bad](javascript:alert(1))')
    const hasLink = r.some((n) => n.type === 'link')
    expect(hasLink).toBe(false)
  })

  it('keeps explicit links with relative file-path hrefs', () => {
    expect(parseInline('[doc](../foo.md)')).toEqual<readonly MdInline[]>([
      { type: 'link', href: '../foo.md', children: [text('doc')] },
    ])
  })

  it('keeps same-document anchor links (#fragment), including CJK', () => {
    expect(parseInline('[`ITalkItem[]`](#子结构italkitem)')).toEqual<readonly MdInline[]>([
      {
        type: 'link',
        href: '#子结构italkitem',
        children: [{ type: 'code', text: 'ITalkItem[]' }],
      },
    ])
    expect(parseInline('见下方[子结构](#子结构italkitem)。')).toEqual<readonly MdInline[]>([
      text('见下方'),
      { type: 'link', href: '#子结构italkitem', children: [text('子结构')] },
      text('。'),
    ])
  })

  it('detects a bare file path with a dir separator and location', () => {
    expect(parseInline('see src/foo/bar.ts:10:5 now')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'filepath', full: 'src/foo/bar.ts:10:5', path: 'src/foo/bar.ts', line: 10, col: 5 },
      text(' now'),
    ])
  })

  it('detects a bare filename with a location but no dir separator', () => {
    expect(parseInline('see StructCodec.ts:166-186 now')).toEqual<readonly MdInline[]>([
      text('see '),
      {
        type: 'filepath',
        full: 'StructCodec.ts:166-186',
        path: 'StructCodec.ts',
        line: 166,
        endLine: 186,
      },
      text(' now'),
    ])
  })

  it('does not start a bare filename inside CJK prose', () => {
    expect(parseInline('见StructCodec.ts:12')).toEqual<readonly MdInline[]>([
      text('见StructCodec.ts:12'),
    ])
  })

  it('keeps the matched text for @ and parenthesized location forms', () => {
    // Inert consumers (link labels, release notes, mobile) render `full` rather
    // than rebuilding from path/line, which would drop the `@` or the parens.
    expect(parseInline('see @Foo.ts:12')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'filepath', full: '@Foo.ts:12', path: 'Foo.ts', line: 12 },
    ])
    expect(parseInline('see a.ts(12,5)')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'filepath', full: 'a.ts(12,5)', path: 'a.ts', line: 12, col: 5 },
    ])
  })

  it('does not treat a bare filename as a file path', () => {
    expect(parseInline('edit package.json please')).toEqual<readonly MdInline[]>([
      text('edit package.json please'),
    ])
  })

  it('renders XML-like notification tags literally, linking only the embedded path', () => {
    // Regression: `<task-notification>…</task-notification>`-style text — the
    // closing tags are markup, not absolute paths; only the real path inside
    // the body becomes a link.
    const input =
      '<task-notification><summary>build failed: src/foo.ts:10:5</summary></task-notification>'
    expect(parseInline(input)).toEqual<readonly MdInline[]>([
      text('<task-notification><summary>build failed: '),
      { type: 'filepath', full: 'src/foo.ts:10:5', path: 'src/foo.ts', line: 10, col: 5 },
      text('</summary></task-notification>'),
    ])
    // Note: inlineToText drops the location suffix of filepath nodes (the same
    // visible-text behavior as a `(path:10:5)` markdown link whose label is
    // just the path), so it cannot be used for a round-trip assertion here.
    expect(inlineToText(parseInline(input))).toBe(
      '<task-notification><summary>build failed: src/foo.ts</summary></task-notification>',
    )
  })

  it('does not turn an XML closing tag into an autolink', () => {
    expect(parseInline('see </summary> for details')).toEqual<readonly MdInline[]>([
      text('see </summary> for details'),
    ])
    expect(parseInline('</task-notification>')).toEqual<readonly MdInline[]>([
      text('</task-notification>'),
    ])
  })

  it('still autolinks angle-wrapped relative paths', () => {
    expect(parseInline('<./a/b.md>')).toEqual<readonly MdInline[]>([
      { type: 'link', href: './a/b.md', children: [text('./a/b.md')] },
    ])
  })

  it('parses autolinks <url> only for safe schemes', () => {
    expect(parseInline('see <https://example.com>')).toEqual<readonly MdInline[]>([
      text('see '),
      {
        type: 'link',
        href: 'https://example.com',
        children: [text('https://example.com')],
      },
    ])
    // Rejected scheme stays as plain text.
    const r = parseInline('see <javascript:1>')
    expect(r.some((n) => n.type === 'link')).toBe(false)
  })

  it('parses angle-bracketed Windows file paths with spaces as one link', () => {
    const winPath = String.raw`C:\Users\testuser\AppData\Local\Programs\Universe Editor\resources\docs\user\zh-CN\reference\keyboard-shortcuts.md`
    expect(parseInline(`see <${winPath}>`)).toEqual<readonly MdInline[]>([
      text('see '),
      {
        type: 'link',
        href: winPath,
        children: [text(winPath)],
      },
    ])
  })

  it('links a bare Windows path with spaces in intermediate segments whole', () => {
    const path = String.raw`C:\Users\testuser\AppData\Roaming\Universe Editor\triggers\runs\dbe01ea7-5ea8-4e72-840b-96872a4fa6bd`
    expect(parseInline(`运行目录：${path}`)).toEqual<readonly MdInline[]>([
      text('运行目录：'),
      { type: 'filepath', full: path, path },
    ])
  })

  it('links Program Files paths whole but stops before trailing prose', () => {
    const path = String.raw`C:\Program Files\Universe Editor\resources\a.md`
    expect(parseInline(path)).toEqual<readonly MdInline[]>([{ type: 'filepath', full: path, path }])
    expect(parseInline(String.raw`E:\repo\release 目录`)).toEqual<readonly MdInline[]>([
      { type: 'filepath', full: String.raw`E:\repo\release`, path: String.raw`E:\repo\release` },
      text(' 目录'),
    ])
    expect(parseInline(String.raw`C:\repo is great`)).toEqual<readonly MdInline[]>([
      { type: 'filepath', full: String.raw`C:\repo`, path: String.raw`C:\repo` },
      text(' is great'),
    ])
  })

  it('parses angle-wrapped spaced destinations in explicit links', () => {
    expect(parseInline('[x](<./my file.md>)')).toEqual<readonly MdInline[]>([
      { type: 'link', href: './my file.md', children: [text('x')] },
    ])
    expect(parseInline('<./my file.md>')).toEqual<readonly MdInline[]>([
      { type: 'link', href: './my file.md', children: [text('./my file.md')] },
    ])
  })

  it('parses angle-wrapped spaced image destinations', () => {
    expect(parseInline('![a](<assets/my pic.png>)')).toEqual<readonly MdInline[]>([
      { type: 'image', src: 'assets/my pic.png', alt: 'a' },
    ])
  })

  it('keeps dangerous schemes literal after unwrapping angle destinations', () => {
    const link = '[x](<javascript:alert(1)>)'
    expect(parseInline(link)).toEqual<readonly MdInline[]>([text(link)])
    const image = '![a](<javascript:alert(1)>)'
    expect(parseInline(image)).toEqual<readonly MdInline[]>([text(image)])
  })

  it('parses bare URLs', () => {
    expect(parseInline('visit https://example.com today')).toEqual<readonly MdInline[]>([
      text('visit '),
      {
        type: 'link',
        href: 'https://example.com',
        children: [text('https://example.com')],
      },
      text(' today'),
    ])
  })

  it('parses a bare file:// URI as a link', () => {
    expect(parseInline('see file:///E:/x/a.md now')).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'link', href: 'file:///E:/x/a.md', children: [text('file:///E:/x/a.md')] },
      text(' now'),
    ])
    // A location suffix rides along; the opener splits it off the fsPath.
    expect(parseInline('file:///E:/x/a.md:10:5')).toEqual<readonly MdInline[]>([
      { type: 'link', href: 'file:///E:/x/a.md:10:5', children: [text('file:///E:/x/a.md:10:5')] },
    ])
  })

  it('keeps an http(s) URL containing "file://" as one link', () => {
    // Guards the scheme alternation: the match must not restart at the inner
    // `file://` and truncate the href.
    expect(parseInline('https://host/file://x')).toEqual<readonly MdInline[]>([
      { type: 'link', href: 'https://host/file://x', children: [text('https://host/file://x')] },
    ])
  })

  it('trims a trailing quote and brace from a bare URL', () => {
    const url = 'https://github.com/testuser/universe-editor/actions/runs/47256042767'
    expect(parseInline(`see ${url}"}`)).toEqual<readonly MdInline[]>([
      text('see '),
      { type: 'link', href: url, children: [text(url)] },
      text('"}'),
    ])
  })

  it('keeps wrapping quotes and brackets outside a bare URL', () => {
    const url = 'https://example.com/a'
    expect(parseInline(`look at "${url}" now`)).toEqual<readonly MdInline[]>([
      text('look at "'),
      { type: 'link', href: url, children: [text(url)] },
      text('" now'),
    ])
    expect(parseInline(`'${url}'`)).toEqual<readonly MdInline[]>([
      text("'"),
      { type: 'link', href: url, children: [text(url)] },
      text("'"),
    ])
    expect(parseInline(`[${url}]`)).toEqual<readonly MdInline[]>([
      text('['),
      { type: 'link', href: url, children: [text(url)] },
      text(']'),
    ])
  })

  it('keeps a trailing ] or } inside a bare URL', () => {
    const url = 'https://example.com/a]b}c'
    expect(parseInline(url)).toEqual<readonly MdInline[]>([
      { type: 'link', href: url, children: [text(url)] },
    ])
  })

  it('still strips trailing ASCII punctuation from a bare URL', () => {
    const url = 'https://example.com/a'
    expect(parseInline(`${url},;:!?`)).toEqual<readonly MdInline[]>([
      { type: 'link', href: url, children: [text(url)] },
      text(',;:!?'),
    ])
  })

  it('keeps the closing bracket of a bare IPv6 host', () => {
    const url = 'http://[::1]'
    expect(parseInline(url)).toEqual<readonly MdInline[]>([
      { type: 'link', href: url, children: [text(url)] },
    ])
  })

  it('stops a bare URL at full-width punctuation and CJK prose', () => {
    // `（每 IP …` is prose after the URL, not part of it.
    expect(parseInline('http://0.0.0.0:8788/gallery/register（每 IP 每小时限 10 次）')).toEqual<
      readonly MdInline[]
    >([
      {
        type: 'link',
        href: 'http://0.0.0.0:8788/gallery/register',
        children: [text('http://0.0.0.0:8788/gallery/register')],
      },
      text('（每 IP 每小时限 10 次）'),
    ])
  })

  it('detects a bare Windows directory path (no extension) up to full-width punctuation', () => {
    const dir = String.raw`E:\workspace\universe-editor.worktrees\task1\apps\editor\release`
    expect(parseInline(dir)).toEqual<readonly MdInline[]>([
      { type: 'filepath', full: dir, path: dir },
    ])
    expect(
      parseInline(String.raw`E:\workspace\task1\apps\editor\auth（publish API；token）`),
    ).toEqual<readonly MdInline[]>([
      {
        type: 'filepath',
        full: String.raw`E:\workspace\task1\apps\editor\auth`,
        path: String.raw`E:\workspace\task1\apps\editor\auth`,
      },
      text('（publish API；token）'),
    ])
  })

  it('does not match URLs mid-word', () => {
    // `foohttps://x` — the leading `foo` makes this not look like a URL start.
    expect(parseInline('foohttps://x')).toEqual<readonly MdInline[]>([text('foohttps://x')])
  })

  it('honours backslash escapes', () => {
    expect(parseInline('\\*literal star\\*')).toEqual<readonly MdInline[]>([text('*literal star*')])
  })

  it('treats lone `*` (no closing partner) as literal text', () => {
    expect(parseInline('5 * 3 = 15')).toEqual<readonly MdInline[]>([text('5 * 3 = 15')])
  })

  it('nests bold inside italic and vice versa', () => {
    expect(parseInline('*a **b** c*')).toEqual<readonly MdInline[]>([
      {
        type: 'italic',
        children: [text('a '), { type: 'bold', children: [text('b')] }, text(' c')],
      },
    ])
  })

  it('softbreaks turn into break inlines', () => {
    expect(parseInline('a\nb')).toEqual<readonly MdInline[]>([
      text('a'),
      { type: 'softbreak' },
      text('b'),
    ])
  })
})

describe('parseInline — empty html anchors', () => {
  it('parses an empty <a id="..."></a> as an anchor inline node', () => {
    expect(parseInline('pre <a id="tbl-foo"></a> post')).toEqual<readonly MdInline[]>([
      text('pre '),
      { type: 'anchor', id: 'tbl-foo' },
      text(' post'),
    ])
  })

  it('parses <a name="..."></a> the same way', () => {
    expect(parseInline('x <a name="legacy-y"></a>')).toEqual<readonly MdInline[]>([
      text('x '),
      { type: 'anchor', id: 'legacy-y' },
    ])
  })

  it('keeps non-whitelisted html from producing anchors', () => {
    const cases = [
      '<a href="https://x">y</a>', // has href + content
      '<a id="x">文字</a>', // non-empty content
      '<div id="x"></div>', // not an <a>
      "<a id='x'></a>", // single quotes
      '<a id="x" onclick="e()"></a>', // extra attribute
      '<a id=""></a>', // empty id
    ]
    for (const c of cases) {
      expect(parseInline(c).some((n) => n.type === 'anchor')).toBe(false)
    }
  })

  it('passes the id through verbatim (no slugify / lowercasing)', () => {
    expect(parseInline('<a id="tbl-TUnlockSystemOption_CookSystem"></a>')).toEqual<
      readonly MdInline[]
    >([{ type: 'anchor', id: 'tbl-TUnlockSystemOption_CookSystem' }])
  })

  it('contributes nothing to inlineToText so heading slugs stay clean', () => {
    expect(inlineToText(parseInline('**Cook** <a id="t"></a>'))).toBe('Cook ')
  })

  it('recognizes anchors inside a heading without polluting its slug', () => {
    const nodes = parseMarkdown('## CookSystem <a id="tbl-x"></a>')
    const heading = nodes[0]
    expect(heading?.type).toBe('heading')
    if (heading?.type === 'heading') {
      expect(slugifyHeading(inlineToText(heading.children))).toBe('cooksystem')
    }
  })
})

describe('matchMarkdownLinkAt', () => {
  it('matches a link at the requested index and reports the end past the paren', () => {
    const input = 'see [docs](https://example.com/a) now'
    const m = matchMarkdownLinkAt(input, 4)
    expect(m).toEqual({ label: 'docs', href: 'https://example.com/a', end: 33, image: false })
    expect(input[m!.end - 1]).toBe(')')
    expect(input.slice(m!.end)).toBe(' now')
  })

  it('keeps the label verbatim for the caller to render', () => {
    expect(matchMarkdownLinkAt('见 [**b**](../foo.md) 了', 2)?.label).toBe('**b**')
  })

  it('flags an inline base64 image href', () => {
    const m = matchMarkdownLinkAt('[@i](data:image/png;base64,AAAA)', 0)
    expect(m?.image).toBe(true)
    expect(m?.href).toBe('data:image/png;base64,AAAA')
  })

  it('rejects anything that is not a safe link, leaving it to the char scan', () => {
    expect(matchMarkdownLinkAt('[evil](javascript:alert(1))', 0)).toBeNull()
    expect(matchMarkdownLinkAt('[b](b', 0)).toBeNull()
    // An empty label would render as a zero-width anchor that eats its own text.
    expect(matchMarkdownLinkAt('[](file:///x)', 0)).toBeNull()
    expect(matchMarkdownLinkAt('[spaces](   )', 0)).toBeNull()
    expect(matchMarkdownLinkAt('not at a bracket', 0)).toBeNull()
    expect(matchMarkdownLinkAt('x[ignored](https://example.com)', 0)).toBeNull()
  })

  it('accepts a bare file name whose location looks like a URL scheme', () => {
    expect(matchMarkdownLinkAt('[x](a.ts:12)', 0)?.href).toBe('a.ts:12')
    expect(matchMarkdownLinkAt('[x](a.ts#L12)', 0)?.href).toBe('a.ts#L12')
  })

  it('extracts an authored title separately from the destination', () => {
    expect(matchMarkdownLinkAt('[x](https://example.com "Docs")', 0)).toEqual({
      label: 'x',
      href: 'https://example.com',
      title: 'Docs',
      end: 31,
      image: false,
    })
    expect(matchMarkdownLinkAt("[x](<my file.md> 'Read me')", 0)).toMatchObject({
      href: 'my file.md',
      title: 'Read me',
    })
    expect(matchMarkdownLinkAt('[x](a.md (guide))', 0)).toMatchObject({
      href: 'a.md',
      title: 'guide',
    })
    expect(matchMarkdownLinkAt('[x](https://example.com/a\\"b "say \\"hi\\"")', 0)?.title).toBe(
      'say "hi"',
    )
  })

  it('keeps parenthesized folders in spaced file destinations', () => {
    expect(matchMarkdownLinkAt('[x](C:/Program Files (x86))', 0)).toMatchObject({
      href: 'C:/Program Files (x86)',
    })
    expect(matchMarkdownLinkAt('[x](C:/Program Files (x86))', 0)?.title).toBeUndefined()
  })
})

describe('isSafeHref', () => {
  it('accepts http/https/file', () => {
    expect(isSafeHref('http://x')).toBe(true)
    expect(isSafeHref('https://x')).toBe(true)
    expect(isSafeHref('file:///x')).toBe(true)
  })

  it('rejects javascript:, data:, vbscript:, and bare relative refs', () => {
    expect(isSafeHref('javascript:alert(1)')).toBe(false)
    expect(isSafeHref('data:text/html,...')).toBe(false)
    expect(isSafeHref('vbscript:...')).toBe(false)
    expect(isSafeHref('/relative')).toBe(false)
    expect(isSafeHref('./local')).toBe(false)
  })

  it('is case-insensitive on the scheme prefix', () => {
    expect(isSafeHref('HTTPS://x')).toBe(true)
    expect(isSafeHref('FILE:///x')).toBe(true)
  })
})

describe('isImageDataUrl', () => {
  it('accepts base64 data: URLs with an image/* mime type', () => {
    expect(isImageDataUrl('data:image/png;base64,AAAA')).toBe(true)
    expect(isImageDataUrl('data:image/jpeg;base64,/9j/')).toBe(true)
    expect(isImageDataUrl('data:image/svg+xml;base64,PHN2')).toBe(true)
    expect(isImageDataUrl('DATA:IMAGE/PNG;BASE64,AAAA')).toBe(true)
  })

  it('rejects non-image or non-base64 data: URLs (XSS guard)', () => {
    expect(isImageDataUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false)
    expect(isImageDataUrl('data:image/png,rawtext')).toBe(false)
    expect(isImageDataUrl('https://x/a.png')).toBe(false)
    expect(isImageDataUrl('javascript:alert(1)')).toBe(false)
  })
})

describe('parseInline — data:image embeds', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='

  it('parses ![alt](data:image/...) into an image node', () => {
    expect(parseInline(`![shot](${dataUrl})`)).toEqual<readonly MdInline[]>([
      { type: 'image', src: dataUrl, alt: 'shot' },
    ])
  })

  it('parses [label](data:image/...) into an image node (Codex text form)', () => {
    expect(parseInline(`[@image](${dataUrl})`)).toEqual<readonly MdInline[]>([
      { type: 'image', src: dataUrl, alt: '@image' },
    ])
  })

  it('still rejects non-image data: links as text', () => {
    const r = parseInline('[x](data:text/html;base64,PHNjcmlwdD4=)')
    expect(r.some((n) => n.type === 'image' || n.type === 'link')).toBe(false)
  })
})

describe('parseInline — local image paths', () => {
  it('parses a relative image path into an image node', () => {
    expect(parseInline('![a](./assets/a.png)')).toEqual<readonly MdInline[]>([
      { type: 'image', src: './assets/a.png', alt: 'a' },
    ])
    expect(parseInline('![b](../docs/b.svg)')).toEqual<readonly MdInline[]>([
      { type: 'image', src: '../docs/b.svg', alt: 'b' },
    ])
  })

  it('parses absolute (posix and windows) image paths into image nodes', () => {
    expect(parseInline('![p](/img/p.png)')).toEqual<readonly MdInline[]>([
      { type: 'image', src: '/img/p.png', alt: 'p' },
    ])
    expect(parseInline('![w](C:\\pics\\w.png)')).toEqual<readonly MdInline[]>([
      { type: 'image', src: 'C:\\pics\\w.png', alt: 'w' },
    ])
  })

  it('rejects javascript:/vbscript: image srcs', () => {
    expect(parseInline('![x](javascript:alert(1))').some((n) => n.type === 'image')).toBe(false)
  })
})

describe('isImageSrc', () => {
  it('accepts http(s), file, data:image, and local paths', () => {
    expect(isImageSrc('https://x/a.png')).toBe(true)
    expect(isImageSrc('file:///x/a.png')).toBe(true)
    expect(isImageSrc('data:image/png;base64,AAAA')).toBe(true)
    expect(isImageSrc('./a.png')).toBe(true)
    expect(isImageSrc('../a.png')).toBe(true)
    expect(isImageSrc('/abs/a.png')).toBe(true)
    expect(isImageSrc('C:\\a.png')).toBe(true)
    expect(isImageSrc('C:/a.png')).toBe(true)
  })

  it('rejects dangerous schemes and non-image data URLs', () => {
    expect(isImageSrc('javascript:alert(1)')).toBe(false)
    expect(isImageSrc('vbscript:msgbox(1)')).toBe(false)
    expect(isImageSrc('data:text/html;base64,PHNjcmlwdD4=')).toBe(false)
    expect(isImageSrc('')).toBe(false)
  })
})

describe('isAnchorHref', () => {
  it('accepts a non-empty #fragment', () => {
    expect(isAnchorHref('#section')).toBe(true)
    expect(isAnchorHref('#子结构italkitem')).toBe(true)
  })

  it('rejects a bare #, non-anchors, and mid-string hashes', () => {
    expect(isAnchorHref('#')).toBe(false)
    expect(isAnchorHref('https://x#frag')).toBe(false)
    expect(isAnchorHref('./foo.md#frag')).toBe(false)
  })
})

describe('slugifyHeading', () => {
  it('lowercases, hyphenates spaces, and strips punctuation', () => {
    expect(slugifyHeading('Hello World!')).toBe('hello-world')
    expect(slugifyHeading('  Trim  Me  ')).toBe('trim-me')
  })

  it('keeps CJK letters and matches an authored #anchor target', () => {
    expect(slugifyHeading('子结构：ITalkItem')).toBe('子结构italkitem')
    expect(slugifyHeading('### 子结构：ITalkItem'.replace(/^#+\s*/, ''))).toBe('子结构italkitem')
  })

  it('matches the shared fixture table (same table as the release-notes compiler)', () => {
    // The compiler writes this slug as the site's heading id; a divergence would make an
    // in-app anchor work while the published page dead-links.
    const { cases } = headingSlugCases
    expect(cases.length).toBeGreaterThan(5)
    for (const { text, slug } of cases) {
      expect(slugifyHeading(text), text).toBe(slug)
    }
  })
})

describe('extraHrefSchemes — opt-in explicit-link schemes', () => {
  const OPTIONS = { extraHrefSchemes: ['doc', 'command'] }

  it('keeps unknown schemes as literal text by default', () => {
    const nodes = parseInline('[设置](command:workbench.action.openSettings)')
    expect(nodes).toEqual([text('[设置](command:workbench.action.openSettings)')])
    expect(parseInline('[文档](doc:getting-started/x)')).toEqual([
      text('[文档](doc:getting-started/x)'),
    ])
  })

  it('links an opted-in scheme and keeps the raw href', () => {
    expect(parseInline('[设置](command:workbench.action.openSettings)', OPTIONS)).toEqual([
      { type: 'link', href: 'command:workbench.action.openSettings', children: [text('设置')] },
    ])
  })

  it('is case-insensitive about the scheme but never accepts other schemes', () => {
    expect(parseInline('[x](DOC:a/b)', OPTIONS)[0]).toMatchObject({ type: 'link' })
    expect(parseInline('[x](javascript:alert(1))', OPTIONS)[0]).toEqual({
      type: 'text',
      text: '[x](javascript:alert(1))',
    })
    // `file:` is a pre-existing safe scheme, so opting in changes nothing here.
    expect(parseInline('[x](file:///etc/passwd)', OPTIONS)[0]).toMatchObject({
      type: 'link',
      href: 'file:///etc/passwd',
    })
    expect(parseInline('[x](data:text/html,<b>)', OPTIONS)[0]).toEqual({
      type: 'text',
      text: '[x](data:text/html,<b>)',
    })
  })

  it('never turns bare text into a link', () => {
    expect(parseInline('command:workbench.action.openSettings', OPTIONS)).toEqual([
      text('command:workbench.action.openSettings'),
    ])
    expect(parseInline('<command:workbench.action.openSettings>', OPTIONS)).toEqual([
      text('<command:workbench.action.openSettings>'),
    ])
  })

  it('reaches nested blocks (list items, quotes, tables) without enabling frontmatter', () => {
    const nodes = parseMarkdown(
      [
        '- 见 [文档](doc:a/b)',
        '',
        '> [设置](command:workbench.action.openSettings)',
        '',
        '| 列 |',
        '| --- |',
        '| [文档](doc:a/b) |',
      ].join('\n'),
      OPTIONS,
    )
    const seen: string[] = []
    const visitInline = (inline: readonly MdInline[]): void => {
      for (const node of inline) {
        if (node.type === 'link') {
          seen.push(node.href)
          visitInline(node.children)
        } else if (node.type === 'bold' || node.type === 'italic' || node.type === 'strike') {
          visitInline(node.children)
        }
      }
    }
    const visitNodes = (list: readonly MdNode[]): void => {
      for (const node of list) {
        switch (node.type) {
          case 'paragraph':
          case 'heading':
            visitInline(node.children)
            break
          case 'list':
            for (const item of node.items) {
              visitInline(item.inline)
              if (item.children) visitNodes(item.children)
            }
            break
          case 'blockquote':
            visitNodes(node.children)
            break
          case 'table':
            for (const cell of node.header) visitInline(cell)
            for (const row of node.rows) for (const cell of row) visitInline(cell)
            break
          default:
            break
        }
      }
    }
    visitNodes(nodes)
    expect(seen).toEqual(['doc:a/b', 'command:workbench.action.openSettings', 'doc:a/b'])

    // A `---` inside a nested block stays an hr, and a leading one is still only
    // frontmatter when the caller asked for it.
    const withHr = parseMarkdown('---\n\n- x\n', OPTIONS)
    expect(withHr[0]).toEqual({ type: 'hr', line: 0 })
  })

  it('applies to the shared link matcher only through the option', () => {
    expect(matchMarkdownLinkAt('[x](doc:a)', 0)).toBeNull()
    expect(matchMarkdownLinkAt('[x](doc:a)', 0, OPTIONS)).toMatchObject({ href: 'doc:a' })
    expect(matchMarkdownLinkAt('[x](doc:a)', 0, { extraHrefSchemes: [] })).toBeNull()
  })
})
