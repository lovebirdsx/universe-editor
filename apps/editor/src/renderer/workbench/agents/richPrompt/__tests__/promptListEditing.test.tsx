/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  backspacePromptList,
  continuePromptList,
  indentPromptList,
  promptListSelectionFilter,
} from '../promptListEditing.js'
import { analyzePromptLists } from '../promptLists.js'

const mounted: EditorView[] = []

function mount(
  doc: string,
  anchor = doc.length,
  extensions: readonly Extension[] = [],
): EditorView {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor },
      extensions: [markdown({ base: markdownLanguage, addKeymap: false }), ...extensions],
    }),
    parent,
  })
  mounted.push(view)
  return view
}

afterEach(() => {
  for (const view of mounted.splice(0)) view.destroy()
  document.body.replaceChildren()
})

describe('promptListEditing', () => {
  it('continues bullets and ordered lists with Shift+Enter, incrementing ordered markers', () => {
    const bullet = mount('- one')
    expect(continuePromptList(bullet)).toBe(true)
    expect(bullet.state.doc.toString()).toBe('- one\n- ')
    expect(bullet.state.selection.main.head).toBe(8)

    const ordered = mount('1. one')
    expect(continuePromptList(ordered)).toBe(true)
    expect(ordered.state.doc.toString()).toBe('1. one\n2. ')
    expect(ordered.state.selection.main.head).toBe(10)
  })

  it('continues nested ordered lists and keeps the hierarchy labels in sync', () => {
    const nested = mount('1. one\n   1. sub')
    expect(continuePromptList(nested)).toBe(true)
    expect(nested.state.doc.toString()).toBe('1. one\n   1. sub\n   2. ')
    expect(analyzePromptLists(nested.state).items.map((item) => item.orderedLabel)).toEqual([
      '1.',
      'a.',
      'b.',
    ])
  })

  it('continues task lists with an unchecked task marker', () => {
    const task = mount('- [x] task')
    expect(continuePromptList(task)).toBe(true)
    expect(task.state.doc.toString()).toBe('- [x] task\n- [ ] ')
  })

  it('exits or downgrades empty list items on Shift+Enter', () => {
    const top = mount('- ', 2)
    expect(continuePromptList(top)).toBe(true)
    expect(top.state.doc.toString()).toBe('')
    expect(top.state.selection.main.head).toBe(0)

    const nested = mount('- parent\n  - ')
    expect(continuePromptList(nested)).toBe(true)
    expect(nested.state.doc.toString()).toBe('- parent\n- ')
  })

  it('outdents or exits list items on Backspace at the visual line start', () => {
    const topEmpty = mount('- ', 2)
    expect(backspacePromptList(topEmpty)).toBe(true)
    expect(topEmpty.state.doc.toString()).toBe('')

    const nestedEmpty = mount('- parent\n  - ')
    expect(backspacePromptList(nestedEmpty)).toBe(true)
    expect(nestedEmpty.state.doc.toString()).toBe('- parent\n- ')

    const nestedText = mount('- parent\n  - child')
    const nestedHead = nestedText.state.doc.toString().indexOf('child')
    nestedText.dispatch({ selection: { anchor: nestedHead } })
    expect(backspacePromptList(nestedText)).toBe(true)
    expect(nestedText.state.doc.toString()).toBe('- parent\n- child')

    const topText = mount('- child', 2)
    expect(backspacePromptList(topText)).toBe(true)
    expect(topText.state.doc.toString()).toBe('child')
    expect(topText.state.selection.main.head).toBe(0)
  })

  it('indents and outdents list items with Tab / Shift+Tab', () => {
    const bullet = mount('- one\n- two', 10)
    expect(indentPromptList(bullet, false)).toBe(true)
    expect(bullet.state.doc.toString()).toBe('- one\n  - two')
    expect(indentPromptList(bullet, true)).toBe(true)
    expect(bullet.state.doc.toString()).toBe('- one\n- two')

    const ordered = mount('1. one\n2. two', 11)
    expect(indentPromptList(ordered, false)).toBe(true)
    expect(ordered.state.doc.toString()).toBe('1. one\n   2. two')
    expect(analyzePromptLists(ordered.state).items.map((item) => item.orderedLabel)).toEqual([
      '1.',
      'a.',
    ])
    expect(indentPromptList(ordered, true)).toBe(true)
    expect(ordered.state.doc.toString()).toBe('1. one\n2. two')
    expect(analyzePromptLists(ordered.state).items.map((item) => item.orderedLabel)).toEqual([
      '1.',
      '2.',
    ])
  })

  it('removes the marker on Shift+Tab when the item is already top-level', () => {
    const bullet = mount('- one')
    expect(indentPromptList(bullet, true)).toBe(true)
    expect(bullet.state.doc.toString()).toBe('one')
    expect(bullet.state.selection.main.head).toBe(3)

    const ordered = mount('2. two')
    expect(indentPromptList(ordered, true)).toBe(true)
    expect(ordered.state.doc.toString()).toBe('two')

    const task = mount('- [ ] task')
    expect(indentPromptList(task, true)).toBe(true)
    expect(task.state.doc.toString()).toBe('task')

    const empty = mount('- ', 2)
    expect(indentPromptList(empty, true)).toBe(true)
    expect(empty.state.doc.toString()).toBe('')

    const nested = mount('- parent\n  - child')
    expect(indentPromptList(nested, true)).toBe(true)
    expect(nested.state.doc.toString()).toBe('- parent\n- child')
    expect(indentPromptList(nested, true)).toBe(true)
    expect(nested.state.doc.toString()).toBe('- parent\nchild')
  })

  it('leaves non-list lines for the default Tab / Shift+Tab handlers', () => {
    const plain = mount('plain text')
    expect(indentPromptList(plain, false)).toBe(false)
    expect(indentPromptList(plain, true)).toBe(false)
  })

  it('keeps the caret out of an always-hidden list marker prefix', () => {
    const view = mount('- item', 2, [promptListSelectionFilter])
    expect(view.state.doc.toString()).toBe('- item')
    expect(view.state.selection.main.head).toBe(2)

    view.dispatch({ selection: { anchor: 0 } })
    expect(view.state.selection.main.head).toBe(2)

    view.dispatch({ selection: { anchor: 0, head: 6 } })
    expect(view.state.selection.main.anchor).toBe(0)
    expect(view.state.selection.main.head).toBe(6)

    const fenced = mount('```\n- code\n```', 0, [promptListSelectionFilter])
    fenced.dispatch({ selection: { anchor: 4 } })
    expect(fenced.state.selection.main.head).toBe(4)
  })
})
