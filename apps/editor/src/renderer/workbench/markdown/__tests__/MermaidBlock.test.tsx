/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Interactive Mermaid diagram: inline zoom/pan, reset, expanded overlay and the
 *  maxHeight setting. The SVG itself is mocked — geometry is covered by e2e.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import {
  ColorScheme,
  IConfigurationService,
  IThemeService,
  InstantiationService,
  ServiceCollection,
} from '@universe-editor/platform'
import type { IConfigurationService as IConfigurationServiceType } from '@universe-editor/platform'
import type { IThemeService as IThemeServiceType } from '@universe-editor/platform'
import { __resetVimSurfacesForTests, getActiveVimSurface } from '@universe-editor/workbench-ui'
import { MermaidBlock } from '../MermaidBlock.js'
import type { OpenMarkdownSymbol } from '../useMarkdownSymbolLink.js'
import type { MarkdownFileLinkHandler } from '../useMarkdownFileLink.js'
import { MERMAID_MAX_HEIGHT_SETTING } from '../mermaidOptions.js'
import { MarkdownStreamingContext } from '../markdownStreamingContext.js'
import { ServicesContext } from '../../useService.js'

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => new Promise(() => {}) },
}))

const { renderMock } = vi.hoisted(() => ({ renderMock: vi.fn() }))
vi.mock('@universe-editor/mermaid-runtime', () => ({
  MermaidLoader: {
    ensureInitialized: () => Promise.resolve({}),
    render: renderMock,
  },
}))

afterEach(() => {
  cleanup()
  __resetVimSurfacesForTests()
  renderMock.mockReset()
})

function makeThemeService(): IThemeServiceType {
  return {
    _serviceBrand: undefined,
    getColorTheme: () => ({ type: ColorScheme.DARK }),
    onDidColorThemeChange: () => ({ dispose: () => {} }),
  } as unknown as IThemeServiceType
}

function makeConfig(maxHeight: unknown): IConfigurationServiceType {
  return {
    _serviceBrand: undefined,
    get: (key: string) => (key === MERMAID_MAX_HEIGHT_SETTING ? maxHeight : undefined),
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
  } as unknown as IConfigurationServiceType
}

function renderBlock({
  code = 'graph TD; A-->B',
  maxHeight,
  streaming = false,
  openFileLink,
  openSymbolLink,
}: {
  readonly code?: string
  readonly maxHeight?: unknown
  readonly streaming?: boolean
  readonly openFileLink?: MarkdownFileLinkHandler
  readonly openSymbolLink?: OpenMarkdownSymbol
} = {}) {
  const services = new ServiceCollection()
  services.set(IThemeService, makeThemeService())
  if (maxHeight !== undefined) {
    services.set(IConfigurationService, makeConfig(maxHeight))
  }
  const inst = new InstantiationService(services)
  const tree = (isStreaming: boolean) => (
    <ServicesContext.Provider value={inst}>
      <MarkdownStreamingContext.Provider value={isStreaming}>
        <MermaidBlock
          code={code}
          {...(openFileLink !== undefined ? { openFileLink } : {})}
          {...(openSymbolLink !== undefined ? { openSymbolLink } : {})}
        />
      </MarkdownStreamingContext.Provider>
    </ServicesContext.Provider>
  )
  const result = render(tree(streaming))
  return { ...result, rerenderStreaming: (value: boolean) => result.rerender(tree(value)) }
}

/** happy-dom's WheelEvent drops MouseEvent init fields (modifiers, client coords). */
function wheel(target: Element, init: WheelEventInit): void {
  const event = new WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    deltaY: init.deltaY ?? 0,
  })
  Object.assign(event, {
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  })
  act(() => {
    target.dispatchEvent(event)
  })
}

function transformOf(testId: string): string {
  return screen.getByTestId(testId).style.transform
}

function box(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect
}

describe('MermaidBlock interactions', () => {
  it('renders the svg inside a zoomable viewport with controls', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>')
    renderBlock()
    const diagram = await screen.findByTestId('mermaid-diagram')
    expect(diagram.querySelector('svg')).toBeTruthy()
    expect(screen.getByTestId('mermaid-viewport')).toBeTruthy()
    expect(screen.getByTestId('mermaid-zoom-in-inline')).toBeTruthy()
    expect(screen.getByTestId('mermaid-expand')).toBeTruthy()
    expect(screen.getByTestId('mermaid-zoom-in-inline').getAttribute('data-hint-keys')).toBe(
      'i,+,=',
    )
    expect(screen.getByTestId('mermaid-zoom-out-inline').getAttribute('data-hint-keys')).toBe('o,-')
    expect(screen.getByTestId('mermaid-reset-inline').getAttribute('data-hint-keys')).toBe('r,0')
    expect(screen.getByTestId('mermaid-expand').getAttribute('data-hint-keys')).toBe('e')
  })

  it('zooms only when a modifier is held and resets on double-click', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    const viewport = await screen.findByTestId('mermaid-viewport')

    wheel(viewport, { deltaY: -100 })
    expect(transformOf('mermaid-content')).toBe('translate(0px, 0px) scale(1)')

    wheel(viewport, { deltaY: -100, ctrlKey: true })
    expect(transformOf('mermaid-content')).not.toBe('translate(0px, 0px) scale(1)')

    fireEvent.doubleClick(viewport)
    expect(transformOf('mermaid-content')).toBe('translate(0px, 0px) scale(1)')
  })

  it('applies the maxHeight setting to the inline viewport only', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock({ maxHeight: '300px' })
    const viewport = await screen.findByTestId('mermaid-viewport')
    expect(viewport.style.maxHeight).toBe('300px')

    cleanup()
    renderBlock({ maxHeight: 'not-a-length' })
    expect((await screen.findByTestId('mermaid-viewport')).style.maxHeight).toBe('')
  })
})

describe('MermaidBlock expanded overlay', () => {
  it('opens from the expand button and closes with Escape', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    expect(overlay.querySelector('svg')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it('closes from the close button and from a backdrop click', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    fireEvent.click(screen.getByTestId('mermaid-close'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const backdrop = await screen.findByTestId('mermaid-overlay-backdrop')
    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(backdrop)
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it('shows the overlay controls and closes on right-click', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')

    expect(screen.getByTestId('mermaid-close')).toBeTruthy()
    expect(screen.getByTestId('mermaid-zoom-in-overlay')).toBeTruthy()
    expect(screen.getByTestId('mermaid-zoom-out-overlay')).toBeTruthy()
    expect(screen.getByTestId('mermaid-reset-overlay')).toBeTruthy()

    fireEvent.contextMenu(screen.getByTestId('mermaid-overlay-stage'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    fireEvent.contextMenu(screen.getByTestId('mermaid-overlay-backdrop'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it('zooms with a plain wheel and resets inside the overlay', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const stage = await screen.findByTestId('mermaid-overlay-stage')
    wheel(stage, { deltaY: -100 })
    expect(transformOf('mermaid-overlay-content')).not.toBe('translate(0px, 0px) scale(1)')

    fireEvent.doubleClick(stage)
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1)')
  })

  it('supports vim-style keyboard zoom, pan and close in the overlay', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')

    fireEvent.keyDown(overlay, { key: 'i' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1.25)')

    fireEvent.keyDown(overlay, { key: 'o' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1)')

    fireEvent.keyDown(overlay, { key: '3' })
    fireEvent.keyDown(overlay, { key: 'i' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1.953125)')

    fireEvent.keyDown(overlay, { key: 'r' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1)')

    fireEvent.keyDown(overlay, { key: 'j' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, -40px) scale(1)')

    fireEvent.keyDown(overlay, { key: '2' })
    fireEvent.keyDown(overlay, { key: 'k' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 40px) scale(1)')

    fireEvent.keyDown(overlay, { key: '0' })
    expect(transformOf('mermaid-overlay-content')).toBe('translate(0px, 0px) scale(1)')

    fireEvent.keyDown(overlay, { key: 'q' })
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it('shows link hints inside the expanded overlay', async () => {
    renderMock.mockResolvedValue('<svg><text>src/foo.ts:2</text></svg>')
    const openFileLink = vi.fn()
    renderBlock({ openFileLink })
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    screen.getByTestId('mermaid-overlay-stage').getBoundingClientRect = () => box(0, 0, 1000, 800)
    const anchor = overlay.querySelector('[data-testid="mermaid-filepath-link"]') as HTMLElement
    expect(anchor).toBeTruthy()
    anchor.getBoundingClientRect = () => box(100, 100, 240, 120)

    fireEvent.keyDown(overlay, { key: 'f' })
    const hint = await screen.findByTestId('md-link-hint')
    expect(hint.getAttribute('data-link-label')).toBeTruthy()

    // Escape dismisses the hints; the second Escape is what closes the viewer.
    fireEvent.keyDown(overlay, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('md-link-hint')).toBeNull())
    expect(screen.getByTestId('mermaid-overlay')).toBeTruthy()

    fireEvent.keyDown(overlay, { key: 'f' })
    const label = (await screen.findByTestId('md-link-hint')).getAttribute('data-link-label')!
    fireEvent.keyDown(overlay, { key: label })
    await waitFor(() =>
      expect(openFileLink).toHaveBeenCalledWith('src/foo.ts', 2, undefined, undefined, {
        target: 'default',
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it.each([
    {
      name: 'Shift+F (to the side)',
      key: 'F',
      modifiers: { shiftKey: true },
      target: 'side',
      closes: true,
    },
    {
      name: 'Alt+F (new window)',
      key: 'f',
      modifiers: { altKey: true },
      target: 'newWindow',
      closes: false,
    },
  ])('opens expanded-overlay hints via $name', async ({ key, modifiers, target, closes }) => {
    renderMock.mockResolvedValue('<svg><text>src/foo.ts:2</text></svg>')
    const openFileLink = vi.fn()
    renderBlock({ openFileLink })
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    screen.getByTestId('mermaid-overlay-stage').getBoundingClientRect = () => box(0, 0, 1000, 800)
    const anchor = overlay.querySelector('[data-testid="mermaid-filepath-link"]') as HTMLElement
    anchor.getBoundingClientRect = () => box(100, 100, 240, 120)

    fireEvent.keyDown(overlay, { key, ...modifiers })
    const label = (await screen.findByTestId('md-link-hint')).getAttribute('data-link-label')!
    fireEvent.keyDown(overlay, { key: label })
    await waitFor(() =>
      expect(openFileLink).toHaveBeenCalledWith('src/foo.ts', 2, undefined, undefined, { target }),
    )
    await waitFor(() => expect(screen.queryByTestId('md-link-hint')).toBeNull())
    if (closes) {
      await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
      return
    }
    // A new window leaves this one untouched: keep the viewer, pan/zoom and all.
    expect(screen.getByTestId('mermaid-overlay')).toBeTruthy()
    fireEvent.keyDown(overlay, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
  })

  it('routes diagram references through the shared markdown link actions', async () => {
    renderMock.mockResolvedValue(
      '<svg><text>src/foo.ts:2</text><text><tspan>EditorService</tspan></text></svg>',
    )
    const openFileLink = vi.fn()
    const openSymbolLink = vi.fn()
    renderBlock({ code: 'graph TD\n  A["`EditorService`"]', openFileLink, openSymbolLink })
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-symbol-link'))
    expect(openSymbolLink).toHaveBeenCalledWith('EditorService', { target: 'default' })
    fireEvent.click(screen.getByTestId('mermaid-filepath-link'))
    expect(openFileLink).toHaveBeenCalledWith('src/foo.ts', 2, undefined, undefined, {
      target: 'default',
    })

    fireEvent.click(screen.getByTestId('mermaid-symbol-link'), { ctrlKey: true })
    expect(openSymbolLink).toHaveBeenLastCalledWith('EditorService', { target: 'side' })
  })

  it('keeps symbol labels plain when the shared symbol action is unavailable', async () => {
    renderMock.mockResolvedValue(
      '<svg><text>src/foo.ts:2</text><text><tspan>EditorService</tspan></text></svg>',
    )
    renderBlock({ openFileLink: vi.fn() })
    await screen.findByTestId('mermaid-diagram')

    expect(screen.queryByTestId('mermaid-symbol-link')).toBeNull()
    expect(screen.getByTestId('mermaid-filepath-link')).toBeTruthy()
  })

  it('closes the overlay when the block falls back to streaming', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    const { rerenderStreaming } = renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')

    rerenderStreaming(true)
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
    expect(screen.queryByTestId('mermaid-diagram')).toBeNull()
  })

  it('registers a fallback Vim surface on the overlay panel only', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 100 50"><g/></svg>')
    renderBlock()
    await screen.findByTestId('mermaid-diagram')
    expect(getActiveVimSurface(document)).toBeUndefined()

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    overlay.focus()
    const active = getActiveVimSurface(document)
    expect(active?.surface.kind).toBe('fallback')
    expect(active?.surface.id).toBe('vim-mermaid-fallback')
    expect(active?.surface.allowCounts).toBe(false)
    expect(active?.surfaceKey).toBe('fallback:mermaid')

    const close = screen.getByTestId('mermaid-close')
    close.focus()
    expect(getActiveVimSurface(document)).toBeUndefined()

    fireEvent.click(close)
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
    expect(getActiveVimSurface(document)).toBeUndefined()
  })

  it('pauses the fallback Vim surface while link hints own the keyboard', async () => {
    renderMock.mockResolvedValue('<svg><text>src/foo.ts:2</text></svg>')
    renderBlock({ openFileLink: vi.fn() })
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    overlay.focus()
    screen.getByTestId('mermaid-overlay-stage').getBoundingClientRect = () => box(0, 0, 1000, 800)
    const anchor = overlay.querySelector('[data-testid="mermaid-filepath-link"]') as HTMLElement
    anchor.getBoundingClientRect = () => box(100, 100, 240, 120)

    fireEvent.keyDown(overlay, { key: 'f' })
    await screen.findByTestId('md-link-hint')
    expect(getActiveVimSurface(document)).toBeUndefined()

    fireEvent.keyDown(overlay, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('md-link-hint')).toBeNull())
    expect(getActiveVimSurface(document)?.surface.id).toBe('vim-mermaid-fallback')
  })
})
