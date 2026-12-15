/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Shared list model for the opt-in rich prompt: live preview uses it for
 *  bullets / hierarchical ordered labels and editing commands use the same
 *  hierarchy for continuation, indentation and empty-item exit. The document
 *  stays raw Markdown; every item records the raw marker ranges so previews can
 *  hide them while keeping the source as the single source of truth.
 *--------------------------------------------------------------------------------------------*/

import { markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'

type MarkdownTree = ReturnType<typeof markdownLanguage.parser.parse>
type MarkdownNode = MarkdownTree['topNode']

export type PromptListMarkerType = 'bullet' | 'ordered'

export interface PromptListItem {
  readonly lineNumber: number
  readonly lineFrom: number
  readonly lineTo: number
  readonly indent: string
  readonly indentWidth: number
  readonly markerFrom: number
  readonly markerTo: number
  readonly markerToken: string
  readonly markerType: PromptListMarkerType
  readonly bulletChar: string | null
  readonly delimiter: '.' | ')' | null
  readonly rawNumber: number | null
  readonly contentFrom: number
  readonly content: string
  readonly empty: boolean
  readonly task: boolean
  readonly taskChecked: boolean
  readonly depth: number
  readonly depthClass: number
  readonly ordinal: number
  readonly orderedLabel: string | null
  readonly bulletDepth: number
  readonly orderedDepth: number
  readonly nestIndentColumn: number
}

export interface PromptListAnalysis {
  readonly items: readonly PromptListItem[]
  readonly byLineFrom: ReadonlyMap<number, PromptListItem>
}

interface RawListLine {
  readonly indent: string
  readonly markerToken: string
  readonly markerType: PromptListMarkerType
  readonly bulletChar: string | null
  readonly delimiter: '.' | ')' | null
  readonly rawNumber: number | null
  readonly contentOffset: number
  readonly content: string
  readonly task: boolean
  readonly taskChecked: boolean
  readonly nestIndentOffset: number
}

const BULLET_LINE = /^([ \t]*)([-+*])([ \t]+)(.*)$/
const ORDERED_LINE = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(.*)$/
const TASK_PREFIX = /^\[([ xX])\](?:[ \t]+|$)/
const TAB_SIZE = 4

function columnWidth(text: string): number {
  let width = 0
  for (const char of text) {
    width = char === '\t' ? Math.floor(width / TAB_SIZE) * TAB_SIZE + TAB_SIZE : width + 1
  }
  return width
}

function parseRawListLine(text: string, expected: PromptListMarkerType): RawListLine | null {
  if (expected === 'ordered') {
    const match = ORDERED_LINE.exec(text)
    if (match === null) return null
    const indent = match[1] ?? ''
    const digits = match[2] ?? ''
    const delimiter = match[3] === ')' ? ')' : '.'
    const separator = match[4] ?? ''
    const markerToken = `${digits}${delimiter}`
    const baseOffset = indent.length + markerToken.length + separator.length
    const body = match[5] ?? ''
    const taskMatch = TASK_PREFIX.exec(body)
    const taskPrefix = taskMatch?.[0] ?? ''
    const content = body.slice(taskPrefix.length)
    return {
      indent,
      markerToken,
      markerType: 'ordered',
      bulletChar: null,
      delimiter,
      rawNumber: Number.parseInt(digits, 10),
      contentOffset: baseOffset + taskPrefix.length,
      content,
      task: taskMatch !== null,
      taskChecked: taskMatch !== null && (taskMatch[1] ?? '').toLowerCase() === 'x',
      nestIndentOffset: baseOffset,
    }
  }

  const match = BULLET_LINE.exec(text)
  if (match === null) return null
  const indent = match[1] ?? ''
  const bulletChar = match[2] ?? '-'
  const separator = match[3] ?? ''
  const baseOffset = indent.length + bulletChar.length + separator.length
  const body = match[4] ?? ''
  const taskMatch = TASK_PREFIX.exec(body)
  const taskPrefix = taskMatch?.[0] ?? ''
  const content = body.slice(taskPrefix.length)
  return {
    indent,
    markerToken: bulletChar,
    markerType: 'bullet',
    bulletChar,
    delimiter: null,
    rawNumber: null,
    contentOffset: baseOffset + taskPrefix.length,
    content,
    task: taskMatch !== null,
    taskChecked: taskMatch !== null && (taskMatch[1] ?? '').toLowerCase() === 'x',
    nestIndentOffset: baseOffset,
  }
}

/** Content offset of a complete list-line prefix, for quick selection guards. */
export function promptListPrefixEndOffset(lineText: string): number | null {
  const ordered = parseRawListLine(lineText, 'ordered')
  if (ordered !== null) return ordered.contentOffset
  const bullet = parseRawListLine(lineText, 'bullet')
  return bullet === null ? null : bullet.contentOffset
}

function toAlpha(value: number): string {
  let n = Math.max(1, Math.floor(value))
  let result = ''
  while (n > 0) {
    n--
    result = String.fromCharCode(97 + (n % 26)) + result
    n = Math.floor(n / 26)
  }
  return result
}

const ROMAN_PAIRS: readonly (readonly [number, string])[] = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
]

function toRoman(value: number): string {
  let n = Math.floor(value)
  if (n <= 0 || n >= 4000) return String(n)
  let result = ''
  for (const [amount, symbol] of ROMAN_PAIRS) {
    while (n >= amount) {
      result += symbol
      n -= amount
    }
  }
  return result
}

export function formatPromptOrderedLabel(depth: number, ordinal: number): string {
  const style = (((Math.max(1, depth) - 1) % 3) + 3) % 3
  if (style === 1) return `${toAlpha(ordinal)}.`
  if (style === 2) return `${toRoman(ordinal)}.`
  return `${ordinal}.`
}

function collectFromTree(doc: Text, tree: MarkdownTree): PromptListAnalysis {
  const items: PromptListItem[] = []

  const visitList = (
    listNode: MarkdownNode,
    parentDepth: number,
    bulletDepth: number,
    orderedDepth: number,
  ): void => {
    const ordered = listNode.name === 'OrderedList'
    const depth = parentDepth + 1
    const nextBulletDepth = bulletDepth + (ordered ? 0 : 1)
    const nextOrderedDepth = orderedDepth + (ordered ? 1 : 0)
    let ordinal = 0

    for (let child = listNode.firstChild; child !== null; child = child.nextSibling) {
      if (child.name === 'ListItem') {
        const line = doc.lineAt(child.from)
        const parsed = parseRawListLine(line.text, ordered ? 'ordered' : 'bullet')
        if (parsed !== null) {
          ordinal++
          const markerFrom = line.from + parsed.indent.length
          const markerTo = markerFrom + parsed.markerToken.length
          const contentFrom = line.from + parsed.contentOffset
          items.push({
            lineNumber: line.number,
            lineFrom: line.from,
            lineTo: line.to,
            indent: parsed.indent,
            indentWidth: columnWidth(parsed.indent),
            markerFrom,
            markerTo,
            markerToken: parsed.markerToken,
            markerType: parsed.markerType,
            bulletChar: parsed.bulletChar,
            delimiter: parsed.delimiter,
            rawNumber: parsed.rawNumber,
            contentFrom,
            content: parsed.content,
            empty: parsed.content.trim().length === 0,
            task: parsed.task,
            taskChecked: parsed.taskChecked,
            depth,
            depthClass: Math.min(Math.max(depth, 1), 6),
            ordinal,
            orderedLabel: ordered ? formatPromptOrderedLabel(depth, ordinal) : null,
            bulletDepth: nextBulletDepth,
            orderedDepth: nextOrderedDepth,
            nestIndentColumn: columnWidth(line.text.slice(0, parsed.nestIndentOffset)),
          })
        }
        for (
          let itemChild = child.firstChild;
          itemChild !== null;
          itemChild = itemChild.nextSibling
        ) {
          if (itemChild.name === 'BulletList' || itemChild.name === 'OrderedList') {
            visitList(itemChild, depth, nextBulletDepth, nextOrderedDepth)
          } else {
            visitContainer(itemChild, depth, nextBulletDepth, nextOrderedDepth)
          }
        }
      }
    }
  }

  const visitContainer = (
    node: MarkdownNode,
    depth: number,
    bulletDepth: number,
    orderedDepth: number,
  ): void => {
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.name === 'BulletList' || child.name === 'OrderedList') {
        visitList(child, depth, bulletDepth, orderedDepth)
      } else {
        visitContainer(child, depth, bulletDepth, orderedDepth)
      }
    }
  }

  visitContainer(tree.topNode, 0, 0, 0)
  items.sort((a, b) => a.lineFrom - b.lineFrom)
  return { items, byLineFrom: new Map(items.map((item) => [item.lineFrom, item])) }
}

export function analyzePromptListsFromTree(doc: Text, tree: MarkdownTree): PromptListAnalysis {
  return collectFromTree(doc, tree)
}

export function analyzePromptLists(state: EditorState): PromptListAnalysis {
  return collectFromTree(state.doc, syntaxTree(state))
}

/** Parses without an EditorState (used by transaction filters on the new doc). */
export function analyzePromptListsFromDoc(doc: Text): PromptListAnalysis {
  return collectFromTree(doc, markdownLanguage.parser.parse(doc.toString()))
}

/** CSS value for one line's cumulative list gutter, matching MarkdownView nesting. */
export function promptListIndentCss(item: PromptListItem): string {
  const terms: string[] = []
  if (item.bulletDepth > 0) terms.push(`var(--md-list-padding) * ${item.bulletDepth}`)
  if (item.orderedDepth > 0) terms.push(`var(--md-list-ordered-padding) * ${item.orderedDepth}`)
  return `calc(${terms.join(' + ')})`
}
