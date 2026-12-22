import { isElementLike } from '@universe-editor/workbench-ui'
import type { FilePathTarget } from '../../../services/acp/filePathLink.js'
import { looksLikeFilePath, splitFilePathTarget } from '../../../services/acp/filePathLink.js'
import { isAnchorHref } from '../../../services/acp/markdownRenderer.js'
import { fileUriLinkTarget } from '../markdownLinkResolve.js'
import { MERMAID_LINK_ATTR } from '../mermaidLinks.js'

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

export type MarkdownLinkContextTarget =
  | { readonly kind: 'external'; readonly href: string }
  | { readonly kind: 'anchor'; readonly href: string }
  | { readonly kind: 'symbol'; readonly href: string }
  | { readonly kind: 'commit'; readonly href: string }
  | {
      readonly kind: 'file'
      /** The raw `href`, copied verbatim by the menu. */
      readonly href: string
      /** Resolvable path; undefined when a `file:` URI could not be parsed. */
      readonly path: string | undefined
      readonly line: number | undefined
      readonly col: number | undefined
      readonly endLine: number | undefined
      readonly fragment: string | undefined
    }

/** Nearest rendered Markdown link anchor, including code-block post-processed links. */
export function findMarkdownLinkAnchor(target: EventTarget | null): HTMLAnchorElement | undefined {
  if (!isElementLike(target)) return undefined
  const anchor = target.closest('a')
  if (!isElementLike(anchor) || anchor.namespaceURI !== HTML_NAMESPACE) return undefined
  if (!anchor.hasAttribute('href') && !anchor.hasAttribute('data-path')) return undefined
  return anchor as HTMLAnchorElement
}

export function readMarkdownLinkContextTarget(
  anchor: HTMLAnchorElement,
): MarkdownLinkContextTarget | undefined {
  const href = anchor.getAttribute('href') ?? ''
  const testId = anchor.getAttribute('data-testid')
  if (testId === 'md-commit') {
    const value = href || anchor.textContent || ''
    return value.length > 0 ? { kind: 'commit', href: value } : undefined
  }
  if (testId === 'md-symbol') {
    const value = href || anchor.textContent || ''
    return value.length > 0 ? { kind: 'symbol', href: value } : undefined
  }
  if (anchor.getAttribute(MERMAID_LINK_ATTR) === 'symbol') {
    const symbol = (anchor.getAttribute('data-symbol') ?? anchor.textContent ?? '').trim()
    return symbol.length > 0 ? { kind: 'symbol', href: symbol } : undefined
  }

  // Code-block links are post-processed DOM anchors: their path/line live in
  // data attributes because the visible text may wrap and include a location.
  const codePath = anchor.getAttribute('data-path')
  if (codePath !== null && codePath.length > 0) {
    const line = numberAttribute(anchor, 'data-line')
    const col = numberAttribute(anchor, 'data-col')
    const endLine = numberAttribute(anchor, 'data-endline')
    return fileTarget(href || codePath, codePath, {
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    })
  }

  if (href.length === 0) return undefined
  if (testId === 'md-filepath') {
    const target = splitFilePathTarget(href)
    return fileTarget(href, target.path, target)
  }
  if (isAnchorHref(href)) return { kind: 'anchor', href }
  if (/^https?:/i.test(href)) return { kind: 'external', href }
  if (/^file:/i.test(href)) {
    const target = fileUriLinkTarget(href)
    return fileTarget(href, target?.path, target)
  }
  if (looksLikeFilePath(href)) {
    const target = splitFilePathTarget(href)
    return fileTarget(href, target.path, target)
  }
  return { kind: 'external', href }
}

function fileTarget(
  href: string,
  path: string | undefined,
  target?: Pick<FilePathTarget, 'line' | 'col' | 'endLine' | 'fragment'> | undefined,
): MarkdownLinkContextTarget {
  return {
    kind: 'file',
    href,
    path,
    line: target?.line,
    col: target?.col,
    endLine: target?.endLine,
    fragment: target?.fragment,
  }
}

function numberAttribute(element: Element, name: string): number | undefined {
  const raw = element.getAttribute(name)
  if (raw === null || raw.length === 0) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}
