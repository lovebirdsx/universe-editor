/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Owner arbitration for boolean context keys shared by multiple mounted hosts.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { ContextKeyService } from '@universe-editor/platform'
import { createExclusiveBooleanContextKey } from '../contextKeyOwnership.js'

describe('createExclusiveBooleanContextKey', () => {
  it('transfers ownership and only lets the current owner clear', () => {
    const keys = new ContextKeyService()
    const a = createExclusiveBooleanContextKey(keys, 'shared')
    const b = createExclusiveBooleanContextKey(keys, 'shared')

    a.setOwned(true)
    expect(keys.get('shared')).toBe(true)

    // A background host clearing after the foreground host claimed must not win.
    b.setOwned(true)
    a.setOwned(false)
    expect(keys.get('shared')).toBe(true)

    b.setOwned(false)
    expect(keys.get('shared')).toBe(false)
  })

  it('seeds a default only while nobody owns the key', () => {
    const keys = new ContextKeyService()
    const a = createExclusiveBooleanContextKey(keys, 'shared')
    const b = createExclusiveBooleanContextKey(keys, 'shared')

    a.setOwned(true)
    b.seed(false)
    expect(keys.get('shared')).toBe(true)

    a.setOwned(false)
    b.seed(false)
    expect(keys.get('shared')).toBe(false)
  })

  it('dispose clears only its own ownership', () => {
    const keys = new ContextKeyService()
    const a = createExclusiveBooleanContextKey(keys, 'shared')
    const b = createExclusiveBooleanContextKey(keys, 'shared')

    a.setOwned(true)
    b.dispose()
    expect(keys.get('shared')).toBe(true)

    a.dispose()
    expect(keys.get('shared')).toBe(false)
  })

  it('stays reusable after dispose (React StrictMode remount)', () => {
    const keys = new ContextKeyService()
    const handle = createExclusiveBooleanContextKey(keys, 'shared')

    handle.setOwned(true)
    handle.dispose()
    expect(keys.get('shared')).toBe(false)

    handle.seed(false)
    handle.setOwned(true)
    expect(keys.get('shared')).toBe(true)
  })

  it('isolates the same key name across context key services', () => {
    const first = new ContextKeyService()
    const second = new ContextKeyService()
    const a = createExclusiveBooleanContextKey(first, 'shared')
    const b = createExclusiveBooleanContextKey(second, 'shared')
    b.seed(false)

    a.setOwned(true)
    b.setOwned(false)
    expect(first.get('shared')).toBe(true)
    expect(second.get('shared')).toBe(false)
  })
})
