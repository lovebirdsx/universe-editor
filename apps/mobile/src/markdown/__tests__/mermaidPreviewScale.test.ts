import { describe, expect, it } from 'vitest'
import {
  MAX_PREVIEW_SCALE_CAP,
  MIN_PREVIEW_MAX_SCALE,
  computeMermaidMaxScale,
} from '../mermaidPreviewScale.js'

const phone = { width: 390, height: 844 }

describe('computeMermaidMaxScale', () => {
  it('allows a much higher ceiling for diagrams wider than the screen', () => {
    // fit = 390 / 4000 = 0.0975; two CSS px per unit needs ~20.5x.
    expect(computeMermaidMaxScale('<svg viewBox="0 0 4000 2000"></svg>', phone)).toBeCloseTo(
      20.5,
      1,
    )
  })

  it('falls back to the image ceiling when the diagram already fits comfortably', () => {
    expect(computeMermaidMaxScale('<svg viewBox="0 0 100 50"></svg>', phone)).toBe(
      MIN_PREVIEW_MAX_SCALE,
    )
  })

  it('caps runaway ratios', () => {
    expect(computeMermaidMaxScale('<svg viewBox="0 0 200000 1000"></svg>', phone)).toBe(
      MAX_PREVIEW_SCALE_CAP,
    )
  })

  it('uses width/height attributes when there is no viewBox', () => {
    expect(computeMermaidMaxScale('<svg width="4000px" height="2000"></svg>', phone)).toBeCloseTo(
      20.5,
      1,
    )
  })

  it('falls back when the svg carries no usable size', () => {
    expect(computeMermaidMaxScale('<svg width="100%" height="100%"></svg>', phone)).toBe(
      MIN_PREVIEW_MAX_SCALE,
    )
    expect(computeMermaidMaxScale('<svg></svg>', phone)).toBe(MIN_PREVIEW_MAX_SCALE)
  })
})
