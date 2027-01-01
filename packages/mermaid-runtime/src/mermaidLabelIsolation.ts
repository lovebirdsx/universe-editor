/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Mermaid measures HTML labels (foreignObject) in a temporary container outside the host
 *  markdown scope, then freezes the measured size onto each <foreignObject>. Host typography
 *  that reaches the label HTML afterwards (e.g. `.markdown p { white-space: pre-wrap;
 *  word-break: break-word }` or an inherited `overflow-wrap: anywhere`) re-wraps the text and
 *  the overflow is clipped. Re-assert the measurement-time rules at id scope so they outrank
 *  host selectors regardless of which surface embeds the SVG.
 *--------------------------------------------------------------------------------------------*/

const SVG_ROOT_OPEN_TAG = /<svg\b[^>]*>/
const SVG_ID_ATTRIBUTE = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)')/
const SVG_CLOSING_TAG = '</svg>'
// Original HTML in a label can surface any of these; `all: revert` restores the UA/inherited
// state the label was measured in without dropping mermaid's own author styles.
const REVERT_TAGS = 'h1,h2,h3,h4,h5,h6,blockquote,ul,ol,li,table,tr,th,td,hr,strong,em,code,pre,del'

function escapeCssIdent(value: string): string {
  const escaped = value.replace(
    /[^A-Za-z0-9_-]/g,
    (char) => `\\${char.charCodeAt(0).toString(16)} `,
  )
  const needsLeadingEscape = /^[0-9]/.test(escaped) || /^-(?:[0-9]|$)/.test(escaped)
  return needsLeadingEscape
    ? `\\${escaped.charCodeAt(0).toString(16)} ${escaped.slice(1)}`
    : escaped
}

function labelIsolationCss(id: string): string {
  return [
    `#${id}{overflow-wrap:normal;word-break:normal;}`,
    `#${id} foreignObject{overflow-wrap:normal;word-break:normal;}`,
    // p inherits the wrapping mode mermaid sets inline on the label div (nowrap / break-spaces);
    // `all: revert` would drop mermaid's own `#<id> p{margin:0}` rule.
    `#${id} foreignObject p{margin:0;white-space:inherit;word-break:normal;overflow-wrap:normal;line-height:inherit;}`,
    `#${id} foreignObject :is(${REVERT_TAGS}){all:revert;}`,
  ].join('')
}

/**
 * Injects a scoped style reset into a Mermaid SVG. SVGs without a root id or closing tag
 * (e.g. test doubles) are returned unchanged.
 */
export function injectMermaidLabelIsolation(svg: string): string {
  const root = SVG_ROOT_OPEN_TAG.exec(svg)
  if (root === null || root[0].endsWith('/>')) return svg
  const idMatch = SVG_ID_ATTRIBUTE.exec(root[0])
  const rawId = idMatch?.[1] ?? idMatch?.[2]
  if (rawId === undefined || rawId.length === 0) return svg
  const closing = svg.lastIndexOf(SVG_CLOSING_TAG)
  if (closing === -1) return svg
  const style = `<style>${labelIsolationCss(escapeCssIdent(rawId))}</style>`
  return `${svg.slice(0, closing)}${style}${svg.slice(closing)}`
}
