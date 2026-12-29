/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Viewing state survives the unmount caused by switching session/editor tabs.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, type ReactNode } from 'react'
import {
  ColorScheme,
  IThemeService,
  InstantiationService,
  ServiceCollection,
} from '@universe-editor/platform'
import type { IThemeService as IThemeServiceType } from '@universe-editor/platform'
import { AcpChatViewStateCache } from '../../../services/acp/session/acpChatViewStateCache.js'
import type { MermaidViewStateStore } from '../../../services/acp/session/acpMermaidViewState.js'
import { MermaidBlock } from '../MermaidBlock.js'
import { MarkdownStreamingContext } from '../markdownStreamingContext.js'
import { MermaidRenderCache } from '../mermaidRenderCache.js'
import {
  MermaidOverlayAutoFocusProvider,
  MermaidViewStateScope,
} from '../mermaidViewStateContext.js'
import { EditorSlotVisibleContext } from '../../editor/EditorGroupContext.js'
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

const SCOPED_SVG = '<svg viewBox="0 0 100 50"><rect width="100" height="50"/></svg>'
const TWO_GROUPS = [
  'flowchart TD',
  '  subgraph one [Group One]',
  '    A --> B',
  '  end',
  '  subgraph two [Group Two]',
  '    C --> D',
  '  end',
].join('\n')

function svgForSubgraphs(code: string): string {
  return ['one', 'two']
    .map((id) =>
      code.includes(`${id}@{ view: collapsed }`)
        ? `<g class="node" id="mermaid-render-0-${id}"><rect class="collapsed-group"/></g>`
        : `<g class="cluster" id="mermaid-render-0-${id}"><g class="cluster-label"><span>${id}</span></g></g>`,
    )
    .join('')
}

function makeServices(): InstantiationService {
  const services = new ServiceCollection()
  services.set(IThemeService, {
    _serviceBrand: undefined,
    getColorTheme: () => ({ type: ColorScheme.DARK }),
    onDidColorThemeChange: () => ({ dispose: () => {} }),
  } as unknown as IThemeServiceType)
  return new InstantiationService(services)
}

function tree(
  store: MermaidViewStateStore,
  path: readonly (string | number)[],
  code = 'graph TD; A-->B',
  overlayAutoFocus = true,
  slotVisible = true,
) {
  const inst = makeServices()
  const content = (index: number): ReactNode => {
    if (index === path.length) return <MermaidBlock code={code} />
    return (
      <MermaidViewStateScope store={index === 0 ? store : undefined} segment={path[index]}>
        {content(index + 1)}
      </MermaidViewStateScope>
    )
  }
  return (
    <ServicesContext.Provider value={inst}>
      <MarkdownStreamingContext.Provider value={false}>
        <MermaidOverlayAutoFocusProvider value={overlayAutoFocus}>
          <EditorSlotVisibleContext.Provider value={slotVisible}>
            {content(0)}
          </EditorSlotVisibleContext.Provider>
        </MermaidOverlayAutoFocusProvider>
      </MarkdownStreamingContext.Provider>
    </ServicesContext.Provider>
  )
}

function renderAt(
  store: MermaidViewStateStore,
  path: readonly (string | number)[],
  code?: string,
  overlayAutoFocus?: boolean,
) {
  return render(tree(store, path, code, overlayAutoFocus))
}

function transformOf(testId: string): string {
  return screen.getByTestId(testId).style.transform
}

afterEach(() => {
  cleanup()
  renderMock.mockReset()
  MermaidRenderCache.clear()
  AcpChatViewStateCache._resetForTests()
})

describe('Mermaid viewing state across remounts', () => {
  it('restores inline zoom/pan for the same session view and occurrence', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'group:0', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-zoom-in-inline'))
    const zoomed = transformOf('mermaid-content')
    expect(zoomed).toContain('scale(1.25)')
    expect(store.read(JSON.stringify(path), 'graph TD; A-->B')?.inline.scale).toBeGreaterThan(1)
    first.unmount()

    renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe(zoomed)
  })

  it('restores inline pan as well as zoom', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')

    fireEvent.pointerDown(screen.getByTestId('mermaid-viewport'), {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 24, clientY: 12 })
    fireEvent.pointerUp(document, { pointerId: 1 })
    const moved = transformOf('mermaid-content')
    expect(moved).toBe('translate(24px, 12px) scale(1)')
    first.unmount()

    renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe(moved)
  })

  it('isolates two diagrams with identical source in the same view', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const pathA = ['slot:1', 'fence:0:3'] as const
    const pathB = ['slot:1', 'fence:1:7'] as const
    const first = renderAt(store, pathA)
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-zoom-in-inline'))
    const zoomedA = transformOf('mermaid-content')
    first.unmount()

    const second = renderAt(store, pathB)
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe('translate(0px, 0px) scale(1)')
    second.unmount()

    renderAt(store, pathA)
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe(zoomedA)
  })

  it('keeps an expanded viewer and its transform until explicitly closed', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    fireEvent.click(screen.getByTestId('mermaid-zoom-in-overlay'))
    const overlayTransform = transformOf('mermaid-overlay-content')
    expect(store.hasExpandedView()).toBe(true)
    first.unmount()

    const second = renderAt(store, path)
    await screen.findByTestId('mermaid-overlay')
    expect(transformOf('mermaid-overlay-content')).toBe(overlayTransform)

    fireEvent.click(screen.getByTestId('mermaid-close'))
    expect(screen.queryByTestId('mermaid-overlay')).toBeNull()
    expect(store.hasExpandedView()).toBe(false)
    second.unmount()

    renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    expect(screen.queryByTestId('mermaid-overlay')).toBeNull()
  })

  it('does not restore a view saved for different source', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path, 'graph TD; A-->B')
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-zoom-in-inline'))
    first.unmount()

    renderAt(store, path, 'graph TD; A-->C')
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe('translate(0px, 0px) scale(1)')
  })

  it('invalidates a snapshot when the same mounted fence changes source', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path, 'graph TD; A-->B')
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-zoom-in-inline'))
    const zoomed = transformOf('mermaid-content')

    first.rerender(tree(store, path, 'graph TD; A-->C'))
    await waitFor(() => expect(store.read(JSON.stringify(path), 'graph TD; A-->B')).toBeUndefined())
    expect(transformOf('mermaid-content')).toBe(zoomed)
    first.unmount()

    renderAt(store, path, 'graph TD; A-->C')
    await screen.findByTestId('mermaid-diagram')
    expect(transformOf('mermaid-content')).toBe('translate(0px, 0px) scale(1)')
  })

  it('returns focus to the inline viewport when a restored overlay closes', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    first.unmount()

    renderAt(store, path)
    const overlay = await screen.findByTestId('mermaid-overlay')
    await waitFor(() => expect(document.activeElement).toBe(overlay))
    fireEvent.click(screen.getByTestId('mermaid-close'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('mermaid-viewport')))
  })

  it('leaves focus alone for a restored overlay when focus auto-focus is disabled', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    first.unmount()

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    try {
      renderAt(store, path, undefined, false)
      await screen.findByTestId('mermaid-overlay')
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })

  it('unmounts an open overlay while the slot is hidden and restores it with its zoom', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path)
    await screen.findByTestId('mermaid-diagram')
    fireEvent.click(screen.getByTestId('mermaid-expand'))
    await screen.findByTestId('mermaid-overlay')
    fireEvent.click(screen.getByTestId('mermaid-zoom-in-overlay'))
    const overlayTransform = transformOf('mermaid-overlay-content')

    first.rerender(tree(store, path, 'graph TD; A-->B', true, false))
    expect(screen.queryByTestId('mermaid-overlay')).toBeNull()
    expect(screen.getByTestId('mermaid-diagram')).toBeTruthy()

    first.rerender(tree(store, path, 'graph TD; A-->B', true, true))
    await screen.findByTestId('mermaid-overlay')
    expect(transformOf('mermaid-overlay-content')).toBe(overlayTransform)

    fireEvent.click(screen.getByTestId('mermaid-close'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-overlay')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('mermaid-viewport')))
  })

  it('does not write on mount, including the StrictMode rehearsal', async () => {
    renderMock.mockResolvedValue(SCOPED_SVG)
    const store: MermaidViewStateStore = {
      read: vi.fn(() => undefined),
      write: vi.fn(),
      delete: vi.fn(),
      hasExpandedView: vi.fn(() => false),
      markExpandedMounted: vi.fn(() => () => undefined),
      hasMountedExpandedView: vi.fn(() => false),
    }
    render(<StrictMode>{tree(store, ['slot:1', 'fence:0:3'])}</StrictMode>)
    await screen.findByTestId('mermaid-diagram')
    expect(store.write).not.toHaveBeenCalled()
    expect(store.delete).not.toHaveBeenCalled()
  })

  it('restores a local subgraph collapse for unchanged source', async () => {
    renderMock.mockImplementation((code: string) =>
      Promise.resolve(`<svg id="mermaid-render-0">${svgForSubgraphs(code)}</svg>`),
    )
    const store = AcpChatViewStateCache.mermaidViewState('s1', 'g1:input')
    const path = ['slot:1', 'fence:0:3'] as const
    const first = renderAt(store, path, TWO_GROUPS)
    const diagram = await screen.findByTestId('mermaid-diagram')
    await waitFor(() =>
      expect(diagram.querySelector('[data-mermaid-subgraph-toggle="one"]')).not.toBeNull(),
    )
    fireEvent.click(diagram.querySelector('[data-mermaid-subgraph-toggle="one"]') as HTMLElement)
    await waitFor(() =>
      expect(
        diagram
          .querySelector('[data-mermaid-subgraph-toggle="one"]')
          ?.getAttribute('data-mermaid-subgraph-view'),
      ).toBe('collapsed'),
    )
    first.unmount()

    renderAt(store, path, TWO_GROUPS)
    const remounted = await screen.findByTestId('mermaid-diagram')
    await waitFor(() =>
      expect(
        remounted
          .querySelector('[data-mermaid-subgraph-toggle="one"]')
          ?.getAttribute('data-mermaid-subgraph-view'),
      ).toBe('collapsed'),
    )
  })
})
