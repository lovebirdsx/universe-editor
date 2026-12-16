/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Symbol-label extraction from Mermaid source. The DOM half of mermaidLinks
 *  lives in mermaidLinks.dom.test.tsx; reference matching itself is covered by
 *  services/languageFeatures/__tests__/symbolReference.test.ts.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { extractMermaidSymbolLabels } from '../mermaidLinks.js'

function source(lines: readonly string[]): string {
  return lines.join('\n')
}

describe('extractMermaidSymbolLabels', () => {
  it('extracts whole-label markdown strings and skips file paths', () => {
    const labels = extractMermaidSymbolLabels(
      source([
        'graph TD',
        '  A["`EditorService`"] --> B["`openFileLink()`"]',
        '  C["`src/foo.ts:42`"]',
      ]),
    )
    expect([...labels].sort()).toEqual(['EditorService', 'openFileLink'])
  })

  it('reads several labels on the same line', () => {
    const labels = extractMermaidSymbolLabels(source(['graph TD', '  A["`Foo`"] --> B["`Bar`"]']))
    expect([...labels].sort()).toEqual(['Bar', 'Foo'])
  })

  it('skips frontmatter, comments and init directives', () => {
    const labels = extractMermaidSymbolLabels(
      source([
        '---',
        'title: "`Frontmatter`"',
        '---',
        '%% `Comment`',
        '%%{init: {',
        '  "theme": "dark"',
        '}}%%',
        'graph TD',
        '  A["`Body`"]',
      ]),
    )
    expect([...labels]).toEqual(['Body'])
  })

  it('ignores an unpaired backtick', () => {
    expect(extractMermaidSymbolLabels(source(['A["`Foo"]'])).size).toBe(0)
  })

  it('rejects prose, URLs and paths', () => {
    const labels = extractMermaidSymbolLabels(
      source([
        'graph TD',
        '  A["`npm install`"] --> B["`https://example.com`"]',
        '  C["`src/foo.ts`"] --> D["`EditorService.ts`"]',
      ]),
    )
    expect(labels.size).toBe(0)
  })

  it('rejects over-long labels', () => {
    expect(extractMermaidSymbolLabels(source([`A["\`${'a'.repeat(201)}\`"]`])).size).toBe(0)
  })

  it('accepts identifiers, qualified names and calls', () => {
    const code = source([
      'graph TD',
      '  A["`$foo`"] --> B["`foo_bar`"]',
      '  C["`Foo.Bar`"] --> D["`Foo::Bar`"]',
      '  E["`openFileLink()`"] --> F["`Foo#bar`"]',
    ])
    expect([...extractMermaidSymbolLabels(code)].sort()).toEqual([
      '$foo',
      'Foo#bar',
      'Foo.Bar',
      'Foo::Bar',
      'foo_bar',
      'openFileLink',
    ])
  })

  it('extracts call labels without their arguments', () => {
    const code = source([
      'graph TD',
      '  A["`CapabilityUnavailableError(\'DataWrite.G3\')`"] --> B["`SurfaceProvider.handleRequest(\'revert\')`"]',
    ])
    expect([...extractMermaidSymbolLabels(code)].sort()).toEqual([
      'CapabilityUnavailableError',
      'SurfaceProvider.handleRequest',
    ])
  })

  it('accepts non-ASCII identifiers', () => {
    const labels = extractMermaidSymbolLabels(source(['graph TD', '  A["`价格计算`"]']))
    expect([...labels]).toEqual(['价格计算'])
  })

  it('strips real emphasis markers but keeps dunder identifiers intact', () => {
    const labels = extractMermaidSymbolLabels(
      source(['graph TD', '  A["`**Foo**`"] --> B["`__Bar__`"] --> C["`__init__`"]']),
    )
    expect([...labels].sort()).toEqual(['Foo', '__Bar__', '__init__'])
  })

  it('deduplicates repeated labels', () => {
    const labels = extractMermaidSymbolLabels(source(['graph TD', '  A["`Foo`"] --> B["`Foo`"]']))
    expect([...labels]).toEqual(['Foo'])
  })

  it('does not scan fenced code or plain text', () => {
    expect(extractMermaidSymbolLabels('graph TD; A["EditorService"]').size).toBe(0)
  })

  it('extracts inline backtick spans from sequence labels', () => {
    const labels = extractMermaidSymbolLabels(
      source([
        'sequenceDiagram',
        '  participant P as `HostDialogs`',
        '  P->>S: 调用 `getShimContext` 后 `resume()` 结束',
        '  Note over D: 按 `Binding` 身份匹配',
      ]),
    )
    expect([...labels].sort()).toEqual(['Binding', 'HostDialogs', 'getShimContext', 'resume'])
  })

  it('extracts several spans on one sequence line', () => {
    const labels = extractMermaidSymbolLabels(
      source(['sequenceDiagram', '  A->>B: `Foo` and `Bar()`']),
    )
    expect([...labels].sort()).toEqual(['Bar', 'Foo'])
  })
})
