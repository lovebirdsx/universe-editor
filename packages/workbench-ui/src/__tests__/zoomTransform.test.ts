/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import {
  anchoredZoom,
  clampZoom,
  IDENTITY_ZOOM,
  isIdentityZoom,
  type ZoomTransform,
} from '../zoom/zoomTransform.js'

describe('clampZoom', () => {
  it('clamps to the min and max bounds', () => {
    expect(clampZoom(0.1, 0.2, 8)).toBe(0.2)
    expect(clampZoom(9, 0.2, 8)).toBe(8)
    expect(clampZoom(2, 0.2, 8)).toBe(2)
  })
})

describe('isIdentityZoom', () => {
  it('is true only for the untransformed state', () => {
    expect(isIdentityZoom(IDENTITY_ZOOM)).toBe(true)
    expect(isIdentityZoom({ scale: 1, x: 1, y: 0 })).toBe(false)
    expect(isIdentityZoom({ scale: 2, x: 0, y: 0 })).toBe(false)
  })
})

describe('anchoredZoom', () => {
  it('keeps the anchor fixed when zooming from the identity state', () => {
    const next = anchoredZoom(IDENTITY_ZOOM, 2, 100, 50)
    expect(next).toEqual({ scale: 2, x: -100, y: -50 })
    // The anchored point (100, 50) from the centre maps back to itself:
    // -100 + 2 * 100 = 100, -50 + 2 * 50 = 50.
  })

  it('keeps the anchor fixed when zooming out of a panned state', () => {
    const prev: ZoomTransform = { scale: 2, x: -100, y: -50 }
    const next = anchoredZoom(prev, 1, 100, 50)
    expect(next).toEqual({ scale: 1, x: -50, y: -25 })
    expect(next.scale).toBe(1)
  })

  it('returns the same state when the scale does not change', () => {
    expect(anchoredZoom(IDENTITY_ZOOM, 1, 0, 0)).toBe(IDENTITY_ZOOM)
  })
})
