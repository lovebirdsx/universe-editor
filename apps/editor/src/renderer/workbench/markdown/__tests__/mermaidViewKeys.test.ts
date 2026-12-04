/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Expanded Mermaid viewer — pure Vim-style key resolution.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  INITIAL_MERMAID_VIEW_STATE,
  MERMAID_PAN_STEP,
  reduceMermaidViewKey,
  type MermaidViewKeyState,
} from '../mermaidViewKeys.js'

function run(keys: readonly string[]): {
  readonly commands: unknown[]
  readonly handled: boolean[]
} {
  let state: MermaidViewKeyState = INITIAL_MERMAID_VIEW_STATE
  const commands: unknown[] = []
  const handled: boolean[] = []
  for (const key of keys) {
    const result = reduceMermaidViewKey(state, key)
    state = result.state
    handled.push(result.handled)
    if (result.command !== undefined) commands.push(result.command)
  }
  return { commands, handled }
}

describe('reduceMermaidViewKey', () => {
  it('maps zoom keys and count prefixes', () => {
    expect(run(['i']).commands).toEqual([{ type: 'zoomIn', count: 1 }])
    expect(run(['+']).commands).toEqual([{ type: 'zoomIn', count: 1 }])
    expect(run(['=']).commands).toEqual([{ type: 'zoomIn', count: 1 }])
    expect(run(['3', 'i']).commands).toEqual([{ type: 'zoomIn', count: 3 }])
    expect(run(['o']).commands).toEqual([{ type: 'zoomOut', count: 1 }])
    expect(run(['-']).commands).toEqual([{ type: 'zoomOut', count: 1 }])
    expect(run(['2', 'o']).commands).toEqual([{ type: 'zoomOut', count: 2 }])
  })

  it('resets with r or a bare 0', () => {
    expect(run(['r']).commands).toEqual([{ type: 'reset' }])
    expect(run(['0']).commands).toEqual([{ type: 'reset' }])
  })

  it('extends a count with a trailing 0', () => {
    expect(run(['3', '0', 'j']).commands).toEqual([
      { type: 'pan', dx: 0, dy: -MERMAID_PAN_STEP * 30 },
    ])
  })

  it('maps h/j/k/l to viewport pan steps', () => {
    expect(run(['h']).commands).toEqual([{ type: 'pan', dx: MERMAID_PAN_STEP, dy: 0 }])
    expect(run(['j']).commands).toEqual([{ type: 'pan', dx: 0, dy: -MERMAID_PAN_STEP }])
    expect(run(['k']).commands).toEqual([{ type: 'pan', dx: 0, dy: MERMAID_PAN_STEP }])
    expect(run(['l']).commands).toEqual([{ type: 'pan', dx: -MERMAID_PAN_STEP, dy: 0 }])
    expect(run(['2', 'l']).commands).toEqual([{ type: 'pan', dx: -MERMAID_PAN_STEP * 2, dy: 0 }])
  })

  it('maps d/u to half-viewport pan', () => {
    expect(run(['d']).commands).toEqual([{ type: 'panHalfViewport', dir: -1, count: 1 }])
    expect(run(['u']).commands).toEqual([{ type: 'panHalfViewport', dir: 1, count: 1 }])
    expect(run(['4', 'd']).commands).toEqual([{ type: 'panHalfViewport', dir: -1, count: 4 }])
  })

  it('closes with q or Escape', () => {
    expect(run(['q']).commands).toEqual([{ type: 'close' }])
    expect(run(['Escape']).commands).toEqual([{ type: 'close' }])
  })

  it('normalizes uppercase letters', () => {
    expect(run(['I']).commands).toEqual([{ type: 'zoomIn', count: 1 }])
    expect(run(['J']).commands).toEqual([{ type: 'pan', dx: 0, dy: -MERMAID_PAN_STEP }])
  })

  it('resets an unfinished count on an unhandled key', () => {
    const { commands, handled } = run(['3', 'x', 'j'])
    expect(handled).toEqual([true, false, true])
    expect(commands).toEqual([{ type: 'pan', dx: 0, dy: -MERMAID_PAN_STEP }])
  })
})
