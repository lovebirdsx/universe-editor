import { afterEach, describe, expect, it } from 'vitest'
import { canFocusResultEditor } from '../mergeEditorFocus.js'

afterEach(() => {
  document.body.innerHTML = ''
})

function mount(groupId = 7) {
  document.body.innerHTML = `
    <div data-group-id="${groupId}">
      <div data-testid="editor-group-body" tabindex="-1">
        <div data-testid="result" tabindex="-1"></div>
      </div>
    </div>`
  return {
    body: document.querySelector<HTMLElement>('[data-testid="editor-group-body"]')!,
    result: document.querySelector<HTMLElement>('[data-testid="result"]')!,
  }
}

describe('canFocusResultEditor', () => {
  it('allows focus when the group body holds the fallback focus', () => {
    const { body, result } = mount()
    body.focus()

    expect(canFocusResultEditor(result, 7)).toBe(true)
  })

  it('allows focus when nothing meaningful is focused', () => {
    const { result } = mount()

    expect(canFocusResultEditor(result, 7)).toBe(true)
  })

  it('allows focus when the Result pane already has focus', () => {
    const { result } = mount()
    result.focus()

    expect(canFocusResultEditor(result, 7)).toBe(true)
  })

  it('rejects focus when a control inside the same group body holds focus', () => {
    const { body, result } = mount()
    const search = document.createElement('input')
    body.prepend(search)
    search.focus()

    expect(canFocusResultEditor(result, 7)).toBe(false)
  })

  it('rejects focus when another group’s body holds focus', () => {
    const { result } = mount()
    const otherGroup = document.createElement('div')
    otherGroup.setAttribute('data-group-id', '8')
    const otherBody = document.createElement('div')
    otherBody.setAttribute('data-testid', 'editor-group-body')
    otherBody.tabIndex = -1
    otherGroup.append(otherBody)
    document.body.append(otherGroup)
    otherBody.focus()

    expect(canFocusResultEditor(result, 7)).toBe(false)
  })
})
