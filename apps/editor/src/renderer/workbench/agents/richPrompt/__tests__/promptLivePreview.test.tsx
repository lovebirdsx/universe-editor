/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { waitFor } from '@testing-library/react'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { collectPromptWidgets } from '../promptBlockWidgets.js'
import {
  promptLivePreview,
  refreshPromptPreview,
  setPromptComposing,
} from '../promptLivePreview.js'

const mounted: EditorView[] = []

function mount(doc: string, anchor = 0): { view: EditorView; parent: HTMLElement } {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [markdown({ base: markdownLanguage, addKeymap: false }), promptLivePreview],
    }),
    parent,
  })
  mounted.push(view)
  return { view, parent }
}

function widget(parent: HTMLElement, kind: string): HTMLElement | null {
  return parent.querySelector<HTMLElement>(`.acp-prompt-md-block[data-prompt-block-kind="${kind}"]`)
}

afterEach(() => {
  for (const view of mounted.splice(0)) view.destroy()
  document.body.replaceChildren()
})

describe('promptLivePreview', () => {
  it('paints headings and hides their markers away from the selection', () => {
    const { parent } = mount('# Title\n\nbody', 11)
    const heading = parent.querySelector('.cm-line.acp-prompt-md-h1')
    expect(heading).not.toBeNull()
    expect(heading?.textContent).toBe('Title')
  })

  it('reveals heading markers when the selection touches the line', () => {
    const { parent } = mount('# Title\n\nbody', 3)
    const heading = parent.querySelector('.cm-line.acp-prompt-md-h1')
    expect(heading?.textContent).toContain('#')
  })

  it('styles emphasis and hides the inline markers', () => {
    const { parent } = mount('**bold** and *italic* and ~~gone~~\n\nplain', 41)
    expect(parent.querySelector('.acp-prompt-md-strong')?.textContent).toBe('bold')
    expect(parent.querySelector('.acp-prompt-md-em')?.textContent).toBe('italic')
    expect(parent.querySelector('.acp-prompt-md-strike')?.textContent).toBe('gone')
    const lineText = parent.querySelector('.cm-line')?.textContent ?? ''
    expect(lineText).not.toContain('**')
    expect(lineText).not.toContain('~~')
    expect(lineText).toContain('bold and italic and gone')
  })

  it('reveals inline markers when the selection is inside the node', () => {
    const { parent } = mount('**bold**', 3)
    expect(parent.querySelector('.cm-line')?.textContent).toContain('**')
  })

  it('paints list, task and quote lines', () => {
    const doc = ['- item', '', '- [x] done', '', '> quote', '', 'after'].join('\n')
    const { parent } = mount(doc, doc.length)
    expect(parent.querySelector('.cm-line.acp-prompt-md-bullet')).not.toBeNull()
    expect(parent.querySelector('.cm-line.acp-prompt-md-task-done')).not.toBeNull()
    expect(parent.querySelector('.cm-line.acp-prompt-md-blockquote')).not.toBeNull()
  })

  it('does not indent a lone list marker before whitespace', () => {
    for (const marker of ['*', '-', '+', '1.']) {
      const { parent } = mount(marker, marker.length)
      const line = parent.querySelector('.cm-line')
      expect(line?.textContent).toBe(marker)
      expect(line?.className).not.toContain('acp-prompt-md-list-')
      expect(line?.className).not.toContain('acp-prompt-md-bullet')
    }
  })

  it('previews a list once the marker is followed by whitespace', () => {
    const { parent } = mount('* ', 2)
    expect(parent.querySelector('.cm-line.acp-prompt-md-list-1')).not.toBeNull()
  })

  it('keeps list markers rendered while editing and shares the rendered indentation', () => {
    const doc = ['- item', '  - nested', '', 'after'].join('\n')
    const { view, parent } = mount(doc, doc.length)
    const lines = () => Array.from(parent.querySelectorAll<HTMLElement>('.cm-line'))
    const first = () => lines()[0]!
    const second = () => lines()[1]!

    expect(first().classList.contains('acp-prompt-md-bullet')).toBe(true)
    expect(first().textContent).toBe('item')
    expect(second().classList.contains('acp-prompt-md-list-2')).toBe(true)
    expect(second().classList.contains('acp-prompt-md-bullet')).toBe(true)
    expect(second().textContent).toBe('nested')
    const renderedIndent = second().style.getPropertyValue('--acp-prompt-list-indent')

    view.dispatch({ selection: { anchor: doc.indexOf('nested') } })
    expect(first().classList.contains('acp-prompt-md-bullet')).toBe(true)
    expect(second().classList.contains('acp-prompt-md-bullet')).toBe(true)
    expect(second().classList.contains('acp-prompt-md-list-editing')).toBe(false)
    expect(second().textContent).toBe('nested')
    expect(second().style.getPropertyValue('--acp-prompt-list-indent')).toBe(renderedIndent)

    view.dispatch({ selection: { anchor: doc.indexOf('item') } })
    expect(first().classList.contains('acp-prompt-md-bullet')).toBe(true)
    expect(first().textContent).toBe('item')
    expect(first().style.getPropertyValue('--acp-prompt-list-marker-width')).toContain(
      '--md-list-padding',
    )
  })

  it('paints hierarchical ordered labels and recalculates them on edits', () => {
    const doc = ['1. one', '   1. sub one', '      1. deep', '   1. sub two', '1. two'].join('\n')
    const { view, parent } = mount(doc, doc.length)
    const labels = () =>
      Array.from(parent.querySelectorAll<HTMLElement>('.cm-line.acp-prompt-md-ordered')).map(
        (line) => line.getAttribute('data-acp-prompt-list-label'),
      )

    expect(labels()).toEqual(['1.', 'a.', 'i.', 'b.', '2.'])
    expect(parent.querySelector('.cm-line')?.textContent).toBe('one')

    view.dispatch({ changes: { from: 0, insert: '1. zero\n' } })
    expect(labels()).toEqual(['1.', '2.', 'a.', 'i.', 'b.', '3.'])
  })

  it('keeps the task checkbox rendered while its line is being edited', () => {
    const doc = '- [ ] task\n\nafter'
    const { view, parent } = mount(doc, doc.length)
    const taskLine = () => parent.querySelector<HTMLElement>('.cm-line')
    expect(taskLine()?.classList.contains('acp-prompt-md-task-todo')).toBe(true)
    expect(taskLine()?.textContent).toBe('task')

    view.dispatch({ selection: { anchor: doc.indexOf('task') } })
    expect(taskLine()?.classList.contains('acp-prompt-md-task-todo')).toBe(true)
    expect(taskLine()?.textContent).toBe('task')
    expect(taskLine()?.style.getPropertyValue('--acp-prompt-list-marker-width')).toContain(
      '--md-list-padding',
    )
  })

  it('renders fenced code and tables with MarkdownView block widgets', async () => {
    const doc = [
      '```ts',
      'const x = 1',
      '```',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      'after',
    ].join('\n')
    const { parent } = mount(doc, doc.length)

    const fence = widget(parent, 'fence')
    const table = widget(parent, 'table')
    expect(fence).not.toBeNull()
    expect(table).not.toBeNull()
    expect(parent.querySelector('.cm-line.acp-prompt-md-code-line')).toBeNull()
    expect(parent.querySelector('.cm-line.acp-prompt-md-table-line')).toBeNull()

    await waitFor(() => expect(fence?.textContent).toContain('const x = 1'))
    await waitFor(() => expect(table?.querySelector('table')).not.toBeNull())
    expect(table?.textContent).toContain('a')
    expect(fence?.querySelector('[data-testid="acp-prompt-markdown-block"]')).not.toBeNull()
  })

  it('reveals the raw source when the selection enters a block widget', async () => {
    const doc = ['```ts', 'const x = 1', '```', '', '| a | b |', '| - | - |', '', 'after'].join(
      '\n',
    )
    const { view, parent } = mount(doc, doc.length)
    expect(widget(parent, 'fence')).not.toBeNull()
    expect(widget(parent, 'table')).not.toBeNull()

    view.dispatch({ selection: { anchor: doc.indexOf('```ts') + 1 } })
    await waitFor(() => expect(widget(parent, 'fence')).toBeNull())
    expect(parent.querySelector('.cm-line.acp-prompt-md-code-line')).not.toBeNull()
    expect(parent.querySelector('.cm-line.acp-prompt-md-code-line')?.textContent).toContain('```')

    view.dispatch({ selection: { anchor: doc.indexOf('| a | b |') + 1 } })
    await waitFor(() => expect(widget(parent, 'table')).toBeNull())
    expect(parent.querySelector('.cm-line.acp-prompt-md-table-line')).not.toBeNull()
  })

  it('renders block math through MarkdownView and reveals source on selection', async () => {
    const doc = ['$$', 'x^2', '$$', '', 'after'].join('\n')
    const { view, parent } = mount(doc, doc.length)
    const host = widget(parent, 'math')
    expect(host).not.toBeNull()
    await waitFor(() => {
      expect(host?.querySelector('[data-testid="md-math-block"]')).not.toBeNull()
    })

    view.dispatch({ selection: { anchor: doc.indexOf('$$') + 1 } })
    await waitFor(() => expect(widget(parent, 'math')).toBeNull())
    expect(parent.querySelectorAll('.cm-line.acp-prompt-md-math-line').length).toBe(3)
  })

  it('renders standalone and inline images as widgets and reveals their source when touched', async () => {
    const standalone = '![chart](https://example.com/chart.png)\n\nafter'
    const first = mount(standalone, standalone.length)
    const imageBlock = widget(first.parent, 'image-block')
    expect(imageBlock).not.toBeNull()
    await waitFor(() => {
      const img = imageBlock?.querySelector('img')
      expect(img?.getAttribute('src')).toBe('https://example.com/chart.png')
      expect(img?.getAttribute('alt')).toBe('chart')
    })

    const inlineDoc = 'prefix ![icon](https://example.com/icon.png) suffix\n\nafter'
    const second = mount(inlineDoc, inlineDoc.length)
    const inlineHost = second.parent.querySelector('.acp-prompt-md-inline-image')
    expect(inlineHost).not.toBeNull()
    expect(second.parent.querySelector('.cm-line')?.textContent).toContain('prefix')
    expect(second.parent.querySelector('.cm-line')?.textContent).not.toContain('![')
    await waitFor(() => {
      expect(inlineHost?.querySelector('img')?.getAttribute('src')).toBe(
        'https://example.com/icon.png',
      )
    })

    second.view.dispatch({ selection: { anchor: inlineDoc.indexOf('![') + 2 } })
    await waitFor(() =>
      expect(second.parent.querySelector('.acp-prompt-md-inline-image')).toBeNull(),
    )
    expect(second.parent.querySelector('.cm-line')?.textContent).toContain('![icon]')
  })

  it('moves the selection into the block when a widget is clicked', async () => {
    const doc = ['```ts', 'const x = 1', '```', '', 'after'].join('\n')
    const { view, parent } = mount(doc, doc.length)
    const host = widget(parent, 'fence')
    expect(host).not.toBeNull()
    await waitFor(() => expect(host?.querySelector('button')).not.toBeNull())
    host?.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(widget(parent, 'fence')).not.toBeNull()
    expect(view.state.selection.main.head).toBe(doc.length)

    view.dispatch({ changes: { from: 0, insert: 'intro\n\n' } })
    const shiftedDoc = view.state.doc.toString()
    const fenceStart = shiftedDoc.indexOf('```ts')
    const shifted = widget(parent, 'fence')
    expect(shifted).not.toBeNull()
    shifted?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await waitFor(() => expect(widget(parent, 'fence')).toBeNull())
    const head = view.state.selection.main.head
    expect(head).toBeGreaterThanOrEqual(fenceStart)
    expect(head).toBeLessThanOrEqual(shiftedDoc.indexOf('```', fenceStart + 3) + 3)
    expect(parent.querySelector('.cm-line.acp-prompt-md-code-line')).not.toBeNull()
  })

  it('defers preview rebuilds during IME composition until the refresh effect', async () => {
    const doc = 'body\n\nplain'
    const { view, parent } = mount(doc, 0)
    view.dispatch({ effects: setPromptComposing.of(true) })
    view.dispatch({ changes: { from: doc.indexOf('plain'), insert: '# ' } })
    expect(parent.querySelector('.cm-line.acp-prompt-md-h1')).toBeNull()
    view.dispatch({ effects: [setPromptComposing.of(false), refreshPromptPreview.of(null)] })
    await waitFor(() => {
      const heading = parent.querySelector('.cm-line.acp-prompt-md-h1')
      expect(heading).not.toBeNull()
      expect(heading?.textContent).toBe('plain')
    })
  })

  it('collects block specs while leaving fenced code nested in list items to the list', () => {
    const state = EditorState.create({
      doc: ['- item', '', '  ```ts', '  x', '  ```'].join('\n'),
      extensions: [markdown({ base: markdownLanguage, addKeymap: false })],
    })
    expect(collectPromptWidgets(state)).toEqual([])
  })

  it('does not treat math or image lines inside fenced code as separate widgets', () => {
    const doc = ['```md', '$$', 'x', '$$', '![a](https://example.com/a.png)', '```'].join('\n')
    const state = EditorState.create({
      doc,
      extensions: [markdown({ base: markdownLanguage, addKeymap: false })],
    })
    const specs = collectPromptWidgets(state)
    expect(specs.map((spec) => spec.kind)).toEqual(['fence'])
    expect(specs[0]).toMatchObject({ from: 0, to: doc.length })
  })
})
