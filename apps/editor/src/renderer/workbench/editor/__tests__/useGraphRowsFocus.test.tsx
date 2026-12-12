/*---------------------------------------------------------------------------------------------
 *  useGraphRowsFocus — deferred row-list focus. The listbox disappears while the
 *  graph loads, so the request has to survive renders and remounts, but must not
 *  steal focus from a search box / another group the user moved to in between.
 *--------------------------------------------------------------------------------------------*/

import { StrictMode, useRef, type RefObject } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Event, type IEditorGroup, type IEditorInput } from '@universe-editor/platform'
import type { GraphRowsFocusTarget } from '../../../services/editor/graphRowsFocus.js'
import {
  requestGraphRowsFocus,
  takeGraphRowsFocusRequest,
} from '../../../services/editor/graphRowsFocus.js'
import { useGraphRowsFocus, type GraphRowsFocusHandle } from '../../gitGraph/useGraphRowsFocus.js'

afterEach(() => {
  cleanup()
})

interface HarnessProps {
  readonly input: IEditorInput
  readonly group: IEditorGroup | null
  readonly target: GraphRowsFocusTarget
  readonly showList: boolean
  readonly handleRef: { current: GraphRowsFocusHandle | null }
  readonly listRef?: RefObject<HTMLDivElement | null>
}

function Harness({ input, group, target, showList, handleRef, listRef }: HarnessProps) {
  const ownRef = useRef<HTMLDivElement>(null)
  const scrollRef = listRef ?? ownRef
  const handle = useGraphRowsFocus({ input, group, target, scrollRef })
  handleRef.current = handle
  return (
    <div data-group-id="7">
      <div data-testid="editor-group-body" tabIndex={-1}>
        <input data-testid="search" />
        {showList && <div data-testid="list" tabIndex={0} ref={scrollRef} />}
      </div>
    </div>
  )
}

function makeInput(): IEditorInput {
  return {} as IEditorInput
}

function makeGroup(id = 7): IEditorGroup {
  return { id, onDidActiveEditorChange: Event.None } as unknown as IEditorGroup
}

function makeTarget(): GraphRowsFocusTarget {
  return { focusRows: null, focusRowsByGroup: new Map() }
}

function list(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[data-testid="list"]')
}

function search(container: HTMLElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('[data-testid="search"]')!
}

function groupBody(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-testid="editor-group-body"]')!
}

function renderHarness(overrides: Partial<HarnessProps> = {}) {
  const props: HarnessProps = {
    input: makeInput(),
    group: makeGroup(),
    target: makeTarget(),
    showList: false,
    handleRef: { current: null },
    ...overrides,
  }
  const view = render(<Harness {...props} />)
  return {
    ...view,
    props,
    rerenderHarness(next: Partial<HarnessProps>) {
      Object.assign(props, next)
      view.rerender(<Harness {...props} />)
    },
  }
}

describe('useGraphRowsFocus', () => {
  it('reports whether the list is mounted and focuses it immediately', () => {
    const { container, props } = renderHarness({ showList: true })
    expect(props.handleRef.current!.requestFocus()).toBe(true)
    expect(document.activeElement).toBe(list(container))
  })

  it('unregisters its callbacks on unmount', () => {
    const { props } = renderHarness({ showList: true })
    expect(props.target.focusRows).not.toBeNull()
    expect(props.target.focusRowsByGroup.has(7)).toBe(true)

    cleanup()

    expect(props.target.focusRows).toBeNull()
    expect(props.target.focusRowsByGroup.size).toBe(0)
  })

  it('consumes a request queued before mount, including under StrictMode', () => {
    const input = makeInput()
    const group = makeGroup()
    const target = makeTarget()
    const handleRef: { current: GraphRowsFocusHandle | null } = { current: null }
    expect(requestGraphRowsFocus(input, target, 7)).toBe(false)

    const view = render(
      <StrictMode>
        <Harness
          input={input}
          group={group}
          target={target}
          showList={false}
          handleRef={handleRef}
        />
      </StrictMode>,
    )
    // The request survived the StrictMode cleanup between the two mount passes.
    expect(takeGraphRowsFocusRequest(input, 7)).toBe(false)

    view.rerender(
      <StrictMode>
        <Harness input={input} group={group} target={target} showList handleRef={handleRef} />
      </StrictMode>,
    )
    expect(document.activeElement).toBe(list(view.container))
  })

  it('does not steal focus from a search box the user moved to while loading', () => {
    const { container, props, rerenderHarness } = renderHarness()
    props.handleRef.current!.requestFocus()
    search(container).focus()

    rerenderHarness({ showList: true })

    expect(document.activeElement).toBe(search(container))
  })

  it('does not steal focus when a control inside the group body was the baseline', () => {
    const { container, props, rerenderHarness } = renderHarness()
    search(container).focus()
    expect(props.handleRef.current!.requestFocus()).toBe(false)

    rerenderHarness({ showList: true })

    expect(document.activeElement).toBe(search(container))
  })

  it('keeps the request when focus is on the same group’s editor body', () => {
    const { container, props, rerenderHarness } = renderHarness()
    // requestFocus says "not ready" → focusEditorInput falls back to the body.
    expect(props.handleRef.current!.requestFocus()).toBe(false)
    groupBody(container).focus()

    rerenderHarness({ showList: true })

    expect(document.activeElement).toBe(list(container))
  })

  it('does not treat another group’s body as its own fallback', () => {
    const { props, rerenderHarness } = renderHarness()
    props.handleRef.current!.requestFocus()

    const otherGroup = document.createElement('div')
    otherGroup.setAttribute('data-group-id', '8')
    const otherBody = document.createElement('div')
    otherBody.setAttribute('data-testid', 'editor-group-body')
    otherBody.tabIndex = -1
    otherGroup.append(otherBody)
    document.body.append(otherGroup)
    otherBody.focus()

    rerenderHarness({ showList: true })

    expect(document.activeElement).toBe(otherBody)
    otherGroup.remove()
  })

  it('drops the request when focus moved outside the graph', () => {
    const { props, rerenderHarness } = renderHarness()
    props.handleRef.current!.requestFocus()

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()

    rerenderHarness({ showList: true })

    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('re-arms only when the list itself held focus before a reload', () => {
    const { container, props, rerenderHarness } = renderHarness({ showList: true })
    const loaded = list(container)!
    loaded.focus()

    props.handleRef.current!.retainBeforeReload()
    rerenderHarness({ showList: false })
    rerenderHarness({ showList: true })
    expect(document.activeElement).toBe(list(container))

    // Focus on the toolbar/search side: a reload must not yank it into the list.
    search(container).focus()
    props.handleRef.current!.retainBeforeReload()
    rerenderHarness({ showList: false })
    rerenderHarness({ showList: true })
    expect(document.activeElement).toBe(search(container))
  })

  it('ignores the reload request when the list is not mounted at all', () => {
    const { container, props, rerenderHarness } = renderHarness()
    props.handleRef.current!.retainBeforeReload()
    rerenderHarness({ showList: true })

    expect(document.activeElement).not.toBe(list(container))
  })

  it('keeps the target callbacks stable across renders', () => {
    const { props, rerenderHarness } = renderHarness({ showList: true })
    const first = props.target.focusRowsByGroup.get(7)
    expect(first).toBeDefined()

    rerenderHarness({ showList: false })
    expect(props.target.focusRowsByGroup.get(7)).toBe(first)
  })
})
