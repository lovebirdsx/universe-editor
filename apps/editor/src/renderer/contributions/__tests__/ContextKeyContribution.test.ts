import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  ContextKeyService,
  Emitter,
  Event,
  IFileService,
  LifecyclePhase,
  LifecycleService,
  observableValue,
  PartId,
  URI,
  type HostPlatform,
} from '@universe-editor/platform'
import { ContextKeyContribution } from '../ContextKeyContribution.js'
import type { IEditorViewTargetService } from '../../services/editor/EditorViewTargetService.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { SchemaViewerInput } from '../../services/editor/SchemaViewerInput.js'
import { AcpSessionEditorInput } from '../../services/acp/session/acpSessionEditorInput.js'
import type { IAcpSessionService } from '../../services/acp/session/acpSessionService.js'
import type {
  AcpSessionHistoryEntry,
  IAcpSessionHistoryService,
} from '../../services/acp/session/acpSessionHistory.js'
import type { IAcpChatWidgetService } from '../../services/acp/session/acpChatWidgetService.js'
import { initializeEditorKeybindingContext } from '../../workbench/editor/monaco/editorKeybindingContext.js'

function makeLayoutStub(initial?: Partial<Record<PartId, boolean>>) {
  const visible = observableValue<Readonly<Record<PartId, boolean>>>('layout', {
    [PartId.ActivityBar]: true,
    [PartId.SideBar]: true,
    [PartId.SecondarySideBar]: false,
    [PartId.EditorArea]: true,
    [PartId.Panel]: false,
    [PartId.StatusBar]: true,
    ...initial,
  })
  return { visible }
}

function makeEditorStub() {
  const activeEditor = observableValue<{ id: string } | undefined>('activeEditor', undefined)
  return { activeEditor }
}

function makeFileEditorStub() {
  const activeEditor = observableValue<FileEditorInput | undefined>('activeEditor', undefined)
  return { activeEditor }
}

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

interface FakeModel {
  language: string
  emitter: Emitter<{ newLanguage: string }>
  getLanguageId(): string
  onDidChangeLanguage(cb: (e: { newLanguage: string }) => void): { dispose(): void }
}

function makeFakeModel(language: string): FakeModel {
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

function bindModel(input: FileEditorInput, model: FakeModel): void {
  ;(input as unknown as { _bindModelLanguage(m: unknown): void })._bindModelLanguage(model)
}

function makeHostStub(platform: HostPlatform) {
  return { platform }
}

function makeLanguageFeaturesStub() {
  const onDidChangeProviders = new Emitter<void>()
  return {
    onDidChangeProviders: onDidChangeProviders.event,
    hasImplementationProvider: () => false,
    hasDefinitionProvider: () => false,
    hasReferenceProvider: () => false,
    hasRenameProvider: () => false,
    hasDocumentFormattingProvider: () => false,
    hasDocumentRangeFormattingProvider: () => false,
    _providersEmitter: onDidChangeProviders,
  }
}

interface FakeFolder {
  scheme: string
  authority?: string
}

function makeWorkspaceStub() {
  const change = new Emitter<{ folder: FakeFolder } | null>()
  let current: { folder: FakeFolder } | null = null
  return {
    get current() {
      return current
    },
    onDidChangeWorkspace: change.event,
    setCurrent(next: { folder: FakeFolder } | null) {
      current = next
      change.fire(next)
    },
  }
}

function makeWorkbenchWindowsStub(initialCount = 1) {
  const addWindow = new Emitter<unknown>()
  const removeWindow = new Emitter<unknown>()
  let windows: unknown[] = Array.from({ length: initialCount }, () => ({}))
  return {
    get windows() {
      return windows
    },
    onDidAddWindow: addWindow.event,
    onDidRemoveWindow: removeWindow.event,
    add() {
      windows = [...windows, {}]
      addWindow.fire({})
    },
    remove() {
      windows = windows.slice(0, -1)
      removeWindow.fire({})
    },
  }
}

function historyEntry(automation?: AcpSessionHistoryEntry['automation']): AcpSessionHistoryEntry {
  return {
    id: 'durable-1',
    agentId: 'fake',
    sessionIdOnAgent: 'durable-1',
    title: 'session',
    createdAt: 1,
    lastUsedAt: 1,
    ...(automation !== undefined ? { automation } : {}),
  }
}

function makeSessionInput() {
  const entries = observableValue<readonly AcpSessionHistoryEntry[]>('test.entries', [])
  const history = {
    _serviceBrand: undefined,
    entries,
    get: (id: string) => entries.get().find((entry) => entry.id === id),
  } as unknown as IAcpSessionHistoryService
  const sessions = {
    _serviceBrand: undefined,
    getById: () => undefined,
  } as unknown as IAcpSessionService
  const chatWidget = {
    _serviceBrand: undefined,
    focusSession: () => false,
  } as unknown as IAcpChatWidgetService
  const workspace = {
    _serviceBrand: undefined,
    current: null,
    onDidChangeWorkspace: Event.None,
  }
  const uriIdentity = { _serviceBrand: undefined, platform: 'linux' }
  const input = new AcpSessionEditorInput(
    'durable-1',
    'fake',
    undefined,
    sessions,
    history,
    chatWidget,
    workspace as never,
    uriIdentity as never,
  )
  return { input, entries }
}

interface FakeEditor {
  id: string
  isDirty?: boolean
}
interface FakeGroup {
  index: number
  count: number
  activeEditor: FakeEditor | undefined
  editors: FakeEditor[]
  isFirst(e: FakeEditor): boolean
  isLast(e: FakeEditor): boolean
  isSticky(e: FakeEditor): boolean
  _stickies?: Set<FakeEditor>
  _setActive(e: FakeEditor): void
  onDidChangeModel: Emitter<void>['event']
  onDidActiveEditorChange: Emitter<void>['event']
  _modelEmitter: Emitter<void>
  _activeEmitter: Emitter<void>
}

function makeGroup(index: number, editors: FakeEditor[]): FakeGroup {
  const modelEmitter = new Emitter<void>()
  const activeEmitter = new Emitter<void>()
  const arr = [...editors]
  let active: FakeEditor | undefined = arr[0]
  const group: FakeGroup = {
    index,
    get count() {
      return arr.length
    },
    get editors() {
      return arr
    },
    get activeEditor() {
      return active
    },
    isFirst: (e: FakeEditor) => arr.indexOf(e) === 0,
    isLast: (e: FakeEditor) => arr.indexOf(e) === arr.length - 1,
    isSticky: (e: FakeEditor) => group._stickies?.has(e) === true,
    _setActive(e: FakeEditor) {
      active = e
      activeEmitter.fire()
    },
    onDidChangeModel: modelEmitter.event,
    onDidActiveEditorChange: activeEmitter.event,
    _modelEmitter: modelEmitter,
    _activeEmitter: activeEmitter,
  }
  return group
}

function makeGroupsStub(groups: FakeGroup[] = [makeGroup(0, [])]) {
  const activeGroupChange = new Emitter<unknown>()
  const activePartChange = new Emitter<unknown>()
  const addGroup = new Emitter<unknown>()
  const removeGroup = new Emitter<unknown>()
  const moveGroup = new Emitter<unknown>()
  let active = groups[0]!
  let activePart: { isMain: boolean } = { isMain: true }
  return {
    get activeGroup() {
      return active
    },
    get activePart() {
      return activePart
    },
    get groups() {
      return groups
    },
    setActive(g: FakeGroup) {
      active = g
      activeGroupChange.fire(g)
    },
    setActivePart(isMain: boolean) {
      activePart = { isMain }
      activePartChange.fire(activePart)
    },
    onDidActiveGroupChange: activeGroupChange.event,
    onDidActivePartChange: activePartChange.event,
    onDidAddGroup: addGroup.event,
    onDidRemoveGroup: removeGroup.event,
    onDidMoveGroup: moveGroup.event,
    _addGroup: addGroup,
    _removeGroup: removeGroup,
    _moveGroup: moveGroup,
  }
}

describe('ContextKeyContribution', () => {
  let contribution: ContextKeyContribution | undefined

  beforeAll(async () => {
    await initializeEditorKeybindingContext()
  })

  afterEach(() => {
    contribution?.dispose()
    contribution = undefined
    DiffEditorRegistry._resetForTests()
  })

  it('seeds platform keys: exactly one of isWindows/isMac/isLinux is true', () => {
    const ctx = new ContextKeyService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('darwin') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isWindows')).toBe(false)
    expect(ctx.get('isMac')).toBe(true)
    expect(ctx.get('isLinux')).toBe(false)
    ctx.dispose()
  })

  it('reflects initial Part visibility', () => {
    const ctx = new ContextKeyService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub({ [PartId.SideBar]: true, [PartId.Panel]: false }) as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('activityBarVisible')).toBe(true)
    expect(ctx.get('sideBarVisible')).toBe(true)
    expect(ctx.get('panelVisible')).toBe(false)
    ctx.dispose()
  })

  it('synchronises activityBarVisible when LayoutService.visible changes', () => {
    const ctx = new ContextKeyService()
    const layout = makeLayoutStub({ [PartId.ActivityBar]: true })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('linux') as never,
      layout as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('activityBarVisible')).toBe(true)
    layout.visible.set({ ...layout.visible.get(), [PartId.ActivityBar]: false }, undefined)
    expect(ctx.get('activityBarVisible')).toBe(false)
    ctx.dispose()
  })

  it('synchronises sideBarVisible when LayoutService.visible changes', () => {
    const ctx = new ContextKeyService()
    const layout = makeLayoutStub({ [PartId.SideBar]: true })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('linux') as never,
      layout as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('sideBarVisible')).toBe(true)
    layout.visible.set({ ...layout.visible.get(), [PartId.SideBar]: false }, undefined)
    expect(ctx.get('sideBarVisible')).toBe(false)
    ctx.dispose()
  })

  it('synchronises activeEditorId / hasActiveEditor on editor change', () => {
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('hasActiveEditor')).toBe(false)
    expect(ctx.get('activeEditorId')).toBeUndefined()
    editor.activeEditor.set({ id: 'file:///a.lua' }, undefined)
    expect(ctx.get('hasActiveEditor')).toBe(true)
    expect(ctx.get('activeEditorId')).toBe('file:///a.lua')
    ctx.dispose()
  })

  it('exposes diffEditorHasOpenableFile on the root service for keybindings', () => {
    // The per-group scoped service sets this key too, but keybinding `when` and
    // Action2 preconditions resolve against the root one — a scoped-only key
    // reads as unset there and the shortcut silently never fires.
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('diffEditorHasOpenableFile')).toBe(false)

    const openable = URI.file('/repo/a.ts')
    editor.activeEditor.set(
      new DiffEditorInput(openable, 'head', 'work', undefined, openable, true, makeFileService()),
      undefined,
    )
    expect(ctx.get('isInDiffEditor')).toBe(true)
    expect(ctx.get('textCompareEditorVisible')).toBe(true)
    expect(ctx.get('diffEditorHasOpenableFile')).toBe(true)
    ctx.dispose()
  })

  it('leaves diffEditorHasOpenableFile false for a diff with no source file', () => {
    // Depot / revision blob diffs and Explorer cross-file compares have no
    // openable resource — "Open File" must stay unavailable for them.
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )

    const blob = URI.parse('perforce://depot/a.ts@3')
    editor.activeEditor.set(
      new DiffEditorInput(blob, 'r3', 'r4', undefined, undefined, false, makeFileService()),
      undefined,
    )
    expect(ctx.get('isInDiffEditor')).toBe(true)
    expect(ctx.get('textCompareEditorVisible')).toBe(true)
    expect(ctx.get('diffEditorHasOpenableFile')).toBe(false)

    // Switching back to a plain file clears it rather than leaving it stuck on.
    editor.activeEditor.set({ id: 'file:///repo/a.ts' }, undefined)
    expect(ctx.get('isInDiffEditor')).toBe(false)
    expect(ctx.get('textCompareEditorVisible')).toBe(false)
    expect(ctx.get('diffEditorHasOpenableFile')).toBe(false)
    ctx.dispose()
  })

  it('textCompareEditorVisible follows the view target, not the focused group', () => {
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    const targetGroup = observableValue('targetGroup', makeGroup(0, []) as never)
    const targetEditor = observableValue<{ id: string } | undefined>('targetEditor', undefined)
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
      {
        _serviceBrand: undefined,
        targetGroup,
        targetEditor,
      } as unknown as IEditorViewTargetService,
    )

    // Focus is on a regular file in the main window, but the open-target editor
    // surface (an auxiliary window) shows a diff → hunk navigation stays live.
    editor.activeEditor.set({ id: 'file:///repo/a.ts' }, undefined)
    const resource = URI.file('/repo/b.ts')
    targetEditor.set(
      new DiffEditorInput(resource, 'head', 'work', undefined, resource, true, makeFileService()),
      undefined,
    )
    expect(ctx.get('isInDiffEditor')).toBe(false)
    expect(ctx.get('textCompareEditorVisible')).toBe(true)

    // Switching the view target away from a diff turns it back off.
    targetEditor.set({ id: 'file:///repo/a.ts' }, undefined)
    expect(ctx.get('textCompareEditorVisible')).toBe(false)
    ctx.dispose()
  })

  it('exposes acpSessionHasAutomation on the root service for the command palette', () => {
    // The per-group scoped key of the same name drives the tab context menu;
    // the command palette resolves against the root key, so it must be seeded
    // here — and follow history hydration without an editor switch.
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('acpSessionHasAutomation')).toBe(false)

    const { input, entries } = makeSessionInput()
    editor.activeEditor.set(input, undefined)
    expect(ctx.get('acpSessionHasAutomation')).toBe(false)

    entries.set(
      [
        historyEntry({
          triggerId: 'triage',
          triggerName: 'Triage',
          eventKey: 'swarm:1',
          runId: 'run-1',
        }),
      ],
      undefined,
    )
    expect(ctx.get('acpSessionHasAutomation')).toBe(true)

    editor.activeEditor.set({ id: 'file:///repo/a.ts' }, undefined)
    expect(ctx.get('acpSessionHasAutomation')).toBe(false)
    ctx.dispose()
    input.dispose()
  })

  it('leaves acpSessionHasAutomation false for an ordinary session', () => {
    const ctx = new ContextKeyService()
    const editor = makeEditorStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    const { input, entries } = makeSessionInput()
    editor.activeEditor.set(input, undefined)
    entries.set([historyEntry()], undefined)
    expect(ctx.get('acpSessionHasAutomation')).toBe(false)
    ctx.dispose()
    input.dispose()
  })

  it('seeds VSCode-parity editor keys with defaults', () => {
    const ctx = new ContextKeyService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('editorTextFocus')).toBe(false)
    expect(ctx.get('editorLangId')).toBe('')
    expect(ctx.get('editorReadonly')).toBe(false)
    expect(ctx.get('editorHasDefinitionProvider')).toBe(false)
    expect(ctx.get('editorHasImplementationProvider')).toBe(false)
    expect(ctx.get('editorHasReferenceProvider')).toBe(false)
    expect(ctx.get('editorHasRenameProvider')).toBe(false)
    expect(ctx.get('editorHasDocumentFormattingProvider')).toBe(false)
    expect(ctx.get('editorHasDocumentSelectionFormattingProvider')).toBe(false)
    expect(ctx.get('editorHasCodeActionsProvider')).toBe(false)
    expect(ctx.get('isInEmbeddedEditor')).toBe(false)
    expect(ctx.get('inReferenceSearchEditor')).toBe(false)
    ctx.dispose()
  })

  it('editorLangId follows the active FileEditorInput language change', () => {
    const ctx = new ContextKeyService()
    const editor = makeFileEditorStub()
    const input = new FileEditorInput(URI.file('/ws/a.md'), makeFileService())
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    editor.activeEditor.set(input, undefined)
    expect(ctx.get('editorLangId')).toBe('markdown')
    const model = makeFakeModel('markdown')
    bindModel(input, model)
    model.language = 'python'
    model.emitter.fire({ newLanguage: 'python' })
    expect(ctx.get('editorLangId')).toBe('python')
    ctx.dispose()
    input.dispose()
  })

  it('exposes FileEditor focus for read-only schema tabs and extension text focus only for file inputs', () => {
    const context = new ContextKeyService()
    const editors = makeEditorStub()
    const file = new FileEditorInput(URI.file('/ws/file.ts'), makeFileService())
    const schema = new SchemaViewerInput('file', '{}')
    const group = Object.assign(makeGroup(0, [file, schema]), { id: 5 })
    contribution = new ContextKeyContribution(
      context,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editors as never,
      makeGroupsStub([group]) as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    const pane = {
      hasTextFocus: () => true,
      onDidFocusEditorText: Event.None,
      onDidBlurEditorText: Event.None,
      onDidChangeModelLanguage: Event.None,
      onDidChangeModel: Event.None,
    } as never
    for (const input of [file, schema]) {
      editors.activeEditor.set(input, undefined)
      FileEditorRegistry.register(input, pane, group.id)
      expect(context.get('fileEditorTextFocus')).toBe(true)
      expect(context.get('extensionTextEditorFocus')).toBe(input === file)
      FileEditorRegistry.unregister(input, pane)
      expect(context.get('fileEditorTextFocus')).toBe(false)
      input.dispose()
    }
    context.dispose()
  })

  it('syncs rename and formatting provider keys from pane context and provider changes', async () => {
    await initializeEditorKeybindingContext()
    const ctx = new ContextKeyService()
    const editor = makeFileEditorStub()
    const input = new FileEditorInput(URI.file('/ws/a.ts'), makeFileService())
    const group = Object.assign(makeGroup(0, [input]), { id: 7 })
    const providers = { rename: false, format: true, range: true }
    const features = {
      ...makeLanguageFeaturesStub(),
      hasRenameProvider: (lang: string) => lang === 'typescript' && providers.rename,
      hasDocumentFormattingProvider: (lang: string) => lang === 'typescript' && providers.format,
      hasDocumentRangeFormattingProvider: (lang: string) =>
        lang === 'typescript' && providers.range,
    }
    const paneChange = new Emitter<{ affectsSome(keys: ReadonlySet<string>): boolean }>()
    let paneValues: Record<string, boolean | undefined> = {
      editorHasRenameProvider: true,
      editorHasDocumentFormattingProvider: false,
      editorHasDocumentSelectionFormattingProvider: undefined,
    }
    const pane = {
      hasTextFocus: () => false,
      onDidFocusEditorText: Event.None,
      onDidBlurEditorText: Event.None,
      onDidChangeModelLanguage: Event.None,
      onDidChangeModel: Event.None,
      invokeWithinContext: (fn: (accessor: { get(id: unknown): unknown }) => unknown) =>
        fn({
          get: () => ({
            getContextKeyValue: (key: string) => paneValues[key],
            onDidChangeContext: paneChange.event,
          }),
        }),
    } as never
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub([group]) as never,
      new LifecycleService(),
      features as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    FileEditorRegistry.register(input, pane, group.id)
    try {
      editor.activeEditor.set(input, undefined)
      expect(ctx.get('editorHasRenameProvider')).toBe(true)
      expect(ctx.get('editorHasDocumentFormattingProvider')).toBe(false)
      expect(ctx.get('editorHasDocumentSelectionFormattingProvider')).toBe(true)

      paneValues = {
        editorHasRenameProvider: undefined,
        editorHasDocumentFormattingProvider: true,
        editorHasDocumentSelectionFormattingProvider: false,
      }
      paneChange.fire({ affectsSome: (keys) => keys.has('editorHasRenameProvider') })
      expect(ctx.get('editorHasRenameProvider')).toBe(false)
      expect(ctx.get('editorHasDocumentFormattingProvider')).toBe(true)
      expect(ctx.get('editorHasDocumentSelectionFormattingProvider')).toBe(false)

      paneValues = {}
      paneChange.fire({ affectsSome: (keys) => keys.has('editorHasRenameProvider') })
      expect(ctx.get('editorHasRenameProvider')).toBe(false)
      providers.rename = true
      features._providersEmitter.fire()
      expect(ctx.get('editorHasRenameProvider')).toBe(true)
      expect(ctx.get('editorHasDocumentFormattingProvider')).toBe(true)
      expect(ctx.get('editorHasDocumentSelectionFormattingProvider')).toBe(true)
    } finally {
      FileEditorRegistry.unregister(input, pane)
      paneChange.dispose()
      ctx.dispose()
      input.dispose()
    }
  })

  it('derives live Diff text focus and provider keys for the current side, including after palette blur', () => {
    const ctx = new ContextKeyService()
    const editors = makeEditorStub()
    const uri = URI.file('/ws/a.ts')
    const input = new DiffEditorInput(uri, '', '', uri, uri, true, makeFileService())
    const group = Object.assign(makeGroup(0, [input]), { id: 3 })
    const model = { getLanguageId: () => 'typescript', isDisposed: () => false }
    vi.spyOn(input, 'peekModifiedModel').mockReturnValue(model as never)
    const pane = () => {
      const focus = new Emitter<void>()
      const blur = new Emitter<void>()
      return {
        focus,
        blur,
        focused: false,
        getModel: () => model,
        hasTextFocus() {
          return this.focused
        },
        onDidFocusEditorText: focus.event,
        onDidBlurEditorText: blur.event,
        onDidChangeModelLanguage: Event.None,
        onDidChangeModel: Event.None,
      }
    }
    const original = pane()
    const modified = pane()
    const diff = { getOriginalEditor: () => original, getModifiedEditor: () => modified }
    const features = {
      ...makeLanguageFeaturesStub(),
      hasDefinitionProvider: (lang: string) => lang === 'typescript',
    }
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editors as never,
      makeGroupsStub([group]) as never,
      new LifecycleService(),
      features as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    editors.activeEditor.set(input, undefined)
    DiffEditorRegistry.register(input, diff as never, group.id)
    modified.focused = true
    modified.focus.fire()
    expect(ctx.get('editorTextFocus')).toBe(true)
    expect(ctx.get('editorHasDefinitionProvider')).toBe(true)
    modified.focused = false
    modified.blur.fire()
    expect(ctx.get('editorTextFocus')).toBe(false)
    expect(ctx.get('diffEditorHasSymbolNavigation')).toBe(true)
    original.focused = true
    original.focus.fire()
    expect(ctx.get('editorTextFocus')).toBe(false)
    expect(ctx.get('diffEditorTextFocus')).toBe(true)
    expect(ctx.get('editorHasDefinitionProvider')).toBe(false)
    original.focused = false
    original.blur.fire()
    expect(ctx.get('diffEditorTextFocus')).toBe(false)
    expect(ctx.get('diffEditorHasSymbolNavigation')).toBe(false)
    DiffEditorRegistry.unregister(input, diff as never)
    expect(ctx.get('editorTextFocus')).toBe(false)
    input.dispose()
    ctx.dispose()
  })

  it('editorLangId stops following a previous input after switching editors', () => {
    const ctx = new ContextKeyService()
    const editor = makeFileEditorStub()
    const first = new FileEditorInput(URI.file('/ws/a.md'), makeFileService())
    const second = new FileEditorInput(URI.file('/ws/b.json'), makeFileService())
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      editor as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    editor.activeEditor.set(first, undefined)
    editor.activeEditor.set(second, undefined)
    expect(ctx.get('editorLangId')).toBe('json')
    const model = makeFakeModel('markdown')
    bindModel(first, model)
    model.language = 'python'
    model.emitter.fire({ newLanguage: 'python' })
    expect(ctx.get('editorLangId')).toBe('json')
    ctx.dispose()
    first.dispose()
    second.dispose()
  })

  it('sets workbenchReady once the Ready phase is reached', async () => {
    const ctx = new ContextKeyService()
    const lifecycle = new LifecycleService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      lifecycle,
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('workbenchReady')).toBe(false)
    lifecycle.setPhase(LifecyclePhase.Ready)
    await lifecycle.when(LifecyclePhase.Ready)
    expect(ctx.get('workbenchReady')).toBe(true)
    ctx.dispose()
  })

  it('sets workbenchRestored once the Restored phase is reached', async () => {
    const ctx = new ContextKeyService()
    const lifecycle = new LifecycleService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      lifecycle,
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('workbenchRestored')).toBe(false)
    lifecycle.setPhase(LifecyclePhase.Restored)
    await lifecycle.when(LifecyclePhase.Restored)
    expect(ctx.get('workbenchRestored')).toBe(true)
    ctx.dispose()
  })

  // ---- group-level keys --------------------------------------------------

  it('editorPartMultipleEditorGroups reflects group count', () => {
    const ctx = new ContextKeyService()
    const g0 = makeGroup(0, [])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('editorPartMultipleEditorGroups')).toBe(false)
    groups.groups.push(makeGroup(1, []))
    groups._addGroup.fire({})
    expect(ctx.get('editorPartMultipleEditorGroups')).toBe(true)
    ctx.dispose()
  })

  it('editorIsOpen reflects any group having editors', () => {
    const ctx = new ContextKeyService()
    const g0 = makeGroup(0, [])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('editorIsOpen')).toBe(false)
    g0.editors.push({ id: 'a' })
    g0._modelEmitter.fire()
    expect(ctx.get('editorIsOpen')).toBe(true)
    ctx.dispose()
  })

  it('groupEditorsCount reflects active group count', () => {
    const ctx = new ContextKeyService()
    const g0 = makeGroup(0, [{ id: 'a' }, { id: 'b' }])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('groupEditorsCount')).toBe(2)
    ctx.dispose()
  })

  it('activeEditorGroupIndex reflects active group index', () => {
    const ctx = new ContextKeyService()
    const g0 = makeGroup(0, [])
    const g1 = makeGroup(1, [])
    const groups = makeGroupsStub([g0, g1])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('activeEditorGroupIndex')).toBe(0)
    groups.setActive(g1)
    expect(ctx.get('activeEditorGroupIndex')).toBe(1)
    ctx.dispose()
  })

  it('activeEditorIsFirstInGroup / activeEditorIsLastInGroup reflect position', () => {
    const ctx = new ContextKeyService()
    const a = { id: 'a' }
    const g0 = makeGroup(0, [a])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('activeEditorIsFirstInGroup')).toBe(true)
    expect(ctx.get('activeEditorIsLastInGroup')).toBe(true)
    ctx.dispose()
  })

  it('activeEditorIsDirty reflects dirty state', () => {
    const ctx = new ContextKeyService()
    const a = { id: 'a', isDirty: true }
    const g0 = makeGroup(0, [a])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('activeEditorIsDirty')).toBe(true)
    ctx.dispose()
  })

  it('activeEditorIsPinned reflects the sticky state of the active editor', () => {
    const ctx = new ContextKeyService()
    const a = { id: 'a' }
    const b = { id: 'b' }
    const g0 = makeGroup(0, [a, b])
    g0._stickies = new Set([a])
    const groups = makeGroupsStub([g0])
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    // a is active and sticky.
    expect(ctx.get('activeEditorIsPinned')).toBe(true)
    // Stickiness follows the active editor: activating b flips the key off.
    g0._setActive(b)
    expect(ctx.get('activeEditorIsPinned')).toBe(false)
    ctx.dispose()
  })

  // ---- remote workspace keys -------------------------------------------

  it('seeds remote workspace keys as false for a local / empty workspace', () => {
    const ctx = new ContextKeyService()
    const workspace = makeWorkspaceStub()
    workspace.setCurrent({ folder: { scheme: 'file', authority: '' } })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      workspace as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(false)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)
    ctx.dispose()
  })

  it('seeds remote workspace keys as false when no workspace is open', () => {
    const ctx = new ContextKeyService()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(false)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)
    ctx.dispose()
  })

  it('sets both keys for a WSL remote workspace on a Windows client', () => {
    const ctx = new ContextKeyService()
    const workspace = makeWorkspaceStub()
    workspace.setCurrent({ folder: { scheme: 'remote-ssh', authority: 'wsl+ubuntu-24.04' } })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      workspace as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(true)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(true)
    ctx.dispose()
  })

  it('keeps remoteRevealInOsSupported false for a WSL remote on a non-Windows client', () => {
    const ctx = new ContextKeyService()
    const workspace = makeWorkspaceStub()
    workspace.setCurrent({ folder: { scheme: 'remote-ssh', authority: 'wsl+ubuntu-24.04' } })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('linux') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      workspace as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(true)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)
    ctx.dispose()
  })

  it('keeps remoteRevealInOsSupported false for a non-WSL remote authority', () => {
    const ctx = new ContextKeyService()
    const workspace = makeWorkspaceStub()
    workspace.setCurrent({ folder: { scheme: 'remote-ssh', authority: 'user@host:22' } })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      workspace as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(true)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)
    ctx.dispose()
  })

  it('updates the remote workspace keys when the workspace changes', () => {
    const ctx = new ContextKeyService()
    const workspace = makeWorkspaceStub()
    workspace.setCurrent({ folder: { scheme: 'file', authority: '' } })
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('win32') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      workspace as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isRemoteWorkspace')).toBe(false)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)

    workspace.setCurrent({ folder: { scheme: 'remote-ssh', authority: 'wsl+debian' } })
    expect(ctx.get('isRemoteWorkspace')).toBe(true)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(true)

    workspace.setCurrent(null)
    expect(ctx.get('isRemoteWorkspace')).toBe(false)
    expect(ctx.get('remoteRevealInOsSupported')).toBe(false)
    ctx.dispose()
  })

  it('tracks whether the focused part belongs to an auxiliary window', () => {
    const ctx = new ContextKeyService()
    const groups = makeGroupsStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('linux') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      groups as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      makeWorkbenchWindowsStub() as never,
    )
    expect(ctx.get('isAuxiliaryEditorWindow')).toBe(false)

    groups.setActivePart(false)
    expect(ctx.get('isAuxiliaryEditorWindow')).toBe(true)

    groups.setActivePart(true)
    expect(ctx.get('isAuxiliaryEditorWindow')).toBe(false)
    ctx.dispose()
  })

  it('tracks whether another workbench window exists', () => {
    const ctx = new ContextKeyService()
    const windows = makeWorkbenchWindowsStub()
    contribution = new ContextKeyContribution(
      ctx,
      makeHostStub('linux') as never,
      makeLayoutStub() as never,
      makeEditorStub() as never,
      makeGroupsStub() as never,
      new LifecycleService(),
      makeLanguageFeaturesStub() as never,
      makeWorkspaceStub() as never,
      windows as never,
    )
    expect(ctx.get('hasOtherEditorWindows')).toBe(false)

    windows.add()
    expect(ctx.get('hasOtherEditorWindows')).toBe(true)

    windows.remove()
    expect(ctx.get('hasOtherEditorWindows')).toBe(false)
    ctx.dispose()
  })
})
