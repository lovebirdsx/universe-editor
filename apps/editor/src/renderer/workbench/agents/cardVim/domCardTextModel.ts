/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Read-only projection of a single rendered chat card's DOM into logical lines
 *  implementing `VimTextModel`. Never mutates the card DOM: every `Text` node
 *  slice remembers its exact UTF-16 offset so motions, text objects, Flash
 *  targets and Visual ranges map cleanly back to native DOM `Range`s and rects.
 *--------------------------------------------------------------------------------------------*/

import { isElementLike } from '@universe-editor/workbench-ui'
import type { VimPosition, VimRange, VimTextModel } from '../../editor/vim/vimTypes.js'

interface TextSegment {
  readonly text: string
  readonly node: Text | null
  readonly nodeOffset: number
  readonly lineOffset: number
}

interface LogicalLine {
  readonly text: string
  readonly segments: readonly TextSegment[]
  readonly anchorElement: Element | null
}

export interface DomCardPoint {
  readonly node: Node
  readonly offset: number
  readonly element: HTMLElement | null
}

export interface DomCardCharRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface DomCardTextModel extends VimTextModel {
  readonly root: HTMLElement
  readonly hasContent: boolean
  isConnected(): boolean
  /** Viewport rect for the character at 1-based `(line, column)`, or a 8px caret fallback on empty lines. */
  getCharRect(position: VimPosition): DomCardCharRect | null
  /** Viewport rect for a span on a single logical line (used by Flash match highlights / labels). */
  getSpanRange(line: number, startColumn: number, length: number): Range | null
  /** Native DOM `Range` covering a half-open `VimRange` for `window.getSelection()`. */
  toDomRange(range: VimRange): Range | null
  /** Closest element at a 1-based position (used as the context-menu target for link/path detection). */
  getElementAt(position: VimPosition): HTMLElement | null
  /** 1-based line ranges intersecting `viewportRect` (falls back to all lines in headless tests with zero rects). */
  getVisibleLineRanges(viewportRect: { readonly top: number; readonly bottom: number }): VimRange[]
}

const SKIP_TAGS = new Set([
  'BUTTON',
  'INPUT',
  'NOSCRIPT',
  'OPTION',
  'SCRIPT',
  'SELECT',
  'STYLE',
  'SVG',
  'TEMPLATE',
  'TEXTAREA',
])

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TFOOT',
  'THEAD',
  'TR',
  'UL',
])

const TABLE_CELL_TAGS = new Set(['TD', 'TH'])
const PREFORMATTED_TAGS = new Set(['PRE', 'CODE'])
const DEFAULT_CARET_WIDTH_PX = 8
const DEFAULT_LINE_HEIGHT_PX = 18

function shouldSkipElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase()
  if (SKIP_TAGS.has(tag)) return true
  if ((el as HTMLElement).hidden === true) return true
  if (el.getAttribute('aria-hidden') === 'true') return true
  if (el.hasAttribute('data-find-widget') || el.hasAttribute('data-vim-skip')) return true
  const role = el.getAttribute('role')
  if (role === 'toolbar' || role === 'button') return true
  return false
}

function isTrailingFenceBreak(br: Element): boolean {
  // CodeBlock appends a sentinel `<br/>` at the end of `<code>` to match Monaco's
  // colorizer height; turning that sentinel into an extra blank line would make
  // `G` land past the last real line of code.
  const parent = br.parentElement
  if (!parent || !PREFORMATTED_TAGS.has(parent.tagName.toUpperCase())) return false
  for (let next = br.nextSibling; next !== null; next = next.nextSibling) {
    if (next.nodeType === 3 /* TEXT_NODE */ && (next.nodeValue?.length ?? 0) > 0) return false
    if (isElementLike(next) && !shouldSkipElement(next)) return false
  }
  return true
}

/** Normalize non-breaking spaces from Monaco's `colorize()` 1:1 to ASCII spaces so offsets stay exact. */
function normalizeSlice(raw: string): string {
  return raw.includes(' ') ? raw.replace(/ /g, ' ') : raw
}

function collapseInlineWhitespace(
  raw: string,
  trimLeading: boolean,
): Array<{
  readonly text: string
  readonly offset: number
}> {
  // Outside `<pre>` / plain user prompts, HTML collapses runs of `\n`/spaces in
  // JSX indentation; however React's markdown/plain renderers emit text nodes
  // without stray formatting newlines except in raw HTML tests. Preserve exact
  // character lengths per slice by splitting out collapsed runs rather than
  // rewriting indices.
  const pieces: Array<{ readonly text: string; readonly offset: number }> = []
  let i = 0
  let atLineStart = trimLeading
  while (i < raw.length) {
    const ch = raw[i]!
    const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
    if (isWs) {
      const wsStart = i
      while (i < raw.length) {
        const c = raw[i]!
        if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') break
        i++
      }
      if (!atLineStart) {
        // Keep the first whitespace char as a single `' '` anchored at `wsStart`
        // so `nodeOffset` + 1 stays a valid boundary inside `node.data`.
        pieces.push({ text: ' ', offset: wsStart })
      }
      atLineStart = false
      continue
    }
    const start = i
    while (i < raw.length) {
      const c = raw[i]!
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break
      i++
    }
    pieces.push({ text: normalizeSlice(raw.slice(start, i)), offset: start })
    atLineStart = false
  }
  return pieces
}

export function buildDomCardTextModel(root: HTMLElement): DomCardTextModel {
  const lines: LogicalLine[] = []
  let currentSegments: TextSegment[] = []
  let currentText = ''
  let currentAnchor: Element | null = null
  let lineOpen = false
  const preformattedCache = new Map<Element, boolean>()

  const isPreformatted = (el: Element | null): boolean => {
    if (el === null) return false
    const cached = preformattedCache.get(el)
    if (cached !== undefined) return cached
    const tag = el.tagName.toUpperCase()
    let result = false
    if (tag === 'PRE') {
      result = true
    } else {
      const testId = el.getAttribute('data-testid')
      if (testId === 'acp-plaintext' || testId === 'acp-user-message-body') {
        result = true
      } else {
        const style = el.getAttribute('style')
        if (style !== null && /white-space\s*:\s*pre/i.test(style)) {
          result = true
        } else {
          const win = el.ownerDocument.defaultView
          const ws = win ? win.getComputedStyle(el).whiteSpace : ''
          if (ws === 'pre' || ws === 'pre-wrap' || ws === 'pre-line' || ws === 'break-spaces') {
            result = true
          } else if (el !== root) {
            result = isPreformatted(el.parentElement)
          }
        }
      }
    }
    preformattedCache.set(el, result)
    return result
  }

  const flushLine = (forceEmpty: boolean, anchorFallback: Element | null): void => {
    if (!lineOpen && !forceEmpty) return
    if (currentSegments.length === 0 && !forceEmpty) {
      lineOpen = false
      currentAnchor = null
      return
    }
    lines.push({
      text: currentText,
      segments: currentSegments,
      anchorElement: currentAnchor ?? anchorFallback,
    })
    currentSegments = []
    currentText = ''
    currentAnchor = null
    lineOpen = false
  }

  const appendSegment = (
    text: string,
    node: Text | null,
    nodeOffset: number,
    anchor: Element | null,
  ): void => {
    if (currentAnchor === null && anchor !== null) currentAnchor = anchor
    lineOpen = true
    if (text.length === 0) return
    currentSegments.push({
      text,
      node,
      nodeOffset,
      lineOffset: currentText.length,
    })
    currentText += text
  }

  const appendPreformattedText = (node: Text, parent: Element | null): void => {
    const raw = node.nodeValue ?? ''
    if (raw.length === 0) return
    let sliceStart = 0
    let i = 0
    while (i < raw.length) {
      const ch = raw[i]!
      if (ch === '\r' || ch === '\n') {
        appendSegment(normalizeSlice(raw.slice(sliceStart, i)), node, sliceStart, parent)
        flushLine(true, parent)
        if (ch === '\r' && raw[i + 1] === '\n') i += 2
        else i += 1
        sliceStart = i
        // A trailing newline in a `<pre>` text node opens the next line unless it is the
        // very end of a `<pre>` with no further content — mark open only if characters follow.
        if (sliceStart < raw.length) lineOpen = true
        continue
      }
      i++
    }
    if (sliceStart < raw.length) {
      appendSegment(normalizeSlice(raw.slice(sliceStart)), node, sliceStart, parent)
    }
  }

  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const textNode = node as Text
      const raw = textNode.nodeValue ?? ''
      if (raw.length === 0) return
      const parent = textNode.parentElement
      if (isPreformatted(parent)) {
        appendPreformattedText(textNode, parent)
      } else {
        const leadingWhitespaceAlreadyPresent =
          currentText.length === 0 || currentText.endsWith(' ') || currentText.endsWith('\t')
        const pieces = collapseInlineWhitespace(raw, leadingWhitespaceAlreadyPresent)
        for (const piece of pieces) {
          appendSegment(piece.text, textNode, piece.offset, parent)
        }
      }
      return
    }

    if (!isElementLike(node)) return
    const el = node as Element
    if (el !== root && shouldSkipElement(el)) return

    const tag = el.tagName.toUpperCase()
    if (tag === 'BR') {
      if (!isTrailingFenceBreak(el)) {
        flushLine(true, el.parentElement ?? el)
      }
      return
    }

    if (TABLE_CELL_TAGS.has(tag)) {
      if (currentText.length > 0) {
        appendSegment('\t', null, 0, el)
      }
      for (let child = el.firstChild; child !== null; child = child.nextSibling) {
        walk(child)
      }
      return
    }

    const isBlock = el !== root && BLOCK_TAGS.has(tag)
    if (isBlock) flushLine(false, el)
    for (let child = el.firstChild; child !== null; child = child.nextSibling) {
      walk(child)
    }
    if (isBlock) flushLine(false, el)
  }

  walk(root)
  flushLine(false, root)

  // Trim trailing whitespace on collapsed prose lines? No — keep `segments` and
  // `text` strictly aligned so every column maps to a real segment offset.
  const hasContent = lines.some((line) => line.text.trim().length > 0)

  const getLineCount = (): number => lines.length

  const getLineContent = (lineNumber: number): string => lines[lineNumber - 1]?.text ?? ''

  const getEOL = (): string => '\n'

  const getValueInRange = (range: VimRange): string => {
    if (lines.length === 0) return ''
    const startLine = Math.max(1, Math.min(lines.length, range.startLineNumber))
    const endLine = Math.max(startLine, Math.min(lines.length, range.endLineNumber))
    const startIdx = Math.max(0, range.startColumn - 1)
    const endIdx = Math.max(0, range.endColumn - 1)
    if (startLine === endLine) {
      return getLineContent(startLine).slice(startIdx, endIdx)
    }
    const out: string[] = [getLineContent(startLine).slice(startIdx)]
    for (let line = startLine + 1; line < endLine; line++) {
      out.push(getLineContent(line))
    }
    out.push(getLineContent(endLine).slice(0, endIdx))
    return out.join('\n')
  }

  const resolveBoundaryInLine = (
    lineIndex: number,
    col0: number,
    preferEnd: boolean,
  ): DomCardPoint | null => {
    const line = lines[lineIndex]
    if (!line) return null
    const realSegments = line.segments.filter(
      (seg): seg is TextSegment & { readonly node: Text } => seg.node !== null,
    )
    if (realSegments.length === 0) {
      const anchor = line.anchorElement as HTMLElement | null
      return anchor ? { node: anchor, offset: 0, element: anchor } : null
    }
    const clamped = Math.max(0, Math.min(line.text.length, col0))
    for (const seg of realSegments) {
      const segEnd = seg.lineOffset + seg.text.length
      if (preferEnd ? clamped <= segEnd : clamped < segEnd) {
        if (clamped <= seg.lineOffset) {
          return {
            node: seg.node,
            offset: seg.nodeOffset,
            element: seg.node.parentElement,
          }
        }
        const delta = Math.min(seg.text.length, clamped - seg.lineOffset)
        const safeOffset = Math.min(seg.node.data.length, seg.nodeOffset + delta)
        return {
          node: seg.node,
          offset: safeOffset,
          element: seg.node.parentElement,
        }
      }
    }
    const last = realSegments[realSegments.length - 1]!
    const endOffset = Math.min(last.node.data.length, last.nodeOffset + last.text.length)
    return {
      node: last.node,
      offset: endOffset,
      element: last.node.parentElement,
    }
  }

  const getElementAt = (position: VimPosition): HTMLElement | null => {
    if (lines.length === 0) return root
    const lineIdx = Math.max(0, Math.min(lines.length - 1, position.line - 1))
    const pt = resolveBoundaryInLine(lineIdx, Math.max(0, position.column - 1), false)
    return pt?.element ?? (lines[lineIdx]?.anchorElement as HTMLElement | null) ?? root
  }

  const getSpanRange = (lineNumber: number, startColumn: number, length: number): Range | null => {
    const line = lines[lineNumber - 1]
    if (!line || length <= 0) return null
    const start = resolveBoundaryInLine(lineNumber - 1, Math.max(0, startColumn - 1), false)
    const end = resolveBoundaryInLine(lineNumber - 1, Math.max(0, startColumn - 1 + length), true)
    if (!start || !end) return null
    const doc = root.ownerDocument
    const range = doc.createRange()
    try {
      range.setStart(start.node, start.offset)
      range.setEnd(end.node, end.offset)
      return range
    } catch {
      return null
    }
  }

  const toDomRange = (vimRange: VimRange): Range | null => {
    if (lines.length === 0) return null
    const startLine = Math.max(1, Math.min(lines.length, vimRange.startLineNumber))
    let endLine = Math.max(startLine, Math.min(lines.length, vimRange.endLineNumber))
    let endCol0 = Math.max(0, vimRange.endColumn - 1)
    // Linewise ranges end at `{ endLine + 1, column: 1 }`: anchor the DOM Range at
    // the end of `endLine` so the browser selection does not spill onto the next
    // block's leading box while still covering the full line.
    if (vimRange.endLineNumber > startLine && vimRange.endColumn === 1) {
      const prevLine = Math.min(lines.length, vimRange.endLineNumber - 1)
      endLine = Math.max(startLine, prevLine)
      endCol0 = getLineContent(endLine).length
    }
    const start = resolveBoundaryInLine(startLine - 1, Math.max(0, vimRange.startColumn - 1), false)
    const end = resolveBoundaryInLine(endLine - 1, endCol0, true)
    if (!start || !end) return null
    const doc = root.ownerDocument
    const range = doc.createRange()
    try {
      range.setStart(start.node, start.offset)
      range.setEnd(end.node, end.offset)
      return range
    } catch {
      return null
    }
  }

  const getCharRect = (position: VimPosition): DomCardCharRect | null => {
    if (lines.length === 0) return null
    const lineIdx = Math.max(0, Math.min(lines.length - 1, position.line - 1))
    const line = lines[lineIdx]!
    const col0 = Math.max(0, Math.min(Math.max(0, line.text.length - 1), position.column - 1))
    if (line.text.length > 0) {
      const cp = line.text.codePointAt(col0)
      const step = cp !== undefined && cp > 0xffff ? 2 : 1
      const range = getSpanRange(lineIdx + 1, col0 + 1, step)
      if (range) {
        const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
        if (rect && (rect.width > 0 || rect.height > 0)) {
          return {
            left: rect.left,
            top: rect.top,
            width: rect.width > 0 ? rect.width : DEFAULT_CARET_WIDTH_PX,
            height: rect.height > 0 ? rect.height : DEFAULT_LINE_HEIGHT_PX,
          }
        }
      }
    }
    const anchor = (line.anchorElement as HTMLElement | null) ?? root
    const rect = anchor.getBoundingClientRect()
    if (rect.width <= 0 && rect.height <= 0) return null
    return {
      left: rect.left,
      top: rect.top,
      width: DEFAULT_CARET_WIDTH_PX,
      height: Math.min(rect.height > 0 ? rect.height : DEFAULT_LINE_HEIGHT_PX, 28),
    }
  }

  const lineIntersectsViewport = (
    lineIdx: number,
    viewportRect: { readonly top: number; readonly bottom: number },
  ): boolean => {
    const line = lines[lineIdx]!
    const realSegments = line.segments.filter(
      (seg): seg is TextSegment & { readonly node: Text } => seg.node !== null,
    )
    const doc = root.ownerDocument
    if (realSegments.length > 0) {
      const first = realSegments[0]!
      const last = realSegments[realSegments.length - 1]!
      const range = doc.createRange()
      try {
        range.setStart(first.node, first.nodeOffset)
        range.setEnd(last.node, Math.min(last.node.data.length, last.nodeOffset + last.text.length))
        const r = range.getBoundingClientRect()
        if (r.width > 0 || r.height > 0) {
          return r.bottom > viewportRect.top && r.top < viewportRect.bottom
        }
      } catch {
        /* fall through to anchor check */
      }
    }
    const anchor = line.anchorElement
    if (anchor) {
      const r = anchor.getBoundingClientRect()
      if (r.width > 0 || r.height > 0) {
        return r.bottom > viewportRect.top && r.top < viewportRect.bottom
      }
    }
    // Headless unit tests (happy-dom) report all zero rects: treat all lines as visible.
    return viewportRect.bottom <= viewportRect.top
  }

  const getVisibleLineRanges = (viewportRect: {
    readonly top: number
    readonly bottom: number
  }): VimRange[] => {
    if (lines.length === 0) return []
    // When viewport has no laid-out height (happy-dom), expose the whole card.
    if (viewportRect.bottom <= viewportRect.top) {
      const lastLen = getLineContent(lines.length).length
      return [
        {
          startLineNumber: 1,
          startColumn: 1,
          endLineNumber: lines.length,
          endColumn: lastLen + 1,
        },
      ]
    }
    const ranges: VimRange[] = []
    let runStart: number | null = null
    for (let i = 0; i < lines.length; i++) {
      if (lineIntersectsViewport(i, viewportRect)) {
        if (runStart === null) runStart = i + 1
      } else if (runStart !== null) {
        const endLine = i
        ranges.push({
          startLineNumber: runStart,
          startColumn: 1,
          endLineNumber: endLine,
          endColumn: getLineContent(endLine).length + 1,
        })
        runStart = null
      }
    }
    if (runStart !== null) {
      ranges.push({
        startLineNumber: runStart,
        startColumn: 1,
        endLineNumber: lines.length,
        endColumn: getLineContent(lines.length).length + 1,
      })
    }
    return ranges
  }

  return {
    root,
    hasContent,
    isConnected: () => root.isConnected,
    getLineCount,
    getLineContent,
    getEOL,
    getValueInRange,
    getCharRect,
    getSpanRange,
    toDomRange,
    getElementAt,
    getVisibleLineRanges,
  }
}
