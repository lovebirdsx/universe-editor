/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for html.preview.* font settings → injected CSS.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import type { IConfigurationService } from '@universe-editor/platform'
import { buildHtmlPreviewFontCss, readHtmlPreviewFontSettings } from '../htmlPreviewFont.js'

function configWith(values: Record<string, unknown>): IConfigurationService {
  return { get: (key: string) => values[key] } as unknown as IConfigurationService
}

describe('readHtmlPreviewFontSettings', () => {
  it('defaults to an inactive (all empty) configuration', () => {
    expect(readHtmlPreviewFontSettings(configWith({}))).toEqual({
      fontFamily: '',
      fontSize: 0,
      lineHeight: 0,
    })
  })

  it('trims the font family and drops invalid / non-positive numbers', () => {
    expect(
      readHtmlPreviewFontSettings(
        configWith({
          'html.preview.fontFamily': '  "Fira Sans", sans-serif  ',
          'html.preview.fontSize': -4,
          'html.preview.lineHeight': Number.NaN,
        }),
      ),
    ).toEqual({
      fontFamily: '"Fira Sans", sans-serif',
      fontSize: 0,
      lineHeight: 0,
    })
  })

  it('keeps valid values', () => {
    expect(
      readHtmlPreviewFontSettings(
        configWith({
          'html.preview.fontFamily': 'Georgia',
          'html.preview.fontSize': 18,
          'html.preview.lineHeight': 1.8,
        }),
      ),
    ).toEqual({ fontFamily: 'Georgia', fontSize: 18, lineHeight: 1.8 })
  })
})

describe('buildHtmlPreviewFontCss', () => {
  it('returns undefined when nothing is configured', () => {
    expect(buildHtmlPreviewFontCss({ fontFamily: '', fontSize: 0, lineHeight: 0 })).toBeUndefined()
  })

  it('emits only the configured declarations inside the low-priority layer', () => {
    const css = buildHtmlPreviewFontCss({ fontFamily: 'Georgia', fontSize: 16, lineHeight: 0 })
    expect(css).toBe(
      [
        '@layer vscode-default {',
        '  html, body {',
        '    font-family: Georgia;',
        '    font-size: 16px;',
        '  }',
        '}',
      ].join('\n'),
    )
  })

  it('emits all three declarations when all are set', () => {
    const css = buildHtmlPreviewFontCss({ fontFamily: 'serif', fontSize: 18, lineHeight: 2 })
    expect(css).toContain('font-family: serif;')
    expect(css).toContain('font-size: 18px;')
    expect(css).toContain('line-height: 2;')
  })
})
