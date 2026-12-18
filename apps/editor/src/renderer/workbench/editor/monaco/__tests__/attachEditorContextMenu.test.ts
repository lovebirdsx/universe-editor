import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ListMenuEntry } from '@universe-editor/workbench-ui'
import { attachEditorContextMenu, type EditorContextMenuState } from '../attachEditorContextMenu.js'
import type { monaco } from '../MonacoLoader.js'

const ns = {
  editor: {
    EditorOption: { contextmenu: 'contextmenu' },
    ScrollType: { Immediate: 1 },
    MouseTargetType: {
      CONTENT_TEXT: 6,
      CONTENT_EMPTY: 5,
      TEXTAREA: 2,
      GUTTER_GLYPH_MARGIN: 3,
    },
  },
} as unknown as typeof monaco

interface FakeEditorOptions {
  contextmenu?: boolean
  disposed?: boolean
  widgetFocused?: boolean
  textFocused?: boolean
  build?: (
    editor: monaco.editor.ICodeEditor,
    model: monaco.editor.ITextModel,
  ) => readonly ListMenuEntry[] | Promise<readonly ListMenuEntry[]>
}

interface FakeModel {
  isDisposed(): boolean
}

interface FakeEditor {
  model: FakeModel
  getModel(): FakeEditor['model'] | null
  getOption(): boolean
  focus: ReturnType<typeof vi.fn>
  hasWidgetFocus(): boolean
  hasTextFocus(): boolean
  getDomNode(): HTMLElement
  getSelections(): Array<{ containsPosition(p: { lineNumber: number; column: number }): boolean }>
  setPosition: ReturnType<typeof vi.fn>
  getTargetAtClientPoint: ReturnType<typeof vi.fn>
  getPosition(): { lineNumber: number; column: number } | null
  revealPosition: ReturnType<typeof vi.fn>
  render: ReturnType<typeof vi.fn>
  getScrolledVisiblePosition(): { top: number; left: number; height: number } | null
}

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function item(label: string): ListMenuEntry {
  return { kind: 'item', id: label, label, run: vi.fn() }
}

function setup(options: FakeEditorOptions = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const editorNode = document.createElement('div')
  editorNode.className = 'monaco-editor'
  const content = document.createElement('div')
  editorNode.appendChild(content)
  container.appendChild(editorNode)
  const model = { isDisposed: () => options.disposed ?? false }
  let currentModel: FakeEditor['model'] | null = model
  let selectionInside = false
  const editor: FakeEditor = {
    model,
    getModel: () => currentModel,
    getOption: () => options.contextmenu ?? true,
    focus: vi.fn(),
    hasWidgetFocus: () => options.widgetFocused ?? true,
    hasTextFocus: () => options.textFocused ?? true,
    getDomNode: () => editorNode,
    getSelections: () => [{ containsPosition: () => selectionInside }],
    setPosition: vi.fn(),
    getTargetAtClientPoint: vi.fn(() => ({
      type: 6,
      position: { lineNumber: 5, column: 2 },
      detail: {},
    })),
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    revealPosition: vi.fn(),
    render: vi.fn(),
    getScrolledVisiblePosition: () => ({ top: 10, left: 20, height: 16 }),
  }
  vi.spyOn(editorNode, 'getBoundingClientRect').mockReturnValue({
    left: 100,
    top: 200,
    right: 500,
    bottom: 400,
    width: 400,
    height: 200,
    x: 100,
    y: 200,
    toJSON: () => ({}),
  } as DOMRect)
  const show = vi.fn<(state: EditorContextMenuState) => void>()
  const close = vi.fn()
  const onError = vi.fn()
  const attachment = attachEditorContextMenu({
    container,
    ns,
    editors: () => [editor as unknown as monaco.editor.ICodeEditor],
    build: options.build ?? (() => [item('Copy')]),
    show,
    close,
    onError,
  })
  cleanups.push(() => {
    attachment.dispose()
    container.remove()
  })
  return {
    container,
    editorNode,
    content,
    editor,
    model,
    show,
    close,
    onError,
    attachment,
    setModel: (next: FakeEditor['model'] | null) => {
      currentModel = next
    },
    setSelectionInside: (inside: boolean) => {
      selectionInside = inside
    },
  }
}

function dispatchContextMenu(
  target: Element,
  init: Partial<MouseEventInit> & { button?: number; detail?: number } = {},
) {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: 13,
    clientY: 20,
    button: 2,
    ...init,
  })
  target.dispatchEvent(event)
  return event
}

describe('attachEditorContextMenu', () => {
  it('opens from a mouse right-click with viewport coordinates and moves the cursor', () => {
    const h = setup()
    const event = dispatchContextMenu(h.content, { clientX: 17, clientY: 29 })
    expect(event.defaultPrevented).toBe(true)
    expect(h.editor.setPosition).toHaveBeenCalledWith({ lineNumber: 5, column: 2 })
    expect(h.editor.focus).toHaveBeenCalledTimes(1)
    expect(h.show).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [expect.objectContaining({ id: 'Copy' })],
        anchor: { x: 17, y: 29 },
        keyboard: false,
        targetDocument: document,
      }),
    )
  })

  it('leaves the selection alone when the clicked position is already inside it', () => {
    const h = setup()
    h.setSelectionInside(true)
    dispatchContextMenu(h.content)
    expect(h.editor.setPosition).not.toHaveBeenCalled()
    expect(h.show).toHaveBeenCalledTimes(1)
  })

  it('ignores unsupported hit targets, injected text, and disabled contextmenu', () => {
    const h = setup()
    h.editor.getTargetAtClientPoint.mockReturnValueOnce({ type: 3, detail: {} })
    dispatchContextMenu(h.content)
    h.editor.getTargetAtClientPoint.mockReturnValueOnce({
      type: 6,
      position: { lineNumber: 1, column: 1 },
      detail: { injectedText: { id: 'injected' } },
    })
    dispatchContextMenu(h.content)
    expect(h.show).not.toHaveBeenCalled()

    const disabled = setup({ contextmenu: false })
    dispatchContextMenu(disabled.content)
    expect(disabled.show).not.toHaveBeenCalled()

    const textarea = setup()
    textarea.editor.getTargetAtClientPoint.mockReturnValueOnce({ type: 2, detail: {} })
    dispatchContextMenu(textarea.content)
    expect(textarea.show).toHaveBeenCalledTimes(1)
  })

  it('swallows the Chromium keyup contextmenu supplement', () => {
    const h = setup()
    const event = dispatchContextMenu(h.content, { detail: 0, button: -1 })
    expect(event.defaultPrevented).toBe(true)
    expect(h.show).not.toHaveBeenCalled()
  })

  it('swallows the keyup contextmenu supplement even when the contextmenu option is off', () => {
    const h = setup({ contextmenu: false })
    const event = dispatchContextMenu(h.content, { detail: 0, button: -1 })
    expect(event.defaultPrevented).toBe(true)
    expect(h.show).not.toHaveBeenCalled()
  })

  it('ignores repeated and already-handled context-menu keydowns', () => {
    const h = setup()
    const repeated = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    })
    h.content.dispatchEvent(repeated)
    expect(repeated.defaultPrevented).toBe(true)
    expect(h.show).not.toHaveBeenCalled()

    const disabled = setup({ contextmenu: false })
    const repeatedDisabled = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    })
    disabled.content.dispatchEvent(repeatedDisabled)
    expect(repeatedDisabled.defaultPrevented).toBe(false)
    expect(disabled.show).not.toHaveBeenCalled()

    const handled = setup()
    const prevented = new KeyboardEvent('keydown', {
      key: 'ContextMenu',
      bubbles: true,
      cancelable: true,
    })
    prevented.preventDefault()
    handled.content.dispatchEvent(prevented)
    expect(handled.show).not.toHaveBeenCalled()
  })

  it('cancels a pending async build on Escape and leaves later Escape unhandled', async () => {
    const pending: Array<(entries: readonly ListMenuEntry[]) => void> = []
    const h = setup({
      build: () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    })
    expect(h.attachment.openAtCursor(h.editor as never)).toBe(true)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    h.content.dispatchEvent(esc)
    expect(esc.defaultPrevented).toBe(true)
    expect(h.close).toHaveBeenCalledTimes(1)
    pending[0]!([item('Late')])
    await Promise.resolve()
    expect(h.show).not.toHaveBeenCalled()

    const secondEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    h.content.dispatchEvent(secondEsc)
    expect(secondEsc.defaultPrevented).toBe(false)
    expect(h.close).toHaveBeenCalledTimes(1)
  })

  it('opens at the caret for Shift+F10 with viewport coordinates', () => {
    const h = setup()
    const event = new KeyboardEvent('keydown', {
      key: 'F10',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    h.content.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(h.show).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: { x: 120, y: 226 },
        keyboard: true,
      }),
    )
  })

  it('ignores IME composition and context-menu keys without text focus or options', () => {
    const h = setup()
    h.content.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ContextMenu',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(h.show).not.toHaveBeenCalled()

    const blurred = setup({ textFocused: false })
    blurred.content.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ContextMenu',
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(blurred.show).not.toHaveBeenCalled()

    const disabled = setup({ contextmenu: false })
    expect(disabled.attachment.openAtCursor(disabled.editor as never)).toBe(false)
    expect(disabled.show).not.toHaveBeenCalled()
  })

  it('openAtCursor honors the explicit position and rejects a missing anchor', () => {
    const h = setup()
    expect(h.attachment.openAtCursor(h.editor as never, { lineNumber: 3, column: 4 })).toBe(true)
    expect(h.editor.revealPosition).toHaveBeenCalledWith(
      { lineNumber: 3, column: 4 },
      ns.editor.ScrollType.Immediate,
    )
    expect(h.show).toHaveBeenCalledTimes(1)

    h.editor.getScrolledVisiblePosition = () => null
    h.show.mockClear()
    expect(h.attachment.openAtCursor(h.editor as never, { lineNumber: 3, column: 4 })).toBe(true)
    expect(h.show.mock.calls[0]?.[0].anchor).toEqual({ x: 108, y: 208 })

    h.editor.getPosition = () => null
    h.editor.getScrolledVisiblePosition = () => ({ top: 10, left: 20, height: 16 })
    expect(h.attachment.openAtCursor(h.editor as never)).toBe(false)
    expect(h.show).toHaveBeenCalledTimes(1)
  })

  it('drops a pending async build after a newer open, dispose, blur, or model swap', async () => {
    const pending: Array<(entries: readonly ListMenuEntry[]) => void> = []
    const h = setup({
      build: () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    })
    expect(h.attachment.openAtCursor(h.editor as never)).toBe(true)
    expect(h.attachment.openAtCursor(h.editor as never)).toBe(true)
    pending[0]!([item('Stale')])
    await Promise.resolve()
    expect(h.show).not.toHaveBeenCalled()
    pending[1]!([item('Fresh')])
    await Promise.resolve()
    expect(h.show).toHaveBeenCalledTimes(1)

    h.show.mockClear()
    expect(h.attachment.openAtCursor(h.editor as never)).toBe(true)
    h.attachment.dispose()
    pending[2]!([item('Disposed')])
    await Promise.resolve()
    expect(h.show).not.toHaveBeenCalled()

    const swapped = setup({
      build: () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    })
    expect(swapped.attachment.openAtCursor(swapped.editor as never)).toBe(true)
    swapped.setModel({ isDisposed: () => false })
    pending[3]!([item('Swapped')])
    await Promise.resolve()
    expect(swapped.show).not.toHaveBeenCalled()

    const blurred = setup({
      build: () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    })
    expect(blurred.attachment.openAtCursor(blurred.editor as never)).toBe(true)
    blurred.editor.hasWidgetFocus = () => false
    pending[4]!([item('Blurred')])
    await Promise.resolve()
    expect(blurred.show).not.toHaveBeenCalled()
  })

  it('does not let an older editor’s async menu replace a newer one in the same document', async () => {
    const resolvers: Array<(entries: readonly ListMenuEntry[]) => void> = []
    const container = document.createElement('div')
    document.body.appendChild(container)
    const nodeA = document.createElement('div')
    nodeA.className = 'monaco-editor'
    const nodeB = document.createElement('div')
    nodeB.className = 'monaco-editor'
    container.append(nodeA, nodeB)
    const makeEditor = (node: HTMLElement) => {
      const model = { isDisposed: () => false }
      return {
        getDomNode: () => node,
        getOption: () => true,
        getModel: () => model,
        focus: vi.fn(),
        hasWidgetFocus: () => true,
        hasTextFocus: () => true,
        getPosition: () => ({ lineNumber: 1, column: 1 }),
        revealPosition: vi.fn(),
        render: vi.fn(),
        getScrolledVisiblePosition: () => ({ top: 0, left: 0, height: 10 }),
      }
    }
    const editorA = makeEditor(nodeA)
    const editorB = makeEditor(nodeB)
    const show = vi.fn()
    const attachment = attachEditorContextMenu({
      container,
      ns,
      editors: () => [editorA, editorB] as never,
      build: (editor) =>
        editor.getDomNode() === nodeA
          ? new Promise((resolve) => {
              resolvers.push(resolve)
            })
          : [item('B')],
      show,
    })
    cleanups.push(() => {
      attachment.dispose()
      container.remove()
    })
    expect(attachment.openAtCursor(editorA as never)).toBe(true)
    expect(attachment.openAtCursor(editorB as never)).toBe(true)
    expect(show).toHaveBeenCalledTimes(1)
    resolvers[0]!([item('A')])
    await Promise.resolve()
    expect(show).toHaveBeenCalledTimes(1)
    expect(show.mock.calls[0]?.[0].entries[0]).toEqual(expect.objectContaining({ id: 'B' }))
  })

  it('closes instead of showing an empty menu and reports build failures', async () => {
    const empty = setup({ build: () => [] })
    expect(empty.attachment.openAtCursor(empty.editor as never)).toBe(true)
    expect(empty.close).toHaveBeenCalledTimes(1)
    expect(empty.show).not.toHaveBeenCalled()

    const syncError = new Error('sync boom')
    const sync = setup({
      build: () => {
        throw syncError
      },
    })
    expect(sync.attachment.openAtCursor(sync.editor as never)).toBe(false)
    expect(sync.onError).toHaveBeenCalledWith(syncError)

    const asyncError = new Error('async boom')
    const async = setup({ build: () => Promise.reject(asyncError) })
    expect(async.attachment.openAtCursor(async.editor as never)).toBe(true)
    await vi.waitFor(() => expect(async.onError).toHaveBeenCalledWith(asyncError))
    expect(async.show).not.toHaveBeenCalled()
  })

  it('removes listeners on dispose', () => {
    const h = setup()
    h.attachment.dispose()
    dispatchContextMenu(h.content)
    h.content.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true }),
    )
    expect(h.show).not.toHaveBeenCalled()
  })
})
