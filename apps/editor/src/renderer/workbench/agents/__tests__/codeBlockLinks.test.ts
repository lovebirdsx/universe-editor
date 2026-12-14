/*---------------------------------------------------------------------------------------------
 *  Tests for codeBlockLinks — turning bare file paths inside a rendered code
 *  block into clickable anchors, and reading a click back to its target.
 *
 * @vitest-environment happy-dom
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import { Window } from 'happy-dom'
import {
  escapeHtmlText,
  linkifyFilePathsInCode,
  resolveCodeBlockLinkClick,
} from '../codeBlockLinks.js'

function makeCode(html: string): HTMLElement {
  const el = document.createElement('code')
  el.innerHTML = html
  return el
}

describe('escapeHtmlText', () => {
  it('escapes the HTML metacharacters', () => {
    expect(escapeHtmlText('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d')
  })
})

describe('linkifyFilePathsInCode', () => {
  it('wraps a bare relative path in an anchor carrying its path', () => {
    const el = makeCode(escapeHtmlText('Content/Config/whiteList.txt'))
    linkifyFilePathsInCode(el, 'lnk')
    const a = el.querySelector('a')
    expect(a).toBeTruthy()
    expect(a?.textContent).toBe('Content/Config/whiteList.txt')
    expect(a?.dataset['path']).toBe('Content/Config/whiteList.txt')
    expect(a?.className).toBe('lnk')
  })

  it('captures a :line:col location suffix', () => {
    const el = makeCode(escapeHtmlText('see src/foo/bar.ts:10:5 here'))
    linkifyFilePathsInCode(el, 'lnk')
    const a = el.querySelector('a')
    expect(a?.dataset['path']).toBe('src/foo/bar.ts')
    expect(a?.dataset['line']).toBe('10')
    expect(a?.dataset['col']).toBe('5')
    // Surrounding text is preserved.
    expect(el.textContent).toBe('see src/foo/bar.ts:10:5 here')
  })

  it('does not link a bare filename without a directory separator', () => {
    const el = makeCode(escapeHtmlText('package.json'))
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelector('a')).toBeNull()
  })

  it('links a bare filename that carries a location suffix', () => {
    const el = makeCode(escapeHtmlText('see StructCodec.ts:166-186 now'))
    linkifyFilePathsInCode(el, 'lnk')
    const a = el.querySelector('a')
    expect(a?.textContent).toBe('StructCodec.ts:166-186')
    expect(a?.dataset['path']).toBe('StructCodec.ts')
    expect(a?.dataset['line']).toBe('166')
    expect(a?.dataset['endline']).toBe('186')
  })

  it('does not link a bare filename without a location suffix', () => {
    const el = makeCode(escapeHtmlText('open a.ts now'))
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelector('a')).toBeNull()
  })

  it('does not link a bare filename at a URL tail', () => {
    const el = makeCode(escapeHtmlText('see https://host/Foo.ts:12 now'))
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelector('a')).toBeNull()
  })

  it('links paths inside colorized token spans without disturbing them', () => {
    // Simulate Monaco output: a path sitting inside one string-literal span.
    const el = makeCode('<span class="mtk5">"src/app/main.ts"</span>')
    linkifyFilePathsInCode(el, 'lnk')
    const span = el.querySelector('span.mtk5')
    expect(span).toBeTruthy()
    const a = span?.querySelector('a')
    expect(a?.dataset['path']).toBe('src/app/main.ts')
  })

  // Monaco's colorizer hard-splits a long basic-ASCII token every 50 chars into
  // adjacent same-style spans (viewLineRenderer's splitLargeTokens). The
  // linkifier must rejoin those pieces before matching, otherwise the path and
  // its :line suffix end up in different text nodes.
  it('rejoins Monaco 50-char split pieces so the :line suffix stays in the link', () => {
    const el = makeCode(
      '<span><span class="mtk4">// Editor/Common/BaseComponent/CommonComponent.tsx</span>' +
        '<span class="mtk4">:844</span></span><br/>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    const links = el.querySelectorAll('a')
    expect(links).toHaveLength(1)
    const a = links[0]
    expect(a?.textContent).toBe('Editor/Common/BaseComponent/CommonComponent.tsx:844')
    expect(a?.dataset['path']).toBe('Editor/Common/BaseComponent/CommonComponent.tsx')
    expect(a?.dataset['line']).toBe('844')
    expect(el.textContent).toContain('// Editor/Common')
  })

  it('rejoins a split comment token instead of linking a middle fragment', () => {
    const el = makeCode(
      '<span><span class="mtk4">// Editor/ShowTimelineEditor/ShowTimelineFrameList</span>' +
        '<span class="mtk4">.tsx:258</span></span><br/>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    const links = Array.from(el.querySelectorAll('a'))
    expect(links).toHaveLength(1)
    expect(links[0]?.textContent).toBe('Editor/ShowTimelineEditor/ShowTimelineFrameList.tsx:258')
    expect(links[0]?.dataset['path']).toBe('Editor/ShowTimelineEditor/ShowTimelineFrameList.tsx')
    expect(links[0]?.dataset['line']).toBe('258')
    // Before rejoining, the non-anchored pattern started at the inner slash and
    // linked only `/ShowTimelineEditor/ShowTimelineFrameList`.
    expect(links.some((a) => a.dataset['path']?.startsWith('/ShowTimelineEditor'))).toBe(false)
  })

  it('rejoins a token split into more than two pieces', () => {
    const el = makeCode(
      '<span><span class="mtk4">// Editor/Common/</span>' +
        '<span class="mtk4">BaseComponent/</span>' +
        '<span class="mtk4">CommonComponent.tsx:844</span></span><br/>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    const links = el.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.textContent).toBe('Editor/Common/BaseComponent/CommonComponent.tsx:844')
    expect(links[0]?.dataset['line']).toBe('844')
    expect(el.querySelectorAll('span.mtk4')).toHaveLength(1)
  })

  it('does not merge adjacent spans with different classes', () => {
    // A path tokenized into differently styled spans is intentionally left
    // plain; merging across styles would link the whole `src/foo/bar.ts`.
    const el = makeCode(
      '<span><span class="mtk1">src/foo/</span><span class="mtk2">bar.ts</span></span>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelectorAll('span.mtk1')).toHaveLength(1)
    expect(el.querySelectorAll('span.mtk2')).toHaveLength(1)
    expect(el.querySelector('a[data-path="src/foo/bar.ts"]')).toBeNull()
  })

  it('does not merge spans with equal class but different attributes', () => {
    const el = makeCode(
      '<span><span class="mtk4">src/foo/</span><span class="mtk4" dir="rtl">bar.ts</span></span>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelectorAll('span.mtk4')).toHaveLength(2)
    expect(el.querySelector('a[data-path="src/foo/bar.ts"]')).toBeNull()
  })

  it('stays idempotent after merging split pieces', () => {
    const el = makeCode(
      '<span><span class="mtk4">// Editor/Common/BaseComponent/CommonComponent.tsx</span>' +
        '<span class="mtk4">:844</span></span><br/>',
    )
    linkifyFilePathsInCode(el, 'lnk')
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelectorAll('a')).toHaveLength(1)
    expect(el.querySelectorAll('span.mtk4')).toHaveLength(1)
    expect(el.querySelector('a')?.textContent).toBe(
      'Editor/Common/BaseComponent/CommonComponent.tsx:844',
    )
  })

  it('links a Windows path with spaces in intermediate segments whole', () => {
    const path = String.raw`C:\Users\testuser\AppData\Roaming\Universe Editor\triggers\runs\abc`
    const el = makeCode(escapeHtmlText(path))
    linkifyFilePathsInCode(el, 'lnk')
    const links = el.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.textContent).toBe(path)
    expect(links[0]?.dataset['path']).toBe(path)
  })

  it('captures a location after a spaced segment', () => {
    const el = makeCode(escapeHtmlText(String.raw`see C:\Program Files\a b.md:10 here`))
    linkifyFilePathsInCode(el, 'lnk')
    const a = el.querySelector('a')
    expect(a?.dataset['path']).toBe(String.raw`C:\Program Files\a b.md`)
    expect(a?.dataset['line']).toBe('10')
    expect(el.textContent).toBe(String.raw`see C:\Program Files\a b.md:10 here`)
  })

  it('does not swallow prose after a spaced path', () => {
    const el = makeCode(escapeHtmlText(String.raw`E:\repo\release 目录`))
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelector('a')?.textContent).toBe(String.raw`E:\repo\release`)
    expect(el.textContent).toBe(String.raw`E:\repo\release 目录`)
  })

  it('does not link the tail of a URL', () => {
    const el = makeCode(escapeHtmlText('see https://host/src/a.ts now'))
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelector('a')).toBeNull()
  })

  it('links an angle-wrapped path without consuming the brackets', () => {
    const path = String.raw`C:\Program Files\a.md`
    const el = makeCode(escapeHtmlText(`<${path}>`))
    linkifyFilePathsInCode(el, 'lnk')
    const links = el.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]?.textContent).toBe(path)
    expect(el.textContent).toBe(`<${path}>`)
  })

  it('is idempotent — a second pass does not double-wrap', () => {
    const el = makeCode(escapeHtmlText('src/a/b.ts'))
    linkifyFilePathsInCode(el, 'lnk')
    linkifyFilePathsInCode(el, 'lnk')
    expect(el.querySelectorAll('a')).toHaveLength(1)
  })

  it("walks and builds nodes from the block's own document", () => {
    // An auxiliary-window block is owned by that window's document; using the
    // main document's walker/nodes left the foreign block unlinkified.
    const win = new Window()
    const doc = win.document as unknown as Document
    const el = doc.createElement('code') as HTMLElement
    el.textContent = 'see src/a/b.ts'
    doc.body.appendChild(el)

    const mainWalker = vi.spyOn(document, 'createTreeWalker')
    const mainFragment = vi.spyOn(document, 'createDocumentFragment')
    try {
      linkifyFilePathsInCode(el, 'lnk')
    } finally {
      mainWalker.mockRestore()
      mainFragment.mockRestore()
    }

    expect(mainWalker).not.toHaveBeenCalled()
    expect(mainFragment).not.toHaveBeenCalled()
    const a = el.querySelector('a')
    expect(a?.dataset['path']).toBe('src/a/b.ts')
    expect(a?.ownerDocument).toBe(doc)
  })
})

describe('resolveCodeBlockLinkClick', () => {
  it('reads path/line/col back from a clicked anchor', () => {
    const el = makeCode(escapeHtmlText('src/foo/bar.ts:3:7'))
    linkifyFilePathsInCode(el, 'lnk')
    const a = el.querySelector('a')!
    expect(resolveCodeBlockLinkClick(a)).toEqual({ path: 'src/foo/bar.ts', line: 3, col: 7 })
  })

  it('returns null for a click that missed any link', () => {
    const el = makeCode(escapeHtmlText('plain text'))
    expect(resolveCodeBlockLinkClick(el.firstChild as EventTarget)).toBeNull()
  })

  it('resolves a foreign-realm anchor by shape', () => {
    // Auxiliary-window anchors fail `instanceof Element` in the main realm.
    const anchor = {
      nodeType: 1,
      tagName: 'A',
      dataset: { path: 'src/foo/bar.ts', line: '8', col: '2', endline: '10' },
      closest: (selector: string) => (selector.includes('a[data-codelink]') ? anchor : null),
    } as unknown as EventTarget
    expect(resolveCodeBlockLinkClick(anchor)).toEqual({
      path: 'src/foo/bar.ts',
      line: 8,
      col: 2,
      endLine: 10,
    })
  })
})
