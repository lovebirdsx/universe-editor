/*---------------------------------------------------------------------------------------------
 *  Tests for AcpChatViewStateCache — the per-session scroll/selection store that
 *  lets ChatScroll restore its view after an editor-tab or session switch.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it } from 'vitest'
import {
  AcpChatViewStateCache,
  type AcpChatScrollPersister,
  type AcpChatScrollSnapshot,
} from '../acpChatViewStateCache.js'

afterEach(() => AcpChatViewStateCache._resetForTests())

class FakePersister implements AcpChatScrollPersister {
  readonly store = new Map<string, AcpChatScrollSnapshot>()
  readonly saved: Array<{ sessionId: string; snapshot: AcpChatScrollSnapshot }> = []
  initialized = false
  private _release!: () => void
  readonly ready = new Promise<void>((resolve) => {
    this._release = resolve
  })
  initialize(): Promise<void> {
    this.initialized = true
    return this.ready
  }
  get(sessionId: string): AcpChatScrollSnapshot | undefined {
    return this.store.get(sessionId)
  }
  save(sessionId: string, snapshot: AcpChatScrollSnapshot): void {
    this.saved.push({ sessionId, snapshot })
    this.store.set(sessionId, snapshot)
  }
  release(): void {
    this._release()
  }
}

describe('AcpChatViewStateCache', () => {
  it('returns undefined for an unknown session', () => {
    expect(AcpChatViewStateCache.load('nope')).toBeUndefined()
  })

  it('round-trips saved state by session id', () => {
    AcpChatViewStateCache.save('s1', { scrollTop: 120, stuck: false, focusedKey: 'm:abc' })
    expect(AcpChatViewStateCache.load('s1')).toEqual({
      scrollTop: 120,
      stuck: false,
      focusedKey: 'm:abc',
    })
  })

  it('keeps sessions isolated from each other', () => {
    AcpChatViewStateCache.save('s1', { scrollTop: 10, stuck: true, focusedKey: null })
    AcpChatViewStateCache.save('s2', { scrollTop: 99, stuck: false, focusedKey: 't:x' })
    expect(AcpChatViewStateCache.load('s1')?.scrollTop).toBe(10)
    expect(AcpChatViewStateCache.load('s2')?.focusedKey).toBe('t:x')
  })

  it('clear removes only the targeted session', () => {
    AcpChatViewStateCache.save('s1', { scrollTop: 10, stuck: true, focusedKey: null })
    AcpChatViewStateCache.save('s2', { scrollTop: 20, stuck: true, focusedKey: null })
    AcpChatViewStateCache.clear('s1')
    expect(AcpChatViewStateCache.load('s1')).toBeUndefined()
    expect(AcpChatViewStateCache.load('s2')).toBeTruthy()
  })

  it('round-trips the scroll anchor and measurement cache', () => {
    AcpChatViewStateCache.save('s1', {
      scrollTop: 4200,
      stuck: false,
      focusedKey: null,
      anchor: { key: 'm:abc', offset: 18 },
      measurements: [
        { key: 'm:abc', size: 120 },
        { key: 't:def', size: 64 },
      ],
    })
    const loaded = AcpChatViewStateCache.load('s1')
    expect(loaded?.anchor).toEqual({ key: 'm:abc', offset: 18 })
    expect(loaded?.measurements).toEqual([
      { key: 'm:abc', size: 120 },
      { key: 't:def', size: 64 },
    ])
  })

  it('drops the least recently saved sessions rather than growing without bound', () => {
    for (let i = 0; i < 20; i++) {
      AcpChatViewStateCache.save(`s${i}`, { scrollTop: i, stuck: false, focusedKey: null })
    }
    expect(AcpChatViewStateCache.load('s0')).toBeUndefined()
    expect(AcpChatViewStateCache.load('s19')?.scrollTop).toBe(19)
  })

  it('a re-save keeps a session alive past the cap', () => {
    AcpChatViewStateCache.save('early', { scrollTop: 1, stuck: false, focusedKey: null })
    for (let i = 0; i < 15; i++) {
      AcpChatViewStateCache.save(`s${i}`, { scrollTop: i, stuck: false, focusedKey: null })
    }
    // Touching it before the cap is reached must not leave it queued for eviction.
    AcpChatViewStateCache.save('early', { scrollTop: 2, stuck: false, focusedKey: null })
    AcpChatViewStateCache.save('late', { scrollTop: 3, stuck: false, focusedKey: null })
    expect(AcpChatViewStateCache.load('early')?.scrollTop).toBe(2)
    expect(AcpChatViewStateCache.load('s0')).toBeUndefined()
  })

  it('round-trips the focus surface separately from the scroll view state', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('timeline')
    // The two maps are independent: recording a surface must not fabricate a view
    // state (ChatScroll treats a missing entry as "stick to the bottom").
    expect(AcpChatViewStateCache.load('s1')).toBeUndefined()
    AcpChatViewStateCache.setFocusSurface('s1', 'prompt')
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('prompt')
  })

  it('clear drops the focus surface too', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')
    AcpChatViewStateCache.clear('s1')
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBeUndefined()
  })

  // Focus landing in a session is what keeps it warm: a chat whose surface never
  // changes still writes on every focus move, so it must not be evicted first.
  it('a re-set of the same surface keeps the session alive past the cap', () => {
    AcpChatViewStateCache.setFocusSurface('early', 'timeline')
    for (let i = 0; i < 15; i++) {
      AcpChatViewStateCache.setFocusSurface(`s${i}`, 'prompt')
    }
    AcpChatViewStateCache.setFocusSurface('early', 'timeline')
    AcpChatViewStateCache.setFocusSurface('late', 'prompt')
    expect(AcpChatViewStateCache.loadFocusSurface('early')).toBe('timeline')
    expect(AcpChatViewStateCache.loadFocusSurface('s0')).toBeUndefined()
  })
})

describe('AcpChatViewStateCache — durable persister', () => {
  it('falls back to the persisted snapshot when the in-memory entry is gone', () => {
    const persister = new FakePersister()
    persister.store.set('durable', {
      scrollTop: 320,
      stuck: false,
      anchor: { key: 'm:3', offset: 12 },
    })
    AcpChatViewStateCache.attachPersister(persister)

    expect(AcpChatViewStateCache.load('durable')).toEqual({
      scrollTop: 320,
      stuck: false,
      focusedKey: null,
      anchor: { key: 'm:3', offset: 12 },
    })
    expect(persister.initialized).toBe(true)
  })

  it('forwards only the compact slice on save', () => {
    const persister = new FakePersister()
    AcpChatViewStateCache.attachPersister(persister)
    const anchor = { key: 't:task', offset: 4, index: 2 }
    AcpChatViewStateCache.save('durable', {
      scrollTop: 88,
      stuck: true,
      focusedKey: 'm:1',
      anchor,
      measurements: [{ key: 'm:1', size: 100 }],
      contentExpandedKeys: ['msg:m:1'],
      collapse: { mode: 'default', overrides: [], openSubagent: null },
    })

    expect(persister.saved).toEqual([
      { sessionId: 'durable', snapshot: { scrollTop: 88, stuck: true, anchor } },
    ])
  })

  it('whenHydrated waits for the attached persister, resolving immediately without one', async () => {
    await expect(AcpChatViewStateCache.whenHydrated()).resolves.toBeUndefined()

    const persister = new FakePersister()
    AcpChatViewStateCache.attachPersister(persister)
    let settled = false
    const wait = AcpChatViewStateCache.whenHydrated().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    persister.release()
    await wait
    expect(settled).toBe(true)
  })

  it('stops reading and forwarding after detach', () => {
    const persister = new FakePersister()
    persister.store.set('durable', { scrollTop: 10, stuck: false })
    AcpChatViewStateCache.attachPersister(persister)
    AcpChatViewStateCache.detachPersister(persister)

    expect(AcpChatViewStateCache.load('durable')).toBeUndefined()
    AcpChatViewStateCache.save('durable', { scrollTop: 20, stuck: false, focusedKey: null })
    expect(persister.saved).toHaveLength(0)
  })

  it('a mismatched detach leaves the active persister attached', () => {
    const active = new FakePersister()
    const other = new FakePersister()
    AcpChatViewStateCache.attachPersister(active)
    AcpChatViewStateCache.detachPersister(other)
    active.store.set('durable', { scrollTop: 10, stuck: false })
    expect(AcpChatViewStateCache.load('durable')?.scrollTop).toBe(10)
  })

  it('_resetForTests detaches the persister', () => {
    const persister = new FakePersister()
    persister.store.set('durable', { scrollTop: 10, stuck: false })
    AcpChatViewStateCache.attachPersister(persister)
    AcpChatViewStateCache._resetForTests()
    expect(AcpChatViewStateCache.load('durable')).toBeUndefined()
  })
})
