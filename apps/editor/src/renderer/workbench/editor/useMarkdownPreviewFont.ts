/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Markdown preview typography settings → CSS variable values consumed by
 *  MarkdownPreviewEditor.module.css and markdown.module.css.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react'
import { IConfigurationService, markAsSingleton } from '@universe-editor/platform'
import {
  EDITOR_FONT_FAMILY_DEFAULT,
  normalizeFontFamily,
} from '../../services/configuration/fontDefaults.js'
import { useService } from '../useService.js'

export const MARKDOWN_PREVIEW_FONT_SIZE_DEFAULT = 14
export const MARKDOWN_PREVIEW_LINE_HEIGHT_DEFAULT = 1.6

const FONT_KEYS = [
  'markdown.preview.fontFamily',
  'markdown.preview.fontSize',
  'markdown.preview.lineHeight',
  'editor.fontFamily',
] as const

export interface MarkdownPreviewFont {
  readonly fontFamily: string
  readonly fontSize: number
  readonly lineHeight: number
  readonly codeFontFamily: string
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export function readMarkdownPreviewFont(config: IConfigurationService): MarkdownPreviewFont {
  return {
    fontFamily: normalizeFontFamily(config.get('markdown.preview.fontFamily'), 'inherit'),
    fontSize: positiveNumber(
      config.get('markdown.preview.fontSize'),
      MARKDOWN_PREVIEW_FONT_SIZE_DEFAULT,
    ),
    lineHeight: positiveNumber(
      config.get('markdown.preview.lineHeight'),
      MARKDOWN_PREVIEW_LINE_HEIGHT_DEFAULT,
    ),
    codeFontFamily: normalizeFontFamily(
      config.get('editor.fontFamily'),
      EDITOR_FONT_FAMILY_DEFAULT,
    ),
  }
}

export function useMarkdownPreviewFont(): MarkdownPreviewFont {
  const configService = useService(IConfigurationService)
  const [font, setFont] = useState(() => readMarkdownPreviewFont(configService))

  useEffect(() => {
    const d = markAsSingleton(
      configService.onDidChangeConfiguration((e) => {
        if (FONT_KEYS.some((key) => e.affectsConfiguration(key))) {
          setFont(readMarkdownPreviewFont(configService))
        }
      }),
    )
    return () => d.dispose()
  }, [configService])

  return font
}
