/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Bridge between the HTML preview editor and the wrapper document served by the
 *  `universe-app://` protocol. The wrapper exists because in dev the shell is
 *  http://localhost while the preview is universe-app://root (cross-origin), so
 *  the renderer cannot touch the preview document directly.
 *--------------------------------------------------------------------------------------------*/

import { RESOURCE_PROTOCOL_SCHEME } from './appResourceUrl.js'

/** Path under the shell origin that serves the HTML preview wrapper document. */
export const HTML_PREVIEW_WRAPPER_PATH = '_html_preview_'

const WRAPPER_URL_BASE = `${RESOURCE_PROTOCOL_SCHEME}://root/${HTML_PREVIEW_WRAPPER_PATH}`

/** Marker on the parent → wrapper message carrying the preview font CSS. */
export const HTML_PREVIEW_FONT_MESSAGE = '__universe_html_preview_font__'

export function toHtmlPreviewWrapperUrl(resourceUrl: string, fontCss: string): string {
  const params = new URLSearchParams()
  params.set('src', resourceUrl)
  if (fontCss.length > 0) params.set('css', fontCss)
  return `${WRAPPER_URL_BASE}?${params.toString()}`
}
