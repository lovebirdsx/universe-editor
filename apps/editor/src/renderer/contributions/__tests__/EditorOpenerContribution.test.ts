/*---------------------------------------------------------------------------------------------
 *  Tests for EditorOpenerContribution — opening definitions and document links
 *  at explicit destinations (side and auxiliary window) through Monaco's open
 *  handler, including same-file second views and failed target cleanup.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EditorInput,
  EditorRegistry,
  GroupDirection,
  ICommandService,
  IEditorResolverService,
  IFileService,
  IInstantiationService,
  IWindowsService,
  InstantiationService,
  ServiceCollection,
  URI,
  type IEditorGroup,
} from '@universe-editor/platform'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { HistoryService } from '../../services/history/HistoryService.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { gitGraphCommitTargetUri } from '../../services/gitGraph/commitHashReference.js'
import { EditorOpenerContribution } from '../EditorOpenerContribution.js'

const openHandlerState = vi.hoisted(() => ({
  handler: null as
    | null
    | ((input: unknown, source: unknown, sideBySide?: boolean) => Promise<unknown>),
}))

vi.mock('../../workbench/editor/monaco/MonacoLoader.js', () => ({
  MonacoLoader: {
    registerCodeEditorOpenHandler(handler: unknown) {
      openHandlerState.handler = handler as never
      return Promise.resolve({ dispose() {} })
    },
  },
}))

const SELECTION = {
  startLineNumber: 2,
  startColumn: 3,
  endLineNumber: 2,
  endColumn: 7,
}

const disposables: Array<{ dispose(): void }> = []
const inputs: EditorInput[] = []

beforeEach(() => {
  FileEditorRegistry._resetForTests()
  openHandlerState.handler = null
})

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.dispose()
  for (const input of inputs.splice(0)) input.dispose()
  FileEditorRegistry._resetForTests()
  vi.restoreAllMocks()
})

function makeFileService(): IFileService {
  return {
    _serviceBrand: undefined,
    async readFile() {
      return new Uint8Array()
    },
    async readFileHead() {
      return new Uint8Array()
    },
    async readFileText() {
      return ''
    },
    async writeFile() {},
    async exists() {
      return false
    },
    async stat(resource: URI) {
      return { resource, isFile: true, isDirectory: false, size: 0, mtime: 0 }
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
  } as never
}

function makeFakeEditor(uri: URI, node: object = {}) {
  const model = { uri, getVersionId: () => 1, isDisposed: () => false }
  return {
    getDomNode: () => node,
    getModel: () => model,
    getSelection: () => undefined,
    getPosition: () => undefined,
    setSelection: vi.fn(),
    revealRangeInCenterIfOutsideViewport: vi.fn(),
    focus: vi.fn(),
  }
}

class FakeAuxiliaryEditorWindowService {
  declare readonly _serviceBrand: undefined
  readonly calls: Array<{ editor: EditorInput; options: unknown }> = []
  failOpen = false
  onOpen: ((editor: EditorInput, group: IEditorGroup) => void) | undefined

  constructor(private readonly _groups: EditorGroupsService) {}

  async openEditorInNewWindow(editor: EditorInput, options?: { pinned?: boolean }) {
    this.calls.push({ editor, options })
    if (this.failOpen) return { ok: false, reason: 'error' } as const
    const group = this._groups.createAuxiliaryPart({ activate: false }).activeGroup
    group.openEditor(editor, { pinned: options?.pinned !== false })
    this.onOpen?.(editor, group)
    return { ok: true, window: { part: group.part }, editor, group } as const
  }
}

function setup() {
  const services = new ServiceCollection()
  const fileService = makeFileService()
  services.set(IFileService, fileService)
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst)
  const groups = new EditorGroupsService()
  disposables.push(groups)
  const uriIdentity = {
    isEqual: (a: URI, b: URI) => a.toString() === b.toString(),
  }
  const history = new HistoryService(uriIdentity as never)
  const aux = new FakeAuxiliaryEditorWindowService(groups)
  const createdInputs: FileEditorInput[] = []
  const resolver = {
    createEditorInput: vi.fn((uri: URI) => {
      const input = inst.createInstance(FileEditorInput, uri)
      createdInputs.push(input)
      return input
    }),
    openEditor: vi.fn(),
  }
  const windows = { openWindow: vi.fn() }
  const windowFocus = { focusGroup: vi.fn() }
  const commands = { executeCommand: vi.fn() }
  services.set(IEditorResolverService, resolver as never)
  services.set(IWindowsService, windows as never)
  services.set(IWindowFocusService, windowFocus as never)
  services.set(ICommandService, commands as never)
  const provider = EditorRegistry.registerEditorProvider({
    typeId: FileEditorInput.TYPE_ID,
    componentKey: 'file',
    deserialize: (data, accessor) => FileEditorInput.deserialize(data, accessor),
  })
  disposables.push(provider)
  const contribution = new EditorOpenerContribution(
    groups,
    inst,
    uriIdentity as never,
    fileService,
    windows as never,
    resolver as never,
    windowFocus as never,
    aux as never,
    history,
    commands as never,
  )
  disposables.push(contribution)
  const newInput = (uri: URI) => {
    const input = inst.createInstance(FileEditorInput, uri)
    inputs.push(input)
    return input
  }
  return { inst, groups, aux, resolver, windows, commands, contribution, newInput, createdInputs }
}

async function waitForFileInGroup(group: IEditorGroup): Promise<FileEditorInput> {
  for (let i = 0; i < 100; i++) {
    const found = group.editors.find(
      (editor): editor is FileEditorInput => editor instanceof FileEditorInput,
    )
    if (found) return found
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('timed out waiting for target file to open')
}

describe('EditorOpenerContribution', () => {
  it('leaves default same-file navigation to monaco', async () => {
    const { groups, newInput } = setup()
    const uri = URI.file('/ws/a.ts')
    const sourceInput = newInput(uri)
    groups.activeGroup.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, groups.activeGroup.id)

    const result = await openHandlerState.handler?.(
      { resource: uri, options: { selection: SELECTION } },
      sourceEditor,
    )

    expect(result).toBeNull()
    expect(groups.count).toBe(1)
  })

  it('opens an explicit side target as another view, splitting from the source group', async () => {
    const { groups, newInput, aux } = setup()
    const uri = URI.file('/ws/a.ts')
    const main = groups.activeGroup
    const sourceInput = newInput(uri)
    main.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, main.id)
    const right = groups.addGroup(main, GroupDirection.Right)
    groups.activateGroup(right)

    const handler = openHandlerState.handler
    if (!handler) throw new Error('open handler was not registered')
    const pending = handler(
      {
        resource: uri,
        options: { selection: SELECTION, openTarget: 'side' },
      },
      sourceEditor,
    )
    const clone = await waitForFileInGroup(right)
    expect(clone).not.toBe(sourceInput)
    expect(clone.id).toBe(sourceInput.id)
    const sideEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(clone, sideEditor as never, right.id)

    const result = await pending

    expect(result).toBe(sideEditor)
    expect(groups.count).toBe(2)
    expect(right.editors).toHaveLength(1)
    expect(main.activeEditor).toBe(sourceInput)
    expect(sideEditor.setSelection).toHaveBeenCalledWith(SELECTION)
    expect(sideEditor.revealRangeInCenterIfOutsideViewport).toHaveBeenCalledWith(SELECTION)
    expect(sideEditor.focus).toHaveBeenCalledTimes(1)
    expect(aux.calls).toHaveLength(0)
  })

  it('reuses the side clone on a second explicit side open of the same file', async () => {
    const { groups, newInput } = setup()
    const uri = URI.file('/ws/a.ts')
    const main = groups.activeGroup
    const sourceInput = newInput(uri)
    main.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, main.id)
    const right = groups.addGroup(main, GroupDirection.Right)
    groups.activateGroup(right)

    const handler = openHandlerState.handler
    if (!handler) throw new Error('open handler was not registered')
    const input = { resource: uri, options: { selection: SELECTION, openTarget: 'side' } }
    const first = handler(input, sourceEditor)
    const clone = await waitForFileInGroup(right)
    const sideEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(clone, sideEditor as never, right.id)
    expect(await first).toBe(sideEditor)

    const second = await handler(input, sourceEditor)

    expect(second).toBe(sideEditor)
    expect(groups.count).toBe(2)
    expect(right.editors).toEqual([clone])
    expect(sideEditor.focus).toHaveBeenCalledTimes(2)
  })

  it('opens a fresh cross-file target in an auxiliary window with the shared options', async () => {
    const { groups, aux, resolver, newInput } = setup()
    const sourceUri = URI.file('/ws/a.ts')
    const targetUri = URI.file('/ws/b.ts')
    const sourceInput = newInput(sourceUri)
    groups.activeGroup.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(sourceUri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, groups.activeGroup.id)
    aux.onOpen = (editor, group) => {
      FileEditorRegistry.register(editor, makeFakeEditor(targetUri) as never, group.id)
    }

    const result = (await openHandlerState.handler?.(
      {
        resource: targetUri,
        options: { selection: SELECTION, openTarget: 'newWindow' },
      },
      sourceEditor,
    )) as ReturnType<typeof makeFakeEditor>

    expect(resolver.createEditorInput).toHaveBeenCalledTimes(1)
    expect(aux.calls).toHaveLength(1)
    expect(aux.calls[0]!.options).toMatchObject({
      mode: 'open',
      pinned: true,
      preferOtherDisplayMaximized: true,
      reuseExisting: true,
    })
    expect(result).toBeDefined()
    expect(result.setSelection).toHaveBeenCalledWith(SELECTION)
    expect(result.focus).toHaveBeenCalledTimes(1)
    expect(groups.groups).toHaveLength(2)
  })

  it('disposes the fresh input without creating containers when a target open fails', async () => {
    const { groups, aux, createdInputs, newInput } = setup()
    const sourceUri = URI.file('/ws/a.ts')
    const imageUri = URI.file('/ws/pic.png')
    const sourceInput = newInput(sourceUri)
    groups.activeGroup.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(sourceUri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, groups.activeGroup.id)
    aux.failOpen = true

    const result = await openHandlerState.handler?.(
      {
        resource: imageUri,
        options: { selection: SELECTION, openTarget: 'newWindow' },
      },
      sourceEditor,
    )

    expect(result).toBeNull()
    expect(groups.count).toBe(1)
    expect(aux.calls).toHaveLength(1)
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]!.isDisposed).toBe(true)
  })

  it('routes synthetic Git Graph commit targets to _workbench.openGitGraph', async () => {
    const { groups, resolver, commands, newInput } = setup()
    const sourceUri = URI.file('/ws/a.ts')
    const sourceInput = newInput(sourceUri)
    groups.activeGroup.openEditor(sourceInput, { pinned: true })
    const sourceEditor = makeFakeEditor(sourceUri)
    FileEditorRegistry.register(sourceInput, sourceEditor as never, groups.activeGroup.id)
    const hash = 'f66a215921234567890abcdef1234567890abcde'

    const result = await openHandlerState.handler?.(
      { resource: gitGraphCommitTargetUri(hash), options: {} },
      sourceEditor,
    )

    expect(result).toBeNull()
    expect(commands.executeCommand).toHaveBeenCalledWith('_workbench.openGitGraph', { hash })
    expect(resolver.createEditorInput).not.toHaveBeenCalled()
    expect(groups.count).toBe(1)
  })
})
