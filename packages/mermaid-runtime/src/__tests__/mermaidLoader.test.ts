import { describe, expect, it, vi } from 'vitest'
import type { Mermaid } from 'mermaid'
import { createMermaidLoader } from '../mermaidLoader.js'

function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeFakeMermaid() {
  const initialize = vi.fn()
  const render = vi.fn(async () => ({ svg: '<svg/>' }))
  return { fake: { initialize, render } as unknown as Mermaid, initialize, render }
}

describe('createMermaidLoader', () => {
  it('serializes concurrent renders and gives each call a unique id', async () => {
    const first = deferred<{ svg: string }>()
    const render = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => ({ svg: '<svg/>' }))
    const fake = { initialize: vi.fn(), render } as unknown as Mermaid
    const loader = createMermaidLoader(async () => ({ default: fake }))

    const a = loader.render('A', 'default')
    const b = loader.render('B', 'dark')

    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    expect(render).toHaveBeenCalledTimes(1)

    first.resolve({ svg: '<svg>A</svg>' })
    await expect(a).resolves.toBe('<svg>A</svg>')
    await expect(b).resolves.toBe('<svg/>')

    expect(render).toHaveBeenCalledTimes(2)
    const ids = render.mock.calls.map(([id]) => id)
    expect(new Set(ids).size).toBe(2)
  })

  it('initializes with strict security and applies the theme before each render', async () => {
    const { fake, initialize } = makeFakeMermaid()
    const importer = vi.fn(async () => ({ default: fake }))
    const loader = createMermaidLoader(importer)

    await loader.render('A', 'dark')
    await loader.render('B', 'default')

    expect(importer).toHaveBeenCalledTimes(1)
    expect(initialize).toHaveBeenNthCalledWith(1, { startOnLoad: false, securityLevel: 'strict' })
    expect(initialize).toHaveBeenNthCalledWith(2, {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'dark',
    })
    expect(initialize).toHaveBeenNthCalledWith(3, {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'default',
    })
  })

  it('reuses the loaded module for ensureInitialized and later renders', async () => {
    const { fake } = makeFakeMermaid()
    const importer = vi.fn(async () => ({ default: fake }))
    const loader = createMermaidLoader(importer)

    await loader.ensureInitialized()
    await loader.ensureInitialized()
    await loader.render('A', 'default')

    expect(importer).toHaveBeenCalledTimes(1)
  })

  it('retries the import after a failed load', async () => {
    const { fake } = makeFakeMermaid()
    const importer = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ default: fake })
    const loader = createMermaidLoader(importer)

    await expect(loader.render('A', 'default')).rejects.toThrow('offline')
    await expect(loader.render('A', 'default')).resolves.toContain('<svg')
    expect(importer).toHaveBeenCalledTimes(2)
  })

  it('keeps the queue alive after a mermaid syntax error', async () => {
    const render = vi
      .fn()
      .mockRejectedValueOnce(new Error('bad syntax'))
      .mockResolvedValueOnce({ svg: '<svg/>' })
    const fake = { initialize: vi.fn(), render } as unknown as Mermaid
    const loader = createMermaidLoader(async () => ({ default: fake }))

    await expect(loader.render('bad', 'default')).rejects.toThrow('bad syntax')
    await expect(loader.render('good', 'default')).resolves.toBe('<svg/>')
    expect(render).toHaveBeenCalledTimes(2)
  })

  it('prepares composite flowchart labels before rendering', async () => {
    const { fake, render } = makeFakeMermaid()
    const loader = createMermaidLoader(async () => ({ default: fake }))

    await loader.render('flowchart TD\n  A["`Foo` 描述 `Bar`"]', 'default')

    expect(render).toHaveBeenCalledWith(
      expect.any(String),
      'flowchart TD\n  A["<span>Foo</span> 描述 <span>Bar</span>"]',
    )
  })

  it('passes non-flowchart diagrams to mermaid unchanged', async () => {
    const { fake, render } = makeFakeMermaid()
    const loader = createMermaidLoader(async () => ({ default: fake }))
    const code = 'sequenceDiagram\n  P->>P: 调用 `run()` 完成'

    await loader.render(code, 'default')

    expect(render).toHaveBeenCalledWith(expect.any(String), code)
  })

  it('injects label isolation styles into rendered svg', async () => {
    const render = vi.fn(async () => ({
      svg: '<svg id="mermaid-render-0" width="100%"><style>#mermaid-render-0{font-size:16px;}</style></svg>',
    }))
    const fake = { initialize: vi.fn(), render } as unknown as Mermaid
    const loader = createMermaidLoader(async () => ({ default: fake }))

    const svg = await loader.render('flowchart TD\n  A[hi]', 'default')

    expect(svg).toContain('#mermaid-render-0 foreignObject p{')
    expect(svg).toContain('#mermaid-render-0{overflow-wrap:normal;word-break:normal;}')
  })
})
