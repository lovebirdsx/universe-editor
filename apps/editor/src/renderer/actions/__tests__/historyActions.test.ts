import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  ContextKeyService,
  EditorInput,
  EditorRegistry,
  GroupDirection,
  IContextKeyService,
  IEditorGroupsService,
  IFileService,
  IHistoryService,
  IInstantiationService,
  ILayoutService,
  IViewDescriptorService,
  InstantiationService,
  ServiceCollection,
  URI,
  UriIdentityService,
  registerAction2,
  type IDisposable,
  type IFileService as IFileServiceType,
  type IHistoryEntry,
} from '@universe-editor/platform'
import { GoBackAction, GoForwardAction } from '../historyActions.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { FileEditorRegistry } from '../../services/editor/FileEditorRegistry.js'
import { MarkdownPreviewInput } from '../../services/editor/MarkdownPreviewInput.js'
import {
  SwarmDiffEditorInput,
  type SwarmDiffContext,
} from '../../services/editor/SwarmDiffEditorInput.js'
import { HistoryService } from '../../services/history/HistoryService.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { FakeWindowFocusService } from '../../services/windows/testing/fakeWindowFocusService.js'

function makeFakeFileService(): IFileServiceType {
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

function setup(historyOverride?: IHistoryService) {
  FileEditorRegistry._resetForTests()
  const groups = new EditorGroupsService()
  const history = historyOverride ?? new HistoryService(new UriIdentityService('linux'))

  const services = new ServiceCollection()
  services.set(IEditorGroupsService, groups)
  services.set(IHistoryService, history)
  services.set(IFileService, makeFakeFileService())
  services.set(IContextKeyService, new ContextKeyService())
  services.set(IWindowFocusService, new FakeWindowFocusService())
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst)
  const windowFocus = services.get(IWindowFocusService) as FakeWindowFocusService
  return { groups, history, inst, services, windowFocus }
}

async function runCommand(
  inst: InstantiationService,
  ctor: new () => unknown,
  disposables: IDisposable[],
  args?: unknown,
): Promise<void> {
  disposables.push(registerAction2(ctor as never))
  const id = (ctor as unknown as { ID: string }).ID
  const cmd = CommandsRegistry.getCommand(id)
  if (!cmd) throw new Error(`command not registered: ${id}`)
  await inst.invokeFunction(async (accessor) => {
    await cmd.handler(accessor, args)
  })
}

function createLiveDiff(inst: InstantiationService, uri: URI): DiffEditorInput {
  return inst.createInstance(DiffEditorInput, uri, 'before', 'after', undefined, uri, true)
}

function registerDiff(input: DiffEditorInput, groupId: number) {
  const diff = { focus: vi.fn() }
  const reveal = vi.fn<NonNullable<Parameters<typeof DiffEditorRegistry.register>[3]>>()
  DiffEditorRegistry.register(
    input,
    diff as unknown as Parameters<typeof DiffEditorRegistry.register>[1],
    groupId,
    reveal,
  )
  return reveal
}

function registerFileEditor(input: FileEditorInput, groupId: number) {
  const editor = {
    setSelection: vi.fn(),
    revealRangeInCenterIfOutsideViewport: vi.fn(),
    focus: vi.fn(),
  }
  FileEditorRegistry.register(input, editor as never, groupId)
  return editor
}

function recordDiffJump(history: IHistoryService, diff: DiffEditorInput, groupId: number) {
  const origin = { startLine: 7, startColumn: 3, endLine: 7, endColumn: 9 }
  const target = { startLine: 3, startColumn: 1, endLine: 3, endColumn: 1 }
  const editor = {
    resource: diff.resource,
    typeId: diff.typeId,
    serialized: diff.serialize(),
    editorId: diff.id,
    groupId,
  }
  history.recordJump({ ...editor, selection: origin }, { ...editor, selection: target })
}

describe('History navigation actions', () => {
  const disposables: IDisposable[] = []

  beforeEach(() => {
    FileEditorRegistry._resetForTests()
  })

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    FileEditorRegistry._resetForTests()
    DiffEditorRegistry._resetForTests()
  })

  it('GoBack returns to a file that was replaced in the preview slot — reuses the slot instead of opening a duplicate', async () => {
    const { groups, history, inst } = setup()
    const uriA = URI.file('/repo/a.ts')
    const uriB = URI.file('/repo/b.ts')

    // Step 1: open a as preview (Explorer single-click semantics).
    const inputA = inst.createInstance(FileEditorInput, uriA)
    groups.activeGroup.openEditor(inputA, { pinned: false, activate: true })

    // Step 2: cursor movement in a is recorded.
    history.record({
      resource: uriA,
      selection: { startLine: 12, startColumn: 1, endLine: 12, endColumn: 1 },
    })

    // Step 3: open b as preview — replaces a in the preview slot, a is disposed.
    const inputB = inst.createInstance(FileEditorInput, uriB)
    groups.activeGroup.openEditor(inputB, { pinned: false, activate: true })
    history.record({
      resource: uriB,
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    expect(groups.activeGroup.editors).toHaveLength(1)
    expect(groups.activeGroup.activeEditor?.resource?.toString()).toBe(uriB.toString())
    expect(history.canGoBack()).toBe(true)

    // Step 4: GoBack should land back on a (replacing b in the preview slot),
    // NOT open a duplicate a alongside b.
    await runCommand(inst, GoBackAction, disposables)

    expect(groups.activeGroup.editors).toHaveLength(1)
    const active = groups.activeGroup.activeEditor
    expect(active).toBeDefined()
    expect(active?.resource?.toString()).toBe(uriA.toString())
  })

  it('GoBack / GoForward take a Vim count and jump that many entries at once', async () => {
    const { groups, history, inst } = setup()
    const inputs = ['a', 'b', 'c'].map((name) => {
      const uri = URI.file(`/repo/${name}.ts`)
      const input = inst.createInstance(FileEditorInput, uri)
      groups.activeGroup.openEditor(input, { pinned: true, activate: true })
      history.record({
        resource: uri,
        selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      })
      return input
    })

    await runCommand(inst, GoBackAction, disposables, { count: 2 })
    expect(groups.activeGroup.activeEditor).toBe(inputs[0])
    // More than the history holds stops at the oldest / newest entry.
    await runCommand(inst, GoForwardAction, disposables, { count: 5 })
    expect(groups.activeGroup.activeEditor).toBe(inputs[2])
  })

  it('reopens a closed definition in its recorded side group on Forward', async () => {
    const { groups, history, inst } = setup()
    const source = groups.activeGroup
    const side = groups.addGroup(source, GroupDirection.Right)
    side.openEditor(inst.createInstance(FileEditorInput, URI.file('/keep.ts')), { pinned: true })
    const origin = inst.createInstance(FileEditorInput, URI.file('/source.ts'))
    source.openEditor(origin, { pinned: true })
    groups.activateGroup(source)
    const target = URI.file('/closed.ts')
    history.record({ resource: origin.resource, groupId: source.id })
    history.record({ resource: target, groupId: side.id, typeId: FileEditorInput.TYPE_ID })
    await runCommand(inst, GoBackAction, disposables)
    await runCommand(inst, GoForwardAction, disposables)
    expect(groups.activeGroup).toBe(side)
    expect(side.activeEditor?.resource?.toString()).toBe(target.toString())
  })

  it('GoBack activates the existing tab when the previous file is still open and pinned', async () => {
    const { groups, history, inst } = setup()
    const uriA = URI.file('/repo/a.ts')
    const uriB = URI.file('/repo/b.ts')

    const inputA = inst.createInstance(FileEditorInput, uriA)
    groups.activeGroup.openEditor(inputA, { pinned: true, activate: true })
    history.record({
      resource: uriA,
      selection: { startLine: 3, startColumn: 1, endLine: 3, endColumn: 1 },
    })

    const inputB = inst.createInstance(FileEditorInput, uriB)
    groups.activeGroup.openEditor(inputB, { pinned: true, activate: true })
    history.record({
      resource: uriB,
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    expect(groups.activeGroup.editors).toHaveLength(2)

    await runCommand(inst, GoBackAction, disposables)

    expect(groups.activeGroup.editors).toHaveLength(2)
    expect(groups.activeGroup.activeEditor).toBe(inputA)
  })

  it('GoForward after GoBack re-activates the later entry without duplicating tabs', async () => {
    const { groups, history, inst } = setup()
    const uriA = URI.file('/repo/a.ts')
    const uriB = URI.file('/repo/b.ts')

    const inputA = inst.createInstance(FileEditorInput, uriA)
    groups.activeGroup.openEditor(inputA, { pinned: false, activate: true })
    history.record({
      resource: uriA,
      selection: { startLine: 5, startColumn: 1, endLine: 5, endColumn: 1 },
    })

    const inputB = inst.createInstance(FileEditorInput, uriB)
    groups.activeGroup.openEditor(inputB, { pinned: false, activate: true })
    history.record({
      resource: uriB,
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)
    expect(groups.activeGroup.activeEditor?.resource?.toString()).toBe(uriA.toString())
    expect(history.canGoForward()).toBe(true)

    await runCommand(inst, GoForwardAction, disposables)
    expect(groups.activeGroup.editors).toHaveLength(1)
    expect(groups.activeGroup.activeEditor?.resource?.toString()).toBe(uriB.toString())
  })

  it('GoBack re-creates a MarkdownPreviewInput entry in the preview slot', async () => {
    const { groups, history, inst } = setup()
    disposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: MarkdownPreviewInput.TYPE_ID,
        componentKey: 'markdown.preview',
        deserialize: (data) => MarkdownPreviewInput.deserialize(data),
      }),
    )

    // A history entry as recorded for a preview tab (non-text editor with
    // typeId + serialized payload), followed by a newer entry so goBack lands
    // on the preview one (goBack needs a "current" entry to pop).
    const sourceUri = URI.file('/repo/a.md')
    const preview = new MarkdownPreviewInput(sourceUri)
    history.record({
      resource: preview.resource,
      typeId: MarkdownPreviewInput.TYPE_ID,
      serialized: preview.serialize(),
    })
    history.record({
      resource: URI.file('/repo/b.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)

    // The recreated preview lands in the preview slot (pinned:false), like the
    // plain-file branch, so Alt+←/→ walks the trail in a single tab.
    const active = groups.activeGroup.activeEditor
    expect(active).toBeInstanceOf(MarkdownPreviewInput)
    expect(groups.activeGroup.previewEditor).toBe(active)
    expect(groups.activeGroup.isPinned(active!)).toBe(false)
    expect(groups.activeGroup.editors).toHaveLength(1)
  })

  it('replays a Diff jump in the source split, not the first matching tab', async () => {
    const { groups, history, inst } = setup()
    const first = groups.activeGroup
    const second = groups.addGroup(first, GroupDirection.Right)
    const uri = URI.file('/repo/a.ts')
    const diffA = createLiveDiff(inst, uri)
    const diffB = createLiveDiff(inst, uri)
    first.openEditor(diffA, { pinned: true })
    second.openEditor(diffB, { pinned: true })
    groups.activateGroup(first)
    const revealA = registerDiff(diffA, first.id)
    const revealB = registerDiff(diffB, second.id)
    recordDiffJump(history, diffB, second.id)

    await runCommand(inst, GoBackAction, disposables)
    expect(groups.activeGroup).toBe(second)
    expect(revealA).not.toHaveBeenCalled()
    expect(revealB).toHaveBeenCalledWith(
      { startLineNumber: 7, startColumn: 3, endLineNumber: 7, endColumn: 9 },
      expect.anything(),
    )
    const backRequest = revealB.mock.calls[0]?.[1]
    expect(backRequest?.isDisposed).toBe(false)

    await runCommand(inst, GoForwardAction, disposables)
    expect(backRequest?.isDisposed).toBe(true)
    expect(revealB).toHaveBeenLastCalledWith(
      { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 1 },
      expect.anything(),
    )
    groups.activateGroup(first)
    expect(revealB.mock.calls[1]?.[1].isDisposed).toBe(true)
  })

  it('GoBack lands an ungrouped entry in the active auxiliary window when both windows show the same file', async () => {
    const { groups, history, inst, windowFocus } = setup()
    const uriA = URI.file('/repo/a.ts')
    const mainGroup = groups.activeGroup
    const mainInput = inst.createInstance(FileEditorInput, uriA)
    mainGroup.openEditor(mainInput, { pinned: true, activate: true })
    const mainEditor = registerFileEditor(mainInput, mainGroup.id)

    const auxGroup = groups.createAuxiliaryPart({ activate: true }).activeGroup
    const auxInput = inst.createInstance(FileEditorInput, uriA)
    auxGroup.openEditor(auxInput, { pinned: true, activate: true })
    const auxEditor = registerFileEditor(auxInput, auxGroup.id)

    // Global creation order puts the main group first: the old search lands
    // there even though the user is working in the auxiliary window.
    expect(groups.groups[0]).toBe(mainGroup)
    expect(groups.activeGroup).toBe(auxGroup)

    // A cursor entry recorded before entries carried groupId.
    history.record({
      resource: uriA,
      selection: { startLine: 20, startColumn: 1, endLine: 20, endColumn: 1 },
    })
    history.record({
      resource: URI.file('/repo/b.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)

    expect(windowFocus.focusedGroups.at(-1)).toBe(auxGroup)
    expect(auxEditor.setSelection).toHaveBeenCalledWith({
      startLineNumber: 20,
      startColumn: 1,
      endLineNumber: 20,
      endColumn: 1,
    })
    expect(mainEditor.setSelection).not.toHaveBeenCalled()
  })

  it('prefers the recorded group over the active group for the same file', async () => {
    const { groups, history, inst, windowFocus } = setup()
    const uriA = URI.file('/repo/a.ts')
    const mainGroup = groups.activeGroup
    mainGroup.openEditor(inst.createInstance(FileEditorInput, uriA), {
      pinned: true,
      activate: true,
    })

    const auxGroup = groups.createAuxiliaryPart({ activate: true }).activeGroup
    auxGroup.openEditor(inst.createInstance(FileEditorInput, uriA), {
      pinned: true,
      activate: true,
    })
    expect(groups.activeGroup).toBe(auxGroup)

    history.record({ resource: uriA, groupId: mainGroup.id })
    history.record({ resource: URI.file('/repo/b.ts') })

    await runCommand(inst, GoBackAction, disposables)

    // The position was recorded in the main window; the recorded group wins.
    expect(windowFocus.focusedGroups.at(-1)).toBe(mainGroup)
  })

  it('reopens a closed live Diff and reveals only on its actual mount', async () => {
    const { groups, history, inst } = setup()
    const group = groups.activeGroup
    disposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: DiffEditorInput.TYPE_ID,
        componentKey: 'diff',
        deserialize: (data, accessor) => DiffEditorInput.deserialize(data, accessor),
      }),
    )
    const diff = createLiveDiff(inst, URI.file('/repo/a.ts'))
    group.openEditor(diff, { pinned: true })
    recordDiffJump(history, diff, group.id)
    group.closeEditor(diff)
    expect(diff.isDisposed).toBe(true)

    await runCommand(inst, GoBackAction, disposables)
    const reopened = group.activeEditor
    if (!(reopened instanceof DiffEditorInput)) throw new Error('expected the restored Diff')
    expect(reopened).not.toBe(diff)
    expect(reopened.id).toBe(diff.id)
    expect(reopened.modifiedEditable).toBe(true)
    expect(reopened.originalContent).toBe('before')
    const wrongMount = registerDiff(reopened, group.id + 1)
    expect(wrongMount).not.toHaveBeenCalled()
    const reveal = registerDiff(reopened, group.id)
    expect(reveal).toHaveBeenCalledWith(
      { startLineNumber: 7, startColumn: 3, endLineNumber: 7, endColumn: 9 },
      expect.anything(),
    )
    group.closeEditor(reopened)
    expect(reveal.mock.calls[0]?.[1].isDisposed).toBe(true)
  })

  it('does not reveal a Diff history selection if the tab was left before it mounted', async () => {
    const { groups, history, inst } = setup()
    const group = groups.activeGroup
    const diff = createLiveDiff(inst, URI.file('/repo/a.ts'))
    group.openEditor(diff, { pinned: true })
    recordDiffJump(history, diff, group.id)
    await runCommand(inst, GoBackAction, disposables)

    group.openEditor(inst.createInstance(FileEditorInput, URI.file('/repo/b.ts')))
    group.setActive(diff)
    const reveal = registerDiff(diff, group.id)
    expect(reveal).not.toHaveBeenCalled()
  })

  it('GoBack rebuilds a closed Swarm diff from its serialized snapshot', async () => {
    const { groups, history, inst } = setup()
    disposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: SwarmDiffEditorInput.TYPE_ID,
        componentKey: 'swarmDiff',
        deserialize: (data, accessor) => SwarmDiffEditorInput.deserialize(data, accessor),
      }),
    )
    const context: SwarmDiffContext = {
      reviewId: '101',
      depotFile: '//depot/branch_x/main/src/file.ts',
      displayPath: 'main/src/file.ts',
      localPath: 'X:/workspace/main/src/file.ts',
      leftVersion: 0,
      rightVersion: 2,
      leftChange: null,
      rightChange: '9001',
    }
    const diff = inst.createInstance(SwarmDiffEditorInput, context, 'before', 'after')
    history.record({
      resource: diff.resource,
      typeId: diff.typeId,
      serialized: diff.serialize(),
    })

    const current = inst.createInstance(FileEditorInput, URI.file('/repo/current.ts'))
    groups.activeGroup.openEditor(current, { pinned: true, activate: true })
    history.record({
      resource: URI.file('/repo/current.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)

    const active = groups.activeGroup.activeEditor
    expect(active).toBeInstanceOf(SwarmDiffEditorInput)
    const revived = active as SwarmDiffEditorInput
    expect(revived.context).toEqual(context)
    expect(revived.originalContent).toBe('before')
    expect(revived.modifiedContent).toBe('after')
  })

  it('does not fall back to FileEditorInput when a registered editor cannot deserialize', async () => {
    class NullDeserializeInput extends EditorInput {
      static readonly TYPE_ID = 'test.nullDeserialize'
      override get typeId(): string {
        return NullDeserializeInput.TYPE_ID
      }
      override get resource(): URI {
        return URI.from({ scheme: 'virtual-test', path: '/null' })
      }
      override getName(): string {
        return 'NullDeserialize'
      }
    }
    disposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: NullDeserializeInput.TYPE_ID,
        componentKey: 'test.nullDeserialize',
        deserialize: () => null,
      }),
    )
    const { groups, history, inst } = setup()
    const virtual = new NullDeserializeInput()
    history.record({
      resource: virtual.resource,
      typeId: virtual.typeId,
      serialized: {},
    })
    const current = inst.createInstance(FileEditorInput, URI.file('/repo/current.ts'))
    groups.activeGroup.openEditor(current, { pinned: true, activate: true })
    history.record({
      resource: URI.file('/repo/current.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)

    // No blank `virtual-test:` FileEditorInput was created; the current editor stays.
    expect(groups.activeGroup.editors).toHaveLength(1)
    expect(groups.activeGroup.activeEditor).toBe(current)
  })

  it('skips an editor entry whose provider has no deserialize and lands below it', async () => {
    class NoHookInput extends EditorInput {
      static readonly TYPE_ID = 'test.noHook'
      override get typeId(): string {
        return NoHookInput.TYPE_ID
      }
      override get resource(): URI {
        return URI.from({ scheme: 'merge-test', path: '/no-hook' })
      }
      override getName(): string {
        return 'NoHook'
      }
    }
    disposables.push(
      EditorRegistry.registerEditorProvider({
        typeId: NoHookInput.TYPE_ID,
        componentKey: 'test.noHook',
        // No deserialize: history navigation must treat it as stale.
      }),
    )
    const { groups, history, inst } = setup()
    const older = inst.createInstance(FileEditorInput, URI.file('/repo/older.ts'))
    groups.activeGroup.openEditor(older, { pinned: true, activate: true })
    history.record({
      resource: URI.file('/repo/older.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })
    const stale = new NoHookInput()
    history.record({
      resource: stale.resource,
      typeId: stale.typeId,
      serialized: {},
    })
    const current = inst.createInstance(FileEditorInput, URI.file('/repo/current.ts'))
    groups.activeGroup.openEditor(current, { pinned: true, activate: true })
    history.record({
      resource: URI.file('/repo/current.ts'),
      selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    })

    await runCommand(inst, GoBackAction, disposables)

    expect(groups.activeGroup.activeEditor).toBe(older)
    // The stale entry is dropped, not moved into the forward stack.
    const forwards = history.getForwardStack().filter((e): e is IHistoryEntry => e.kind !== 'view')
    expect(forwards).toHaveLength(1)
    expect(forwards[0]?.resource.toString()).toBe(URI.file('/repo/current.ts').toString())
  })

  it('calls settleNavigation with the entry resource once the reveal completes', async () => {
    const settleNavigation = vi.fn()
    const uriA = URI.file('/repo/a.ts')
    const entry: IHistoryEntry = {
      resource: uriA,
      selection: { startLine: 12, startColumn: 4, endLine: 12, endColumn: 9 },
      timestamp: 1,
    }
    const history = {
      _serviceBrand: undefined,
      onDidChange: () => ({ dispose: () => {} }),
      onWillNavigate: () => ({ dispose: () => {} }),
      record: () => {},
      updateCurrent: () => {},
      goBack: () => entry,
      goForward: () => undefined,
      settleNavigation,
      canGoBack: () => true,
      canGoForward: () => false,
      getBackStack: () => [entry],
      getForwardStack: () => [],
      clear: () => {},
    } as unknown as IHistoryService
    const { groups, inst } = setup(history)
    const inputA = inst.createInstance(FileEditorInput, uriA)
    groups.activeGroup.openEditor(inputA, { pinned: true, activate: true })
    // A mounted Monaco instance so the reveal resolves immediately.
    FileEditorRegistry.register(
      inputA,
      {
        setSelection: vi.fn(),
        revealRangeInCenterIfOutsideViewport: vi.fn(),
        focus: vi.fn(),
      } as never,
      groups.activeGroup.id,
    )

    await runCommand(inst, GoBackAction, disposables)
    expect(groups.activeGroup.activeEditor).toBe(inputA)

    // The reveal is fire-and-forget: settle lands on a later task.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settleNavigation).toHaveBeenCalledTimes(1)
    expect(settleNavigation).toHaveBeenCalledWith(uriA)
  })

  describe('view entries', () => {
    const EXPLORER = 'workbench.view.explorer.tree'
    const SEARCH = 'workbench.view.search.results'

    function setupWithViews(available: readonly string[]) {
      const ctx = setup()
      const focusView = vi.fn(async () => true)
      ctx.services.set(ILayoutService, { focusView } as unknown as ILayoutService)
      ctx.services.set(IViewDescriptorService, {
        getViewContainerByViewId: (id: string) =>
          available.includes(id) ? { id: `container:${id}` } : null,
        getViewsByContainer: (containerId: string) =>
          available.filter((id) => `container:${id}` === containerId).map((id) => ({ id })),
      } as unknown as IViewDescriptorService)
      return { ...ctx, focusView }
    }

    function openRecorded(ctx: ReturnType<typeof setup>, name: string): FileEditorInput {
      const uri = URI.file(`/repo/${name}.ts`)
      const input = ctx.inst.createInstance(FileEditorInput, uri)
      ctx.groups.activeGroup.openEditor(input, { pinned: true, activate: true })
      ctx.history.record({
        resource: uri,
        selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      })
      return input
    }

    it('GoForward onto a view entry focuses the view', async () => {
      const ctx = setupWithViews([EXPLORER])
      openRecorded(ctx, 'a')
      ctx.history.recordView(EXPLORER)
      await runCommand(ctx.inst, GoBackAction, disposables)
      expect(ctx.focusView).not.toHaveBeenCalled()

      await runCommand(ctx.inst, GoForwardAction, disposables)
      expect(ctx.focusView).toHaveBeenCalledWith(EXPLORER, { source: 'command' })
    })

    it('GoBack skips a view that can no longer be focused and lands on the editor below', async () => {
      const ctx = setupWithViews([EXPLORER])
      const a = openRecorded(ctx, 'a')
      ctx.history.recordView(SEARCH)
      openRecorded(ctx, 'b')

      await runCommand(ctx.inst, GoBackAction, disposables)
      expect(ctx.focusView).not.toHaveBeenCalled()
      expect(ctx.groups.activeGroup.activeEditor).toBe(a)
      expect(ctx.history.getForwardStack().map((e) => e.kind ?? 'editor')).toEqual(['editor'])
    })

    it('a count steps across a view entry', async () => {
      const ctx = setupWithViews([EXPLORER])
      const a = openRecorded(ctx, 'a')
      ctx.history.recordView(EXPLORER)
      openRecorded(ctx, 'b')

      await runCommand(ctx.inst, GoBackAction, disposables, { count: 2 })
      expect(ctx.focusView).not.toHaveBeenCalled()
      expect(ctx.groups.activeGroup.activeEditor).toBe(a)
    })
  })
})
