import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CommandsRegistry,
  ContextKeyService,
  Emitter,
  GroupDirection,
  IContextKeyService,
  IEditorGroupsService,
  IEditorService,
  IFileService,
  IInstantiationService,
  IUriIdentityService,
  IWorkspaceService,
  InstantiationService,
  KeybindingsRegistry,
  MenuId,
  ServiceCollection,
  URI,
  registerAction2,
  type ContextKeyValue,
  type IEditorInput,
  type IWorkspace,
  type IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import {
  ChangesReviewNextChangeAction,
  ChangesReviewPreviousChangeAction,
  ClosePendingDiffAction,
  GoToNextDifferenceAction,
  GoToPreviousDifferenceAction,
  OpenChangesReviewAction,
  OpenDiffAction,
  OpenDiffSourceFileAction,
  OpenPendingDiffAction,
  OpenScmGroupReviewAction,
  OpenTextSnapshotAction,
  OpenWebviewDiffAction,
  type ClosePendingDiffPayload,
  type OpenDiffPayload,
  type OpenPendingDiffPayload,
  type OpenTextSnapshotPayload,
} from '../diffActions.js'
import {
  ChangesReviewEditorInput,
  ChangesReviewViewRegistry,
} from '../../services/editor/ChangesReviewEditorInput.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import { DiffEditorInput } from '../../services/editor/DiffEditorInput.js'
import { DiffEditorRegistry } from '../../services/editor/DiffEditorRegistry.js'
import { FileEditorInput } from '../../services/editor/FileEditorInput.js'
import { TextSnapshotInput } from '../../services/editor/TextSnapshotInput.js'
import { WebviewDiffInput } from '../../services/editor/WebviewDiffInput.js'
import { IWindowFocusService } from '../../services/windows/windowFocusService.js'
import { FakeWindowFocusService } from '../../services/windows/testing/fakeWindowFocusService.js'
import {
  IAuxiliaryEditorWindowService,
  type OpenEditorInNewWindowOptions,
  type OpenEditorInNewWindowResult,
} from '../../services/windows/auxiliaryEditorWindowService.js'
import {
  IPendingActivityService,
  type PendingActivitySpec,
} from '../../services/pending/pendingActivityService.js'

vi.mock('../../services/editor/editorFocus.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/editor/editorFocus.js')>()),
  focusEditorInput: vi.fn(() => true),
}))

class FakeAuxiliaryEditorWindowService {
  declare readonly _serviceBrand: undefined
  readonly calls: Array<{
    editor: unknown
    options: OpenEditorInNewWindowOptions | undefined
  }> = []
  fail = false

  constructor(private readonly _groups: EditorGroupsService) {}

  async openEditorInNewWindow(
    editor: never,
    options?: OpenEditorInNewWindowOptions,
  ): Promise<OpenEditorInNewWindowResult> {
    this.calls.push({ editor, options })
    if (this.fail) return { ok: false, reason: 'error' }
    return {
      ok: true,
      window: { part: { activeGroup: this._groups.activeGroup } } as never,
      editor,
    }
  }
}

function makeWorkspaceService(folder?: URI): IWorkspaceServiceType {
  const current: IWorkspace | null = folder ? { folder, name: 'workspace' } : null
  return {
    _serviceBrand: undefined,
    current,
    recent: [],
    onDidChangeWorkspace: new Emitter<IWorkspace | null>().event,
    onDidChangeRecent: new Emitter<readonly []>().event,
    whenReady: Promise.resolve(),
    async openFolder() {},
    async closeFolder() {},
    async removeRecent() {},
    async clearRecent() {},
  } as IWorkspaceServiceType
}

class FakePendingActivityService {
  declare readonly _serviceBrand: undefined
  readonly onDidChange = new Emitter<string>().event
  readonly begins: PendingActivitySpec[] = []
  readonly ended: string[] = []

  getPending(): undefined {
    return undefined
  }

  run(): never {
    throw new Error('not used')
  }

  begin(spec: PendingActivitySpec): void {
    this.begins.push(spec)
  }

  end(key: string): void {
    this.ended.push(key)
  }
}

function buildServices(
  groups: EditorGroupsService,
  folder?: URI,
  pending?: FakePendingActivityService,
): InstantiationService & { aux: FakeAuxiliaryEditorWindowService; focus: FakeWindowFocusService } {
  const services = new ServiceCollection()
  services.set(IEditorGroupsService, groups)
  services.set(IWorkspaceService, makeWorkspaceService(folder))
  services.set(IFileService, {} as never)
  services.set(IContextKeyService, new ContextKeyService())
  const focus = new FakeWindowFocusService()
  services.set(IWindowFocusService, focus as never)
  services.set(IUriIdentityService, {
    isEqual: (a: URI, b: URI) => a.toString() === b.toString(),
  } as never)
  const aux = new FakeAuxiliaryEditorWindowService(groups)
  services.set(IAuxiliaryEditorWindowService, aux as never)
  if (pending) services.set(IPendingActivityService, pending as unknown as IPendingActivityService)
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst)
  return Object.assign(inst, { aux, focus })
}

function payload(overrides?: Partial<OpenDiffPayload>): OpenDiffPayload {
  return {
    title: 'a.txt',
    originalUri: 'file:///ws/a.txt',
    original: 'before',
    modified: 'after',
    ...overrides,
  }
}

function runOpenDiff(inst: InstantiationService, p: OpenDiffPayload): void {
  const cmd = CommandsRegistry.getCommand(OpenDiffAction.ID)!
  inst.invokeFunction((accessor) => cmd.handler(accessor, p))
}

function runOpenWebviewDiff(inst: InstantiationService, overrides?: Record<string, unknown>): void {
  const cmd = CommandsRegistry.getCommand(OpenWebviewDiffAction.ID)!
  inst.invokeFunction((accessor) =>
    cmd.handler(accessor, {
      viewType: 'test.diff',
      title: 'a.xlsx',
      leftUri: 'file:///ws/a.xlsx',
      rightUri: 'file:///ws/a.xlsx',
      leftBase64: btoa('left'),
      rightBase64: btoa('right'),
      ...overrides,
    }),
  )
}

describe('OpenDiffAction — lock-aware routing', () => {
  const disposables: Array<{ dispose(): void }> = []

  beforeEach(() => {
    disposables.push(registerAction2(OpenDiffAction))
    disposables.push(registerAction2(OpenWebviewDiffAction))
  })

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
  })

  it('opens into the active group when it is unlocked', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    expect(groups.activeGroup.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
  })

  it('routes a new diff to the unlocked group when the active group is locked', () => {
    const groups = new EditorGroupsService()
    const locked = groups.activeGroup
    const unlocked = groups.addGroup(locked, GroupDirection.Right)
    groups.activateGroup(locked)
    locked.lock(true)

    const inst = buildServices(groups)
    runOpenDiff(inst, payload())

    expect(locked.editors).toHaveLength(0)
    expect(unlocked.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
    expect(groups.activeGroup).toBe(unlocked)
  })

  it('creates a fresh group when every group is locked', () => {
    const groups = new EditorGroupsService()
    groups.activeGroup.lock(true)

    const inst = buildServices(groups)
    runOpenDiff(inst, payload())

    expect(groups.count).toBe(2)
    const target = groups.activeGroup
    expect(target.isLocked).toBe(false)
    expect(target.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
  })

  it('reuses an already-open diff in the active group even when it is locked', () => {
    const groups = new EditorGroupsService()
    const locked = groups.activeGroup
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    expect(locked.editors).toHaveLength(1)

    locked.lock(true)
    runOpenDiff(inst, payload({ modified: 'after-2' }))

    expect(locked.editors).toHaveLength(1)
    expect(groups.count).toBe(1)
    expect(locked.activeEditor?.id).toBe('diff:file:///ws/a.txt')
  })

  it('clears the session-change origin when an external diff reuses the tab', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    const input = groups.activeGroup.editors[0] as DiffEditorInput
    input.setTracksSessionChanges(true)

    runOpenDiff(inst, payload({ modified: 'after-2' }))

    expect(input.tracksSessionChanges).toBe(false)
    expect(input.modifiedContent).toBe('after-2')
  })

  it('reveals an already-open diff by focusing its group and window', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    inst.focus.focusedGroups.length = 0

    runOpenDiff(inst, payload({ modified: 'after-2' }))

    expect(inst.focus.focusedGroups).toEqual([groups.activeGroup])
  })

  it('does not focus the group when reusing a diff as a preserveFocus preview', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    inst.focus.focusedGroups.length = 0

    runOpenDiff(inst, payload({ modified: 'after-2', preserveFocus: true }))

    expect(inst.focus.focusedGroups).toHaveLength(0)
  })

  it('opens a diff into the group named by groupId', () => {
    const groups = new EditorGroupsService()
    const aux = groups.createAuxiliaryPart({ activate: false })
    const inst = buildServices(groups)

    runOpenDiff(inst, payload({ groupId: aux.activeGroup.id }))

    expect(aux.activeGroup.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
    expect(groups.mainPart.activeGroup.editors).toHaveLength(0)
  })

  it('does not activate the routed group when preserveFocus is set (SCM space-preview)', () => {
    const groups = new EditorGroupsService()
    const locked = groups.activeGroup
    const unlocked = groups.addGroup(locked, GroupDirection.Right)
    groups.activateGroup(locked)
    locked.lock(true)

    const inst = buildServices(groups)
    runOpenDiff(inst, payload({ preserveFocus: true }))

    expect(unlocked.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
    expect(groups.activeGroup).toBe(locked)
  })

  it('routes a new webview diff away from a locked active group', () => {
    const groups = new EditorGroupsService()
    const locked = groups.activeGroup
    const unlocked = groups.addGroup(locked, GroupDirection.Right)
    groups.activateGroup(locked)
    locked.lock(true)

    const inst = buildServices(groups)
    const cmd = CommandsRegistry.getCommand(OpenWebviewDiffAction.ID)!
    inst.invokeFunction((accessor) =>
      cmd.handler(accessor, {
        viewType: 'test.diff',
        title: 'a.xlsx',
        leftUri: 'file:///ws/a.xlsx',
        rightUri: 'file:///ws/a.xlsx',
        leftBase64: btoa('left'),
        rightBase64: btoa('right'),
      }),
    )

    expect(locked.editors).toHaveLength(0)
    expect(unlocked.editors).toHaveLength(1)
    expect(groups.activeGroup).toBe(unlocked)
  })

  const remoteFolder = () => URI.parse('remote-ssh://ws/home/dev')

  it('leaves a file:// URI unchanged in a local workspace', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups, URI.file('/ws'))
    runOpenDiff(inst, payload({ originalUri: 'file:///ws/a.txt', openableUri: 'file:///ws/a.txt' }))
    expect(groups.activeGroup.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
  })

  it('re-attaches the workspace authority to a file:// URI in a remote workspace', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups, remoteFolder())
    runOpenDiff(
      inst,
      payload({ originalUri: 'file:///home/x/a.txt', openableUri: 'file:///home/x/a.txt' }),
    )
    const input = groups.activeGroup.editors.find((e) => e instanceof DiffEditorInput)
    expect(input).toBeInstanceOf(DiffEditorInput)
    expect((input as DiffEditorInput).originalUri.toString()).toBe('remote-ssh://ws/home/x/a.txt')
    expect((input as DiffEditorInput).openableResource?.toString()).toBe(
      'remote-ssh://ws/home/x/a.txt',
    )
    expect(input?.id).toBe('diff:remote-ssh://ws/home/x/a.txt')
  })

  it('leaves an already-remote-ssh URI unchanged in a remote workspace', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups, remoteFolder())
    runOpenDiff(inst, payload({ originalUri: 'remote-ssh://ws/home/x/a.txt' }))
    expect(groups.activeGroup.editors.map((e) => e.id)).toContain(
      'diff:remote-ssh://ws/home/x/a.txt',
    )
  })

  it('re-attaches both webview diff sides to the remote workspace authority', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups, remoteFolder())
    const cmd = CommandsRegistry.getCommand(OpenWebviewDiffAction.ID)!
    inst.invokeFunction((accessor) =>
      cmd.handler(accessor, {
        viewType: 'test.diff',
        title: 'a.xlsx',
        leftUri: 'file:///home/x/a.xlsx',
        rightUri: 'file:///home/x/a.xlsx',
        leftBase64: btoa('left'),
        rightBase64: btoa('right'),
      }),
    )
    const input = groups.activeGroup.editors.find((e) => e instanceof WebviewDiffInput)
    expect(input).toBeInstanceOf(WebviewDiffInput)
    expect((input as WebviewDiffInput).leftUri.toString()).toBe('remote-ssh://ws/home/x/a.xlsx')
    expect((input as WebviewDiffInput).rightUri.toString()).toBe('remote-ssh://ws/home/x/a.xlsx')
  })
})

describe('OpenDiffAction — targeted opens', () => {
  const disposables: Array<{ dispose(): void }> = []

  beforeEach(() => {
    disposables.push(registerAction2(OpenDiffAction))
    disposables.push(registerAction2(OpenWebviewDiffAction))
  })

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    DiffEditorRegistry._resetForTests()
  })

  it('opens a side diff in a new side group without touching the active group', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const active = groups.activeGroup

    runOpenDiff(inst, payload({ openTarget: 'side' }))

    expect(groups.count).toBe(2)
    const side = groups.groups.find((g) => g !== active)!
    expect(side.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
    expect(active.editors).toHaveLength(0)
    expect(groups.activeGroup).toBe(side)
  })

  it('reuses and reveals an existing diff already in the side group', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const active = groups.activeGroup

    runOpenDiff(inst, payload({ openTarget: 'side' }))
    const side = groups.activeGroup
    groups.activateGroup(active)
    inst.focus.focusedGroups.length = 0
    runOpenDiff(inst, payload({ openTarget: 'side', modified: 'after-2' }))

    expect(groups.count).toBe(2)
    expect(side.editors).toHaveLength(1)
    expect(side.editors[0]?.id).toBe('diff:file:///ws/a.txt')
    expect(inst.focus.focusedGroups).toEqual([side])
  })

  it('clears the session-change origin when the side group reuses the tab', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const active = groups.activeGroup

    runOpenDiff(inst, payload({ openTarget: 'side' }))
    const side = groups.activeGroup
    groups.activateGroup(active)
    const input = side.editors[0] as DiffEditorInput
    input.setTracksSessionChanges(true)

    runOpenDiff(inst, payload({ openTarget: 'side', modified: 'after-2' }))

    expect(side.editors).toHaveLength(1)
    expect(input.tracksSessionChanges).toBe(false)
    expect(input.modifiedContent).toBe('after-2')
  })

  it('opens a fresh diff in an auxiliary window', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)

    runOpenDiff(inst, payload({ openTarget: 'newWindow', pinned: true }))

    expect(inst.aux.calls).toHaveLength(1)
    expect(inst.aux.calls[0]!.options).toMatchObject({ mode: 'open', pinned: true })
    expect(groups.count).toBe(1)
  })

  it('falls back to the default path when the auxiliary window fails', async () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    inst.aux.fail = true

    runOpenDiff(inst, payload({ openTarget: 'newWindow' }))
    await vi.waitFor(() => {
      expect(groups.activeGroup.editors.map((e) => e.id)).toContain('diff:file:///ws/a.txt')
    })
  })

  it('reveals an existing diff when the new-window fallback runs after run() returned', async () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenDiff(inst, payload())
    const group = groups.activeGroup
    inst.focus.focusedGroups.length = 0
    inst.aux.fail = true

    // The async fallback runs after `run()` returned; revealing the existing
    // tab must not go through the already-expired ServicesAccessor.
    runOpenDiff(inst, payload({ openTarget: 'newWindow', modified: 'after-2' }))

    await vi.waitFor(() => expect(inst.focus.focusedGroups).toEqual([group]))
    expect(group.editors).toHaveLength(1)
  })

  it('reveals an existing webview diff when the new-window fallback runs after run() returned', async () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    runOpenWebviewDiff(inst)
    const group = groups.activeGroup
    inst.focus.focusedGroups.length = 0
    inst.aux.fail = true

    runOpenWebviewDiff(inst, { openTarget: 'newWindow' })

    await vi.waitFor(() => expect(inst.focus.focusedGroups).toEqual([group]))
    expect(group.editors).toHaveLength(1)
  })

  it('reuses and reveals an existing webview diff in the side group', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const active = groups.activeGroup

    runOpenWebviewDiff(inst, { openTarget: 'side' })
    const side = groups.activeGroup
    groups.activateGroup(active)
    inst.focus.focusedGroups.length = 0

    runOpenWebviewDiff(inst, { openTarget: 'side' })

    expect(groups.count).toBe(2)
    expect(side.editors).toHaveLength(1)
    expect(inst.focus.focusedGroups).toEqual([side])
  })

  it('opens a webview diff to the side with a fresh input', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const cmd = CommandsRegistry.getCommand(OpenWebviewDiffAction.ID)!

    inst.invokeFunction((accessor) =>
      cmd.handler(accessor, {
        viewType: 'test.diff',
        title: 'a.xlsx',
        leftUri: 'file:///ws/a.xlsx',
        rightUri: 'file:///ws/a.xlsx',
        leftBase64: btoa('left'),
        rightBase64: btoa('right'),
        openTarget: 'side',
      }),
    )

    expect(groups.count).toBe(2)
    const side = groups.groups[1]!
    expect(side.editors[0]).toBeInstanceOf(WebviewDiffInput)
  })
})

describe('two-phase diff opens', () => {
  const disposables: Array<{ dispose(): void }> = []
  const left = URI.file('/ws/a.txt')
  const right = URI.file('/ws/b.txt')
  const crossFileId = `diff:${left.toString()}↔${right.toString()}`
  const crossPendingKey = `diff-pending:${crossFileId}`

  function runOpenPendingDiff(
    inst: InstantiationService,
    p: Partial<OpenPendingDiffPayload>,
    singleFile = false,
  ): void {
    const cmd = CommandsRegistry.getCommand(OpenPendingDiffAction.ID)!
    inst.invokeFunction((accessor) =>
      cmd.handler(accessor, {
        title: 'a.txt ↔ b.txt',
        originalUri: left.toString(),
        ...(singleFile ? {} : { modifiedUri: right.toString() }),
        pinned: true,
        ...p,
      }),
    )
  }

  function runClosePendingDiff(
    inst: InstantiationService,
    p: Partial<ClosePendingDiffPayload>,
  ): void {
    const cmd = CommandsRegistry.getCommand(ClosePendingDiffAction.ID)!
    inst.invokeFunction((accessor) => cmd.handler(accessor, { originalUri: left.toString(), ...p }))
  }

  beforeEach(() => {
    disposables.push(
      registerAction2(OpenDiffAction),
      registerAction2(OpenPendingDiffAction),
      registerAction2(ClosePendingDiffAction),
    )
  })

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    DiffEditorRegistry._resetForTests()
  })

  it('uses the cross-file identity for the pending surface and the filled tab', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)

    runOpenPendingDiff(inst, {})

    expect(pending.begins).toHaveLength(1)
    expect(pending.begins[0]?.key).toBe(crossPendingKey)
    expect(pending.begins[0]?.surfaces).toEqual([`tab:${crossFileId}`, `pane:${crossFileId}`])
    expect(groups.activeGroup.editors.map((e) => e.id)).toEqual([crossFileId])

    runOpenDiff(
      inst,
      payload({
        originalUri: left.toString(),
        modifiedUri: right.toString(),
        original: 'A',
        modified: 'B',
      }),
    )

    expect(groups.activeGroup.editors).toHaveLength(1)
    const diff = groups.activeGroup.editors[0] as DiffEditorInput
    expect(diff.id).toBe(crossFileId)
    expect(diff.originalContent).toBe('A')
    expect(diff.modifiedContent).toBe('B')
    expect(pending.ended).toContain(crossPendingKey)
  })

  it('closes only the cross-file placeholder, leaving a same-file diff open', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    runOpenDiff(inst, payload({ pinned: true }))
    const singleFile = groups.activeGroup.editors[0]

    runOpenPendingDiff(inst, {})
    expect(groups.activeGroup.editors).toHaveLength(2)

    runClosePendingDiff(inst, { modifiedUri: right.toString(), errorMessage: 'failed' })

    expect(groups.activeGroup.editors).toEqual([singleFile])
    expect(pending.ended).toContain(crossPendingKey)
  })

  it('closes the placeholder created by phase 1 on failure', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)

    runOpenPendingDiff(inst, {})
    expect(groups.activeGroup.editors).toHaveLength(1)

    runClosePendingDiff(inst, { modifiedUri: right.toString(), errorMessage: 'failed' })

    expect(groups.activeGroup.editors).toHaveLength(0)
    expect(pending.ended).toContain(crossPendingKey)
  })

  it('side two-phase open reuses the placeholder group instead of creating another split', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    const active = groups.activeGroup

    runOpenPendingDiff(inst, { openTarget: 'side' })
    expect(groups.count).toBe(2)
    const side = groups.groups.find((g) => g !== active)!
    expect(side.editors).toHaveLength(1)
    const placeholder = side.editors[0] as DiffEditorInput

    runOpenDiff(
      inst,
      payload({
        originalUri: left.toString(),
        modifiedUri: right.toString(),
        original: 'A',
        modified: 'B',
        openTarget: 'side',
      }),
    )

    expect(groups.count).toBe(2)
    expect(side.editors).toEqual([placeholder])
    expect(placeholder.modifiedContent).toBe('B')
    expect(pending.ended).toContain(crossPendingKey)
  })

  it('side pending open does not reuse an existing tab from another group', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    const active = groups.activeGroup

    runOpenDiff(
      inst,
      payload({
        originalUri: left.toString(),
        modifiedUri: right.toString(),
        original: 'A',
        modified: 'B',
        pinned: true,
      }),
    )
    const existing = active.editors[0]

    runOpenPendingDiff(inst, { openTarget: 'side' })

    expect(groups.count).toBe(2)
    const side = groups.groups.find((g) => g !== active)!
    expect(active.editors).toEqual([existing])
    expect(side.editors).toHaveLength(1)
    expect(side.editors[0]).not.toBe(existing)

    runOpenDiff(
      inst,
      payload({
        originalUri: left.toString(),
        modifiedUri: right.toString(),
        original: 'A2',
        modified: 'B2',
        openTarget: 'side',
      }),
    )

    expect(groups.count).toBe(2)
    expect(side.editors).toHaveLength(1)
    expect((side.editors[0] as DiffEditorInput).modifiedContent).toBe('B2')
    expect((existing as DiffEditorInput).modifiedContent).toBe('B')
  })

  it('does not close a reused existing diff when phase 2 fails', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    runOpenDiff(inst, payload({ pinned: true, modified: 'live-edit' }))
    const existing = groups.activeGroup.editors[0]

    runOpenPendingDiff(inst, {}, true)
    expect(groups.activeGroup.editors).toEqual([existing])

    runClosePendingDiff(inst, { errorMessage: 'failed' })

    expect(groups.activeGroup.editors).toEqual([existing])
    expect(pending.ended).toContain(`diff-pending:diff:${left.toString()}`)
  })

  it('updates a reused existing diff in place on phase 2', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    runOpenDiff(inst, payload({ pinned: true, modified: 'old' }))
    const existing = groups.activeGroup.editors[0] as DiffEditorInput

    runOpenPendingDiff(inst, {}, true)
    runOpenDiff(inst, payload({ modified: 'new' }))

    expect(groups.activeGroup.editors).toEqual([existing])
    expect(existing.modifiedContent).toBe('new')
    expect(pending.ended).toContain(`diff-pending:diff:${left.toString()}`)
  })

  it('closes nothing without a pending open state', () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)
    runOpenDiff(inst, payload({ pinned: true }))
    const existing = groups.activeGroup.editors[0]

    runClosePendingDiff(inst, {})

    expect(groups.activeGroup.editors).toEqual([existing])
  })

  it('newWindow pending open creates no placeholder tab and clears state on openDiff', async () => {
    const groups = new EditorGroupsService()
    const pending = new FakePendingActivityService()
    const inst = buildServices(groups, undefined, pending)

    runOpenPendingDiff(inst, { openTarget: 'newWindow' })

    expect(groups.count).toBe(1)
    expect(groups.activeGroup.editors).toHaveLength(0)
    expect(pending.begins).toHaveLength(1)

    runOpenDiff(
      inst,
      payload({
        originalUri: left.toString(),
        modifiedUri: right.toString(),
        openTarget: 'newWindow',
        pinned: true,
      }),
    )

    await vi.waitFor(() => expect(pending.ended).toContain(crossPendingKey))
    expect(inst.aux.calls).toHaveLength(1)
    expect(groups.activeGroup.editors).toHaveLength(0)
    expect(groups.count).toBe(1)
  })
})

// A diff's title-bar buttons carry `{ groupId }`. They must act on the diff in
// that group even when another split is active.
describe('diff title actions follow the { groupId } of a non-active group', () => {
  const disposables: Array<{ dispose(): void }> = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    DiffEditorRegistry._resetForTests()
  })

  function twoGroups() {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const g1 = groups.activeGroup
    const resource = URI.file('/ws/a.txt')
    const diff = inst.createInstance(
      DiffEditorInput,
      resource,
      'before',
      'after',
      undefined,
      resource,
      false,
    )
    g1.openEditor(diff, { activate: true, pinned: true })
    const g2 = groups.addGroup(g1, GroupDirection.Right)
    const other = inst.createInstance(FileEditorInput, URI.file('/ws/b.txt'))
    g2.openEditor(other, { activate: true, pinned: true })
    groups.activateGroup(g2)
    return { groups, inst, g1, g2, diff, other, resource }
  }

  it('Open File opens the source in the named group', () => {
    const { inst, g1, g2, other, resource } = twoGroups()
    disposables.push(registerAction2(OpenDiffSourceFileAction))

    inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(OpenDiffSourceFileAction.ID)!.handler(accessor, {
        groupId: g1.id,
      }),
    )

    const opened = g1.editors.find(
      (e) => e instanceof FileEditorInput && e.resource?.toString() === resource.toString(),
    )
    expect(opened).toBeDefined()
    expect(g2.editors).toEqual([other])
  })

  it('Go to Next Difference drives the named group diff editor', () => {
    const { inst, g1, g2, diff, other } = twoGroups()
    const calls: string[] = []
    DiffEditorRegistry.register(
      diff,
      { goToDiff: (target: string) => calls.push(target) } as never,
      g1.id,
    )
    disposables.push(registerAction2(GoToNextDifferenceAction))

    inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(GoToNextDifferenceAction.ID)!.handler(accessor, {
        groupId: g1.id,
      }),
    )

    expect(calls).toEqual(['next'])
    expect(g2.editors).toEqual([other])
  })

  it('navigates the open-target diff when focus is on a plain file in another part', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    const resource = URI.file('/ws/a.txt')
    const diff = inst.createInstance(
      DiffEditorInput,
      resource,
      'before',
      'after',
      undefined,
      resource,
      false,
    )
    const auxPart = groups.createAuxiliaryPart({ activate: false })
    const auxGroup = auxPart.activeGroup
    auxGroup.openEditor(diff, { activate: true, pinned: true })
    // Cross-window preview state: the auxiliary part is the open target while
    // the main part owns keyboard focus.
    groups.activatePart(auxPart, { preserveFocus: true, updateOpenTarget: true })
    const mainGroup = groups.mainPart.activeGroup
    mainGroup.openEditor(inst.createInstance(FileEditorInput, URI.file('/ws/b.txt')), {
      activate: true,
      pinned: true,
    })
    groups.activatePart(groups.mainPart, { preserveFocus: true, updateOpenTarget: false })

    const calls: string[] = []
    DiffEditorRegistry.register(
      diff,
      { goToDiff: (target: string) => calls.push(target) } as never,
      auxGroup.id,
    )
    disposables.push(registerAction2(GoToNextDifferenceAction))

    // Vim passes `{ count }`; it is not an explicit tab target.
    inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(GoToNextDifferenceAction.ID)!.handler(accessor, { count: 1 }),
    )

    expect(calls).toEqual(['next'])
    expect(groups.activeGroup.activeEditor).not.toBe(diff)
  })

  it('binds both navigation keys behind textCompareEditorVisible', () => {
    expect(new GoToNextDifferenceAction().desc).toMatchObject({
      precondition: 'textCompareEditorVisible',
      keybinding: [{ primary: 'alt+f5' }, { primary: 'alt+pagedown' }],
      menu: [
        {
          id: MenuId.EditorTitle,
          group: 'navigation',
          order: 3,
          when: 'textCompareEditorVisible',
        },
      ],
    })
    expect(new GoToPreviousDifferenceAction().desc).toMatchObject({
      precondition: 'textCompareEditorVisible',
      keybinding: [{ primary: 'shift+alt+f5' }, { primary: 'alt+pageup' }],
      menu: [
        {
          id: MenuId.EditorTitle,
          group: 'navigation',
          order: 2,
          when: 'textCompareEditorVisible',
        },
      ],
    })
  })
})

describe('OpenTextSnapshotAction', () => {
  const disposables: Array<{ dispose(): void }> = []

  function snapshotPayload(overrides?: Partial<OpenTextSnapshotPayload>): OpenTextSnapshotPayload {
    return {
      title: 'a.ts (abc1234)',
      content: 'export const a = 1\n',
      fileName: 'src/a.ts',
      key: 'git-graph:root:abc1234:src/a.ts',
      ...overrides,
    }
  }

  function runOpenSnapshot(inst: InstantiationService, p: OpenTextSnapshotPayload): void {
    const cmd = CommandsRegistry.getCommand(OpenTextSnapshotAction.ID)!
    inst.invokeFunction((accessor) => cmd.handler(accessor, p))
  }

  beforeEach(() => {
    disposables.push(registerAction2(OpenTextSnapshotAction))
  })

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
  })

  it('opens a read-only snapshot into the active group', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)

    runOpenSnapshot(inst, snapshotPayload())

    const input = groups.activeGroup.editors[0]
    expect(input).toBeInstanceOf(TextSnapshotInput)
    expect(input?.id).toBe('textSnapshot:git-graph:root:abc1234:src/a.ts')
    expect((input as TextSnapshotInput).isReadonly).toBe(true)
  })

  it('reuses the same tab for the same key and refreshes its content', async () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)

    runOpenSnapshot(inst, snapshotPayload())
    runOpenSnapshot(inst, snapshotPayload({ content: 'export const a = 2\n' }))

    expect(groups.activeGroup.editors).toHaveLength(1)
    expect(await (groups.activeGroup.editors[0] as TextSnapshotInput).resolve()).toBe(
      'export const a = 2\n',
    )
  })

  it('keeps different versions of the same file as separate tabs', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)

    // Pinned: two previews would share the preview slot and replace each other.
    runOpenSnapshot(inst, snapshotPayload({ pinned: true }))
    runOpenSnapshot(
      inst,
      snapshotPayload({ title: 'a.ts (def5678)', key: 'other-key', pinned: true }),
    )

    expect(groups.activeGroup.editors).toHaveLength(2)
  })

  it('routes to an unlocked group when the active group is locked', () => {
    const groups = new EditorGroupsService()
    const locked = groups.activeGroup
    const unlocked = groups.addGroup(locked, GroupDirection.Right)
    groups.activateGroup(locked)
    locked.lock(true)

    const inst = buildServices(groups)
    runOpenSnapshot(inst, snapshotPayload())

    expect(locked.editors).toHaveLength(0)
    expect(unlocked.editors).toHaveLength(1)
  })

  it('opens to the side without replacing the active tab', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)

    runOpenSnapshot(inst, snapshotPayload({ openTarget: 'side' }))

    expect(groups.count).toBe(2)
  })

  it('falls back to the default open when the new-window open fails', async () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    inst.aux.fail = true

    runOpenSnapshot(inst, snapshotPayload({ openTarget: 'newWindow' }))

    await vi.waitFor(() => {
      expect(groups.activeGroup.editors[0]).toBeInstanceOf(TextSnapshotInput)
    })
  })

  it('does not focus the group for a preserveFocus preview', () => {
    const groups = new EditorGroupsService()
    const inst = buildServices(groups)
    inst.focus.focusedGroups.length = 0

    runOpenSnapshot(inst, snapshotPayload({ preserveFocus: true, pinned: false }))

    expect(inst.focus.focusedGroups).toHaveLength(0)
  })
})

describe('changes review actions', () => {
  const disposables: Array<{ dispose(): void }> = []

  afterEach(() => {
    while (disposables.length > 0) disposables.pop()?.dispose()
    ChangesReviewViewRegistry._resetForTests()
  })

  function ctx(values: Record<string, ContextKeyValue>): ContextKeyService {
    const service = new ContextKeyService()
    for (const [k, v] of Object.entries(values)) service.createKey(k, v)
    return service
  }

  function reviewInst(opened: IEditorInput[]): InstantiationService {
    const services = new ServiceCollection()
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      groups: [],
      activeGroup: { id: 1, editors: [], activeEditor: undefined },
      openTargetGroup: { id: 1, editors: [], activeEditor: undefined },
    } as never)
    services.set(IAuxiliaryEditorWindowService, { _serviceBrand: undefined } as never)
    services.set(IUriIdentityService, { _serviceBrand: undefined } as never)
    services.set(IEditorService, {
      _serviceBrand: undefined,
      openEditor(input: IEditorInput) {
        opened.push(input)
        return Promise.resolve(undefined)
      },
    } as never)
    return new InstantiationService(services)
  }

  it('binds Alt+PageUp/PageDown only when a review tab is active and drives its controller', () => {
    disposables.push(
      registerAction2(ChangesReviewPreviousChangeAction),
      registerAction2(ChangesReviewNextChangeAction),
    )
    const review = ctx({ activeEditorTypeId: ChangesReviewEditorInput.TYPE_ID })
    expect(KeybindingsRegistry.resolveKeybinding('alt+pageup', review)).toBe(
      ChangesReviewPreviousChangeAction.ID,
    )
    expect(KeybindingsRegistry.resolveKeybinding('alt+pagedown', review)).toBe(
      ChangesReviewNextChangeAction.ID,
    )
    const file = ctx({ activeEditorTypeId: 'file' })
    expect(KeybindingsRegistry.resolveKeybinding('alt+pagedown', file)).not.toBe(
      ChangesReviewNextChangeAction.ID,
    )

    const input = new ChangesReviewEditorInput({ kind: 'session', sessionId: 's1' })
    const controller = { focus: vi.fn(), navigate: vi.fn(() => true) }
    disposables.push(
      ChangesReviewViewRegistry.register(input.id, controller, {
        groupId: 1,
        ownerDocument: undefined as never,
      }),
    )
    const services = new ServiceCollection()
    services.set(IEditorGroupsService, {
      _serviceBrand: undefined,
      activeGroup: { id: 1, activeEditor: input },
    } as never)
    new InstantiationService(services).invokeFunction((accessor) => {
      CommandsRegistry.getCommand(ChangesReviewNextChangeAction.ID)!.handler(accessor)
    })
    expect(controller.navigate).toHaveBeenCalledWith('next')
  })

  it('opens valid targets and rejects malformed ones', async () => {
    disposables.push(
      registerAction2(OpenChangesReviewAction),
      registerAction2(OpenScmGroupReviewAction),
    )
    const opened: IEditorInput[] = []
    const inst = reviewInst(opened)

    await inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(OpenChangesReviewAction.ID)!.handler(accessor, {
        kind: 'session',
        sessionId: '',
      }),
    )
    expect(opened).toHaveLength(0)

    await inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(OpenChangesReviewAction.ID)!.handler(accessor, {
        kind: 'session',
        sessionId: 's-42',
      }),
    )
    expect(opened[0]).toBeInstanceOf(ChangesReviewEditorInput)
    expect(opened[0]?.id).toBe('changesReview:session:s-42')

    await inst.invokeFunction((accessor) =>
      CommandsRegistry.getCommand(OpenScmGroupReviewAction.ID)!.handler(accessor, {
        sourceControlId: 'git',
        rootUri: 'X:/repo',
        scmResourceGroupId: 'index',
      }),
    )
    expect((opened[1] as ChangesReviewEditorInput).target).toEqual({
      kind: 'scm',
      providerId: 'git',
      rootUri: 'X:/repo',
      groupId: 'index',
    })
  })
})
