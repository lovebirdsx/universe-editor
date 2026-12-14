/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  What a completed yank should tell the workbench: the normalized register text, its shape,
 *  and the buffer ranges it came from (status-bar summary + a brief highlight). Pure data —
 *  no editor or DOM access, so terminal and chat-card hosts can reuse it.
 *--------------------------------------------------------------------------------------------*/

import type { VimOperatorRange } from './vimOperators.js'
import type { VimRegisterContent } from './vimRegisters.js'
import type { VimRange } from './vimTypes.js'

export interface VimYankEvent {
  /** Register text with `\n` line breaks. */
  readonly text: string
  readonly linewise: boolean
  readonly blockwise: boolean
  readonly register: string | null
  /** Buffer lines the yanked ranges touch; multi-cursor overlaps count once. */
  readonly lineCount: number
  /** Code points copied, excluding line breaks. */
  readonly charCount: number
  /** Ranges to highlight; blockwise yanks are flattened to one range per row. */
  readonly ranges: readonly VimRange[]
}

function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function countChars(text: string): number {
  let count = 0
  for (const char of normalizeLineBreaks(text)) {
    if (char !== '\n') count += 1
  }
  return count
}

function countLines(text: string, ranges: readonly VimRange[]): number {
  if (ranges.length === 0) {
    const normalized = normalizeLineBreaks(text)
    if (normalized === '') return 0
    return normalized.split('\n').length - (normalized.endsWith('\n') ? 1 : 0)
  }
  const lines = new Set<number>()
  for (const range of ranges) {
    // A linewise range ends at the next line's column 1; that trailing position is a
    // line break, not another copied line.
    const end =
      range.endColumn === 1 && range.endLineNumber > range.startLineNumber
        ? range.endLineNumber - 1
        : range.endLineNumber
    for (let line = range.startLineNumber; line <= end; line++) lines.add(line)
  }
  return lines.size
}

function eventOf(
  content: VimRegisterContent,
  register: string | null,
  ranges: readonly VimRange[],
): VimYankEvent {
  return {
    text: normalizeLineBreaks(content.text),
    linewise: content.linewise,
    blockwise: content.blockwise === true,
    register,
    lineCount: countLines(content.text, ranges),
    charCount: countChars(content.text),
    ranges,
  }
}

export function createVimYankEvent(
  content: VimRegisterContent,
  register: string | null,
  targets: readonly VimOperatorRange[],
): VimYankEvent {
  return eventOf(
    content,
    register,
    targets.flatMap((target) => target.blocks ?? [target.range]),
  )
}

export function createVimYankEventFromRanges(
  content: VimRegisterContent,
  register: string | null,
  ranges: readonly VimRange[],
): VimYankEvent {
  return eventOf(content, register, ranges)
}
