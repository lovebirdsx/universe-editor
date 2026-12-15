/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Inline code-span scanning shared by the markdown parser, the source editor's
 *  definition provider and the Mermaid reference linkifier. Only spans that start
 *  and end on the same line are reported; newlines are scanned as line boundaries.
 *--------------------------------------------------------------------------------------------*/

export interface InlineCodeSpanRange {
  /** Index of the first opening backtick. */
  readonly start: number
  /** Index just past the closing backtick run. */
  readonly end: number
  /** Index of the first content character. */
  readonly contentStart: number
  /** Index just past the last content character. */
  readonly contentEnd: number
  /** Content normalized the same way the markdown parser normalizes it. */
  readonly text: string
}

export function countBacktickRun(text: string, start: number): number {
  let count = 0
  while (text[start + count] === '`') count++
  return count
}

export function findClosingBacktickRun(
  text: string,
  start: number,
  tickCount: number,
  limit = text.length,
): number {
  let i = start
  while (i < limit) {
    if (text[i] !== '`') {
      i++
      continue
    }
    const runLength = countBacktickRun(text, i)
    if (runLength === tickCount && i + runLength <= limit) return i
    i += runLength
  }
  return -1
}

export function normalizeCodeSpanText(text: string): string {
  const normalized = text.replace(/\r\n?|\n/g, ' ')
  if (normalized.startsWith(' ') && normalized.endsWith(' ') && /[^ ]/.test(normalized)) {
    return normalized.slice(1, -1)
  }
  return normalized
}

/** Scan a string for inline code spans, one line at a time. */
export function scanInlineCodeSpans(text: string): readonly InlineCodeSpanRange[] {
  const spans: InlineCodeSpanRange[] = []
  let lineStart = 0
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && text[i] !== '\n' && text[i] !== '\r') continue
    scanLine(text, lineStart, i, spans)
    if (text[i] === '\r' && text[i + 1] === '\n') i++
    lineStart = i + 1
  }
  return spans
}

function scanLine(text: string, start: number, end: number, out: InlineCodeSpanRange[]): void {
  let i = start
  while (i < end) {
    if (text[i] !== '`') {
      i++
      continue
    }
    const tickCount = countBacktickRun(text, i)
    const contentStart = i + tickCount
    const close = findClosingBacktickRun(text, contentStart, tickCount, end)
    if (close === -1 || close === contentStart) {
      i += tickCount
      continue
    }
    out.push({
      start: i,
      end: close + tickCount,
      contentStart,
      contentEnd: close,
      text: normalizeCodeSpanText(text.slice(contentStart, close)),
    })
    i = close + tickCount
  }
}
