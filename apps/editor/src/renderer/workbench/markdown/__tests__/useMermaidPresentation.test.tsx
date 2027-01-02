import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { MermaidTheme } from '@universe-editor/mermaid-runtime'
import {
  useMermaidPresentation,
  type MermaidPresentationOptions,
} from '../useMermaidPresentation.js'
import {
  MermaidRenderPool,
  mermaidRenderKey,
  type MermaidRenderArtifact,
} from '../mermaidRenderCache.js'

function artifact(source: string, svg: string): MermaidRenderArtifact {
  return {
    key: mermaidRenderKey(source, 'default'),
    source,
    theme: 'default',
    svg,
    subgraphs: [],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

type HookProps = {
  readonly source: string
  readonly theme: MermaidTheme
  readonly streaming: boolean
}

function Probe({
  source,
  options,
  testId,
}: {
  readonly source: string
  readonly options: MermaidPresentationOptions
  readonly testId: string
}) {
  const { artifact } = useMermaidPresentation(source, 'default', false, options)
  return <div data-testid={testId}>{artifact?.svg ?? 'pending'}</div>
}

const cleanups: Array<() => void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  await flushAsync()
})

describe('useMermaidPresentation', () => {
  it('restores an idle artifact before paint and does not render it again', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('graph TD; A-->B', '<svg id="cached"/>')
    pool.adopt(rendered).release()
    const render = vi.fn(async () => '<svg id="fresh"/>')

    const { result } = renderHook(
      ({ source, theme, streaming }: HookProps) =>
        useMermaidPresentation(source, theme, streaming, { pool, render }),
      {
        initialProps: { source: rendered.source, theme: 'default', streaming: false },
      },
    )

    expect(result.current.artifact).toBe(rendered)
    expect(render).not.toHaveBeenCalled()
  })

  it('keeps the artifact after unmount and reuses it on remount', async () => {
    const pool = new MermaidRenderPool()
    let seq = 0
    const render = vi.fn(async () => `<svg id="render-${++seq}"/>`)
    const initialProps: HookProps = {
      source: 'graph TD; A-->B',
      theme: 'default',
      streaming: false,
    }
    const options = { pool, render }

    const first = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps },
    )
    await waitFor(() => expect(first.result.current.artifact).not.toBeNull())
    const original = first.result.current.artifact
    const rendersBeforeRemount = render.mock.calls.length

    first.unmount()
    await flushAsync()
    expect(pool._idleCount()).toBeGreaterThan(0)

    const second = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps },
    )
    cleanups.push(second.unmount)

    expect(second.result.current.artifact).not.toBeNull()
    expect(second.result.current.artifact?.svg).toContain('<svg')
    expect(original?.svg).toContain('<svg')
    expect(render).toHaveBeenCalledTimes(rendersBeforeRemount)
  })

  it('hands the artifact to a block mounted in the same commit as the old one unmounts', () => {
    const pool = new MermaidRenderPool()
    const rendered = artifact('graph TD; A-->B', '<svg id="cached"/>')
    pool.adopt(rendered).release()
    const renderMock = vi.fn(async () => '<svg id="fresh"/>')
    const options = { pool, render: renderMock }

    const view = render(
      <Probe key="first" source={rendered.source} options={options} testId="first" />,
    )
    expect(screen.getByTestId('first').textContent).toBe('<svg id="cached"/>')
    const hitsBefore = pool.stats().hits

    view.rerender(<Probe key="second" source={rendered.source} options={options} testId="second" />)

    expect(screen.getByTestId('second').textContent).toBe('<svg id="cached"/>')
    expect(pool.stats().hits).toBe(hitsBefore + 1)
    expect(renderMock).not.toHaveBeenCalled()
    view.unmount()
  })

  it('hands distinct artifacts to simultaneous same-source blocks across a same-commit swap', async () => {
    const pool = new MermaidRenderPool()
    let seq = 0
    const renderMock = vi.fn(async () => `<svg id="r${++seq}"/>`)
    const options = { pool, render: renderMock }
    const pair = (
      <div data-testid="pair">
        <Probe key="a" source="same" options={options} testId="a" />
        <Probe key="b" source="same" options={options} testId="b" />
      </div>
    )

    const view = render(<div key="first">{pair}</div>)
    await waitFor(() => {
      expect(screen.getByTestId('a').textContent).not.toBe('pending')
      expect(screen.getByTestId('b').textContent).not.toBe('pending')
    })
    const firstA = screen.getByTestId('a').textContent
    const firstB = screen.getByTestId('b').textContent
    expect(firstA).not.toBe(firstB)
    const calls = renderMock.mock.calls.length

    view.rerender(<div key="second">{pair}</div>)

    expect(screen.getByTestId('a').textContent).not.toBe('pending')
    expect(screen.getByTestId('b').textContent).not.toBe('pending')
    expect(screen.getByTestId('a').textContent).not.toBe(screen.getByTestId('b').textContent)
    expect(renderMock).toHaveBeenCalledTimes(calls)
    view.unmount()
  })

  it('keeps the displayed artifact leased while a replacement renders', async () => {
    const pool = new MermaidRenderPool()
    const placeholder = artifact('A', '<svg id="a"/>')
    pool.adopt(placeholder).release()
    const next = deferred<string>()
    const render = vi.fn(() => next.promise)
    const options = { pool, render }

    const { result, rerender, unmount } = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps: { source: 'A', theme: 'default', streaming: false } },
    )
    cleanups.push(unmount)
    expect(result.current.artifact).toBe(placeholder)

    const keyA = mermaidRenderKey('A', 'default')
    expect(pool.acquireIdle(keyA)).toBeUndefined()

    rerender({ source: 'B', theme: 'default', streaming: false })
    expect(result.current.artifact).toBe(placeholder)
    expect(pool.acquireIdle(keyA)).toBeUndefined()

    await act(async () => {
      next.resolve('<svg id="b"/>')
      await next.promise
    })
    await waitFor(() => expect(result.current.artifact?.svg).toBe('<svg id="b"/>'))

    expect(pool.acquireIdle(keyA)?.artifact).toBe(placeholder)
    expect(render).toHaveBeenCalled()
  })

  it('ignores a late result from a superseded source', async () => {
    const pool = new MermaidRenderPool()
    const pending = new Map<string, ReturnType<typeof deferred<string>>>()
    const render = vi.fn((source: string) => {
      let entry = pending.get(source)
      if (entry === undefined) {
        entry = deferred<string>()
        pending.set(source, entry)
      }
      return entry.promise
    })
    const options = { pool, render }

    const { result, rerender, unmount } = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps: { source: 'A', theme: 'default', streaming: false } },
    )
    cleanups.push(unmount)

    rerender({ source: 'B', theme: 'default', streaming: false })
    await act(async () => {
      pending.get('B')!.resolve('<svg id="b"/>')
      await pending.get('B')!.promise
    })
    await waitFor(() => expect(result.current.artifact?.svg).toBe('<svg id="b"/>'))

    await act(async () => {
      pending.get('A')!.resolve('<svg id="a"/>')
      await pending.get('A')!.promise
    })
    expect(result.current.artifact?.svg).toBe('<svg id="b"/>')
    expect(pool.acquireIdle(mermaidRenderKey('A', 'default'))?.artifact.svg).toBe('<svg id="a"/>')
  })

  it('does not cache failures and retries after remount', async () => {
    const pool = new MermaidRenderPool()
    let fail = true
    const render = vi.fn(async () => {
      if (fail) throw new Error('bad diagram')
      return '<svg id="ok"/>'
    })
    const options = { pool, render }
    const initialProps: HookProps = { source: 'bad', theme: 'default', streaming: false }

    const first = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps },
    )
    await waitFor(() => expect(first.result.current.failed).toBe(true))
    expect(first.result.current.artifact).toBeNull()
    expect(pool._idleCount()).toBe(0)

    first.unmount()
    await flushAsync()
    fail = false
    const calls = render.mock.calls.length
    const second = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps },
    )
    cleanups.push(second.unmount)

    await waitFor(() => expect(second.result.current.artifact?.svg).toBe('<svg id="ok"/>'))
    expect(render.mock.calls.length).toBeGreaterThan(calls)
  })

  it('clears the display while streaming and reuses it when streaming ends', async () => {
    const pool = new MermaidRenderPool()
    const render = vi.fn(async () => '<svg id="streamed"/>')
    const options = { pool, render }
    const initialProps: HookProps = {
      source: 'graph TD; A-->B',
      theme: 'default',
      streaming: false,
    }

    const { result, rerender, unmount } = renderHook(
      (props: HookProps) =>
        useMermaidPresentation(props.source, props.theme, props.streaming, options),
      { initialProps },
    )
    cleanups.push(unmount)
    await waitFor(() => expect(result.current.artifact).not.toBeNull())
    const calls = render.mock.calls.length

    rerender({ ...initialProps, streaming: true })
    expect(result.current.artifact).toBeNull()

    rerender({ ...initialProps, streaming: false })
    await waitFor(() => expect(result.current.artifact?.svg).toBe('<svg id="streamed"/>'))
    expect(render).toHaveBeenCalledTimes(calls)
  })

  it('gives simultaneous blocks distinct artifacts', async () => {
    const pool = new MermaidRenderPool()
    let seq = 0
    const render = vi.fn(async () => `<svg id="render-${++seq}"/>`)
    const options = { pool, render }

    const { result, unmount } = renderHook(() => [
      useMermaidPresentation('same', 'default', false, options),
      useMermaidPresentation('same', 'default', false, options),
    ])
    cleanups.push(unmount)

    await waitFor(() => {
      expect(result.current[0]?.artifact?.svg).toBeTruthy()
      expect(result.current[1]?.artifact?.svg).toBeTruthy()
    })
    const first = result.current[0]?.artifact?.svg
    const second = result.current[1]?.artifact?.svg
    expect(first).toBeTruthy()
    expect(second).toBeTruthy()
    expect(first).not.toBe(second)
  })

  it('reuses cached artifacts for both simultaneous same-source blocks after a tab-switch remount', async () => {
    const pool = new MermaidRenderPool()
    let seq = 0
    const renderMock = vi.fn(async () => `<svg id="r${++seq}"/>`)
    const options = { pool, render: renderMock }
    const pair = (
      <div>
        <Probe source="same" options={options} testId="a" />
        <Probe source="same" options={options} testId="b" />
      </div>
    )

    const first = render(pair)
    await waitFor(() => {
      expect(screen.getByTestId('a').textContent).not.toBe('pending')
      expect(screen.getByTestId('b').textContent).not.toBe('pending')
    })
    const calls = renderMock.mock.calls.length

    first.unmount()
    await flushAsync()

    const second = render(pair)
    expect(screen.getByTestId('a').textContent).not.toBe('pending')
    expect(screen.getByTestId('b').textContent).not.toBe('pending')
    expect(screen.getByTestId('a').textContent).not.toBe(screen.getByTestId('b').textContent)
    expect(renderMock).toHaveBeenCalledTimes(calls)
    second.unmount()
  })
})
