/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  codeBlockLinks — turn bare file paths inside a rendered code block into
 *  clickable links. Runs as a DOM post-processor over the block's content (plain
 *  escaped text or Monaco's colorized HTML), so paths become links without
 *  disturbing the surrounding syntax highlighting. Reuses the same grammar and
 *  space-aware scanner as rendered prose and the terminal link provider
 *  (findFilePaths), and opts into location-bearing bare filenames
 *  (`StructCodec.ts:166-186`) just like prose; a bare filename without a location
 *  stays plain.
 *
 *  A bare, unquoted path tokenized into differently styled spans (e.g. TS
 *  identifiers vs delimiters) stays plain because matching is per text node and
 *  those spans are never joined. Monaco does, however, split ONE token into
 *  adjacent same-style span pieces for basic-ASCII lines (LongToken = 50 chars,
 *  viewLineRenderer.splitLargeTokens); those pieces are rejoined first so a path
 *  or its `:line` suffix that straddles the split is still linked as one run.
 *--------------------------------------------------------------------------------------------*/

import { isElementLike } from '@universe-editor/workbench-ui'
import {
  findFilePaths,
  type FilePathScanMatch,
  type FindFilePathsOptions,
} from '../../services/acp/filePathLink.js'

const LINK_MARKER = 'codelink'
const CODE_BLOCK_PATH_OPTIONS: FindFilePathsOptions = { allowBareFileLocation: true }

/** Escape a raw string for safe use as HTML text content (no attributes). */
export function escapeHtmlText(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
}

/**
 * Wrap every bare file path found in {@link root}'s text nodes in an anchor
 * carrying the path/line/col as data attributes. Idempotent: text already inside
 * a generated anchor is skipped, so a repeated call (e.g. React StrictMode's
 * double effect invocation) won't double-wrap.
 */
export function linkifyFilePathsInCode(root: HTMLElement, linkClass: string): void {
  // Monaco's colorizer may have split one token across several spans; rejoin
  // them first or a path straddling the cut is only partially matched.
  mergeSplitTokenSpans(root)
  // The block may live in an auxiliary window's document; the walker and every
  // replacement node must belong to that document, not the main realm's.
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  // Collect first — mutating the tree while walking it is unsafe.
  const textNodes: Text[] = []
  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node as Text
    if (text.data.length === 0) continue
    if (text.parentElement?.closest(`a[data-${LINK_MARKER}]`)) continue
    textNodes.push(text)
  }
  for (const textNode of textNodes) replaceTextNode(textNode, linkClass, doc)
}

const TEXT_NODE = 3

/**
 * Rejoin the span pieces Monaco produced by splitting one long token. Pieces of
 * the same token share every attribute, so merging them is a rendering-neutral
 * transform; spans with different styles are left apart on purpose, which keeps
 * a bare path tokenized into differently colored spans plain.
 */
function mergeSplitTokenSpans(parent: Node): void {
  let child = parent.firstChild
  while (child !== null) {
    if (!isElementLike(child)) {
      child = child.nextSibling
      continue
    }
    if (isLeafSpan(child)) {
      let next = child.nextSibling
      while (isLeafSpan(next) && hasSameAttributes(child, next)) {
        absorbSpan(child, next)
        next = child.nextSibling
      }
    } else {
      mergeSplitTokenSpans(child)
    }
    child = child.nextSibling
  }
}

function isLeafSpan(node: Node | null): node is Element {
  return (
    node !== null &&
    isElementLike(node) &&
    node.localName === 'span' &&
    node.firstElementChild === null
  )
}

function hasSameAttributes(a: Element, b: Element): boolean {
  if (a.attributes.length !== b.attributes.length) return false
  for (let i = 0; i < a.attributes.length; i++) {
    const attr = a.attributes.item(i)
    if (attr === null || b.getAttribute(attr.name) !== attr.value) return false
  }
  return true
}

function absorbSpan(target: Element, source: Element): void {
  let node = source.firstChild
  while (node !== null) {
    const next = node.nextSibling
    const tail = target.lastChild
    if (node.nodeType === TEXT_NODE && tail !== null && tail.nodeType === TEXT_NODE) {
      // Concatenate rather than append: adjacent text nodes would make the
      // per-text-node matcher miss the path across the join again.
      tail.nodeValue = (tail.nodeValue ?? '') + (node.nodeValue ?? '')
    } else {
      target.appendChild(node)
    }
    node = next
  }
  source.remove()
}

function replaceTextNode(textNode: Text, linkClass: string, doc: Document): void {
  const text = textNode.data
  const matches = findFilePaths(text, CODE_BLOCK_PATH_OPTIONS)
  if (matches.length === 0) return
  const frag = doc.createDocumentFragment()
  let lastIndex = 0
  for (const match of matches) {
    if (match.index < lastIndex) continue
    const before = text.slice(lastIndex, match.index)
    if (before.length > 0) frag.appendChild(doc.createTextNode(before))
    frag.appendChild(makeAnchor(match, linkClass, doc))
    lastIndex = match.end
  }
  const rest = text.slice(lastIndex)
  if (rest.length > 0) frag.appendChild(doc.createTextNode(rest))
  textNode.parentNode?.replaceChild(frag, textNode)
}

function makeAnchor(match: FilePathScanMatch, linkClass: string, doc: Document): HTMLAnchorElement {
  const a = doc.createElement('a')
  a.className = linkClass
  a.href = match.full
  a.textContent = match.full
  a.setAttribute(`data-${LINK_MARKER}`, '1')
  a.setAttribute('data-testid', 'md-codeblock-filepath')
  a.dataset['path'] = match.path
  if (match.line !== undefined) a.dataset['line'] = String(match.line)
  if (match.col !== undefined) a.dataset['col'] = String(match.col)
  if (match.endLine !== undefined) a.dataset['endline'] = String(match.endLine)
  return a
}

/** Parsed location of a clicked code-block link, read back from its dataset. */
export interface CodeBlockLinkTarget {
  readonly path: string
  readonly line: number | undefined
  readonly col: number | undefined
  readonly endLine: number | undefined
}

/**
 * Resolve a click inside a code block to the file-path anchor it landed on (if
 * any), reading the path/line/col stashed on the anchor by {@link makeAnchor}.
 */
export function resolveCodeBlockLinkClick(target: EventTarget | null): CodeBlockLinkTarget | null {
  const anchor = isElementLike(target)
    ? target.closest<HTMLElement>(`a[data-${LINK_MARKER}]`)
    : null
  const path = anchor?.dataset['path']
  if (!path) return null
  const line = anchor.dataset['line']
  const col = anchor.dataset['col']
  const endLine = anchor.dataset['endline']
  return {
    path,
    line: line !== undefined ? Number(line) : undefined,
    col: col !== undefined ? Number(col) : undefined,
    endLine: endLine !== undefined ? Number(endLine) : undefined,
  }
}
