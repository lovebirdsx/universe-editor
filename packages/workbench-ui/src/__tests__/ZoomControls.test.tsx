/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  createZoomControlButtons,
  ZoomControls,
  type ZoomControlButton,
} from '../zoom/ZoomControls.js'

afterEach(cleanup)

function buttons(): ZoomControlButton[] {
  return [
    {
      key: 'zoom-out',
      icon: <span>-</span>,
      label: 'Zoom out',
      onClick: vi.fn(),
      testId: 'test-zoom-out',
    },
    {
      key: 'zoom-in',
      icon: <span>+</span>,
      label: 'Zoom in',
      onClick: vi.fn(),
      testId: 'test-zoom-in',
      disabled: true,
    },
  ]
}

describe('ZoomControls', () => {
  it('renders buttons with test ids, labels and tooltips', () => {
    render(
      <ZoomControls
        buttons={[
          {
            ...buttons()[0]!,
            tooltip: 'Zoom out (o)',
            ariaKeyshortcuts: 'o -',
            hintKeys: 'o,-',
          },
        ]}
        testId="test-controls"
        buttonClassName="button"
      />,
    )
    expect(screen.getByTestId('test-controls')).toBeTruthy()
    const button = screen.getByTestId('test-zoom-out')
    expect(button.getAttribute('aria-label')).toBe('Zoom out')
    expect(button.getAttribute('data-tooltip')).toBe('Zoom out (o)')
    expect(button.getAttribute('aria-keyshortcuts')).toBe('o -')
    expect(button.getAttribute('data-hint-keys')).toBe('o,-')
    expect(button.className).toBe('button')
  })

  it('fires clicks and honors disabled', () => {
    const list = buttons()
    render(<ZoomControls buttons={list} />)
    fireEvent.click(screen.getByTestId('test-zoom-out'))
    expect(list[0]!.onClick).toHaveBeenCalledTimes(1)
    const disabled = screen.getByTestId('test-zoom-in') as HTMLButtonElement
    expect(disabled.disabled).toBe(true)
  })
})

describe('createZoomControlButtons', () => {
  it('builds zoom-out, zoom-in and reset buttons with shortcut hints', () => {
    const zoom = {
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      reset: vi.fn(),
      canZoomIn: true,
      canZoomOut: false,
    }
    const list = createZoomControlButtons({
      zoom,
      labels: { zoomOut: 'Zoom out', zoomIn: 'Zoom in', reset: 'Fit' },
      icons: { zoomOut: 'o', zoomIn: 'i', reset: 'r' },
      testIdFor: (kind) => `test-${kind}`,
      hintKeys: true,
    })
    expect(list.map((button) => button.testId)).toEqual([
      'test-zoomOut',
      'test-zoomIn',
      'test-reset',
    ])
    expect(list.map((button) => button.hintKeys)).toEqual(['o,-', 'i,+,=', 'r,0'])
    expect(list.map((button) => button.ariaKeyshortcuts)).toEqual(['o -', 'i + =', 'r 0'])
    expect(list[0]!.disabled).toBe(true)
    expect(list[1]!.disabled).toBe(false)

    list[1]!.onClick()
    expect(zoom.zoomIn).toHaveBeenCalledTimes(1)
  })

  it('appends an actual-size button when provided', () => {
    const onClick = vi.fn()
    const list = createZoomControlButtons({
      zoom: {
        zoomIn: vi.fn(),
        zoomOut: vi.fn(),
        reset: vi.fn(),
        canZoomIn: true,
        canZoomOut: true,
      },
      labels: { zoomOut: 'Zoom out', zoomIn: 'Zoom in', reset: 'Fit' },
      icons: { zoomOut: 'o', zoomIn: 'i', reset: 'r' },
      testIdFor: (kind) => `test-${kind}`,
      actualSize: { label: 'Actual size', icon: '1', onClick, testId: 'test-actual' },
    })
    expect(list.at(-1)).toMatchObject({
      testId: 'test-actual',
      tooltip: 'Actual size (1)',
      ariaKeyshortcuts: '1',
    })
    list.at(-1)!.onClick()
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
