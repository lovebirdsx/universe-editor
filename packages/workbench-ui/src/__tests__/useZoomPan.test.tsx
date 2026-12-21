/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useZoomPan, type WheelZoomMode } from '../zoom/useZoomPan.js'
import type { ZoomTransform } from '../zoom/zoomTransform.js'

function Harness({
  wheelZoom = 'modifier',
  minScale,
  maxScale,
  initialTransform,
  onTransformChange,
}: {
  readonly wheelZoom?: WheelZoomMode | undefined
  readonly minScale?: number | undefined
  readonly maxScale?: number | undefined
  readonly initialTransform?: ZoomTransform | undefined
  readonly onTransformChange?: ((transform: ZoomTransform) => void) | undefined
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const zoom = useZoomPan({
    viewportRef,
    contentRef,
    wheelZoom,
    minScale,
    maxScale,
    initialTransform,
    onTransformChange,
  })
  return (
    <div data-testid="viewport" ref={viewportRef}>
      <div
        data-testid="content"
        ref={contentRef}
        data-scale={zoom.transform.scale}
        data-x={zoom.transform.x}
        data-y={zoom.transform.y}
        data-can-zoom-in={zoom.canZoomIn}
        data-can-zoom-out={zoom.canZoomOut}
      />
      <button data-testid="zoom-in" onClick={zoom.zoomIn} />
      <div data-testid="role-button" role="button" tabIndex={0}>
        toggle
      </div>
      <button data-testid="zoom-out" onClick={zoom.zoomOut} />
      <button data-testid="reset" onClick={zoom.reset} />
      <button data-testid="zoom-to" onClick={() => zoom.zoomTo(2)} />
      <button data-testid="zoom-to-reset-pan" onClick={() => zoom.zoomTo(3, { resetPan: true })} />
    </div>
  )
}

function state(): { scale: number; x: number; y: number } {
  const content = screen.getByTestId('content')
  return {
    scale: Number(content.getAttribute('data-scale')),
    x: Number(content.getAttribute('data-x')),
    y: Number(content.getAttribute('data-y')),
  }
}

/** Fires a wheel event and reports whether its default action was prevented. */
function wheel(target: Element, init: WheelEventInit): boolean {
  const event = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    deltaY: init.deltaY ?? 0,
    deltaMode: init.deltaMode ?? 0,
  })
  // happy-dom's WheelEvent extends UIEvent (not MouseEvent), so the modifier
  // keys and cursor coordinates from the init object are dropped at runtime.
  Object.assign(event, {
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  })
  let prevented = false
  target.addEventListener('wheel', (e) => (prevented = e.defaultPrevented), { once: true })
  act(() => {
    target.dispatchEvent(event)
  })
  return prevented
}

function stubContentRect(width = 200, height = 100): void {
  const content = screen.getByTestId('content')
  const rect = {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect
  content.getBoundingClientRect = () => rect
}

afterEach(cleanup)

describe('useZoomPan wheel handling', () => {
  it('leaves a plain wheel to the page and does not zoom', () => {
    render(<Harness />)
    expect(wheel(screen.getByTestId('viewport'), { deltaY: -100 })).toBe(false)
    expect(state().scale).toBe(1)
  })

  it.each([['ctrlKey'], ['metaKey'], ['altKey']] as const)(
    'zooms and claims the wheel when %s is held',
    (modifier) => {
      render(<Harness />)
      expect(wheel(screen.getByTestId('viewport'), { deltaY: -100, [modifier]: true })).toBe(true)
      expect(state().scale).toBeGreaterThan(1)
    },
  )

  it('zooms on a plain wheel in always mode', () => {
    render(<Harness wheelZoom="always" />)
    expect(wheel(screen.getByTestId('viewport'), { deltaY: -100 })).toBe(true)
    expect(state().scale).toBeGreaterThan(1)
  })

  it('anchors the zoom at the cursor position', () => {
    render(<Harness />)
    stubContentRect(200, 100)
    wheel(screen.getByTestId('viewport'), {
      deltaY: -100,
      ctrlKey: true,
      clientX: 150,
      clientY: 50,
    })
    const scale = Math.exp(0.15)
    expect(state().scale).toBeCloseTo(scale, 5)
    // Cursor offset from the content centre is (50, 0); identity -> scale.
    expect(state().x).toBeCloseTo(50 * (1 - scale), 5)
    expect(state().y).toBeCloseTo(0, 5)
  })
})

describe('useZoomPan drag-to-pan', () => {
  it('ignores sub-threshold motion and pans after 3px', () => {
    render(<Harness />)
    const viewport = screen.getByTestId('viewport')
    fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 2, clientY: 0 })
    expect(state()).toMatchObject({ x: 0, y: 0 })

    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    expect(state()).toMatchObject({ x: 10, y: 10 })

    fireEvent.pointerMove(document, { pointerId: 1, clientX: 20, clientY: 15 })
    expect(state()).toMatchObject({ x: 20, y: 15 })
  })

  it('stops panning after pointerup', () => {
    render(<Harness />)
    fireEvent.pointerDown(screen.getByTestId('viewport'), {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(document, { pointerId: 1 })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 40, clientY: 40 })
    expect(state()).toMatchObject({ x: 10, y: 10 })
  })

  it('does not start a drag from an interactive control', () => {
    render(<Harness />)
    fireEvent.pointerDown(screen.getByTestId('zoom-in'), {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    expect(state()).toMatchObject({ x: 0, y: 0 })
  })

  it('does not start a drag from a role=button control (Mermaid subgraph toggle)', () => {
    render(<Harness />)
    fireEvent.pointerDown(screen.getByTestId('role-button'), {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    expect(state()).toMatchObject({ x: 0, y: 0 })
  })
})

describe('useZoomPan change callback', () => {
  it('reports gestures synchronously but not the initial transform', () => {
    const calls: ZoomTransform[] = []
    render(<Harness onTransformChange={(transform) => calls.push(transform)} />)
    expect(calls).toEqual([])

    fireEvent.click(screen.getByTestId('zoom-in'))
    expect(calls.at(-1)?.scale).toBeCloseTo(1.25, 5)

    fireEvent.doubleClick(screen.getByTestId('viewport'))
    expect(calls.at(-1)).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('uses the latest callback after a rerender', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = render(<Harness onTransformChange={first} />)
    fireEvent.click(screen.getByTestId('zoom-in'))
    expect(first).toHaveBeenCalledTimes(1)

    rerender(<Harness onTransformChange={second} />)
    fireEvent.click(screen.getByTestId('zoom-out'))
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('does not report a no-op reset', () => {
    const onTransformChange = vi.fn()
    render(<Harness onTransformChange={onTransformChange} />)
    fireEvent.click(screen.getByTestId('reset'))
    expect(onTransformChange).not.toHaveBeenCalled()
  })
})

describe('useZoomPan controls', () => {
  it('starts from the provided transform and ignores later prop changes', () => {
    const saved = { scale: 2, x: 12, y: -8 }
    const { rerender } = render(<Harness initialTransform={saved} />)
    expect(state()).toEqual(saved)

    rerender(<Harness initialTransform={{ scale: 4, x: 0, y: 0 }} />)
    expect(state()).toEqual(saved)
  })

  it('resets on double-click', () => {
    render(<Harness />)
    const viewport = screen.getByTestId('viewport')
    wheel(viewport, { deltaY: -100, ctrlKey: true })
    expect(state().scale).toBeGreaterThan(1)
    fireEvent.doubleClick(viewport)
    expect(state()).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('steps the scale with the zoom buttons and clamps at the bounds', () => {
    render(<Harness minScale={0.5} maxScale={2} />)
    fireEvent.click(screen.getByTestId('zoom-in'))
    expect(state().scale).toBeCloseTo(1.25, 5)

    for (let i = 0; i < 10; i++) fireEvent.click(screen.getByTestId('zoom-in'))
    expect(state().scale).toBe(2)
    expect(screen.getByTestId('content').getAttribute('data-can-zoom-in')).toBe('false')

    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByTestId('zoom-out'))
    expect(state().scale).toBe(0.5)
    expect(screen.getByTestId('content').getAttribute('data-can-zoom-out')).toBe('false')
  })

  it('resets via the reset control', () => {
    render(<Harness />)
    fireEvent.click(screen.getByTestId('zoom-in'))
    expect(state().scale).toBeGreaterThan(1)
    fireEvent.click(screen.getByTestId('reset'))
    expect(state()).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('jumps to an absolute scale and clamps it', () => {
    render(<Harness minScale={0.5} maxScale={2} />)
    fireEvent.click(screen.getByTestId('zoom-to'))
    expect(state().scale).toBe(2)
    fireEvent.click(screen.getByTestId('zoom-to-reset-pan'))
    expect(state()).toEqual({ scale: 2, x: 0, y: 0 })
  })

  it('can reset the pan when jumping to a scale', () => {
    render(<Harness />)
    const viewport = screen.getByTestId('viewport')
    fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerUp(document, { pointerId: 1 })
    expect(state()).toMatchObject({ x: 10, y: 10 })

    fireEvent.click(screen.getByTestId('zoom-to-reset-pan'))
    expect(state()).toEqual({ scale: 3, x: 0, y: 0 })
  })
})
