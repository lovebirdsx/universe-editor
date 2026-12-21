/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import { AcpChatViewStateCache } from '../acpChatViewStateCache.js'
import type { MermaidViewSnapshot } from '../acpMermaidViewState.js'

const IDENTITY = { scale: 1, x: 0, y: 0 } as const

function snapshot(overrides: Partial<MermaidViewSnapshot> = {}): MermaidViewSnapshot {
  return {
    source: 'graph TD; A-->B',
    inline: { scale: 2, x: 12, y: -8 },
    expanded: false,
    subgraphs: [],
    ...overrides,
  }
}

afterEach(() => AcpChatViewStateCache._resetForTests())

describe('ACP Mermaid view state', () => {
  it('restores only for the same source and normalizes stored values', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    store.write('fence', snapshot({ expanded: true, overlay: { scale: 3, x: 4, y: 5 } }))

    expect(store.read('fence', 'graph TD; A-->B')).toEqual(
      snapshot({ expanded: true, overlay: { scale: 3, x: 4, y: 5 } }),
    )
    expect(store.read('fence', 'graph TD; A-->C')).toBeUndefined()
    expect(store.hasExpandedView()).toBe(false)

    store.write('closed', snapshot({ expanded: false, overlay: { scale: 3, x: 4, y: 5 } }))
    expect(store.read('closed', 'graph TD; A-->B')).toEqual(snapshot())
  })

  it('keeps diagrams and editor presentations independent within a session', () => {
    const left = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const right = AcpChatViewStateCache.mermaidViewState('s1', 'g2:input')
    left.write('same', snapshot({ inline: { scale: 2, x: 1, y: 1 } }))
    left.write('other', snapshot({ inline: { scale: 3, x: 2, y: 2 } }))
    right.write('same', snapshot({ inline: { scale: 4, x: 3, y: 3 } }))

    expect(left.read('same', 'graph TD; A-->B')?.inline).toEqual({ scale: 2, x: 1, y: 1 })
    expect(left.read('other', 'graph TD; A-->B')?.inline).toEqual({ scale: 3, x: 2, y: 2 })
    expect(right.read('same', 'graph TD; A-->B')?.inline).toEqual({ scale: 4, x: 3, y: 3 })
  })

  it('does not let scroll-state saves replace diagram views', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    store.write('fence', snapshot())
    AcpChatViewStateCache.save('s1', { scrollTop: 240, stuck: false, focusedKey: 'm:1' })

    expect(store.read('fence', 'graph TD; A-->B')?.inline).toEqual({ scale: 2, x: 12, y: -8 })
  })

  it('clears with the session and refuses writes from handles that outlived it', () => {
    const stale = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    stale.write('fence', snapshot())
    AcpChatViewStateCache.clear('s1')
    stale.write('late', snapshot())

    const fresh = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    expect(fresh.read('fence', 'graph TD; A-->B')).toBeUndefined()
    expect(fresh.read('late', 'graph TD; A-->B')).toBeUndefined()
  })

  it('reports an expanded viewer until it is closed', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    expect(store.hasExpandedView()).toBe(false)
    store.write('fence', snapshot({ expanded: true }))
    expect(store.hasExpandedView()).toBe(true)
    store.write('fence', snapshot({ expanded: false }))
    expect(store.hasExpandedView()).toBe(false)
  })

  it('tracks only expanded viewers that are actually mounted', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    store.write('fence', snapshot({ expanded: true }))
    expect(store.hasMountedExpandedView()).toBe(false)

    const release = store.markExpandedMounted()
    expect(store.hasMountedExpandedView()).toBe(true)
    release()
    expect(store.hasMountedExpandedView()).toBe(false)
    release()
    expect(store.hasMountedExpandedView()).toBe(false)

    store.markExpandedMounted()
    AcpChatViewStateCache.clear('s1')
    expect(store.hasMountedExpandedView()).toBe(false)
  })

  it('evicts old views and sessions and invalidates their handles', () => {
    const session = AcpChatViewStateCache.mermaidViewState('s1', 'view:0')
    for (let i = 1; i < 9; i++) AcpChatViewStateCache.mermaidViewState('s1', `view:${i}`)
    session.write('fence', snapshot())
    expect(
      AcpChatViewStateCache.mermaidViewState('s1', 'view:0').read('fence', 'graph TD; A-->B'),
    ).toBeUndefined()

    const oldSession = AcpChatViewStateCache.mermaidViewState('old', 'view:0')
    for (let i = 0; i < 16; i++) AcpChatViewStateCache.mermaidViewState(`s${i}`, 'view:0')
    oldSession.write('fence', snapshot())
    expect(
      AcpChatViewStateCache.mermaidViewState('old', 'view:0').read('fence', 'graph TD; A-->B'),
    ).toBeUndefined()
  })

  it('bounds the number of diagrams kept for one view', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    for (let i = 0; i < 130; i++) store.write(`fence:${i}`, snapshot())

    expect(store.read('fence:0', 'graph TD; A-->B')).toBeUndefined()
    expect(store.read('fence:1', 'graph TD; A-->B')).toBeUndefined()
    expect(store.read('fence:129', 'graph TD; A-->B')).toBeDefined()
  })

  it('rejects non-finite transforms instead of poisoning the viewport', () => {
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    store.write('fence', snapshot({ inline: { scale: Number.NaN, x: 0, y: 0 } }))
    expect(store.read('fence', 'graph TD; A-->B')).toBeUndefined()
    store.write('fence', snapshot({ inline: IDENTITY }))
    expect(store.read('fence', 'graph TD; A-->B')?.inline).toEqual(IDENTITY)
  })
})
