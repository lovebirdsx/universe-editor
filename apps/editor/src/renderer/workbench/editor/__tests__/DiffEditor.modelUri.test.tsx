/*---------------------------------------------------------------------------------------------
 *  Regression tests for DiffEditor model URI uniqueness.
 *
 *  The mocked Monaco mirrors ModelService's duplicate check (one live model per
 *  URI) so a second createModel on an in-use URI throws exactly like production.
 *--------------------------------------------------------------------------------------------*/

import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Listener = () => void

interface DiffEditorStub {
  model: unknown
  readonly restoreViewStateCalls: unknown[]
  setModel(model: unknown): void
  fireUpdateDiff(): void
}

const monacoTestState = vi.hoisted(() => ({
  diffEditors: [] as DiffEditorStub[],
  createModelCalls: 0,
  liveModelUris: new Set<string>(),
}))

vi.mock('../monaco/MonacoLoader.js', () => {
  const EDITOR_OPTION = { lineHeight: 5, readOnly: 4 }

  function disposable(dispose: () => void = () => {}) {
    return { dispose }
  }

  function makeModel(initial: string, language: string, uri: unknown) {
    const key = (uri as { toString(): string }).toString()
    let value = initial
    return {
      uri,
      getValue: () => value,
      setValue: (next: string) => {
        value = next
      },
      getLanguageId: () => language,
      dispose: () => {
        monacoTestState.liveModelUris.delete(key)
      },
    }
  }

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
      getOption: (option: number) => (option === EDITOR_OPTION.lineHeight ? 23 : true),
      hasTextFocus: () => false,
    }
  }

  function makeDiffEditor(): DiffEditorStub {
    const listeners = new Set<Listener>()
    const original = makeCodeEditor()
    const modified = makeCodeEditor()
    const editor = {
      model: null as unknown,
      restoreViewStateCalls: [] as unknown[],
      setModel(model: unknown) {
        this.model = model
      },
      getOriginalEditor: () => original,
      getModifiedEditor: () => modified,
      updateOptions: () => {},
      focus: () => {},
      saveViewState: () => ({ kind: 'auto-flushed' }),
      restoreViewState(state: unknown) {
        this.restoreViewStateCalls.push(state)
      },
      onDidUpdateDiff(listener: Listener) {
        listeners.add(listener)
        return disposable(() => listeners.delete(listener))
      },
      getLineChanges: () => [{}],
      revealFirstDiff: () => {},
      fireUpdateDiff() {
        for (const listener of [...listeners]) listener()
      },
      dispose: () => {},
    }
    monacoTestState.diffEditors.push(editor)
    return editor
  }

  const monacoStub = {
    Uri: { parse: (value: string) => ({ toString: () => value }) },
    editor: {
      EditorOption: EDITOR_OPTION,
      createModel: (text: string, language: string, uri: unknown) => {
        const key = (uri as { toString(): string }).toString()
        if (monacoTestState.liveModelUris.has(key)) {
          throw new Error('ModelService: Cannot add model because it already exists!')
        }
        monacoTestState.liveModelUris.add(key)
        monacoTestState.createModelCalls++
        return makeModel(text, language, uri)
      },
      createDiffEditor: () => makeDiffEditor(),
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

import {
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IFileService,
} from '@universe-editor/platform'
import { DiffEditorInput } from '../../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../../services/editor/DiffEditorRegistry.js'
import { EditorViewStateCache } from '../../../services/editor/EditorViewStateCache.js'
import { _resetDiffModelCacheForTests } from '../../../services/editor/diffModelCache.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupContext } from '../EditorGroupContext.js'
import { DiffEditor } from '../DiffEditor.js'

const fileService = {} as IFileService

class FakeConfigurationService {
  declare readonly _serviceBrand: undefined

  get<T>(_key: string, defaultValue?: T): T | undefined {
    return defaultValue
  }

  onDidChangeConfiguration() {
    return { dispose() {} }
  }

  getMerged<T = Record<string, unknown>>(_key: string): T {
    return {} as T
  }
}

function createInstantiationService(): InstantiationService {
  const services = new ServiceCollection()
  services.set(IConfigurationService, new FakeConfigurationService() as never)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand: async () => undefined,
  } as never)
  services.set(IContextKeyService, {
    _serviceBrand: undefined,
    set: () => {},
  } as never)
  services.set(IEditorGroupsService, {
    _serviceBrand: undefined,
    activeGroup: { activeEditor: undefined, lastActivationPreservedFocus: false },
  } as never)
  return new InstantiationService(services)
}

function makeInput(modifiedUri: string): DiffEditorInput {
  return new DiffEditorInput(
    URI.file('/ws/a.txt'),
    'before\n',
    modifiedUri.endsWith('b.txt') ? 'after b\n' : 'after c\n',
    URI.file(modifiedUri),
    undefined,
    false,
    fileService,
  )
}

function modelUrisOf(editor: DiffEditorStub): [string, string] {
  const model = editor.model as {
    original: { uri: { toString(): string } }
    modified: { uri: { toString(): string } }
  }
  return [model.original.uri.toString(), model.modified.uri.toString()]
}

afterEach(() => {
  cleanup()
  DiffEditorRegistry._resetForTests()
  EditorViewStateCache._resetForTests()
  _resetDiffModelCacheForTests()
  monacoTestState.diffEditors.length = 0
  monacoTestState.createModelCalls = 0
  monacoTestState.liveModelUris.clear()
})

describe('DiffEditor model URIs', () => {
  it('does not collide with a cached pair when the input swaps in place', async () => {
    // Same left resource, different right sides (A↔B then A↔C): distinct input
    // ids, same originalUri. EditorGroupView reuses this component across input
    // swaps and the outgoing pair stays live in diffModelCache, so the next
    // createModel must not reuse the per-mount URI.
    const first = makeInput('/ws/b.txt')
    const second = makeInput('/ws/c.txt')
    expect(second.id).not.toBe(first.id)

    const services = createInstantiationService()
    const group = { id: 31 }
    const ui = (input: DiffEditorInput) => (
      <ServicesContext.Provider value={services}>
        <EditorGroupContext.Provider value={group as never}>
          <DiffEditor input={input} />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>
    )

    const result = render(ui(first))
    await vi.waitFor(() => expect(monacoTestState.diffEditors.at(0)?.model).toBeTruthy())
    const editor = monacoTestState.diffEditors[0]
    if (!editor) throw new Error('Diff editor was not created')
    const firstUris = modelUrisOf(editor)

    // The diff editor widget is reused across input swaps; only the set-model
    // effect re-runs. Pre-fix the second build reused firstUris while the old
    // pair was still alive in the LRU, so createModel threw and setModel never ran.
    result.rerender(ui(second))
    await vi.waitFor(() => {
      expect(monacoTestState.diffEditors).toHaveLength(1)
      expect(modelUrisOf(editor)[0]).not.toBe(firstUris[0])
    })
    const secondUris = modelUrisOf(editor)

    expect(monacoTestState.createModelCalls).toBe(4)
    expect(secondUris[0]).not.toBe(firstUris[0])
    expect(secondUris[1]).not.toBe(firstUris[1])
    expect(monacoTestState.liveModelUris.size).toBe(4)
  })
})
