import { afterEach, describe, expect, it, vi } from 'vitest'
import { DisposableStore, REMOTE_SCHEME, URI, type IFileService } from '@universe-editor/platform'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { PendingDocumentSync } from '../../services/extensions/PendingDocumentSync.js'
import { diffModelUri } from '../../workbench/editor/diffModelUri.js'
import type { monaco } from '../../workbench/editor/monaco/MonacoLoader.js'
import { MonacoModelRegistry } from '../../workbench/editor/monaco/MonacoModelRegistry.js'
import { fakeModel, setupDocumentSync, settle } from './documentSyncHarness.js'

const resource = URI.file('/ws/source.ts')
const remoteResource = URI.from({ scheme: REMOTE_SCHEME, authority: 'dev', path: '/ws/source.ts' })
const store = new DisposableStore()

function diff(uri: URI, liveModified: boolean, modifiedUri = uri) {
  return store.add(
    new DiffEditorInput(
      uri,
      'baseline',
      'snapshot',
      modifiedUri,
      uri,
      liveModified,
      {} as IFileService,
    ),
  )
}

function mount(input: DiffEditorInput, modified: monaco.editor.ITextModel, groupId = 1) {
  const original = store.add(
    fakeModel(diffModelUri(input.originalUri, 'original').toString(), 'baseline'),
  )
  const editor = {
    getModel: () => ({ original: original.model, modified }),
  } as monaco.editor.IStandaloneDiffEditor
  DiffEditorRegistry.register(input, editor, groupId)
  return editor
}

function sharedModel(uri = resource) {
  const model = store.add(fakeModel(uri.toString(), 'live buffer', 'typescript'))
  vi.spyOn(MonacoModelRegistry, 'peek').mockImplementation((key) =>
    key.toString() === uri.toString() ? model.model : undefined,
  )
  return model
}

function setup() {
  const h = setupDocumentSync()
  store.add(h.contribution)
  return h
}

afterEach(() => {
  store.clear()
  DiffEditorRegistry._resetForTests()
  vi.restoreAllMocks()
})

describe('DocumentSyncContribution live diff documents', () => {
  it.each([resource, remoteResource])(
    'mirrors a live diff without opening a source tab (%s)',
    async (uri) => {
      const { documents } = setup()
      const shared = sharedModel(uri)
      mount(diff(uri, true), shared.model)
      await settle()

      expect(documents.$acceptDocumentOpen).toHaveBeenCalledExactlyOnceWith(
        shared.model.uri,
        'typescript',
        shared.version(),
        'live buffer',
      )
      shared.edit(0, 0, 'unsaved ')
      await PendingDocumentSync.flush(shared.model.uri.toString())
      expect(documents.$acceptDocumentChange).toHaveBeenCalledExactlyOnceWith(
        shared.model.uri,
        shared.version(),
        [
          {
            text: 'unsaved ',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          },
        ],
      )
    },
  )

  it('catches up restored split mounts and keeps one mirror until the model dies', async () => {
    const shared = sharedModel()
    const input = diff(resource, true)
    const first = mount(input, shared.model)
    const snapshot = store.add(fakeModel(diffModelUri(resource, 'modified').toString(), 'snapshot'))
    const stale = mount(input, snapshot.model, 2)
    const { documents } = setup()
    await settle()
    expect(documents.$acceptDocumentOpen).toHaveBeenCalledExactlyOnceWith(
      shared.model.uri,
      'typescript',
      shared.version(),
      'live buffer',
    )

    DiffEditorRegistry.unregister(input, stale)
    const second = mount(input, shared.model, 2)
    DiffEditorRegistry.unregister(input, first)
    DiffEditorRegistry.unregister(input, second)
    await settle()
    expect(documents.$acceptDocumentOpen).toHaveBeenCalledTimes(1)
    expect(documents.$acceptDocumentClose).not.toHaveBeenCalled()

    shared.dispose()
    expect(documents.$acceptDocumentClose).toHaveBeenCalledExactlyOnceWith(shared.model.uri)
  })

  it('skips frozen and cross-file snapshots, but tracks an in-place flip to live', async () => {
    const { documents } = setup()
    const shared = sharedModel()
    const input = diff(resource, false)
    const snapshot = store.add(fakeModel(diffModelUri(resource, 'modified').toString(), 'snapshot'))
    const frozen = mount(input, snapshot.model)
    const crossFile = diff(resource, true, URI.file('/ws/other.ts'))
    const crossFileSnapshot = store.add(
      fakeModel(diffModelUri(crossFile.modifiedUri, 'modified').toString(), 'snapshot'),
    )
    // openableResource still names the shared file, not the displayed snapshot.
    mount(crossFile, crossFileSnapshot.model, 2)
    await settle()
    expect(documents.$acceptDocumentOpen).not.toHaveBeenCalled()

    input.update('baseline', 'live buffer', true)
    DiffEditorRegistry.unregister(input, frozen)
    const live = mount(input, shared.model)
    await settle()
    expect(documents.$acceptDocumentOpen).toHaveBeenCalledTimes(1)

    input.update('baseline', 'snapshot', false)
    DiffEditorRegistry.unregister(input, live)
    mount(input, snapshot.model)
    await settle()
    expect(documents.$acceptDocumentOpen).toHaveBeenCalledTimes(1)
    expect(documents.$acceptDocumentClose).not.toHaveBeenCalled()
  })
})
