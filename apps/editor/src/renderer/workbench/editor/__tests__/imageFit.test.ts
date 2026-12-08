/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from 'vitest'
import { computeImageFitScale, imageZoomPercent, zoomLimitsForFitScale } from '../imageFit.js'

describe('computeImageFitScale', () => {
  it('shrinks large images to the padded viewport', () => {
    expect(computeImageFitScale({ width: 2000, height: 1000 }, { width: 832, height: 532 })).toBe(
      0.4,
    )
  })

  it('never upscales small images', () => {
    expect(computeImageFitScale({ width: 100, height: 100 }, { width: 1000, height: 800 })).toBe(1)
  })

  it('honours the limiting axis', () => {
    expect(computeImageFitScale({ width: 100, height: 1000 }, { width: 832, height: 532 })).toBe(
      0.5,
    )
  })

  it('falls back to 1 for zero or unknown sizes', () => {
    expect(computeImageFitScale({ width: 0, height: 100 }, { width: 800, height: 600 })).toBe(1)
    expect(computeImageFitScale({ width: 100, height: 100 }, { width: 0, height: 0 })).toBe(1)
  })
})

describe('zoomLimitsForFitScale', () => {
  it('maps natural-pixel bounds through the fit scale', () => {
    expect(zoomLimitsForFitScale(0.5)).toEqual({ minScale: 0.2, maxScale: 64 })
  })

  it('never lets the minimum exceed fit', () => {
    expect(zoomLimitsForFitScale(0.05)).toEqual({ minScale: 1, maxScale: 640 })
  })

  it('keeps identity inside the range for unknown scales', () => {
    expect(zoomLimitsForFitScale(0)).toEqual({ minScale: 0.1, maxScale: 32 })
  })
})

describe('imageZoomPercent', () => {
  it('reports natural-pixel percentages', () => {
    expect(imageZoomPercent(0.42, 1)).toBe(42)
    expect(imageZoomPercent(0.25, 4)).toBe(100)
    expect(imageZoomPercent(1, 1.25)).toBe(125)
  })
})
