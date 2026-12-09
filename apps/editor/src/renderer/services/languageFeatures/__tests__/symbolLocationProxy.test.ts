import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CancellationToken,
  CancellationTokenSource,
  DisposableStore,
  URI,
} from '@universe-editor/platform'
import type { IExtHostLanguages } from '@universe-editor/extensions-common'
import {
  deferred,
  fakeDocuments,
  fakeModel,
  setupDocumentSync,
  settle,
} from '../../../contributions/__tests__/documentSyncHarness.js'
import { DiffEditorInput } from '../../editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../editor/DiffEditorRegistry.js'
import { PendingDocumentSync } from '../../extensions/PendingDocumentSync.js'
import { diffModelUri } from '../../../workbench/editor/diffModelUri.js'
import type { monaco } from '../../../workbench/editor/monaco/MonacoLoader.js'
import {
  createDefinitionProxy,
  createImplementationProxy,
  createReferenceProxy,
  createTypeDefinitionProxy,
} from '../languageProviderProxy.js'

vi.mock('../../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: { get: () => ({ Uri: URI }), peek: () => undefined },
}))

const resource = URI.file('/ws/main.ts')
const position = { lineNumber: 3, column: 17 } as monaco.Position
const lspPosition = { line: 2, character: 16 }
const location = { uri: resource.toString(), range: { start: lspPosition, end: lspPosition } }
const result = [
  {
    uri: resource,
    range: { startLineNumber: 3, startColumn: 17, endLineNumber: 3, endColumn: 17 },
  },
]
const store = new DisposableStore()

function setup() {
  const host = {
    $provideDefinition: vi.fn(async () => [location]),
    $provideImplementation: vi.fn(async () => [location]),
    $provideTypeDefinition: vi.fn(async () => [location]),
    $provideReferences: vi.fn(async () => [location]),
  }
  const languages = host as unknown as IExtHostLanguages
  const h = setupDocumentSync(languages)
  store.add(h.contribution)
  const model = store.add(fakeModel(resource.toString(), 'seed', 'typescript'))
  const definitions = createDefinitionProxy(1, languages)
  const references = createReferenceProxy(2, languages)
  return {
    ...h,
    host,
    model,
    languages,
    open: () => h.contribution.trackModel(resource, model.model),
    define: (token = CancellationToken.None, target = model.model) =>
      definitions.provideDefinition(target, position, token),
    references: () =>
      references.provideReferences(
        model.model,
        position,
        { includeDeclaration: true },
        CancellationToken.None,
      ),
  }
}

afterEach(() => {
  store.clear()
  DiffEditorRegistry._resetForTests()
  vi.useRealTimers()
})

describe('definition and reference positions use the acknowledged document', () => {
  it.each(['implementation', 'type definition'] as const)(
    'guards %s queries before dispatch and after their response',
    async (kind) => {
      const h = setup()
      const open = deferred()
      const reply = deferred<(typeof location)[]>()
      h.documents.$acceptDocumentOpen.mockReturnValueOnce(open.promise)
      const request =
        kind === 'implementation' ? h.host.$provideImplementation : h.host.$provideTypeDefinition
      request.mockReturnValueOnce(reply.promise)
      const provide =
        kind === 'implementation'
          ? createImplementationProxy(3, h.languages).provideImplementation
          : createTypeDefinitionProxy(3, h.languages).provideTypeDefinition
      h.open()
      const pending = provide(h.model.model, position, CancellationToken.None)
      await settle()
      expect(request).not.toHaveBeenCalled()
      open.resolve()
      await settle()
      expect(request).toHaveBeenCalledExactlyOnceWith(3, h.model.model.uri, lspPosition)
      h.model.edit(0, 0, 'newer text')
      reply.resolve([location])
      expect(await pending).toEqual([])
      const snapshot = store.add(fakeModel(diffModelUri(resource, 'original').toString(), 'old'))
      expect(await provide(snapshot.model, position, CancellationToken.None)).toEqual([])
      expect(request).toHaveBeenCalledTimes(1)
    },
  )

  it('waits for open and the same change batch for concurrent definition and reference queries', async () => {
    const h = setup()
    const open = deferred()
    const change = deferred()
    h.documents.$acceptDocumentOpen.mockReturnValue(open.promise)
    h.documents.$acceptDocumentChange.mockReturnValue(change.promise)
    h.open()
    await settle()
    h.model.edit(0, 0, 'typed')

    const definition = h.define()
    const references = h.references()
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    expect(h.host.$provideReferences).not.toHaveBeenCalled()
    open.resolve()
    await settle()
    expect(h.documents.$acceptDocumentChange).toHaveBeenCalledTimes(1)
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    expect(h.host.$provideReferences).not.toHaveBeenCalled()
    change.resolve()

    expect(await definition).toEqual(result)
    expect(await references).toEqual(result)
    expect(h.host.$provideDefinition).toHaveBeenCalledExactlyOnceWith(
      1,
      h.model.model.uri,
      lspPosition,
    )
    expect(h.host.$provideReferences).toHaveBeenCalledExactlyOnceWith(
      2,
      h.model.model.uri,
      lspPosition,
      { includeDeclaration: true },
    )
  })

  it('cancels a waiting query without abandoning the shared sync batch', async () => {
    const h = setup()
    h.open()
    await settle()
    h.model.edit(0, 0, 'typed')
    const change = deferred()
    h.documents.$acceptDocumentChange.mockReturnValue(change.promise)
    const source = store.add(new CancellationTokenSource())
    const definition = h.define(source.token)
    const references = h.references()
    await settle()
    source.cancel()
    expect(await definition).toEqual([])
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    expect(h.host.$provideReferences).not.toHaveBeenCalled()
    change.resolve()
    expect(await references).toEqual(result)
    expect(h.documents.$acceptDocumentChange).toHaveBeenCalledTimes(1)
  })

  const invalidations = {
    edit: (h: ReturnType<typeof setup>) => h.model.edit(0, 0, 'newer'),
    language: (h: ReturnType<typeof setup>) => {
      h.model.setLanguage('plaintext')
      h.model.setLanguage('typescript')
    },
    replacement: (h: ReturnType<typeof setup>) => {
      h.model.dispose()
      const fresh = store.add(fakeModel(resource.toString(), h.model.text(), 'typescript'))
      h.contribution.trackModel(resource, fresh.model)
    },
    host: (h: ReturnType<typeof setup>) => h.setDocuments(fakeDocuments(), {} as IExtHostLanguages),
    reopen: (h: ReturnType<typeof setup>) => h.fireWorkspaceChange(),
  }

  it.each(Object.entries(invalidations).filter(([reason]) => reason !== 'reopen'))(
    'does not send after %s invalidates a waiting position',
    async (_, invalidate) => {
      const h = setup()
      const open = deferred()
      h.documents.$acceptDocumentOpen.mockReturnValueOnce(open.promise)
      h.open()
      await settle()
      const definition = h.define()
      invalidate(h)
      open.resolve()
      expect(await definition).toEqual([])
      expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    },
  )

  it.each(Object.entries(invalidations))(
    'drops a response after %s invalidates it',
    async (_, invalidate) => {
      const h = setup()
      h.open()
      await settle()
      const reply = deferred<(typeof location)[]>()
      h.host.$provideReferences.mockReturnValue(reply.promise)
      const references = h.references()
      await settle()
      expect(h.host.$provideReferences).toHaveBeenCalledTimes(1)
      invalidate(h)
      await settle()
      reply.resolve([location])
      expect(await references).toEqual([])
    },
  )

  it('does not use an acknowledgement from a new host to call an old provider', async () => {
    const h = setup()
    h.open()
    await settle()
    const next = fakeDocuments()
    h.setDocuments(next, {} as IExtHostLanguages)
    await PendingDocumentSync.flush(h.model.model.uri.toString())
    expect(next.$acceptDocumentOpen).toHaveBeenCalledTimes(1)
    expect(await h.define()).toEqual([])
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
  })

  it('skips the query if a best-effort flush cannot open the mirror', async () => {
    const h = setup()
    h.documents.$acceptDocumentOpen.mockRejectedValue(new Error('open failed'))
    h.open()
    await settle()
    expect(await h.define()).toEqual([])
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
  })

  it('skips a failed change and accepts a later full-text recovery', async () => {
    const h = setup()
    h.open()
    await settle()
    h.model.edit(0, 0, 'typed')
    h.documents.$acceptDocumentChange.mockRejectedValueOnce(new Error('change failed'))
    expect(await h.references()).toEqual([])
    expect(h.host.$provideReferences).not.toHaveBeenCalled()
    expect(await h.references()).toEqual(result)
  })

  it('does not query on timeout, but uses an acknowledgement that lands later', async () => {
    vi.useFakeTimers()
    const h = setup()
    const open = deferred()
    h.documents.$acceptDocumentOpen.mockReturnValue(open.promise)
    h.open()
    const definition = h.define()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await definition).toEqual([])
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    open.resolve()
    await settle()
    expect(await h.define()).toEqual(result)
    expect(h.documents.$acceptDocumentOpen).toHaveBeenCalledTimes(1)
  })
})

describe('symbol locations from models without a mirror', () => {
  it.each(['original', 'modified'] as const)(
    'does not send Diff %s snapshot positions',
    async (side) => {
      const h = setup()
      const snapshot = store.add(fakeModel(diffModelUri(resource, side).toString(), 'old'))
      expect(await h.define(CancellationToken.None, snapshot.model)).toEqual([])
      expect(h.host.$provideDefinition).not.toHaveBeenCalled()
    },
  )

  it('does not query an empty mirror for a mounted live Diff pane', async () => {
    const h = setup()
    const input = store.add(
      new DiffEditorInput(resource, 'old', 'seed', undefined, resource, true, {} as never),
    )
    DiffEditorRegistry.register(input, {
      getModel: () => ({ modified: h.model.model }),
    } as monaco.editor.IStandaloneDiffEditor)
    expect(await h.define()).toEqual([])
    expect(h.host.$provideDefinition).not.toHaveBeenCalled()
  })

  it('still queries on-demand preview and virtual documents that are not tracked', async () => {
    const h = setup()
    const virtual = store.add(fakeModel('untitled:/Untitled-1', 'seed'))
    expect(await h.define()).toEqual(result)
    expect(await h.define(CancellationToken.None, virtual.model)).toEqual(result)
    expect(h.host.$provideDefinition).toHaveBeenCalledTimes(2)
  })
})
