/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Mermaid reference links — turns file paths and backtick-marked symbol labels inside a
 *  rendered Mermaid SVG into anchors. Mermaid consumes the outer backticks as markdown-string
 *  delimiters, so symbol candidates are read from the diagram source and matched against the
 *  rendered label text; paths use the shared bare-path scanner. Anchors carry their target in
 *  data attributes (never in href) and are picked up by the existing link-hint system.
 *--------------------------------------------------------------------------------------------*/

import { isElementLike } from '@universe-editor/workbench-ui'
import { findFilePaths, type FilePathScanMatch } from '../../services/acp/filePathLink.js'
import { parseSymbolReference } from '../../services/languageFeatures/symbolReference.js'

export const MERMAID_LINK_ATTR = 'data-mermaid-link'

export type MermaidLinkTarget =
  | {
      readonly kind: 'file'
      readonly path: string
      readonly line?: number
      readonly col?: number
      readonly endLine?: number
    }
  | { readonly kind: 'symbol'; readonly symbol: string }

export interface MermaidLinkifyOptions {
  /** Normalized symbol labels extracted from the diagram source. */
  readonly symbolLabels: ReadonlySet<string>
  readonly linkClass: string
  /** Tooltip for a symbol anchor; falls back to the symbol itself. */
  readonly symbolTitle?: (symbol: string) => string
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const MERMAID_LINK_SELECTOR = `a[${MERMAID_LINK_ATTR}]`
const SKIP_ANCESTOR_SELECTOR =
  'a, style, title, desc, defs, metadata, script, marker, clipPath, mask, pattern'
const WRAPPABLE_TAGS = new Set([
  'text',
  'tspan',
  'p',
  'span',
  'div',
  'strong',
  'em',
  'b',
  'i',
  'code',
  'small',
])
const MAX_SYMBOL_CANDIDATES = 256
// The shared `.mdLink` class supplies colour and hover underline; keep only the
// cursor inline to override the viewport's grab cursor.
const LINK_STYLE = 'cursor:pointer'

/**
 * Extract symbol candidates from Mermaid source. Only whole-label markdown strings are
 * considered: `A["`EditorService`"]`. The inner text must be one identifier-like name;
 * prose labels cannot carry an inline code marker through Mermaid's renderer.
 */
export function extractMermaidSymbolLabels(code: string): ReadonlySet<string> {
  const labels = new Set<string>()
  for (const raw of collectMarkdownStrings(code)) {
    if (labels.size >= MAX_SYMBOL_CANDIDATES) break
    const symbol = normalizeSymbolCandidate(raw)
    if (symbol !== undefined) labels.add(symbol)
  }
  return labels
}

/** Wrap symbol labels and bare file paths found under `root`. Idempotent. */
export function linkifyMermaidContent(root: HTMLElement, options: MermaidLinkifyOptions): void {
  if (options.symbolLabels.size > 0) linkifySymbols(root, options)
  linkifyFilePaths(root, options)
}

/** Resolve a click/keyboard target to the Mermaid reference it belongs to. */
export function resolveMermaidLinkTarget(target: EventTarget | null): MermaidLinkTarget | null {
  const anchor = isElementLike(target) ? target.closest(MERMAID_LINK_SELECTOR) : null
  if (anchor === null) return null
  const kind = anchor.getAttribute(MERMAID_LINK_ATTR)
  if (kind === 'file') {
    const path = anchor.getAttribute('data-path')
    if (path === null || path.length === 0) return null
    const line = readPositiveInt(anchor.getAttribute('data-line'))
    const col = readPositiveInt(anchor.getAttribute('data-col'))
    const endLine = readPositiveInt(anchor.getAttribute('data-endline'))
    return {
      kind: 'file',
      path,
      ...(line !== undefined ? { line } : {}),
      ...(col !== undefined ? { col } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }
  if (kind === 'symbol') {
    const symbol = anchor.getAttribute('data-symbol')
    return symbol !== null && symbol.length > 0 ? { kind: 'symbol', symbol } : null
  }
  return null
}

function collectMarkdownStrings(code: string): readonly string[] {
  const lines = code.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let start = 0
  const firstNonEmpty = lines.findIndex((line) => line.trim().length > 0)
  if (firstNonEmpty !== -1 && lines[firstNonEmpty]?.trim() === '---') {
    let end = firstNonEmpty + 1
    while (end < lines.length && lines[end]?.trim() !== '---') end++
    if (end < lines.length) start = end + 1
  }

  let inDirective = false
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const trimmed = line.trimStart()
    if (inDirective) {
      if (trimmed.includes('}%%')) inDirective = false
      continue
    }
    if (trimmed.startsWith('%%{')) {
      if (!trimmed.includes('}%%')) inDirective = true
      continue
    }
    if (trimmed.startsWith('%%')) continue

    let cursor = 0
    while (cursor < line.length) {
      const open = line.indexOf('`', cursor)
      if (open === -1) break
      const close = line.indexOf('`', open + 1)
      if (close === -1) break
      out.push(line.slice(open + 1, close).trim())
      cursor = close + 1
    }
  }
  return out
}

function normalizeSymbolCandidate(raw: string): string | undefined {
  const text = raw.replace(/<[^>]*>/g, '').trim()
  return text.length === 0 ? undefined : normalizeSymbolText(text)
}

/**
 * Normalize a label the same way for source extraction and DOM matching. Real
 * emphasis markers (`**Foo**`) are rendered away by Mermaid's markdown strings,
 * so strip them when the raw text is not itself an identifier. `__init__` and
 * `_id` are identifiers, and `parseSymbolReference` accepts them unchanged.
 */
function normalizeSymbolText(text: string): string | undefined {
  const trimmed = text.replace(/ /g, ' ').trim()
  const direct = parseSymbolReference(trimmed)
  if (direct !== undefined) return direct.full
  const unemphasized = stripWrappingEmphasis(trimmed)
  return unemphasized === trimmed ? undefined : parseSymbolReference(unemphasized)?.full
}

function stripWrappingEmphasis(text: string): string {
  let out = text.trim()
  for (const marker of ['**', '__', '*', '_']) {
    if (out.length > marker.length * 2 && out.startsWith(marker) && out.endsWith(marker)) {
      out = out.slice(marker.length, -marker.length).trim()
      break
    }
  }
  return out
}

function linkifySymbols(root: HTMLElement, options: MermaidLinkifyOptions): void {
  const visit = (element: Element): void => {
    for (const child of Array.from(element.children)) visit(child)
    if (element.closest(SKIP_ANCESTOR_SELECTOR) !== null) return
    if (element.querySelector(MERMAID_LINK_SELECTOR) !== null) return
    if (!WRAPPABLE_TAGS.has(element.localName.toLowerCase())) return
    const text = normalizeSymbolText(element.textContent ?? '')
    if (text === undefined || !options.symbolLabels.has(text)) return
    wrapSymbol(element, text, options)
  }
  for (const child of Array.from(root.children)) visit(child)
}

function wrapSymbol(element: Element, symbol: string, options: MermaidLinkifyOptions): void {
  const doc = element.ownerDocument
  const svg = isSvgElement(element)
  const anchor = svg ? doc.createElementNS(SVG_NS, 'a') : doc.createElement('a')
  applyLinkAttributes(anchor, 'symbol', options)
  anchor.setAttribute('data-symbol', symbol)
  anchor.setAttribute('data-testid', 'mermaid-symbol-link')
  anchor.setAttribute('title', options.symbolTitle?.(symbol) ?? symbol)
  if (svg) {
    element.parentNode?.insertBefore(anchor, element)
    anchor.appendChild(element)
    return
  }
  while (element.firstChild !== null) anchor.appendChild(element.firstChild)
  element.appendChild(anchor)
}

function linkifyFilePaths(root: HTMLElement, options: MermaidLinkifyOptions): void {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  let node: Node | null
  while ((node = walker.nextNode()) !== null) {
    const text = node as Text
    if (text.data.length === 0) continue
    const parent = text.parentElement
    if (parent === null || parent.closest(SKIP_ANCESTOR_SELECTOR) !== null) continue
    textNodes.push(text)
  }
  for (const text of textNodes) replacePathTextNode(text, options)
}

function replacePathTextNode(textNode: Text, options: MermaidLinkifyOptions): void {
  const text = textNode.data
  // Mermaid labels are structured references, so allow the two bare-filename
  // forms the shared scanner keeps off by default: a name with a line/range
  // anywhere in the label, or a name that is the whole label text node.
  const matches = findFilePaths(text, {
    allowBareFileLocation: true,
    allowBareFileName: true,
  })
  if (matches.length === 0) return
  const parent = textNode.parentElement
  if (parent === null) return
  const doc = textNode.ownerDocument
  const svg = isSvgElement(parent)
  const fragment = doc.createDocumentFragment()
  let last = 0
  for (const match of matches) {
    if (match.index < last) continue
    if (match.index > last) fragment.appendChild(doc.createTextNode(text.slice(last, match.index)))
    fragment.appendChild(makeFileAnchor(match, options, doc, svg))
    last = match.end
  }
  if (last < text.length) fragment.appendChild(doc.createTextNode(text.slice(last)))
  textNode.parentNode?.replaceChild(fragment, textNode)
}

function makeFileAnchor(
  match: FilePathScanMatch,
  options: MermaidLinkifyOptions,
  doc: Document,
  svg: boolean,
): Element {
  const anchor = svg ? doc.createElementNS(SVG_NS, 'a') : doc.createElement('a')
  if (svg) {
    const span = doc.createElementNS(SVG_NS, 'tspan')
    span.textContent = match.full
    anchor.appendChild(span)
  } else {
    anchor.textContent = match.full
  }
  applyLinkAttributes(anchor, 'file', options)
  anchor.setAttribute('data-path', match.path)
  if (match.line !== undefined) anchor.setAttribute('data-line', String(match.line))
  if (match.col !== undefined) anchor.setAttribute('data-col', String(match.col))
  if (match.endLine !== undefined) anchor.setAttribute('data-endline', String(match.endLine))
  anchor.setAttribute('data-testid', 'mermaid-filepath-link')
  anchor.setAttribute('title', match.full)
  return anchor
}

function applyLinkAttributes(
  anchor: Element,
  kind: 'file' | 'symbol',
  options: MermaidLinkifyOptions,
): void {
  anchor.setAttribute('href', '#')
  anchor.setAttribute(MERMAID_LINK_ATTR, kind)
  if (options.linkClass.length > 0) anchor.setAttribute('class', options.linkClass)
  anchor.setAttribute('style', LINK_STYLE)
}

function isSvgElement(element: Element): boolean {
  return element.namespaceURI === SVG_NS
}

function readPositiveInt(value: string | null): number | undefined {
  if (value === null) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}
