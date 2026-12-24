/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  html.preview.* font settings → CSS override injected into the preview page.
 *  Wrapped in a low-priority cascade layer so the page's own unlayered CSS wins.
 *--------------------------------------------------------------------------------------------*/

import type { IConfigurationService } from '@universe-editor/platform'

export interface HtmlPreviewFontSettings {
  readonly fontFamily: string
  readonly fontSize: number
  readonly lineHeight: number
}

export function readHtmlPreviewFontSettings(
  config: IConfigurationService,
): HtmlPreviewFontSettings {
  const family = config.get('html.preview.fontFamily')
  const size = config.get('html.preview.fontSize')
  const lineHeight = config.get('html.preview.lineHeight')
  return {
    fontFamily: typeof family === 'string' ? family.trim() : '',
    fontSize: typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 0,
    lineHeight:
      typeof lineHeight === 'number' && Number.isFinite(lineHeight) && lineHeight > 0
        ? lineHeight
        : 0,
  }
}

export function buildHtmlPreviewFontCss(settings: HtmlPreviewFontSettings): string | undefined {
  const declarations: string[] = []
  if (settings.fontFamily.length > 0) declarations.push(`font-family: ${settings.fontFamily};`)
  if (settings.fontSize > 0) declarations.push(`font-size: ${settings.fontSize}px;`)
  if (settings.lineHeight > 0) declarations.push(`line-height: ${settings.lineHeight};`)
  if (declarations.length === 0) return undefined
  return [
    '@layer vscode-default {',
    '  html, body {',
    ...declarations.map((line) => `    ${line}`),
    '  }',
    '}',
  ].join('\n')
}
