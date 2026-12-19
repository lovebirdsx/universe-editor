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
  symbolsEnabled = symbolLabels.size > 0,
): void {
  const options: MermaidLinkifyOptions = { symbolsEnabled, symbolLabels, linkClass }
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

    const withArgs = container("<p>CapabilityUnavailableError('DataWrite.G3')</p>")
    linkify(withArgs, new Set(['CapabilityUnavailableError']))
    const argsAnchor = withArgs.querySelector('a[data-symbol="CapabilityUnavailableError"]')
    expect(argsAnchor?.textContent).toBe("CapabilityUnavailableError('DataWrite.G3')")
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

describe('linkifyMermaidContent inline code spans', () => {
  it('links an inline SVG message symbol and removes the backticks', () => {
    const root = container('<svg><text>调用 `getShimContext` 取快照</text></svg>')
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor?.namespaceURI).toBe(SVG_NS)
    expect(anchor?.getAttribute('data-symbol')).toBe('getShimContext')
    expect(anchor?.querySelector('tspan')?.textContent).toBe('getShimContext')
    expect(anchor?.querySelector('tspan')?.hasAttribute('x')).toBe(false)
    expect(anchor?.querySelector('tspan')?.hasAttribute('dx')).toBe(false)
    expect(root.textContent).toBe('调用 getShimContext 取快照')
    expect(root.querySelectorAll('a')).toHaveLength(1)
  })

  it('links a whole participant alias inside its tspan', () => {
    const root = container('<svg><text><tspan>`HostDialogs`</tspan></text></svg>')
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor?.getAttribute('data-symbol')).toBe('HostDialogs')
    expect(anchor?.textContent).toBe('HostDialogs')
    expect(root.textContent).toBe('HostDialogs')
  })

  it('links several spans in one text node and preserves surrounding text', () => {
    const root = container('<svg><text>A `FooBar` B `openFileLink()` C</text></svg>')
    linkify(root, EMPTY, 'ref', true)
    const anchors = Array.from(root.querySelectorAll('a[data-mermaid-link="symbol"]'))
    expect(anchors.map((anchor) => anchor.getAttribute('data-symbol'))).toEqual([
      'FooBar',
      'openFileLink',
    ])
    expect(anchors.map((anchor) => anchor.textContent)).toEqual(['FooBar', 'openFileLink()'])
    expect(root.textContent).toBe('A FooBar B openFileLink() C')
  })

  it('handles HTML labels and qualified names', () => {
    const root = container('<p>调用 <span>`UiRenderServiceAdapter.DispatchEvent`</span> 结束</p>')
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor?.namespaceURI).not.toBe(SVG_NS)
    expect(anchor?.getAttribute('data-symbol')).toBe('UiRenderServiceAdapter.DispatchEvent')
    expect(root.textContent).toBe('调用 UiRenderServiceAdapter.DispatchEvent 结束')
  })

  it('links a qualified call span without its arguments', () => {
    const root = container(
      "<svg><text>调用 `SurfaceProvider.handleRequest('revert')` 结束</text></svg>",
    )
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="symbol"]')
    expect(anchor?.getAttribute('data-symbol')).toBe('SurfaceProvider.handleRequest')
    expect(anchor?.textContent).toBe("SurfaceProvider.handleRequest('revert')")
    expect(root.textContent).toBe("调用 SurfaceProvider.handleRequest('revert') 结束")
  })

  it('links a backtick-wrapped @ref file span without its version tag', () => {
    const root = container(
      '<svg><text>看 `Common/Misc/EngineCapabilityClient.ts:212@base` 结束</text></svg>',
    )
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('Common/Misc/EngineCapabilityClient.ts')
    expect(anchor?.getAttribute('data-line')).toBe('212')
    expect(anchor?.textContent).toBe('Common/Misc/EngineCapabilityClient.ts:212@base')
    expect(root.textContent).toBe('看 Common/Misc/EngineCapabilityClient.ts:212@base 结束')
  })

  it('keeps emphasis markers inside backticks literal', () => {
    const root = container('<p>`**Foo**`</p>')
    linkify(root, new Set(['Foo']), 'ref', true)
    expect(root.querySelector('a')).toBeNull()
    expect(root.textContent).toBe('`**Foo**`')
  })

  it('does not link symbols when symbol references are disabled', () => {
    const root = container('<p>调用 `EditorService` 完成</p>')
    linkify(root, new Set(['EditorService']), 'ref', false)
    expect(root.querySelector('a')).toBeNull()
    expect(root.textContent).toBe('调用 `EditorService` 完成')
  })

  it('does not pair backticks across sibling tspans', () => {
    const root = container('<svg><text><tspan>`Foo</tspan><tspan>Bar`</tspan></text></svg>')
    linkify(root, EMPTY, 'ref', true)
    expect(root.querySelector('a')).toBeNull()
    expect(root.textContent).toBe('`FooBar`')
  })

  it('consumes a whole-span file path and drops its backticks', () => {
    const root = container('<svg><text>见 `src/foo.ts:2` 结束</text></svg>')
    linkify(root, EMPTY, 'ref', true)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('src/foo.ts')
    expect(anchor?.getAttribute('data-line')).toBe('2')
    expect(anchor?.querySelector('tspan')?.textContent).toBe('src/foo.ts:2')
    expect(root.textContent).toBe('见 src/foo.ts:2 结束')
  })

  it('does not cut a path out of an unconsumed backtick span', () => {
    const root = container('<p>说明 `call src/foo.ts now` 结束</p>')
    linkify(root, EMPTY, 'ref', true)
    expect(root.querySelector('a')).toBeNull()
    expect(root.textContent).toBe('说明 `call src/foo.ts now` 结束')
  })

  it('is idempotent for inline spans', () => {
    const root = container('<svg><text>`Foo` 和 `Bar`</text></svg>')
    linkify(root, EMPTY, 'ref', true)
    linkify(root, EMPTY, 'ref', true)
    expect(root.querySelectorAll('a[data-mermaid-link="symbol"]')).toHaveLength(2)
  })
})

describe('linkifyMermaidContent composite labels', () => {
  it('links several symbol spans inside one composite HTML label', () => {
    const root = container(
      '<p><span>EditorServiceRegistration</span><br>收集 <span>clientChannelServices</span></p>',
    )
    linkify(root, new Set(['EditorServiceRegistration', 'clientChannelServices']))
    const anchors = Array.from(root.querySelectorAll('a[data-mermaid-link="symbol"]'))
    expect(anchors.map((anchor) => anchor.getAttribute('data-symbol'))).toEqual([
      'EditorServiceRegistration',
      'clientChannelServices',
    ])
    expect(anchors.map((anchor) => anchor.textContent)).toEqual([
      'EditorServiceRegistration',
      'clientChannelServices',
    ])
    expect(anchors.map((anchor) => anchor.getAttribute('href'))).toEqual(['#', '#'])
    expect(root.textContent).toBe('EditorServiceRegistration收集 clientChannelServices')
  })

  it('keeps symbol and file-path links working in the same composite label', () => {
    const root = container(
      '<p>见 <span>Foo</span> 的 <span>src/foo.ts:42</span> 与 src/bar.ts:7<br>结束</p>',
    )
    linkify(root, new Set(['Foo']))
    const symbol = root.querySelector('a[data-mermaid-link="symbol"]')
    const files = Array.from(root.querySelectorAll('a[data-mermaid-link="file"]'))
    expect(symbol?.getAttribute('data-symbol')).toBe('Foo')
    expect(files.map((anchor) => anchor.getAttribute('data-path'))).toEqual([
      'src/foo.ts',
      'src/bar.ts',
    ])
    expect(files.map((anchor) => anchor.getAttribute('data-line'))).toEqual(['42', '7'])
    expect(root.textContent).toBe('见 Foo 的 src/foo.ts:42 与 src/bar.ts:7结束')
  })

  it('leaves non-symbol backticks literal and ordinary labels untouched', () => {
    const root = container('<p>运行 `npm install` 完成 <span>Foo</span><br>普通描述</p>')
    linkify(root, new Set(['Foo']))
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(root.querySelector('a')?.getAttribute('data-symbol')).toBe('Foo')
    expect(root.textContent).toBe('运行 `npm install` 完成 Foo普通描述')
  })

  it('keeps symbol spans inert when symbols are disabled but links paths', () => {
    const root = container('<p>调用 <span>Foo</span> 完成 <span>src/foo.ts:2</span></p>')
    linkify(root, new Set(['Foo']), 'ref', false)
    expect(root.querySelector('a[data-mermaid-link="symbol"]')).toBeNull()
    expect(root.querySelector('a[data-mermaid-link="file"]')?.getAttribute('data-path')).toBe(
      'src/foo.ts',
    )
    expect(root.textContent).toBe('调用 Foo 完成 src/foo.ts:2')
  })

  it('is idempotent for composite spans', () => {
    const root = container(
      '<p><span>Foo</span><br>收集 <span>Bar</span> <span>src/foo.ts:2</span></p>',
    )
    const symbols = new Set(['Foo', 'Bar'])
    linkify(root, symbols)
    linkify(root, symbols)
    expect(root.querySelectorAll('a[data-mermaid-link="symbol"]')).toHaveLength(2)
    expect(root.querySelectorAll('a[data-mermaid-link="file"]')).toHaveLength(1)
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

  it('links a slash-separated line list to its first line', () => {
    const root = container('<p>P4ClientDataManager.ts:841/843/899</p>')
    linkify(root)
    const anchor = root.querySelector('a[data-mermaid-link="file"]')
    expect(anchor?.getAttribute('data-path')).toBe('P4ClientDataManager.ts')
    expect(anchor?.getAttribute('data-line')).toBe('841')
    expect(anchor?.textContent).toBe('P4ClientDataManager.ts:841/843/899')
  })

  it('links comma line lists and @ref suffixes to their first line', () => {
    const root = container(
      '<p>P4ClientDataManager.ts:841,843 and Common/Misc/EngineCapabilityClient.ts:212@base</p>',
    )
    linkify(root)
    const anchors = [...root.querySelectorAll('a[data-mermaid-link="file"]')]
    expect(anchors.map((anchor) => anchor.getAttribute('data-path'))).toEqual([
      'P4ClientDataManager.ts',
      'Common/Misc/EngineCapabilityClient.ts',
    ])
    expect(anchors.map((anchor) => anchor.getAttribute('data-line'))).toEqual(['841', '212'])
    expect(anchors.map((anchor) => anchor.textContent)).toEqual([
      'P4ClientDataManager.ts:841,843',
      'Common/Misc/EngineCapabilityClient.ts:212@base',
    ])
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
