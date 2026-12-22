import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachEditorMouseNavigation } from '../editorMouseNavigation.js'

function mouseEvent(type: string, init: MouseEventInit): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
}

describe('attachEditorMouseNavigation', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('navigates once on Alt + side-button press and suppresses both press and release', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    root.append(child)
    document.body.append(root)
    const onNavigate = vi.fn()
    attachEditorMouseNavigation(root, onNavigate)

    const down = mouseEvent('mousedown', { button: 3, altKey: true })
    child.dispatchEvent(down)
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('next')
    expect(down.defaultPrevented).toBe(true)

    const up = mouseEvent('mouseup', { button: 3 })
    child.dispatchEvent(up)
    expect(onNavigate).toHaveBeenCalledOnce()
    expect(up.defaultPrevented).toBe(true)

    const forward = mouseEvent('mousedown', { button: 4, altKey: true })
    child.dispatchEvent(forward)
    expect(onNavigate).toHaveBeenLastCalledWith('previous')
  })

  it('leaves side buttons without Alt, other buttons, and presses outside untouched', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    const outside = document.createElement('div')
    root.append(child)
    document.body.append(root, outside)
    const onNavigate = vi.fn()
    attachEditorMouseNavigation(root, onNavigate)

    const noAlt = mouseEvent('mousedown', { button: 4 })
    child.dispatchEvent(noAlt)
    const left = mouseEvent('mousedown', { button: 0, altKey: true })
    child.dispatchEvent(left)
    const elsewhere = mouseEvent('mousedown', { button: 3, altKey: true })
    outside.dispatchEvent(elsewhere)

    expect(onNavigate).not.toHaveBeenCalled()
    expect(noAlt.defaultPrevented).toBe(false)
    expect(left.defaultPrevented).toBe(false)
    expect(elsewhere.defaultPrevented).toBe(false)
  })

  it('ignores a release that did not start as a claimed press', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    root.append(child)
    document.body.append(root)
    attachEditorMouseNavigation(root, vi.fn())

    const up = mouseEvent('mouseup', { button: 3 })
    child.dispatchEvent(up)
    expect(up.defaultPrevented).toBe(false)
  })

  it('stops claimed gestures before ancestors but forwards unclaimed side buttons', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    root.append(child)
    document.body.append(root)
    attachEditorMouseNavigation(root, vi.fn())
    const reachedWindow = vi.fn()
    window.addEventListener('mousedown', reachedWindow)
    try {
      child.dispatchEvent(mouseEvent('mousedown', { button: 3, altKey: true }))
      expect(reachedWindow).not.toHaveBeenCalled()

      child.dispatchEvent(mouseEvent('mousedown', { button: 3 }))
      expect(reachedWindow).toHaveBeenCalledOnce()
    } finally {
      window.removeEventListener('mousedown', reachedWindow)
    }
  })

  it('ignores nested Monaco editors that are not the attached editor', () => {
    const root = document.createElement('div')
    const editor = document.createElement('div')
    editor.classList.add('monaco-editor')
    const nested = document.createElement('div')
    nested.classList.add('monaco-editor')
    const nestedChild = document.createElement('div')
    const ownChild = document.createElement('div')
    nested.append(nestedChild)
    editor.append(nested, ownChild)
    root.append(editor)
    document.body.append(root)
    const onNavigate = vi.fn()
    attachEditorMouseNavigation(root, onNavigate, () => [editor])

    const nestedDown = mouseEvent('mousedown', { button: 4, altKey: true })
    nestedChild.dispatchEvent(nestedDown)
    expect(onNavigate).not.toHaveBeenCalled()
    expect(nestedDown.defaultPrevented).toBe(false)

    ownChild.dispatchEvent(mouseEvent('mousedown', { button: 4, altKey: true }))
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('previous')
  })

  it('clears a claimed press when the button is released outside the editor', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    const outside = document.createElement('div')
    root.append(child)
    document.body.append(root, outside)
    attachEditorMouseNavigation(root, vi.fn())

    child.dispatchEvent(mouseEvent('mousedown', { button: 3, altKey: true }))
    outside.dispatchEvent(mouseEvent('mouseup', { button: 3 }))

    const laterUp = mouseEvent('mouseup', { button: 3 })
    child.dispatchEvent(laterUp)
    expect(laterUp.defaultPrevented).toBe(false)
  })

  it('lets the innermost diff own a gesture', () => {
    const outer = document.createElement('div')
    const inner = document.createElement('div')
    const child = document.createElement('div')
    inner.append(child)
    outer.append(inner)
    document.body.append(outer)
    const onOuter = vi.fn()
    const onInner = vi.fn()
    attachEditorMouseNavigation(outer, onOuter)
    attachEditorMouseNavigation(inner, onInner)

    child.dispatchEvent(mouseEvent('mousedown', { button: 4, altKey: true }))
    expect(onOuter).not.toHaveBeenCalled()
    expect(onInner).toHaveBeenCalledExactlyOnceWith('previous')
  })

  it('stops handling after dispose', () => {
    const root = document.createElement('div')
    const child = document.createElement('div')
    root.append(child)
    document.body.append(root)
    const onNavigate = vi.fn()
    const handle = attachEditorMouseNavigation(root, onNavigate)
    handle.dispose()

    const event = mouseEvent('mousedown', { button: 4, altKey: true })
    child.dispatchEvent(event)
    expect(onNavigate).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })
})
