/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Universe Editor Authors. All rights reserved.
 *  Agent session action tests. Guards the Choose Agent semantics (picking an agent
 *  only persists it as the default — creating a session is the job of the dedicated
 *  `+` button / `workbench.action.agent.newSession`) and the side-task navigation
 *  commands (open-side-task / go-to-parent-session).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  CommandsRegistry,
  ConfigurationTarget,
  ContextKeyService,
  Event,
  GroupDirection,
  ICommandService,
  IConfigurationService,
  IContextKeyService,
  IDialogService,
  IEditorGroupsService,
  IEditorService,
  IInstantiationService,
  INotificationService,
  IQuickInputService,
  IUriIdentityService,
  IWorkspaceService,
  InstantiationService,
  KeybindingsRegistry,
  MenuId,
  MenuRegistry,
  ServiceCollection,
  Severity,
  constObservable,
  observableValue,
  registerAction2,
  type IDisposable,
  type ISettableObservable,
  type EditorInput,
} from '@universe-editor/platform'
import {
  ArchiveAgentSessionAction,
  AutoRenameAgentSessionAction,
  DeleteAgentSessionAction,
  FocusAgentInputAction,
  FocusAgentTimelineAction,
  GoToParentSessionAction,
  OpenSideTaskAction,
  PinAgentSessionAction,
  SelectAgentAction,
  SwitchSessionAction,
  SwitchSessionReverseAction,
  ToggleAgentFocusAction,
  UnarchiveAgentSessionAction,
  UnpinAgentSessionAction,
} from '../agentSessionActions.js'
import {
  ISessionSwitcherService,
  type SessionSummary,
} from '../../../shared/ipc/sessionSwitcher.js'
import { IAcpAgentRegistry, type IAcpAgentDescriptor } from '../../services/acp/acpAgentRegistry.js'
import {
  IAcpSessionService,
  type IAcpSession,
} from '../../services/acp/session/acpSessionService.js'
import {
  IAcpSessionHistoryService,
  type AcpSessionHistoryEntry,
} from '../../services/acp/session/acpSessionHistory.js'
import {
  IAcpSessionAutoRenameService,
  type AcpSessionAutoRenameResult,
} from '../../services/acp/session/acpSessionAutoRenameService.js'
import {
  IAcpChatWidgetService,
  type AcpChatWidget,
} from '../../services/acp/session/acpChatWidgetService.js'
import { AcpSessionEditorInput } from '../../services/acp/session/acpSessionEditorInput.js'
import { ACP_SESSION_EDITOR_ACTIVE_WHEN } from '../_agentShared.js'
import { EditorGroupsService } from '../../services/editor/EditorGroupsService.js'
import {
  IAuxiliaryEditorWindowService,
  type OpenEditorInNewWindowOptions,
  type OpenEditorInNewWindowResult,
} from '../../services/windows/auxiliaryEditorWindowService.js'

/** Records openEditorInNewWindow calls; the real service owns window creation. */
class FakeAuxiliaryEditorWindowService {
  declare readonly _serviceBrand: undefined
  readonly openCalls: Array<{
    editor: EditorInput
    options: OpenEditorInNewWindowOptions | undefined
  }> = []
  succeed = true
  constructor(private readonly _groups: EditorGroupsService) {}
  async openEditorInNewWindow(
    editor: EditorInput,
    options?: OpenEditorInNewWindowOptions,
  ): Promise<OpenEditorInNewWindowResult> {
    this.openCalls.push({ editor, options })
    if (!this.succeed) return { ok: false, reason: 'error' }
    return {
      ok: true,
      window: { part: { activeGroup: this._groups.activeGroup } } as never,
      editor,
    }
  }
}

const AGENTS: readonly IAcpAgentDescriptor[] = [
  { id: 'claude-code', name: 'Claude Code', command: 'claude', args: [] },
  { id: 'codex', name: 'Codex', command: 'codex', args: [] },
]

function makeRegistry(agents: readonly IAcpAgentDescriptor[] = AGENTS) {
  return {
    _serviceBrand: undefined,
    list: () => agents,
    defaultAgentId: () => 'claude-code',
    defaultAgentIdObs: constObservable('claude-code'),
    setDefaultAgentId: vi.fn(),
    health: vi.fn().mockResolvedValue({ available: true }),
  }
}

async function run(
  registry: ReturnType<typeof makeRegistry>,
  picked: { id: string; label: string } | undefined,
): Promise<MockInstance> {
  const dispose = registerAction2(SelectAgentAction)
  const pick = vi.fn().mockResolvedValue(picked)
  try {
    const services = new ServiceCollection()
    services.set(IAcpAgentRegistry, registry as never)
    services.set(IQuickInputService, { _serviceBrand: undefined, pick } as never)
    const inst = new InstantiationService(services)
    await inst.invokeFunction(async (accessor) => {
      await Promise.resolve(CommandsRegistry.getCommand(SelectAgentAction.ID)!.handler(accessor))
    })
  } finally {
    dispose.dispose()
  }
  return pick
}

/** The `iconId`s the action handed to the quick pick, in row order. */
function rowIconIds(pick: MockInstance): (string | undefined)[] {
  const args = pick.mock.calls[0] as readonly [readonly { iconId?: string }[]] | undefined
  return (args?.[0] ?? []).map((item) => item.iconId)
}

describe('SelectAgentAction', () => {
  it('persists the picked agent as the default', async () => {
    const registry = makeRegistry()
    await run(registry, { id: 'codex', label: 'Codex' })
    expect(registry.setDefaultAgentId).toHaveBeenCalledWith('codex')
  })

  it('does nothing when the pick is cancelled', async () => {
    const registry = makeRegistry()
    await run(registry, undefined)
    expect(registry.setDefaultAgentId).not.toHaveBeenCalled()
  })

  it('gives every row an agent logo (descriptor icon → id map → bot)', async () => {
    const registry = makeRegistry([
      { id: 'claude-code', name: 'Claude Code', command: 'claude', args: [] },
      { id: 'codex', name: 'Codex', command: 'codex', args: [] },
      { id: 'custom', name: 'Custom', command: 'custom-acp', args: [], icon: 'claude' },
      { id: 'mystery', name: 'Mystery', command: 'mystery-acp', args: [] },
    ])
    const pick = await run(registry, undefined)
    expect(rowIconIds(pick)).toEqual(['claude', 'openai', 'claude', 'bot'])
  })

  it('declares no dependency on the session service (selection only)', () => {
    // Regression guard: the action previously created a session right after the
    // pick; its accessor surface must stay free of IAcpSessionService so the
    // "only switch the default agent" contract can't silently regress.
    const src = SelectAgentAction.prototype.run.toString()
    expect(src).not.toContain('IAcpSessionService')
    expect(src).not.toContain('createSession')
  })
})

/** A history row. `id` doubles as the durable `sessionIdOnAgent`, matching the
 *  real service, where `sideTaskOf` links are keyed by the durable id. */
function sideTaskRow(id: string, sideTaskOf?: string, lastUsedAt = 1): AcpSessionHistoryEntry {
  return {
    id,
    agentId: 'fake',
    sessionIdOnAgent: id,
    title: id,
    createdAt: 1,
    lastUsedAt,
    ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
  }
}

/** A resident session. `sessionIdOnAgent` mirrors the real dual-id split: the
 *  local uuid is what the instance answers to, the agent-issued id is what
 *  history rows are keyed by. */
function liveSession(id: string, sessionIdOnAgent?: string): IAcpSession {
  return {
    id,
    agentId: 'fake',
    sessionIdOnAgent: observableValue<string | undefined>('t.sid', sessionIdOnAgent),
  } as unknown as IAcpSession
}

interface SideTaskHarness {
  readonly groups: EditorGroupsService
  readonly pick: ReturnType<typeof vi.fn>
  readonly addGroup: MockInstance<EditorGroupsService['addGroup']>
  readonly inst: InstantiationService
  readonly confirm: ReturnType<typeof vi.fn>
  readonly configUpdate: ReturnType<typeof vi.fn>
  readonly closeSession: ReturnType<typeof vi.fn>
  readonly deleteOnAgent: ReturnType<typeof vi.fn>
  readonly historyRemoveDeleted: ReturnType<typeof vi.fn>
  readonly setHistoryPinned: ReturnType<typeof vi.fn>
  readonly setHistoryArchived: ReturnType<typeof vi.fn>
  readonly notify: ReturnType<typeof vi.fn>
  readonly auxWindows: FakeAuxiliaryEditorWindowService
  /** The stubbed `IEditorService.activeEditor` — the real service derives it from
   *  the groups, so tests that open a tab must set it by hand. */
  readonly activeEditor: ISettableObservable<unknown>
  activeEditorId(): string | undefined
  /** Invoke the picker's remove handler the way the Quick Input panel does. */
  removeViaPicker(id: string): Promise<boolean | void>
  run(commandId: string, arg?: unknown): Promise<void>
  dispose(): void
}

function makeSideTaskHarness(
  options: {
    readonly rows?: readonly AcpSessionHistoryEntry[]
    /** Sessions that `getById` answers for — by local id AND by durable id. */
    readonly live?: readonly IAcpSession[]
    readonly pickResult?: { id: string } | undefined
    readonly activeEditor?: unknown
    /** `undefined` (the default) means the confirm dialog is enabled. */
    readonly confirmDelete?: boolean
    readonly confirmResult?: { confirmed: boolean; neverAskAgain?: boolean }
    /** Live session ids whose `closeSession` rejects. */
    readonly closeFailsFor?: readonly string[]
    /** Modifier state the picker reports at acceptance. */
    readonly keyMods?: { ctrl: boolean; alt: boolean }
  } = {},
): SideTaskHarness {
  const rows = options.rows ?? []
  const live = options.live ?? []
  const historyRemoveDeleted = vi.fn()
  const setHistoryPinned = vi.fn()
  const setHistoryArchived = vi.fn()
  const notify = vi.fn()
  const history = {
    _serviceBrand: undefined,
    entries: observableValue<readonly AcpSessionHistoryEntry[]>('t.entries', rows),
    list: () => rows,
    get: (id: string) => rows.find((row) => row.id === id),
    removeDeleted: historyRemoveDeleted,
    setHistoryPinned,
    setHistoryArchived,
  } as unknown as IAcpSessionHistoryService
  const closeFails = new Set(options.closeFailsFor ?? [])
  const closeSession = vi.fn(async (id: string) => {
    if (closeFails.has(id)) throw new Error(`close failed: ${id}`)
  })
  const deleteOnAgent = vi.fn(async () => 'ok' as const)
  const sessions = {
    _serviceBrand: undefined,
    getById: (id: string) => live.find((s) => s.id === id || s.sessionIdOnAgent.get() === id),
    activeSession: observableValue<IAcpSession | undefined>('t.active', undefined),
    closeSession,
    deleteOnAgent,
  } as unknown as IAcpSessionService
  const groups = new EditorGroupsService()
  const auxWindows = new FakeAuxiliaryEditorWindowService(groups)
  const addGroup = vi.spyOn(groups, 'addGroup')
  const pick = vi.fn(
    async (_items: unknown, pickOptions?: { keyMods?: { ctrl: boolean; alt: boolean } }) => {
      if (pickOptions?.keyMods !== undefined && options.keyMods !== undefined) {
        Object.assign(pickOptions.keyMods, options.keyMods)
      }
      return options.pickResult
    },
  )
  const activeEditor = observableValue<unknown>('t.editor', options.activeEditor)
  const confirm = vi.fn(async () => ({
    confirmed: options.confirmResult?.confirmed ?? true,
    choice: 'primary' as const,
    neverAskAgain: options.confirmResult?.neverAskAgain ?? false,
  }))
  const configUpdate = vi.fn()

  const services = new ServiceCollection()
  services.set(IAcpSessionService, sessions)
  services.set(IAcpSessionHistoryService, history)
  services.set(IEditorGroupsService, groups)
  services.set(IEditorService, { activeEditor } as unknown as IEditorService)
  services.set(IQuickInputService, {
    _serviceBrand: undefined,
    pick,
  } as unknown as IQuickInputService)
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm,
    prompt: vi.fn(),
  } as unknown as IDialogService)
  services.set(IConfigurationService, {
    _serviceBrand: undefined,
    get: () => options.confirmDelete,
    update: configUpdate,
  } as unknown as IConfigurationService)
  services.set(IAcpChatWidgetService, {
    _serviceBrand: undefined,
    register: () => ({ dispose() {} }),
    lastFocusedWidget: undefined,
  } as unknown as IAcpChatWidgetService)
  services.set(IWorkspaceService, {
    _serviceBrand: undefined,
    current: null,
    onDidChangeWorkspace: Event.None,
  } as unknown as IWorkspaceService)
  services.set(IUriIdentityService, { _serviceBrand: undefined } as unknown as IUriIdentityService)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify,
  } as unknown as INotificationService)
  services.set(
    IAuxiliaryEditorWindowService,
    auxWindows as unknown as IAuxiliaryEditorWindowService,
  )
  const inst = new InstantiationService(services)
  services.set(IInstantiationService, inst)

  const disposables: IDisposable[] = [
    registerAction2(OpenSideTaskAction),
    registerAction2(GoToParentSessionAction),
    registerAction2(DeleteAgentSessionAction),
    registerAction2(PinAgentSessionAction),
    registerAction2(UnpinAgentSessionAction),
    registerAction2(ArchiveAgentSessionAction),
    registerAction2(UnarchiveAgentSessionAction),
  ]

  return {
    groups,
    pick,
    addGroup,
    inst,
    confirm,
    configUpdate,
    closeSession,
    deleteOnAgent,
    historyRemoveDeleted,
    setHistoryPinned,
    setHistoryArchived,
    notify,
    auxWindows,
    activeEditor,
    activeEditorId: () => {
      const active = groups.activeGroup.activeEditor
      return active instanceof AcpSessionEditorInput ? active.sessionId : undefined
    },
    removeViaPicker: (id) => {
      const pickOptions = pick.mock.calls[0]?.[1] as
        | {
            onItemRemove?: (item: {
              id: string
              label: string
            }) => boolean | void | Promise<boolean | void>
          }
        | undefined
      const handler = pickOptions?.onItemRemove
      if (!handler) throw new Error('pick() was not called with an onItemRemove handler')
      return Promise.resolve(handler({ id, label: id }))
    },
    run: async (commandId, arg) => {
      await inst.invokeFunction((accessor) =>
        Promise.resolve(CommandsRegistry.getCommand(commandId)!.handler(accessor, arg)),
      )
    },
    dispose: () => {
      while (disposables.length > 0) disposables.pop()?.dispose()
    },
  }
}

describe('side-task navigation commands', () => {
  let harness: SideTaskHarness | undefined

  const make = (options?: Parameters<typeof makeSideTaskHarness>[0]): SideTaskHarness => {
    harness = makeSideTaskHarness(options)
    return harness
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  it('registers no default keybindings for either command', () => {
    make()
    const bound = KeybindingsRegistry.getAllKeybindings().map((item) => item.command)
    expect(bound).not.toContain(OpenSideTaskAction.ID)
    expect(bound).not.toContain(GoToParentSessionAction.ID)
  })

  it('maps a local session id onto its durable id before matching children', async () => {
    // The live session answers to its local uuid while `sideTaskOf` is keyed by
    // the agent-issued id — without the mapping the child list would come back
    // empty and the command would look broken.
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur', 1000)],
      live: [liveSession('local-parent', 'parent-dur')],
      pickResult: { id: 'side-1' },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'local-parent' })

    expect(h.pick).toHaveBeenCalledOnce()
    expect(h.pick.mock.calls[0]![0].map((item: { id: string }) => item.id)).toEqual(['side-1'])
  })

  it('lists direct children only, most recently used first', async () => {
    const h = make({
      rows: [
        sideTaskRow('parent-dur'),
        sideTaskRow('older', 'parent-dur', 1000),
        sideTaskRow('newer', 'parent-dur', 2000),
        sideTaskRow('grandchild', 'older', 3000),
      ],
      pickResult: { id: 'newer' },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.pick.mock.calls[0]![0].map((item: { id: string }) => item.id)).toEqual([
      'newer',
      'older',
    ])
  })

  it('opens the picked side task in a new right split', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      pickResult: { id: 'side-1' },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.addGroup).toHaveBeenCalledWith(expect.anything(), GroupDirection.Right)
    expect(h.activeEditorId()).toBe('side-1')
  })

  it('ctrl+alt+accept opens the side task in an auxiliary window', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      pickResult: { id: 'side-1' },
      keyMods: { ctrl: true, alt: true },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.auxWindows.openCalls).toHaveLength(1)
    expect(h.auxWindows.openCalls[0]!.options).toMatchObject({
      mode: 'open',
      preferOtherDisplayMaximized: true,
    })
    expect((h.auxWindows.openCalls[0]!.editor as AcpSessionEditorInput).sessionId).toBe('side-1')
    // No right split is created when the window takes the editor.
    expect(h.addGroup).not.toHaveBeenCalled()
  })

  it('ctrl+alt+accept falls back to the right split when the window fails', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      pickResult: { id: 'side-1' },
      keyMods: { ctrl: true, alt: true },
    })
    h.auxWindows.succeed = false
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.auxWindows.openCalls).toHaveLength(1)
    expect(h.addGroup).toHaveBeenCalledWith(expect.anything(), GroupDirection.Right)
    expect(h.activeEditorId()).toBe('side-1')
  })

  it('prefers the resident session id so an open tab is reused, not duplicated', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      live: [liveSession('local-side', 'side-1')],
      pickResult: { id: 'side-1' },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.activeEditorId()).toBe('local-side')
  })

  it('does nothing when the session has no side tasks', async () => {
    const h = make({ rows: [sideTaskRow('parent-dur')] })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.pick).not.toHaveBeenCalled()
    expect(h.groups.count).toBe(1)
  })

  it('does nothing when the pick is cancelled', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      pickResult: undefined,
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.groups.count).toBe(1)
  })

  it('focuses an already-open parent tab without adding a group', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
    })
    const group = h.groups.addGroup(h.groups.activeGroup, GroupDirection.Right)
    group.openEditor(
      h.inst.createInstance(AcpSessionEditorInput, 'parent-dur', 'fake', undefined),
      {
        activate: true,
        pinned: true,
      },
    )
    h.addGroup.mockClear()

    await h.run(GoToParentSessionAction.ID, { sessionId: 'side-1' })

    expect(h.addGroup).not.toHaveBeenCalled()
    expect(h.activeEditorId()).toBe('parent-dur')
  })

  it('opens the parent in a left split when no tab exists', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
    })
    await h.run(GoToParentSessionAction.ID, { sessionId: 'side-1' })

    // `groups.groups` is push order, not visual order — the spy is what pins
    // down which side of the active group the split lands on.
    expect(h.addGroup).toHaveBeenCalledWith(expect.anything(), GroupDirection.Left)
    expect(h.activeEditorId()).toBe('parent-dur')
  })

  it('does nothing for a session that is not a side task', async () => {
    const h = make({ rows: [sideTaskRow('plain-1')] })
    await h.run(GoToParentSessionAction.ID, { sessionId: 'plain-1' })

    expect(h.addGroup).not.toHaveBeenCalled()
    expect(h.groups.count).toBe(1)
  })

  it('resolves the target from the active session editor when no argument is given', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      pickResult: { id: 'side-1' },
    })
    const parentTab = h.inst.createInstance(AcpSessionEditorInput, 'parent-dur', 'fake', undefined)
    h.groups.activeGroup.openEditor(parentTab, { activate: true, pinned: true })
    h.activeEditor.set(parentTab, undefined)

    await h.run(OpenSideTaskAction.ID)

    expect(h.pick).toHaveBeenCalledOnce()
    expect(h.pick.mock.calls[0]![0].map((item: { id: string }) => item.id)).toEqual(['side-1'])
  })
})

describe('OpenSideTaskAction list removal', () => {
  let harness: SideTaskHarness | undefined

  const make = (options?: Parameters<typeof makeSideTaskHarness>[0]): SideTaskHarness => {
    harness = makeSideTaskHarness(options)
    return harness
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  it('offers a remove handler on the pick', async () => {
    const h = make({ rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')] })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(h.pick.mock.calls[0]![1]).toMatchObject({ onItemRemove: expect.any(Function) })
  })

  it('confirms, then cascades the delete over the subtree', async () => {
    const h = make({
      rows: [
        sideTaskRow('parent-dur'),
        sideTaskRow('side-1', 'parent-dur', 2000),
        sideTaskRow('grand-1', 'side-1', 1000),
        sideTaskRow('side-2', 'parent-dur', 500),
      ],
      live: [liveSession('local-side', 'side-1')],
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(await h.removeViaPicker('side-1')).toBe(true)
    await vi.waitFor(() => {
      expect(h.deleteOnAgent.mock.calls.map((call) => call[0])).toEqual(['side-1', 'grand-1'])
    })

    expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({
      message: 'Delete this side task?',
      detail: 'This also deletes its 1 nested side task(s).',
    })
    expect(h.closeSession).toHaveBeenCalledWith('local-side')
    expect(h.historyRemoveDeleted.mock.calls.map((call) => call[0])).toEqual(['side-1', 'grand-1'])
  })

  it('keeps the row when the confirmation is cancelled', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      confirmResult: { confirmed: false },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(await h.removeViaPicker('side-1')).toBe(false)
    expect(h.deleteOnAgent).not.toHaveBeenCalled()
    expect(h.historyRemoveDeleted).not.toHaveBeenCalled()
  })

  it('skips the dialog when confirmDelete is turned off', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      confirmDelete: false,
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    expect(await h.removeViaPicker('side-1')).toBe(true)
    expect(h.confirm).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(h.deleteOnAgent).toHaveBeenCalledWith('side-1'))
    await vi.waitFor(() => expect(h.historyRemoveDeleted).toHaveBeenCalledWith('side-1'))
  })

  it('persists "never ask again" into the shared session-delete setting', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      confirmResult: { confirmed: true, neverAskAgain: true },
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    await h.removeViaPicker('side-1')
    expect(h.configUpdate).toHaveBeenCalledWith(
      'acp.sessions.confirmDelete',
      false,
      ConfigurationTarget.User,
    )
  })

  it('keeps cascading after a row fails to close', async () => {
    const h = make({
      rows: [
        sideTaskRow('parent-dur'),
        sideTaskRow('side-1', 'parent-dur', 2000),
        sideTaskRow('grand-1', 'side-1', 1000),
      ],
      live: [liveSession('local-side', 'side-1'), liveSession('local-grand', 'grand-1')],
      closeFailsFor: ['local-side'],
    })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    await h.removeViaPicker('side-1')
    await vi.waitFor(() => {
      expect(h.historyRemoveDeleted.mock.calls.map((call) => call[0])).toEqual([
        'side-1',
        'grand-1',
      ])
    })
    expect(h.deleteOnAgent.mock.calls.map((call) => call[0])).toEqual(['grand-1'])
  })

  it('cascades a row that already vanished from history', async () => {
    const h = make({ rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')] })
    await h.run(OpenSideTaskAction.ID, { sessionId: 'parent-dur' })

    // A row dropped from history (LRU eviction) must still be tombstoned and
    // purged on the agent, or a later sweep rebuilds it under its parent.
    expect(await h.removeViaPicker('gone')).toBe(true)
    expect(h.confirm).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(h.deleteOnAgent).toHaveBeenCalledWith('gone'))
    expect(h.historyRemoveDeleted).toHaveBeenCalledWith('gone')
  })
})

describe('DeleteAgentSessionAction', () => {
  let harness: SideTaskHarness | undefined

  const make = (options?: Parameters<typeof makeSideTaskHarness>[0]): SideTaskHarness => {
    harness = makeSideTaskHarness(options)
    return harness
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  it('deletes a dormant session addressed by the tab resource', async () => {
    const h = make({ rows: [sideTaskRow('durable-1')] })

    await h.run(DeleteAgentSessionAction.ID, { resource: { path: '/acp/session/durable-1' } })

    expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({
      message: 'Delete this session?',
      detail: 'This will delete the session and its history.',
    })
    expect(h.deleteOnAgent).toHaveBeenCalledWith('durable-1')
    expect(h.historyRemoveDeleted).toHaveBeenCalledWith('durable-1')
    expect(h.closeSession).not.toHaveBeenCalled()
  })

  it('closes the live session by local id, then deletes the durable one', async () => {
    const h = make({
      rows: [sideTaskRow('durable-1')],
      live: [liveSession('local-1', 'durable-1')],
    })

    await h.run(DeleteAgentSessionAction.ID, { sessionId: 'local-1' })

    expect(h.closeSession).toHaveBeenCalledWith('local-1')
    expect(h.deleteOnAgent).toHaveBeenCalledWith('durable-1')
    expect(h.historyRemoveDeleted).toHaveBeenCalledWith('durable-1')
  })

  it('only closes a pending session — it has no agent id and no history row', async () => {
    const h = make({ live: [liveSession('local-1')] })

    await h.run(DeleteAgentSessionAction.ID, { sessionId: 'local-1' })

    expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({
      detail: 'This will delete the session and its history.',
    })
    expect(h.closeSession).toHaveBeenCalledWith('local-1')
    expect(h.deleteOnAgent).not.toHaveBeenCalled()
    expect(h.historyRemoveDeleted).not.toHaveBeenCalled()
  })

  it('does nothing when the confirmation is cancelled', async () => {
    const h = make({ rows: [sideTaskRow('durable-1')], confirmResult: { confirmed: false } })

    await h.run(DeleteAgentSessionAction.ID, { sessionId: 'durable-1' })

    expect(h.closeSession).not.toHaveBeenCalled()
    expect(h.deleteOnAgent).not.toHaveBeenCalled()
    expect(h.historyRemoveDeleted).not.toHaveBeenCalled()
    expect(h.configUpdate).not.toHaveBeenCalled()
  })

  it('deletes the whole side-task subtree and closes every matching tab', async () => {
    const h = make({
      rows: [sideTaskRow('parent-dur'), sideTaskRow('side-1', 'parent-dur')],
      live: [liveSession('local-side', 'side-1')],
    })
    const parentTab = h.inst.createInstance(AcpSessionEditorInput, 'parent-dur', 'fake', undefined)
    const sideTab = h.inst.createInstance(AcpSessionEditorInput, 'local-side', 'fake', undefined)
    h.groups.activeGroup.openEditor(parentTab, { activate: true, pinned: true })
    h.groups.activeGroup.openEditor(sideTab, { activate: true, pinned: true })

    await h.run(DeleteAgentSessionAction.ID, { sessionId: 'parent-dur' })

    expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({
      detail: 'This also deletes its 1 side task(s) and their history.',
    })
    expect(h.deleteOnAgent.mock.calls.map((call) => call[0])).toEqual(['parent-dur', 'side-1'])
    expect(h.closeSession).toHaveBeenCalledWith('local-side')
    expect(h.groups.activeGroup.editors).toHaveLength(0)
  })

  it('targets the active session editor from the command palette', async () => {
    const h = make({ rows: [sideTaskRow('durable-1')] })
    const tab = h.inst.createInstance(AcpSessionEditorInput, 'durable-1', 'fake', undefined)
    h.groups.activeGroup.openEditor(tab, { activate: true, pinned: true })
    h.activeEditor.set(tab, undefined)

    await h.run(DeleteAgentSessionAction.ID)

    expect(h.deleteOnAgent).toHaveBeenCalledWith('durable-1')
  })

  it('does nothing when no session can be resolved', async () => {
    const h = make()

    await h.run(DeleteAgentSessionAction.ID)

    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.deleteOnAgent).not.toHaveBeenCalled()
  })
})

describe('session flag commands', () => {
  let harness: SideTaskHarness | undefined

  const make = (options?: Parameters<typeof makeSideTaskHarness>[0]): SideTaskHarness => {
    harness = makeSideTaskHarness(options)
    return harness
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  it('maps a fresh session local id onto its durable history id before pinning', async () => {
    // Regression guard: history rows are keyed by the agent-issued id; writing
    // the local uuid would silently no-op on a session created this window.
    const h = make({
      rows: [sideTaskRow('durable-1')],
      live: [liveSession('local-1', 'durable-1')],
    })

    await h.run(PinAgentSessionAction.ID, { sessionId: 'local-1' })

    expect(h.setHistoryPinned).toHaveBeenCalledWith('durable-1', true)
  })

  it('unpins the session addressed by the tab resource', async () => {
    const h = make({ rows: [sideTaskRow('durable-1')] })

    await h.run(UnpinAgentSessionAction.ID, { resource: { path: '/acp/session/durable-1' } })

    expect(h.setHistoryPinned).toHaveBeenCalledWith('durable-1', false)
  })

  it('archives and unarchives the active session from the command palette', async () => {
    const h = make({
      rows: [sideTaskRow('durable-1')],
      live: [liveSession('local-1', 'durable-1')],
    })
    h.inst.invokeFunction((accessor) => {
      const sessions = accessor.get(IAcpSessionService) as unknown as {
        activeSession: ISettableObservable<IAcpSession | undefined>
      }
      sessions.activeSession.set(liveSession('local-1', 'durable-1'), undefined)
    })

    await h.run(ArchiveAgentSessionAction.ID)
    await h.run(UnarchiveAgentSessionAction.ID)

    expect(h.setHistoryArchived.mock.calls).toEqual([
      ['durable-1', true],
      ['durable-1', false],
    ])
    expect(h.notify).toHaveBeenCalledTimes(2)
    type Notice = {
      message: string
      actions?: ReadonlyArray<{ label: string; run: () => void }>
    }
    const archiveNotice = h.notify.mock.calls[0]?.[0] as Notice
    expect(archiveNotice.message).toBe('Archived session "durable-1"')
    expect(archiveNotice.actions?.[0]?.label).toBe('Undo')
    archiveNotice.actions?.[0]?.run()
    expect(h.setHistoryArchived).toHaveBeenLastCalledWith('durable-1', false)

    const unarchiveNotice = h.notify.mock.calls[1]?.[0] as Notice
    expect(unarchiveNotice.message).toBe('Unarchived session "durable-1"')
    unarchiveNotice.actions?.[0]?.run()
    expect(h.setHistoryArchived).toHaveBeenLastCalledWith('durable-1', true)
  })
})

describe('session command menu registration', () => {
  let harness: SideTaskHarness | undefined

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  function whenOf(menuId: MenuId, command: string): string | undefined {
    harness ??= makeSideTaskHarness()
    const item = MenuRegistry.getMenuItems(menuId).find(
      (entry) => 'command' in entry && entry.command === command,
    )
    const when = item?.when
    return typeof when === 'string' ? when : when?.serialize()
  }

  const SESSION_TAB_WHEN = `activeEditorType == '${AcpSessionEditorInput.TYPE_ID}'`

  it('lists Delete only while a session editor is active in the palette', () => {
    expect(whenOf(MenuId.CommandPalette, DeleteAgentSessionAction.ID)).toBe(
      ACP_SESSION_EDITOR_ACTIVE_WHEN,
    )
  })

  it('puts Delete at the end of the session tab menu, in its own danger group', () => {
    harness = makeSideTaskHarness()
    const item = MenuRegistry.getMenuItems(MenuId.EditorTabContext).find(
      (entry) => 'command' in entry && entry.command === DeleteAgentSessionAction.ID,
    )

    expect(item).toMatchObject({ group: '9_danger', order: 1 })
    expect(whenOf(MenuId.EditorTabContext, DeleteAgentSessionAction.ID)).toBe(SESSION_TAB_WHEN)
  })

  it('puts Delete at the end of the chat context menu, in the danger group', () => {
    harness = makeSideTaskHarness()
    const item = MenuRegistry.getMenuItems(MenuId.AcpChatContext).find(
      (entry) => 'command' in entry && entry.command === DeleteAgentSessionAction.ID,
    )

    expect(item).toMatchObject({ group: '5_danger', order: 1 })
  })

  it('offers pin/archive as mutually exclusive tab rows', () => {
    // The registry re-serializes the parsed expression, so a negated key can
    // move to the front — assert on the conjuncts, not the spelling order.
    const pinWhen = whenOf(MenuId.EditorTabContext, PinAgentSessionAction.ID) ?? ''
    const unpinWhen = whenOf(MenuId.EditorTabContext, UnpinAgentSessionAction.ID) ?? ''
    const archiveWhen = whenOf(MenuId.EditorTabContext, ArchiveAgentSessionAction.ID) ?? ''
    const unarchiveWhen = whenOf(MenuId.EditorTabContext, UnarchiveAgentSessionAction.ID) ?? ''

    expect(pinWhen).toContain(SESSION_TAB_WHEN)
    expect(pinWhen).toContain('!acpSessionPinned')
    expect(unpinWhen).toContain(SESSION_TAB_WHEN)
    expect(unpinWhen).toContain('acpSessionPinned')
    expect(unpinWhen).not.toContain('!acpSessionPinned')
    expect(archiveWhen).toContain(SESSION_TAB_WHEN)
    expect(archiveWhen).toContain('!acpSessionArchived')
    expect(unarchiveWhen).toContain(SESSION_TAB_WHEN)
    expect(unarchiveWhen).toContain('acpSessionArchived')
    expect(unarchiveWhen).not.toContain('!acpSessionArchived')
  })
})

function sessionSummary(
  windowId: number,
  sessionId: string,
  title: string,
  status = 'idle',
): SessionSummary {
  return { windowId, sessionId, title, status, agentId: 'fake', workspaceName: 'ws' }
}

interface SwitchHarness {
  readonly pick: MockInstance
  readonly reveal: MockInstance
  readonly closeSession: MockInstance
  readonly confirm: MockInstance
  run(commandId: string): Promise<void>
  dispose(): void
}

function makeSwitchHarness(
  sessions: readonly SessionSummary[],
  activeSessionId: string | undefined,
  pickResult: unknown = undefined,
  /** Overridable so a test can hold the command inside the session fan-out. */
  getAllSessions: () => Promise<readonly SessionSummary[]> = async () => sessions,
  options: {
    readonly closeSession?: (windowId: number, sessionId: string) => Promise<boolean>
    readonly confirmed?: boolean
  } = {},
): SwitchHarness {
  const pick = vi.fn().mockResolvedValue(pickResult)
  const reveal = vi.fn().mockResolvedValue(undefined)
  const closeSession = vi.fn(options.closeSession ?? (() => Promise.resolve(true)))
  const confirm = vi.fn(async () => ({
    confirmed: options.confirmed ?? true,
    choice: options.confirmed === false ? ('cancel' as const) : ('primary' as const),
  }))
  const services = new ServiceCollection()
  services.set(ISessionSwitcherService, {
    _serviceBrand: undefined,
    getAllSessions: vi.fn(getAllSessions),
    reveal,
    closeSession,
  } as unknown as ISessionSwitcherService)
  services.set(IAcpSessionService, {
    _serviceBrand: undefined,
    activeSession: constObservable(
      activeSessionId === undefined ? undefined : ({ id: activeSessionId } as IAcpSession),
    ),
  } as unknown as IAcpSessionService)
  services.set(IQuickInputService, {
    _serviceBrand: undefined,
    pick,
  } as unknown as IQuickInputService)
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm,
    prompt: vi.fn(),
  } as unknown as IDialogService)
  const inst = new InstantiationService(services)
  const disposables: IDisposable[] = [
    registerAction2(SwitchSessionAction),
    registerAction2(SwitchSessionReverseAction),
  ]
  return {
    pick,
    reveal,
    closeSession,
    confirm,
    run: async (commandId) => {
      await inst.invokeFunction((accessor) =>
        Promise.resolve(CommandsRegistry.getCommand(commandId)!.handler(accessor)),
      )
    },
    dispose: () => {
      while (disposables.length > 0) disposables.pop()?.dispose()
    },
  }
}

/** The pick options the action handed to the quick pick. */
function pickOptions(pick: MockInstance): {
  activeItemId?: string
  quickNavigate?: { modifier: string; triggerKey?: string; initialSelectionIndex?: number }
  onItemRemove?: (item: { id: string; label: string }) => boolean | void | Promise<boolean | void>
} {
  const call = pick.mock.calls[0] as readonly [unknown, Record<string, never>] | undefined
  return (call?.[1] ?? {}) as never
}

describe('SwitchSessionAction', () => {
  const SESSIONS = [
    sessionSummary(1, 'a', 'Session A'),
    sessionSummary(1, 'b', 'Session B'),
    sessionSummary(2, 'c', 'Session C'),
  ]
  let harness: SwitchHarness | undefined

  const make = (
    sessions = SESSIONS,
    activeSessionId: string | undefined = 'b',
    pickResult: unknown = undefined,
  ): SwitchHarness => {
    harness = makeSwitchHarness(sessions, activeSessionId, pickResult)
    return harness
  }

  const makeWith = (
    sessions: readonly SessionSummary[],
    activeSessionId: string | undefined,
    options: Parameters<typeof makeSwitchHarness>[4],
  ): SwitchHarness => {
    harness = makeSwitchHarness(sessions, activeSessionId, undefined, async () => sessions, options)
    return harness
  }

  const removeRow = (h: SwitchHarness, id: string) => {
    const remove = pickOptions(h.pick).onItemRemove
    expect(remove).toBeDefined()
    return Promise.resolve(remove!({ id, label: id }))
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  // The gesture is the whole point: the panel opens locked on the row a release
  // would open, so Alt+S then letting go of Alt switches in one keystroke.
  it('asks for an Alt-driven quick-navigate picker one row past the current session', async () => {
    const h = make()
    await h.run(SwitchSessionAction.ID)

    expect(pickOptions(h.pick).quickNavigate).toEqual({
      modifier: 'alt',
      triggerKey: 's',
      initialSelectionIndex: 2,
    })
  })

  it('highlights the row before the current session for the reverse command', async () => {
    const h = make()
    await h.run(SwitchSessionReverseAction.ID)

    expect(pickOptions(h.pick).quickNavigate?.initialSelectionIndex).toBe(0)
  })

  // A quick-navigate picker takes its highlight from `initialSelectionIndex` alone —
  // the panel ignores `activeItemId` in that mode — so the current session is only an
  // anchor for the index, never a second highlight on the row a release must not open.
  it('does not also highlight the current session through activeItemId', async () => {
    const h = make()
    await h.run(SwitchSessionAction.ID)

    expect(pickOptions(h.pick).activeItemId).toBeUndefined()
  })

  it('reveals the picked session in its own window', async () => {
    const h = make(SESSIONS, 'b', {
      id: '2.c',
      label: 'Session C',
      windowId: 2,
      sessionId: 'c',
    })
    await h.run(SwitchSessionAction.ID)

    expect(h.reveal).toHaveBeenCalledWith(2, 'c')
  })

  it('reveals nothing when the picker is dismissed', async () => {
    const h = make(SESSIONS, 'b', undefined)
    await h.run(SwitchSessionAction.ID)

    expect(h.reveal).not.toHaveBeenCalled()
  })

  it('does not open a picker without any session', async () => {
    const h = make([], undefined)
    await h.run(SwitchSessionAction.ID)

    expect(h.pick).not.toHaveBeenCalled()
  })

  it('ignores a second Alt+S that lands before the first picker is up', async () => {
    // The `when` clause cannot cover this one: while `getAllSessions()` is in flight
    // the panel is not up yet, so `quickInputVisible` is still false and a held Alt
    // tapping S twice reaches the command twice. The second `pick()` would strand the
    // first promise (`_currentOnHide` is a single slot) and re-run the whole fan-out.
    let release: (value: readonly SessionSummary[]) => void = () => {}
    const gate = new Promise<readonly SessionSummary[]>((resolve) => {
      release = resolve
    })
    const h = (harness = makeSwitchHarness(SESSIONS, 'b', undefined, () => gate))

    // Both taps are in flight on purpose: awaiting the second one here would hang
    // the test instead of failing it when the guard is gone, since it parks on the
    // very gate this test is holding shut.
    const first = h.run(SwitchSessionAction.ID)
    const second = h.run(SwitchSessionAction.ID)
    release(SESSIONS)
    await Promise.all([first, second])

    expect(h.pick).toHaveBeenCalledOnce()
  })

  it('closes an idle session through the picker remove handler without confirming', async () => {
    const h = make()
    await h.run(SwitchSessionAction.ID)

    await expect(removeRow(h, '2.c')).resolves.toBe(true)

    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.closeSession).toHaveBeenCalledWith(2, 'c')
  })

  it('confirms before closing a working session and keeps it on cancel', async () => {
    const h = makeWith([sessionSummary(2, 'c', 'Session C', 'running')], 'b', { confirmed: false })
    await h.run(SwitchSessionAction.ID)

    await expect(removeRow(h, '2.c')).resolves.toBe(false)

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.closeSession).not.toHaveBeenCalled()
  })

  it('closes a working session when the confirmation is accepted', async () => {
    const h = makeWith([sessionSummary(2, 'c', 'Session C', 'ask')], 'b', { confirmed: true })
    await h.run(SwitchSessionAction.ID)

    await expect(removeRow(h, '2.c')).resolves.toBe(true)

    expect(h.confirm).toHaveBeenCalledTimes(1)
    expect(h.closeSession).toHaveBeenCalledWith(2, 'c')
  })

  it('keeps the row when the cross-window close reports failure', async () => {
    const h = makeWith(SESSIONS, 'b', { closeSession: () => Promise.resolve(false) })
    await h.run(SwitchSessionAction.ID)

    await expect(removeRow(h, '2.c')).resolves.toBe(false)
  })

  it('keeps the row when the cross-window close rejects', async () => {
    const h = makeWith(SESSIONS, 'b', {
      closeSession: () => Promise.reject(new Error('dead')),
    })
    await h.run(SwitchSessionAction.ID)

    await expect(removeRow(h, '2.c')).resolves.toBe(false)
  })

  it('does not reveal a session closed before the modifier release', async () => {
    let resolvePick!: (value: unknown) => void
    const h = make()
    h.pick.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePick = resolve
        }),
    )
    const running = h.run(SwitchSessionAction.ID)
    await vi.waitFor(() => expect(h.pick).toHaveBeenCalledOnce())

    await expect(removeRow(h, '2.c')).resolves.toBe(true)
    resolvePick({ id: '2.c', label: 'Session C', windowId: 2, sessionId: 'c' })
    await running

    expect(h.closeSession).toHaveBeenCalledWith(2, 'c')
    expect(h.reveal).not.toHaveBeenCalled()
  })

  it('still reveals a session whose close was refused', async () => {
    let resolvePick!: (value: unknown) => void
    const h = makeWith(SESSIONS, 'b', { closeSession: () => Promise.resolve(false) })
    h.pick.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePick = resolve
        }),
    )
    const running = h.run(SwitchSessionAction.ID)
    await vi.waitFor(() => expect(h.pick).toHaveBeenCalledOnce())

    await expect(removeRow(h, '2.c')).resolves.toBe(false)
    resolvePick({ id: '2.c', label: 'Session C', windowId: 2, sessionId: 'c' })
    await running

    expect(h.reveal).toHaveBeenCalledWith(2, 'c')
  })

  it('binds both directions only while no picker is open', async () => {
    // The when-clause keeps the picker's own keys from resolving while it is up:
    // otherwise the global handler swallows the repeated Alt+S the panel cycles on,
    // and the highlight would sit still.
    const contextKeyService = new ContextKeyService()
    const quickInputVisible = contextKeyService.createKey<boolean>('quickInputVisible', false)
    const h = make()
    try {
      expect(KeybindingsRegistry.resolveKeybinding('alt+s', contextKeyService)).toBe(
        SwitchSessionAction.ID,
      )
      expect(KeybindingsRegistry.resolveKeybinding('alt+shift+s', contextKeyService)).toBe(
        SwitchSessionReverseAction.ID,
      )

      quickInputVisible.set(true)
      expect(KeybindingsRegistry.resolveKeybinding('alt+s', contextKeyService)).toBeUndefined()
      expect(
        KeybindingsRegistry.resolveKeybinding('alt+shift+s', contextKeyService),
      ).toBeUndefined()
    } finally {
      h.dispose()
      harness = undefined
    }
  })
})

function makeFocusWidget(): AcpChatWidget {
  return {
    container: {} as HTMLElement,
    focusInput: vi.fn(() => true),
    focusTimeline: vi.fn(() => true),
  } as unknown as AcpChatWidget
}

interface FocusHarness {
  readonly context: ContextKeyService
  run(commandId: string): Promise<void>
  dispose(): void
}

function makeFocusHarness(
  options: {
    readonly promptFocused?: boolean
    readonly activeSessionId?: string
    readonly lastFocusedWidget?: AcpChatWidget
    readonly sessionWidgets?: Readonly<Record<string, AcpChatWidget>>
  } = {},
): FocusHarness {
  const context = new ContextKeyService()
  context.set('acpPromptInputFocused', options.promptFocused ?? false)
  const activeEditor =
    options.activeSessionId === undefined
      ? undefined
      : Object.setPrototypeOf(
          { sessionId: options.activeSessionId },
          AcpSessionEditorInput.prototype,
        )
  const services = new ServiceCollection()
  services.set(IContextKeyService, context)
  services.set(IAcpChatWidgetService, {
    _serviceBrand: undefined,
    lastFocusedWidget: options.lastFocusedWidget,
    register: vi.fn(),
    widgetForSession: (id: string) => options.sessionWidgets?.[id],
  } as unknown as IAcpChatWidgetService)
  services.set(IEditorService, {
    _serviceBrand: undefined,
    activeEditor: observableValue<unknown>('t.focus.activeEditor', activeEditor),
  } as unknown as IEditorService)
  const inst = new InstantiationService(services)
  const disposables: IDisposable[] = [
    registerAction2(FocusAgentInputAction),
    registerAction2(FocusAgentTimelineAction),
    registerAction2(ToggleAgentFocusAction),
  ]
  return {
    context,
    run: async (commandId) => {
      await inst.invokeFunction((accessor) =>
        Promise.resolve(CommandsRegistry.getCommand(commandId)!.handler(accessor)),
      )
    },
    dispose: () => {
      while (disposables.length > 0) disposables.pop()?.dispose()
    },
  }
}

describe('agent focus commands', () => {
  let harness: FocusHarness | undefined

  const make = (options?: Parameters<typeof makeFocusHarness>[0]): FocusHarness => {
    harness = makeFocusHarness(options)
    return harness
  }

  afterEach(() => {
    harness?.dispose()
    harness = undefined
  })

  it('binds Ctrl+Alt+I to the toggle command with no when-clause', () => {
    const h = make()
    const bindings = KeybindingsRegistry.getBindingsForKey('ctrl+alt+i')
    const toggle = bindings.find((item) => item.command === ToggleAgentFocusAction.ID)
    expect(toggle).toBeDefined()
    expect(toggle?.when).toBeUndefined()
    expect(bindings.some((item) => item.command === FocusAgentInputAction.ID)).toBe(false)
    expect(KeybindingsRegistry.resolveKeybinding('ctrl+alt+i', h.context)).toBe(
      ToggleAgentFocusAction.ID,
    )
  })

  it('keeps the fixed focus-input command even while the prompt already has focus', async () => {
    const widget = makeFocusWidget()
    const h = make({ promptFocused: true, lastFocusedWidget: widget })
    await h.run(FocusAgentInputAction.ID)

    expect(widget.focusInput).toHaveBeenCalledOnce()
    expect(widget.focusTimeline).not.toHaveBeenCalled()
  })

  it('focuses the timeline through the fixed command regardless of prompt focus', async () => {
    const widget = makeFocusWidget()
    const h = make({ promptFocused: true, lastFocusedWidget: widget })
    await h.run(FocusAgentTimelineAction.ID)

    expect(widget.focusTimeline).toHaveBeenCalledWith()
    expect(widget.focusInput).not.toHaveBeenCalled()
  })

  it('toggles to the timeline when the prompt input really holds Monaco focus', async () => {
    const widget = makeFocusWidget()
    const h = make({ promptFocused: true, lastFocusedWidget: widget })
    await h.run(ToggleAgentFocusAction.ID)

    // Pinned to the bottom, the toggle also reveals the newest message from its top.
    expect(widget.focusTimeline).toHaveBeenCalledWith({ revealLastItem: true })
    expect(widget.focusInput).not.toHaveBeenCalled()
  })

  it('toggles to the prompt input when focus is anywhere else', async () => {
    const widget = makeFocusWidget()
    const h = make({ promptFocused: false, lastFocusedWidget: widget })
    await h.run(ToggleAgentFocusAction.ID)

    expect(widget.focusInput).toHaveBeenCalledOnce()
    expect(widget.focusTimeline).not.toHaveBeenCalled()
  })

  it('leaves the focused prompt in its own widget and keeps fixed commands on the active editor', async () => {
    const active = makeFocusWidget()
    const lastFocused = makeFocusWidget()
    const h = make({
      promptFocused: true,
      activeSessionId: 's-active',
      lastFocusedWidget: lastFocused,
      sessionWidgets: { 's-active': active },
    })

    await h.run(ToggleAgentFocusAction.ID)
    expect(lastFocused.focusTimeline).toHaveBeenCalledWith({ revealLastItem: true })
    expect(active.focusTimeline).not.toHaveBeenCalled()

    await h.run(FocusAgentInputAction.ID)
    expect(active.focusInput).toHaveBeenCalledOnce()
    expect(lastFocused.focusInput).not.toHaveBeenCalled()

    await h.run(FocusAgentTimelineAction.ID)
    expect(active.focusTimeline).toHaveBeenCalledWith()
    expect(lastFocused.focusTimeline).toHaveBeenCalledOnce()

    h.context.set('acpPromptInputFocused', false)
    await h.run(ToggleAgentFocusAction.ID)
    expect(active.focusInput).toHaveBeenCalledTimes(2)
    expect(lastFocused.focusInput).not.toHaveBeenCalled()
  })

  it('is a silent no-op when no chat widget can be resolved', async () => {
    const h = make()
    await expect(h.run(ToggleAgentFocusAction.ID)).resolves.toBeUndefined()
    await expect(h.run(FocusAgentInputAction.ID)).resolves.toBeUndefined()
    await expect(h.run(FocusAgentTimelineAction.ID)).resolves.toBeUndefined()
  })
})

interface AutoRenameNotified {
  severity?: unknown
  message?: string
  actions?: { label: string; run: () => void }[]
}

function makeAutoRenameHarness(result: AcpSessionAutoRenameResult) {
  const notified: AutoRenameNotified[] = []
  const notify = vi.fn((opts: AutoRenameNotified) => {
    notified.push(opts)
    return {
      id: 'n',
      progress: { report: () => {}, done: () => {} },
      updateMessage: () => {},
      updateSeverity: () => {},
      dispose: () => {},
    }
  })
  const input = vi.fn(async (): Promise<string | undefined> => undefined)
  const executeCommand = vi.fn(async () => undefined)
  const renameSession = vi.fn((_id: string, _title: string) => true)
  let currentTitle = result.kind === 'renamed' ? result.title : 'Old Title'
  const history = {
    get: (id: string) => (id === 'durable-1' ? { title: currentTitle } : undefined),
  }
  const autoRename = vi.fn(async () => result)
  const sessions = {
    _serviceBrand: undefined,
    activeSession: observableValue<IAcpSession | undefined>('t.active', undefined),
    getById: () => undefined,
    renameSession: (id: string, title: string) => {
      currentTitle = title
      return renameSession(id, title)
    },
  }
  const services = new ServiceCollection()
  services.set(IAcpSessionService, sessions as never)
  services.set(IAcpSessionHistoryService, history as never)
  services.set(IAcpSessionAutoRenameService, {
    _serviceBrand: undefined,
    autoRename,
    pending: observableValue<ReadonlySet<string>>('t.pending', new Set<string>()),
  } as never)
  services.set(IEditorService, {
    activeEditor: observableValue('t.editor', undefined),
  } as unknown as IEditorService)
  services.set(IQuickInputService, {
    _serviceBrand: undefined,
    input,
  } as unknown as IQuickInputService)
  services.set(INotificationService, {
    _serviceBrand: undefined,
    notify,
  } as unknown as INotificationService)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandService)
  const inst = new InstantiationService(services)
  const registration = registerAction2(AutoRenameAgentSessionAction)
  return {
    notified,
    input,
    executeCommand,
    renameSession,
    autoRename,
    run: async (arg?: unknown) => {
      await inst.invokeFunction((accessor) =>
        Promise.resolve(
          CommandsRegistry.getCommand(AutoRenameAgentSessionAction.ID)!.handler(accessor, arg),
        ),
      )
    },
    dispose: () => registration.dispose(),
  }
}

describe('AutoRenameAgentSessionAction', () => {
  it('registers in the chat and session-tab context menus next to Rename', () => {
    const h = makeAutoRenameHarness({ kind: 'in-progress' })
    try {
      const chat = MenuRegistry.getMenuItems(MenuId.AcpChatContext).find(
        (entry) => 'command' in entry && entry.command === AutoRenameAgentSessionAction.ID,
      )
      expect(chat).toMatchObject({ group: '3_session', order: 3.5 })
      const tab = MenuRegistry.getMenuItems(MenuId.EditorTabContext).find(
        (entry) => 'command' in entry && entry.command === AutoRenameAgentSessionAction.ID,
      )
      expect(tab).toMatchObject({ group: '1_session', order: 1.5 })
    } finally {
      h.dispose()
    }
  })

  it('applies the renamed result notification with Edit and Undo actions', async () => {
    const h = makeAutoRenameHarness({
      kind: 'renamed',
      title: 'New Title',
      previousTitle: 'Old Title',
    })
    try {
      await h.run({ sessionId: 'durable-1' })
      expect(h.autoRename).toHaveBeenCalledWith('durable-1')
      expect(h.notified).toHaveLength(1)
      expect(h.notified[0]?.severity).toBe(Severity.Info)
      expect(h.notified[0]?.message).toContain('New Title')
      const actions = h.notified[0]?.actions ?? []
      expect(actions.map((action) => action.label)).toEqual(['Edit', 'Undo'])

      h.input.mockResolvedValueOnce('Edited Title')
      actions[0]!.run()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(h.input).toHaveBeenCalledWith(expect.objectContaining({ value: 'New Title' }))
      expect(h.renameSession).toHaveBeenCalledWith('durable-1', 'Edited Title')

      actions[1]!.run()
      expect(h.renameSession).toHaveBeenCalledWith('durable-1', 'Old Title')
    } finally {
      h.dispose()
    }
  })

  it('guides to the session-title model picker when no model is configured', async () => {
    const h = makeAutoRenameHarness({ kind: 'no-model' })
    try {
      await h.run({ sessionId: 'durable-1' })
      const actions = h.notified[0]?.actions ?? []
      expect(actions).toHaveLength(1)
      actions[0]!.run()
      expect(h.executeCommand).toHaveBeenCalledWith('ai.sessionTitle.pickModel')
    } finally {
      h.dispose()
    }
  })

  it('stays silent while a rename is already in progress', async () => {
    const h = makeAutoRenameHarness({ kind: 'in-progress' })
    try {
      await h.run({ sessionId: 'durable-1' })
      expect(h.notified).toHaveLength(0)
    } finally {
      h.dispose()
    }
  })
})
