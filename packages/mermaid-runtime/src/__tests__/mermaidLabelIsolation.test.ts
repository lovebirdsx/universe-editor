import { describe, expect, it } from 'vitest'
import { injectMermaidLabelIsolation } from '../mermaidLabelIsolation.js'

describe('injectMermaidLabelIsolation', () => {
  it('appends a scoped label reset before the closing svg tag', () => {
    const svg =
      '<svg id="mermaid-render-0" width="100%"><style>#mermaid-render-0{font-size:16px;}</style><g><foreignObject><div><p>text</p></div></foreignObject></g></svg>'

    const out = injectMermaidLabelIsolation(svg)

    expect(out.endsWith('</svg>')).toBe(true)
    expect(out).toContain('#mermaid-render-0{overflow-wrap:normal;word-break:normal;}')
    expect(out).toContain(
      '#mermaid-render-0 foreignObject p{margin:0;white-space:inherit;word-break:normal;overflow-wrap:normal;line-height:inherit;}',
    )
    expect(out).toContain(
      '#mermaid-render-0 foreignObject :is(h1,h2,h3,h4,h5,h6,blockquote,ul,ol,li,table,tr,th,td,hr,strong,em,code,pre,del){all:revert;}',
    )
    // Injected after mermaid's own <style> so equal-specificity mermaid rules win.
    const mermaidStyle = out.indexOf('<style>#mermaid-render-0{font-size:16px;}</style>')
    const injectedStyle = out.indexOf('<style>#mermaid-render-0{overflow-wrap:normal')
    expect(mermaidStyle).toBeGreaterThanOrEqual(0)
    expect(injectedStyle).toBeGreaterThan(mermaidStyle)
  })

  it('escapes characters that are not safe in a CSS identifier', () => {
    const out = injectMermaidLabelIsolation('<svg id="a.b:c"><foreignObject></foreignObject></svg>')

    expect(out).toContain('#a\\2e b\\3a c{')
    expect(out).toContain('#a\\2e b\\3a c foreignObject p{')
  })

  it('escapes identifiers starting with a digit or a leading hyphen-digit', () => {
    expect(injectMermaidLabelIsolation('<svg id="1abc"></svg>')).toContain('#\\31 abc{')
    expect(injectMermaidLabelIsolation('<svg id="-5x"></svg>')).toContain('#\\2d 5x{')
    expect(injectMermaidLabelIsolation('<svg id="-"></svg>')).toContain('#\\2d {')
  })

  it('reads the root id attribute only, ignoring data-id and other elements', () => {
    expect(injectMermaidLabelIsolation('<svg data-id="fake"></svg>')).toBe(
      '<svg data-id="fake"></svg>',
    )
    expect(injectMermaidLabelIsolation('<svg data-id="fake" id="real"></svg>')).toContain(
      '#real{overflow-wrap:normal;word-break:normal;}',
    )
    expect(injectMermaidLabelIsolation("<svg width='10' id='single'></svg>")).toContain(
      '#single{overflow-wrap:normal;word-break:normal;}',
    )
  })

  it('leaves svgs without a root id or closing tag unchanged', () => {
    expect(injectMermaidLabelIsolation('<svg/>')).toBe('<svg/>')
    expect(injectMermaidLabelIsolation('<svg>A</svg>')).toBe('<svg>A</svg>')
    expect(injectMermaidLabelIsolation('<svg id="x"/>')).toBe('<svg id="x"/>')
    expect(injectMermaidLabelIsolation('<svg id=""><g/></svg>')).toBe('<svg id=""><g/></svg>')
  })
})
