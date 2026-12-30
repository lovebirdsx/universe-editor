/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Flowchart source preparation shared by the editor renderer and the phone PWA.
 *  Mermaid's flowchart parser treats a quoted label starting with a backtick as a
 *  markdown string and rejects any nested backticks, so composite labels never reach
 *  the DOM linkifier. Rewrite linkable inline-code spans into plain <span> elements
 *  (the linkifier wraps exact-text spans) before rendering; only the leading backtick
 *  of a still-ambiguous quoted label is entity-encoded to escape markdown-string mode.
 *--------------------------------------------------------------------------------------------*/

import {
  matchFullFilePath,
  parseSymbolReference,
  scanInlineCodeSpans,
  type InlineCodeSpanRange,
} from '@universe-editor/acp-view-model'
import { isSafeBareSubgraphText } from './mermaidTitles.js'

interface LineChunk {
  readonly text: string
  readonly separator: string
}

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

interface QuotedRange {
  readonly start: number
  readonly end: number
}

interface WholeLabelRange {
  readonly start: number
  readonly end: number
}

const DIGRAPH_HEADER = /^(?:flowchart|graph)\b/i
// Mirrors the flowchart lexer's case-sensitive keyword forms so node ids such as
// `STYLE[...]` / `TITLE[...]` are not mistaken for statements.
const NON_LABEL_STATEMENT =
  /^(?:(?:style|classDef|class|linkStyle)\b|click\s|href\s|accTitle\s*:|accDescr\s*[:{])/
const HTML_LABELS_DISABLED = /\bhtmlLabels\b\s*["']?\s*:\s*false\b/i

export function prepareMermaidSource(code: string): string {
  const bom = code.startsWith('﻿') ? '﻿' : ''
  const body = bom.length > 0 ? code.slice(1) : code
  const chunks = splitLineChunks(body)
  const frontmatter = findFrontmatterLines(chunks)
  if (hasHtmlLabelsDisabled(chunks, frontmatter)) return code
  if (!isFlowchart(chunks, frontmatter)) return code

  let inDirective = false
  const out: string[] = []
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]
    if (chunk === undefined) continue
    if (index >= frontmatter.start && index < frontmatter.end) {
      out.push(chunk.text, chunk.separator)
      continue
    }
    const trimmed = chunk.text.trimStart()
    if (inDirective) {
      if (trimmed.includes('}%%')) inDirective = false
      out.push(chunk.text, chunk.separator)
      continue
    }
    if (trimmed.startsWith('%%{')) {
      if (!trimmed.includes('}%%')) inDirective = true
      out.push(chunk.text, chunk.separator)
      continue
    }
    if (trimmed.startsWith('%%') || NON_LABEL_STATEMENT.test(trimmed)) {
      out.push(chunk.text, chunk.separator)
      continue
    }
    out.push(transformLine(normalizeSubgraphDeclaration(chunk.text)), chunk.separator)
  }
  return bom + out.join('')
}

function normalizeSubgraphDeclaration(line: string): string {
  const match = /^([ \t]*subgraph[ \t]+)(.*)$/.exec(line)
  if (match === null) return line
  const prefix = match[1] ?? ''
  const rest = match[2] ?? ''
  const semicolon = rest.indexOf(';')
  const declaration = semicolon === -1 ? rest : rest.slice(0, semicolon)
  const suffix = semicolon === -1 ? '' : rest.slice(semicolon)
  const trailing = /[ \t]*$/.exec(declaration)?.[0] ?? ''
  const title = declaration.slice(0, declaration.length - trailing.length)
  if (
    title.length === 0 ||
    title.startsWith('"') ||
    title.startsWith("'") ||
    /[\[\]{}`"\\]/.test(title) ||
    isSafeBareSubgraphText(title)
  ) {
    return line
  }
  return `${prefix}"${title}"${trailing}${suffix}`
}

function splitLineChunks(code: string): readonly LineChunk[] {
  const chunks: LineChunk[] = []
  const lineBreak = /\r\n|\n|\r/g
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = lineBreak.exec(code)) !== null) {
    chunks.push({ text: code.slice(cursor, match.index), separator: match[0] })
    cursor = match.index + match[0].length
  }
  chunks.push({ text: code.slice(cursor), separator: '' })
  return chunks
}

function findFrontmatterLines(chunks: readonly LineChunk[]): { start: number; end: number } {
  const firstNonEmpty = chunks.findIndex((chunk) => chunk.text.trim().length > 0)
  if (firstNonEmpty === -1 || chunks[firstNonEmpty]?.text.trim() !== '---') {
    return { start: 0, end: 0 }
  }
  let end = firstNonEmpty + 1
  while (end < chunks.length && chunks[end]?.text.trim() !== '---') end++
  if (end >= chunks.length) return { start: 0, end: 0 }
  return { start: firstNonEmpty, end: end + 1 }
}

function hasHtmlLabelsDisabled(
  chunks: readonly LineChunk[],
  frontmatter: { start: number; end: number },
): boolean {
  let inDirective = false
  for (let index = 0; index < chunks.length; index++) {
    const line = chunks[index]?.text ?? ''
    if (index >= frontmatter.start && index < frontmatter.end) {
      if (HTML_LABELS_DISABLED.test(line)) return true
      continue
    }
    const trimmed = line.trimStart()
    if (inDirective) {
      if (HTML_LABELS_DISABLED.test(line)) return true
      if (trimmed.includes('}%%')) inDirective = false
      continue
    }
    if (trimmed.startsWith('%%{')) {
      if (HTML_LABELS_DISABLED.test(line)) return true
      if (!trimmed.includes('}%%')) inDirective = true
    }
  }
  return false
}

function isFlowchart(
  chunks: readonly LineChunk[],
  frontmatter: { start: number; end: number },
): boolean {
  let inDirective = false
  for (let index = 0; index < chunks.length; index++) {
    if (index >= frontmatter.start && index < frontmatter.end) continue
    const trimmed = chunks[index]?.text.trimStart() ?? ''
    if (inDirective) {
      if (trimmed.includes('}%%')) inDirective = false
      continue
    }
    if (trimmed.length === 0 || trimmed.startsWith('%%')) {
      if (trimmed.startsWith('%%{') && !trimmed.includes('}%%')) inDirective = true
      continue
    }
    return DIGRAPH_HEADER.test(trimmed)
  }
  return false
}

function transformLine(line: string): string {
  if (!line.includes('`')) return line
  const codeSpans = scanInlineCodeSpans(line)
  const quoted = findQuotedRanges(line, codeSpans)
  const wholeLabels: WholeLabelRange[] = []
  for (const range of quoted) {
    const content = line.slice(range.start, range.end)
    if (isWholeLabelCodeSpan(content)) {
      wholeLabels.push(range)
    }
  }

  const replacements: Replacement[] = []
  for (const span of codeSpans) {
    if (wholeLabels.some((range) => overlaps(span, range))) continue
    if (!isLinkableSpan(span)) continue
    replacements.push({
      start: span.start,
      end: span.end,
      text: `<span>${escapeHtmlText(span.text)}</span>`,
    })
  }

  for (const range of quoted) {
    if (wholeLabels.some((whole) => whole.start === range.start && whole.end === range.end)) {
      continue
    }
    if (line[range.start] !== '`') continue
    if (
      replacements.some(
        (replacement) => replacement.start <= range.start && replacement.end > range.start,
      )
    ) {
      continue
    }
    // A quote followed immediately by a backtick enters Mermaid's markdown-string
    // mode; this leading span is not linkable, so keep it visible without that mode.
    replacements.push({ start: range.start, end: range.start + 1, text: '#96;' })
  }

  if (replacements.length === 0) return line
  replacements.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const replacement of replacements) {
    if (replacement.start < cursor) continue
    out += line.slice(cursor, replacement.start)
    out += replacement.text
    cursor = replacement.end
  }
  return out + line.slice(cursor)
}

function findQuotedRanges(
  line: string,
  codeSpans: readonly InlineCodeSpanRange[],
): readonly QuotedRange[] {
  const inCodeSpan = (index: number): boolean =>
    codeSpans.some((span) => index >= span.start && index < span.end)
  const ranges: QuotedRange[] = []
  let index = 0
  while (index < line.length) {
    if (line[index] !== '"' || isEscaped(line, index) || inCodeSpan(index)) {
      index++
      continue
    }
    const start = index + 1
    index++
    let close = index
    while (
      close < line.length &&
      (line[close] !== '"' || isEscaped(line, close) || inCodeSpan(close))
    ) {
      close++
    }
    if (close >= line.length) break
    ranges.push({ start, end: close })
    index = close + 1
  }
  return ranges
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

function isWholeLabelCodeSpan(content: string): boolean {
  const spans = scanInlineCodeSpans(content)
  if (spans.length !== 1) return false
  const span = spans[0]
  if (span === undefined) return false
  const leading = content.length - content.trimStart().length
  const trailing = content.length - content.trimEnd().length
  return span.start === leading && span.end === content.length - trailing
}

function overlaps(span: InlineCodeSpanRange, range: WholeLabelRange): boolean {
  return span.start < range.end && span.end > range.start
}

function isLinkableSpan(span: InlineCodeSpanRange): boolean {
  return matchFullFilePath(span.text) !== null || parseSymbolReference(span.text) !== undefined
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
