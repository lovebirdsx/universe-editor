/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Tests for clicking a preview block to jump to its source line.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { cleanup, render } from '@testing-library/react'
import {
  ICommandService,
  InstantiationService,
  ServiceCollection,
  URI,
} from '@universe-editor/platform'
import { MarkdownPreviewInput } from '../../../services/editor/MarkdownPreviewInput.js'
import { MARKDOWN_SHOW_SOURCE_COMMAND } from '../../../services/editor/markdownCommands.js'
import { ServicesContext } from '../../useService.js'
import { useMarkdownPreviewClickToSource } from '../useMarkdownPreviewClickToSource.js'

const SOURCE_URI = URI.file('/repo/doc.md')
const PREVIEW_INPUT = new MarkdownPreviewInput(SOURCE_URI)

function Host() {
  const rootRef = useRef<HTMLDivElement>(null)
  useMarkdownPreviewClickToSource({ rootRef, input: PREVIEW_INPUT, group: undefined })
  return (
    <div ref={rootRef} data-testid="root">
      <p data-line={2}>
        paragraph <a href="https://example.com">link</a>
      </p>
      <p data-line={4}>
        task <input type="checkbox" readOnly />
      </p>
      <div data-line={6} data-testid="mermaid">
        <div data-md-block-click-ignore="" data-testid="mermaid-viewport">
          diagram
        </div>
      </div>
    </div>
  )
}

function mount() {
  const executeCommand = vi.fn().mockResolvedValue(undefined)
  const services = new ServiceCollection()
  services.set(ICommandService, { _serviceBrand: undefined, executeCommand } as never)
  const inst = new InstantiationService(services)
  const result = render(
    <ServicesContext.Provider value={inst}>
      <Host />
    </ServicesContext.Provider>,
  )
  const root = result.container.querySelector<HTMLElement>('[data-testid="root"]')!
  return { ...result, root, executeCommand }
}

function pointerDown(target: EventTarget, x = 5, y = 5): void {
  target.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }),
  )
}

function click(target: EventTarget, detail = 1, x = 5, y = 5): void {
  target.dispatchEvent(
    new MouseEvent('click', { bubbles: true, button: 0, detail, clientX: x, clientY: y }),
  )
}

describe('useMarkdownPreviewClickToSource', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('jumps to the clicked block line after the double-click guard window', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!

    pointerDown(paragraph)
    click(paragraph)
    expect(executeCommand).not.toHaveBeenCalled()

    vi.advanceTimersByTime(500)

    expect(executeCommand).toHaveBeenCalledWith(MARKDOWN_SHOW_SOURCE_COMMAND, {
      editorId: PREVIEW_INPUT.id,
      resource: PREVIEW_INPUT.resource.toJSON(),
      line: 3,
    })
  })

  it('does not navigate when the click follows a drag', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!

    pointerDown(paragraph, 5, 5)
    click(paragraph, 1, 30, 5)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('does not navigate on a double-click word selection', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!

    pointerDown(paragraph)
    click(paragraph, 1)
    pointerDown(paragraph)
    click(paragraph, 2)
    paragraph.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('cancels a pending jump when a slow second click starts a double-click', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!

    pointerDown(paragraph)
    click(paragraph, 1)
    vi.advanceTimersByTime(350)
    pointerDown(paragraph)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('cancels a pending jump on the next keyboard or pointer gesture', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!

    pointerDown(paragraph)
    click(paragraph, 1)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))
    vi.advanceTimersByTime(500)
    expect(executeCommand).not.toHaveBeenCalled()

    pointerDown(paragraph)
    click(paragraph, 1)
    pointerDown(document.body)
    vi.advanceTimersByTime(500)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('leaves link clicks to the link handler and cancels a prior pending jump', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!
    const anchor = root.querySelector('a')!

    pointerDown(paragraph)
    click(paragraph, 1)
    pointerDown(anchor)
    click(anchor)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('leaves form controls (task checkboxes) alone inside a mapped block', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const checkbox = root.querySelector('input')!

    pointerDown(checkbox)
    click(checkbox)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('ignores Mermaid viewport clicks that drive zoom and pan', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const viewport = root.querySelector('[data-testid="mermaid-viewport"]')!

    pointerDown(viewport)
    click(viewport)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('does not navigate while text is selected', () => {
    vi.useFakeTimers()
    const { root, executeCommand } = mount()
    const paragraph = root.querySelector('p')!
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false } as Selection)

    pointerDown(paragraph)
    click(paragraph)
    vi.advanceTimersByTime(500)

    expect(executeCommand).not.toHaveBeenCalled()
  })
})
