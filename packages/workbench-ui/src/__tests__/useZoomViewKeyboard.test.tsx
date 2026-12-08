/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useZoomViewKeyboard } from '../zoom/useZoomViewKeyboard.js'
import { IDENTITY_ZOOM } from '../zoom/zoomTransform.js'
import type { UseZoomPanResult } from '../zoom/useZoomPan.js'

function fakeZoom(): UseZoomPanResult {
  return {
    transform: IDENTITY_ZOOM,
    scale: 1,
    isZoomed: false,
    canZoomIn: true,
    canZoomOut: true,
    reset: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    zoomBy: vi.fn(),
    zoomTo: vi.fn(),
    panBy: vi.fn(),
  }
}

function Harness({
  zoom,
  enableClose = false,
  enableActualSize = false,
  onClose,
  onActualSize,
  enabled = true,
}: {
  readonly zoom: UseZoomPanResult
  readonly enableClose?: boolean | undefined
  readonly enableActualSize?: boolean | undefined
  readonly onClose?: (() => void) | undefined
  readonly onActualSize?: (() => void) | undefined
  readonly enabled?: boolean | undefined
}) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  useZoomViewKeyboard({
    targetRef: rootRef,
    viewportRef,
    zoom,
    enableClose,
    enableActualSize,
    onClose,
    onActualSize,
    enabled,
  })
  return (
    <div ref={rootRef} data-testid="root" tabIndex={0}>
      <div ref={viewportRef} data-testid="viewport" />
      <input data-testid="input" />
    </div>
  )
}

afterEach(cleanup)

describe('useZoomViewKeyboard', () => {
  it('applies count prefixes to zoom commands', () => {
    const zoom = fakeZoom()
    render(<Harness zoom={zoom} />)
    const root = screen.getByTestId('root')
    fireEvent.keyDown(root, { key: '3' })
    expect(fireEvent.keyDown(root, { key: 'i' })).toBe(false)
    expect(zoom.zoomIn).toHaveBeenCalledTimes(3)
  })

  it('maps h/j/k/l to pan and d/u to a half viewport', () => {
    const zoom = fakeZoom()
    render(<Harness zoom={zoom} />)
    const root = screen.getByTestId('root')
    const viewport = screen.getByTestId('viewport')
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })

    fireEvent.keyDown(root, { key: 'j' })
    expect(zoom.panBy).toHaveBeenLastCalledWith(0, -40)
    fireEvent.keyDown(root, { key: '2' })
    fireEvent.keyDown(root, { key: 'k' })
    expect(zoom.panBy).toHaveBeenLastCalledWith(0, 80)
    fireEvent.keyDown(root, { key: 'd' })
    expect(zoom.panBy).toHaveBeenLastCalledWith(0, -200)
  })

  it('ignores modifier chords, IME composition and editable targets', () => {
    const zoom = fakeZoom()
    render(<Harness zoom={zoom} />)
    const root = screen.getByTestId('root')
    fireEvent.keyDown(root, { key: 'i', ctrlKey: true })
    fireEvent.keyDown(root, { key: 'i', metaKey: true })
    fireEvent.keyDown(root, { key: 'i', altKey: true })
    fireEvent.keyDown(root, { key: 'i', isComposing: true })
    fireEvent.keyDown(screen.getByTestId('input'), { key: 'i' })
    expect(zoom.zoomIn).not.toHaveBeenCalled()
    expect(zoom.zoomOut).not.toHaveBeenCalled()
    expect(zoom.panBy).not.toHaveBeenCalled()
  })

  it('does not handle keys while disabled', () => {
    const zoom = fakeZoom()
    render(<Harness zoom={zoom} enabled={false} />)
    fireEvent.keyDown(screen.getByTestId('root'), { key: 'i' })
    expect(zoom.zoomIn).not.toHaveBeenCalled()
  })

  it('closes on q only when enabled and ignores key repeat', () => {
    const zoom = fakeZoom()
    const onClose = vi.fn()
    render(<Harness zoom={zoom} enableClose onClose={onClose} />)
    const root = screen.getByTestId('root')
    fireEvent.keyDown(root, { key: 'q' })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(root, { key: 'q', repeat: true })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('maps a bare 1 to actual size when enabled', () => {
    const zoom = fakeZoom()
    const onActualSize = vi.fn()
    render(<Harness zoom={zoom} enableActualSize onActualSize={onActualSize} />)
    expect(fireEvent.keyDown(screen.getByTestId('root'), { key: '1' })).toBe(false)
    expect(onActualSize).toHaveBeenCalledTimes(1)
  })

  it('leaves unhandled keys to the host', () => {
    const zoom = fakeZoom()
    render(<Harness zoom={zoom} />)
    expect(fireEvent.keyDown(screen.getByTestId('root'), { key: 'x' })).toBe(true)
  })
})
