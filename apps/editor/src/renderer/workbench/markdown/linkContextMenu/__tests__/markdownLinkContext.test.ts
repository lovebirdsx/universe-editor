import { describe, expect, it } from 'vitest'
import { findMarkdownLinkAnchor, readMarkdownLinkContextTarget } from '../markdownLinkContext.js'

function anchorFrom(html: string): HTMLAnchorElement {
  const root = document.createElement('div')
  root.innerHTML = html
  const anchor = root.querySelector('a')
  if (!(anchor instanceof HTMLAnchorElement)) throw new Error('expected an anchor')
  return anchor
}

function filePathOf(target: ReturnType<typeof readMarkdownLinkContextTarget>): string | undefined {
  return target?.kind === 'file' ? target.path?.replaceAll('\\', '/') : undefined
}

describe('findMarkdownLinkAnchor', () => {
  it('finds the enclosing anchor from a descendant target', () => {
    const root = document.createElement('div')
    root.innerHTML = '<a href="https://example.com"><span data-target="1">x</span></a>'
    const descendant = root.querySelector('[data-target="1"]')
    expect(findMarkdownLinkAnchor(descendant)?.getAttribute('href')).toBe('https://example.com')
  })

  it('ignores non-anchor targets and anchors without href/data-path', () => {
    const root = document.createElement('div')
    root.innerHTML = '<span>plain</span><a name="anchor-only">x</a>'
    expect(findMarkdownLinkAnchor(root.querySelector('span'))).toBeUndefined()
    expect(findMarkdownLinkAnchor(root.querySelector('a'))).toBeUndefined()
  })

  it('ignores SVG anchors (no HTMLElement.click)', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const anchor = document.createElementNS('http://www.w3.org/2000/svg', 'a')
    anchor.setAttribute('href', 'https://example.com')
    svg.appendChild(anchor)
    expect(findMarkdownLinkAnchor(anchor)).toBeUndefined()
  })
})

describe('readMarkdownLinkContextTarget', () => {
  it('classifies external URLs', () => {
    expect(
      readMarkdownLinkContextTarget(anchorFrom('<a href="https://example.com/x">x</a>')),
    ).toEqual({ kind: 'external', href: 'https://example.com/x' })
  })

  it('classifies in-document anchors', () => {
    expect(readMarkdownLinkContextTarget(anchorFrom('<a href="#section">x</a>'))).toEqual({
      kind: 'anchor',
      href: '#section',
    })
  })

  it('splits a file path location', () => {
    const target = readMarkdownLinkContextTarget(anchorFrom('<a href="src/foo.ts:10:2">x</a>'))
    expect(target).toMatchObject({
      kind: 'file',
      href: 'src/foo.ts:10:2',
      path: 'src/foo.ts',
      line: 10,
      col: 2,
    })
  })

  it('classifies a file URI and keeps its fragment', () => {
    const target = readMarkdownLinkContextTarget(
      anchorFrom('<a href="file:///repo/docs/a.md#L10">x</a>'),
    )
    expect(target).toMatchObject({ kind: 'file', href: 'file:///repo/docs/a.md#L10' })
    expect(filePathOf(target)).toContain('/repo/docs/a.md')
  })

  it('strips the @ prefix from an inline-code file path', () => {
    const target = readMarkdownLinkContextTarget(
      anchorFrom('<a data-testid="md-filepath" href="@path/to/file.ts">x</a>'),
    )
    expect(filePathOf(target)).toBe('path/to/file.ts')
  })

  it('reads code-block path and location from data attributes', () => {
    const target = readMarkdownLinkContextTarget(
      anchorFrom(
        '<a data-testid="md-codeblock-filepath" data-path="src/a.ts" data-line="4" data-col="2" data-endline="6" href="src/a.ts:4-6">x</a>',
      ),
    )
    expect(target).toMatchObject({
      kind: 'file',
      path: 'src/a.ts',
      line: 4,
      col: 2,
      endLine: 6,
    })
  })

  it('classifies symbol links', () => {
    expect(
      readMarkdownLinkContextTarget(
        anchorFrom('<a data-testid="md-symbol" href="Foo.bar()">Foo.bar()</a>'),
      ),
    ).toEqual({ kind: 'symbol', href: 'Foo.bar()' })
  })

  it('classifies commit hash links', () => {
    expect(
      readMarkdownLinkContextTarget(
        anchorFrom('<a data-testid="md-commit" href="f66a21592">f66a21592</a>'),
      ),
    ).toEqual({ kind: 'commit', href: 'f66a21592' })
  })
})
