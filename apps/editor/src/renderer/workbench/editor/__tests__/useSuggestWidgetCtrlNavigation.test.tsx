/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Ctrl+J/K routing for the Monaco completion list. The registry is the only
 *  listener early enough to claim Ctrl+K before the chord-first dispatcher.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { monaco } from '../monaco/MonacoLoader.js'
import { useSuggestWidgetCtrlNavigation } from '../useSuggestWidgetCtrlNavigation.js'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

interface FakeEditor {
  readonly trigger: ReturnType<typeof vi.fn>
  readonly getContainerDomNode: () => HTMLElement
  readonly getContribution: (id: string) => unknown
}

function mountContainer(): { container: HTMLDivElement; textarea: HTMLTextAreaElement } {
  const container = document.createElement('div')
  const textarea = document.createElement('textarea')
  container.appendChild(textarea)
  document.body.appendChild(container)
  return { container, textarea }
}

function makeEditor(container: HTMLElement, state: number): FakeEditor {
  return {
    trigger: vi.fn(),
    getContainerDomNode: () => container,
    getContribution: (id) =>
      id === 'editor.contrib.suggestController' ? { model: { state } } : null,
  }
}

function Harness({ editorRef }: { editorRef: { current: FakeEditor | null } }) {
  useSuggestWidgetCtrlNavigation(
    editorRef as unknown as {
      readonly current: monaco.editor.IStandaloneCodeEditor | null
    },
  )
  return null
}

/** Returns false when the registry consumed the stroke (preventDefault). */
function press(key: string, init: KeyboardEventInit = {}): boolean {
  return fireEvent.keyDown(window, { key, ctrlKey: true, ...init })
}

describe('useSuggestWidgetCtrlNavigation', () => {
  it('claims Ctrl+J/K and dispatches select next/prev while the widget is open', () => {
    const { container, textarea } = mountContainer()
    const editor = makeEditor(container, 1)
    render(<Harness editorRef={{ current: editor }} />)
    textarea.focus()

    expect(press('j')).toBe(false)
    expect(editor.trigger).toHaveBeenCalledWith('keyboard', 'selectNextSuggestion', null)

    expect(press('k')).toBe(false)
    expect(editor.trigger).toHaveBeenLastCalledWith('keyboard', 'selectPrevSuggestion', null)
    expect(editor.trigger).toHaveBeenCalledTimes(2)
  })

  it('leaves the global aliases alone when the widget is closed', () => {
    const { container, textarea } = mountContainer()
    const editor = makeEditor(container, 0)
    render(<Harness editorRef={{ current: editor }} />)
    textarea.focus()

    expect(press('j')).toBe(true)
    expect(press('k')).toBe(true)
    expect(editor.trigger).not.toHaveBeenCalled()
  })

  it('reads the ref per stroke, so a late-created editor still claims keys', () => {
    const { container, textarea } = mountContainer()
    const editorRef: { current: FakeEditor | null } = { current: null }
    render(<Harness editorRef={editorRef} />)
    expect(press('j')).toBe(true)

    editorRef.current = makeEditor(container, 2)
    textarea.focus()
    expect(press('j')).toBe(false)
  })

  it('only claims while focus is within the editor container', () => {
    const { container } = mountContainer()
    const editor = makeEditor(container, 1)
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    render(<Harness editorRef={{ current: editor }} />)

    outside.focus()
    expect(press('j')).toBe(true)

    container.querySelector('textarea')!.focus()
    expect(press('j')).toBe(false)
    expect(editor.trigger).toHaveBeenCalledTimes(1)
  })

  it('routes to the focused editor when two editors have the widget open', () => {
    const first = mountContainer()
    const second = mountContainer()
    const firstEditor = makeEditor(first.container, 1)
    const secondEditor = makeEditor(second.container, 1)
    render(
      <>
        <Harness editorRef={{ current: firstEditor }} />
        <Harness editorRef={{ current: secondEditor }} />
      </>,
    )

    second.textarea.focus()
    expect(press('j')).toBe(false)
    expect(secondEditor.trigger).toHaveBeenCalledTimes(1)
    expect(firstEditor.trigger).not.toHaveBeenCalled()
  })

  it('ignores extra modifiers and Ctrl+H/L', () => {
    const { container, textarea } = mountContainer()
    const editor = makeEditor(container, 1)
    render(<Harness editorRef={{ current: editor }} />)
    textarea.focus()

    expect(press('j', { shiftKey: true })).toBe(true)
    expect(press('j', { altKey: true })).toBe(true)
    expect(press('h')).toBe(true)
    expect(press('l')).toBe(true)
    expect(editor.trigger).not.toHaveBeenCalled()
  })

  it('releases the stroke after unmount', () => {
    const { container, textarea } = mountContainer()
    const editor = makeEditor(container, 1)
    const view = render(<Harness editorRef={{ current: editor }} />)
    textarea.focus()
    expect(press('j')).toBe(false)

    view.unmount()
    expect(press('j')).toBe(true)
  })
})
