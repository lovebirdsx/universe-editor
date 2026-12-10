/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ContextKeyService,
  DeferredPromise,
  EditorInput as ImportedEditorInput,
  Emitter,
  GroupDirection,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IEditorGroupsService,
  IEditorResolverService,
  IEditorService,
  IFileService,
  IFocusTrackerService,
  IHistoryService,
  ILayoutService,
  ILoggerService,
  IStorageService,
  IUriIdentityService,
  IWindowsService,
  InstantiationService,
  NullLogger,
  ServiceCollection,
  PartId,
  URI,
  UriIdentityService,
  derived,
  observableValue,
  type IConfigurationChangeEvent,
  type IConfigurationService as IConfigurationServiceType,
  type IEditorInput,
  type IFocusChangeEvent,
  type IFocusTrackerService as IFocusTrackerServiceType,
  type IHistoryEntry,
  type IHistoryStackEntry,
  type ILayoutService as ILayoutServiceType,
  type ICommandService as ICommandServiceType,
  type IEditorService as IEditorServiceType,
  type IFileService as IFileServiceType,
  type IStorageService as IStorageServiceType,
} from '@universe-editor/platform'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { HistoryService } from '../../services/history/HistoryService.js'
import { HistoryContribution } from '../HistoryContribution.js'
import { EditorOpenerContribution } from '../EditorOpenerContribution.js'
import { CancelledCodeEditorOpen } from '../../workbench/editor/monaco/monacoErrorRouting.js'
import { IAuxiliaryEditorWindowService } from '../../services/windows/auxiliaryEditorWindowService.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'

// The contribution registers its open handler through MonacoLoader; capture it
// here so tests can drive the real registration path without loading monaco.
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

interface FakeSelection {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

interface FakeMonacoEditor {
  position: { lineNumber: number; column: number }
  selection: FakeSelection | null
  uri: URI
  cursorEmitter: Emitter<void>
  disposeEmitter: Emitter<void>
  onDidChangeCursorPosition(cb: () => void): { dispose(): void }
  onDidDispose(cb: () => void): { dispose(): void }
  getPosition(): { lineNumber: number; column: number } | null
  getSelection(): FakeSelection | null
  getModel(): { uri: URI; getVersionId(): number; isDisposed(): boolean } | null
  triggerCursor(): void
  triggerDispose(): void
}

function makeFakeEditor(uri: URI): FakeMonacoEditor {
  const cursorEmitter = new Emitter<void>()
  const disposeEmitter = new Emitter<void>()
  const m: FakeMonacoEditor = {
    position: { lineNumber: 1, column: 1 },
    selection: null,
    uri,
    cursorEmitter,
    disposeEmitter,
    onDidChangeCursorPosition: (cb) => cursorEmitter.event(cb),
    onDidDispose: (cb) => disposeEmitter.event(cb),
    getPosition() {
      return m.position
    },
    getSelection() {
      return m.selection
    },
    getModel() {
      return { uri: m.uri, getVersionId: () => 1, isDisposed: () => false }
    },
    triggerCursor() {
      cursorEmitter.fire()
    },
    triggerDispose() {
      disposeEmitter.fire()
    },
  }
  return m
}

class FakeSessionInput extends ImportedEditorInput {
  static readonly TYPE_ID = 'acp.session'
  override get typeId() {
    return FakeSessionInput.TYPE_ID
  }
  override get resource() {
    return URI.from({ scheme: 'universe', path: '/acp/session/s1' })
  }
  override getName() {
    return 'Session'
  }
  override serialize() {
    return JSON.stringify({ sessionId: 's1' })
  }
}

function makeFileService(): IFileServiceType {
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
    async stat() {
      throw new Error('not used')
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
  }
}

function makeFakeEditorService(): {
  service: IEditorServiceType
  setActive: (input: IEditorInput | undefined) => void
} {
  const openEditors = observableValue<readonly IEditorInput[]>('openEditors', [])
  const activeEditor = observableValue<IEditorInput | undefined>('activeEditor', undefined)
  const activeEditorId = derived((reader) => activeEditor.read(reader)?.id)
  const service: IEditorServiceType = {
    _serviceBrand: undefined,
    openEditor: (input) => input,
    closeEditor: () => {},
    closeAllEditors: () => {},
    openEditors,
    activeEditorId,
    activeEditor,
  }
  return {
    service,
    setActive: (input) => activeEditor.set(input, undefined),
  }
}

function makeFakeStorageService(): {
  service: IStorageServiceType
  swapWorkspaceScope: () => void
} {
  const scope = new Emitter<void>()
  const service: IStorageServiceType = {
    _serviceBrand: undefined,
    async get() {
      return undefined
    },
    async set() {},
    async remove() {},
    onDidChangeWorkspaceScope: scope.event,
  }
  return { service, swapWorkspaceScope: () => scope.fire() }
}

function makeFakeCommandService(): ICommandServiceType {
  return {
    _serviceBrand: undefined,
    executeCommand: vi.fn(async () => undefined),
  }
}

interface FakeElement {
  readonly parentElement: FakeElement | null
  getAttribute(name: string): string | null
}

function el(attrs: Record<string, string>, parent: FakeElement | null = null): FakeElement {
  return { parentElement: parent, getAttribute: (name) => attrs[name] ?? null }
}

const EXPLORER = 'workbench.view.explorer.tree'
const SEARCH = 'workbench.view.search.results'
const TERMINAL = 'workbench.view.terminal'

const editorArea = el({ 'data-testid': 'part-editorArea' })
const sideBar = el({ 'data-testid': 'part-sidebar' })
const panel = el({ 'data-testid': 'part-panel' })
const statusBar = el({ 'data-testid': 'part-statusbar' })
const focusTargets = {
  editor: el({ class: 'monaco' }, editorArea),
  explorer: el({ role: 'treeitem' }, el({ 'data-view-id': EXPLORER }, sideBar)),
  search: el({ role: 'treeitem' }, el({ 'data-view-id': SEARCH }, sideBar)),
  terminal: el({ 'data-view-id': TERMINAL }, panel),
  statusBar: el({ role: 'button' }, statusBar),
}

function makeFakeFocusTracker() {
  const emitter = new Emitter<IFocusChangeEvent>()
  const service = {
    _serviceBrand: undefined,
    current: null as FakeElement | null,
    onDidFocusChange: emitter.event,
    trackElement: () => ({ dispose() {} }),
  }
  return {
    service: service as unknown as IFocusTrackerServiceType,
    // The tracker's settled report; the DOM may already be ahead of it.
    focus(element: FakeElement | null) {
      const previous = service.current
      service.current = element
      emitter.fire({ current: element, previous } as unknown as IFocusChangeEvent)
    },
    setCurrent(element: FakeElement | null) {
      service.current = element
    },
  }
}

function makeFakeConfiguration(vimEnabled: boolean) {
  const emitter = new Emitter<IConfigurationChangeEvent>()
  const values = new Map<string, unknown>([['vim.enabled', vimEnabled]])
  const service = {
    _serviceBrand: undefined,
    get: (key: string) => values.get(key),
    onDidChangeConfiguration: emitter.event,
  }
  return {
    service: service as unknown as IConfigurationServiceType,
    setVimEnabled(enabled: boolean) {
      values.set('vim.enabled', enabled)
      emitter.fire({
        keys: ['vim.enabled'],
        affectsConfiguration: (key) => key === 'vim.enabled',
      })
    },
  }
}

function makeFakeLayout(hidden: ReadonlySet<PartId>): ILayoutServiceType {
  return { getVisible: (partId: PartId) => !hidden.has(partId) } as unknown as ILayoutServiceType
}

function editorsOf(list: readonly IHistoryStackEntry[]): IHistoryEntry[] {
  return list.filter((e): e is IHistoryEntry => e.kind !== 'view')
}

function asEditor(e: IHistoryStackEntry | undefined): IHistoryEntry | undefined {
  return e?.kind === 'view' ? undefined : e
}

/** The stack as `path@line` / `view:<id>` labels, oldest first. */
function labels(list: readonly IHistoryStackEntry[]): string[] {
  return list.map((e) =>
    e.kind === 'view'
      ? `view:${e.viewId}`
      : `${e.resource.path}${e.selection ? `@${e.selection.startLine}` : ''}`,
  )
}

const activeContributions: { dispose(): void }[] = []

interface SetupOptions {
  readonly vimEnabled?: boolean
  readonly hiddenParts?: readonly PartId[]
  readonly initialFocus?: FakeElement
}

function setup(options: SetupOptions = {}) {
  FileEditorRegistry._resetForTests()
  const services = new ServiceCollection()
  services.set(IFileService, makeFileService())
  services.set(ILoggerService, { createLogger: () => new NullLogger() } as never)
  const contextKeyService = new ContextKeyService()
  services.set(IContextKeyService, contextKeyService)
  const uriIdentity = new UriIdentityService('linux')
  services.set(IUriIdentityService, uriIdentity)
  const groups = new EditorGroupsService()
  services.set(IEditorGroupsService, groups)
  const historyService = new HistoryService(uriIdentity)
  services.set(IHistoryService, historyService)
  const editor = makeFakeEditorService()
  services.set(IEditorService, editor.service)
  const storage = makeFakeStorageService()
  services.set(IStorageService, storage.service)
  services.set(ICommandService, makeFakeCommandService())
  const focus = makeFakeFocusTracker()
  if (options.initialFocus) focus.setCurrent(options.initialFocus)
  services.set(IFocusTrackerService, focus.service)
  const configuration = makeFakeConfiguration(options.vimEnabled ?? false)
  services.set(IConfigurationService, configuration.service)
  services.set(ILayoutService, makeFakeLayout(new Set(options.hiddenParts ?? [])))
  const inst = new InstantiationService(services)
  const contrib = inst.createInstance(HistoryContribution)
  activeContributions.push(contrib)
  return {
    services,
    groups,
    historyService,
    contextKeyService,
    inst,
    contrib,
    focus,
    setVimEnabled: configuration.setVimEnabled,
    setActiveEditor: editor.setActive,
    swapWorkspaceScope: storage.swapWorkspaceScope,
  }
}

describe('HistoryContribution', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    FileEditorRegistry._resetForTests()
  })
  afterEach(() => {
    for (const contrib of activeContributions.splice(0)) contrib.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    FileEditorRegistry._resetForTests()
    DiffEditorRegistry._resetForTests()
  })

  it('seeds canGoBack / canGoForward context keys to false', () => {
    const { contextKeyService } = setup()
    expect(contextKeyService.get('canGoBack')).toBe(false)
    expect(contextKeyService.get('canGoForward')).toBe(false)
  })

  it('updates context keys when history changes', () => {
    const { historyService, contextKeyService } = setup()
    historyService.record({ resource: URI.file('/a.ts') })
    historyService.record({ resource: URI.file('/b.ts') })
    expect(contextKeyService.get('canGoBack')).toBe(true)
    historyService.goBack()
    expect(contextKeyService.get('canGoForward')).toBe(true)
  })

  it('records on active editor change so GoBack works after open-a then open-b without cursor movement', () => {
    const { historyService, inst, setActiveEditor } = setup()
    const inputA = inst.createInstance(FileEditorInput, URI.file('/a.ts'))
    const inputB = inst.createInstance(FileEditorInput, URI.file('/b.ts'))
    setActiveEditor(inputA)
    setActiveEditor(inputB)
    expect(historyService.canGoBack()).toBe(true)
    const stack = editorsOf(historyService.getBackStack())
    expect(stack.map((e) => e.resource.fsPath)).toEqual([
      URI.file('/a.ts').fsPath,
      URI.file('/b.ts').fsPath,
    ])
  })

  it.each([
    'revealed',
    'never mounted',
    'switched groups',
    'source reopened',
    'source edited',
    'caret moved',
  ] as const)(
    'records a Diff side-open only after its file selection lands (%s)',
    async (outcome) => {
      const { services, groups, historyService, inst, setActiveEditor } = setup()
      const left = groups.activeGroup
      const right = groups.addGroup(left, GroupDirection.Right)
      const uri = URI.file('/source.ts')
      const diff = inst.createInstance(
        DiffEditorInput,
        uri,
        'before',
        'after',
        undefined,
        uri,
        true,
      )
      const previous = inst.createInstance(FileEditorInput, URI.file('/previous-right.ts'))
      const target = inst.createInstance(FileEditorInput, URI.file('/definition.ts'))
      if (outcome === 'revealed') right.openEditor(previous)
      left.openEditor(diff)
      groups.activateGroup(left)
      setActiveEditor(diff)
      activeContributions.push(
        groups.onDidActiveGroupChange((group) => setActiveEditor(group.activeEditor)),
      )
      activeContributions.push(
        right.onDidActiveEditorChange(() => {
          if (groups.activeGroup === right) setActiveEditor(right.activeEditor)
        }),
      )

      const source = makeFakeEditor(uri)
      source.position = { lineNumber: 7, column: 3 }
      const sourceModel = source.getModel()
      vi.spyOn(source, 'getModel').mockReturnValue(sourceModel)
      vi.spyOn(diff, 'peekModifiedModel').mockReturnValue(sourceModel as never)
      DiffEditorRegistry.register(diff, { getModifiedEditor: () => source } as never, left.id)
      historyService.record({ resource: URI.file('/forward.ts') })
      historyService.goBack()
      const before = historyService.getBackStack().slice()
      const forward = historyService.getForwardStack().slice()
      services.set(IEditorResolverService, { createEditorInput: () => target } as never)
      services.set(IWindowFocusService, { focusGroup: vi.fn() } as never)
      services.set(IAuxiliaryEditorWindowService, {} as never)
      services.set(IWindowsService, {} as never)
      const stat = new DeferredPromise<void>()
      services.set(IFileService, {
        ...makeFileService(),
        async stat(resource) {
          await stat.p
          return { resource, isFile: true, isDirectory: false, size: 10, mtime: 1 }
        },
      })
      activeContributions.push(inst.createInstance(EditorOpenerContribution))

      const sameFile = outcome === 'caret moved'
      const location = { lineNumber: 4, column: 2 }
      const open = openHandlerState.handler!(
        { resource: sameFile ? uri : target.resource, options: { selection: location } },
        source,
        true,
      ).catch((error: unknown) => {
        if (error instanceof CancelledCodeEditorOpen) return error
        throw error
      })
      if (outcome === 'source reopened') {
        const reopened = inst.createInstance(
          DiffEditorInput,
          uri,
          'before',
          'after',
          undefined,
          uri,
          true,
        )
        expect(reopened.id).toBe(diff.id)
        left.closeEditor(diff)
        left.openEditor(reopened)
      }
      if (outcome === 'source edited') vi.spyOn(sourceModel!, 'getVersionId').mockReturnValue(2)
      if (outcome === 'caret moved') source.position = { lineNumber: 2, column: 3 }
      stat.complete()
      if (sameFile) {
        expect(await open).toBeInstanceOf(CancelledCodeEditorOpen)
        expect(source.position).toEqual({ lineNumber: 2, column: 3 })
        expect(historyService.getForwardStack()).toEqual(forward)
        return
      }
      if (outcome === 'source reopened' || outcome === 'source edited') {
        expect(await open).toBeInstanceOf(CancelledCodeEditorOpen)
        expect(right.activeEditor).toBeUndefined()
        expect(historyService.getForwardStack()).toEqual(forward)
        return
      }
      await vi.advanceTimersByTimeAsync(1)
      expect(groups.activeGroup).toBe(right)
      expect(right.activeEditor).toBe(target)
      expect(historyService.getBackStack()).toEqual(before)
      expect(historyService.getForwardStack()).toEqual(forward)
      if (outcome === 'never mounted') {
        await vi.advanceTimersByTimeAsync(30_000)
        expect(await open).toBeInstanceOf(CancelledCodeEditorOpen)
        right.closeEditor(target)
        groups.activateGroup(left)
        expect(historyService.getBackStack()).toEqual(before)
        expect(historyService.getForwardStack()).toEqual(forward)
        return
      }

      if (outcome === 'switched groups') {
        const other = inst.createInstance(FileEditorInput, URI.file('/chosen-by-user.ts'))
        left.openEditor(other)
        groups.activateGroup(left)
        expect(await open).toBeInstanceOf(CancelledCodeEditorOpen)
      }
      const mounted = makeFakeEditor(target.resource)
      const model = mounted.getModel()
      vi.spyOn(mounted, 'getModel').mockReturnValue(model)
      vi.spyOn(target, 'peekModel').mockReturnValue(model as never)
      const editor = Object.assign(mounted, {
        focus: vi.fn(),
        revealPositionInCenterIfOutsideViewport: vi.fn(),
        setPosition: vi.fn((pos: { lineNumber: number; column: number }) => {
          mounted.position = pos
        }),
      })
      FileEditorRegistry.register(target, editor as never, right.id)
      if (outcome === 'switched groups') {
        expect(editor.setPosition).not.toHaveBeenCalled()
        expect(editor.focus).not.toHaveBeenCalled()
        expect(labels(historyService.getBackStack())).toEqual([
          diff.resource.path,
          '/chosen-by-user.ts',
        ])
        return
      }
      expect(await open).toBe(editor)
      expect(labels(historyService.getBackStack())).toEqual([
        `${diff.resource.path}@7`,
        '/definition.ts@4',
      ])
      expect(historyService.goBack()).toMatchObject({
        editorId: diff.id,
        groupId: left.id,
        selection: { startColumn: 3 },
      })
      expect(historyService.goForward()).toMatchObject({
        editorId: target.id,
        groupId: right.id,
        selection: { startColumn: 2 },
      })
    },
  )

  it('clears history when the workspace scope swaps', () => {
    const { historyService, setActiveEditor, swapWorkspaceScope, inst } = setup()
    const inputA = inst.createInstance(FileEditorInput, URI.file('/a.ts'))
    const inputB = inst.createInstance(FileEditorInput, URI.file('/b.ts'))
    setActiveEditor(inputA)
    setActiveEditor(inputB)
    expect(historyService.canGoBack()).toBe(true)

    swapWorkspaceScope()
    expect(editorsOf(historyService.getBackStack()).length).toBe(0)
    expect(historyService.canGoBack()).toBe(false)
  })

  it('records a same-named file freshly after a workspace swap (dedup closure reset)', () => {
    const { historyService, setActiveEditor, swapWorkspaceScope, inst } = setup()
    const before = inst.createInstance(FileEditorInput, URI.file('/a.ts'))
    setActiveEditor(before)
    swapWorkspaceScope()
    expect(editorsOf(historyService.getBackStack()).length).toBe(0)
    // Same URI string, new workspace — must be recorded, not deduped away.
    const after = inst.createInstance(FileEditorInput, URI.file('/a.ts'))
    setActiveEditor(after)
    expect(editorsOf(historyService.getBackStack()).length).toBe(1)
  })

  it('records non-file editor inputs with typeId + serialized so GoBack can rebuild them', () => {
    const { historyService, setActiveEditor } = setup()

    class FakeSettingsInput extends ImportedEditorInput {
      static readonly TYPE_ID = 'settings'
      override get typeId() {
        return FakeSettingsInput.TYPE_ID
      }
      override get resource() {
        return URI.from({ scheme: 'universe', path: '/settings' })
      }
      override getName() {
        return 'Settings'
      }
      override serialize() {
        return JSON.stringify({ target: 1 })
      }
    }

    setActiveEditor(new FakeSettingsInput())

    const stack = editorsOf(historyService.getBackStack())
    expect(stack).toHaveLength(1)
    expect(stack[0]?.typeId).toBe(FakeSettingsInput.TYPE_ID)
    expect(stack[0]?.serialized).toBe(JSON.stringify({ target: 1 }))
  })

  it('records a cursor change after the debounce window', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(1)
    expect(editorsOf(historyService.getBackStack())[0]?.selection?.startLine).toBe(5)
  })

  it('ignores cursor changes with line delta <= 10 on the same file', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    editor.position = { lineNumber: 8, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(1)
  })

  it('records when the line delta crosses the threshold', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    editor.position = { lineNumber: 50, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(2)
  })

  it('GoBack returns to the jump origin B after a small A→B move then a definition jump (same file)', () => {
    // Repro: caret at symbol A (line 5), small move to symbol B (line 8, delta
    // 3 <= threshold), then "go to definition" jumps to line 50 (same file).
    // GoBack must land on B (line 8) — the spot the jump began — not on A.
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )

    // Caret at A.
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    // Small move to B (delta 3, below the significance threshold).
    editor.position = { lineNumber: 8, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    // Go to definition jumps far away (same file).
    editor.position = { lineNumber: 50, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    const target = historyService.goBack()
    expect(asEditor(target)?.selection?.startLine).toBe(8)
  })

  it('records on file change regardless of line delta', () => {
    const { historyService, inst } = setup()
    const uriA = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uriA)
    const editorA = makeFakeEditor(uriA)
    FileEditorRegistry.register(
      inputA,
      editorA as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editorA.position = { lineNumber: 5, column: 1 }
    editorA.triggerCursor()
    vi.advanceTimersByTime(300)

    // Switching tabs in production mounts a fresh Monaco instance for B —
    // not the same instance with a swapped model.
    const uriB = URI.file('/b.ts')
    const inputB = inst.createInstance(FileEditorInput, uriB)
    const editorB = makeFakeEditor(uriB)
    FileEditorRegistry.register(
      inputB,
      editorB as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editorB.position = { lineNumber: 5, column: 1 }
    editorB.triggerCursor()
    vi.advanceTimersByTime(300)

    expect(editorsOf(historyService.getBackStack()).length).toBe(2)
    expect(editorsOf(historyService.getBackStack())[1]?.resource.fsPath).toBe(
      URI.file('/b.ts').fsPath,
    )
  })

  it('captures the leaving editor’s final cursor on a sub-threshold move when switching away', () => {
    // Repro: cursor 1→2 in A (delta below threshold), switch to B before the
    // 250ms debounce fires. GoBack must return to A@2, so A's stack entry has
    // to carry the final caret — not the selection-less placeholder recorded on
    // entry.
    const { historyService, inst, setActiveEditor } = setup()
    const uriA = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uriA)
    const editorA = makeFakeEditor(uriA)
    setActiveEditor(inputA)
    FileEditorRegistry.register(
      inputA,
      editorA as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editorA.position = { lineNumber: 2, column: 3 }
    editorA.triggerCursor()

    // Switch to B before the debounce window elapses.
    const inputB = inst.createInstance(FileEditorInput, URI.file('/b.ts'))
    setActiveEditor(inputB)

    const aEntry = editorsOf(historyService.getBackStack()).find(
      (e) => e.resource.fsPath === uriA.fsPath,
    )
    expect(aEntry?.selection?.startLine).toBe(2)
    expect(aEntry?.selection?.startColumn).toBe(3)
  })

  it('cancels the leaving editor’s pending flush so a late fire cannot corrupt the stack', () => {
    // Without cancellation the debounced flush for A lands AFTER B was recorded
    // and pushes a third, out-of-order [A, B, A] entry.
    const { historyService, inst, setActiveEditor } = setup()
    const uriA = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uriA)
    const editorA = makeFakeEditor(uriA)
    setActiveEditor(inputA)
    FileEditorRegistry.register(
      inputA,
      editorA as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editorA.position = { lineNumber: 2, column: 1 }
    editorA.triggerCursor()

    const inputB = inst.createInstance(FileEditorInput, URI.file('/b.ts'))
    setActiveEditor(inputB)

    // Any pending A timer must have been cancelled / folded in on the switch.
    vi.advanceTimersByTime(300)

    expect(editorsOf(historyService.getBackStack()).map((e) => e.resource.fsPath)).toEqual([
      uriA.fsPath,
      URI.file('/b.ts').fsPath,
    ])
  })

  it('stamps a cursor flush with the mount group of an auxiliary part', () => {
    const { groups, historyService, inst } = setup()
    const auxGroup = groups.createAuxiliaryPart({ activate: true }).activeGroup
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    auxGroup.openEditor(input, { pinned: true, activate: true })
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
      auxGroup.id,
    )
    editor.position = { lineNumber: 20, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    const top = editorsOf(historyService.getBackStack()).at(-1)
    expect(top?.selection?.startLine).toBe(20)
    expect(top?.groupId).toBe(auxGroup.id)
  })

  it('captures a leaving editor’s caret with its mount group', () => {
    const { groups, historyService, inst, setActiveEditor } = setup()
    const uriA = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uriA)
    const mainGroup = groups.activeGroup
    mainGroup.openEditor(inputA, { activate: true })
    setActiveEditor(inputA)
    const editorA = makeFakeEditor(uriA)
    FileEditorRegistry.register(
      inputA,
      editorA as unknown as Parameters<typeof FileEditorRegistry.register>[1],
      mainGroup.id,
    )
    editorA.position = { lineNumber: 2, column: 3 }
    editorA.triggerCursor()

    setActiveEditor(inst.createInstance(FileEditorInput, URI.file('/b.ts')))

    const aEntry = editorsOf(historyService.getBackStack()).find(
      (e) => e.resource.fsPath === uriA.fsPath,
    )
    expect(aEntry?.selection?.startLine).toBe(2)
    expect(aEntry?.groupId).toBe(mainGroup.id)
  })

  it('does not record when focus moves to a same-URI copy in another window', () => {
    const { groups, historyService, inst, setActiveEditor } = setup()
    const uri = URI.file('/a.ts')
    const mainInput = inst.createInstance(FileEditorInput, uri)
    const mainGroup = groups.activeGroup
    mainGroup.openEditor(mainInput, { activate: true })
    setActiveEditor(mainInput)
    const mainEditor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      mainInput,
      mainEditor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
      mainGroup.id,
    )
    const before = historyService.getBackStack().slice()

    // A copy in an auxiliary window is a different input instance for the same
    // URI. Its pending debounce must not leak a stop for the old window.
    mainEditor.position = { lineNumber: 30, column: 1 }
    mainEditor.triggerCursor()
    const auxGroup = groups.createAuxiliaryPart({ activate: true }).activeGroup
    const auxInput = inst.createInstance(FileEditorInput, uri)
    auxGroup.openEditor(auxInput, { activate: true })
    setActiveEditor(auxInput)

    vi.advanceTimersByTime(300)
    expect(historyService.getBackStack()).toEqual(before)
  })

  it('detaches when the Monaco editor disposes', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.triggerDispose()
    editor.position = { lineNumber: 99, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(0)
  })

  it('rebinds the resource when a preview slot reuses the same Monaco instance for a new file', () => {
    const { historyService, inst } = setup()
    const uriA = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uriA)
    const editor = makeFakeEditor(uriA)
    FileEditorRegistry.register(
      inputA,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 30, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).map((e) => e.resource.fsPath)).toEqual([
      uriA.fsPath,
    ])

    // Preview-replace reuses the SAME Monaco instance, re-registering it under b.
    const uriB = URI.file('/b.ts')
    const inputB = inst.createInstance(FileEditorInput, uriB)
    FileEditorRegistry.register(
      inputB,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    // The cursor move now belongs to b — it must not be recorded against stale a.
    const stack = editorsOf(historyService.getBackStack())
    expect(stack[stack.length - 1]?.resource.fsPath).toBe(uriB.fsPath)
    expect(stack.some((e, i) => i > 0 && e.resource.fsPath === uriA.fsPath)).toBe(false)
  })

  it('does not double-attach when the same editor re-registers', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 50, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(1)
  })

  it('records jump origin and target when an open handler lands a selection (same file)', async () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 11, column: 5 }
    editor.selection = { startLineNumber: 11, startColumn: 5, endLineNumber: 11, endColumn: 5 }

    const handler = openHandlerState.handler
    expect(handler).not.toBeNull()
    await handler?.(
      {
        resource: { toString: () => uri.toString() },
        options: {
          selection: { startLineNumber: 25, startColumn: 10, endLineNumber: 25, endColumn: 10 },
        },
      },
      editor,
    )

    const stack = editorsOf(historyService.getBackStack())
    expect(stack.length).toBe(2)
    expect(stack[0]?.selection?.startLine).toBe(11)
    expect(stack[0]?.selection?.startColumn).toBe(5)
    expect(stack[1]?.selection?.startLine).toBe(25)
    expect(stack[1]?.selection?.startColumn).toBe(10)
    // The origin sits below the target: goBack lands back on the jump origin.
    expect(asEditor(historyService.goBack())?.selection?.startLine).toBe(11)
  })

  it('a short same-file jump (delta 3) still produces origin and target entries', async () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 20, column: 1 }

    const handler = openHandlerState.handler
    expect(handler).not.toBeNull()
    await handler?.(
      {
        resource: { toString: () => uri.toString() },
        options: {
          selection: { startLineNumber: 23, startColumn: 1, endLineNumber: 23, endColumn: 1 },
        },
      },
      editor,
    )

    const stack = editorsOf(historyService.getBackStack())
    expect(stack.length).toBe(2)
    expect(stack[0]?.selection?.startLine).toBe(20)
    expect(stack[1]?.selection?.startLine).toBe(23)
  })

  it.each([
    ['modified', true, true, true],
    ['original', true, true, false],
    ['modified', false, true, false],
    ['modified', true, false, false],
    ['embedded', true, true, false],
  ] as const)(
    'records only the registered live modified side (%s, live=%s, same model URI=%s)',
    async (side, live, sameUri, recorded) => {
      const { historyService, inst, setActiveEditor } = setup()
      const uri = URI.file('/a.ts')
      const diff = inst.createInstance(
        DiffEditorInput,
        uri,
        'before',
        'after',
        undefined,
        uri,
        live,
      )
      const modified = makeFakeEditor(uri)
      const original = makeFakeEditor(uri.with({ scheme: 'diff-original' }))
      const embedded = makeFakeEditor(uri)
      const model = modified.getModel()
      vi.spyOn(modified, 'getModel').mockReturnValue(model)
      vi.spyOn(diff, 'peekModifiedModel').mockReturnValue(live ? (model as never) : undefined)
      DiffEditorRegistry.register(
        diff,
        { getModifiedEditor: () => modified } as unknown as Parameters<
          typeof DiffEditorRegistry.register
        >[1],
        7,
      )
      setActiveEditor(diff)

      const source = { original, modified, embedded }[side]
      source.position = { lineNumber: 7, column: 24 }
      const target = sameUri ? source.uri : URI.file('/b.ts')
      expect(
        await openHandlerState.handler?.(
          { resource: target, options: { selection: { lineNumber: 3, column: 17 } } },
          source,
        ),
      ).toBeNull()
      const stack = editorsOf(historyService.getBackStack())
      if (recorded) {
        expect(stack).toMatchObject([
          {
            resource: diff.resource,
            typeId: diff.typeId,
            editorId: diff.id,
            groupId: 7,
            selection: { startLine: 7, startColumn: 24 },
          },
          {
            resource: diff.resource,
            typeId: diff.typeId,
            editorId: diff.id,
            groupId: 7,
            selection: { startLine: 3, startColumn: 17 },
          },
        ])
        expect(stack[0]?.serialized).toBe(stack[1]?.serialized)
      } else {
        expect(stack).toHaveLength(1)
        expect(stack[0]?.selection).toBeUndefined()
      }
      diff.dispose()
    },
  )

  it('flushes the active editor pending move synchronously when goBack fires onWillNavigate', () => {
    const { historyService, inst, setActiveEditor } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    setActiveEditor(input)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300) // first flush records 5

    // A significant move whose debounce has not fired yet.
    editor.position = { lineNumber: 50, column: 1 }
    editor.triggerCursor()

    // goBack fires onWillNavigate -> the pending 50 is flushed synchronously and
    // becomes the "current" entry; the pop then lands on 5, not on a stale top.
    const target = historyService.goBack()
    expect(asEditor(target)?.selection?.startLine).toBe(5)
    expect(editorsOf(historyService.getBackStack())[0]?.selection?.startLine).toBe(5)
    expect(editorsOf(historyService.getForwardStack())[0]?.selection?.startLine).toBe(50)

    // The pending timer was cancelled by the flush: nothing fires later.
    const backLength = editorsOf(historyService.getBackStack()).length
    const forwardLength = editorsOf(historyService.getForwardStack()).length
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(backLength)
    expect(editorsOf(historyService.getForwardStack()).length).toBe(forwardLength)
  })

  it('goForward does not fabricate a stop for a freshly remounted file', () => {
    const { historyService, inst, setActiveEditor } = setup()
    const uri = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uri)
    setActiveEditor(inputA)
    const firstMount = makeFakeEditor(uri)
    FileEditorRegistry.register(
      inputA,
      firstMount as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    firstMount.position = { lineNumber: 5, column: 1 }
    firstMount.triggerCursor()
    vi.advanceTimersByTime(300) // A@5 recorded

    // Opening the session unmounts the FileEditor and detaches its listener.
    setActiveEditor(new FakeSessionInput())
    firstMount.triggerDispose()
    expect(labels(editorsOf(historyService.getBackStack()))).toEqual(['/a.ts@5', '/acp/session/s1'])

    // GoBack lands on A inside the suppression window. The reveal restores the
    // same position the view state already holds, so no cursor event fires.
    expect(asEditor(historyService.goBack())?.resource.path).toBe('/a.ts')
    setActiveEditor(inputA)
    vi.advanceTimersByTime(2000) // suppression window has expired

    // The remounted editor registers a brand-new cursor listener that never
    // observed this file (lastResource === undefined) and has no timer.
    const secondMount = makeFakeEditor(uri)
    secondMount.position = { lineNumber: 1, column: 1 }
    FileEditorRegistry.register(
      inputA,
      secondMount as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )

    expect(asEditor(historyService.goForward())?.typeId).toBe('acp.session')
    // An unconditional flush used to record /a.ts@1 right before goForward
    // read the stack: forward was cleared and a phantom stop stayed in back.
    expect(labels(editorsOf(historyService.getBackStack()))).toEqual(['/a.ts@5', '/acp/session/s1'])
  })

  it('goForward still lands a pending significant move before navigating', () => {
    const { historyService, inst, setActiveEditor } = setup()
    const uri = URI.file('/a.ts')
    const inputA = inst.createInstance(FileEditorInput, uri)
    setActiveEditor(inputA)
    const firstMount = makeFakeEditor(uri)
    FileEditorRegistry.register(
      inputA,
      firstMount as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    firstMount.position = { lineNumber: 5, column: 1 }
    firstMount.triggerCursor()
    vi.advanceTimersByTime(300)

    setActiveEditor(new FakeSessionInput())
    firstMount.triggerDispose()
    historyService.goBack()
    setActiveEditor(inputA)
    vi.advanceTimersByTime(2000)

    const secondMount = makeFakeEditor(uri)
    secondMount.position = { lineNumber: 50, column: 1 }
    FileEditorRegistry.register(
      inputA,
      secondMount as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    // The debounce has not fired yet: the flush must still capture it as the
    // current position, while the forward target stays reachable.
    secondMount.triggerCursor()

    expect(asEditor(historyService.goForward())?.typeId).toBe('acp.session')
    expect(labels(editorsOf(historyService.getBackStack()))).toEqual([
      '/a.ts@5',
      '/a.ts@50',
      '/acp/session/s1',
    ])
  })

  it('records the full selection range on flush and on leaving an editor', () => {
    const { historyService, inst, setActiveEditor } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    setActiveEditor(input)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.selection = { startLineNumber: 10, startColumn: 3, endLineNumber: 12, endColumn: 7 }
    editor.position = { lineNumber: 12, column: 7 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    expect(editorsOf(historyService.getBackStack())[0]?.selection).toEqual({
      startLine: 10,
      startColumn: 3,
      endLine: 12,
      endColumn: 7,
    })

    // Switching away folds the leaving editor's full selection into its entry.
    const inputB = inst.createInstance(FileEditorInput, URI.file('/b.ts'))
    setActiveEditor(inputB)
    const aEntry = editorsOf(historyService.getBackStack()).find(
      (e) => e.resource.fsPath === uri.fsPath,
    )
    expect(aEntry?.selection).toEqual({ startLine: 10, startColumn: 3, endLine: 12, endColumn: 7 })
  })

  it('measures significance at the caret, so an upward drag selection still records', () => {
    const { historyService, inst } = setup()
    const uri = URI.file('/a.ts')
    const input = inst.createInstance(FileEditorInput, uri)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: 30, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    expect(editorsOf(historyService.getBackStack()).length).toBe(1)

    // Drag-select upward from line 30 to line 5: the selection range is 5..30
    // (directionless) while the caret — the active end — moved to line 5.
    // Significance must follow the caret; anchoring on endLine would read this
    // 25-line move as a zero-length one and swallow it.
    editor.selection = { startLineNumber: 5, startColumn: 1, endLineNumber: 30, endColumn: 1 }
    editor.position = { lineNumber: 5, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)

    const stack = editorsOf(historyService.getBackStack())
    expect(stack.length).toBe(2)
    expect(stack[1]?.selection).toEqual({ startLine: 5, startColumn: 1, endLine: 30, endColumn: 1 })
  })
})

describe('HistoryContribution view entries (Vim)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    FileEditorRegistry._resetForTests()
  })
  afterEach(() => {
    for (const contrib of activeContributions.splice(0)) contrib.dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    FileEditorRegistry._resetForTests()
  })

  /** Open `path` as the active editor with its caret settled on `line`. */
  function openEditor(ctx: ReturnType<typeof setup>, path: string, line: number) {
    const uri = URI.file(path)
    const input = ctx.inst.createInstance(FileEditorInput, uri)
    ctx.setActiveEditor(input)
    const editor = makeFakeEditor(uri)
    FileEditorRegistry.register(
      input,
      editor as unknown as Parameters<typeof FileEditorRegistry.register>[1],
    )
    editor.position = { lineNumber: line, column: 1 }
    editor.triggerCursor()
    vi.advanceTimersByTime(300)
    return editor
  }

  const back = (ctx: ReturnType<typeof setup>) => labels(ctx.historyService.getBackStack())
  const forward = (ctx: ReturnType<typeof setup>) => labels(ctx.historyService.getForwardStack())

  it('editor → view lands the pending caret first, then records the view on top', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    const a = openEditor(ctx, '/a.ts', 50)
    a.position = { lineNumber: 80, column: 1 }
    a.triggerCursor()
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@50', '/a.ts@80', `view:${EXPLORER}`])
    // The debounce was cancelled: nothing lands above the view later.
    vi.advanceTimersByTime(300)
    expect(back(ctx)).toEqual(['/a.ts@50', '/a.ts@80', `view:${EXPLORER}`])
  })

  it('records no view while Vim is off and drops view entries when Vim turns off', () => {
    const ctx = setup({ vimEnabled: false, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 50)
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@50'])
    // Turning Vim on while a view holds focus records it right away.
    ctx.setVimEnabled(true)
    expect(back(ctx)).toEqual(['/a.ts@50', `view:${EXPLORER}`])
    ctx.setVimEnabled(false)
    expect(back(ctx)).toEqual(['/a.ts@50'])
  })

  it('view → editor records the editor above the view; re-entering the view does not grow the stack', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 50)
    ctx.focus.focus(focusTargets.explorer)
    ctx.focus.focus(focusTargets.editor)
    expect(back(ctx)).toEqual(['/a.ts@50', `view:${EXPLORER}`, '/a.ts@50'])
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@50', `view:${EXPLORER}`])
  })

  it('Ctrl+O from a view returns to where the editor lost focus, Ctrl+I returns to the view', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 10)
    openEditor(ctx, '/b.ts', 20)
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@10', '/b.ts@20', `view:${EXPLORER}`])

    const target = asEditor(ctx.historyService.goBack())
    expect(target?.resource.path).toBe('/b.ts')
    expect(target?.selection?.startLine).toBe(20)
    // The landing moves focus into the editor; the target's suppression
    // window swallows that record, so the forward stack survives.
    ctx.focus.focus(focusTargets.editor)
    expect(back(ctx)).toEqual(['/a.ts@10', '/b.ts@20'])
    expect(forward(ctx)).toEqual([`view:${EXPLORER}`])

    expect(ctx.historyService.goForward()).toMatchObject({ kind: 'view', viewId: EXPLORER })
    // Focus landing in the view re-records it — a no-op on the current entry.
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@10', '/b.ts@20', `view:${EXPLORER}`])
    expect(forward(ctx)).toEqual([])
  })

  it('view → view records each view once', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 10)
    ctx.focus.focus(focusTargets.explorer)
    ctx.focus.focus(focusTargets.search)
    expect(back(ctx)).toEqual(['/a.ts@10', `view:${EXPLORER}`, `view:${SEARCH}`])
    ctx.focus.focus(focusTargets.explorer)
    expect(back(ctx)).toEqual(['/a.ts@10', `view:${SEARCH}`, `view:${EXPLORER}`])
  })

  it('focus outside the editor and views keeps the last location', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 10)
    ctx.focus.focus(focusTargets.explorer)
    ctx.focus.focus(focusTargets.statusBar)
    expect(back(ctx)).toEqual(['/a.ts@10', `view:${EXPLORER}`])
    // Still coming from the view: returning to the editor records it on top.
    ctx.focus.focus(focusTargets.editor)
    expect(back(ctx)).toEqual(['/a.ts@10', `view:${EXPLORER}`, '/a.ts@10'])
  })

  it('ignores focus inside a hidden part (startup focus of a hidden terminal)', () => {
    const ctx = setup({
      vimEnabled: true,
      hiddenParts: [PartId.Panel],
      initialFocus: focusTargets.editor,
    })
    openEditor(ctx, '/a.ts', 10)
    ctx.focus.focus(focusTargets.terminal)
    expect(back(ctx)).toEqual(['/a.ts@10'])
  })

  it('Go Back from a title-bar button promotes the view below a preview opened from it', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 10)
    ctx.focus.focus(focusTargets.explorer)
    // Space previews b from the Explorer: focus stays in the view.
    openEditor(ctx, '/b.ts', 1)
    expect(back(ctx)).toEqual(['/a.ts@10', `view:${EXPLORER}`, '/b.ts@1'])
    // The clicked button holds DOM focus and sits outside every part.
    vi.stubGlobal('document', { activeElement: el({ role: 'button' }) })

    const target = asEditor(ctx.historyService.goBack())
    expect(target?.resource.path).toBe('/b.ts')
    expect(back(ctx)).toEqual(['/a.ts@10', '/b.ts@1'])
    expect(forward(ctx)).toEqual([`view:${EXPLORER}`])
  })

  it('settles a focus move the tracker has not reported yet (Esc, then Ctrl+O at once)', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 50)
    ctx.focus.focus(focusTargets.explorer)
    // Esc moved DOM focus into the editor; the tracker reports it a task later.
    vi.stubGlobal('document', { activeElement: focusTargets.editor })

    expect(ctx.historyService.goBack()).toMatchObject({ kind: 'view', viewId: EXPLORER })
    expect(back(ctx)).toEqual(['/a.ts@50', `view:${EXPLORER}`])
    expect(forward(ctx)).toEqual(['/a.ts@50'])
  })

  it('forgets the last view across a workspace swap', () => {
    const ctx = setup({ vimEnabled: true, initialFocus: focusTargets.editor })
    openEditor(ctx, '/a.ts', 10)
    ctx.focus.focus(focusTargets.explorer)
    ctx.swapWorkspaceScope()
    openEditor(ctx, '/b.ts', 1)
    // The old workspace's view must not be promoted into the new history.
    expect(ctx.historyService.goBack()).toBeUndefined()
    expect(back(ctx)).toEqual(['/b.ts@1'])
    expect(forward(ctx)).toEqual([])
  })
})
