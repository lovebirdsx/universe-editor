/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { history } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { PromptVimAdapter, promptVimCursorExtension } from '../promptVimAdapter.js'

const mounted: { view: EditorView; adapter: PromptVimAdapter }[] = []

function mount(doc: string): { view: EditorView; adapter: PromptVimAdapter } {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [history(), promptVimCursorExtension] }),
    parent,
  })
  const adapter = new PromptVimAdapter(view)
  mounted.push({ view, adapter })
  return { view, adapter }
}

afterEach(() => {
  for (const { view, adapter } of mounted.splice(0)) {
    adapter.dispose()
    view.destroy()
  }
  document.body.replaceChildren()
})

describe('PromptVimAdapter', () => {
  it('exposes 1-based lines and Monaco ranges', () => {
    const { adapter } = mount('alpha\nbeta\ngamma')
    expect(adapter.getLineCount()).toBe(3)
    expect(adapter.getLineContent(2)).toBe('beta')
    expect(adapter.getLineContent(99)).toBe('')
    expect(adapter.getEOL()).toBe('\n')
    expect(
      adapter.getValueInRange({
        startLineNumber: 2,
        startColumn: 1,
        endLineNumber: 2,
        endColumn: 5,
      }),
    ).toBe('beta')
    expect(
      adapter.getValueInRange({
        startLineNumber: 1,
        startColumn: 4,
        endLineNumber: 2,
        endColumn: 3,
      }),
    ).toBe('ha\nbe')
  })

  it('round-trips positions and keeps selection direction', () => {
    const { adapter } = mount('one\ntwo\nthree')
    adapter.setPosition({ lineNumber: 2, column: 3 })
    expect(adapter.getSelections()?.[0]).toMatchObject({
      selectionStartLineNumber: 2,
      selectionStartColumn: 3,
      positionLineNumber: 2,
      positionColumn: 3,
    })

    adapter.setSelections([
      {
        selectionStartLineNumber: 3,
        selectionStartColumn: 4,
        positionLineNumber: 2,
        positionColumn: 2,
      },
    ])
    expect(adapter.getSelections()?.[0]).toMatchObject({
      startLineNumber: 2,
      startColumn: 2,
      endLineNumber: 3,
      endColumn: 4,
      selectionStartLineNumber: 3,
      selectionStartColumn: 4,
      positionLineNumber: 2,
      positionColumn: 2,
    })
  })

  it('applies Monaco edits and undoes them through trigger', () => {
    const { adapter } = mount('alpha\nbeta')
    expect(
      adapter.executeEdits('vim', [
        {
          range: {
            startLineNumber: 1,
            startColumn: 1,
            endLineNumber: 1,
            endColumn: 6,
          },
          text: 'ALPHA',
        },
      ]),
    ).toBe(true)
    expect(adapter.getLineContent(1)).toBe('ALPHA')

    adapter.trigger('vim', 'undo', null)
    expect(adapter.getLineContent(1)).toBe('alpha')
    adapter.trigger('vim', 'redo', null)
    expect(adapter.getLineContent(1)).toBe('ALPHA')
  })

  it('runs several edits in one transaction', () => {
    const { adapter } = mount('a\nb\nc')
    adapter.executeEdits('vim', [
      {
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 },
        text: 'A',
      },
      {
        range: { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 2 },
        text: 'C',
      },
    ])
    expect(adapter.getLineContent(1)).toBe('A')
    expect(adapter.getLineContent(3)).toBe('C')
    adapter.trigger('vim', 'undo', null)
    expect(adapter.getLineContent(1)).toBe('a')
    expect(adapter.getLineContent(3)).toBe('c')
  })

  it('reports the model through the editor contract', () => {
    const { adapter } = mount('text')
    expect(adapter.getModel()).toBe(adapter)
    expect(adapter.getVisibleRanges().length).toBeGreaterThan(0)
  })

  it('implements the editor actions Vim triggers for line edits', () => {
    const after = mount('  foo')
    after.adapter.setPosition({ lineNumber: 1, column: 6 })
    after.adapter.trigger('vim', 'editor.action.insertLineAfter', null)
    expect(after.view.state.doc.toString()).toBe('  foo\n  ')
    expect(after.adapter.getSelections()?.[0]).toMatchObject({
      positionLineNumber: 2,
      positionColumn: 3,
    })

    const before = mount('  foo')
    before.adapter.trigger('vim', 'editor.action.insertLineBefore', null)
    expect(before.view.state.doc.toString()).toBe('  \n  foo')
    expect(before.adapter.getSelections()?.[0]).toMatchObject({
      positionLineNumber: 1,
      positionColumn: 3,
    })
  })

  it('implements indent/outdent, delete and type triggers', () => {
    const { view, adapter } = mount('foo\nbar')
    adapter.setSelections([
      {
        selectionStartLineNumber: 1,
        selectionStartColumn: 2,
        positionLineNumber: 2,
        positionColumn: 3,
      },
    ])
    const unit = ' '.repeat(view.state.tabSize)
    adapter.trigger('vim', 'editor.action.indentLines', null)
    expect(view.state.doc.toString()).toBe(`${unit}foo\n${unit}bar`)
    adapter.trigger('vim', 'editor.action.outdentLines', null)
    expect(view.state.doc.toString()).toBe('foo\nbar')

    const del = mount('hello')
    del.adapter.setPosition({ lineNumber: 1, column: 6 })
    del.adapter.trigger('keyboard', 'deleteLeft', null)
    expect(del.view.state.doc.toString()).toBe('hell')
    del.adapter.trigger('keyboard', 'deleteRight', null)
    expect(del.view.state.doc.toString()).toBe('hell')

    const typed = mount('abc')
    typed.adapter.setPosition({ lineNumber: 1, column: 2 })
    typed.adapter.trigger('keyboard', 'type', { text: 'XY' })
    expect(typed.view.state.doc.toString()).toBe('aXYbc')
    expect(typed.adapter.getSelections()?.[0]).toMatchObject({ positionColumn: 4 })
  })

  it('merges duplicate insertions at one offset into one edit', () => {
    const { view, adapter } = mount('ab')
    adapter.executeEdits('vim', [
      {
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
        text: 'X',
      },
      {
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
        text: 'Y',
      },
    ])
    expect(view.state.doc.toString()).toBe('XYab')
  })

  it('keeps the Vim block cursor class through CM6 state resets and attr updates', () => {
    const { view, adapter } = mount('hello')
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(false)

    adapter.updateOptions({ cursorStyle: 'block' })
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(true)

    view.dispatch({ selection: { anchor: 1 } })
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(true)

    adapter.updateOptions({ cursorStyle: 'line' })
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(false)

    adapter.updateOptions({ cursorStyle: 'block' })
    view.setState(
      EditorState.create({ doc: '', extensions: [history(), promptVimCursorExtension] }),
    )
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(false)
    adapter.notifyContentChanged()
    expect(view.dom.classList.contains('acp-prompt-vim-cursor-block')).toBe(true)
  })
})
