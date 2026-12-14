/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  The status-bar text for a completed yank. Kept out of VimModeService so the service only
 *  owns entry lifetimes, and so the formatting can be unit-tested without a status bar.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '@universe-editor/platform'

export interface IVimYankSummary {
  readonly text: string
  readonly register: string | null
  readonly lineCount: number
  readonly charCount: number
  readonly surfaceKey?: string
}

export const VIM_YANK_DISPLAY_MS = 1500
export const VIM_YANK_PREVIEW_MAX_LINES = 8
export const VIM_YANK_PREVIEW_MAX_CHARS = 240

function registerLabel(register: string | null): string {
  if (register === null || register === '') return '"0'
  return register.startsWith('"') ? register : `"${register}`
}

function lineLabel(count: number): string {
  return count === 1
    ? localize('vim.status.yankLine', '1 line')
    : localize('vim.status.yankLines', '{count} lines', { count })
}

function charLabel(count: number): string {
  return count === 1
    ? localize('vim.status.yankChar', '1 char')
    : localize('vim.status.yankChars', '{count} chars', { count })
}

export function formatVimYankStatus(summary: IVimYankSummary): string {
  return localize('vim.status.yanked', 'Yanked {lines} · {chars} · {register}', {
    lines: lineLabel(summary.lineCount),
    chars: charLabel(summary.charCount),
    register: registerLabel(summary.register),
  })
}

export function formatVimYankTooltip(summary: IVimYankSummary): string {
  const text = summary.text.replace(/\r\n?/g, '\n').replace(/\n+$/u, '')
  if (text.trim() === '') {
    return localize('vim.status.yankTooltipEmpty', 'Vim: the yanked text is empty')
  }
  const lines = text.split('\n')
  const truncatedLines = lines.length > VIM_YANK_PREVIEW_MAX_LINES
  let preview = lines.slice(0, VIM_YANK_PREVIEW_MAX_LINES).join('\n')
  let truncatedChars = false
  if (preview.length > VIM_YANK_PREVIEW_MAX_CHARS) {
    preview = preview.slice(0, VIM_YANK_PREVIEW_MAX_CHARS)
    truncatedChars = true
  }
  return truncatedLines || truncatedChars ? `${preview}…` : preview
}
