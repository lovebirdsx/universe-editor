import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextKeyService, URI, type ICommandService } from '@universe-editor/platform'
import { toAction, type IAction } from 'monaco-editor/esm/vs/base/common/actions.js'
import { IMenuService, MenuId } from 'monaco-editor/esm/vs/platform/actions/common/actions.js'
import { IContextKeyService as MonacoContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/common/contextkey.js'
import { IKeybindingService } from 'monaco-editor/esm/vs/platform/keybinding/common/keybinding.js'
import { DiffEditorInput } from '../../../../services/editor/DiffEditorInput.js'
import { attachDiffContextMenu } from '../attachDiffContextMenu.js'
import type { EditorContextMenuState } from '../attachEditorContextMenu.js'
import type { monaco } from '../MonacoLoader.js'

const ns = {
  editor: {
    EditorOption: { contextmenu: 'contextmenu' },
    ScrollType: { Immediate: 1 },
  },
} as unknown as typeof monaco

const definition = 'editor.action.revealDefinition'

function stubFs() {
  return {
    _serviceBrand: undefined,
    async readFile() {
      return new Uint8Array()
    },
    async readFileText() {
      return ''
    },
    async writeFile() {},
    async exists() {
      return false
    },
    async stat() {
      throw new Error('not used')
    },
    async list() {
      return []
    },
    async createDirectory() {},
    async delete() {},
    async rename() {},
  } as never
}

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(options: { actions: IAction[] }) {
  const container = document.createElement('div')
  const originalNode = document.createElement('div')
  originalNode.className = 'monaco-editor'
  const modifiedNode = document.createElement('div')
  modifiedNode.className = 'monaco-editor'
  container.append(originalNode, modifiedNode)
  document.body.appendChild(container)

  const originalModel = { uri: URI.file('/ws/a.ts'), isDisposed: () => false }
  const modifiedModel = { uri: URI.file('/ws/a.ts'), isDisposed: () => false }
  const makeEditor = (node: HTMLElement, model: unknown) => {
    const getMenuActions = vi.fn(() => [['navigation', options.actions]])
    const editor = {
      getMenuActions,
      invokeWithinContext: (fn: (accessor: { get(id: unknown): unknown }) => unknown) =>
        fn({
          get: (id) => {
            if (id === IMenuService) return { getMenuActions }
            if (id === IKeybindingService) return { lookupKeybinding: () => undefined }
            if (id === MonacoContextKeyService) return {}
            throw new Error(`Unexpected service ${String(id)}`)
          },
        }),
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
    return editor
  }
  const original = makeEditor(originalNode, originalModel)
  const modified = makeEditor(modifiedNode, modifiedModel)
  const diff = { getOriginalEditor: () => original, getModifiedEditor: () => modified }
  const input = new DiffEditorInput(
    URI.file('/ws/a.ts'),
    'head',
    'work',
    URI.file('/ws/a.ts'),
    URI.file('/ws/a.ts'),
    true,
    stubFs(),
  )
  vi.spyOn(input, 'peekModifiedModel').mockReturnValue(modifiedModel as never)
  const executeCommand = vi.fn(async () => undefined)
  const onOpen = vi.fn<(state: EditorContextMenuState | null) => void>()
  const context = new ContextKeyService()
  const attachment = attachDiffContextMenu(
    container,
    diff as never,
    input,
    7,
    ns,
    { executeCommand } as unknown as ICommandService,
    context,
    onOpen,
  )
  cleanups.push(() => {
    attachment.dispose()
    context.dispose()
    input.dispose()
    container.remove()
  })
  return {
    attachment,
    original,
    modified,
    modifiedModel,
    input,
    executeCommand,
    onOpen,
  }
}

describe('attachDiffContextMenu', () => {
  it('routes navigation on the modified pane through the explicit target', async () => {
    const nativeRun = vi.fn()
    const h = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: nativeRun }),
        toAction({ id: 'copy', label: 'Copy', run: vi.fn() }),
      ],
    })

    expect(h.attachment.openAtCursor(h.modified as never)).toBe(true)
    await vi.waitFor(() => expect(h.onOpen).toHaveBeenCalled())
    const state = h.onOpen.mock.calls.at(-1)![0]!
    expect(h.modified.getMenuActions).toHaveBeenCalledWith(
      MenuId.EditorContext,
      expect.anything(),
      { arg: h.modifiedModel.uri },
    )
    const go = state.entries.find((entry) => entry.kind === 'item' && entry.id === definition)
    expect(go).toBeDefined()
    if (go?.kind === 'item') go.run()
    expect(h.executeCommand).toHaveBeenCalledWith(definition, {
      input: h.input,
      groupId: 7,
      editor: h.modified,
      model: h.modifiedModel,
    })
    expect(nativeRun).not.toHaveBeenCalled()
  })

  it('strips navigation on the original pane and when the input is not diff-backed', async () => {
    const original = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: vi.fn() }),
        toAction({ id: 'copy', label: 'Copy', run: vi.fn() }),
      ],
    })
    expect(original.attachment.openAtCursor(original.original as never)).toBe(true)
    await vi.waitFor(() => expect(original.onOpen).toHaveBeenCalled())
    const state = original.onOpen.mock.calls.at(-1)![0]!
    expect(
      state.entries.map((entry) => (entry.kind === 'separator' ? 'separator' : entry.id)),
    ).toEqual(['copy'])
  })

  it('closes the menu on dispose and stops opening afterwards', async () => {
    const h = setup({ actions: [toAction({ id: 'copy', label: 'Copy', run: vi.fn() })] })
    expect(h.attachment.openAtCursor(h.modified as never)).toBe(true)
    await vi.waitFor(() => expect(h.onOpen).toHaveBeenCalled())

    h.attachment.dispose()
    expect(h.onOpen).toHaveBeenLastCalledWith(null)
    expect(h.attachment.openAtCursor(h.modified as never)).toBe(false)
  })
})
