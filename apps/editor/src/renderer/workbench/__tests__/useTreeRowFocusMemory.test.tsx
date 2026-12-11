/*---------------------------------------------------------------------------------------------
 *  Tests for useTreeRowFocusMemory.ts
 *--------------------------------------------------------------------------------------------*/

import { useCallback, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TreeModel, type IVisibleNode } from '@universe-editor/workbench-ui'
import { useTreeRowFocusMemory } from '../useTreeRowFocusMemory.js'
import { resetViewFocusMemory } from '../viewFocusMemory.js'

interface Item {
  readonly id: string
}

function createModel(): TreeModel<Item> {
  const roots: Item[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  return new TreeModel<Item>({
    dataSource: {
      getId: (item) => item.id,
      hasChildren: () => false,
      getChildren: () => [],
      getRoots: () => roots,
      getParent: () => null,
    },
  })
}

function Harness({
  model,
  memoryKey,
  hideRowKey,
}: {
  model: TreeModel<Item>
  memoryKey: string | undefined
  hideRowKey?: string
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const getContainer = useCallback(() => containerRef.current, [])
  const onTreeFocus = useTreeRowFocusMemory({
    memoryKey,
    model,
    getRowKey: (item) => (item.id === hideRowKey ? undefined : item.id),
    getFallbackNode: (visible: readonly IVisibleNode<Item>[]) => visible[0],
    getContainer,
  })
  return (
    <div
      ref={containerRef}
      tabIndex={0}
      data-testid="tree"
      onFocus={() => onTreeFocus('keyboard')}
    />
  )
}

let model: TreeModel<Item>

beforeEach(() => {
  resetViewFocusMemory()
  model = createModel()
})

afterEach(() => {
  cleanup()
  model.dispose()
})

describe('useTreeRowFocusMemory', () => {
  it('seeds the fallback row when nothing is remembered', () => {
    render(<Harness model={model} memoryKey="view.a" />)
    fireEvent.focus(screen.getByTestId('tree'))
    expect(model.focused).toBe('a')
  })

  it('restores the remembered row after the view remounts', () => {
    const first = render(<Harness model={model} memoryKey="view.a" />)
    fireEvent.focus(screen.getByTestId('tree'))
    act(() => {
      model.setSelection(['b'], 'b')
    })
    first.unmount()

    // A fresh model stands in for a view that lost its component state.
    model.dispose()
    model = createModel()
    render(<Harness model={model} memoryKey="view.a" />)
    fireEvent.focus(screen.getByTestId('tree'))
    expect(model.focused).toBe('b')
  })

  it('does not remember entries without a row key', () => {
    const first = render(<Harness model={model} memoryKey="view.a" hideRowKey="b" />)
    fireEvent.focus(screen.getByTestId('tree'))
    act(() => {
      model.setSelection(['b'], 'b')
    })
    first.unmount()

    model.dispose()
    model = createModel()
    render(<Harness model={model} memoryKey="view.a" hideRowKey="b" />)
    fireEvent.focus(screen.getByTestId('tree'))
    expect(model.focused).toBe('a')
  })

  it('does not record or restore when memoryKey is undefined', () => {
    const first = render(<Harness model={model} memoryKey={undefined} />)
    fireEvent.focus(screen.getByTestId('tree'))
    act(() => {
      model.setSelection(['b'], 'b')
    })
    first.unmount()

    model.dispose()
    model = createModel()
    render(<Harness model={model} memoryKey={undefined} />)
    fireEvent.focus(screen.getByTestId('tree'))
    expect(model.focused).toBe('a')
  })
})
