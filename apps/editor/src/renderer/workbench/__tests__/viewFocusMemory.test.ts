/*---------------------------------------------------------------------------------------------
 *  Tests for viewFocusMemory.ts
 *--------------------------------------------------------------------------------------------*/

import { beforeEach, describe, expect, it } from 'vitest'
import {
  recallViewRow,
  recallViewSurface,
  rememberViewRow,
  rememberViewSurface,
  resetViewFocusMemory,
} from '../viewFocusMemory.js'

beforeEach(() => {
  resetViewFocusMemory()
})

describe('viewFocusMemory', () => {
  it('remembers the last row per view', () => {
    rememberViewRow('view.a', 'row-1')
    rememberViewRow('view.b', 'row-2')
    expect(recallViewRow('view.a')).toBe('row-1')
    expect(recallViewRow('view.b')).toBe('row-2')

    rememberViewRow('view.a', 'row-3')
    expect(recallViewRow('view.a')).toBe('row-3')
  })

  it('ignores empty row keys', () => {
    rememberViewRow('view.a', '')
    expect(recallViewRow('view.a')).toBeUndefined()
  })

  it('keeps row and surface memory separate', () => {
    rememberViewRow('view.a', 'row-1')
    rememberViewSurface('view.a', 'list')
    expect(recallViewRow('view.a')).toBe('row-1')
    expect(recallViewSurface('view.a')).toBe('list')
  })

  it('resets both maps', () => {
    rememberViewRow('view.a', 'row-1')
    rememberViewSurface('view.a', 'list')
    resetViewFocusMemory()
    expect(recallViewRow('view.a')).toBeUndefined()
    expect(recallViewSurface('view.a')).toBeUndefined()
  })
})
