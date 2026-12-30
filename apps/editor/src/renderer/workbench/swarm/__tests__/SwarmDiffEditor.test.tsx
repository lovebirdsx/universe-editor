import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { monaco } from '../../editor/monaco/MonacoLoader.js'

type Listener = () => void

interface DiffEditorStub {
  model: unknown
  revealFirstDiffCalls: number
  readonly restoreViewStateCalls: unknown[]
  readonly options: monaco.editor.IDiffEditorOptions
  updateOptions(options: monaco.editor.IDiffEditorOptions): void
  setModel(model: unknown): void
  fireUpdateDiff(): void
  getOriginalEditor(): unknown
  getModifiedEditor(): unknown
}

const monacoTestState = vi.hoisted(() => ({
  diffEditors: [] as DiffEditorStub[],
  createModelCalls: 0,
  // Mirrors Monaco's ModelService: one live model per MODEL_ID (uri.toString()).
  liveModelUris: new Set<string>(),
}))

vi.mock('../../editor/monaco/MonacoLoader.js', () => {
  const EDITOR_OPTION = { lineHeight: 5, readOnly: 4 }

  function disposable(dispose: () => void = () => {}) {
    return { dispose }
  }

  function makeModel(text: string, uri: unknown) {
    const key = (uri as { toString(): string }).toString()
    return {
      uri,
      value: text,
      getValue() {
        return this.value as string
      },
      setValue(next: string) {
        this.value = next
      },
      dispose: () => {
        monacoTestState.liveModelUris.delete(key)
      },
    }
  }

  // Monaco fires an initial cursor event while a model attaches; mimic it so the
  // view-state flush runs before the diff is computed.
  function makeCodeEditor() {
    return {
      onDidChangeCursorPosition: (listener: Listener) => {
        listener()
        return disposable()
      },
      onDidScrollChange: () => disposable(),
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      setPosition: () => {},
      revealLineInCenter: () => {},
      trigger: vi.fn(),
      getOption: (option: number) => (option === EDITOR_OPTION.lineHeight ? 23 : true),
    }
  }

  function makeDiffEditor(options: monaco.editor.IDiffEditorOptions): DiffEditorStub {
    const listeners = new Set<Listener>()
    const original = makeCodeEditor()
    const modified = makeCodeEditor()
    const editor = {
      model: null as unknown,
      revealFirstDiffCalls: 0,
      restoreViewStateCalls: [] as unknown[],
      options,
      updateOptions(next: monaco.editor.IDiffEditorOptions) {
        Object.assign(this.options, next)
      },
      setModel(model: unknown) {
        this.model = model
      },
      onDidUpdateDiff(listener: Listener) {
        listeners.add(listener)
        return disposable(() => listeners.delete(listener))
      },
      getLineChanges: () => [{}],
      revealFirstDiff() {
        this.revealFirstDiffCalls++
      },
      fireUpdateDiff() {
        for (const listener of [...listeners]) listener()
      },
      // A freshly-created editor already has a (top-of-file) view state.
      saveViewState: () => ({ kind: 'auto-flushed' }),
      restoreViewState(state: unknown) {
        this.restoreViewStateCalls.push(state)
      },
      getOriginalEditor: () => original,
      getModifiedEditor: () => modified,
      focus: () => {},
      dispose: () => {},
    }
    monacoTestState.diffEditors.push(editor)
    return editor
  }

  const monacoStub = {
    Uri: { parse: (value: string) => ({ toString: () => value }) },
    editor: {
      EditorOption: EDITOR_OPTION,
      createModel: (text: string, _language: string, uri: unknown) => {
        const key = (uri as { toString(): string }).toString()
        if (monacoTestState.liveModelUris.has(key)) {
          throw new Error('ModelService: Cannot add model because it already exists!')
        }
        monacoTestState.liveModelUris.add(key)
        monacoTestState.createModelCalls++
        return makeModel(text, uri)
      },
      createDiffEditor: (_host: HTMLElement, options: monaco.editor.IDiffEditorOptions) =>
        makeDiffEditor(options),
    },
  }

  return {
    MonacoLoader: {
      ensureInitialized: () => Promise.resolve(monacoStub),
      get: () => monacoStub,
      getOverrideServices: () => ({}),
      trackEditorDispose: () => ({ dispose: () => {} }),
    },
  }
})

vi.mock('../SwarmInlineCommentController.js', () => ({
  SwarmInlineCommentController: class {
    setComments() {}
    dispose() {}
  },
}))

vi.mock('../../editor/vim/attachVim.js', () => ({
  attachVim: vi.fn(() => ({ controller: {}, dispose: vi.fn() })),
}))

vi.mock('../../editor/monaco/attachDiffContextMenu.js', { spy: true })

import {
  ConfigurationService,
  DisposableStore,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  InstantiationService,
  ServiceCollection,
  type IFileService,
} from '@universe-editor/platform'
import { SwarmDiffEditorInput } from '../../../services/editor/SwarmDiffEditorInput.js'
import { DiffEditorRegistry } from '../../../services/editor/DiffEditorRegistry.js'
import { EditorViewStateCache } from '../../../services/editor/EditorViewStateCache.js'
import { DIFF_EDITOR_LAYOUT_KEY } from '../../../services/editor/diffEditorLayout.js'
import { _resetDiffModelCacheForTests } from '../../../services/editor/diffModelCache.js'
import { IVimModeService } from '../../../services/vim/vimModeService.js'
import { IVimInputMethodService } from '../../../../shared/ipc/vimInputMethodService.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../../editor/EditorGroupContext.js'
import { attachDiffContextMenu } from '../../editor/monaco/attachDiffContextMenu.js'
import { attachVim } from '../../editor/vim/attachVim.js'
import { editorVimSurfaceKey } from '../../editor/vim/vimSurfaceKeys.js'
import { SwarmDiffEditor } from '../SwarmDiffEditor.js'

function createVimServices() {
  return {
    vimModeService: { _serviceBrand: undefined, forgetSurface: vi.fn() },
    vimInputMethodService: { _serviceBrand: undefined },
  }
}

const store = new DisposableStore()

function createInstantiationService(
  options: {
    config?: ConfigurationService
    vim?: ReturnType<typeof createVimServices>
    commandService?: ICommandService
    groups?: unknown[]
  } = {},
): InstantiationService {
  const services = new ServiceCollection()
  services.set(IConfigurationService, options.config ?? store.add(new ConfigurationService()))
  services.set(
    ICommandService,
    (options.commandService ?? {
      _serviceBrand: undefined,
      executeCommand: async () => [],
    }) as never,
  )
  services.set(IContextKeyService, {
    _serviceBrand: undefined,
    set: () => {},
  } as never)
  services.set(IEditorGroupsService, {
    _serviceBrand: undefined,
    activeGroup: { activeEditor: undefined, lastActivationPreservedFocus: false },
    ...(options.groups !== undefined ? { groups: options.groups } : {}),
  } as never)
  if (options.vim !== undefined) {
    services.set(IVimModeService, options.vim.vimModeService as never)
    services.set(IVimInputMethodService, options.vim.vimInputMethodService as never)
  }
  return new InstantiationService(services)
}

interface ModelChangeEvent {
  readonly kind: string
  readonly editor?: unknown
  readonly replacedEditor?: unknown
}

function createGroup(id: number) {
  const listeners = new Set<(event: ModelChangeEvent) => void>()
  return {
    id,
    onDidChangeModel(listener: (event: ModelChangeEvent) => void) {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
    emitModelChange(event: ModelChangeEvent) {
      for (const listener of [...listeners]) listener(event)
    },
  }
}

function createInput(reviewId = '1001') {
  return new SwarmDiffEditorInput(
    {
      reviewId,
      depotFile: '//depot/src/a.ts',
      displayPath: 'depot/src/a.ts',
      localPath: 'C:/workspace/src/a.ts',
      leftVersion: 0,
      rightVersion: 1,
    },
    'before\n',
    'after\n',
    {} as IFileService,
  )
}

function modelUrisOf(editor: DiffEditorStub): [string, string] {
  const model = editor.model as {
    original: { uri: { toString(): string } }
    modified: { uri: { toString(): string } }
  }
  return [model.original.uri.toString(), model.modified.uri.toString()]
}

async function waitForDiffEditor(): Promise<DiffEditorStub> {
  await vi.waitFor(() => expect(monacoTestState.diffEditors.at(0)?.model).toBeTruthy())
  const editor = monacoTestState.diffEditors.at(0)
  if (!editor) throw new Error('Diff editor was not created')
  return editor
}

afterEach(() => {
  cleanup()
  store.clear()
  vi.mocked(attachVim).mockClear()
  DiffEditorRegistry._resetForTests()
  EditorViewStateCache._resetForTests()
  _resetDiffModelCacheForTests()
  monacoTestState.diffEditors.length = 0
  monacoTestState.createModelCalls = 0
  monacoTestState.liveModelUris.clear()
})

describe('SwarmDiffEditor', () => {
  it('registers the Monaco diff and reveals only the first diff update', async () => {
    const input = createInput()
    const group = { id: 7 }
    const result = render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )

    const editor = await waitForDiffEditor()
    expect(DiffEditorRegistry.get(input, group.id)).toBe(editor)

    editor.fireUpdateDiff()
    editor.fireUpdateDiff()
    expect(editor.revealFirstDiffCalls).toBe(1)

    result.unmount()
    expect(DiffEditorRegistry.get(input, group.id)).toBeUndefined()
  })

  it('restores a saved view state instead of revealing the first change', async () => {
    const input = createInput()
    const group = { id: 8 }
    const savedState = { modified: { cursorState: [] } }
    EditorViewStateCache.save(group.id, input.resource.toString(), savedState)

    render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )

    const editor = await waitForDiffEditor()
    editor.fireUpdateDiff()

    // Applied once on open and re-applied once the diff lands — both the original
    // snapshot, not the cache value clobbered by the initial cursor event.
    expect(editor.restoreViewStateCalls).toEqual([savedState, savedState])
    expect(editor.revealFirstDiffCalls).toBe(0)
  })

  it('persists the view state on unmount', async () => {
    const input = createInput()
    const group = { id: 9 }
    const result = render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )

    const editor = await waitForDiffEditor()
    editor.fireUpdateDiff()
    result.unmount()

    expect(EditorViewStateCache.load(group.id, input.resource.toString())).toEqual({
      kind: 'auto-flushed',
    })
  })

  it('updates the live models in place when the input content changes', async () => {
    const input = createInput()
    render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={{ id: 10 } as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    const editor = await waitForDiffEditor()
    const model = editor.model as {
      original: { getValue(): string }
      modified: { getValue(): string }
    }
    expect(model.original.getValue()).toBe('before\n')
    expect(model.modified.getValue()).toBe('after\n')

    // A re-shelved pending version re-opened onto the same tab: updateFrom mutates
    // the input, the mounted editor must refresh instead of showing stale text.
    input.update('re-shelved left\n', 're-shelved right\n')
    expect(model.original.getValue()).toBe('re-shelved left\n')
    expect(model.modified.getValue()).toBe('re-shelved right\n')
  })

  it('applies layout changes to the existing Swarm diff editor and models', async () => {
    const config = store.add(new ConfigurationService())
    config.update(DIFF_EDITOR_LAYOUT_KEY, 'inline')
    render(
      <ServicesContext.Provider value={createInstantiationService({ config })}>
        <EditorGroupContext.Provider value={{ id: 10 } as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    const editor = await waitForDiffEditor()
    const model = editor.model
    expect(editor.options).toMatchObject({
      renderSideBySide: false,
      useInlineViewWhenSpaceIsLimited: false,
    })

    act(() => config.update(DIFF_EDITOR_LAYOUT_KEY, 'automatic'))
    expect(editor.options).toMatchObject({
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: true,
    })
    expect(monacoTestState.diffEditors).toHaveLength(1)
    expect(editor.model).toBe(model)
    expect(monacoTestState.createModelCalls).toBe(2)
  })

  it('reuses the cached models on a remount with identical content', async () => {
    const group = { id: 11 }
    const first = render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    const firstEditor = await waitForDiffEditor()
    const firstModel = firstEditor.model as { original: unknown; modified: unknown }
    expect(monacoTestState.createModelCalls).toBe(2)
    first.unmount()

    // Same id + same text: the second mount takes the LRU pair back instead of
    // rebuilding (createModel + tokenize are the cost this avoids).
    render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await vi.waitFor(() => expect(monacoTestState.diffEditors.at(1)?.model).toBeTruthy())
    expect(monacoTestState.createModelCalls).toBe(2)
    const secondModel = monacoTestState.diffEditors.at(1)?.model as {
      original: unknown
      modified: unknown
    }
    expect(secondModel.original).toBe(firstModel.original)
    expect(secondModel.modified).toBe(firstModel.modified)
  })

  it('gives two live mounts of the same input distinct model URIs', async () => {
    // Side-open / new-window mounts the same input id a second time while the
    // first is still mounted. Model URIs must be per-mount unique — otherwise
    // the second createModel throws "Cannot add model because it already exists!".
    const first = createInput()
    const second = createInput()
    expect(second.id).toBe(first.id)

    render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={{ id: 20 } as never}>
          <SwarmDiffEditor input={first} />
        </EditorGroupContext.Provider>
        <EditorGroupContext.Provider value={{ id: 21 } as never}>
          <SwarmDiffEditor input={second} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )

    await vi.waitFor(() => {
      expect(monacoTestState.diffEditors).toHaveLength(2)
      expect(monacoTestState.diffEditors[1]?.model).toBeTruthy()
    })
    const modelUris = monacoTestState.diffEditors.map((editor) => {
      const model = editor.model as {
        original: { uri: { toString(): string } }
        modified: { uri: { toString(): string } }
      }
      return [model.original.uri.toString(), model.modified.uri.toString()]
    })
    expect(modelUris[0]?.[0]).not.toBe(modelUris[1]?.[0])
    expect(modelUris[0]?.[1]).not.toBe(modelUris[1]?.[1])
  })

  it('does not collide with a cached pair when the input swaps in place', async () => {
    // One group slot, same display path, different identity — e.g. the Changes
    // sidebar opening the same file from another review / version. EditorGroupView
    // reuses this component (swarmDiff is not keyed-remounted), so only `input`
    // changes: the outgoing pair moves to diffModelCache but stays live in Monaco.
    const first = createInput('1001')
    const second = createInput('1002')
    expect(second.id).not.toBe(first.id)
    expect(second.fileUri.toString()).toBe(first.fileUri.toString())

    const services = createInstantiationService()
    const group = { id: 22 }
    const ui = (input: SwarmDiffEditorInput) => (
      <ServicesContext.Provider value={services}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>
    )

    const result = render(ui(first))
    const firstEditor = await waitForDiffEditor()
    const firstUris = modelUrisOf(firstEditor)

    // Pre-fix the same per-mount qualifier recreated firstUris while the old pair
    // was still alive in the LRU, so this createModel threw
    // "ModelService: Cannot add model because it already exists!".
    result.rerender(ui(second))
    await vi.waitFor(() => expect(monacoTestState.diffEditors.at(1)?.model).toBeTruthy())

    const secondEditor = monacoTestState.diffEditors[1]
    if (!secondEditor) throw new Error('Second diff editor was not created')
    const secondUris = modelUrisOf(secondEditor)
    expect(monacoTestState.createModelCalls).toBe(4)
    expect(secondUris[0]).not.toBe(firstUris[0])
    expect(secondUris[1]).not.toBe(firstUris[1])
    expect(monacoTestState.liveModelUris.size).toBe(4)
  })

  it('does not attach Vim without the optional Vim services', async () => {
    render(
      <ServicesContext.Provider value={createInstantiationService()}>
        <EditorGroupContext.Provider value={{ id: 12 } as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()
    expect(attachVim).not.toHaveBeenCalled()
  })

  it('attaches Vim to the read-only modified pane', async () => {
    const input = createInput()
    const group = createGroup(13)
    const vim = createVimServices()
    render(
      <ServicesContext.Provider value={createInstantiationService({ vim })}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    const editor = await waitForDiffEditor()

    expect(attachVim).toHaveBeenCalledTimes(1)
    const options = vi.mocked(attachVim).mock.calls[0]![0]
    expect(options.editor).toBe(editor.getModifiedEditor())
    expect(options.editor).not.toBe(editor.getOriginalEditor())
    expect(options.surfaceKey()).toBe(editorVimSurfaceKey(group.id, input.id))
    expect(options.isReadOnly?.()).toBe(true)
    expect(options.getLineHeight?.()).toBe(23)
    expect(options.vimModeService).toBe(vim.vimModeService)
    expect(options.inputMethodService).toBe(vim.vimInputMethodService)
  })

  it('opens the snapshot pane’s Diff menu at the Vim cursor for m', async () => {
    const openAtCursor = vi.fn(() => true)
    vi.mocked(attachDiffContextMenu).mockReturnValueOnce({ openAtCursor, dispose: vi.fn() })
    const vim = createVimServices()
    render(
      <ServicesContext.Provider value={createInstantiationService({ vim })}>
        <EditorGroupContext.Provider value={createGroup(19) as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    const editor = await waitForDiffEditor()

    const options = vi.mocked(attachVim).mock.calls[0]![0]
    expect(options.showContextMenu?.({ line: 4, column: 2 })).toBe(true)
    const modified = editor.getModifiedEditor() as { trigger: ReturnType<typeof vi.fn> }
    expect(openAtCursor).toHaveBeenCalledWith(modified, { lineNumber: 4, column: 2 })
    expect(modified.trigger).not.toHaveBeenCalled()
  })

  it('renders the snapshot context menu through workbench ListMenu', async () => {
    const run = vi.fn()
    render(
      <ServicesContext.Provider value={createInstantiationService({ vim: createVimServices() })}>
        <EditorGroupContext.Provider value={createGroup(21) as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()

    const onOpen = vi.mocked(attachDiffContextMenu).mock.calls.at(-1)![7]
    act(() =>
      onOpen({
        entries: [{ kind: 'item', id: 'copy', label: 'Copy', run }],
        anchor: { x: 10, y: 20 },
        keyboard: true,
        targetDocument: document,
      }),
    )
    const item = screen.getByRole('menuitem', { name: 'Copy' })
    fireEvent.click(item)
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps Vim symbol navigation off depot snapshots while routing change navigation', async () => {
    const commandService = { _serviceBrand: undefined, executeCommand: vi.fn(async () => []) }
    render(
      <ServicesContext.Provider
        value={createInstantiationService({
          vim: createVimServices(),
          commandService: commandService as never,
        })}
      >
        <EditorGroupContext.Provider value={createGroup(14) as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()

    const options = vi.mocked(attachVim).mock.calls[0]![0]
    commandService.executeCommand.mockClear()
    expect(options.executeSymbolNavigation).toBeDefined()
    options.executeSymbolNavigation!('editor.action.revealDeclaration')
    expect(commandService.executeCommand).not.toHaveBeenCalled()
    await options.executeCommand?.('workbench.action.editor.nextChange')
    expect(commandService.executeCommand).toHaveBeenCalledWith(
      'workbench.action.editor.nextChange',
      undefined,
    )
  })

  it('disposes the Vim attachment on unmount', async () => {
    const result = render(
      <ServicesContext.Provider value={createInstantiationService({ vim: createVimServices() })}>
        <EditorGroupContext.Provider value={createGroup(15) as never}>
          <SwarmDiffEditor input={createInput()} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()
    const attachment = vi.mocked(attachVim).mock.results[0]!.value as { dispose(): void }

    result.unmount()
    expect(attachment.dispose).toHaveBeenCalledTimes(1)
  })

  it('forgets the Vim surface when the tab is closed', async () => {
    const input = createInput()
    const group = createGroup(16)
    const vim = createVimServices()
    render(
      <ServicesContext.Provider value={createInstantiationService({ vim })}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()

    group.emitModelChange({ kind: 'close', editor: input })
    expect(vim.vimModeService.forgetSurface).toHaveBeenCalledWith(
      editorVimSurfaceKey(group.id, input.id),
    )
  })

  it('forgets the Vim surface when the whole group closes', async () => {
    const input = createInput()
    const group = createGroup(17)
    const vim = createVimServices()
    const result = render(
      <ServicesContext.Provider value={createInstantiationService({ vim, groups: [] })}>
        <EditorGroupContext.Provider value={group as never}>
          <SwarmDiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    await waitForDiffEditor()

    result.unmount()
    expect(vim.vimModeService.forgetSurface).toHaveBeenCalledWith(
      editorVimSurfaceKey(group.id, input.id),
    )
  })
})
