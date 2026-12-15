import { describe, expect, it } from 'vitest'
import {
  placeLinkCard,
  selectLinkAnchorRect,
  type LinkAnchorRect,
} from '../linkDetailsPlacement.js'

function rect(left: number, top: number, width: number, height: number): LinkAnchorRect {
  return { left, top, width, height, right: left + width, bottom: top + height }
}

describe('selectLinkAnchorRect', () => {
  it('picks the wrapped line under the pointer instead of the union', () => {
    const anchor = {
      getClientRects: () => [rect(10, 10, 100, 20), rect(10, 34, 80, 20)] as unknown as DOMRectList,
      getBoundingClientRect: () => rect(10, 10, 100, 44) as DOMRect,
    } as HTMLElement
    expect(selectLinkAnchorRect(anchor, { x: 20, y: 40 })).toEqual(rect(10, 34, 80, 20))
  })

  it('uses the nearest line when the pointer is outside every segment', () => {
    const anchor = {
      getClientRects: () => [rect(10, 10, 100, 20), rect(10, 34, 80, 20)] as unknown as DOMRectList,
      getBoundingClientRect: () => rect(10, 10, 100, 44) as DOMRect,
    } as HTMLElement
    expect(selectLinkAnchorRect(anchor, { x: 20, y: 80 })).toEqual(rect(10, 34, 80, 20))
  })
})

describe('placeLinkCard', () => {
  const card = { width: 300, height: 80 }

  it('places the card above the link when there is room', () => {
    const position = placeLinkCard({
      anchor: rect(100, 200, 160, 20),
      card,
      viewport: { width: 800, height: 600 },
    })
    expect(position.placement).toBe('above')
    expect(position.top).toBe(112)
    expect(position.left).toBe(100)
  })

  it('flips below the link near the top edge', () => {
    const position = placeLinkCard({
      anchor: rect(100, 20, 160, 20),
      card,
      viewport: { width: 800, height: 600 },
    })
    expect(position.placement).toBe('below')
    expect(position.top).toBe(48)
  })

  it('clamps the card inside the viewport horizontally and vertically', () => {
    const right = placeLinkCard({
      anchor: rect(760, 200, 30, 20),
      card,
      viewport: { width: 800, height: 600 },
    })
    expect(right.left).toBe(492)
    const bottom = placeLinkCard({
      anchor: rect(100, 560, 160, 20),
      card,
      viewport: { width: 800, height: 600 },
    })
    expect(bottom.top).toBeLessThanOrEqual(512)
  })
})
