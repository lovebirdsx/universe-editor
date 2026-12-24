/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for markdown.preview.* / editor.fontFamily → preview CSS values.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { IConfigurationService } from '@universe-editor/platform'
import {
  MARKDOWN_PREVIEW_FONT_SIZE_DEFAULT,
  MARKDOWN_PREVIEW_LINE_HEIGHT_DEFAULT,
  readMarkdownPreviewFont,
} from '../useMarkdownPreviewFont.js'

function configWith(values: Record<string, unknown>): IConfigurationService {
  return { get: (key: string) => values[key] } as unknown as IConfigurationService
}

describe('readMarkdownPreviewFont', () => {
  it('falls back to the current preview defaults', () => {
    expect(readMarkdownPreviewFont(configWith({}))).toEqual({
      fontFamily: 'inherit',
      fontSize: MARKDOWN_PREVIEW_FONT_SIZE_DEFAULT,
      lineHeight: MARKDOWN_PREVIEW_LINE_HEIGHT_DEFAULT,
      codeFontFamily: 'Consolas',
    })
  })

  it('honors configured preview typography and editor code font', () => {
    expect(
      readMarkdownPreviewFont(
        configWith({
          'markdown.preview.fontFamily': ' Georgia ',
          'markdown.preview.fontSize': 18,
          'markdown.preview.lineHeight': 1.9,
          'editor.fontFamily': 'JetBrains Mono',
        }),
      ),
    ).toEqual({
      fontFamily: 'Georgia',
      fontSize: 18,
      lineHeight: 1.9,
      codeFontFamily: 'JetBrains Mono',
    })
  })

  it('ignores non-positive or malformed numbers', () => {
    expect(
      readMarkdownPreviewFont(
        configWith({
          'markdown.preview.fontFamily': '   ',
          'markdown.preview.fontSize': 0,
          'markdown.preview.lineHeight': -1,
          'editor.fontFamily': '',
        }),
      ),
    ).toEqual({
      fontFamily: 'inherit',
      fontSize: MARKDOWN_PREVIEW_FONT_SIZE_DEFAULT,
      lineHeight: MARKDOWN_PREVIEW_LINE_HEIGHT_DEFAULT,
      codeFontFamily: 'Consolas',
    })
  })
})
