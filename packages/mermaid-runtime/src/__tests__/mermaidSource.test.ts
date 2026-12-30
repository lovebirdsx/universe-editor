import { describe, expect, it } from 'vitest'
import { prepareMermaidSource } from '../mermaidSource.js'

describe('prepareMermaidSource', () => {
  it('rewrites composite quoted node labels starting with backticks', () => {
    const code =
      'flowchart TD\n  EREG["`EditorServiceRegistration`<br/>收集 `clientChannelServices`"]'
    expect(prepareMermaidSource(code)).toBe(
      'flowchart TD\n  EREG["<span>EditorServiceRegistration</span><br/>收集 <span>clientChannelServices</span>"]',
    )
  })

  it('rewrites composite labels that do not start with a backtick', () => {
    expect(prepareMermaidSource('flowchart TD\n  A["描述 `Foo` 和 `Bar`"]')).toBe(
      'flowchart TD\n  A["描述 <span>Foo</span> 和 <span>Bar</span>"]',
    )
  })

  it('covers edge labels and subgraph titles', () => {
    const code = [
      'flowchart TD',
      '  A -->|"`openDialog()` 调用 `EditorService`"| B',
      '  subgraph S["`EditorService` 收集 `ClientChannelServices`"]',
      '    A',
      '  end',
    ].join('\n')
    const prepared = prepareMermaidSource(code)
    expect(prepared).toContain(
      'A -->|"<span>openDialog()</span> 调用 <span>EditorService</span>"| B',
    )
    expect(prepared).toContain(
      'subgraph S["<span>EditorService</span> 收集 <span>ClientChannelServices</span>"]',
    )
  })

  it('handles unquoted node and edge labels', () => {
    const code = [
      'graph LR',
      '  A[`Foo` 描述 `Bar`] -->|`Foo` 和 `Bar`| B',
      '  subgraph S[`Foo` 组]',
      '    A',
      '  end',
    ].join('\n')
    const prepared = prepareMermaidSource(code)
    expect(prepared).toContain(
      'A[<span>Foo</span> 描述 <span>Bar</span>] -->|<span>Foo</span> 和 <span>Bar</span>| B',
    )
    expect(prepared).toContain('subgraph S[<span>Foo</span> 组]')
  })

  it('rewrites file path spans and leaves bare paths untouched', () => {
    const code = 'flowchart TD\n  EREG["`Foo` 见 `src/foo.ts:42` 与 src/bar.ts:7<br/>`src/baz.ts`"]'
    expect(prepareMermaidSource(code)).toBe(
      'flowchart TD\n  EREG["<span>Foo</span> 见 <span>src/foo.ts:42</span> 与 src/bar.ts:7<br/><span>src/baz.ts</span>"]',
    )
  })

  it('leaves whole-label markdown strings unchanged', () => {
    const code = [
      'flowchart TD',
      '  A["`EditorService`"]',
      '  B["`**Foo**`"]',
      '  C["`src/foo.ts:42`"]',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(code)
  })

  it('keeps non-symbol backticks visible and breaks a leading markdown-string parse', () => {
    expect(prepareMermaidSource('flowchart TD\n  A["运行 `npm install` 完成"]')).toBe(
      'flowchart TD\n  A["运行 `npm install` 完成"]',
    )
    expect(prepareMermaidSource('flowchart TD\n  A["`npm install` 描述 `Foo`"]')).toBe(
      'flowchart TD\n  A["#96;npm install` 描述 <span>Foo</span>"]',
    )
  })

  it('passes subgraph view annotations through unchanged', () => {
    const code = [
      'flowchart TD',
      '  subgraph one [One]',
      '    A --> B',
      '  end',
      '  one@{ view: collapsed }',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(code)
  })

  it('quotes bare subgraph titles with characters Mermaid cannot lex', () => {
    const code = [
      'flowchart TB',
      '    subgraph 三个都在做“组合根”的地方',
      '        M["Main.ts<br/>进程入口"]',
      '    end',
      '    M --> S',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(
      [
        'flowchart TB',
        '    subgraph "三个都在做“组合根”的地方"',
        '        M["Main.ts<br/>进程入口"]',
        '    end',
        '    M --> S',
      ].join('\n'),
    )
    expect(prepareMermaidSource(prepareMermaidSource(code))).toBe(prepareMermaidSource(code))
  })

  it('quotes bare subgraph titles containing CJK punctuation or emoji', () => {
    expect(prepareMermaidSource('flowchart TD\n  subgraph 输入、输出：结果')).toBe(
      'flowchart TD\n  subgraph "输入、输出：结果"',
    )
    expect(prepareMermaidSource('flowchart TD\n  subgraph 状态😀同步')).toBe(
      'flowchart TD\n  subgraph "状态😀同步"',
    )
    expect(prepareMermaidSource('flowchart TD\n  subgraph 输入、输出; A --> B')).toBe(
      'flowchart TD\n  subgraph "输入、输出"; A --> B',
    )
  })

  it('quotes unsafe subgraph titles in BOM/CRLF sources and skips comments, directives and frontmatter', () => {
    const code = [
      '﻿---',
      'title: 标题、说明',
      '---',
      '%%{init: {"theme": "dark"}}%%',
      'flowchart TD',
      '  %% subgraph 注释、标题',
      '  subgraph 输入、输出',
      '    A',
      '  end',
    ].join('\r\n')
    const prepared = prepareMermaidSource(code)
    expect(prepared).toContain('﻿---\r\ntitle: 标题、说明\r\n---\r\n')
    expect(prepared).toContain('%%{init: {"theme": "dark"}}%%\r\n')
    expect(prepared).toContain('  %% subgraph 注释、标题\r\n')
    expect(prepared).toContain('  subgraph "输入、输出"\r\n')
    expect(prepareMermaidSource(prepared)).toBe(prepared)
  })

  it('leaves safe or explicit subgraph declarations unchanged', () => {
    const code = [
      'flowchart TD',
      '  subgraph 三个都在做组合根的地方',
      '    A',
      '  end',
      '  subgraph g1["三个都在做“组合根”的地方"]',
      '    B',
      '  end',
      '  subgraph "三个都在做“组合根”的地方"',
      '    C',
      '  end',
      '  subgraph g2 [括号标题]',
      '    D',
      '  end',
      '  subgraph quoted [含 "引号" 的标题]',
      '    E',
      '  end',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(code)
  })

  it('escapes HTML in rewritten span display text', () => {
    expect(prepareMermaidSource('flowchart TD\n  A["描述 `Foo(\'<tag>\')` 结束"]')).toBe(
      'flowchart TD\n  A["描述 <span>Foo(&#39;&lt;tag&gt;&#39;)</span> 结束"]',
    )
  })

  it('handles leading unpaired backticks without changing ordinary text', () => {
    expect(prepareMermaidSource('flowchart TD\n  A["`Foo 描述"]')).toBe(
      'flowchart TD\n  A["#96;Foo 描述"]',
    )
    expect(prepareMermaidSource('flowchart TD\n  A[开始] --> B[结束]')).toBe(
      'flowchart TD\n  A[开始] --> B[结束]',
    )
  })

  it('skips frontmatter, comments, init directives and non-label statements', () => {
    const code = [
      '---',
      'title: "`Front` and `Back`"',
      '---',
      '%% A["`Foo` 描述 `Bar`"]',
      '%%{init: {"theme": "dark"}}%%',
      'flowchart TD',
      '  click A "`Foo`"',
      '  classDef foo fill:#fff',
      '  style A fill:#fff',
      '  linkStyle default stroke:#374151',
      '  accTitle: 说明 `Foo` 与 `Bar`',
      '  accDescr: 说明 `Foo` 与 `Bar`',
      '  A["描述 `Foo` 和 `Bar`"]',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(
      code.replace('A["描述 `Foo` 和 `Bar`"]', 'A["描述 <span>Foo</span> 和 <span>Bar</span>"]'),
    )
  })

  it('rewrites node ids that start with statement keywords', () => {
    const code = [
      'flowchart TB',
      '  STYLE["`applyDisabledEffect`<br/>线 `foo`"]:::accent',
      '  TITLE["`statusProvider.openSurface`<br/>标题"]:::context',
      '  CLASS["`Foo` 和 `Bar`"]',
      '  title["`Foo` 和 `Bar`"]',
      '  click["`Foo` 和 `Bar`"]',
      '  href["`Foo` 和 `Bar`"]',
      '  accTitle["`Foo` 和 `Bar`"]',
      '  accDescr["`Foo` 和 `Bar`"]',
    ].join('\n')
    expect(prepareMermaidSource(code)).toBe(
      [
        'flowchart TB',
        '  STYLE["<span>applyDisabledEffect</span><br/>线 <span>foo</span>"]:::accent',
        '  TITLE["<span>statusProvider.openSurface</span><br/>标题"]:::context',
        '  CLASS["<span>Foo</span> 和 <span>Bar</span>"]',
        '  title["<span>Foo</span> 和 <span>Bar</span>"]',
        '  click["<span>Foo</span> 和 <span>Bar</span>"]',
        '  href["<span>Foo</span> 和 <span>Bar</span>"]',
        '  accTitle["<span>Foo</span> 和 <span>Bar</span>"]',
        '  accDescr["<span>Foo</span> 和 <span>Bar</span>"]',
      ].join('\n'),
    )
  })

  it('leaves non-flowchart diagrams untouched', () => {
    const code = 'sequenceDiagram\n  participant P as `HostDialogs`\n  P->>P: 调用 `run()` 完成'
    expect(prepareMermaidSource(code)).toBe(code)
  })

  it('preserves BOM and CRLF and is idempotent', () => {
    const code = '﻿flowchart TD\r\n  A["描述 `Foo` 和 `Bar`"]'
    const prepared = prepareMermaidSource(code)
    expect(prepared).toBe('﻿flowchart TD\r\n  A["描述 <span>Foo</span> 和 <span>Bar</span>"]')
    expect(prepareMermaidSource(prepared)).toBe(prepared)
  })

  it('skips rewriting when htmlLabels are explicitly disabled', () => {
    const directive = [
      '%%{init: {"flowchart": {"htmlLabels": false}}}%%',
      'flowchart TD',
      '  A["描述 `Foo`"]',
    ].join('\n')
    expect(prepareMermaidSource(directive)).toBe(directive)
    const frontmatter = [
      '---',
      'config:',
      '  flowchart:',
      '    htmlLabels: false',
      '---',
      'flowchart TD',
      '  A["描述 `Foo`"]',
    ].join('\n')
    expect(prepareMermaidSource(frontmatter)).toBe(frontmatter)
  })

  it('only treats config lines as htmlLabels switches and ignores quotes inside code spans', () => {
    expect(prepareMermaidSource('flowchart TD\n  A["说明 htmlLabels: false 与 `Foo`"]')).toBe(
      'flowchart TD\n  A["说明 htmlLabels: false 与 <span>Foo</span>"]',
    )
    expect(prepareMermaidSource('flowchart TD\n  A["`Foo("x")`"]')).toBe(
      'flowchart TD\n  A["`Foo("x")`"]',
    )
  })
})
