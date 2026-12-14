/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Minimal live preview for the opt-in rich prompt: headings, inline emphasis,
 *  lists, task lists, blockquotes, fenced code and table rows are painted in
 *  place while the raw Markdown stays the document. A marker is only hidden when
 *  no selection touches its node — the Typora/Obsidian source-reveal rule.
 *
 *  Whole blocks (fenced code, tables, math, standalone images) are deferred to
 *  MarkdownView-backed widgets in promptBlockWidgets.tsx so their rendering
 *  matches the editor preview; when the selection enters a block the widget is
 *  dropped and the source lines are decorated for editing.
 *--------------------------------------------------------------------------------------------*/

import { syntaxTree } from '@codemirror/language'
import {
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import type { InstantiationService } from '@universe-editor/platform'
import { collectPromptWidgets, promptWidgetDecoration } from './promptBlockWidgets.js'

/** Forces a rebuild after IME composition, when no text/selection update follows. */
export const refreshPromptPreview = StateEffect.define<null>()

/** Tracks an active IME composition so preview rebuilds are deferred until it ends. */
export const setPromptComposing = StateEffect.define<boolean>()

const HEADING_CLASS: Record<string, string> = {
  ATXHeading1: 'acp-prompt-md-h1',
  ATXHeading2: 'acp-prompt-md-h2',
  ATXHeading3: 'acp-prompt-md-h3',
  ATXHeading4: 'acp-prompt-md-h4',
  ATXHeading5: 'acp-prompt-md-h5',
  ATXHeading6: 'acp-prompt-md-h6',
  SetextHeading1: 'acp-prompt-md-h1',
  SetextHeading2: 'acp-prompt-md-h2',
}

const INLINE_MARK_CLASS: Record<string, string> = {
  StrongEmphasis: 'acp-prompt-md-strong',
  Emphasis: 'acp-prompt-md-em',
  Strikethrough: 'acp-prompt-md-strike',
  InlineCode: 'acp-prompt-md-inline-code',
  Link: 'acp-prompt-md-link',
}

interface LinePlan {
  readonly from: number
  readonly to: number
  readonly classes: Set<string>
  bullet: boolean
  task: 'done' | 'todo' | null
  listDepth: number | null
}

interface HiddenRange {
  readonly from: number
  readonly to: number
}

interface OffsetRange {
  readonly from: number
  readonly to: number
}

function overlaps(ranges: readonly OffsetRange[], from: number, to: number): boolean {
  return ranges.some((range) => from <= range.to && to >= range.from)
}

function containedIn(ranges: readonly OffsetRange[], from: number, to: number): boolean {
  return ranges.some((range) => range.from <= from && to <= range.to)
}

// Lezer parses a lone `*`, `-` or `1.` as an empty list item; only preview a
// list once the marker is followed by whitespace so the first keystroke of a
// list does not jump indented.
function listMarkerComplete(doc: Text, from: number, to: number): boolean {
  if (to >= doc.lineAt(from).to) return false
  const next = doc.sliceString(to, to + 1)
  return next === ' ' || next === '\t'
}

export interface PromptLivePreviewOptions {
  readonly getServices?: () => InstantiationService | null
}

function buildDecorations(
  state: EditorState,
  getServices: () => InstantiationService | null,
): DecorationSet {
  const doc = state.doc
  const specs = collectPromptWidgets(state)
  const selection = state.selection.ranges
  const touches = (from: number, to: number): boolean =>
    selection.some((range) => range.from <= to && range.to >= from)
  const activeSpecs = specs.filter((spec) => !touches(spec.from, spec.to))
  const activeRanges: OffsetRange[] = activeSpecs.map(({ from, to }) => ({ from, to }))
  const mathRanges: OffsetRange[] = specs
    .filter((spec) => spec.kind === 'math')
    .map(({ from, to }) => ({ from, to }))
  const suppressedRanges: OffsetRange[] = [...activeRanges, ...mathRanges]

  const plans = new Map<number, LinePlan>()
  const markRanges: Range<Decoration>[] = []
  const hidden = new Map<string, HiddenRange>()

  const planAt = (pos: number): LinePlan => {
    const line = doc.lineAt(pos)
    let plan = plans.get(line.from)
    if (plan === undefined) {
      plan = {
        from: line.from,
        to: line.to,
        classes: new Set(),
        bullet: false,
        task: null,
        listDepth: null,
      }
      plans.set(line.from, plan)
    }
    return plan
  }

  const addLineClass = (pos: number, className: string): void => {
    const line = doc.lineAt(pos)
    if (overlaps(activeRanges, line.from, line.to)) return
    planAt(pos).classes.add(className)
  }

  const forEachLine = (from: number, to: number, visit: (pos: number) => void): void => {
    if (to <= from) return
    const last = doc.lineAt(Math.max(from, to - 1)).number
    for (let number = doc.lineAt(from).number; number <= last; number++) {
      visit(doc.line(number).from)
    }
  }

  const hide = (from: number, to: number): void => {
    if (to <= from || overlaps(activeRanges, from, to)) return
    hidden.set(`${from}:${to}`, { from, to })
  }

  const hideMarker = (from: number, to: number): void => {
    const next = doc.sliceString(to, Math.min(doc.length, to + 1))
    const space = next === ' ' || next === '\t' ? 1 : 0
    hide(from, to + space)
  }

  const addMark = (from: number, to: number, className: string): void => {
    if (to <= from || overlaps(activeRanges, from, to)) return
    markRanges.push(Decoration.mark({ class: className }).range(from, to))
  }

  syntaxTree(state).iterate({
    enter(node) {
      if (containedIn(suppressedRanges, node.from, node.to)) return false
      const name = node.name
      const from = node.from
      const to = node.to
      const parent = node.node.parent

      const headingClass = HEADING_CLASS[name]
      if (headingClass !== undefined) {
        addLineClass(from, headingClass)
        return
      }
      const inlineClass = INLINE_MARK_CLASS[name]
      if (inlineClass !== undefined) {
        addMark(from, to, inlineClass)
        return
      }

      switch (name) {
        case 'HeaderMark': {
          // Setext underlines are their own line; hiding them would leave a
          // blank row, so only ATX hashes disappear.
          if (parent?.name.startsWith('ATXHeading') !== true) return
          const line = doc.lineAt(from)
          if (!touches(line.from, line.to)) hideMarker(from, to)
          return
        }
        case 'EmphasisMark':
        case 'StrikethroughMark': {
          if (parent === null || touches(parent.from, parent.to)) return
          hide(from, to)
          return
        }
        case 'CodeMark': {
          if (parent?.name !== 'InlineCode' || touches(parent.from, parent.to)) return
          hide(from, to)
          return
        }
        case 'LinkMark':
        case 'URL': {
          const container = parent?.name
          if (container !== 'Link' && container !== 'Image') return
          if (parent === null || touches(parent.from, parent.to)) return
          hide(from, to)
          return
        }
        case 'QuoteMark': {
          const line = doc.lineAt(from)
          if (!touches(line.from, line.to)) hideMarker(from, to)
          return
        }
        case 'ListMark': {
          const listItem = parent
          if (listItem === null || !listMarkerComplete(doc, from, to)) return
          const list = listItem.parent
          // Ordered markers carry information (the number); keep them visible
          // but paint them with the same accent as MarkdownView's <ol> marker.
          if (list?.name === 'OrderedList') {
            addMark(from, to, 'acp-prompt-md-ol-marker')
            return
          }
          const line = doc.lineAt(from)
          if (touches(line.from, line.to)) return
          hideMarker(from, to)
          planAt(from).bullet = true
          return
        }
        case 'ListItem': {
          let markerFrom = -1
          let markerTo = -1
          for (let child = node.node.firstChild; child !== null; child = child.nextSibling) {
            if (child.name === 'ListMark') {
              markerFrom = child.from
              markerTo = child.to
              break
            }
          }
          if (markerFrom < 0 || !listMarkerComplete(doc, markerFrom, markerTo)) return
          let depth = 0
          for (let ancestor = parent; ancestor !== null; ancestor = ancestor.parent) {
            if (ancestor.name === 'BulletList' || ancestor.name === 'OrderedList') depth++
          }
          const level = Math.min(Math.max(depth, 1), 6)
          addLineClass(from, `acp-prompt-md-list-${level}`)
          const line = doc.lineAt(from)
          if (touches(line.from, line.to)) {
            addLineClass(from, 'acp-prompt-md-list-editing')
            planAt(from).listDepth = level
          }
          return
        }
        case 'TaskMarker': {
          const line = doc.lineAt(from)
          if (touches(line.from, line.to)) return
          planAt(from).task = /\[[xX]\]/.test(doc.sliceString(from, to)) ? 'done' : 'todo'
          hideMarker(from, to)
          return
        }
        case 'Blockquote': {
          forEachLine(from, to, (pos) => addLineClass(pos, 'acp-prompt-md-blockquote'))
          return
        }
        case 'FencedCode': {
          const first = doc.lineAt(from).from
          const last = doc.lineAt(Math.max(from, to - 1)).from
          forEachLine(from, to, (pos) => {
            addLineClass(pos, 'acp-prompt-md-code-line')
            if (pos === first) addLineClass(pos, 'acp-prompt-md-code-first')
            if (pos === last) addLineClass(pos, 'acp-prompt-md-code-last')
          })
          return
        }
        case 'Table': {
          forEachLine(from, to, (pos) => addLineClass(pos, 'acp-prompt-md-table-line'))
          return
        }
        case 'HorizontalRule': {
          const line = doc.lineAt(from)
          addLineClass(from, 'acp-prompt-md-hr')
          if (!touches(line.from, line.to)) hide(from, to)
          return
        }
        default:
          return
      }
    },
  })

  // A math block has no Lezer node; when revealed for editing, keep its source
  // visually distinct without letting the inline markdown parser reinterpret TeX.
  for (const spec of specs) {
    if (spec.kind !== 'math' || !touches(spec.from, spec.to)) continue
    forEachLine(spec.from, spec.to, (pos) => addLineClass(pos, 'acp-prompt-md-math-line'))
  }

  const ranges: Range<Decoration>[] = []
  for (const plan of plans.values()) {
    if (overlaps(activeRanges, plan.from, plan.to)) continue
    const classes = new Set(plan.classes)
    if (plan.task === 'done') classes.add('acp-prompt-md-task-done')
    else if (plan.task === 'todo') classes.add('acp-prompt-md-task-todo')
    else if (plan.bullet) classes.add('acp-prompt-md-bullet')
    if (classes.size === 0) continue
    const attributes =
      plan.listDepth === null ? undefined : { style: `--acp-prompt-list-depth: ${plan.listDepth}` }
    ranges.push(
      Decoration.line({
        class: [...classes].join(' '),
        ...(attributes === undefined ? {} : { attributes }),
      }).range(plan.from),
    )
  }
  for (const range of markRanges) ranges.push(range)
  for (const range of hidden.values()) {
    ranges.push(Decoration.replace({}).range(range.from, range.to))
  }
  for (const spec of activeSpecs) {
    ranges.push(promptWidgetDecoration(spec, getServices))
  }
  return Decoration.set(ranges, true)
}

interface PromptPreviewValue {
  readonly composing: boolean
  readonly decorations: DecorationSet
}

export function createPromptLivePreview(options: PromptLivePreviewOptions = {}): Extension {
  const getServices = options.getServices ?? ((): InstantiationService | null => null)
  return StateField.define<PromptPreviewValue>({
    create(state) {
      return { composing: false, decorations: buildDecorations(state, getServices) }
    },
    update(value, tr) {
      const composingEffect = tr.effects.find((effect) => effect.is(setPromptComposing))
      const composing = composingEffect !== undefined ? composingEffect.value : value.composing
      const forced = tr.effects.some((effect) => effect.is(refreshPromptPreview))
      if (
        !forced &&
        !tr.docChanged &&
        tr.selection === undefined &&
        composingEffect === undefined
      ) {
        return value
      }
      if (composing && !forced) {
        // Rebuilding mid-composition breaks CJK IME runs; keep the existing
        // decorations (mapped across text edits) until `compositionend` refreshes.
        const decorations = tr.docChanged ? value.decorations.map(tr.changes) : value.decorations
        if (composing === value.composing && decorations === value.decorations) return value
        return { composing, decorations }
      }
      return { composing, decorations: buildDecorations(tr.state, getServices) }
    },
    provide: (field) =>
      EditorView.decorations.from(field, (value: PromptPreviewValue) => value.decorations),
  })
}

export const promptLivePreview: Extension = createPromptLivePreview()
