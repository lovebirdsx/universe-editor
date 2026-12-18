import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Separator,
  SubmenuAction,
  toAction,
  type IAction,
} from 'monaco-editor/esm/vs/base/common/actions.js'
import { IMenuService, MenuId } from 'monaco-editor/esm/vs/platform/actions/common/actions.js'
import { IContextKeyService as MonacoContextKeyService } from 'monaco-editor/esm/vs/platform/contextkey/common/contextkey.js'
import { IKeybindingService } from 'monaco-editor/esm/vs/platform/keybinding/common/keybinding.js'
import { ContextKeyService, KeybindingsRegistry, URI } from '@universe-editor/platform'
import type { EditorActionTarget } from '../editorActionTarget.js'
import { buildMonacoContextMenuEntries, convertMenuActions } from '../monacoContextMenuEntries.js'
import type { monaco } from '../MonacoLoader.js'

const definition = 'editor.action.revealDefinition'
const peekDefinition = 'editor.action.peekDefinition'

function setup(options: {
  actions: IAction[]
  navigationMode: 'keep' | 'strip' | 'adapt'
  withNavigationTarget?: boolean
  contextKeyService?: ContextKeyService
  onError?: (error: unknown) => void
}) {
  const executeCommand = vi.fn(async () => undefined)
  const contextKeyService = options.contextKeyService ?? new ContextKeyService()
  const model = {
    uri: URI.file('/ws/test.ts'),
    isDisposed: vi.fn(() => false),
  }
  const editor = {
    getDomNode: () => ({ ownerDocument: {} }),
    invokeWithinContext: (fn: (accessor: { get(id: unknown): unknown }) => unknown) =>
      fn({
        get: (id) => {
          if (id === IMenuService) {
            return {
              getMenuActions: () => [['navigation', options.actions]],
            }
          }
          if (id === IKeybindingService) {
            return {
              lookupKeybinding: (actionId: string) =>
                actionId === 'copy' ? { getLabel: () => 'Ctrl+C' } : undefined,
            }
          }
          if (id === MonacoContextKeyService) return {}
          throw new Error(`Unexpected service ${String(id)}`)
        },
      }),
    getModel: vi.fn(() => model),
    focus: vi.fn(),
  }
  const target: EditorActionTarget | undefined = options.withNavigationTarget
    ? {
        input: {} as EditorActionTarget['input'],
        groupId: 7,
        editor: editor as unknown as monaco.editor.ICodeEditor,
        model: model as unknown as monaco.editor.ITextModel,
      }
    : undefined
  const entries = buildMonacoContextMenuEntries({
    editor: editor as unknown as monaco.editor.ICodeEditor,
    model: model as unknown as monaco.editor.ITextModel,
    navigationMode: options.navigationMode,
    commands: { executeCommand } as never,
    contextKeyService,
    ...(target ? { target } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  })
  return {
    entries,
    executeCommand,
    model,
    editor,
    target,
    contextKeyService,
  }
}

const disposables: Array<{ dispose(): void }> = []

afterEach(() => {
  while (disposables.length) disposables.pop()!.dispose()
})

describe('convertMenuActions', () => {
  it('converts nested actions, icons, disabled state, hints, and cleans separators', () => {
    const copy = toAction({
      id: 'copy',
      label: 'Copy',
      run: vi.fn(),
    })
    Object.assign(copy, { class: 'codicon codicon-copy' })
    const disabled = toAction({ id: 'paste', label: 'Paste', enabled: false, run: vi.fn() })
    const peek = new SubmenuAction('peek', 'Peek', [
      toAction({ id: 'peekOther', label: 'Peek Other', run: vi.fn() }),
    ])
    const empty = new SubmenuAction('empty', 'Empty', [
      toAction({ id: definition, label: 'Go to Definition', run: vi.fn() }),
    ])
    const entries = convertMenuActions(
      [new Separator(), copy, new Separator(), disabled, peek, new Separator(), empty],
      {
        navigationMode: 'strip',
        runAction: vi.fn(),
        runNavigation: vi.fn(),
        hintForAction: (action) => (action.id === 'copy' ? 'Ctrl+C' : undefined),
        hintForNavigation: () => undefined,
      },
    )
    expect(entries).toEqual([
      expect.objectContaining({
        kind: 'item',
        id: 'copy',
        label: 'Copy',
        icon: 'copy',
        hint: 'Ctrl+C',
      }),
      expect.objectContaining({ kind: 'separator' }),
      expect.objectContaining({ kind: 'item', id: 'paste', disabled: true }),
      expect.objectContaining({
        kind: 'submenu',
        id: 'peek',
        children: [expect.objectContaining({ kind: 'item', id: 'peekOther' })],
      }),
    ])
  })

  it('strips navigation actions in strip mode, including empty submenus and separators', () => {
    const copy = toAction({ id: 'copy', label: 'Copy', run: vi.fn() })
    const go = toAction({ id: definition, label: 'Go to Definition', run: vi.fn() })
    const peek = new SubmenuAction('peek', 'Peek', [
      toAction({ id: peekDefinition, label: 'Peek Definition', run: vi.fn() }),
    ])
    const entries = convertMenuActions([go, new Separator(), peek, copy], {
      navigationMode: 'strip',
      runAction: vi.fn(),
      runNavigation: vi.fn(),
      hintForAction: () => undefined,
      hintForNavigation: () => undefined,
    })
    expect(entries.map((entry) => (entry.kind === 'separator' ? 'separator' : entry.id))).toEqual([
      'copy',
    ])
  })

  it('keeps native navigation in keep mode and routes it through runNavigation in adapt mode', () => {
    const runAction = vi.fn()
    const runNavigation = vi.fn()
    const go = toAction({ id: definition, label: 'Go to Definition', run: vi.fn() })
    const kept = convertMenuActions([go], {
      navigationMode: 'keep',
      runAction,
      runNavigation,
      hintForAction: () => 'F12',
      hintForNavigation: () => 'Ctrl+Alt+G',
    })
    const keptItem = kept[0]!
    expect(keptItem.kind).toBe('item')
    if (keptItem.kind === 'item') {
      expect(keptItem.hint).toBe('F12')
      keptItem.run()
    }
    expect(runAction).toHaveBeenCalledWith(go)
    expect(runNavigation).not.toHaveBeenCalled()

    const adapted = convertMenuActions([go], {
      navigationMode: 'adapt',
      runAction,
      runNavigation,
      hintForAction: () => 'F12',
      hintForNavigation: () => 'Ctrl+Alt+G',
    })
    const adaptedItem = adapted[0]!
    expect(adaptedItem.kind).toBe('item')
    if (adaptedItem.kind === 'item') {
      expect(adaptedItem.hint).toBe('Ctrl+Alt+G')
      adaptedItem.run()
    }
    expect(runNavigation).toHaveBeenCalledWith(definition)
  })
})

describe('buildMonacoContextMenuEntries', () => {
  it('keeps native navigation actions in keep mode', () => {
    const nativeRun = vi.fn()
    const copyRun = vi.fn()
    const copyAction = toAction({ id: 'copy', label: 'Copy', run: copyRun })
    Object.assign(copyAction, { class: 'codicon codicon-copy' })
    const { entries, editor } = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: nativeRun }),
        copyAction,
      ],
      navigationMode: 'keep',
    })
    expect(entries).toEqual([
      expect.objectContaining({ id: definition, label: 'Go to Definition' }),
      expect.objectContaining({ id: 'copy', icon: 'copy', hint: 'Ctrl+C' }),
    ])
    const go = entries[0]!
    const copy = entries[1]!
    if (go.kind === 'item' && copy.kind === 'item') {
      go.run()
      copy.run()
    }
    expect(editor.focus).toHaveBeenCalledTimes(2)
    expect(nativeRun).toHaveBeenCalledTimes(1)
    expect(copyRun).toHaveBeenCalledTimes(1)
  })

  it('prefers platform keybinding hints over Monaco lookup for regular actions', () => {
    const context = new ContextKeyService()
    const binding = KeybindingsRegistry.registerKeybinding({
      command: 'copy',
      key: 'ctrl+shift+c',
      when: 'editorTextFocus',
    })
    disposables.push(binding, context)
    context.set('editorTextFocus', true)
    const { entries } = setup({
      actions: [toAction({ id: 'copy', label: 'Copy', run: vi.fn() })],
      navigationMode: 'keep',
      contextKeyService: context,
    })
    expect(entries[0]).toEqual(expect.objectContaining({ id: 'copy', hint: 'Ctrl+Shift+C' }))
  })

  it('routes adapted navigation to the explicit target while regular actions stay native', async () => {
    const nativeRun = vi.fn()
    const context = new ContextKeyService()
    const binding = KeybindingsRegistry.registerKeybinding({
      command: definition,
      key: 'ctrl+alt+g',
      when: 'editorTextFocus',
    })
    disposables.push(binding, context)
    context.set('editorTextFocus', true)
    const { entries, executeCommand, editor, target } = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: nativeRun }),
        new SubmenuAction('peek', 'Peek', [
          toAction({ id: peekDefinition, label: 'Peek Definition', run: nativeRun }),
        ]),
        toAction({ id: 'copy', label: 'Copy', run: vi.fn() }),
      ],
      navigationMode: 'adapt',
      withNavigationTarget: true,
      contextKeyService: context,
    })
    expect(entries[0]).toEqual(expect.objectContaining({ id: definition, hint: 'Ctrl+Alt+G' }))
    const go = entries[0]!
    if (go.kind === 'item') go.run()
    expect(editor.focus).toHaveBeenCalledTimes(1)
    expect(executeCommand).toHaveBeenCalledWith(definition, target)
    expect(nativeRun).not.toHaveBeenCalled()
    const peek = entries[1]!
    expect(peek.kind).toBe('submenu')
    if (peek.kind === 'submenu') {
      const child = peek.children[0]!
      if (child.kind === 'item') child.run()
    }
    expect(executeCommand).toHaveBeenCalledWith(peekDefinition, target)
  })

  it('degrades adapt to strip without commands or target', () => {
    const { entries } = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: vi.fn() }),
        toAction({ id: 'copy', label: 'Copy', run: vi.fn() }),
      ],
      navigationMode: 'adapt',
      withNavigationTarget: false,
    })
    expect(entries.map((entry) => (entry.kind === 'separator' ? 'separator' : entry.id))).toEqual([
      'copy',
    ])
  })

  it('does not run an action once the model or editor binding is gone', async () => {
    const onError = vi.fn()
    const nativeRun = vi.fn()
    const { entries, executeCommand, editor, model } = setup({
      actions: [
        toAction({ id: definition, label: 'Go to Definition', run: nativeRun }),
        toAction({ id: 'copy', label: 'Copy', run: nativeRun }),
      ],
      navigationMode: 'adapt',
      withNavigationTarget: true,
      onError,
    })
    editor.getModel.mockReturnValue({ uri: model.uri, isDisposed: vi.fn(() => false) })
    for (const entry of entries) {
      if (entry.kind === 'item') entry.run()
    }
    expect(editor.focus).not.toHaveBeenCalled()
    expect(executeCommand).not.toHaveBeenCalled()
    expect(nativeRun).not.toHaveBeenCalled()

    model.isDisposed.mockReturnValue(true)
    for (const entry of entries) {
      if (entry.kind === 'item') entry.run()
    }
    expect(executeCommand).not.toHaveBeenCalled()
    expect(nativeRun).not.toHaveBeenCalled()
  })

  it('reports synchronous and asynchronous action failures', async () => {
    const onError = vi.fn()
    const error = new Error('boom')
    const { entries } = setup({
      actions: [
        toAction({
          id: 'sync',
          label: 'Sync',
          run: () => {
            throw error
          },
        }),
        toAction({ id: 'async', label: 'Async', run: async () => Promise.reject(error) }),
      ],
      navigationMode: 'keep',
      onError,
    })
    for (const entry of entries) if (entry.kind === 'item') entry.run()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2))
    expect(onError).toHaveBeenNthCalledWith(1, error)
    expect(onError).toHaveBeenNthCalledWith(2, error)
  })

  it('passes MenuId.EditorContext, the scoped context and the model URI to IMenuService', () => {
    const getMenuActions = vi.fn(() => [['navigation', []]])
    const scoped = { marker: true }
    const model = {
      uri: URI.file('/ws/test.ts'),
      isDisposed: () => false,
    }
    const editor = {
      getDomNode: () => undefined,
      invokeWithinContext: (fn: (accessor: { get(id: unknown): unknown }) => unknown) =>
        fn({
          get: (id) => {
            if (id === IMenuService) return { getMenuActions }
            if (id === IKeybindingService) return { lookupKeybinding: () => undefined }
            if (id === MonacoContextKeyService) return scoped
            throw new Error(`Unexpected service ${String(id)}`)
          },
        }),
      getModel: () => model,
      focus: vi.fn(),
    }
    buildMonacoContextMenuEntries({
      editor: editor as unknown as monaco.editor.ICodeEditor,
      model: model as unknown as monaco.editor.ITextModel,
      navigationMode: 'keep',
    })
    expect(getMenuActions).toHaveBeenCalledWith(MenuId.EditorContext, scoped, {
      arg: model.uri,
    })
  })
})
