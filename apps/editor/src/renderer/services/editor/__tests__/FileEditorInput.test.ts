/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/workbench/editor/FileEditorInput.ts
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Range, editor as monacoEditor } from 'monaco-editor'
import {
  Emitter,
  IFileService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IFileService as IFileServiceType,
} from '@universe-editor/platform'
import { FileEditorInput } from '../FileEditorInput.js'
import { SaveParticipant } from '../../extensions/SaveParticipant.js'
import { EditorViewStateCache } from '../EditorViewStateCache.js'
import { MonacoModelRegistry } from '../../../workbench/editor/monaco/MonacoModelRegistry.js'

function makeFs(initial: Record<string, string> = {}): IFileServiceType & {
  store: Record<string, string>
  writes: Array<{ path: string; content: string }>
} {
  const store = { ...initial }
  const writes: Array<{ path: string; content: string }> = []
  return {
    _serviceBrand: undefined,
    store,
    writes,
    async readFile() {
      throw new Error('not implemented')
    },
    async readFileHead() {
      throw new Error('not implemented')
    },
    async readFileText(resource: URI) {
      const v = store[resource.toString()]
      if (v === undefined) throw new Error('ENOENT')
      return v
    },
    async writeFile(resource: URI, content: Uint8Array | string) {
      const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
      store[resource.toString()] = text
      writes.push({ path: resource.toString(), content: text })
    },
    async exists() {
      return false
    },
    async stat() {
      throw new Error('not implemented')
    },
    async list() {
      return []
    },
    async createDirectory() {},
    async delete() {},
    async rename() {},
    async copy() {},
    async listRecursive() {
      return []
    },
  } as IFileServiceType & {
    store: Record<string, string>
    writes: Array<{ path: string; content: string }>
  }
}

function makeInstantiation(fs: IFileServiceType): InstantiationService {
  const services = new ServiceCollection()
  services.set(IFileService, fs)
  return new InstantiationService(services)
}

describe('FileEditorInput', () => {
  let fs: ReturnType<typeof makeFs>
  let inst: InstantiationService
  const uri = URI.file('/tmp/example.json')

  beforeEach(() => {
    fs = makeFs({ [uri.toString()]: '{"a":1}' })
    inst = makeInstantiation(fs)
  })

  afterEach(() => {
    MonacoModelRegistry._resetForTests()
    EditorViewStateCache._resetForTests()
  })

  it('typeId is "file" and resource is the constructor URI', () => {
    const input = inst.createInstance(FileEditorInput, uri)
    expect(input.typeId).toBe('file')
    expect(input.resource.toString()).toBe(uri.toString())
    input.dispose()
  })

  it('getName returns basename', () => {
    const input = inst.createInstance(FileEditorInput, uri)
    expect(input.getName()).toBe('example.json')
    input.dispose()
  })

  it('resolve reads from IFileService and captures backupContent', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const text = await input.resolve()
    expect(text).toBe('{"a":1}')
    expect(input.backupContent).toBe('{"a":1}')
    expect(input.isResolved).toBe(true)
    input.dispose()
  })

  it('serialize emits UriComponents under "resource"', () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const data = input.serialize() as { resource: { scheme: string } }
    expect(data.resource.scheme).toBe('file')
    input.dispose()
  })

  it('migrateFrom retains the shared buffer before the source is disposed', async () => {
    const source = inst.createInstance(FileEditorInput, uri)
    const sourceModel = await source.resolveModel()
    sourceModel.setValue('{"a":2}')
    source.updateDirtyFromModel(sourceModel)
    expect(source.isDirty).toBe(true)

    const target = inst.createInstance(FileEditorInput, uri)
    target.migrateFrom(source)
    source.dispose()

    // The target never mounted; without migrateFrom acquiring its own model
    // reference, disposing the source would drop the last reference and lose
    // the dirty buffer / undo history.
    expect(MonacoModelRegistry.peek(uri)).toBe(sourceModel)
    expect(target.isDirty).toBe(true)
    expect(await target.resolveModel()).toBe(sourceModel)

    target.dispose()
    expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
  })

  it('clears dirty after an IME composition is cancelled (insert then delete)', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const model = await input.resolveModel()
    expect(input.isDirty).toBe(false)

    // IME preedit: Monaco applies the composed text as a normal edit.
    model.pushEditOperations(null, [{ range: new Range(1, 2, 1, 2), text: 'n' }], () => null)
    input.updateDirtyFromModel(model)
    expect(model.getValue()).toBe('{n"a":1}')
    expect(input.isDirty).toBe(true)

    // ESC: the browser cancels the composition with a second, independent
    // deletion edit — not an undo, so the alternative version id stays ahead
    // even though the buffer is back at the saved content.
    model.pushEditOperations(null, [{ range: new Range(1, 2, 1, 3), text: '' }], () => null)
    input.updateDirtyFromModel(model)
    expect(model.getValue()).toBe('{"a":1}')
    expect(input.isDirty).toBe(false)

    input.dispose()
  })

  it('deserialize round-trip via accessor yields a new FileEditorInput on the same URI', () => {
    const original = inst.createInstance(FileEditorInput, uri)
    const data = original.serialize()
    const restored = inst.invokeFunction((accessor) => FileEditorInput.deserialize(data, accessor))
    expect(restored).toBeInstanceOf(FileEditorInput)
    expect(restored!.resource.toString()).toBe(uri.toString())
    original.dispose()
    restored?.dispose()
  })

  it('deserialize without an accessor returns null', () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const data = input.serialize()
    expect(FileEditorInput.deserialize(data)).toBeNull()
    input.dispose()
  })

  it('deserialize marks a dirty snapshot as dirty before the first resolve', () => {
    const restored = inst.invokeFunction((accessor) =>
      FileEditorInput.deserialize(
        { resource: uri.toJSON(), dirtyContent: '{"dirty":1}' },
        accessor,
      ),
    )
    expect(restored).toBeInstanceOf(FileEditorInput)
    expect(restored!.isDirty).toBe(true)
    restored?.dispose()
  })

  it('save writes the current model value through IFileService and clears dirty', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    await input.resolve()
    // Mimic the FileEditor by acquiring a model; subsequent edits set dirty.
    const model = MonacoModelRegistry.acquire(input.resource, input.backupContent)
    model.setValue('{"a":2}')
    input.setDirty(true)
    const ok = await input.save()
    expect(ok).toBe(true)
    expect(fs.writes).toEqual([{ path: uri.toString(), content: '{"a":2}' }])
    expect(input.isDirty).toBe(false)
    expect(input.backupContent).toBe('{"a":2}')
    MonacoModelRegistry.release(input.resource)
    input.dispose()
  })

  it('forwards the save reason to save participants', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const model = await input.resolveModel()
    const participate = vi.spyOn(SaveParticipant, 'participate')

    await input.save()
    expect(participate).toHaveBeenLastCalledWith(model, 1)

    model.setValue('{"a":3}')
    input.updateDirtyFromModel(model)
    await input.save(2)
    expect(participate).toHaveBeenLastCalledWith(model, 2)

    participate.mockRestore()
    input.dispose()
  })

  it('saving one input clears dirty state in every input sharing the model', async () => {
    const leftInput = inst.createInstance(FileEditorInput, uri)
    const rightInput = inst.createInstance(FileEditorInput, uri)
    const leftModel = await leftInput.resolveModel()
    const rightModel = await rightInput.resolveModel()
    expect(rightModel).toBe(leftModel)

    leftModel.setValue('{"a":2}')
    leftInput.updateDirtyFromModel(leftModel)
    rightInput.updateDirtyFromModel(rightModel)
    expect(leftInput.isDirty).toBe(true)
    expect(rightInput.isDirty).toBe(true)

    await leftInput.save()

    expect(leftInput.isDirty).toBe(false)
    expect(rightInput.isDirty).toBe(false)
    expect(rightInput.backupContent).toBe('{"a":2}')
    leftInput.dispose()
    rightInput.dispose()
  })

  it('saving clears pending dirty content in an unresolved input sharing the resource', async () => {
    const leftInput = inst.createInstance(FileEditorInput, uri)
    const rightInput = inst.invokeFunction((accessor) =>
      FileEditorInput.deserialize(
        { resource: uri.toJSON(), dirtyContent: '{"stale":true}' },
        accessor,
      ),
    )!
    const model = await leftInput.resolveModel()
    model.setValue('{"a":2}')
    leftInput.updateDirtyFromModel(model)

    await leftInput.save()

    expect(rightInput.serialize()).not.toHaveProperty('dirtyContent')
    leftInput.dispose()
    rightInput.dispose()
  })

  it('uses a BOM-free editor baseline but preserves an existing BOM on save', async () => {
    const bomUri = URI.file('/tmp/bom.txt')
    fs.store[bomUri.toString()] = '\uFEFFhello'
    const input = inst.createInstance(FileEditorInput, bomUri)
    const text = await input.resolve()
    expect(text).toBe('hello')
    expect(input.backupContent).toBe('hello')

    const model = MonacoModelRegistry.acquire(input.resource, input.backupContent)
    model.setValue('hello!')
    input.setDirty(true)
    await input.save()

    expect(fs.writes).toContainEqual({ path: bomUri.toString(), content: '\uFEFFhello!' })
    expect(input.backupContent).toBe('hello!')
    expect(input.isDirty).toBe(false)
    MonacoModelRegistry.release(input.resource)
    input.dispose()
  })

  it('revert restores backupContent into the model and clears dirty', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    await input.resolve()
    const model = MonacoModelRegistry.acquire(input.resource, input.backupContent)
    model.setValue('LOCAL EDITS')
    input.setDirty(true)
    await input.revert()
    expect(model.getValue()).toBe('{"a":1}')
    expect(input.isDirty).toBe(false)
    MonacoModelRegistry.release(input.resource)
    input.dispose()
  })

  it('save with no acquired model resolves true and is a no-op', async () => {
    const input = inst.createInstance(FileEditorInput, uri)
    const ok = await input.save()
    expect(ok).toBe(true)
    expect(fs.writes).toEqual([])
    input.dispose()
  })

  it('save writes pending dirty content when the retargeted input has no model yet', async () => {
    const next = URI.file('/tmp/renamed-dirty.json')
    const pending = inst.invokeFunction((accessor) =>
      FileEditorInput.deserialize(
        { resource: next.toJSON(), dirtyContent: '{"renamed":1}' },
        accessor,
      ),
    )!
    pending.setDirty(true)

    await expect(pending.save()).resolves.toBe(true)

    expect(fs.writes).toEqual([{ path: next.toString(), content: '{"renamed":1}' }])
    expect(pending.isDirty).toBe(false)
    expect(pending.serialize()).not.toHaveProperty('dirtyContent')
    pending.dispose()
  })

  describe('rename', () => {
    it('rebuilds on the new URI and migrates the cached view state', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const next = URI.file('/tmp/renamed.json')
      EditorViewStateCache.save(7, uri.toString(), { cursorState: [] })
      EditorViewStateCache.saveCursor(7, uri.toString(), { lineNumber: 4, column: 2 })

      const moved = input.rename(7, (resource) =>
        resource.toString() === uri.toString() ? next : undefined,
      ) as FileEditorInput

      expect(moved).toBeInstanceOf(FileEditorInput)
      expect(moved).not.toBe(input)
      expect(moved.resource.toString()).toBe(next.toString())
      expect(moved.getName()).toBe('renamed.json')
      expect(EditorViewStateCache.load(7, next.toString())).toEqual({ cursorState: [] })
      expect(EditorViewStateCache.loadCursor(7, next.toString())).toEqual({
        lineNumber: 4,
        column: 2,
      })
      expect(EditorViewStateCache.load(7, uri.toString())).toBeUndefined()
      moved.dispose()
      input.dispose()
    })

    it('returns undefined when the rename does not touch the resource', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      expect(input.rename(1, () => undefined)).toBeUndefined()
      input.dispose()
    })

    it('carries the dirty buffer into the replacement', async () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const model = await input.resolveModel()
      model.setValue('{"a":2}')
      input.setDirty(true)
      const next = URI.file('/tmp/dirty-renamed.json')
      fs.store[next.toString()] = '{"a":1}'

      const moved = input.rename(1, () => next) as FileEditorInput

      expect(moved.isDirty).toBe(true)
      await expect(moved.resolve()).resolves.toBe('{"a":2}')
      moved.dispose()
      MonacoModelRegistry.release(uri)
      input.dispose()
    })

    it('carries hot-exit pending content when the input was never resolved', async () => {
      const pending = inst.invokeFunction((accessor) =>
        FileEditorInput.deserialize(
          { resource: uri.toJSON(), dirtyContent: '{"hot":1}' },
          accessor,
        ),
      )!
      const next = URI.file('/tmp/restored-renamed.json')
      fs.store[next.toString()] = '{"clean":1}'

      const moved = pending.rename(1, () => next) as FileEditorInput

      expect(moved.serialize()).toMatchObject({ dirtyContent: '{"hot":1}' })
      await expect(moved.resolve()).resolves.toBe('{"hot":1}')
      moved.dispose()
      pending.dispose()
    })

    it('re-derives the language from the new extension', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const moved = input.rename(1, () => URI.file('/tmp/renamed.md')) as FileEditorInput
      expect(moved.language).toBe('markdown')
      moved.dispose()
      input.dispose()
    })

    it('saves the carried dirty buffer to the new path before the replacement mounts', async () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const model = await input.resolveModel()
      model.setValue('{"renamed":1}')
      input.setDirty(true)
      const next = URI.file('/tmp/background-renamed.json')
      fs.store[next.toString()] = '{"a":1}'

      const moved = input.rename(1, () => next) as FileEditorInput
      // The old model dies with the replaced input; the new tab is still in the
      // background and has not resolved/acquired its own model yet.
      MonacoModelRegistry.release(uri)
      input.dispose()

      await expect(moved.save()).resolves.toBe(true)
      expect(fs.writes).toContainEqual({ path: next.toString(), content: '{"renamed":1}' })
      expect(moved.isDirty).toBe(false)
      moved.dispose()
    })
  })

  describe('language binding', () => {
    // The monaco test stub model has no language events; `_bindModelLanguage`
    // is exercised against a minimal fake that mimics the two members used.
    interface FakeModel {
      language: string
      emitter: import('@universe-editor/platform').Emitter<{ newLanguage: string }>
      getLanguageId(): string
      onDidChangeLanguage(
        cb: (e: { newLanguage: string }) => void,
      ): import('@universe-editor/platform').IDisposable
    }
    const makeFakeModel = (language: string): FakeModel => {
      const emitter = new Emitter<{ newLanguage: string }>()
      return {
        language,
        emitter,
        getLanguageId() {
          return this.language
        },
        onDidChangeLanguage: (cb) => emitter.event(cb),
      }
    }
    const bind = (input: FileEditorInput, model: FakeModel) =>
      (
        input as unknown as {
          _bindModelLanguage(m: unknown): void
        }
      )._bindModelLanguage(model)

    it('syncs the current language immediately on bind', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      bind(input, makeFakeModel('python'))
      expect(input.language).toBe('python')
      input.dispose()
    })

    it('fires onDidChangeLanguage and updates language when the model switches', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const model = makeFakeModel('json')
      bind(input, model)
      const seen: string[] = []
      input.onDidChangeLanguage((l) => seen.push(l))
      model.language = 'markdown'
      model.emitter.fire({ newLanguage: 'markdown' })
      expect(input.language).toBe('markdown')
      expect(seen).toEqual(['markdown'])
      input.dispose()
    })

    it('re-binding the same model does not double-subscribe', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const model = makeFakeModel('json')
      bind(input, model)
      bind(input, model)
      const seen: string[] = []
      input.onDidChangeLanguage((l) => seen.push(l))
      model.language = 'yaml'
      model.emitter.fire({ newLanguage: 'yaml' })
      expect(seen).toEqual(['yaml'])
      input.dispose()
    })

    it('re-binding a different model resyncs and drops the old subscription', () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const first = makeFakeModel('json')
      const second = makeFakeModel('ini')
      bind(input, first)
      bind(input, second)
      expect(input.language).toBe('ini')
      const seen: string[] = []
      input.onDidChangeLanguage((l) => seen.push(l))
      first.language = 'yaml'
      first.emitter.fire({ newLanguage: 'yaml' })
      expect(input.language).toBe('ini')
      expect(seen).toEqual([])
      input.dispose()
    })

    it('resolveModel binds the acquired model', async () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const model = await input.resolveModel()
      expect(input.language).toBe('json')
      const seen: string[] = []
      input.onDidChangeLanguage((l) => seen.push(l))
      monacoEditor.setModelLanguage(model, 'python')
      expect(input.language).toBe('python')
      expect(seen).toEqual(['python'])
      input.dispose()
    })

    it('dedupes concurrent resolveModel calls and releases the shared ref once', async () => {
      const input = inst.createInstance(FileEditorInput, uri)
      const [first, second] = await Promise.all([input.resolveModel(), input.resolveModel()])
      expect(second).toBe(first)
      input.dispose()
      expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
    })

    it('does not acquire a model when disposed while resolveModel is in flight', async () => {
      let resolveRead: ((text: string) => void) | undefined
      fs.readFileText = (() =>
        new Promise<string>((resolve) => {
          resolveRead = resolve
        })) as typeof fs.readFileText
      const input = inst.createInstance(FileEditorInput, uri)
      const pending = input.resolveModel()
      const assertion = expect(pending).rejects.toThrow(/disposed/)
      input.dispose()
      resolveRead?.('{"a":1}')
      await assertion
      expect(MonacoModelRegistry.peek(uri)).toBeUndefined()
      await expect(input.resolveModel()).rejects.toThrow(/disposed/)
    })
  })

  // unused import guard — vi is used by test framework hooks elsewhere
  void vi
})
