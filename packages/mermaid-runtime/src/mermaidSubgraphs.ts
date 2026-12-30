/*---------------------------------------------------------------------------------------------
 *  Flowchart subgraph view metadata (`subgraphId@{ view: collapsed }`, Mermaid 11.17+).
 *  Pure source helpers shared by the editor renderer and the phone PWA: parse
 *  subgraph declarations/annotations for interaction, and compute the minimal
 *  edit that flips a subgraph's `view` while preserving comments, indentation,
 *  BOM and line endings.
 *--------------------------------------------------------------------------------------------*/

import { isSafeBareSubgraphText } from './mermaidTitles.js'

export type MermaidSubgraphView = 'collapsed' | 'expanded'

export interface MermaidSubgraphInfo {
  readonly id: string
  readonly title: string
  readonly view: MermaidSubgraphView
  /** True when the id can carry an `id@{ ... }` annotation in source. */
  readonly addressable: boolean
  /** 0-based line of the `subgraph` declaration. */
  readonly startLine: number
  /** 0-based line of the matching `end`, undefined when unclosed. */
  readonly endLine: number | undefined
}

export interface MermaidSubgraphTextEdit {
  /** Offsets into the original source string. */
  readonly start: number
  readonly end: number
  readonly text: string
}

interface LineChunk {
  readonly text: string
  readonly start: number
  readonly end: number
  /** Offset right after the line separator (or `end` at EOF). */
  readonly next: number
  readonly separator: string
}

interface ViewToken {
  readonly start: number
  readonly end: number
  readonly quote: '"' | "'" | ''
  readonly value: string
}

interface InternalSubgraph {
  readonly id: string
  readonly title: string
  addressable: boolean
  readonly startLine: number
  readonly indent: string
  endLine: number | undefined
  endChunk: LineChunk | undefined
  viewToken: ViewToken | undefined
}

interface Statement {
  readonly start: number
  readonly end: number
  readonly startLine: number
}

const FLOWCHART_HEADER = /^(?:flowchart(?:-elk)?|graph|swimlane-beta)\b/i
const SUBGRAPH_KEYWORD = /^subgraph\b/
const END_KEYWORD = /^end\b\s*/
const ANNOTATION_START = /^([^\s"'@{}]+)@\{/
const ADDRESSABLE_ID = /^[^\s"'@{}]+$/

export function parseMermaidSubgraphs(code: string): readonly MermaidSubgraphInfo[] {
  return parseInternal(code).subgraphs.map((subgraph) => ({
    id: subgraph.id,
    title: subgraph.title,
    view: subgraphView(subgraph),
    addressable: subgraph.addressable,
    startLine: subgraph.startLine,
    endLine: subgraph.endLine,
  }))
}

/**
 * Minimal edit turning one subgraph's effective view into `view`. Updates the
 * existing `view:` value in place (preserving other metadata and quote style),
 * or inserts `id@{ view: <view> }` after the subgraph's closing `end`. Returns
 * null when the subgraph is missing, not addressable, or already at `view`.
 */
export function setMermaidSubgraphView(
  code: string,
  id: string,
  view: MermaidSubgraphView,
): MermaidSubgraphTextEdit | null {
  const { subgraphs, chunks } = parseInternal(code)
  const subgraph = subgraphs.find((candidate) => candidate.id === id && candidate.addressable)
  if (subgraph === undefined) return null
  if (subgraphView(subgraph) === view) return null
  if (subgraph.viewToken !== undefined) {
    const { start, end, quote } = subgraph.viewToken
    const replacement = quote === '' ? view : `${quote}${view}${quote}`
    return { start, end, text: replacement }
  }
  const endChunk = subgraph.endChunk
  if (endChunk === undefined) return null
  const annotation = `${subgraph.indent}${subgraph.id}@{ view: ${view} }`
  if (endChunk.separator !== '') {
    return {
      start: endChunk.next,
      end: endChunk.next,
      text: `${annotation}${endChunk.separator}`,
    }
  }
  const eol = lineEndingOf(chunks)
  return {
    start: endChunk.end,
    end: endChunk.end,
    text: `${eol}${annotation}`,
  }
}

/**
 * Apply ephemeral view overrides (for diagrams without a writable source) by
 * rewriting the diagram source and re-rendering it.
 */
export function applyMermaidSubgraphOverrides(
  code: string,
  overrides: ReadonlyMap<string, MermaidSubgraphView>,
): string {
  let current = code
  for (const [id, view] of overrides) {
    const edit = setMermaidSubgraphView(current, id, view)
    if (edit === null) continue
    current = current.slice(0, edit.start) + edit.text + current.slice(edit.end)
  }
  return current
}

function parseInternal(code: string): {
  readonly subgraphs: InternalSubgraph[]
  readonly chunks: LineChunk[]
} {
  const chunks = splitLineChunks(code)
  const { skip, flowchart } = analyzeLines(chunks)
  if (!flowchart) return { subgraphs: [], chunks }

  const subgraphs: InternalSubgraph[] = []
  const byId = new Map<string, InternalSubgraph>()
  const stack: Array<InternalSubgraph | undefined> = []
  for (const statement of scanStatements(code, chunks, skip)) {
    processStatement(code, chunks, statement.start, statement.end, subgraphs, byId, stack)
  }
  return { subgraphs, chunks }
}

function processStatement(
  code: string,
  chunks: readonly LineChunk[],
  statementStart: number,
  statementEnd: number,
  subgraphs: InternalSubgraph[],
  byId: Map<string, InternalSubgraph>,
  stack: Array<InternalSubgraph | undefined>,
): void {
  const raw = code.slice(statementStart, statementEnd)
  const trimmed = raw.trim()
  if (trimmed.length === 0) return
  const leading = raw.length - raw.trimStart().length
  const absoluteStart = statementStart + leading
  const absoluteEnd = absoluteStart + trimmed.length

  if (SUBGRAPH_KEYWORD.test(trimmed)) {
    const parsed = parseSubgraphDeclaration(trimmed.slice('subgraph'.length))
    const entry: InternalSubgraph = {
      id: parsed.id,
      title: parsed.title,
      addressable: parsed.addressable,
      startLine: lineIndexAt(chunks, absoluteStart),
      indent: lineIndentAt(chunks, absoluteStart),
      endLine: undefined,
      endChunk: undefined,
      viewToken: undefined,
    }
    if (parsed.id.length > 0) {
      const previous = byId.get(parsed.id)
      if (previous !== undefined) {
        previous.addressable = false
        entry.addressable = false
      }
      byId.set(parsed.id, entry)
    }
    subgraphs.push(entry)
    stack.push(entry)
    return
  }

  if (END_KEYWORD.test(trimmed)) {
    const keyword = END_KEYWORD.exec(trimmed) ?? ['end']
    const frame = stack.pop()
    if (frame !== undefined) {
      frame.endLine = lineIndexAt(chunks, absoluteStart)
      frame.endChunk = lineChunkAt(chunks, absoluteStart)
    }
    const remainderStart = absoluteStart + keyword[0].length
    if (remainderStart < absoluteEnd) {
      processStatement(code, chunks, remainderStart, absoluteEnd, subgraphs, byId, stack)
    }
    return
  }

  const annotation = ANNOTATION_START.exec(trimmed)
  if (annotation === null) return
  const atIndex = trimmed.indexOf('@{')
  const bodyStart = absoluteStart + atIndex + 2
  const closeIndex = findClosingBrace(code, bodyStart)
  if (closeIndex === null) return
  const id = annotation[1]!
  const subgraph = byId.get(id)
  if (subgraph === undefined) return
  const token = findViewToken(code, bodyStart, closeIndex)
  if (token !== undefined) subgraph.viewToken = token
}

function scanStatements(
  code: string,
  chunks: readonly LineChunk[],
  skip: readonly boolean[],
): Statement[] {
  const statements: Statement[] = []
  let index = 0
  let line = 0
  const advanceLine = (offset: number): void => {
    while (line < chunks.length - 1 && offset >= chunks[line]!.next) line++
  }
  while (index < code.length) {
    advanceLine(index)
    if (skip[line] === true) {
      index = chunks[line]!.next
      continue
    }
    const char = code[index]!
    if (char === ';' || char === '\n' || char === '\r' || char === ' ' || char === '\t') {
      index++
      continue
    }
    if (char === '%' && code[index + 1] === '%') {
      index = chunks[line]!.next
      continue
    }

    const start = index
    let depth = 0
    let inPipe = false
    let quote: '"' | null = null
    let markdownString = false
    let end = code.length
    while (index < code.length) {
      advanceLine(index)
      const current = code[index]!
      if (quote !== null) {
        if (markdownString) {
          if (current === '`' && code[index + 1] === '"') {
            index += 2
            quote = null
            markdownString = false
            continue
          }
          index++
          continue
        }
        if (current === '\\') {
          index += 2
          continue
        }
        if (current === '"') quote = null
        index++
        continue
      }
      if (current === '%' && code[index + 1] === '%' && depth === 0 && !inPipe) {
        end = index
        index = chunks[line]!.next
        break
      }
      if (current === '"') {
        if (code[index + 1] === '`') {
          quote = '"'
          markdownString = true
          index += 2
          continue
        }
        quote = '"'
        markdownString = false
        index++
        continue
      }
      if (current === '`' && code[index + 1] === '"') {
        quote = '"'
        markdownString = true
        index += 2
        continue
      }
      if (current === '|' && depth === 0) {
        inPipe = !inPipe
        index++
        continue
      }
      if (!inPipe) {
        if (current === '[' || current === '(' || current === '{') {
          depth++
          index++
          continue
        }
        if (current === ']' || current === ')' || current === '}') {
          if (depth > 0) depth--
          index++
          continue
        }
        if (depth === 0 && (current === ';' || current === '\n' || current === '\r')) {
          end = index
          break
        }
      }
      index++
    }
    if (end > start) {
      statements.push({ start, end, startLine: lineIndexAt(chunks, start) })
    }
  }
  return statements
}

function splitLineChunks(code: string): LineChunk[] {
  const chunks: LineChunk[] = []
  const lineBreak = /\r\n|\n|\r/g
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = lineBreak.exec(code)) !== null) {
    chunks.push({
      text: code.slice(cursor, match.index),
      start: cursor,
      end: match.index,
      next: match.index + match[0].length,
      separator: match[0],
    })
    cursor = match.index + match[0].length
  }
  chunks.push({
    text: code.slice(cursor),
    start: cursor,
    end: code.length,
    next: code.length,
    separator: '',
  })
  return chunks
}

function analyzeLines(chunks: readonly LineChunk[]): {
  readonly skip: readonly boolean[]
  readonly flowchart: boolean
} {
  const skip = new Array<boolean>(chunks.length).fill(false)
  const frontmatter = findFrontmatterRange(chunks)
  let inDirective = false
  let sawContent = false
  let flowchart = false
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!
    if (frontmatter !== null && index >= frontmatter.start && index <= frontmatter.end) {
      skip[index] = true
      continue
    }
    const trimmed = chunk.text.trim()
    if (inDirective) {
      skip[index] = true
      if (trimmed.includes('}%%')) inDirective = false
      continue
    }
    if (trimmed.startsWith('%%{')) {
      skip[index] = true
      if (!trimmed.includes('}%%')) inDirective = true
      continue
    }
    if (!sawContent && trimmed.length > 0 && !trimmed.startsWith('%%')) {
      sawContent = true
      flowchart = FLOWCHART_HEADER.test(trimmed)
    }
  }
  return { skip, flowchart }
}

function findFrontmatterRange(
  chunks: readonly LineChunk[],
): { readonly start: number; readonly end: number } | null {
  const first = chunks.findIndex((chunk) => chunk.text.trim().length > 0)
  if (first === -1 || chunks[first]?.text.trim() !== '---') return null
  for (let index = first + 1; index < chunks.length; index++) {
    const trimmed = chunks[index]?.text.trim()
    if (trimmed === '---' || trimmed === '...') return { start: first, end: index }
  }
  return null
}

function parseSubgraphDeclaration(rest: string): {
  readonly id: string
  readonly title: string
  readonly addressable: boolean
} {
  const trimmed = rest.trim().replace(/;\s*$/, '').trim()
  if (trimmed.length === 0) return { id: '', title: '', addressable: false }
  const bracket = trimmed.indexOf('[')
  let rawId = trimmed
  let rawTitle = trimmed
  if (bracket !== -1) {
    const closing = trimmed.lastIndexOf(']')
    rawId = trimmed.slice(0, bracket).trim()
    rawTitle =
      closing > bracket
        ? trimmed.slice(bracket + 1, closing).trim()
        : trimmed.slice(bracket + 1).trim()
  }
  const id = unquote(rawId).trim()
  const strippedTitle = unquote(rawTitle).trim()
  return {
    id,
    title: strippedTitle.length > 0 ? strippedTitle : id,
    addressable: id.length > 0 && ADDRESSABLE_ID.test(id) && isSafeBareSubgraphText(id),
  }
}

function unquote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '"' || first === "'") && first === last) return trimmed.slice(1, -1)
  return trimmed
}

function findClosingBrace(code: string, bodyStart: number): number | null {
  let depth = 1
  let quote: '"' | "'" | null = null
  for (let index = bodyStart; index < code.length; index++) {
    const char = code[index]!
    if (quote !== null) {
      if (quote === '"') {
        if (char === '\\') {
          index++
          continue
        }
        if (char === '"') quote = null
        continue
      }
      if (char === "'") {
        if (code[index + 1] === "'") {
          index++
          continue
        }
        quote = null
      }
      continue
    }
    if (char === '#' && isYAMLCommentStart(code, index, bodyStart)) {
      while (index < code.length && code[index] !== '\n' && code[index] !== '\r') index++
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '{') {
      depth++
      continue
    }
    if (char === '}') {
      depth--
      if (depth === 0) return index
    }
  }
  return null
}

function findViewToken(code: string, bodyStart: number, bodyEnd: number): ViewToken | undefined {
  let cursor = bodyStart
  let last: ViewToken | undefined
  while (cursor < bodyEnd) {
    cursor = skipYAMLSpaceAndComments(code, cursor, bodyEnd, bodyStart)
    if (cursor >= bodyEnd) break
    if (code[cursor] === ',') {
      cursor++
      continue
    }

    const keyResult = parseYAMLKey(code, cursor, bodyEnd, bodyStart)
    if (keyResult === null) {
      const next = skipToNextEntry(code, cursor, bodyEnd, bodyStart)
      cursor = next > cursor ? next : cursor + 1
      continue
    }
    cursor = keyResult.afterColon
    const valueStart = skipHorizontalSpace(code, cursor, bodyEnd)
    if (valueStart >= bodyEnd) break
    const valueChar = code[valueStart]!
    if (
      valueChar === '\n' ||
      valueChar === '\r' ||
      (valueChar === '#' && isYAMLCommentStart(code, valueStart, bodyStart))
    ) {
      cursor = valueStart
      continue
    }
    const parsed = parseYAMLValue(code, valueStart, bodyEnd, bodyStart)
    if (keyResult.key === 'view' && parsed.scalar !== undefined) {
      last = parsed.scalar
    }
    cursor = parsed.next
  }
  return last
}

function parseYAMLKey(
  code: string,
  start: number,
  bodyEnd: number,
  bodyStart: number,
): { readonly key: string; readonly afterColon: number } | null {
  let cursor = start
  let key: string
  if (code[cursor] === '"' || code[cursor] === "'") {
    const quoted = parseYAMLQuoted(code, cursor, bodyEnd)
    if (quoted === null) return null
    key = quoted.value
    cursor = quoted.end
    cursor = skipHorizontalSpace(code, cursor, bodyEnd)
  } else {
    const keyStart = cursor
    while (cursor < bodyEnd) {
      const char = code[cursor]!
      if (
        char === '\n' ||
        char === '\r' ||
        char === ',' ||
        char === '[' ||
        char === ']' ||
        char === '{' ||
        char === '}'
      )
        break
      if (char === '#' && isYAMLCommentStart(code, cursor, bodyStart)) break
      if (char === ':' && isYAMLValueSeparator(code, cursor, bodyEnd)) break
      cursor++
    }
    if (cursor >= bodyEnd || code[cursor] !== ':') return null
    key = code.slice(keyStart, cursor).trim()
  }
  if (code[cursor] !== ':') return null
  if (!isYAMLValueSeparator(code, cursor, bodyEnd)) return null
  if (key.length === 0) return null
  return { key, afterColon: cursor + 1 }
}

function parseYAMLValue(
  code: string,
  start: number,
  bodyEnd: number,
  bodyStart: number,
): { readonly scalar: ViewToken | undefined; readonly next: number } {
  const char = code[start]!
  if (char === '"' || char === "'") {
    const quoted = parseYAMLQuoted(code, start, bodyEnd)
    if (quoted === null) {
      return { scalar: undefined, next: skipToNextEntry(code, start + 1, bodyEnd, bodyStart) }
    }
    return {
      scalar: {
        start,
        end: quoted.end,
        quote: char,
        value: quoted.value,
      },
      next: quoted.end,
    }
  }
  if (char === '{' || char === '[') {
    return { scalar: undefined, next: skipBalancedFlow(code, start, bodyEnd, bodyStart) }
  }
  let cursor = start
  while (cursor < bodyEnd) {
    const current = code[cursor]!
    if (current === ',' || current === '\n' || current === '\r') break
    if (current === '#' && isYAMLCommentStart(code, cursor, bodyStart)) break
    if (current === ']' || current === '}') break
    cursor++
  }
  let end = cursor
  while (end > start && (code[end - 1] === ' ' || code[end - 1] === '\t')) end--
  return {
    scalar: {
      start,
      end,
      quote: '',
      value: code.slice(start, end),
    },
    next: cursor,
  }
}

function parseYAMLQuoted(
  code: string,
  start: number,
  bodyEnd: number,
): { readonly value: string; readonly end: number } | null {
  const quote = code[start]
  let cursor = start + 1
  let value = ''
  while (cursor < bodyEnd) {
    const char = code[cursor]!
    if (quote === '"') {
      if (char === '\\') {
        if (cursor + 1 >= bodyEnd) return null
        const escaped = code[cursor + 1]!
        if (escaped === 'n') value += '\n'
        else if (escaped === 'r') value += '\r'
        else if (escaped === 't') value += '\t'
        else value += escaped
        cursor += 2
        continue
      }
      if (char === '"') return { value, end: cursor + 1 }
      value += char
      cursor++
      continue
    }
    if (char === "'") {
      if (code[cursor + 1] === "'") {
        value += "'"
        cursor += 2
        continue
      }
      return { value, end: cursor + 1 }
    }
    value += char
    cursor++
  }
  return null
}

function skipBalancedFlow(code: string, start: number, bodyEnd: number, bodyStart: number): number {
  let depth = 0
  let quote: '"' | "'" | null = null
  let cursor = start
  while (cursor < bodyEnd) {
    const char = code[cursor]!
    if (quote !== null) {
      if (quote === '"') {
        if (char === '\\') {
          cursor += 2
          continue
        }
        if (char === '"') quote = null
        cursor++
        continue
      }
      if (char === "'") {
        if (code[cursor + 1] === "'") {
          cursor += 2
          continue
        }
        quote = null
      }
      cursor++
      continue
    }
    if (char === '#' && isYAMLCommentStart(code, cursor, bodyStart)) {
      while (cursor < bodyEnd && code[cursor] !== '\n' && code[cursor] !== '\r') cursor++
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      cursor++
      continue
    }
    if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      depth--
      if (depth === 0) return cursor + 1
    }
    cursor++
  }
  return bodyEnd
}

function skipToNextEntry(code: string, start: number, bodyEnd: number, bodyStart: number): number {
  let cursor = start
  let depth = 0
  let quote: '"' | "'" | null = null
  while (cursor < bodyEnd) {
    const char = code[cursor]!
    if (quote !== null) {
      if (quote === '"') {
        if (char === '\\') {
          cursor += 2
          continue
        }
        if (char === '"') quote = null
        cursor++
        continue
      }
      if (char === "'") {
        if (code[cursor + 1] === "'") {
          cursor += 2
          continue
        }
        quote = null
      }
      cursor++
      continue
    }
    if (char === '#' && isYAMLCommentStart(code, cursor, bodyStart)) {
      while (cursor < bodyEnd && code[cursor] !== '\n' && code[cursor] !== '\r') cursor++
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      cursor++
      continue
    }
    if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      if (depth > 0) depth--
    } else if (depth === 0 && (char === ',' || char === '\n' || char === '\r')) {
      return cursor
    }
    cursor++
  }
  return cursor
}

function skipYAMLSpaceAndComments(
  code: string,
  start: number,
  bodyEnd: number,
  bodyStart: number,
): number {
  let cursor = start
  while (cursor < bodyEnd) {
    const char = code[cursor]!
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor++
      continue
    }
    if (char === '#' && isYAMLCommentStart(code, cursor, bodyStart)) {
      while (cursor < bodyEnd && code[cursor] !== '\n' && code[cursor] !== '\r') cursor++
      continue
    }
    break
  }
  return cursor
}

function skipHorizontalSpace(code: string, start: number, bodyEnd: number): number {
  let cursor = start
  while (cursor < bodyEnd && (code[cursor] === ' ' || code[cursor] === '\t')) cursor++
  return cursor
}

function isYAMLValueSeparator(code: string, colonIndex: number, bodyEnd: number): boolean {
  if (colonIndex + 1 >= bodyEnd) return true
  const next = code[colonIndex + 1]!
  return next === ' ' || next === '\t' || next === '\n' || next === '\r'
}

function isYAMLCommentStart(code: string, index: number, bodyStart: number): boolean {
  if (code[index] !== '#') return false
  if (index <= bodyStart) return true
  const previous = code[index - 1]!
  return (
    previous === ' ' ||
    previous === '\t' ||
    previous === '\n' ||
    previous === '\r' ||
    previous === ',' ||
    previous === '{' ||
    previous === '['
  )
}

function subgraphView(subgraph: InternalSubgraph): MermaidSubgraphView {
  return subgraph.viewToken?.value === 'collapsed' ? 'collapsed' : 'expanded'
}

function lineEndingOf(chunks: readonly LineChunk[]): string {
  for (const chunk of chunks) {
    if (chunk.separator !== '') return chunk.separator
  }
  return '\n'
}

function lineIndexAt(chunks: readonly LineChunk[], offset: number): number {
  let low = 0
  let high = chunks.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (chunks[middle]!.start <= offset) low = middle
    else high = middle - 1
  }
  return low
}

function lineChunkAt(chunks: readonly LineChunk[], offset: number): LineChunk {
  return chunks[lineIndexAt(chunks, offset)]!
}

function lineIndentAt(chunks: readonly LineChunk[], offset: number): string {
  const chunk = lineChunkAt(chunks, offset)
  const column = offset - chunk.start
  return chunk.text.slice(0, column)
}
