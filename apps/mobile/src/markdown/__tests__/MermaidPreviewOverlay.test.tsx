import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MermaidPreviewOverlay } from '../MermaidPreviewOverlay.js'

const WIDE_SVG = '<svg viewBox="0 0 4000 2000"><text>big</text></svg>'
const SMALL_SVG = '<svg viewBox="0 0 100 50"><text>small</text></svg>'

function renderOverlay(svg: string): HTMLElement {
  render(<MermaidPreviewOverlay svg={svg} onClose={vi.fn()} />)
  return screen.getByTestId('mermaid-preview-content')
}

function pinch(stage: HTMLElement, startDistance: number, endDistance: number): void {
  fireEvent.pointerDown(stage, { pointerId: 1, clientX: 100, clientY: 300 })
  fireEvent.pointerDown(stage, { pointerId: 2, clientX: 100 + startDistance, clientY: 300 })
  fireEvent.pointerMove(stage, { pointerId: 2, clientX: 100 + endDistance, clientY: 300 })
}

describe('MermaidPreviewOverlay', () => {
  it('renders the diagram svg', () => {
    const content = renderOverlay(SMALL_SVG)
    expect(content.querySelector('svg')).not.toBeNull()
  })

  it('keeps the zoom transform 2D so the svg re-rasterizes sharply', () => {
    const content = renderOverlay(SMALL_SVG)
    expect(content.style.transform).not.toContain('translate3d')

    pinch(content.parentElement as HTMLElement, 100, 600)
    expect(content.style.transform).toContain('translate(')
    expect(content.style.transform).not.toContain('translate3d')
  })

  it('lets wide diagrams zoom well past the image ceiling', () => {
    const content = renderOverlay(WIDE_SVG)
    // 6x exceeds the image viewer's 4x ceiling but stays within this diagram's.
    pinch(content.parentElement as HTMLElement, 100, 600)
    expect(content.style.transform).toContain('scale(6)')
  })

  it('still clamps small diagrams at the standard ceiling', () => {
    const content = renderOverlay(SMALL_SVG)
    pinch(content.parentElement as HTMLElement, 100, 600)
    expect(content.style.transform).toContain('scale(4)')
  })
})
