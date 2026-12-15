/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Locate the inline code span at a Monaco position inside a markdown document.
 *
 *  The shared markdown AST parser has no source offsets, and Monaco's tokenizer
 *  differs between the Monarch and TextMate grammars, so the definition provider
 *  scans the raw lines instead: skip fenced blocks, then pair backtick runs of
 *  equal length on the target line. Only same-line spans are supported — a span
 *  broken across lines is vanishingly rare and the preview still renders it.
 *--------------------------------------------------------------------------------------------*/

import { scanInlineCodeSpans } from '@universe-editor/acp-view-model'

export interface InlineCodeSpan {
  /** Span text normalized the same way the markdown parser does. */
  readonly text: string
  /** 1-based line the span lives on. */
  readonly lineNumber: number
  /** 1-based column of the first content character (after the opening run). */
  readonly startColumn: number
  /** 1-based column just past the last content character (before the closing run). */
  readonly endColumn: number
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** True when the line sits inside a fenced block opened on an earlier line. */
function isInsideFence(lines: readonly string[], targetIndex: number): boolean {
  let fence: { readonly char: string; readonly length: number } | undefined
  for (let i = 0; i < targetIndex; i++) {
    const match = FENCE.exec(lines[i] ?? '')
    if (!match) continue
    const run = match[1]
    if (run === undefined) continue
    const char = run[0] ?? ''
    if (fence === undefined) fence = { char, length: run.length }
    else if (char === fence.char && run.length >= fence.length) fence = undefined
  }
  // The target line itself may be a fence delimiter (opening or closing); it
  // belongs to the block, never to an inline code span.
  if (FENCE.test(lines[targetIndex] ?? '')) return true
  return fence !== undefined
}

/**
 * Return the inline code span covering `column` (1-based), or undefined when
 * the position is outside inline code. The position must be in the span's
 * content, not on either delimiter.
 */
export function findInlineCodeSpanAt(
  text: string,
  lineNumber: number,
  column: number,
): InlineCodeSpan | undefined {
  if (lineNumber < 1 || column < 1) return undefined
  // Keep a trailing empty line so last-line positions resolve correctly.
  const lines = text.split(/\r?\n/)
  const targetIndex = lineNumber - 1
  const line = lines[targetIndex]
  if (line === undefined) return undefined
  if (isInsideFence(lines, targetIndex)) return undefined
  const position = column - 1
  for (const span of scanInlineCodeSpans(line)) {
    if (position < span.contentStart || position >= span.contentEnd) continue
    return {
      text: span.text,
      lineNumber,
      startColumn: span.contentStart + 1,
      endColumn: span.contentEnd + 1,
    }
  }
  return undefined
}
