/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  DOM half of the Mermaid reference linkifier: HTML labels (foreignObject), SVG
 *  labels, path splitting, skip regions and idempotence. Geometry is covered by
 *  the Mermaid e2e specs.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import {
  linkifyMermaidContent,
  resolveMermaidLinkTarget,
  type MermaidLinkifyOptions,
} from '../mermaidLinks.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const EMPTY: ReadonlySet<string> = new Set()

afterEach(() => {
  document.body.innerHTML = ''
})

function container(html: string): HTMLDivElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

function linkify(
  root: HTMLElement,
  symbolLabels: ReadonlySet<string> = EMPTY,
  linkClass = 'ref',
): void {
  const options: MermaidLinkifyOptions = { symbolLabels, linkClass }
  linkifyMermaidContent(root, options)
}

describe('linkifyMermaidContent symbols', () => {
  it('wraps an HTML label in an anchor without changing its text', () => {
    const root = container('<p><span>EditorService</span></p>')
    linkify(root, new Set(['EditorService']))
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute('data-symbol')).toBe('EditorService')
    expect(anchor?.getAttribute('href')).toBe('#')
    expect(anchor?.getAttribute('class')).toBe('ref')
    expect(anchor?.getAttribute('title')).toBe('EditorService')
    expect(anchor?.textContent).toBe('EditorService')
    expect(root.querySelectorAll('a')).toHaveLength(1)
  })

  it('wraps the deepest matching element only', () => {
    const root = container('<p><span><strong>EditorService</strong></span></p>')
    linkify(root, new Set(['EditorService']))
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(anchor?.parentElement?.localName).toBe('strong')
  })

  it('wraps an SVG tspan with an SVG anchor', () => {
    const root = container('<svg><g><text><tspan>EditorService</tspan></text></g></svg>')
    linkify(root, new Set(['EditorService']))
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor).not.toBeNull()
    expect(anchor?.namespaceURI).toBe(SVG_NS)
    expect(anchor?.querySelector('tspan')?.textContent).toBe('EditorService')
  })

  it('normalizes emphasis markers and trailing call parens when matching', () => {
    const emphasized = container('<p><strong>**Foo**</strong></p>')
    linkify(emphasized, new Set(['Foo']))
    expect(emphasized.querySelector('a[data-symbol="Foo"]')).not.toBeNull()

    const call = container('<p>openFileLink()</p>')
    linkify(call, new Set(['openFileLink']))
    expect(call.querySelector('a[data-symbol="openFileLink"]')).not.toBeNull()
  })

  it('keeps dunder identifiers intact', () => {
    const root = container('<p>__init__</p>')
    linkify(root, new Set(['__init__']))
    expect(root.querySelector('a[data-symbol="__init__"]')).not.toBeNull()
  })

  it('does not wrap when the label is not an exact symbol', () => {
    const root = container('<p>Calling EditorService now</p>')
    linkify(root, new Set(['EditorService']))
    expect(root.querySelector('a')).toBeNull()
  })
})

describe('linkifyMermaidContent file paths', () => {
  it('splits a path with line info inside HTML text', () => {
    const root = container('<p>See src/foo.ts:42 now</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute('data-path')).toBe('src/foo.ts')
    expect(anchor?.getAttribute('data-line')).toBe('42')
    expect(anchor?.textContent).toBe('src/foo.ts:42')
    expect(root.textContent).toBe('See src/foo.ts:42 now')
  })

  it('creates a tspan inside an SVG path anchor', () => {
    const root = container('<svg><text>src/foo.ts:7</text></svg>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.namespaceURI).toBe(SVG_NS)
    expect(anchor?.querySelector('tspan')?.textContent).toBe('src/foo.ts:7')
    expect(anchor?.getAttribute('data-testid')).toBe('mermaid-filepath-link')
  })

  it('links a bare filename with a line range and keeps its text', () => {
    const root = container('<p>ShowTimelineConfigOperation.ts:324-362</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('ShowTimelineConfigOperation.ts')
    expect(anchor?.getAttribute('data-line')).toBe('324')
    expect(anchor?.getAttribute('data-endline')).toBe('362')
    expect(root.textContent).toBe('ShowTimelineConfigOperation.ts:324-362')
  })

  it('links a bare filename that is the whole text node', () => {
    const root = container('<p>ShowTimelineConfigOperation.ts</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('ShowTimelineConfigOperation.ts')
    expect(anchor?.textContent).toBe('ShowTimelineConfigOperation.ts')
    expect(root.querySelectorAll('a')).toHaveLength(1)
  })

  it('leaves a bare filename inside a sentence alone', () => {
    const root = container('<p>调用 ShowTimelineConfigOperation.ts 完成</p>')
    linkify(root)
    expect(root.querySelector('a')).toBeNull()
  })

  it('links a bare filename with a line inside a sentence', () => {
    const root = container('<p>调用 ShowTimelineConfigOperation.ts:324 完成</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('ShowTimelineConfigOperation.ts')
    expect(anchor?.getAttribute('data-line')).toBe('324')
    expect(root.textContent).toBe('调用 ShowTimelineConfigOperation.ts:324 完成')
  })

  it('leaves labels without a path untouched', () => {
    const root = container('<p>EditorService</p>')
    linkify(root)
    expect(root.innerHTML).toBe('<p>EditorService</p>')
  })
})

describe('linkifyMermaidContent safety', () => {
  it('skips style, title and defs regions', () => {
    const root = document.createElement('div')
    const svg = document.createElementNS(SVG_NS, 'svg')
    for (const tag of ['style', 'title']) {
      const el = document.createElementNS(SVG_NS, tag)
      el.textContent = 'src/foo.ts'
      svg.append(el)
    }
    const defs = document.createElementNS(SVG_NS, 'defs')
    const defsText = document.createElementNS(SVG_NS, 'text')
    defsText.textContent = 'src/foo.ts'
    defs.append(defsText)
    const group = document.createElementNS(SVG_NS, 'g')
    const text = document.createElementNS(SVG_NS, 'text')
    text.textContent = 'src/foo.ts'
    group.append(text)
    svg.append(defs, group)
    root.append(svg)
    document.body.appendChild(root)

    linkify(root, new Set(['src/foo.ts']))
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(root.querySelector('a')?.closest('g')).not.toBeNull()
  })

  it('skips content already inside an anchor', () => {
    const root = container('<p><a href="#">src/foo.ts</a></p>')
    linkify(root)
    expect(root.querySelectorAll('a')).toHaveLength(1)
  })

  it('is idempotent across repeated passes', () => {
    const root = container('<svg><text>src/foo.ts:7</text><text>EditorService</text></svg>')
    linkify(root, new Set(['EditorService']))
    linkify(root, new Set(['EditorService']))
    expect(root.querySelectorAll('a')).toHaveLength(2)
    expect(root.querySelectorAll('a[data-mermaid-link="symbol"]')).toHaveLength(1)
    expect(root.querySelectorAll('a[data-mermaid-link="file"]')).toHaveLength(1)
  })
})

describe('resolveMermaidLinkTarget', () => {
  it('resolves a symbol from a descendant target', () => {
    const root = container('<svg><text><tspan>EditorService</tspan></text></svg>')
    linkify(root, new Set(['EditorService']))
    const tspan = root.querySelector('tspan')
    expect(resolveMermaidLinkTarget(tspan)).toEqual({
      kind: 'symbol',
      symbol: 'EditorService',
    })
  })

  it('resolves path line and column data', () => {
    const root = container('<p>src/foo.ts:42:7</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(resolveMermaidLinkTarget(anchor)).toEqual({
      kind: 'file',
      path: 'src/foo.ts',
      line: 42,
      col: 7,
    })
  })

  it('returns null for unrelated targets and malformed anchors', () => {
    expect(resolveMermaidLinkTarget(document.createElement('p'))).toBeNull()
    const anchor = document.createElement('a')
    anchor.setAttribute('data-mermaid-link', 'file')
    expect(resolveMermaidLinkTarget(anchor)).toBeNull()
    anchor.setAttribute('data-mermaid-link', 'symbol')
    expect(resolveMermaidLinkTarget(anchor)).toBeNull()
  })
})
