import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownStreamingContext } from '../markdownStreamingContext.js'
import { MermaidBlock } from '../MermaidBlock.js'

const { renderMock } = vi.hoisted(() => ({ renderMock: vi.fn() }))
vi.mock('@universe-editor/mermaid-runtime', () => ({
  MermaidLoader: {
    ensureInitialized: () => Promise.resolve(),
    render: renderMock,
  },
}))

afterEach(() => {
  renderMock.mockReset()
})

const CODE = 'graph TD\n  A-->B'
const SVG = '<svg viewBox="0 0 100 50"><g data-testid="diagram-svg"/></svg>'

function renderBlock(streaming = false) {
  const tree = (value: boolean) => (
    <MarkdownStreamingContext.Provider value={value}>
      <MermaidBlock code={CODE} />
    </MarkdownStreamingContext.Provider>
  )
  const result = render(tree(streaming))
  return { ...result, rerenderStreaming: (value: boolean) => result.rerender(tree(value)) }
}

describe('MermaidBlock', () => {
  it('renders the mermaid svg and drops the source fallback', async () => {
    renderMock.mockResolvedValue(SVG)
    const { container } = renderBlock()

    await screen.findByTestId('mermaid-diagram')
    expect(screen.getByTestId('mermaid-block').querySelector('svg')).toBeTruthy()
    expect(container.querySelector('.md-code-block')).toBeNull()
    expect(renderMock).toHaveBeenCalledWith(CODE, 'default')
  })

  it('falls back to the mermaid source when rendering fails', async () => {
    renderMock.mockRejectedValue(new Error('bad syntax'))
    const { container } = renderBlock()

    await waitFor(() =>
      expect(container.querySelector('.md-code-block__lang')?.textContent).toBe('mermaid'),
    )
    expect(container.querySelector('pre code')?.textContent).toBe(CODE)
    expect(screen.queryByTestId('mermaid-diagram')).toBeNull()
  })

  it('keeps the tail source while streaming and renders after it seals', async () => {
    renderMock.mockResolvedValue(SVG)
    const { container, rerenderStreaming } = renderBlock(true)

    expect(container.querySelector('.md-code-block__lang')?.textContent).toBe('mermaid')
    expect(renderMock).not.toHaveBeenCalled()

    rerenderStreaming(false)
    await screen.findByTestId('mermaid-diagram')
    expect(renderMock).toHaveBeenCalledTimes(1)
  })

  it('tracks the dark theme and follows live theme changes', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    renderMock.mockResolvedValue(SVG)
    renderBlock()

    await screen.findByTestId('mermaid-diagram')
    expect(renderMock).toHaveBeenLastCalledWith(CODE, 'dark')

    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'light')
    })
    await waitFor(() => expect(renderMock).toHaveBeenLastCalledWith(CODE, 'default'))
  })

  it('retries after an offline load failure when the browser comes back online', async () => {
    let attempts = 0
    renderMock.mockImplementation(() => {
      attempts += 1
      return attempts === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(SVG)
    })
    const { container } = renderBlock()

    await waitFor(() => expect(container.querySelector('.md-code-block')).toBeTruthy())
    await waitFor(() => expect(renderMock).toHaveBeenCalledTimes(1))

    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    await screen.findByTestId('mermaid-diagram')
    expect(renderMock).toHaveBeenCalledTimes(2)
  })

  it('opens the full-screen preview and closes it with Escape or the close button', async () => {
    renderMock.mockResolvedValue(SVG)
    renderBlock()
    await screen.findByTestId('mermaid-diagram')

    fireEvent.click(screen.getByTestId('mermaid-block'))
    expect(screen.getByTestId('mermaid-preview')).toBeTruthy()
    expect(screen.getByTestId('mermaid-preview-content').querySelector('svg')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('mermaid-preview')).toBeNull())

    fireEvent.click(screen.getByTestId('mermaid-block'))
    fireEvent.click(screen.getByTestId('mermaid-preview-close'))
    await waitFor(() => expect(screen.queryByTestId('mermaid-preview')).toBeNull())
  })
})
