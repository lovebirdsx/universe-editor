import { describe, expect, it } from 'vitest'
import { applyMergePatch, diffMergePatch } from '../mergePatch.js'

describe('mergePatch', () => {
  it('merges objects recursively and deletes with null', () => {
    expect(
      applyMergePatch(
        { a: { x: 1, y: 2 }, b: [1, 2], c: 'old' },
        { a: { y: null, z: 3 }, b: [9], c: 'new' },
      ),
    ).toEqual({ a: { x: 1, z: 3 }, b: [9], c: 'new' })
    expect(applyMergePatch({ a: 1 }, null)).toBeUndefined()
    expect(applyMergePatch(undefined, { a: 1 })).toEqual({ a: 1 })
  })

  it('builds minimal diffs including nested deletions', () => {
    const base = { locations: { v1: 'cA', v2: 'cB' }, flags: { a: true, b: false } }
    const current = { locations: { v1: 'cA', v3: 'cC' }, flags: { a: true } }
    const patch = diffMergePatch(base, current)
    expect(patch).toEqual({ locations: { v2: null, v3: 'cC' }, flags: { b: null } })
    expect(applyMergePatch(base, patch)).toEqual(current)
  })

  it('returns undefined when base and current are equal', () => {
    expect(diffMergePatch({ a: { b: [1, 2] } }, { a: { b: [1, 2] } })).toBeUndefined()
    expect(diffMergePatch({ a: 1 }, { a: 2 })).toEqual({ a: 2 })
  })
})
