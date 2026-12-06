/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tiny safe markdown parser for ACP agent output. Produces an AST that a
 *  React renderer consumes; no raw HTML is ever emitted from user-supplied
 *  text — escaping is React's job (text nodes are escaped automatically).
 *
 *  Supported block tokens:
 *    - heading       `#` ... `######`, plus Setext `===` / `---` underlines
 *    - code fence    ```lang\n...\n``` and 4-column indented code
 *    - blockquote    `> ...` (including lazy continuation lines)
 *    - unordered     `- ` / `* ` / `+ `
 *    - ordered       `1. ` / `1)` (any positive integer)
 *    - hr            `---` / `***` / `___`
 *    - table         GFM pipe table (`| a | b |` + `| --- | :-: |` row)
 *    - math block    `$$ ... $$` (unterminated runs to EOF for streaming)
 *    - paragraph     anything else (joined runs of non-blank lines)
 *    - reference     `[label]: url "title"` definitions (consumed, not emitted)
 *
 *  Supported inline tokens:
 *    - **bold**, __bold__
 *    - *italic*, _italic_
 *    - ~~strikethrough~~ / ~strikethrough~~ (GFM)
 *    - `inline code`
 *    - $inline math$ and mid-paragraph $$display math$$
 *    - [label](url "title"), [label][ref], [label][], [label] (reference)
 *    - [label](scheme:target)  (only schemes the consumer opted into via `extraHrefSchemes`)
 *    - ![alt](url "title")       (image — http(s)/file/data:image/local paths)
 *    - <url>           (autolink — http(s)/file/mailto)
 *    - <a@b.com> / bare email / bare www.   (GFM autolink literals)
 *    - <a id="x"></a> / <a name="x"></a> (empty in-document anchor target)
 *    - bare http(s)://… / file://…
 *    - HTML entities (`&amp;`, `&#169;`, `&#x1F600;`; bounded named table)
 *    - two trailing spaces / `\` + newline = hard break
 *    - `\\` escapes the next ASCII punctuation char
 *--------------------------------------------------------------------------------------------*/

import { looksLikeFilePath, matchFilePathAt } from './filePathLink.js'
import { decodeMarkdownText, matchEntityAt } from './htmlEntities.js'

export type MdNode =
  | { readonly type: 'paragraph'; readonly children: readonly MdInline[]; readonly line?: number }
  | {
      readonly type: 'heading'
      readonly level: 1 | 2 | 3 | 4 | 5 | 6
      readonly children: readonly MdInline[]
      readonly line?: number
    }
  | {
      readonly type: 'code_fence'
      readonly lang: string
      readonly code: string
      readonly line?: number
    }
  | {
      readonly type: 'list'
      readonly ordered: boolean
      // First item's number for ordered lists (a separated `2. …` list keeps its
      // start); omitted for unordered lists.
      readonly start?: number
      readonly items: readonly MdListItem[]
      readonly line?: number
    }
  | { readonly type: 'blockquote'; readonly children: readonly MdNode[]; readonly line?: number }
  | {
      readonly type: 'frontmatter'
      readonly entries: readonly (readonly [key: string, value: string])[]
      readonly line?: number
    }
  | {
      readonly type: 'table'
      readonly align: readonly (TableAlign | null)[]
      readonly header: readonly (readonly MdInline[])[]
      readonly rows: readonly (readonly (readonly MdInline[])[])[]
      readonly line?: number
    }
  | { readonly type: 'hr'; readonly line?: number }
  | {
      readonly type: 'math_block'
      /** Raw TeX without the `$$` delimiters. */
      readonly tex: string
      readonly display: true
      readonly line?: number
    }

export type TableAlign = 'left' | 'center' | 'right'

/**
 * One item of a list. `inline` is the item's own leading text (first line plus
 * any lazy top-level continuation lines), rendered directly inside the `<li>`.
 * `children` holds indented block content (nested lists, code fences, extra
 * paragraphs, blockquotes …) and is omitted entirely when the item has none, so
 * plain items keep their simple shape.
 */
export type MdListItem = {
  readonly inline: readonly MdInline[]
  readonly checked: boolean | null
  readonly children?: readonly MdNode[]
}

export type MdInline =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'bold'; readonly children: readonly MdInline[] }
  | { readonly type: 'italic'; readonly children: readonly MdInline[] }
  | { readonly type: 'strike'; readonly children: readonly MdInline[] }
  | { readonly type: 'code'; readonly text: string }
  | {
      readonly type: 'link'
      readonly href: string
      readonly title?: string
      readonly children: readonly MdInline[]
    }
  | {
      readonly type: 'filepath'
      readonly path: string
      readonly line?: number
      readonly col?: number
      readonly endLine?: number
    }
  | { readonly type: 'image'; readonly src: string; readonly alt: string; readonly title?: string }
  | { readonly type: 'anchor'; readonly id: string }
  | {
      readonly type: 'math_inline'
      /** Raw TeX without the `$` / `$$` delimiters. */
      readonly tex: string
      /** `$$…$$` mid-paragraph renders in KaTeX display mode. */
      readonly display: boolean
    }
  | { readonly type: 'softbreak' }
  | { readonly type: 'hardbreak' }

/** The subset of options nested blocks inherit (see `parseMarkdown`). */
function toChildOptions(
  options: ParseMarkdownOptions | undefined,
): ParseMarkdownOptions | undefined {
  const schemes = options?.extraHrefSchemes
  const mathOff = options?.math === false
  const definitions = options?.definitions
  const collectOnly = options?.collectOnly === true
  if (
    (schemes === undefined || schemes.length === 0) &&
    !mathOff &&
    definitions === undefined &&
    !collectOnly
  ) {
    return undefined
  }
  return {
    ...(schemes !== undefined && schemes.length > 0 ? { extraHrefSchemes: schemes } : {}),
    ...(mathOff ? { math: false } : {}),
    ...(definitions !== undefined ? { definitions } : {}),
    ...(collectOnly ? { collectOnly: true } : {}),
  }
}

/** A resolved `[label]: destination "title"` definition. */
export interface LinkReferenceDefinition {
  readonly destination: string
  readonly title?: string
}

/**
 * Options for {@link parseMarkdown}. `frontmatter` enables YAML preamble
 * handling: when set, a `---`-fenced block at the very start of the document
 * becomes a single `frontmatter` node instead of an `hr` + paragraph. Off by
 * default so the ACP chat and other streaming consumers treat `---` as an `hr`.
 *
 * `extraHrefSchemes` opts specific consumers into additional explicit-link
 * schemes (`[label](doc:x)`) — the release-notes view passes its policy's
 * `doc:`/`command:` so those targets survive as link nodes instead of degrading
 * to literal text. Empty by default: ACP chat, docs and previews keep treating
 * every unknown scheme as literal text.
 */
export interface ParseMarkdownOptions {
  readonly frontmatter?: boolean
  readonly extraHrefSchemes?: readonly string[]
  /**
   * LaTeX math (`$…$`, `$$…$$`, and ` ```math ` fences at render time).
   * Omitted = enabled; only an explicit `false` disables it. Opt-out keeps the
   * default `parseMarkdown(text)` call sites (ACP chat and docs) math-aware.
   */
  readonly math?: boolean
  /**
   * @internal Reference definitions collected by the wrapper's first pass. Nested
   * container parses share the same map so definitions inside blockquotes and
   * list items are visible document-wide.
   */
  readonly definitions?: Map<string, LinkReferenceDefinition>
  /** @internal Collect definitions only; block parsing still runs, inline is skipped. */
  readonly collectOnly?: boolean
}

/**
 * Parse a markdown string into an array of block-level nodes. Pure — no React,
 * no DOM. The AST is stable for a stable input; static consumers should call
 * `parseMarkdownCached` (markdownParseCache.ts) so remounts reuse it.
 *
 * `lineOffset` is internal: container blocks (blockquote / list items) re-parse
 * their dedented body with the body's 0-based start line in the ORIGINAL source
 * so every nested block keeps an ABSOLUTE source `line`. External callers leave
 * it at 0. This matters because the preview's scroll map interpolates between
 * `data-line` control points and assumes they grow monotonically with pixel
 * position — a nested block carrying a small relative line would be a backwards
 * control point and break the Outline's active-heading tracking.
 */
export function parseMarkdown(
  input: string,
  options?: ParseMarkdownOptions,
  lineOffset = 0,
): readonly MdNode[] {
  // Reference definitions are document-global: a first collect-only pass fills
  // the map, then the real pass resolves `[text][label]` against it. Documents
  // without definition syntax take the single-pass fast path.
  if (options?.definitions !== undefined || !hasLinkReferenceDefinitions(input)) {
    return parseMarkdownCore(input, options, lineOffset)
  }
  const definitions = new Map<string, LinkReferenceDefinition>()
  parseMarkdownCore(input, { ...(options ?? {}), definitions, collectOnly: true }, lineOffset)
  return parseMarkdownCore(input, { ...(options ?? {}), definitions }, lineOffset)
}

function parseMarkdownCore(
  input: string,
  options?: ParseMarkdownOptions,
  lineOffset = 0,
): readonly MdNode[] {
  const lines = input.replace(/\r\n?/g, '\n').split('\n')
  const out: MdNode[] = []
  let i = 0
  // Inline/container blocks inherit the extra link schemes, never `frontmatter`:
  // a `---` inside a nested block is an hr, not a second preamble.
  const childOptions = toChildOptions(options)
  const mathEnabled = options?.math !== false

  // YAML frontmatter: a `---` on the first line closed by a later `---`/`...`.
  // Emitted as one node the preview renders as a table; skipped otherwise.
  if (options?.frontmatter === true && /^---[ \t]*$/.test(lines[0] ?? '')) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j] ?? '')) {
        out.push({
          type: 'frontmatter',
          entries: parseFrontmatterEntries(lines.slice(1, j)),
          line: lineOffset,
        })
        i = j + 1
        break
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // Skip blank lines between blocks.
    if (line.trim() === '') {
      i++
      continue
    }

    // Source line of this block (0-based, = monaco lineNumber - 1). Consumed by
    // the markdown preview for scroll sync; ACP chat ignores it.
    const blockStart = i

    // Link reference definition — document-global, consumed and never emitted.
    // Only recognized at a block start (a definition cannot interrupt a paragraph).
    const definition = matchLinkReferenceDefinition(lines, i)
    if (definition !== null) {
      const definitions = options?.definitions
      if (definitions !== undefined && !definitions.has(definition.label)) {
        definitions.set(definition.label, definition.definition)
      }
      i = definition.end
      continue
    }

    // Fenced code block. The opening fence carries the marker (3+ backticks or
    // tildes); the block ends at the first line closing that same marker, or at
    // EOF for a partial stream.
    const fence = matchCodeFenceStart(line)
    if (fence) {
      i++
      const codeLines: string[] = []
      while (i < lines.length && !isCodeFenceEnd(lines[i] ?? '', fence.marker)) {
        codeLines.push(lines[i] ?? '')
        i++
      }
      // Consume the closing fence if present; an unterminated fence still
      // produces a code block ending at EOF (defensive against partial streams).
      if (i < lines.length) i++
      out.push({
        type: 'code_fence',
        lang: fence.lang,
        code: codeLines.join('\n'),
        line: blockStart + lineOffset,
      })
      continue
    }

    // Block math (`$$…$$`). Recognized only at the start of a line; the raw TeX
    // is preserved (no inline markdown inside) and handed to KaTeX by the
    // renderer. An unterminated block runs to EOF so a streaming message shows
    // its partial formula instead of falling back to text.
    const mathStart = mathEnabled ? matchMathBlockStart(line) : null
    if (mathStart) {
      i++
      const mathLine = blockStart + lineOffset
      if (mathStart.kind === 'single') {
        out.push({ type: 'math_block', tex: mathStart.tex, display: true, line: mathLine })
        continue
      }
      const parts: string[] = [mathStart.first]
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        const closeAt = matchMathBlockClose(cur)
        if (closeAt !== null) {
          parts.push(cur.slice(0, closeAt))
          i++
          break
        }
        parts.push(cur)
        i++
      }
      out.push({
        type: 'math_block',
        tex: parts.join('\n').trim(),
        display: true,
        line: mathLine,
      })
      continue
    }

    // Indented code block (CommonMark §4.4): four columns of indentation at a
    // block start. A 4-space line after paragraph text is lazy continuation, so
    // this branch is only reachable at a block boundary.
    if (indentColumnsOf(line) >= 4) {
      const codeLines: string[] = []
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (cur.trim() === '') {
          codeLines.push('')
          i++
          continue
        }
        if (indentColumnsOf(cur) < 4) break
        codeLines.push(stripIndentColumns(cur, 4))
        i++
      }
      while (codeLines.length > 0 && (codeLines[codeLines.length - 1] ?? '').trim() === '') {
        codeLines.pop()
      }
      out.push({
        type: 'code_fence',
        lang: '',
        code: codeLines.join('\n'),
        line: blockStart + lineOffset,
      })
      continue
    }

    // ATX heading: 1–6 leading hashes, then a space, then the text.
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6
      out.push({
        type: 'heading',
        level,
        children: parseInline(heading[2] ?? '', childOptions),
        line: blockStart + lineOffset,
      })
      i++
      continue
    }

    // Horizontal rule — three or more of the same char, optional spaces.
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push({ type: 'hr', line: blockStart + lineOffset })
      i++
      continue
    }

    // Blockquote — a container block: collect consecutive `> ` lines, strip the
    // marker, and parse the body recursively so `>` blank lines split paragraphs
    // and `> - ` opens a list (CommonMark §5.1). A following line without `>`
    // lazily continues the quote when it is paragraph content (CommonMark §5.2).
    if (/^ {0,3}>/.test(line)) {
      const buf: string[] = []
      let canLazyContinue = true
      while (i < lines.length) {
        const current = lines[i] ?? ''
        if (/^ {0,3}>/.test(current)) {
          const body = current.replace(/^ {0,3}>[ \t]?/, '')
          buf.push(body)
          i++
          canLazyContinue = canLazyContinueAfterQuoteLine(body, mathEnabled)
          continue
        }
        if (
          canLazyContinue &&
          current.trim() !== '' &&
          !isParagraphTerminator(current, lines[i + 1] ?? '', mathEnabled)
        ) {
          buf.push(current)
          i++
          continue
        }
        break
      }
      out.push({
        type: 'blockquote',
        children: parseMarkdownCore(buf.join('\n'), childOptions, lineOffset + blockStart),
        line: blockStart + lineOffset,
      })
      continue
    }

    // Lists — homogeneous run of `- ` / `* ` / `+ ` (unordered) or `<n>. `
    // (ordered) lines. A sibling item sits at the list's base indent; a plain
    // top-level line before any child is lazy continuation of the item's text;
    // lines indented past the marker are the item's child blocks (nested lists,
    // code fences, extra paragraphs …), dedented and parsed recursively. Blank
    // lines between same-kind items make a loose list.
    const ul = /^ {0,3}[-*+][ \t]+/.test(line)
    const ol = /^ {0,3}\d+[.)][ \t]+/.test(line)
    if (ul || ol) {
      const ordered = ol
      const markerRe = ordered ? /^(\d+[.)][ \t]+)/ : /^([-*+][ \t]+)/
      const startMatch = ordered ? /^ {0,3}(\d+)[.)]/.exec(line) : null
      const baseIndent = indentOf(line)
      const isSibling = (l: string): boolean =>
        indentOf(l) === baseIndent && markerRe.test(l.slice(baseIndent))
      const items: MdListItem[] = []
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (cur.trim() === '') {
          // Loose list: a blank between two same-kind siblings stays one list.
          let next = i + 1
          while (next < lines.length && (lines[next] ?? '').trim() === '') next++
          if (next < lines.length && isSibling(lines[next] ?? '')) {
            i = next
            continue
          }
          break
        }
        if (!isSibling(cur)) break
        const rest = cur.slice(baseIndent)
        const marker = markerRe.exec(rest)![1] ?? ''
        // Content column = marker prefix width; child blocks indent to here.
        const markerWidth = baseIndent + marker.length
        const itemLine = i
        const firstLine = rest.slice(marker.length)
        i++
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(firstLine)
        const itemLeadingText = taskMatch ? (taskMatch[2] ?? '') : firstLine
        // A multi-line `$$` opening on the item's own line belongs to the item's
        // block content, not its inline text: everything after it is TeX until
        // the closing `$$`. (A single-line `- $$x$$` stays inline display math.)
        const mathAsChild = mathEnabled && matchMathBlockStart(itemLeadingText)?.kind === 'multi'
        const continuationLines: string[] = []
        const childLines: string[] = mathAsChild ? [itemLeadingText] : []
        // Original source line (0-based, within this parse's input) of the first
        // child block; childLines[k] corresponds to source line childStart + k.
        let childStart = mathAsChild ? itemLine : -1
        let sawChild = mathAsChild
        while (i < lines.length) {
          const nextLine = lines[i] ?? ''
          if (nextLine.trim() === '') {
            // A blank belongs to this item only when more-indented child content
            // follows it; otherwise it ends the item (the outer loop decides
            // whether a sibling continues the list).
            let j = i + 1
            while (j < lines.length && (lines[j] ?? '').trim() === '') j++
            if (j < lines.length && indentOf(lines[j] ?? '') >= markerWidth) {
              if (childStart === -1) childStart = i
              for (; i < j; i++) childLines.push('')
              sawChild = true
              continue
            }
            break
          }
          if (indentOf(nextLine) >= markerWidth) {
            if (childStart === -1) childStart = i
            childLines.push(nextLine.slice(markerWidth))
            sawChild = true
            i++
            continue
          }
          // Dedented line: a sibling item or an outer block ends this item.
          if (isSibling(nextLine)) break
          if (isListItemStart(nextLine)) break
          if (isTopLevelBlockStart(nextLine, lines[i + 1] ?? '', mathEnabled)) break
          // Lazy continuation of the leading text — only before any child block.
          if (sawChild) break
          continuationLines.push(nextLine)
          i++
        }
        const children = childLines.some((l) => l.trim() !== '')
          ? parseMarkdownCore(childLines.join('\n'), childOptions, lineOffset + childStart)
          : undefined
        const leadingText = mathAsChild ? '' : itemLeadingText
        const itemText = [leadingText, ...continuationLines].join('\n')
        items.push({
          inline: [...parseInline(itemText, childOptions)],
          checked: taskMatch ? taskMatch[1] !== ' ' : null,
          ...(children !== undefined ? { children } : {}),
        })
      }
      out.push({
        type: 'list',
        ordered,
        ...(startMatch ? { start: Number(startMatch[1]) } : {}),
        items,
        line: blockStart + lineOffset,
      })
      continue
    }

    // GFM pipe table — a header row containing a `|`, immediately followed by
    // a delimiter row (`| --- | :-: |`). Data rows are the following lines that
    // still contain a `|`; a blank line (or a non-pipe line) ends the table.
    if (line.includes('|') && isTableDelimiterRow(lines[i + 1] ?? '')) {
      const align = parseTableDelimiter(lines[i + 1] ?? '')
      const cols = align.length
      const header = splitTableRow(line, cols, childOptions)
      i += 2
      const rows: MdInline[][][] = []
      while (i < lines.length) {
        const cur = lines[i] ?? ''
        if (cur.trim() === '' || !cur.includes('|')) break
        rows.push(splitTableRow(cur, cols, childOptions))
        i++
      }
      out.push({ type: 'table', align, header, rows, line: blockStart + lineOffset })
      continue
    }

    // Paragraph — accumulate non-blank, non-block-start lines. A following
    // setext underline turns the accumulated paragraph into a heading.
    const para: string[] = [line]
    i++
    let setextLevel: 1 | 2 | null = null
    while (i < lines.length) {
      const cur = lines[i] ?? ''
      if (cur.trim() === '') break
      const underline = matchSetextUnderline(cur)
      if (underline !== null) {
        setextLevel = underline
        i++
        break
      }
      if (isParagraphTerminator(cur, lines[i + 1] ?? '', mathEnabled)) break
      para.push(cur)
      i++
    }
    const paragraphText = para.join('\n')
    if (setextLevel !== null) {
      out.push({
        type: 'heading',
        level: setextLevel,
        // Up to three leading spaces are block indentation, not heading content.
        children: parseInline(paragraphText.replace(/^ {0,3}/gm, ''), childOptions),
        line: blockStart + lineOffset,
      })
    } else {
      out.push({
        type: 'paragraph',
        children: parseInline(paragraphText, childOptions),
        line: blockStart + lineOffset,
      })
    }
  }
  return out
}

function isListItemStart(line: string): boolean {
  return /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/.test(line)
}

const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/

/** Setext underline level (1 for `=`, 2 for `-`), or null. */
function matchSetextUnderline(line: string): 1 | 2 | null {
  if (line.includes('|')) return null
  const m = SETEXT_UNDERLINE_RE.exec(line)
  if (!m) return null
  return (m[1] ?? '').startsWith('=') ? 1 : 2
}

/**
 * True when {@link line} starts a block that interrupts a paragraph (and a
 * blockquote's lazily continued paragraph). Indented code is deliberately absent:
 * four spaces after paragraph text are lazy continuation, not a code block.
 */
function isParagraphTerminator(line: string, nextLine: string, mathEnabled: boolean): boolean {
  return (
    (mathEnabled && matchMathBlockStart(line) !== null) ||
    matchCodeFenceStart(line) !== undefined ||
    /^ {0,3}#{1,6}[ \t]+/.test(line) ||
    /^ {0,3}>/.test(line) ||
    /^ {0,3}[-*+][ \t]+/.test(line) ||
    /^ {0,3}\d+[.)][ \t]+/.test(line) ||
    /^ {0,3}(-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line) ||
    matchSetextUnderline(line) !== null ||
    (line.includes('|') && isTableDelimiterRow(nextLine))
  )
}

/**
 * Whether a bare (no `>`) line may lazily continue the quote body ending at
 * {@link line}. Code fences, math, headings, rules and setext underlines end the
 * paragraph; a list item's leading text may still be continued.
 */
function canLazyContinueAfterQuoteLine(line: string, mathEnabled: boolean): boolean {
  if (line.trim() === '') return false
  if (indentColumnsOf(line) >= 4) return false
  if (matchCodeFenceStart(line) !== undefined) return false
  if (mathEnabled && matchMathBlockStart(line) !== null) return false
  if (/^ {0,3}#{1,6}[ \t]+/.test(line)) return false
  if (/^ {0,3}(-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line)) return false
  if (matchSetextUnderline(line) !== null) return false
  return true
}

/** Indentation width in columns, expanding tabs to the next 4-column stop. */
function indentColumnsOf(line: string): number {
  let col = 0
  for (const ch of line) {
    if (ch === ' ') {
      col++
    } else if (ch === '\t') {
      col += 4 - (col % 4)
    } else {
      break
    }
  }
  return col
}

/** Remove `columns` columns of leading indentation, expanding a straddling tab. */
function stripIndentColumns(line: string, columns: number): string {
  let col = 0
  let i = 0
  while (i < line.length && col < columns) {
    const ch = line[i]!
    if (ch === ' ') {
      col++
      i++
      continue
    }
    if (ch === '\t') {
      const next = col + (4 - (col % 4))
      i++
      if (next > columns) return ' '.repeat(next - columns) + line.slice(i)
      col = next
      continue
    }
    break
  }
  return line.slice(i)
}

/**
 * Cheap gate for the reference-definition pre-pass. It may false-positive inside
 * code (costing one extra block pass) but must not miss a definition inside a
 * blockquote or list item.
 */
const DEFINITION_GATE_RE = /(?:^|\r?\n)[ \t]*(?:>[ \t]?)*\[[^\]\r\n]{1,999}\]:/

export function hasLinkReferenceDefinitions(text: string): boolean {
  return DEFINITION_GATE_RE.test(text)
}

/** Normalize a reference label: decode escapes/entities, collapse whitespace, lower-case. */
export function normalizeReferenceLabel(label: string): string {
  return decodeMarkdownText(label).trim().replace(/\s+/g, ' ').toLowerCase()
}

interface LinkReferenceDefinitionMatch {
  readonly label: string
  readonly definition: LinkReferenceDefinition
  readonly end: number
}

const REFERENCE_DEFINITION_RE = /^ {0,3}\[((?:[^\\\[\]]|\\.){1,999})\]:[ \t]*(.*)$/

/**
 * Match a link reference definition at a block start:
 * `[label]: destination "title"` (destination required; title may share the line
 * or sit on the next indented line).
 */
function matchLinkReferenceDefinition(
  lines: readonly string[],
  index: number,
): LinkReferenceDefinitionMatch | null {
  const m = REFERENCE_DEFINITION_RE.exec(lines[index] ?? '')
  if (!m) return null
  const rawLabel = m[1] ?? ''
  if (rawLabel.trim() === '') return null
  const rest = (m[2] ?? '').trim()
  if (rest === '') return null

  let parsed = parseReferenceDestinationAndTitle(rest)
  let end = index + 1
  if (parsed === null || parsed.title === undefined) {
    const nextLine = lines[index + 1] ?? ''
    if (nextLine.trim() !== '' && /^[ \t]+/.test(nextLine)) {
      const withTitle = parseReferenceDestinationAndTitle(`${rest} ${nextLine.trim()}`)
      if (withTitle !== null && withTitle.title !== undefined) {
        parsed = withTitle
        end = index + 2
      }
    }
  }
  if (parsed === null) return null

  return {
    label: normalizeReferenceLabel(rawLabel),
    definition: {
      destination: parsed.destination,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    },
    end,
  }
}

interface ParsedDestinationAndTitle {
  readonly destination: string
  /** Consumed characters in the input text. */
  readonly end: number
  readonly title?: string
}

/** Parse `destination "title"` (reference-definition form; no surrounding parens). */
function parseReferenceDestinationAndTitle(text: string): ParsedDestinationAndTitle | null {
  let i = 0
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  if (i >= text.length) return null

  let rawDestination: string
  if (text[i] === '<') {
    let j = i + 1
    while (j < text.length && text[j] !== '>') {
      if (text[j] === '\\') j++
      j++
    }
    if (j >= text.length) return null
    rawDestination = text.slice(i + 1, j)
    i = j + 1
  } else {
    const start = i
    while (i < text.length && !/[ \t]/.test(text[i]!)) {
      if (text[i] === '\\') {
        i += 2
        continue
      }
      i++
    }
    rawDestination = text.slice(start, i)
    if (rawDestination === '') return null
  }

  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  let rawTitle: string | undefined
  if (i < text.length) {
    const open = text[i]!
    const close = open === '(' ? ')' : open === '"' || open === "'" ? open : ''
    if (close === '') return null
    let j = i + 1
    while (j < text.length && text[j] !== close) {
      if (text[j] === '\\') j++
      j++
    }
    if (j >= text.length) return null
    rawTitle = text.slice(i + 1, j)
    i = j + 1
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
    if (i !== text.length) return null
  }

  return {
    destination: decodeMarkdownText(rawDestination),
    end: i,
    ...(rawTitle !== undefined ? { title: decodeMarkdownText(rawTitle) } : {}),
  }
}

const FENCE_START_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/
const BACKTICK_FENCE_END_RE = /^ {0,3}(`{3,})[ \t]*$/
const TILDE_FENCE_END_RE = /^ {0,3}(~{3,})[ \t]*$/

/**
 * Opening fence of a code block (CommonMark §4.5): up to 3 leading spaces, 3+
 * backticks or tildes, then an optional info string whose first word is the
 * language. The whitespace before the info string is allowed — ` ``` json `
 * opens a json block just like ` ```json `. A backtick fence may not carry a
 * backtick in its info string, which keeps inline `` `code` `` runs out.
 */
function matchCodeFenceStart(line: string): { marker: string; lang: string } | undefined {
  const m = FENCE_START_RE.exec(line)
  if (!m) return undefined
  const marker = m[1] ?? ''
  const info = (m[2] ?? '').trim()
  if (marker.startsWith('`') && info.includes('`')) return undefined
  return { marker, lang: info.split(/\s+/)[0] ?? '' }
}

/** Closing fence: same character as `marker`, at least as long, nothing else on the line. */
function isCodeFenceEnd(line: string, marker: string): boolean {
  const m = (marker.startsWith('`') ? BACKTICK_FENCE_END_RE : TILDE_FENCE_END_RE).exec(line)
  return m !== null && (m[1] ?? '').length >= marker.length
}

/** How a line opening a block-level `$$` is consumed. */
type MathBlockStart =
  | { readonly kind: 'single'; readonly tex: string }
  | { readonly kind: 'multi'; readonly first: string }

/**
 * Opening `$$` of a block-level formula. A line start (0–3 spaces) plus `$$`
 * starts a block unless it is a longer dollar run or contains more than one
 * `$$` pair; those stay inline so a stray `$$$` cannot swallow the rest of a
 * streaming message. The closing `$$` may be on the same line (single) or a
 * later line (multi).
 */
function matchMathBlockStart(line: string): MathBlockStart | null {
  const m = /^ {0,3}\$\$/.exec(line)
  if (!m) return null
  const after = line.slice(m[0].length)
  // `$$$…` is not a math block. Treating it as one would consume everything
  // after it until a closing run that a partial stream may never produce.
  if (after.startsWith('$')) return null
  const pairs = dollarPairPositions(after)
  if (pairs.length > 1) return null
  if (pairs.length === 1) {
    const at = pairs[0]!
    if (after.slice(at + 2).trim() === '') {
      return { kind: 'single', tex: after.slice(0, at).trim() }
    }
  }
  return { kind: 'multi', first: after }
}

/** Positions of each `$$` pair in a line. Delimiters are not escape-aware here. */
function dollarPairPositions(text: string): number[] {
  const positions: number[] = []
  let at = text.indexOf('$$')
  while (at !== -1) {
    positions.push(at)
    at = text.indexOf('$$', at + 2)
  }
  return positions
}

/**
 * Index of the `$$` closing an open block math on {@link line}, or null.
 * Prefers a line-final pair (so the line before the close may carry TeX) and
 * falls back to an inline pair; text after the close is discarded, mirroring
 * markdown-it-katex.
 */
function matchMathBlockClose(line: string): number | null {
  const end = line.trimEnd()
  if (end.endsWith('$$')) return end.lastIndexOf('$$')
  const first = line.indexOf('$$')
  return first === -1 ? null : first
}

/** The block math a mask scan is currently inside, with the scope that ends it. */
type MathMaskState =
  | { readonly kind: 'top' }
  | { readonly kind: 'indented'; readonly indent: number }
  | { readonly kind: 'list'; readonly contentCol: number }

type MathLineVerdict = 'inside' | 'closed' | 'restart' | 'uncertain'

/**
 * A mask line can never be classified as math-only when the parser might have
 * left the math block before it. List-scoped math is the hard case: the block
 * ends when the item ends (a dedent or a blank not followed by indented
 * content), even without a closing `$$`. A dedented line is processed afresh by
 * the parser, so the scan can restart there; an indented opener, by contrast,
 * may belong to the root or to a list item, and a dedent cannot tell which —
 * keep every remaining line masked ("uncertain"), which only costs split
 * opportunities and can never produce a wrong render.
 */
function classifyMathLine(
  state: MathMaskState,
  line: string,
  lines: readonly string[],
  index: number,
): MathLineVerdict {
  if (state.kind === 'top') {
    return matchMathBlockClose(line) !== null ? 'closed' : 'inside'
  }
  const indent = indentOf(line)
  if (state.kind === 'indented') {
    if (matchMathBlockClose(line) !== null) {
      return indent >= state.indent ? 'closed' : 'uncertain'
    }
    return line.trim() !== '' && indent < state.indent ? 'uncertain' : 'inside'
  }
  if (line.trim() === '') {
    // Mirrors the parser's item loop: a blank stays in the item only when more
    // indented content follows it; otherwise the item (and its math) ends here.
    // EOF is *not* evidence that the item ended — a later chunk may still add
    // indented content — so keep trailing blanks masked.
    let next = index + 1
    while (next < lines.length && (lines[next] ?? '').trim() === '') next++
    if (next >= lines.length) return 'inside'
    return indentOf(lines[next] ?? '') >= state.contentCol ? 'inside' : 'restart'
  }
  if (indent < state.contentCol) return 'restart'
  return matchMathBlockClose(line) !== null ? 'closed' : 'inside'
}

/**
 * Line masks for the incremental parser's safe-split search. Math takes
 * priority over fences: a ``` inside `$$…$$` is TeX, and `$$` inside a fence is
 * code. Used by `lastSafeSplit` to keep blank lines inside either region from
 * becoming split points. Pass `math: false` when the caller parses with math
 * disabled, so `$$` lines are plain text there.
 */
export function mathBlockMask(
  lines: readonly string[],
  math = true,
): {
  readonly insideMath: readonly boolean[]
  readonly insideFence: readonly boolean[]
  readonly insideIndentedCode: readonly boolean[]
} {
  const insideMath: boolean[] = new Array(lines.length)
  const insideFence: boolean[] = new Array(lines.length)
  const insideIndentedCode: boolean[] = new Array(lines.length)
  let fenceMarker: string | undefined
  let mathState: MathMaskState | undefined
  let uncertain = false
  let indentedCode = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (uncertain) {
      insideMath[i] = true
      insideFence[i] = false
      insideIndentedCode[i] = false
      continue
    }
    if (indentedCode) {
      if (line.trim() === '' || indentColumnsOf(line) >= 4) {
        insideMath[i] = false
        insideFence[i] = false
        insideIndentedCode[i] = true
        continue
      }
      indentedCode = false
    }
    if (mathState !== undefined) {
      const verdict = classifyMathLine(mathState, line, lines, i)
      if (verdict === 'restart') {
        // The list item ended before this line; classify it as an ordinary line.
        mathState = undefined
      } else {
        insideMath[i] = true
        insideFence[i] = false
        insideIndentedCode[i] = false
        if (verdict === 'inside') continue
        mathState = undefined
        if (verdict === 'closed') continue
        uncertain = true
        continue
      }
    }
    insideMath[i] = false
    insideFence[i] = fenceMarker !== undefined
    insideIndentedCode[i] = false
    if (fenceMarker !== undefined) {
      if (isCodeFenceEnd(line, fenceMarker)) fenceMarker = undefined
      continue
    }
    const fence = matchCodeFenceStart(line)
    if (fence !== undefined) {
      fenceMarker = fence.marker
      continue
    }
    // A 4+ column line at block level is indented code; a blank line inside it
    // is not a safe split point. Conservative over-masking only costs splits.
    if (line.trim() !== '' && indentColumnsOf(line) >= 4) {
      indentedCode = true
      insideIndentedCode[i] = true
      continue
    }
    if (!math) continue
    const listStart = matchListMathBlockStart(line)
    if (listStart !== null) {
      if (listStart.start.kind === 'multi') {
        insideMath[i] = true
        mathState = { kind: 'list', contentCol: listStart.contentCol }
      }
      continue
    }
    const start = matchMathBlockStart(line)
    if (start?.kind === 'multi') {
      insideMath[i] = true
      const indent = indentOf(line)
      mathState = indent === 0 ? { kind: 'top' } : { kind: 'indented', indent }
    }
  }
  return { insideMath, insideFence, insideIndentedCode }
}

/**
 * A multi-line block opened on a list item's own line (`- $$`). The item line
 * itself carries the list marker, so {@link matchMathBlockStart} cannot see it,
 * yet the parser moves the rest of that line into the item's child block — the
 * mask has to follow suit or a blank line inside the formula would look like a
 * safe split point. `contentCol` is the parser's `markerWidth`, the indentation
 * a line needs to stay inside the item.
 */
function matchListMathBlockStart(
  line: string,
): { readonly start: MathBlockStart; readonly contentCol: number } | null {
  const baseIndent = indentOf(line)
  const rest = line.slice(baseIndent)
  const marker = /^(?:[-*+]|\d+[.)])[ \t]+/.exec(rest)
  if (!marker) return null
  const content = rest.slice(marker[0].length).replace(/^\[[ xX]\]\s+/, '')
  const start = matchMathBlockStart(content)
  return start === null ? null : { start, contentCol: baseIndent + marker[0].length }
}

/**
 * Parse frontmatter body lines into `[key, value]` pairs for the preview table.
 * Deliberately minimal (no YAML dependency): only top-level `key: value` lines
 * are split; nested/indented lines and block scalars are appended to the current
 * key's value verbatim so nothing is lost. Comment lines (`#`) are skipped.
 */
function parseFrontmatterEntries(lines: readonly string[]): (readonly [string, string])[] {
  const entries: [string, string][] = []
  for (const raw of lines) {
    if (raw.trim() === '' || /^\s*#/.test(raw)) continue
    const topLevel = /^([^\s:#][^:]*?):(?:\s+(.*))?$/.exec(raw)
    if (topLevel && !/^\s/.test(raw)) {
      entries.push([topLevel[1] ?? '', (topLevel[2] ?? '').trim()])
      continue
    }
    // Continuation of the previous key (nested map / list item / block scalar).
    const last = entries[entries.length - 1]
    if (last) last[1] = last[1] === '' ? raw.trim() : `${last[1]}\n${raw.trim()}`
  }
  return entries
}

/** Number of leading space characters (tabs count as one; agents emit spaces). */
function indentOf(line: string): number {
  let n = 0
  while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n++
  return n
}

function isTopLevelBlockStart(line: string, nextLine: string, mathEnabled: boolean): boolean {
  return isParagraphTerminator(line, nextLine, mathEnabled)
}

/**
 * Inline parser. Scans left-to-right, building a flat list of {@link MdInline}
 * nodes. We accept only http/https/file URLs for autolinks and bare URLs to
 * keep the renderer's attack surface small.
 */
export function parseInline(text: string, options?: ParseMarkdownOptions): readonly MdInline[] {
  if (options?.collectOnly === true) return []
  const out: MdInline[] = []
  const mathEnabled = options?.math !== false
  let buf = ''
  const flush = (): void => {
    if (buf.length > 0) {
      out.push({ type: 'text', text: buf })
      buf = ''
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]!

    // Hard break: a backslash at the end of a line. Checked before the escape
    // branch because `\` + `\n` is not an escapable punctuation sequence.
    if (ch === '\\' && text[i + 1] === '\n') {
      flush()
      out.push({ type: 'hardbreak' })
      i += 2
      continue
    }

    // Escapes: `\X` emits X verbatim when X is ASCII punctuation (CommonMark).
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_PUNCTUATION.test(text[i + 1]!)) {
      buf += text[i + 1]
      i += 2
      continue
    }

    // Line break — two or more trailing spaces make a hard break, otherwise a
    // soft break. Trailing spaces are consumed by the hard-break marker.
    if (ch === '\n') {
      if (/ {2,}$/.test(buf)) {
        buf = buf.replace(/ +$/, '')
        flush()
        out.push({ type: 'hardbreak' })
      } else {
        flush()
        out.push({ type: 'softbreak' })
      }
      i++
      continue
    }

    // HTML entity — decoded into the text buffer. Code spans and math are handled
    // by their own branches before this one, so their content stays verbatim.
    if (ch === '&') {
      const entity = matchEntityAt(text, i)
      if (entity) {
        buf += entity.text
        i = entity.end
        continue
      }
    }

    // Inline math. Checked before code spans/emphasis because once `$` opens a
    // formula the content is TeX, not markdown. `$$` is display mode.
    if (mathEnabled && ch === '$') {
      if (text[i + 1] === '$') {
        const displayMath = matchInlineDisplayMath(text, i)
        if (displayMath) {
          flush()
          out.push({ type: 'math_inline', tex: displayMath.tex, display: true })
          i = displayMath.end
          continue
        }
        buf += '$$'
        i += 2
        continue
      }
      const inlineMath = matchInlineMath(text, i)
      if (inlineMath) {
        flush()
        out.push({ type: 'math_inline', tex: inlineMath.tex, display: false })
        i = inlineMath.end
        continue
      }
      buf += '$'
      i++
      continue
    }

    // Inline code: `...`, or `` `...` `` when the content itself contains
    // single backticks. Closing delimiter must use the same backtick-run length.
    if (ch === '`') {
      const tickCount = countBacktickRun(text, i)
      const close = findClosingBacktickRun(text, i + tickCount, tickCount)
      if (close !== -1) {
        flush()
        out.push({
          type: 'code',
          text: normalizeCodeSpanText(text.slice(i + tickCount, close)),
        })
        i = close + tickCount
        continue
      }
      buf += text.slice(i, i + tickCount)
      i += tickCount
      continue
    }

    // Strikethrough: GFM allows one or two tildes. A run of three or more stays
    // literal; a single `~` may not open mid-word or a home-path prefix (`~/`).
    if (ch === '~') {
      const runLength = countRun(text, i, '~')
      if (
        (runLength === 1 || runLength === 2) &&
        (runLength === 2 || canOpenSingleTilde(text, i))
      ) {
        const close = findStrikeClose(text, i + runLength, runLength)
        if (close !== -1) {
          flush()
          out.push({
            type: 'strike',
            children: parseInline(text.slice(i + runLength, close), options),
          })
          i = close + runLength
          continue
        }
      }
    }

    // Image: ![alt](url "title") or ![alt][ref]. Checked before link since `!`
    // precedes `[`; the label becomes the image's alt text.
    if (ch === '!' && text[i + 1] === '[') {
      const labelEnd = findMatching(text, i + 1, '[', ']')
      if (labelEnd !== -1 && text[labelEnd + 1] === '(') {
        const parsed = parseDestinationAndTitle(text, labelEnd + 1)
        if (parsed !== null && isImageSrc(parsed.href)) {
          flush()
          out.push({
            type: 'image',
            src: parsed.href,
            alt: decodeMarkdownText(text.slice(i + 2, labelEnd)),
            ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          })
          i = parsed.end
          continue
        }
      }
      if (labelEnd !== -1) {
        const ref = matchReferenceLinkAt(text, i, labelEnd, options, true)
        if (ref !== null) {
          flush()
          out.push(ref.node)
          i = ref.end
          continue
        }
      }
    }

    // Strong (** or __). Look for a matching pair of identical delimiters that
    // isn't part of a triple (`***` is bold+italic, handled by the recursion).
    // `_` does not open mid-word (GFM intraword rule), so `foo__bar__` stays literal.
    if (
      (ch === '*' || ch === '_') &&
      text[i + 1] === ch &&
      !(ch === '_' && isWordChar(text[i - 1]))
    ) {
      const end = findBoldClose(text, i + 2, ch)
      if (end !== -1 && end > i + 2) {
        flush()
        out.push({ type: 'bold', children: parseInline(text.slice(i + 2, end), options) })
        i = end + 2
        continue
      }
    }

    // Emphasis (* or _). Find the next *single* delimiter — skip over `**`
    // sequences so `*a **b** c*` parses to italic(a, bold(b), c) rather than
    // grabbing the inner `**` as the closing delimiter. `_` does not open
    // mid-word (GFM intraword rule), so `foo_bar_1` keeps its underscores.
    if ((ch === '*' || ch === '_') && !(ch === '_' && isWordChar(text[i - 1]))) {
      const end = findItalicClose(text, i + 1, ch)
      if (end !== -1 && end > i + 1) {
        flush()
        out.push({ type: 'italic', children: parseInline(text.slice(i + 1, end), options) })
        i = end + 1
        continue
      }
    }

    // Link: [label](url "title") — [label] must be non-empty and the parens
    // balanced. An image embedded as a plain link — e.g. `[@image](data:image/..)`,
    // how agents without an ACP image block carry a picture — renders as a real
    // image (the label becomes its alt text). Anything the href predicate rejects
    // stays literal text: the scan falls through to the bare-URL / bare-path
    // probes one character later.
    const link = matchMarkdownLinkAt(text, i, options)
    if (link) {
      flush()
      out.push(
        link.image
          ? {
              type: 'image',
              src: link.href,
              alt: decodeMarkdownText(link.label),
              ...(link.title !== undefined ? { title: link.title } : {}),
            }
          : {
              type: 'link',
              href: link.href,
              ...(link.title !== undefined ? { title: link.title } : {}),
              children: parseInline(link.label, options),
            },
      )
      i = link.end
      continue
    }

    // Reference-style link: [text][label], [text][], [label] and the image forms.
    // Explicit `[x](…)` never degrades into a shortcut when its destination is
    // rejected — the construct stays literal instead of silently losing its target.
    if (ch === '[') {
      const labelEnd = findMatching(text, i, '[', ']')
      if (labelEnd !== -1) {
        const ref = matchReferenceLinkAt(text, i, labelEnd, options, false)
        if (ref !== null) {
          flush()
          out.push(ref.node)
          i = ref.end
          continue
        }
      }
    }

    // Autolink: <url> where url is http(s)/file/mailto; angle-wrapped emails and
    // file paths are also accepted so Windows install paths with spaces stay intact.
    if (ch === '<') {
      // Empty HTML anchor: `<a id="x"></a>` / `<a name="x"></a>` — the only raw-HTML
      // shape we recognize; everything else stays literal text (or an autolink below).
      const anchor = EMPTY_ANCHOR_RE.exec(text.slice(i))
      if (anchor) {
        flush()
        out.push({ type: 'anchor', id: anchor[1]! })
        i += anchor[0].length
        continue
      }
      const close = text.indexOf('>', i + 1)
      if (close !== -1) {
        const candidate = decodeMarkdownText(text.slice(i + 1, close).trim())
        if (isEmailAddress(candidate)) {
          flush()
          out.push({
            type: 'link',
            href: `mailto:${candidate}`,
            children: [{ type: 'text', text: candidate }],
          })
          i = close + 1
          continue
        }
        // '/'-initial candidates are XML closing tags (`</summary>`), not
        // angle-wrapped paths — keep the angle brackets visible.
        if (
          isSafeLinkHref(candidate) ||
          (!candidate.startsWith('/') && looksLikeFilePath(candidate))
        ) {
          flush()
          out.push({
            type: 'link',
            href: candidate,
            children: [{ type: 'text', text: candidate }],
          })
          i = close + 1
          continue
        }
      }
    }

    // Bare URL autolink.
    const url = matchBareUrl(text, i)
    if (url) {
      flush()
      out.push({ type: 'link', href: url, children: [{ type: 'text', text: url }] })
      i += url.length
      continue
    }

    // Bare email autolink (GFM autolink literal).
    const email = matchBareEmailAt(text, i)
    if (email) {
      flush()
      out.push({
        type: 'link',
        href: `mailto:${email}`,
        children: [{ type: 'text', text: email }],
      })
      i += email.length
      continue
    }

    // Bare `www.` autolink (GFM autolink literal) — http is the implied scheme.
    const www = matchBareWwwAt(text, i)
    if (www) {
      flush()
      out.push({
        type: 'link',
        href: `http://${www}`,
        children: [{ type: 'text', text: www }],
      })
      i += www.length
      continue
    }

    // Bare file path: `src/foo/bar.ts:10:5`. Requires a dir separator (see
    // filePathLink) so plain words aren't mistaken for links.
    const fp = matchFilePathAt(text, i)
    if (fp) {
      flush()
      out.push({
        type: 'filepath',
        path: fp.path,
        ...(fp.line !== undefined ? { line: fp.line } : {}),
        ...(fp.col !== undefined ? { col: fp.col } : {}),
        ...(fp.endLine !== undefined ? { endLine: fp.endLine } : {}),
      })
      i += fp.full.length
      continue
    }

    buf += ch
    i++
  }
  flush()
  return out
}

// ---------------------------------------------------------------------------
// Inline helpers
// ---------------------------------------------------------------------------

/** Every ASCII punctuation character CommonMark allows to be backslash-escaped. */
const ESCAPABLE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

function countRun(text: string, start: number, char: string): number {
  let n = 0
  while (text[start + n] === char) n++
  return n
}

/** A single `~` may not open mid-word or a home-path prefix (`~/`, `~.`, `~\`). */
function canOpenSingleTilde(text: string, index: number): boolean {
  const prev = index > 0 ? text[index - 1] : undefined
  const next = index + 1 < text.length ? text[index + 1] : undefined
  if (prev === '~' || next === '~') return false
  if (next === '/' || next === '.' || next === '\\') return false
  return prev === undefined || !/[A-Za-z0-9_]/.test(prev)
}

function findStrikeClose(text: string, start: number, runLength: number): number {
  let j = start
  while (j < text.length) {
    if (text[j] === '\\') {
      j += 2
      continue
    }
    if (text[j] !== '~') {
      j++
      continue
    }
    const run = countRun(text, j, '~')
    if (run === runLength && j > start) return j
    j += run
  }
  return -1
}

interface InlineDestinationAndTitle {
  readonly href: string
  /** Index just past the closing `)`. */
  readonly end: number
  readonly title?: string
}

/**
 * Parse the body of an inline link starting at {@link openParen}:
 * `(destination "title")`. The destination may be angle-wrapped (spaces and
 * parens allowed) or bare (balanced parens, backslash escapes).
 */
function parseDestinationAndTitle(
  text: string,
  openParen: number,
): InlineDestinationAndTitle | null {
  let i = openParen + 1
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++

  let rawHref: string
  if (text[i] === '<') {
    let j = i + 1
    while (j < text.length && text[j] !== '>' && text[j] !== '\n') {
      if (text[j] === '\\') j++
      j++
    }
    if (j >= text.length || text[j] !== '>') return null
    rawHref = text.slice(i + 1, j)
    i = j + 1
  } else {
    const start = i
    let depth = 0
    while (i < text.length) {
      const c = text[i]!
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '\n') return null
      if (c === ' ' || c === '\t') break
      if (c === '(') {
        depth++
        i++
        continue
      }
      if (c === ')') {
        if (depth === 0) break
        depth--
        i++
        continue
      }
      i++
    }
    if (depth !== 0) return null
    rawHref = text.slice(start, i)
  }

  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  let rawTitle: string | undefined
  if (i < text.length && text[i] !== ')') {
    const open = text[i]!
    const close = open === '(' ? ')' : open === '"' || open === "'" ? open : ''
    if (close === '') return null
    let j = i + 1
    while (j < text.length && text[j] !== close) {
      if (text[j] === '\\') j++
      j++
    }
    if (j >= text.length) return null
    rawTitle = text.slice(i + 1, j)
    i = j + 1
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
  }

  if (text[i] !== ')') return null
  return {
    href: decodeMarkdownText(rawHref),
    end: i + 1,
    ...(rawTitle !== undefined ? { title: decodeMarkdownText(rawTitle) } : {}),
  }
}

interface ReferenceLinkNode {
  readonly node: MdInline
  readonly end: number
}

/**
 * Match a reference-style link/image whose label ends at {@link labelEnd}:
 * `[text][label]`, `[text][]` (collapsed) and `[label]` (shortcut). Explicit
 * `[x](…)` returns null so a rejected destination never degrades into a shortcut.
 */
function matchReferenceLinkAt(
  text: string,
  start: number,
  labelEnd: number,
  options: ParseMarkdownOptions | undefined,
  image: boolean,
): ReferenceLinkNode | null {
  const definitions = options?.definitions
  if (definitions === undefined || definitions.size === 0) return null
  if (text[labelEnd + 1] === '(') return null
  const label = text.slice(start + (image ? 2 : 1), labelEnd)
  if (label.trim() === '') return null

  let refLabel = label
  let end = labelEnd + 1
  if (text[labelEnd + 1] === '[') {
    const refEnd = findMatching(text, labelEnd + 1, '[', ']')
    if (refEnd === -1) return null
    const inner = text.slice(labelEnd + 2, refEnd)
    if (inner.trim() !== '') refLabel = inner
    end = refEnd + 1
  }

  const definition = definitions.get(normalizeReferenceLabel(refLabel))
  if (definition === undefined) return null
  const href = definition.destination
  const title = definition.title

  if (image) {
    if (!isImageSrc(href)) return null
    return {
      node: {
        type: 'image',
        src: href,
        alt: decodeMarkdownText(label),
        ...(title !== undefined ? { title } : {}),
      },
      end,
    }
  }
  if (!isAcceptedLinkHref(href, options)) return null
  return {
    node: {
      type: 'link',
      href,
      ...(title !== undefined ? { title } : {}),
      children: parseInline(label, options),
    },
    end,
  }
}

function isAcceptedLinkHref(href: string, options?: ParseMarkdownOptions): boolean {
  return (
    isSafeLinkHref(href) ||
    looksLikeFilePath(href) ||
    isAnchorHref(href) ||
    hasExtraHrefScheme(href, options) ||
    // A `path#fragment` href: the path portion is what decides (pitfall 11 in
    // the markdown subsystem map: the fragment is split off by the opener).
    (href.includes('#') &&
      !href.startsWith('#') &&
      looksLikeFilePath(href.slice(0, href.indexOf('#'))))
  )
}

const EMAIL_ADDRESS_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

function isEmailAddress(value: string): boolean {
  return EMAIL_ADDRESS_RE.test(value)
}

const BARE_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+/

function matchBareEmailAt(text: string, index: number): string | null {
  if (index > 0 && /[A-Za-z0-9._%+-]/.test(text[index - 1]!)) return null
  const m = BARE_EMAIL_RE.exec(text.slice(index))
  return m?.[0] ?? null
}

const BARE_WWW_RE =
  /^www\.[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}(?::\d+)?(?:[/?#][^\s<>()\u007f-￿]*[^\s<>().,;:!?\u007f-￿])?/i

function matchBareWwwAt(text: string, index: number): string | null {
  if (index > 0 && /[A-Za-z0-9_@/.-]/.test(text[index - 1]!)) return null
  const m = BARE_WWW_RE.exec(text.slice(index))
  return m?.[0] ?? null
}

// ---------------------------------------------------------------------------
// Inline math
// ---------------------------------------------------------------------------

// ASCII letters/digits/underscore only: CJK next to `$` must still open/close a
// formula, matching @vscode/markdown-it-katex's word boundary.
const MATH_WORD_CHAR_RE = /[A-Za-z0-9_]/

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

function canOpenInlineMath(text: string, index: number): boolean {
  const prev = index > 0 ? text[index - 1] : undefined
  if (prev === '$' || prev === '\\') return false
  return prev === undefined || /\s/.test(prev) || !MATH_WORD_CHAR_RE.test(prev)
}

function canCloseInlineMath(text: string, index: number): boolean {
  const next = index + 1 < text.length ? text[index + 1] : undefined
  if (next === '$') return false
  return next === undefined || /\s/.test(next) || !MATH_WORD_CHAR_RE.test(next)
}

/**
 * `$…$` at {@link index}. Mirrors markdown-it-katex: only the first unescaped
 * `$` is considered as the closer, so `$a$b$c$` stays literal instead of
 * stretching to the last dollar.
 */
function matchInlineMath(
  text: string,
  index: number,
): { readonly tex: string; readonly end: number } | null {
  if (!canOpenInlineMath(text, index)) return null
  for (let j = index + 1; j < text.length; j++) {
    if (text[j] !== '$' || isEscapedAt(text, j)) continue
    if (!canCloseInlineMath(text, j)) return null
    return { tex: text.slice(index + 1, j), end: j + 1 }
  }
  return null
}

/** Mid-paragraph `$$…$$` (KaTeX display mode). */
function matchInlineDisplayMath(
  text: string,
  index: number,
): { readonly tex: string; readonly end: number } | null {
  const prev = index > 0 ? text[index - 1] : undefined
  if (prev === '$' || prev === '\\') return null
  // A third `$` is a longer run, not a display opener.
  if (text[index + 2] === '$') return null
  let j = index + 2
  while (j < text.length - 1) {
    if (text[j] !== '$' || text[j + 1] !== '$') {
      j++
      continue
    }
    if (isEscapedAt(text, j)) {
      j += 2
      continue
    }
    const prevClose = text[j - 1]
    // The plugin considers only the first unescaped `$$` candidate; when its
    // boundaries are invalid the whole run stays literal (`$$a$$$ b$$` is text,
    // not the formula `a$$$ b`).
    if (prevClose === '$' || prevClose === '\\') return null
    if (text[j + 2] === '$') return null
    return { tex: text.slice(index + 2, j), end: j + 2 }
  }
  return null
}

/** An explicit markdown link `[label](href "title")` matched at some index. */
export interface MarkdownLinkMatch {
  /** Link text, verbatim (callers parse it for inline formatting or render it as-is). */
  readonly label: string
  readonly href: string
  /** Optional link title (`"…"`, `'…'` or `(…)`). */
  readonly title?: string
  /** Index just past the closing `)` — the cursor position after the link. */
  readonly end: number
  /** `href` is an inline base64 image data URL; the caller decides image vs text. */
  readonly image: boolean
}

/**
 * Match an explicit markdown link `[label](href)` anchored at index {@link i}.
 * Shared by the inline parser and the plain-text scanner (user prompts render
 * verbatim, but links must stay clickable), so both agree on what a link is.
 *
 * Callers decide what to do with the match: `parseInline` turns `image` hrefs
 * into pictures, while the plain scanner keeps those — and same-document
 * anchors (`#x`), which have no target there — literal. Anything the href
 * predicate rejects returns null, leaving the text to the character-by-character
 * scan (`[x](javascript:alert(1))` stays literal). `options.extraHrefSchemes`
 * widens the predicate for explicit links only (see {@link ParseMarkdownOptions}).
 */
export function matchMarkdownLinkAt(
  text: string,
  i: number,
  options?: ParseMarkdownOptions,
): MarkdownLinkMatch | null {
  if (text[i] !== '[') return null
  const labelEnd = findMatching(text, i, '[', ']')
  if (labelEnd === -1 || text[labelEnd + 1] !== '(') return null
  const label = text.slice(i + 1, labelEnd)
  // An empty label would render as a zero-width anchor, hiding the text it
  // swallowed — `[](file:///x)` stays literal.
  if (label.trim().length === 0) return null
  const parsed = parseDestinationAndTitle(text, labelEnd + 1)
  if (parsed === null) return null
  const href = parsed.href
  const isImage = isImageDataUrl(href)
  const accepted = isImage || isAcceptedLinkHref(href, options)
  return accepted
    ? {
        label,
        href,
        end: parsed.end,
        image: isImage,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      }
    : null
}

/**
 * True when the href uses one of the consumer-opted-in schemes. Only an explicit
 * `[label](scheme:target)` can reach this: bare-URL and autolink scanning stay
 * restricted to http(s)/file, so opting in never makes arbitrary text clickable.
 */
function hasExtraHrefScheme(href: string, options: ParseMarkdownOptions | undefined): boolean {
  const schemes = options?.extraHrefSchemes
  if (schemes === undefined || schemes.length === 0) return false
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase()
  return scheme !== undefined && schemes.includes(scheme)
}

/**
 * Find the index of the matching closing delimiter for an opening one at
 * {@link start}, accounting for nested same-kind pairs. Returns -1 if the
 * input runs out before finding a balanced match.
 */
function findMatching(text: string, start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function countBacktickRun(text: string, start: number): number {
  let count = 0
  while (text[start + count] === '`') count++
  return count
}

function findClosingBacktickRun(text: string, start: number, tickCount: number): number {
  let i = start
  while (i < text.length) {
    if (text[i] !== '`') {
      i++
      continue
    }
    const runLength = countBacktickRun(text, i)
    if (runLength === tickCount) return i
    i += runLength
  }
  return -1
}

function normalizeCodeSpanText(text: string): string {
  const normalized = text.replace(/\r\n?|\n/g, ' ')
  if (normalized.startsWith(' ') && normalized.endsWith(' ') && /[^ ]/.test(normalized)) {
    return normalized.slice(1, -1)
  }
  return normalized
}

/**
 * Scan forward for the closing `**` (or `__`) bold delimiter, skipping
 * escaped chars. Returns the index of the first `delim` char of the closing
 * pair, or -1 if none found. For `_`, the closing pair must not be followed by
 * a word char (GFM intraword rule).
 */
function findBoldClose(text: string, start: number, delim: string): number {
  let j = start
  while (j < text.length - 1) {
    const cj = text[j]
    if (cj === '\\') {
      j += 2
      continue
    }
    if (cj === delim && text[j + 1] === delim) {
      if (delim === '_' && isWordChar(text[j + 2])) {
        j += 2
        continue
      }
      return j
    }
    j++
  }
  return -1
}

/**
 * Scan forward for the closing single-char italic delimiter. Skip over `**`
 * sequences so they bind to the bold parser instead of getting swallowed as
 * the italic boundary. For `_`, the closing delimiter must not be followed by
 * a word char (GFM intraword rule).
 */
function findItalicClose(text: string, start: number, delim: string): number {
  let j = start
  while (j < text.length) {
    const cj = text[j]
    if (cj === '\\') {
      j += 2
      continue
    }
    if (cj === delim) {
      if (text[j + 1] === delim) {
        j += 2
        continue
      }
      if (delim === '_' && isWordChar(text[j + 1])) {
        j++
        continue
      }
      return j
    }
    j++
  }
  return -1
}

/** A word char for GFM intraword emphasis: ASCII letters, digits, underscore. */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch)
}

/** Allow only http(s) and file URLs. */
export function isSafeHref(href: string): boolean {
  return /^(?:https?:|file:)/i.test(href)
}

/** Link-target safety: http(s)/file plus `mailto:` (never valid for images). */
export function isSafeLinkHref(href: string): boolean {
  return isSafeHref(href) || /^mailto:/i.test(href)
}

/**
 * True for an inline base64 image data URL (`data:image/png;base64,...`). Only
 * `image/*` is allowed — never arbitrary `data:` (which could carry scripts).
 * Agents that lack an ACP image content block sometimes embed a picture as a
 * markdown link/image with such a URL; we render those as real images instead of
 * leaking a multi-KB string into the text.
 */
export function isImageDataUrl(href: string): boolean {
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(href)
}

/**
 * True for an image `src` we are willing to render. Allows http(s), file:,
 * `data:image` and plain local paths (relative or absolute) — the latter are
 * resolved to a loadable `universe-app://` URL at render time
 * ({@link asPreviewResourceUri}). Rejects other schemes (`javascript:`,
 * `vbscript:`, non-image `data:`) so untrusted markdown can't smuggle a script.
 */
export function isImageSrc(src: string): boolean {
  if (isSafeHref(src) || isImageDataUrl(src)) return true
  if (src.startsWith('data:')) return false
  // A URI with some other scheme (e.g. `javascript:`) — refuse. A Windows drive
  // path like `C:\a.png` is not a scheme (single-letter + backslash), so exclude
  // that shape from the scheme test.
  if (/^[a-z][a-z0-9.+-]*:/i.test(src) && !/^[a-z]:[\\/]/i.test(src)) return false
  return src.length > 0
}

/** True for a same-document anchor link like `#section` (fragment only). */
export function isAnchorHref(href: string): boolean {
  return href.length > 1 && href.startsWith('#')
}

/** Flatten inline nodes to their visible text (e.g. for a heading's slug or name). */
export function inlineToText(nodes: readonly MdInline[]): string {
  let out = ''
  for (const n of nodes) {
    switch (n.type) {
      case 'text':
      case 'code':
        out += n.text
        break
      case 'math_inline':
        out += n.tex
        break
      case 'bold':
      case 'italic':
      case 'strike':
      case 'link':
        out += inlineToText(n.children)
        break
      case 'filepath':
        out += n.path
        break
      case 'anchor':
        break // zero-width: contributes nothing to the visible text of its line
      case 'hardbreak':
        break // hard and soft breaks are whitespace: no visible text
    }
  }
  return out
}

/**
 * Slugify heading text into a GitHub-style fragment id: lowercased, spaces to
 * hyphens, punctuation stripped, non-ASCII (incl. CJK) kept verbatim. This must
 * match how `#anchor` links are written, so `## 子结构：ITalkItem` becomes
 * `子结构italkitem` — the same slug an author would target with `(#子结构italkitem)`.
 */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}-]/gu, '')
}

// ---------------------------------------------------------------------------
// GFM tables
// ---------------------------------------------------------------------------

const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

/** True when a line is a GFM table delimiter row (`| --- | :-: | ---: |`). */
function isTableDelimiterRow(line: string): boolean {
  return line.includes('-') && TABLE_DELIMITER_RE.test(line)
}

/** Parse a delimiter row into per-column alignments. */
function parseTableDelimiter(line: string): (TableAlign | null)[] {
  return splitPipes(line).map((cell) => {
    const c = cell.trim()
    const left = c.startsWith(':')
    const right = c.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    if (left) return 'left'
    return null
  })
}

/**
 * Split a table row into exactly {@link cols} cells of parsed inline content.
 * Extra cells are dropped and missing cells padded with empty content, matching
 * GFM's column-count normalization against the header.
 */
function splitTableRow(line: string, cols: number, options?: ParseMarkdownOptions): MdInline[][] {
  const cells = splitPipes(line).map((cell) => [...parseInline(cell.trim(), options)])
  while (cells.length < cols) cells.push([])
  cells.length = cols
  return cells
}

/**
 * Split a pipe-delimited row into raw cell strings. Strips one optional leading
 * and trailing `|`, then splits on unescaped `|` (so `\|` stays a literal pipe).
 */
function splitPipes(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let buf = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === '\\' && i + 1 < s.length) {
      buf += s[i + 1] === '|' ? '|' : ch + s[i + 1]
      i++
      continue
    }
    if (ch === '|') {
      cells.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  cells.push(buf)
  return cells
}

/**
 * An empty HTML anchor tag: `<a id="x"></a>` or `<a name="x"></a>`.
 * Whitelisted shape only — a single id/name attribute, no href, no content.
 * Double quotes required; the id value may not contain `"` or `<`.
 * Anything richer stays literal text (the renderer emits no raw HTML).
 */
const EMPTY_ANCHOR_RE = /^<a\s+(?:id|name)\s*=\s*"([^"<]+)"\s*><\/a\s*>/i

// Bare-URL characters are printable ASCII, excluding whitespace and the
// bracket delimiters <>() — every non-ASCII char (full-width punctuation like
// （）， CJK prose, emoji) terminates the URL. Chinese prose commonly follows a
// URL with no intervening space (`http://x.com（备注` / `…下载`), so letting any
// non-ASCII through would swallow the trailing prose into the link. The final
// char additionally rejects trailing punctuation and closing delimiters
// (`. , ; : ! ? " ' ` ] }`), so a URL wrapped in quotes/brackets or pasted from
// a JSON tail (`.../runs/123"}`) does not absorb them; those chars stay allowed
// *inside* the URL because only the final-char class excludes them. `file://` is
// included because agents and users write host file URIs bare
// (`file:///E:/x/a.md`): consuming the whole URI up front also keeps its drive
// tail from being picked up as a `/x/a.md`-style path right after.
const BARE_URL_RE =
  /^((?:https?|file):\/\/[^\s<>()\u007f-\uffff]*[^\s<>().,;:!?"'`\]}\u007f-\uffff])/i

// Also exported for plaintext linkification (user-prompt rendering in
// MessageContent variant="plain"), so both renderers agree on bare links.
export function matchBareUrl(text: string, i: number): string | null {
  // Avoid matching mid-word like `foohttp://...`
  if (i > 0 && /[A-Za-z0-9_/.~%-]/.test(text[i - 1] ?? '')) return null
  const slice = text.slice(i)
  const m = BARE_URL_RE.exec(slice)
  if (!m) return null
  let url = m[1] ?? ''
  // A trailing `]` normally belongs to the surrounding prose, but it also closes
  // a bracketed IPv6 host. Restore only that exact shape.
  if (text[i + url.length] === ']' && /^[a-z][a-z0-9+.-]*:\/\/\[[0-9a-f:.]+\]$/i.test(`${url}]`)) {
    url += ']'
  }
  return url
}
