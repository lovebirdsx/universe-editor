import { describe, expect, it } from 'vitest'
import {
  applyMermaidSubgraphOverrides,
  parseMermaidSubgraphs,
  setMermaidSubgraphView,
  type MermaidSubgraphView,
} from '../mermaidSubgraphs.js'

function apply(code: string, id: string, view: MermaidSubgraphView): string {
  const edit = setMermaidSubgraphView(code, id, view)
  if (edit === null) return code
  return code.slice(0, edit.start) + edit.text + code.slice(edit.end)
}

describe('parseMermaidSubgraphs', () => {
  it('parses ids, titles, lines and default expanded view', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [My Group]',
      '    A --> B',
      '  end',
      '  subgraph two',
      '    C',
      '  end',
      '  one@{ view: collapsed }',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)).toEqual([
      {
        id: 'one',
        title: 'My Group',
        view: 'collapsed',
        addressable: true,
        startLine: 1,
        endLine: 3,
      },
      { id: 'two', title: 'two', view: 'expanded', addressable: true, startLine: 4, endLine: 6 },
    ])
  })

  it('handles nested subgraphs and explicit expanded view', () => {
    const code = [
      'flowchart LR',
      '  subgraph outer [Outer]',
      '    subgraph inner [Inner]',
      '      A --> B',
      '    end',
      '    C --> D',
      '  end',
      '  outer@{ view: "expanded" }',
    ].join('\n')
    const subgraphs = parseMermaidSubgraphs(code)
    expect(subgraphs.map((s) => [s.id, s.view, s.startLine, s.endLine])).toEqual([
      ['outer', 'expanded', 1, 6],
      ['inner', 'expanded', 2, 4],
    ])
  })

  it('ignores non-flowchart diagrams, comments, directives and frontmatter', () => {
    const sequence = 'sequenceDiagram\n  Alice->>Bob: hi'
    expect(parseMermaidSubgraphs(sequence)).toEqual([])

    const code = [
      '---',
      'config:',
      '  theme: dark',
      '---',
      '%%{init: {"flowchart": {"htmlLabels": true}}}%%',
      '%%{',
      '  init: {}',
      '}%%',
      '%% subgraph fake [Not real]',
      'flowchart TD',
      '  subgraph real [Real]',
      '    %% subgraph commented [Nope]',
      '    A --> B',
      '  end',
      '  real@{ view: collapsed }',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)).toEqual([
      {
        id: 'real',
        title: 'Real',
        view: 'collapsed',
        addressable: true,
        startLine: 10,
        endLine: 13,
      },
    ])
  })

  it('marks anonymous or spaced subgraph ids as not addressable', () => {
    const code = [
      'flowchart TD',
      '  subgraph My Group',
      '    A',
      '  end',
      '  subgraph [Untitled]',
      '    B',
      '  end',
    ].join('\n')
    expect(parseMermaidSubgraphs(code).map((s) => [s.id, s.addressable])).toEqual([
      ['My Group', false],
      ['', false],
    ])
  })

  it('marks ids containing characters Mermaid cannot lex as not addressable', () => {
    const code = [
      'flowchart TD',
      '  subgraph 三个都在做“组合根”的地方',
      '    A',
      '  end',
      '  subgraph 输入、输出',
      '    B',
      '  end',
      '  subgraph g1["三个都在做“组合根”的地方"]',
      '    C',
      '  end',
    ].join('\n')
    expect(parseMermaidSubgraphs(code).map((s) => [s.id, s.addressable])).toEqual([
      ['三个都在做“组合根”的地方', false],
      ['输入、输出', false],
      ['g1', true],
    ])
  })

  it('only treats annotations after the subgraph declaration as view metadata', () => {
    const code = [
      'flowchart TD',
      '  one@{ view: collapsed }',
      '  subgraph one [One]',
      '    A',
      '  end',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)[0]?.view).toBe('expanded')
  })

  it('uses the last view annotation and supports multiline annotations', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end',
      '  one@{',
      '    view: collapsed',
      '  }',
      '  one@{ view: expanded }',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)[0]?.view).toBe('expanded')
  })
  it('only reads top-level YAML view keys, ignoring quotes, comments and nested maps', () => {
    const cases: Array<[string, string, MermaidSubgraphView]> = [
      ['quoted tooltip', 'one@{ tooltip: "see view: collapsed" }', 'expanded'],
      ['single-quoted tooltip', "one@{ tooltip: 'say ''view: collapsed''' }", 'expanded'],
      ['escaped quote tooltip', 'one@{ tooltip: "say \\"view: collapsed\\"" }', 'expanded'],
      ['plain tooltip', 'one@{ tooltip: see view: collapsed }', 'expanded'],
      [
        'trailing view in tooltip',
        'one@{ view: collapsed, tooltip: "see view: expanded" }',
        'collapsed',
      ],
      ['leading tooltip', 'one@{ tooltip: "view: \'collapsed\'", view: expanded }', 'expanded'],
      ['line comment', 'one@{\n    # view: collapsed\n    tooltip: x\n  }', 'expanded'],
      ['comment before key', 'one@{ # view: collapsed\n    view: expanded\n  }', 'expanded'],
      ['nested map', 'one@{ style: { view: collapsed } }', 'expanded'],
      ['nested list', 'one@{ tags: [view: collapsed] }', 'expanded'],
      ['missing yaml separator', 'one@{ view:collapsed }', 'expanded'],
      ['quoted key', 'one@{ "view": collapsed }', 'collapsed'],
      ['duplicate view keys', 'one@{ view: collapsed, view: expanded }', 'expanded'],
    ]
    for (const [name, annotation, expected] of cases) {
      const code = [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        `  ${annotation}`,
      ].join('\n')
      expect(parseMermaidSubgraphs(code)[0]?.view, name).toBe(expected)
    }
  })

  it('supports semicolon-separated statements and annotations after end on the same line', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]; A --> B; end',
      '  subgraph two [Two]',
      '    C --> D',
      '  end two@{ view: collapsed }',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)).toEqual([
      {
        id: 'one',
        title: 'One',
        view: 'expanded',
        addressable: true,
        startLine: 1,
        endLine: 1,
      },
      {
        id: 'two',
        title: 'Two',
        view: 'collapsed',
        addressable: true,
        startLine: 2,
        endLine: 4,
      },
    ])
    const next = apply(code, 'one', 'collapsed')
    expect(parseMermaidSubgraphs(next).map((s) => [s.id, s.view])).toEqual([
      ['one', 'collapsed'],
      ['two', 'collapsed'],
    ])
    expect(next).toContain(
      '  subgraph one [One]; A --> B; end\n  one@{ view: collapsed }\n  subgraph two',
    )
  })

  it('handles annotations after a semicolon following end', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end; one@{ view: collapsed }',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)[0]).toMatchObject({ view: 'collapsed', endLine: 3 })
    expect(apply(code, 'one', 'expanded')).toBe(
      ['flowchart TD', '  subgraph one [One]', '    A', '  end; one@{ view: expanded }'].join('\n'),
    )
  })

  it('does not parse subgraph/end lines inside multiline quoted labels', () => {
    const code = [
      'flowchart TD',
      '  subgraph real ["Line one',
      'subgraph fake [Nope]',
      'end"]',
      '    A',
      '  end',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)).toEqual([
      {
        id: 'real',
        title: 'Line one\nsubgraph fake [Nope]\nend',
        view: 'expanded',
        addressable: true,
        startLine: 1,
        endLine: 5,
      },
    ])
  })

  it('does not split statements inside markdown strings or inline comments', () => {
    const code = [
      'flowchart TD',
      '  subgraph one ["`Line one',
      'subgraph fake',
      'end`"]',
      '    A --> B %% end [not a statement]',
      '  end %% comment',
      '  one@{ view: collapsed } %% comment',
    ].join('\n')
    expect(parseMermaidSubgraphs(code)).toEqual([
      {
        id: 'one',
        title: '`Line one\nsubgraph fake\nend`',
        view: 'collapsed',
        addressable: true,
        startLine: 1,
        endLine: 5,
      },
    ])
  })

  it('accepts flowchart-elk and swimlane-beta headers', () => {
    for (const header of ['flowchart-elk TD', 'swimlane-beta LR']) {
      const code = [header, '  subgraph one [One]', '    A', '  end'].join('\n')
      expect(parseMermaidSubgraphs(code).map((s) => s.id)).toEqual(['one'])
    }
  })

  it('marks every declaration with a duplicate id as not addressable', () => {
    const code = [
      'flowchart TD',
      '  subgraph dup [First]',
      '    A',
      '  end',
      '  subgraph dup [Second]',
      '    B',
      '  end',
      '  dup@{ view: collapsed }',
    ].join('\n')
    const subgraphs = parseMermaidSubgraphs(code)
    expect(subgraphs.map((s) => [s.id, s.addressable])).toEqual([
      ['dup', false],
      ['dup', false],
    ])
    expect(setMermaidSubgraphView(code, 'dup', 'expanded')).toBeNull()
    expect(applyMermaidSubgraphOverrides(code, new Map([['dup', 'expanded']]))).toBe(code)
  })
})

describe('setMermaidSubgraphView', () => {
  it('updates an existing view value preserving other metadata and quotes', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end',
      '  one@{ tooltip: "x", view: "collapsed" }',
    ].join('\n')
    expect(apply(code, 'one', 'expanded')).toBe(
      [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        '  one@{ tooltip: "x", view: "expanded" }',
      ].join('\n'),
    )
  })

  it('inserts the annotation after the matching end with original indentation and CRLF/BOM', () => {
    const code = [
      '﻿flowchart TD',
      '  subgraph one [One]',
      '    subgraph inner [Inner]',
      '      A',
      '    end',
      '  end',
      '  one --> End',
    ].join('\r\n')
    const edit = setMermaidSubgraphView(code, 'one', 'collapsed')
    expect(edit).not.toBeNull()
    const next = code.slice(0, edit!.start) + edit!.text + code.slice(edit!.end)
    expect(next).toBe(
      [
        '﻿flowchart TD',
        '  subgraph one [One]',
        '    subgraph inner [Inner]',
        '      A',
        '    end',
        '  end',
        '  one@{ view: collapsed }',
        '  one --> End',
      ].join('\r\n'),
    )
  })

  it('inserts at EOF when the end line has no trailing newline', () => {
    const code = ['flowchart TD', '  subgraph one [One]', '    A', '  end'].join('\n')
    expect(apply(code, 'one', 'collapsed')).toBe(
      ['flowchart TD', '  subgraph one [One]', '    A', '  end', '  one@{ view: collapsed }'].join(
        '\n',
      ),
    )
  })

  it('is a no-op when already at the target view and for default expanded', () => {
    const code = ['flowchart TD', '  subgraph one [One]', '    A', '  end'].join('\n')
    expect(setMermaidSubgraphView(code, 'one', 'expanded')).toBeNull()
    const collapsed = apply(code, 'one', 'collapsed')
    expect(setMermaidSubgraphView(collapsed, 'one', 'collapsed')).toBeNull()
  })

  it('replaces the last view token across multiple annotations', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end',
      '  one@{ view: collapsed }',
      '  one@{ view: collapsed, tooltip: "x" }',
    ].join('\n')
    expect(apply(code, 'one', 'expanded')).toBe(
      [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        '  one@{ view: collapsed }',
        '  one@{ view: expanded, tooltip: "x" }',
      ].join('\n'),
    )
  })

  it('edits only the real top-level view token when metadata contains view-like text', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end',
      '  one@{ view: collapsed, tooltip: "see view: expanded", style: { view: collapsed } }',
    ].join('\n')
    expect(apply(code, 'one', 'expanded')).toBe(
      [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        '  one@{ view: expanded, tooltip: "see view: expanded", style: { view: collapsed } }',
      ].join('\n'),
    )
  })

  it('inserts a new annotation instead of rewriting view-like text or invalid YAML keys', () => {
    const annotations = [
      'one@{ tooltip: "see view: collapsed" }',
      'one@{ style: { view: collapsed } }',
      'one@{ # view: collapsed\n    tooltip: x\n  }',
      'one@{ view:collapsed }',
    ]
    for (const annotation of annotations) {
      const code = [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        `  ${annotation}`,
      ].join('\n')
      const next = apply(code, 'one', 'collapsed')
      expect(next, annotation).toContain(`  ${annotation}`)
      expect(next, annotation).toContain('\n  one@{ view: collapsed }')
      expect(parseMermaidSubgraphs(next)[0]?.view).toBe('collapsed')
    }
  })

  it('returns null for missing, non-addressable or unclosed subgraphs', () => {
    const code = [
      'flowchart TD',
      '  subgraph My Group',
      '    A',
      '  end',
      '  subgraph open [Open]',
      '    B',
    ].join('\n')
    expect(setMermaidSubgraphView(code, 'missing', 'collapsed')).toBeNull()
    expect(setMermaidSubgraphView(code, 'My Group', 'collapsed')).toBeNull()
    expect(setMermaidSubgraphView(code, 'open', 'collapsed')).toBeNull()
    expect(setMermaidSubgraphView('sequenceDiagram\n  A->>B: x', 'one', 'collapsed')).toBeNull()
  })
})

describe('applyMermaidSubgraphOverrides', () => {
  it('applies multiple overrides in one pass', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A',
      '  end',
      '  subgraph two [Two]',
      '    B',
      '  end',
      '  two@{ view: collapsed }',
    ].join('\n')
    const next = applyMermaidSubgraphOverrides(
      code,
      new Map([
        ['one', 'collapsed'],
        ['two', 'expanded'],
      ]),
    )
    expect(next).toBe(
      [
        'flowchart TD',
        '  subgraph one [One]',
        '    A',
        '  end',
        '  one@{ view: collapsed }',
        '  subgraph two [Two]',
        '    B',
        '  end',
        '  two@{ view: expanded }',
      ].join('\n'),
    )
    expect(parseMermaidSubgraphs(next).map((s) => [s.id, s.view])).toEqual([
      ['one', 'collapsed'],
      ['two', 'expanded'],
    ])
  })
})
