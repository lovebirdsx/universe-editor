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
import { MermaidRenderCache } from '../mermaidRenderCache.js'
import { ServicesContext } from '../../useService.js'

vi.mock('../../editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { ensureInitialized: () => new Promise(() => {}) },
}))

const { renderMock } = vi.hoisted(() => ({ renderMock: vi.fn() }))
vi.mock('@universe-editor/mermaid-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@universe-editor/mermaid-runtime')>()
  return {
    ...actual,
    MermaidLoader: {
      ensureInitialized: () => Promise.resolve({}),
      render: renderMock,
    },
  }
})

afterEach(() => {
  cleanup()
  __resetVimSurfacesForTests()
  renderMock.mockReset()
  MermaidRenderCache.clear()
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
  onSubgraphToggle,
}: {
  readonly code?: string
  readonly maxHeight?: unknown
  readonly streaming?: boolean
  readonly openFileLink?: MarkdownFileLinkHandler
  readonly openSymbolLink?: OpenMarkdownSymbol
  readonly onSubgraphToggle?: (id: string, view: 'collapsed' | 'expanded') => boolean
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
          {...(onSubgraphToggle !== undefined ? { onSubgraphToggle } : {})}
        />
      </MarkdownStreamingContext.Provider>
    </ServicesContext.Provider>
  )
  const result = render(tree(streaming))
  return { ...result, rerenderStreaming: (value: boolean) => result.rerender(tree(value)) }
}

describe('MermaidBlock render cache', () => {
  it('reuses the rendered svg when the block remounts', async () => {
    let seq = 0
    renderMock.mockImplementation(async () => `<svg data-render="${++seq}" viewBox="0 0 100 50"/>`)
    const first = renderBlock({ code: 'graph TD; A-->B' })
    await screen.findByTestId('mermaid-diagram')
    const calls = renderMock.mock.calls.length

    first.unmount()
    await waitFor(() => expect(MermaidRenderCache._idleCount()).toBe(1))

    const second = renderBlock({ code: 'graph TD; A-->B' })
    expect(screen.getByTestId('mermaid-diagram')).toBeTruthy()
    expect(renderMock).toHaveBeenCalledTimes(calls)
    second.unmount()
  })
})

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

const TWO_GROUPS = [
  'flowchart TD',
  '  subgraph one [Group One]',
  '    A --> B',
  '  end',
  '  subgraph two [Group Two]',
  '    C --> D',
  '  end',
].join('\n')

const EXPANDED_SVG =
  '<svg id="mermaid-render-0">' +
  '<g class="cluster" id="mermaid-render-0-one">' +
  '<rect width="10" height="10"/>' +
  '<g class="cluster-label"><span>Group One</span></g>' +
  '</g>' +
  '<g class="cluster" id="mermaid-render-0-two">' +
  '<g class="cluster-label"><span>Group Two</span></g>' +
  '</g>' +
  '</svg>'

function svgForSubgraphs(code: string): string {
  const groups = ['one', 'two']
    .map((id) =>
      code.includes(`${id}@{ view: collapsed }`)
        ? `<g class="node" id="mermaid-render-0-${id}"><rect class="collapsed-group"/></g>`
        : `<g class="cluster" id="mermaid-render-0-${id}"><g class="cluster-label"><span>${id}</span></g></g>`,
    )
    .join('')
  return `<svg id="mermaid-render-0">${groups}</svg>`
}

function toggleOf(root: ParentNode, id = 'one'): HTMLElement {
  const el = root.querySelector(`[data-mermaid-subgraph-toggle="${id}"]`)
  if (el === null) throw new Error(`missing toggle ${id}`)
  return el as HTMLElement
}

describe('MermaidBlock subgraph toggles', () => {
  it('marks expanded cluster labels as collapse buttons', async () => {
    renderMock.mockResolvedValue(EXPANDED_SVG)
    renderBlock({ code: TWO_GROUPS })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const toggle = toggleOf(diagram, 'one')
    expect(toggle.classList.contains('cluster-label')).toBe(true)
    expect(toggle.getAttribute('data-mermaid-subgraph-view')).toBe('expanded')
    expect(toggle.getAttribute('role')).toBe('button')
    expect(toggle.getAttribute('tabindex')).toBe('0')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toContain('Group One')
    expect(toggle.getAttribute('aria-label')).toContain('Collapse')
  })

  it('marks a collapsed node as an expand button', async () => {
    const code = [
      'flowchart TD',
      '  subgraph one [Group One]',
      '    A --> B',
      '  end',
      '  one@{ view: collapsed }',
    ].join('\n')
    renderMock.mockResolvedValue(
      '<svg id="mermaid-render-0">' +
        '<g class="node" id="mermaid-render-0-one">' +
        '<rect class="basic label-container collapsed-group"/>' +
        '<line class="collapsed-separator"/>' +
        '</g>' +
        '</svg>',
    )
    renderBlock({ code })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const toggle = toggleOf(diagram, 'one')
    expect(toggle.tagName.toLowerCase()).toBe('g')
    expect(toggle.getAttribute('data-mermaid-subgraph-view')).toBe('collapsed')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toContain('Group One')
    expect(toggle.getAttribute('aria-label')).toContain('Expand')
  })

  it('routes clicks through onSubgraphToggle and reflects the new state immediately', async () => {
    renderMock.mockResolvedValue(EXPANDED_SVG)
    const onSubgraphToggle = vi.fn(() => true)
    renderBlock({ code: TWO_GROUPS, onSubgraphToggle })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const toggle = toggleOf(diagram, 'one')
    const renderCalls = renderMock.mock.calls.length

    fireEvent.click(toggle)
    expect(onSubgraphToggle).toHaveBeenCalledWith('one', 'collapsed')
    expect(toggle.getAttribute('data-mermaid-subgraph-view')).toBe('collapsed')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(renderMock).toHaveBeenCalledTimes(renderCalls)

    fireEvent.click(toggle)
    expect(onSubgraphToggle).toHaveBeenLastCalledWith('one', 'expanded')
  })

  it('falls back to a local preview override when no source handler is available', async () => {
    const rendered: string[] = []
    renderMock.mockImplementation((code: string) => {
      rendered.push(code)
      return Promise.resolve(svgForSubgraphs(code))
    })
    renderBlock({ code: TWO_GROUPS })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())

    fireEvent.click(toggleOf(diagram, 'one'))
    await waitFor(() => expect(rendered.at(-1)).toContain('one@{ view: collapsed }'))
    await waitFor(() =>
      expect(toggleOf(diagram, 'one').getAttribute('data-mermaid-subgraph-view')).toBe('collapsed'),
    )
  })

  it('keeps optimistic toggle markers while the next svg render is pending', async () => {
    let hold = false
    renderMock.mockImplementation(() =>
      hold ? new Promise<string>(() => {}) : Promise.resolve(EXPANDED_SVG),
    )
    renderBlock({ code: TWO_GROUPS })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const initialCalls = renderMock.mock.calls.length

    hold = true
    fireEvent.click(toggleOf(diagram, 'one'))
    await waitFor(() => expect(renderMock.mock.calls.length).toBeGreaterThan(initialCalls))
    // The old svg is still mounted with its original subgraph snapshot: the
    // optimistic marker must survive instead of being cleared and re-marked
    // from the not-yet-rendered collapsed state.
    expect(toggleOf(diagram, 'one').getAttribute('data-mermaid-subgraph-view')).toBe('collapsed')
    fireEvent.click(toggleOf(diagram, 'one'))
    expect(toggleOf(diagram, 'one').getAttribute('data-mermaid-subgraph-view')).toBe('expanded')
  })

  it('ignores a click after the pointer moved past the drag tolerance', async () => {
    renderMock.mockResolvedValue(EXPANDED_SVG)
    const onSubgraphToggle = vi.fn(() => true)
    renderBlock({ code: TWO_GROUPS, onSubgraphToggle })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const toggle = toggleOf(diagram, 'one')

    fireEvent.pointerDown(toggle, { button: 0, clientX: 10, clientY: 10 })
    toggle.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        detail: 1,
        clientX: 30,
        clientY: 10,
      }),
    )
    expect(onSubgraphToggle).not.toHaveBeenCalled()

    fireEvent.pointerDown(toggle, { button: 0, clientX: 10, clientY: 10 })
    toggle.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        detail: 1,
        clientX: 12,
        clientY: 12,
      }),
    )
    expect(onSubgraphToggle).toHaveBeenCalledWith('one', 'collapsed')
  })

  it('toggles with Enter and Space and ignores key repeats', async () => {
    renderMock.mockResolvedValue(EXPANDED_SVG)
    const onSubgraphToggle = vi.fn(() => true)
    renderBlock({ code: TWO_GROUPS, onSubgraphToggle })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const toggle = toggleOf(diagram, 'one')

    fireEvent.keyDown(toggle, { key: 'Enter', repeat: true })
    expect(onSubgraphToggle).not.toHaveBeenCalled()
    fireEvent.keyDown(toggle, { key: 'Enter' })
    expect(onSubgraphToggle).toHaveBeenCalledWith('one', 'collapsed')
    fireEvent.keyDown(toggle, { key: ' ' })
    expect(onSubgraphToggle).toHaveBeenLastCalledWith('one', 'expanded')
  })

  it('keeps link clicks inside a marked subgraph ahead of toggling', async () => {
    renderMock.mockResolvedValue(
      '<svg id="mermaid-render-0">' +
        '<g class="cluster" id="mermaid-render-0-one">' +
        '<g class="cluster-label"><span>Group One src/foo.ts:2</span></g>' +
        '</g>' +
        '</svg>',
    )
    const openFileLink = vi.fn()
    const onSubgraphToggle = vi.fn(() => true)
    renderBlock({ code: TWO_GROUPS, openFileLink, onSubgraphToggle })
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() => expect(toggleOf(diagram, 'one')).toBeTruthy())
    const link = diagram.querySelector('[data-mermaid-link="file"]')
    expect(link).toBeTruthy()

    fireEvent.click(link!)
    expect(openFileLink).toHaveBeenCalledWith('src/foo.ts', 2, undefined, undefined, {
      target: 'default',
    })
    expect(onSubgraphToggle).not.toHaveBeenCalled()
  })

  it('toggles a subgraph through the f link hint in the expanded overlay', async () => {
    renderMock.mockResolvedValue(EXPANDED_SVG)
    const onSubgraphToggle = vi.fn(() => true)
    renderBlock({ code: TWO_GROUPS, onSubgraphToggle })
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    const overlay = await screen.findByTestId('mermaid-overlay')
    screen.getByTestId('mermaid-overlay-stage').getBoundingClientRect = () => box(0, 0, 1000, 800)
    const target = await waitFor(() => toggleOf(overlay, 'one'))
    target.getBoundingClientRect = () => box(100, 100, 240, 120)

    fireEvent.keyDown(overlay, { key: 'f' })
    const label = (await screen.findByTestId('md-link-hint')).getAttribute('data-link-label')!
    fireEvent.keyDown(overlay, { key: label })
    expect(onSubgraphToggle).toHaveBeenCalledWith('one', 'collapsed')
  })
})
