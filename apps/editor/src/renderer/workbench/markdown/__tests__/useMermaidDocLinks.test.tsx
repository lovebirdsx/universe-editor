/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Click / modified-Enter routing for Mermaid reference anchors.
 *--------------------------------------------------------------------------------------------*/

import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { OpenTarget } from '../../../services/editor/openTarget.js'
import { useMermaidDocLinks, type MermaidLinkActions } from '../useMermaidDocLinks.js'
import { useMermaidSvgContent } from '../useMermaidSvgContent.js'

const FILE_SVG = '<svg><text>src/foo.ts:42</text></svg>'
const SYMBOL_SVG = '<svg><text><tspan>EditorService</tspan></text></svg>'

afterEach(cleanup)

function makeActions(): MermaidLinkActions {
  return { openFile: vi.fn(), openSymbol: vi.fn() }
}

function Harness({
  actions,
  svg,
  symbolLabels,
  onActivated,
}: {
  readonly actions: MermaidLinkActions | undefined
  readonly svg: string
  readonly symbolLabels: ReadonlySet<string>
  readonly onActivated: ((target: OpenTarget) => void) | undefined
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  useMermaidSvgContent(contentRef, svg)
  const handlers = useMermaidDocLinks({
    contentRef,
    svg,
    symbolLabels,
    linkClass: 'ref',
    actions,
    ...(onActivated !== undefined ? { onActivated } : {}),
  })
  return (
    <div
      ref={contentRef}
      data-testid="content"
      onClick={handlers.onClick}
      onKeyDown={handlers.onKeyDown}
    />
  )
}

function renderHarness({
  actions,
  svg,
  symbolLabels = new Set<string>(),
  onActivated,
}: {
  readonly actions: MermaidLinkActions | undefined
  readonly svg: string
  readonly symbolLabels?: ReadonlySet<string>
  readonly onActivated?: (target: OpenTarget) => void
}) {
  render(
    <Harness actions={actions} svg={svg} symbolLabels={symbolLabels} onActivated={onActivated} />,
  )
  return screen.getByTestId('content')
}

function anchor(root: HTMLElement, kind: 'file' | 'symbol'): Element {
  const found = root.querySelector(`a[data-mermaid-link="${kind}"]`)
  if (found === null) throw new Error(`missing ${kind} anchor`)
  return found
}

describe('useMermaidDocLinks', () => {
  it('opens a file path on click and calls onActivated', () => {
    const actions = makeActions()
    const onActivated = vi.fn()
    const root = renderHarness({ actions, svg: FILE_SVG, onActivated })
    fireEvent.click(anchor(root, 'file'))
    expect(actions.openFile).toHaveBeenCalledWith('src/foo.ts', 42, undefined, undefined, {
      target: 'default',
    })
    expect(onActivated).toHaveBeenCalledTimes(1)
    expect(onActivated).toHaveBeenCalledWith('default')
  })

  it('opens a bare filename with a line range on click', () => {
    const actions = makeActions()
    const root = renderHarness({
      actions,
      svg: '<svg><text>ShowTimelineConfigOperation.ts:324-362</text></svg>',
    })
    fireEvent.click(anchor(root, 'file'))
    expect(actions.openFile).toHaveBeenCalledWith(
      'ShowTimelineConfigOperation.ts',
      324,
      undefined,
      362,
      { target: 'default' },
    )
  })

  it('opens a whole-label bare filename on click', () => {
    const actions = makeActions()
    const root = renderHarness({
      actions,
      svg: '<svg><text>ShowTimelineConfigOperation.ts</text></svg>',
    })
    fireEvent.click(anchor(root, 'file'))
    expect(actions.openFile).toHaveBeenCalledWith(
      'ShowTimelineConfigOperation.ts',
      undefined,
      undefined,
      undefined,
      { target: 'default' },
    )
  })

  it('routes Ctrl/Cmd and Alt clicks to side and new-window targets', () => {
    const actions = makeActions()
    const onActivated = vi.fn()
    const root = renderHarness({ actions, svg: FILE_SVG, onActivated })
    fireEvent.click(anchor(root, 'file'), { ctrlKey: true })
    fireEvent.click(anchor(root, 'file'), { altKey: true })
    expect(actions.openFile).toHaveBeenNthCalledWith(1, 'src/foo.ts', 42, undefined, undefined, {
      target: 'side',
    })
    expect(actions.openFile).toHaveBeenNthCalledWith(2, 'src/foo.ts', 42, undefined, undefined, {
      target: 'newWindow',
    })
    expect(onActivated).toHaveBeenNthCalledWith(1, 'side')
    expect(onActivated).toHaveBeenNthCalledWith(2, 'newWindow')
  })

  it('opens a symbol on click', () => {
    const actions = makeActions()
    const root = renderHarness({
      actions,
      svg: SYMBOL_SVG,
      symbolLabels: new Set(['EditorService']),
    })
    fireEvent.click(anchor(root, 'symbol'))
    expect(actions.openSymbol).toHaveBeenCalledWith('EditorService', 'default')
  })

  it('opens an inline backtick symbol without source candidates', () => {
    const actions = makeActions()
    const root = renderHarness({
      actions,
      svg: '<svg><text>调用 `EditorService` 完成</text></svg>',
    })
    expect(root.textContent).toBe('调用 EditorService 完成')
    fireEvent.click(anchor(root, 'symbol'))
    expect(actions.openSymbol).toHaveBeenCalledWith('EditorService', 'default')
  })

  it('keeps inline symbols inert when openSymbol is unavailable', () => {
    const openFile = vi.fn()
    const root = renderHarness({
      actions: { openFile },
      svg: '<svg><text>`Foo` src/foo.ts:1</text></svg>',
    })
    expect(root.querySelector('a[data-mermaid-link="symbol"]')).toBeNull()
    expect(root.textContent).toBe('`Foo` src/foo.ts:1')
    fireEvent.click(anchor(root, 'file'))
    expect(openFile).toHaveBeenCalledWith('src/foo.ts', 1, undefined, undefined, {
      target: 'default',
    })
  })

  it('routes modified Enter but leaves plain Enter to the native anchor', () => {
    const actions = makeActions()
    const root = renderHarness({ actions, svg: FILE_SVG })
    const fileAnchor = anchor(root, 'file')
    fireEvent.keyDown(fileAnchor, { key: 'Enter' })
    expect(actions.openFile).not.toHaveBeenCalled()
    fireEvent.keyDown(fileAnchor, { key: 'Enter', ctrlKey: true })
    fireEvent.keyDown(fileAnchor, { key: 'Enter', altKey: true })
    expect(actions.openFile).toHaveBeenCalledTimes(2)
    expect(actions.openFile).toHaveBeenNthCalledWith(1, 'src/foo.ts', 42, undefined, undefined, {
      target: 'side',
    })
    expect(actions.openFile).toHaveBeenNthCalledWith(2, 'src/foo.ts', 42, undefined, undefined, {
      target: 'newWindow',
    })
  })

  it('ignores clicks on non-reference content', () => {
    const actions = makeActions()
    const root = renderHarness({ actions, svg: '<p>plain text</p>' })
    fireEvent.click(root.querySelector('p')!)
    expect(actions.openFile).not.toHaveBeenCalled()
    expect(actions.openSymbol).not.toHaveBeenCalled()
  })

  it('keeps the diagram inert when actions are unavailable', () => {
    const root = renderHarness({
      actions: undefined,
      svg: FILE_SVG,
      symbolLabels: new Set(['Foo']),
    })
    expect(root.querySelector('a')).toBeNull()
    fireEvent.click(root)
  })

  it('keeps anchors when the parent re-renders with the same svg', () => {
    const actions = makeActions()
    const symbolLabels = new Set(['Foo'])
    const svg = '<svg><text>src/foo.ts:1</text><text><tspan>Foo</tspan></text></svg>'
    const { rerender } = render(
      <Harness actions={actions} svg={svg} symbolLabels={symbolLabels} onActivated={undefined} />,
    )
    const root = screen.getByTestId('content')
    expect(root.querySelectorAll('a[data-mermaid-link]')).toHaveLength(2)
    rerender(
      <Harness actions={actions} svg={svg} symbolLabels={symbolLabels} onActivated={undefined} />,
    )
    expect(root.querySelectorAll('a[data-mermaid-link]')).toHaveLength(2)
    fireEvent.click(anchor(root, 'file'))
    expect(actions.openFile).toHaveBeenCalledTimes(1)
  })

  it('wraps each reference once under StrictMode double effects', () => {
    const root = renderHarness({
      actions: makeActions(),
      svg: '<svg><text>src/foo.ts:1</text><text><tspan>Foo</tspan></text></svg>',
      symbolLabels: new Set(['Foo']),
    })
    expect(root.querySelectorAll('a[data-mermaid-link="file"]')).toHaveLength(1)
    expect(root.querySelectorAll('a[data-mermaid-link="symbol"]')).toHaveLength(1)
  })
})
