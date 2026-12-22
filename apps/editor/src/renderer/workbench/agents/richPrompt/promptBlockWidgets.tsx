/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *
 *  Block-level live preview for the opt-in rich prompt. Whole Markdown blocks
 *  (fenced code, tables, math blocks, standalone images) are rendered by the
 *  shared MarkdownView inside CodeMirror block widgets, so their appearance and
 *  interactive features stay identical to the editor's markdown preview. Inline
 *  images get an inline widget. Clicking a widget moves the selection into the
 *  block, which reveals its raw Markdown source for editing.
 *--------------------------------------------------------------------------------------------*/

import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { IWorkspaceService, type InstantiationService } from '@universe-editor/platform'
import { EditorState, type Range, type Text } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { Decoration, WidgetType, type EditorView } from '@codemirror/view'
import { parseInline, parseMarkdown } from '../../../services/acp/markdownRenderer.js'
import { MarkdownView } from '../../markdown/MarkdownView.js'
import { asPreviewResourceUri } from '../../markdown/resourceUri.js'
import markdownStyles from '../../markdown/markdown.module.css'
import { ServicesContext, useOptionalService } from '../../useService.js'

export type PromptWidgetKind = 'fence' | 'table' | 'math' | 'image-block' | 'image-inline'

export interface PromptWidgetSpec {
  readonly from: number
  readonly to: number
  readonly kind: PromptWidgetKind
  readonly source: string
  readonly image?: { readonly src: string; readonly alt: string }
}

interface PromptSourceRange {
  readonly from: number
  readonly to: number
}

const widgetCleanups = new WeakMap<HTMLElement, () => void>()

class PromptBlockErrorBoundary extends Component<
  { readonly source: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return <pre className="acp-prompt-md-block-fallback">{this.props.source}</pre>
    }
    return this.props.children
  }
}

function PromptMarkdownBlock({ source }: { readonly source: string }): ReactNode {
  const baseUri = useOptionalService(IWorkspaceService)?.current?.folder
  return (
    <PromptBlockErrorBoundary source={source}>
      <MarkdownView
        text={source}
        testId="acp-prompt-markdown-block"
        symbolLinks
        commitLinks
        {...(baseUri ? { baseUri } : {})}
      />
    </PromptBlockErrorBoundary>
  )
}

function PromptInlineImage({
  src,
  alt,
}: {
  readonly src: string
  readonly alt: string
}): ReactNode {
  const workspaceRoot = useOptionalService(IWorkspaceService)?.current?.folder
  const resolved = asPreviewResourceUri(src, undefined, workspaceRoot)
  if (resolved === undefined) {
    return <span className="acp-prompt-md-image-alt">{alt}</span>
  }
  return <img src={resolved} alt={alt} className={markdownStyles['mdImage']} />
}

function isInteractiveWidgetTarget(target: EventTarget | null, host: HTMLElement): boolean {
  const element = target as Element | null
  if (element === null || typeof element.closest !== 'function') return false
  const interactive = element.closest(
    'a, button, input, select, textarea, label, [role="button"], [contenteditable="true"]',
  )
  // Stop at the widget host: the surrounding `.cm-content` is contenteditable,
  // so a plain closest() would treat every click in the widget as interactive.
  return interactive !== null && interactive !== host && host.contains(interactive)
}

function revealWidgetSource(view: EditorView, host: HTMLElement, fallbackFrom: number): void {
  let from = fallbackFrom
  try {
    const position = view.posAtDOM(host)
    if (Number.isInteger(position) && position >= 0 && position <= view.state.doc.length) {
      from = position
    }
  } catch {
    // Fall back to the decoration's own start when the DOM node is not mapped.
  }
  view.dispatch({ selection: { anchor: Math.min(from, view.state.doc.length) } })
  view.focus()
}

class PromptBlockWidget extends WidgetType {
  constructor(
    readonly spec: PromptWidgetSpec,
    readonly getServices: () => InstantiationService | null,
  ) {
    super()
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof PromptBlockWidget &&
      other.spec.kind === this.spec.kind &&
      other.spec.source === this.spec.source
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('div')
    host.className = 'acp-prompt-md-block'
    host.dataset['promptBlockKind'] = this.spec.kind
    const root = createRoot(host)
    const content = <PromptMarkdownBlock source={this.spec.source} />
    const services = this.getServices()
    if (services !== null) {
      root.render(<ServicesContext.Provider value={services}>{content}</ServicesContext.Provider>)
    } else {
      root.render(content)
    }

    let observer: ResizeObserver | null = null
    let disposed = false
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (!disposed) view.requestMeasure()
      })
      observer.observe(host)
    }
    const onClick = (event: MouseEvent): void => {
      if (isInteractiveWidgetTarget(event.target, host)) return
      event.preventDefault()
      revealWidgetSource(view, host, this.spec.from)
    }
    host.addEventListener('click', onClick)
    widgetCleanups.set(host, () => {
      disposed = true
      host.removeEventListener('click', onClick)
      observer?.disconnect()
      root.unmount()
    })
    return host
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = widgetCleanups.get(dom)
    if (cleanup !== undefined) {
      widgetCleanups.delete(dom)
      cleanup()
    }
  }
}

class PromptInlineImageWidget extends WidgetType {
  constructor(
    readonly spec: PromptWidgetSpec,
    readonly getServices: () => InstantiationService | null,
  ) {
    super()
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof PromptInlineImageWidget &&
      other.spec.source === this.spec.source &&
      other.spec.image?.src === this.spec.image?.src &&
      other.spec.image?.alt === this.spec.image?.alt
    )
  }

  override toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('span')
    host.className = 'acp-prompt-md-inline-image'
    host.dataset['promptBlockKind'] = this.spec.kind
    const root = createRoot(host)
    const image = this.spec.image
    const content = <PromptInlineImage src={image?.src ?? ''} alt={image?.alt ?? ''} />
    const services = this.getServices()
    if (services !== null) {
      root.render(<ServicesContext.Provider value={services}>{content}</ServicesContext.Provider>)
    } else {
      root.render(content)
    }
    const onClick = (event: MouseEvent): void => {
      event.preventDefault()
      revealWidgetSource(view, host, this.spec.from)
    }
    host.addEventListener('click', onClick)
    widgetCleanups.set(host, () => {
      host.removeEventListener('click', onClick)
      root.unmount()
    })
    return host
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = widgetCleanups.get(dom)
    if (cleanup !== undefined) {
      widgetCleanups.delete(dom)
      cleanup()
    }
  }
}

function lineRangeFor(
  doc: Text,
  from: number,
  to: number,
): { readonly from: number; readonly to: number } | null {
  if (to <= from || doc.length === 0) return null
  const clampedFrom = Math.max(0, Math.min(from, doc.length))
  const clampedLast = Math.max(clampedFrom, Math.min(to - 1, doc.length))
  const startLine = doc.lineAt(clampedFrom)
  const endLine = doc.lineAt(clampedLast)
  if (endLine.to <= startLine.from) return null
  return { from: startLine.from, to: endLine.to }
}

function coveredBy(ranges: readonly PromptSourceRange[], from: number, to: number): boolean {
  return ranges.some((range) => from <= range.to && to >= range.from)
}

function fullyInside(ranges: readonly PromptSourceRange[], from: number, to: number): boolean {
  return ranges.some((range) => range.from <= from && to <= range.to)
}

function matchMathBlockStart(line: string): { readonly single: boolean } | null {
  const match = /^ {0,3}\$\$/.exec(line)
  if (match === null) return null
  const after = line.slice(match[0].length)
  if (after.startsWith('$')) return null
  const pairs: number[] = []
  let at = after.indexOf('$$')
  while (at !== -1) {
    pairs.push(at)
    at = after.indexOf('$$', at + 2)
  }
  if (pairs.length > 1) return null
  if (pairs.length === 1) {
    const closeAt = pairs[0]!
    if (after.slice(closeAt + 2).trim() === '') return { single: true }
  }
  return { single: false }
}

function hasMathBlockClose(line: string): boolean {
  const end = line.trimEnd()
  if (end.endsWith('$$')) return end.lastIndexOf('$$') >= 0
  return line.indexOf('$$') !== -1
}

function collectTreeRanges(state: EditorState, names: ReadonlySet<string>): PromptSourceRange[] {
  const doc = state.doc
  const ranges: PromptSourceRange[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (!names.has(node.name)) return
      const range = lineRangeFor(doc, node.from, node.to)
      if (range !== null) ranges.push(range)
    },
  })
  return ranges
}

interface TreeBlockCollection {
  readonly blocks: PromptWidgetSpec[]
  readonly opaqueRanges: PromptSourceRange[]
}

function collectTreeBlocks(state: EditorState): TreeBlockCollection {
  const doc = state.doc
  const blocks: PromptWidgetSpec[] = []
  const opaqueRanges: PromptSourceRange[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'FencedCode' && node.name !== 'Table') return
      const range = lineRangeFor(doc, node.from, node.to)
      if (range === null) return false
      if (node.name === 'FencedCode') opaqueRanges.push(range)
      let ancestor = node.node.parent
      while (ancestor !== null) {
        if (ancestor.name === 'ListItem') return false
        ancestor = ancestor.parent
      }
      blocks.push({
        ...range,
        kind: node.name === 'FencedCode' ? 'fence' : 'table',
        source: doc.sliceString(range.from, range.to),
      })
      return false
    },
  })
  // List items keep their line semantics; math/image line scanners must not
  // turn indented continuation lines inside them into detached block widgets.
  opaqueRanges.push(...collectTreeRanges(state, new Set(['ListItem'])))
  return { blocks, opaqueRanges }
}

function collectMathBlocks(doc: Text, blocked: readonly PromptSourceRange[]): PromptWidgetSpec[] {
  const specs: PromptWidgetSpec[] = []
  const lineCount = doc.lines
  let index = 1
  while (index <= lineCount) {
    const line = doc.line(index)
    if (coveredBy(blocked, line.from, line.to) || coveredBy(specs, line.from, line.to)) {
      index++
      continue
    }
    const start = matchMathBlockStart(line.text)
    if (start === null) {
      index++
      continue
    }
    let endLineNumber = index
    if (!start.single) {
      let probe = index + 1
      while (probe <= lineCount && !hasMathBlockClose(doc.line(probe).text)) probe++
      endLineNumber = probe <= lineCount ? probe : lineCount
    }
    const endLine = doc.line(endLineNumber)
    const source = doc.sliceString(line.from, endLine.to)
    const nodes = parseMarkdown(source)
    if (nodes.length === 1 && nodes[0]?.type === 'math_block') {
      specs.push({ from: line.from, to: endLine.to, kind: 'math', source })
      index = endLineNumber + 1
      continue
    }
    index++
  }
  return specs
}

function collectStandaloneImageBlocks(
  doc: Text,
  blocked: readonly PromptSourceRange[],
): PromptWidgetSpec[] {
  const specs: PromptWidgetSpec[] = []
  const imageLine = /^\s*!\[[^\]]*\]\([^)\n]+\)\s*$/
  for (let number = 1; number <= doc.lines; number++) {
    const line = doc.line(number)
    if (coveredBy(blocked, line.from, line.to) || coveredBy(specs, line.from, line.to)) continue
    if (!imageLine.test(line.text)) continue
    const source = doc.sliceString(line.from, line.to)
    const nodes = parseMarkdown(source.trim())
    const node = nodes[0]
    if (
      nodes.length === 1 &&
      node?.type === 'paragraph' &&
      node.children.length === 1 &&
      node.children[0]?.type === 'image'
    ) {
      specs.push({ from: line.from, to: line.to, kind: 'image-block', source })
    }
  }
  return specs
}

function collectInlineImages(
  state: EditorState,
  blocks: readonly PromptWidgetSpec[],
): PromptWidgetSpec[] {
  const doc = state.doc
  const specs: PromptWidgetSpec[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'Image') return
      if (fullyInside(blocks, node.from, node.to)) return false
      const source = doc.sliceString(node.from, node.to)
      const parsed = parseInline(source)
      const image = parsed.length === 1 ? parsed[0] : undefined
      if (image?.type !== 'image') return false
      specs.push({
        from: node.from,
        to: node.to,
        kind: 'image-inline',
        source,
        image: { src: image.src, alt: image.alt },
      })
      return false
    },
  })
  return specs
}

export function collectPromptWidgets(state: EditorState): readonly PromptWidgetSpec[] {
  const doc = state.doc
  const tree = collectTreeBlocks(state)
  const blocked = [...tree.blocks, ...tree.opaqueRanges]
  const mathBlocks = collectMathBlocks(doc, blocked)
  const imageBlocks = collectStandaloneImageBlocks(doc, [...blocked, ...mathBlocks])
  const blocks = [...tree.blocks, ...mathBlocks, ...imageBlocks]
  const inlineImages = collectInlineImages(state, blocks)
  const sorted = [...blocks, ...inlineImages].sort((a, b) => a.from - b.from || b.to - a.to)
  const result: PromptWidgetSpec[] = []
  let lastEnd = -1
  for (const spec of sorted) {
    if (spec.to <= spec.from || spec.from < lastEnd) continue
    result.push(spec)
    lastEnd = spec.to
  }
  return result
}

export function promptWidgetDecoration(
  spec: PromptWidgetSpec,
  getServices: () => InstantiationService | null,
): Range<Decoration> {
  if (spec.kind === 'image-inline') {
    return Decoration.replace({ widget: new PromptInlineImageWidget(spec, getServices) }).range(
      spec.from,
      spec.to,
    )
  }
  return Decoration.replace({
    widget: new PromptBlockWidget(spec, getServices),
    block: true,
  }).range(spec.from, spec.to)
}
