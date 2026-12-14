/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { PromptRef } from '../../../../services/acp/promptRef.js'
import {
  addPromptRef,
  promptRefField,
  readPromptRefs,
  replacePromptRefs,
} from '../promptRefField.js'

const REF: PromptRef = {
  id: 'ref-1',
  kind: 'file',
  label: 'src/a.ts',
  uri: 'file:///workspace/src/a.ts',
}
const DISPLAY = '@src/a.ts'

function insertRef(state: EditorState): EditorState {
  return state.update({
    changes: { from: 0, insert: `${DISPLAY} ` },
    effects: addPromptRef.of({ ref: REF, from: 0, to: DISPLAY.length, snapshot: DISPLAY }),
    userEvent: 'input.complete',
  }).state
}

describe('promptRefField', () => {
  it('tracks an inserted pill and maps it across a following edit', () => {
    let state = EditorState.create({ doc: '', extensions: [promptRefField] })
    state = insertRef(state)
    expect(readPromptRefs(state)).toEqual([
      { ref: REF, from: 0, to: DISPLAY.length, snapshot: DISPLAY },
    ])

    state = state.update({
      changes: { from: state.doc.length, insert: 'more' },
      userEvent: 'input.type',
    }).state
    expect(readPromptRefs(state)).toHaveLength(1)
  })

  it('drops a pill edited inside its display text', () => {
    let state = EditorState.create({ doc: '', extensions: [promptRefField] })
    state = insertRef(state)
    state = state.update({
      changes: { from: 2, insert: 'X' },
      userEvent: 'input.type',
    }).state
    expect(readPromptRefs(state)).toEqual([])
  })

  it('suspends on undo and remounts on redo', () => {
    let state = EditorState.create({ doc: '', extensions: [promptRefField] })
    state = insertRef(state)
    const inserted = state.doc.toString()

    state = state.update({
      changes: { from: 0, to: inserted.length },
      userEvent: 'undo',
    }).state
    expect(readPromptRefs(state)).toEqual([])

    state = state.update({
      changes: { from: 0, insert: inserted },
      userEvent: 'redo',
    }).state
    expect(readPromptRefs(state)).toEqual([
      { ref: REF, from: 0, to: DISPLAY.length, snapshot: DISPLAY },
    ])
  })

  it('replaces and clears all pills through the effect', () => {
    let state = EditorState.create({ doc: `${DISPLAY} `, extensions: [promptRefField] })
    state = state.update({
      effects: replacePromptRefs.of([{ ref: REF, from: 0, to: DISPLAY.length, snapshot: DISPLAY }]),
    }).state
    expect(readPromptRefs(state)).toHaveLength(1)

    state = state.update({ effects: replacePromptRefs.of(null) }).state
    expect(readPromptRefs(state)).toEqual([])
  })

  it('deletes the orphaned display text after a user edit breaks a pill', async () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      state: EditorState.create({ doc: `${DISPLAY} rest`, extensions: [promptRefField] }),
      parent,
    })
    try {
      view.dispatch({
        effects: addPromptRef.of({ ref: REF, from: 0, to: DISPLAY.length, snapshot: DISPLAY }),
      })
      view.dispatch({
        changes: { from: 2, insert: 'X' },
        userEvent: 'input.type',
      })
      expect(readPromptRefs(view.state)).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(view.state.doc.toString()).toBe(' rest')
    } finally {
      view.destroy()
      parent.remove()
    }
  })
})
