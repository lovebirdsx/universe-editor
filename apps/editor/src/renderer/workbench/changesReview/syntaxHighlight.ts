/*---------------------------------------------------------------------------------------------
 *  Syntax highlighting for the review diff. Monaco's colorizer produces
 *  per-line HTML (tokenizer tokens never span lines), so each side can be
 *  colorized once per revision and then indexed by the diff's line numbers.
 *  Kept DOM-free so the splitting rules are unit-testable.
 *--------------------------------------------------------------------------------------------*/

import type { monaco } from '../editor/monaco/MonacoLoader.js'
import { resolveLanguageId } from '../editor/monaco/languageId.js'
import { normalizeEolForDiff } from './reviewDiff.js'

export function escapeHtmlText(text: string): string {
  return text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
}

/** Same line split as computeLineDiff: a single trailing newline is not a line. */
export function splitHighlightLines(text: string): string[] {
  const normalized = normalizeEolForDiff(text)
  if (normalized.length === 0) return []
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Monaco's colorizer emits one `<br/>` after *every* line, so the trailing
 * split is always an empty string. A count mismatch after dropping it means the
 * output shape drifted, so fall back to escaped plain text rather than
 * misaligning every following line.
 */
export function splitColorizedHtml(html: string, lines: readonly string[]): string[] {
  const parts = html.split('<br/>')
  if (parts.length === lines.length + 1 && parts[parts.length - 1] === '') parts.pop()
  return parts.length === lines.length ? parts : lines.map(escapeHtmlText)
}

/** Resolve a file path's extension through Monaco's language tables. */
export function languageIdOfPath(path: string, monacoNs: typeof monaco): string | undefined {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const dot = path.lastIndexOf('.')
  // A leading dot is a dotfile name, not an extension.
  if (dot <= slash + 1) return undefined
  return resolveLanguageId(path.slice(dot + 1), monacoNs)
}
