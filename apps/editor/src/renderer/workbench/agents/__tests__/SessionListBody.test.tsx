/*---------------------------------------------------------------------------------------------
 *  Tests for SessionListBody — archive / pin behavior in the session
 *  list: the visibility gate, pinned-first / archived-last ordering, pure-fuzzy
 *  search order, the Del / Shift+Del row keys, the inline buttons, and the
 *  context-menu items. Command dispatch is asserted on ICommandService; list
 *  state changes go through the real history + filter services so the
 *  observable re-render path is exercised end to end.
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  Emitter,
  Event,
  GroupDirection,
  InstantiationService,
  ServiceCollection,
  NoopTelemetryService,
  REMOTE_SCHEME,
  StorageScope,
  URI,
  UriIdentityService,
  observableValue,
  ICommandService,
  IConfigurationService,
  IDialogService,
  IEditorGroupsService,
  IStorageService,
  IUriIdentityService,
  IWorkspaceService,
  type ISettableObservable,
  type IStorageService as IStorageServiceType,
  type IWorkspace as IWorkspaceType,
  type IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import {
  IAcpSessionService,
  type IAcpSession,
  type IAcpSessionService as IAcpSessionServiceType,
} from '../../../services/acp/session/acpSessionService.js'
import { IAcpSessionAutoRenameService } from '../../../services/acp/session/acpSessionAutoRenameService.js'
import type {
  AcpPendingPermission,
  AcpSessionStatus,
} from '../../../services/acp/session/acpSessionModel.js'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import {
  AcpSessionHistoryService,
  IAcpSessionHistoryService,
  type AcpSessionHistoryEntry,
} from '../../../services/acp/session/acpSessionHistory.js'
import { AcpSideTaskIndexService } from '../../../services/acp/session/acpSideTaskIndex.js'
import {
  AcpSessionFilterService,
  IAcpSessionFilterService,
} from '../../../services/acp/session/acpSessionFilterService.js'
import {
  IAcpAgentRegistry,
  type IAcpAgentRegistry as IAcpAgentRegistryType,
} from '../../../services/acp/acpAgentRegistry.js'
import { IAcpChatWidgetService } from '../../../services/acp/session/acpChatWidgetService.js'
import { AcpSessionEditorInput } from '../../../services/acp/session/acpSessionEditorInput.js'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { IAuxiliaryEditorWindowService } from '../../../services/windows/auxiliaryEditorWindowService.js'
import { SessionListBody } from '../SessionListBody.js'
import {
  ForkAgentSessionAction,
  RewindAgentSessionAction,
} from '../../../actions/agentRewindActions.js'
import { ServicesContext } from '../../useService.js'
import { StubLoggerService } from '../../../__tests__/_helpers/stubLoggerService.js'

afterEach(() => cleanup())

class FakeStorage implements IStorageServiceType {
  declare readonly _serviceBrand: undefined
  readonly buckets = new Map<StorageScope, Map<string, unknown>>([
    [StorageScope.GLOBAL, new Map()],
    [StorageScope.WORKSPACE, new Map()],
  ])
  private readonly _onDidChangeWorkspaceScope = new Emitter<void>()
  readonly onDidChangeWorkspaceScope = this._onDidChangeWorkspaceScope.event
  async get<T = unknown>(
    key: string,
    scope: StorageScope = StorageScope.GLOBAL,
  ): Promise<T | undefined> {
    return this.buckets.get(scope)?.get(key) as T | undefined
  }
  async set(key: string, value: unknown, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.set(key, value)
  }
  async remove(key: string, scope: StorageScope = StorageScope.GLOBAL): Promise<void> {
    this.buckets.get(scope)!.delete(key)
  }
}

function makeSessionService() {
  const sessions = observableValue<readonly IAcpSession[]>('test.sessions', [])
  const activeSessionId = observableValue<string | undefined>('test.activeId', undefined)
  const activeSession = observableValue<IAcpSession | undefined>('test.active', undefined)
  const liveById = new Map<string, IAcpSession>()
  const setActiveFn = vi.fn((id: string) => {
    activeSessionId.set(id, undefined)
  })
  const closeSessionFn = vi.fn(async (id: string) => {
    liveById.delete(id)
    sessions.set(
      sessions.get().filter((s) => s.id !== id),
      undefined,
    )
  })
  const deleteOnAgentFn = vi.fn(
    async (_sessionId: string): Promise<'ok' | 'unsupported' | 'unknown' | 'error'> =>
      'unsupported',
  )
  const resumeSessionFn = vi.fn().mockRejectedValue(new Error('not implemented')) as never
  const service = {
    _serviceBrand: undefined,
    sessions,
    activeSessionId,
    activeSession,
    onDidCloseSession: Event.None,
    createSession: (() => Promise.reject(new Error('not implemented'))) as never,
    resumeSession: resumeSessionFn,
    resumeSessionReadOnly: (() => Promise.reject(new Error('not implemented'))) as never,
    setActive: setActiveFn,
    closeSession: closeSessionFn,
    getById: (id: string) => liveById.get(id),
    async tryRestoreActiveSession(): Promise<void> {},
    requestHydrateIfNeeded(): void {},
    async refreshSessions(): Promise<void> {},
    deleteOnAgent: deleteOnAgentFn,
    renameSession(): boolean {
      return false
    },
    forkSession: (() => Promise.reject(new Error('not implemented'))) as never,
    forkSideTask: (() => Promise.reject(new Error('not implemented'))) as never,
    rewindSession: (() => Promise.resolve(undefined)) as never,
    mcpServerDefinitions: observableValue('test.mcpDefs', []),
    async refreshMcpServerDefinitions(): Promise<void> {},
    setSessionMcpServers(): void {},
    async readProjectMcpJson(): Promise<Record<string, unknown>> {
      return {}
    },
    getSessionCreateProfiles: () => [],
  } as unknown as IAcpSessionServiceType
  return {
    service,
    sessions,
    activeSessionId,
    liveById,
    setActiveFn,
    closeSessionFn,
    deleteOnAgentFn,
    resumeSessionFn,
  }
}

/** Minimal IAcpSession face for the list rows — observable status / agent id so
 *  tests can flip a pending session through its handshake lifecycle. */
function makeFakeSession(opts: {
  id: string
  agentId?: string
  title?: string
  readOnly?: boolean
  status?: 'connecting' | 'idle' | 'running' | 'errored' | 'closed'
  sessionIdOnAgent?: string
  dormant?: boolean
  forkSupported?: boolean
  rewindSupported?: boolean
}): IAcpSession & {
  status: ISettableObservable<AcpSessionStatus>
  sessionIdOnAgent: ISettableObservable<string | undefined>
  backgroundTaskCount: ISettableObservable<number>
  pendingPermission: ISettableObservable<AcpPendingPermission | undefined>
  isDormant: ISettableObservable<boolean>
  configOptions: ISettableObservable<readonly SessionConfigOption[]>
  ensureAwake: ReturnType<typeof vi.fn>
} {
  const status = observableValue<AcpSessionStatus>(
    'test.session.status',
    opts.status ?? 'connecting',
  )
  const sessionIdOnAgent = observableValue<string | undefined>(
    'test.session.sid',
    opts.sessionIdOnAgent,
  )
  return {
    id: opts.id,
    agentId: opts.agentId ?? 'fake',
    title: opts.title ?? `Fake ${opts.id}`,
    readOnly: opts.readOnly ?? false,
    status,
    sessionIdOnAgent,
    isDormant: observableValue<boolean>('test.session.dormant', opts.dormant ?? false),
    ensureAwake: vi.fn().mockResolvedValue('ready'),
    configOptions: observableValue<readonly SessionConfigOption[]>(
      'test.session.configOptions',
      [],
    ),
    usage: observableValue('test.session.usage', undefined),
    accumulatedRunningMs: observableValue('test.session.accumulated', 0),
    runningStartedAt: observableValue<number | undefined>('test.session.startedAt', undefined),
    backgroundTaskCount: observableValue<number>('test.session.btc', 0),
    pendingElicitation: observableValue('test.session.pe', undefined),
    pendingPermission: observableValue('test.session.pp', undefined),
    forkSupported: observableValue<boolean>('test.session.fork', opts.forkSupported ?? false),
    rewindSupported: observableValue<boolean>('test.session.rewind', opts.rewindSupported ?? false),
  } as never
}

interface Harness {
  history: AcpSessionHistoryService
  filterService: AcpSessionFilterService
  executeCommand: ReturnType<typeof vi.fn>
  sessionCtl: ReturnType<typeof makeSessionService>
  confirm: ReturnType<typeof vi.fn>
  groups: EditorGroupsService
  inst: InstantiationService
  autoRenamePending: ISettableObservable<ReadonlySet<string>>
  widgets: { focusSessionInput: ReturnType<typeof vi.fn> }
  auxCalls: Array<{ editor: unknown; options: unknown }>
  dispose: () => void
}

/** Session tabs across every group — the foreign preview must not duplicate them. */
function sessionTabs(groups: EditorGroupsService): AcpSessionEditorInput[] {
  return groups.groups
    .flatMap((group) => group.editors)
    .filter((editor): editor is AcpSessionEditorInput => editor instanceof AcpSessionEditorInput)
}

async function makeHarness(opts: { scope?: string; folder?: URI } = {}): Promise<Harness> {
  const storage = new FakeStorage()
  const uriIdentity = new UriIdentityService('linux')
  const folder = opts.folder ?? URI.file('/work')
  const workspace = {
    _serviceBrand: undefined,
    current: { folder, name: 'ws' } as IWorkspaceType,
    onDidChangeWorkspace: Event.None,
  } as unknown as IWorkspaceServiceType
  const history = new AcpSessionHistoryService(
    storage,
    workspace as never,
    new NoopTelemetryService(),
    new StubLoggerService(),
    uriIdentity,
    new AcpSideTaskIndexService(storage, new NoopTelemetryService(), new StubLoggerService()),
  )
  await history.initialize()
  const filterService = new AcpSessionFilterService(
    storage,
    new NoopTelemetryService(),
    new StubLoggerService(),
  )
  const executeCommand = vi.fn().mockResolvedValue(undefined)
  const groups = new EditorGroupsService()
  const sessionCtl = makeSessionService()

  const services = new ServiceCollection()
  const autoRenamePending = observableValue<ReadonlySet<string>>(
    'test.autoRenamePending',
    new Set<string>(),
  )
  services.set(IAcpSessionService, sessionCtl.service)
  services.set(IAcpSessionHistoryService, history)
  services.set(IAcpSessionAutoRenameService, {
    _serviceBrand: undefined,
    pending: autoRenamePending,
    autoRename: vi.fn(),
  } as never)
  services.set(IAcpSessionFilterService, filterService)
  services.set(IAcpAgentRegistry, {
    get: () => ({ icon: 'bot' }),
  } as unknown as IAcpAgentRegistryType)
  services.set(IConfigurationService, {
    _serviceBrand: undefined,
    get: (key: string) => (key === 'acp.sessions.historyScope' ? opts.scope : undefined),
    update: vi.fn(),
    onDidChangeConfiguration: Event.None,
  } as unknown as IConfigurationService)
  services.set(IWorkspaceService, workspace)
  services.set(IUriIdentityService, uriIdentity)
  const confirm = vi.fn(async () => ({ confirmed: true, neverAskAgain: false }))
  services.set(IDialogService, {
    _serviceBrand: undefined,
    confirm,
  } as unknown as IDialogService)
  services.set(IEditorGroupsService, groups)
  // AcpSessionEditorInput.createInstance (the foreign preview) pulls this one.
  const widgets = { focusSessionInput: vi.fn(() => true) }
  services.set(IAcpChatWidgetService, {
    _serviceBrand: undefined,
    register: vi.fn(),
    ...widgets,
  } as never)
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand,
  } as unknown as ICommandService)
  services.set(IStorageService, storage)
  const auxCalls: Array<{ editor: unknown; options: unknown }> = []
  services.set(IAuxiliaryEditorWindowService, {
    _serviceBrand: undefined,
    openEditorInNewWindow: vi.fn(async (editor: unknown, options?: unknown) => {
      auxCalls.push({ editor, options })
      return { ok: true, window: { part: { activeGroup: groups.activeGroup } }, editor }
    }),
  } as never)

  const inst = new InstantiationService(services)
  render(
    <ServicesContext.Provider value={inst}>
      <SessionListBody />
    </ServicesContext.Provider>,
  )
  return {
    history,
    filterService,
    executeCommand,
    sessionCtl,
    confirm,
    groups,
    inst,
    autoRenamePending,
    widgets,
    auxCalls,
    dispose: () => {
      history.dispose()
      filterService.dispose()
    },
  }
}

function addEntry(
  history: AcpSessionHistoryService,
  sessionId: string,
  title: string,
  lastUsedAt: number,
  agentId = 'fake',
  cwd: string | undefined = '/work',
  extra: Partial<
    Pick<
      AcpSessionHistoryEntry,
      'sideTaskOf' | 'sideTaskQuote' | 'authority' | 'automation' | 'hasMessages'
    >
  > = {},
): AcpSessionHistoryEntry {
  let entry!: AcpSessionHistoryEntry
  // Flush the entries-observable update synchronously so the row exists by the
  // time the caller asserts on it.
  act(() => {
    const added = history.add({
      agentId,
      sessionIdOnAgent: sessionId,
      title,
      ...(cwd !== undefined ? { cwd } : {}),
      ...extra,
    })
    history.updateInfo(added.id, { updatedAt: lastUsedAt })
    entry = history.get(added.id)!
  })
  return entry
}

function rowOrder(): string[] {
  return [...document.querySelectorAll<HTMLLIElement>('li[data-testid^="session-row-"]')].map(
    (el) => el.dataset['testid']!.replace('session-row-', ''),
  )
}

/**
 * The list is a single focusable container (useFlatListNavigation): keys land
 * on the `<ul>`, not on a row, so tests drive it the way a user would.
 */
const list = () => screen.getByRole('listbox')

/** Walk the cursor down to `index` from the unfocused state. */
function focusRowAt(index: number): void {
  for (let i = 0; i <= index; i++) fireEvent.keyDown(list(), { key: 'ArrowDown' })
}

function focusedRowIds(): string[] {
  return [...document.querySelectorAll<HTMLLIElement>('li[aria-selected="true"]')].map((el) =>
    el.dataset['testid']!.replace('session-row-', ''),
  )
}

describe('SessionListBody — empty state creation actions', () => {
  it('offers new-session shortcuts when there are no sessions', async () => {
    const harness = await makeHarness()
    try {
      expect(screen.getByText('No sessions yet.')).toBeTruthy()
      fireEvent.click(screen.getByTestId('acp-empty-new-session'))
      expect(harness.executeCommand).toHaveBeenCalledWith('workbench.action.agent.newSession')
      fireEvent.click(screen.getByTestId('acp-empty-new-session-scope'))
      expect(harness.executeCommand).toHaveBeenCalledWith(
        'workbench.action.agent.newSessionWithScope',
      )
    } finally {
      harness.dispose()
    }
  })
})

describe('SessionListBody — archive / pin', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  it('hides archived rows by default and sinks them to the bottom when shown', async () => {
    const { history, filterService } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    addEntry(history, 'c', 'charlie', 3000)
    act(() => {
      history.setHistoryArchived('b', true)
    })
    expect(rowOrder()).toEqual(['c', 'a'])
    await act(async () => {
      filterService.toggleArchived()
    })
    expect(rowOrder()).toEqual(['c', 'a', 'b'])
    expect(screen.getByTestId('session-row-b').dataset['archived']).toBe('true')
  })

  it('sorts pinned rows first, then the rest by lastUsedAt', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    addEntry(history, 'c', 'charlie', 3000)
    act(() => {
      history.setHistoryPinned('a', true)
    })
    expect(rowOrder()).toEqual(['a', 'c', 'b'])
  })

  it('keeps pure fuzzy order while searching — pinned does not outrank a better match', async () => {
    const { history, filterService } = harness
    // x is pinned but only matches the query through its agentId (score 0);
    // y matches its title (score 10000+). Fuzzy order must win over the pin.
    addEntry(history, 'x', 'zzz', 1000, 'needle-agent')
    addEntry(history, 'y', 'needle', 2000)
    act(() => {
      history.setHistoryPinned('x', true)
    })
    expect(rowOrder()[0]).toBe('x')
    await act(async () => {
      filterService.openSearch()
      filterService.setQuery('needle')
    })
    expect(rowOrder()).toEqual(['y', 'x'])
  })

  it('Delete archives the focused row; Shift+Delete is a no-op on an unarchived row', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    focusRowAt(0)
    fireEvent.keyDown(list(), { key: 'Delete' })
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.archiveSession', {
      sessionId: 'a',
    })
    fireEvent.keyDown(list(), { key: 'Delete', shiftKey: true })
    expect(executeCommand).toHaveBeenCalledTimes(1)
  })

  it('ignores row keys while the cursor sits nowhere', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    fireEvent.keyDown(list(), { key: 'Delete' })
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('Shift+Delete unarchives an archived row; plain Delete is a no-op on it', async () => {
    const { history, filterService, executeCommand } = harness
    addEntry(history, 'b', 'bravo', 1000)
    act(() => {
      history.setHistoryArchived('b', true)
    })
    await act(async () => {
      filterService.toggleArchived()
    })
    focusRowAt(0)
    fireEvent.keyDown(list(), { key: 'Delete' })
    expect(executeCommand).not.toHaveBeenCalled()
    fireEvent.keyDown(list(), { key: 'Delete', shiftKey: true })
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.unarchiveSession', {
      sessionId: 'b',
    })
  })

  it('row more menu dispatches archive without activating the row; pin stays inline', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    expect(screen.queryByRole('button', { name: 'Archive session (Del)' })).toBeNull()
    const row = screen.getByTestId('session-row-a')
    fireEvent.click(within(row).getByRole('button', { name: 'More actions…' }))
    fireEvent.click(screen.getByText('Archive Session'))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.archiveSession', {
      sessionId: 'a',
    })
    fireEvent.click(within(row).getByRole('button', { name: 'Pin session' }))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.pinSession', {
      sessionId: 'a',
    })
    // stopPropagation: the row click (resumeSession) must not fire.
    expect(harness.history.get('a')).toBeDefined()
    expect(executeCommand).toHaveBeenCalledTimes(2)
  })

  it('more menu and pin button flip labels for archived / pinned rows', async () => {
    const { history, filterService, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    act(() => {
      history.setHistoryArchived('a', true)
      history.setHistoryPinned('b', true)
    })
    await act(async () => {
      filterService.toggleArchived()
    })
    const rowA = screen.getByTestId('session-row-a')
    fireEvent.click(within(rowA).getByRole('button', { name: 'More actions…' }))
    fireEvent.click(screen.getByText('Unarchive Session'))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.unarchiveSession', {
      sessionId: 'a',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Unpin session' }))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.unpinSession', {
      sessionId: 'b',
    })
  })

  it('context menu offers Pin/Archive with state-dependent labels', async () => {
    const { history, filterService, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    act(() => {
      history.setHistoryPinned('b', true)
      history.setHistoryArchived('a', true)
    })
    await act(async () => {
      filterService.toggleArchived()
    })
    // detail 1 is what a real mouse right-click carries; detail 0 is reserved
    // for the keyup supplement Chromium sends after the ContextMenu key.
    fireEvent.contextMenu(screen.getByTestId('session-row-b'), { detail: 1 })
    expect(screen.getByText('Unpin Session')).toBeTruthy()
    expect(screen.getByText('Archive Session')).toBeTruthy()
    fireEvent.click(screen.getByText('Archive Session'))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.archiveSession', {
      sessionId: 'b',
    })
  })

  it('context menu offers Auto Rename Session and dispatches the command', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    expect(screen.getByText('Auto Rename Session')).toBeTruthy()
    fireEvent.click(screen.getByText('Auto Rename Session'))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.autoRenameSession', {
      sessionId: 'a',
    })
  })

  it('hides Auto Rename Session for a foreign-worktree row', () => {
    const { history } = harness
    addEntry(history, 'f', 'foreign', 1000, 'fake', '/other')
    fireEvent.contextMenu(screen.getByTestId('session-row-f'), { detail: 1 })
    expect(screen.queryByText('Auto Rename Session')).toBeNull()
  })

  it('shows a generating indicator and disables Auto Rename while in flight', () => {
    const { history, autoRenamePending } = harness
    addEntry(history, 'a', 'alpha', 1000)
    act(() => {
      autoRenamePending.set(new Set(['a']), undefined)
    })
    expect(screen.getByTestId('session-row-a-auto-renaming')).toBeTruthy()
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    const item = screen.getByRole('menuitem', { name: 'Auto Rename Session' })
    expect(item.getAttribute('aria-disabled')).toBe('true')
  })

  it('context menu offers Copy Session File Path and dispatches the command', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    act(() => {
      history.setHistoryTranscriptPath('a', '/home/u/.claude/projects/x/a.jsonl')
    })
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    expect(screen.getByText('Open Session Location')).toBeTruthy()
    fireEvent.click(screen.getByText('Copy Session File Path'))
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.agent.copySessionPath', {
      sessionId: 'a',
    })
  })

  it('history-only rows offer Fork Session from the tip but not Rewind', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    expect(screen.queryByText('Rewind Session…')).toBeNull()
    fireEvent.click(screen.getByText('Fork Session…'))
    expect(executeCommand).toHaveBeenCalledWith(ForkAgentSessionAction.ID, {
      sessionId: 'a',
      fromTip: true,
    })
  })

  it('live rows open the shared pickers for Fork and Rewind', () => {
    const { history, sessionCtl, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    const session = makeFakeSession({
      id: 'a',
      status: 'idle',
      sessionIdOnAgent: 'a',
      forkSupported: true,
      rewindSupported: true,
    })
    act(() => {
      sessionCtl.liveById.set('a', session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })

    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    fireEvent.click(screen.getByText('Fork Session…'))
    expect(executeCommand).toHaveBeenCalledWith(ForkAgentSessionAction.ID, {
      sessionId: 'a',
    })

    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    fireEvent.click(screen.getByText('Rewind Session…'))
    expect(executeCommand).toHaveBeenCalledWith(RewindAgentSessionAction.ID, {
      sessionId: 'a',
    })
  })

  it('hides Fork / Rewind when the agent advertises neither capability', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'a', 'alpha', 1000)
    const session = makeFakeSession({ id: 'a', status: 'idle', sessionIdOnAgent: 'a' })
    act(() => {
      sessionCtl.liveById.set('a', session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })

    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    expect(screen.queryByText('Fork Session…')).toBeNull()
    expect(screen.queryByText('Rewind Session…')).toBeNull()
  })

  it('hides Fork / Rewind for a read-only preview', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'a', 'alpha', 1000)
    const session = makeFakeSession({
      id: 'a',
      status: 'idle',
      sessionIdOnAgent: 'a',
      readOnly: true,
      forkSupported: true,
      rewindSupported: true,
    })
    act(() => {
      sessionCtl.liveById.set('a', session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })

    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    expect(screen.queryByText('Fork Session…')).toBeNull()
    expect(screen.queryByText('Rewind Session…')).toBeNull()
  })

  it('hides Fork / Rewind for a foreign-worktree row', () => {
    const { history } = harness
    addEntry(history, 'f', 'foreign', 1000, 'fake', '/other')
    fireEvent.contextMenu(screen.getByTestId('session-row-f'), { detail: 1 })
    expect(screen.queryByText('Fork Session…')).toBeNull()
    expect(screen.queryByText('Rewind Session…')).toBeNull()
  })

  it('keeps Copy Session File Path enabled on a remote row where reveal is disabled', () => {
    const { history } = harness
    // A non-WSL authority: without a local path, reveal greys out while the raw
    // host path stays copyable. (The harness registers no IHostService, so the
    // WSL branch would dereference an undefined service.)
    addEntry(history, 'r', 'remote', 1000, 'fake', '/work', { authority: 'ssh-remote+host' })
    act(() => {
      history.setHistoryTranscriptPath('r', '/home/u/sess.jsonl')
    })
    fireEvent.contextMenu(screen.getByTestId('session-row-r'), { detail: 1 })
    const copy = screen.getByRole('menuitem', { name: 'Copy Session File Path' })
    const reveal = screen.getByRole('menuitem', { name: 'Open Session Location' })
    expect(copy.getAttribute('aria-disabled')).toBeNull()
    expect(reveal.getAttribute('aria-disabled')).toBe('true')
  })

  it('disables Copy Session File Path for a history row with no transcript', () => {
    const { history, executeCommand } = harness
    addEntry(history, 'a', 'alpha', 1000)
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 1 })
    const copy = screen.getByRole('menuitem', { name: 'Copy Session File Path' })
    expect(copy.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(copy)
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('opens the row menu with the ContextMenu key, already highlighted and drivable', async () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)

    focusRowAt(0)
    fireEvent.keyDown(list(), { key: 'ContextMenu' })

    const menu = await screen.findByRole('menu')
    // A keyboard user has no pointer to aim, so the first entry opens highlighted.
    const active = () => menu.ownerDocument.querySelectorAll('[role="menuitem"][data-active]')
    expect(active()).toHaveLength(1)
    expect(active()[0]?.textContent).toBe('Pin Session')
    expect(menu.getAttribute('aria-activedescendant')).toBeTruthy()

    // The arrow keys drive the menu and must not tear it down.
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowDown' })
    })
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(active()[0]?.textContent).toBe('Archive Session')
  })

  it('swallows the keyup contextmenu Chromium re-dispatches after the key', async () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)

    focusRowAt(0)
    fireEvent.keyDown(list(), { key: 'ContextMenu' })
    await screen.findByRole('menu')
    // Chromium's supplement: detail 0 and button -1, landing on the focused
    // element. Without the guard it would reopen the menu unhighlighted.
    fireEvent.contextMenu(screen.getByTestId('session-row-a'), { detail: 0, button: -1 })

    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(document.querySelectorAll('[role="menuitem"][data-active]')).toHaveLength(1)
  })

  it('foreign-worktree rows keep the more/pin buttons (rename stays hidden)', () => {
    const { history } = harness
    addEntry(history, 'f', 'foreign', 1000, 'fake', '/other')
    const row = screen.getByTestId('session-row-f')
    expect(row.dataset['foreign']).toBe('true')
    expect(screen.getByRole('button', { name: 'More actions…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pin session' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rename session' })).toBeNull()
  })

  it('never lists side-task rows, not even under the Archived toggle', async () => {
    const { history, filterService } = harness
    addEntry(history, 'a', 'alpha', 1000)
    // Side tasks belong to their parent session and are reached through the
    // parent chat's side-tasks popover, so the list must hide them outright.
    addEntry(history, 'side-1', 'side one', 2000, 'fake', '/work', { sideTaskOf: 'a' })
    addEntry(history, 'side-2', 'side two', 3000, 'fake', '/work', { sideTaskOf: 'a' })
    expect(rowOrder()).toEqual(['a'])

    await act(async () => {
      filterService.toggleArchived()
    })
    expect(rowOrder()).toEqual(['a'])
  })
})

describe('SessionListBody — side-task count hint', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  it('counts direct children only and keeps side-task rows out of the list', () => {
    const { history } = harness
    addEntry(history, 'parent', 'parent', 1000)
    addEntry(history, 'side-a', 'side a', 2000, 'fake', '/work', { sideTaskOf: 'parent' })
    addEntry(history, 'side-b', 'side b', 3000, 'fake', '/work', { sideTaskOf: 'parent' })
    addEntry(history, 'grandchild', 'grandchild', 4000, 'fake', '/work', {
      sideTaskOf: 'side-a',
    })

    expect(rowOrder()).toEqual(['parent'])
    expect(screen.getByTestId('session-row-parent-side-task-count').textContent).toBe('2')
  })

  it('omits the hint for a session without side tasks', () => {
    addEntry(harness.history, 'plain', 'plain', 1000)
    expect(screen.queryByTestId('session-row-plain-side-task-count')).toBeNull()
  })

  it('updates when side tasks are added and removed', () => {
    const { history } = harness
    addEntry(history, 'parent', 'parent', 1000)
    expect(screen.queryByTestId('session-row-parent-side-task-count')).toBeNull()

    addEntry(history, 'side-a', 'side a', 2000, 'fake', '/work', { sideTaskOf: 'parent' })
    expect(screen.getByTestId('session-row-parent-side-task-count').textContent).toBe('1')

    act(() => {
      history.removeDeleted('side-a')
    })
    expect(screen.queryByTestId('session-row-parent-side-task-count')).toBeNull()
  })

  it('still activates the row when the hint is clicked', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'parent', 'parent', 1000)
    addEntry(history, 'side-a', 'side a', 2000, 'fake', '/work', { sideTaskOf: 'parent' })

    fireEvent.click(screen.getByTestId('session-row-parent-side-task-count'))
    expect(sessionCtl.resumeSessionFn).toHaveBeenCalledWith('parent')
  })

  it('counts archived side tasks too, matching the parent chat popover', () => {
    const { history } = harness
    addEntry(history, 'parent', 'parent', 1000)
    addEntry(history, 'side-a', 'side a', 2000, 'fake', '/work', { sideTaskOf: 'parent' })
    act(() => {
      history.setHistoryArchived('side-a', true)
    })
    expect(screen.getByTestId('session-row-parent-side-task-count').textContent).toBe('1')
  })
})

describe('SessionListBody — keyboard navigation', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  it('is a single focusable listbox, with rows as data rather than tab stops', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    expect(list().getAttribute('tabindex')).toBe('0')
    expect(screen.getByTestId('session-row-a').hasAttribute('tabindex')).toBe(false)
  })

  it('landing focus on the list selects the first row', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    expect(focusedRowIds()).toEqual([])
    fireEvent.focus(list())
    // 'b' is the most recent, so it sorts first. The cursor landing there does
    // not resume it — `data-active` stays independent.
    expect(focusedRowIds()).toEqual(['b'])
    expect(screen.getByTestId('session-row-b').dataset['active']).toBe('false')
  })

  it('walks the rows with ArrowDown / ArrowUp and clamps at both ends', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    // 'b' is more recent, so it sorts first.
    expect(rowOrder()).toEqual(['b', 'a'])

    fireEvent.keyDown(list(), { key: 'ArrowDown' })
    expect(focusedRowIds()).toEqual(['b'])
    fireEvent.keyDown(list(), { key: 'ArrowDown' })
    expect(focusedRowIds()).toEqual(['a'])
    fireEvent.keyDown(list(), { key: 'ArrowDown' })
    expect(focusedRowIds()).toEqual(['a'])

    fireEvent.keyDown(list(), { key: 'ArrowUp' })
    expect(focusedRowIds()).toEqual(['b'])
    fireEvent.keyDown(list(), { key: 'ArrowUp' })
    expect(focusedRowIds()).toEqual(['b'])
  })

  it('Home and End jump to the ends', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    fireEvent.keyDown(list(), { key: 'End' })
    expect(focusedRowIds()).toEqual(['a'])
    fireEvent.keyDown(list(), { key: 'Home' })
    expect(focusedRowIds()).toEqual(['b'])
  })

  it('drops the cursor when filtering shortens the list past it', async () => {
    const { history, filterService } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    fireEvent.keyDown(list(), { key: 'End' })
    expect(focusedRowIds()).toEqual(['a'])

    // Searching leaves one row: without the clamp the cursor would still point
    // at index 1 and mark a row that is no longer there.
    await act(async () => {
      filterService.openSearch()
      filterService.setQuery('bravo')
    })
    expect(rowOrder()).toEqual(['b'])
    expect(focusedRowIds()).toEqual([])
  })

  it('moves the cursor to the next row after Delete archives the focused row', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    addEntry(history, 'c', 'charlie', 3000)
    expect(rowOrder()).toEqual(['c', 'b', 'a'])
    focusRowAt(1)
    expect(focusedRowIds()).toEqual(['b'])

    fireEvent.keyDown(list(), { key: 'Delete' })
    act(() => {
      history.setHistoryArchived('b', true)
    })

    expect(rowOrder()).toEqual(['c', 'a'])
    expect(focusedRowIds()).toEqual(['a'])
  })

  it('falls back to the previous row when the archived row was last', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    addEntry(history, 'c', 'charlie', 3000)
    focusRowAt(2)
    expect(focusedRowIds()).toEqual(['a'])

    fireEvent.keyDown(list(), { key: 'Delete' })
    act(() => {
      history.setHistoryArchived('a', true)
    })

    expect(rowOrder()).toEqual(['c', 'b'])
    expect(focusedRowIds()).toEqual(['b'])
  })

  it('moves the cursor after removing the focused row', async () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    addEntry(history, 'c', 'charlie', 3000)
    focusRowAt(1)
    expect(focusedRowIds()).toEqual(['b'])

    fireEvent.click(
      within(screen.getByTestId('session-row-b')).getByRole('button', { name: 'Remove session' }),
    )

    await waitFor(() => expect(rowOrder()).toEqual(['c', 'a']))
    expect(focusedRowIds()).toEqual(['a'])
  })

  it('does not let a stale sweep resurrect a row deleted from the list', async () => {
    const { history } = harness
    addEntry(history, 'gone', 'gone session', 1000)

    fireEvent.click(
      within(screen.getByTestId('session-row-gone')).getByRole('button', {
        name: 'Remove session',
      }),
    )
    await waitFor(() => expect(rowOrder()).toEqual([]))
    expect(history.get('gone')).toBeUndefined()

    // A `session/list` response captured before the delete lands must not
    // rebuild the row (confirmDelete=false makes this race the common case).
    act(() => {
      history.bulkMergeFromAgent(
        'fake',
        [{ sessionId: 'gone', cwd: '/work', title: 'gone session', updatedAt: null }],
        '/work',
        undefined,
        'worktree',
      )
    })
    expect(rowOrder()).toEqual([])
  })

  it('clicking a row moves the cursor to it', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    fireEvent.click(screen.getByTestId('session-row-a'))
    expect(focusedRowIds()).toEqual(['a'])
  })

  it('lets Ctrl/Alt combinations through to the global keybinding handler', () => {
    const { history } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    fireEvent.keyDown(list(), { key: 'ArrowDown', ctrlKey: true })
    expect(focusedRowIds()).toEqual([])
  })

  it('Enter opens the row under the cursor, like a click', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'a', 'alpha', 1000)
    addEntry(history, 'b', 'bravo', 2000)
    // 'b' sorts first; walk down to 'a' so the assertion proves Enter follows
    // the cursor rather than always taking the top row.
    focusRowAt(1)
    expect(focusedRowIds()).toEqual(['a'])
    fireEvent.keyDown(list(), { key: 'Enter' })
    expect(sessionCtl.resumeSessionFn).toHaveBeenCalledWith('a')
  })

  it('Space opens the row too — a session has only one way to open', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'a', 'alpha', 1000)
    focusRowAt(0)
    fireEvent.keyDown(list(), { key: ' ' })
    expect(sessionCtl.resumeSessionFn).toHaveBeenCalledWith('a')
  })

  it('Enter activates a live session in place instead of resuming a second one', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'agent-1', 'live session', 1000)
    const session = makeFakeSession({
      id: 'agent-1',
      status: 'idle',
      sessionIdOnAgent: 'agent-1',
    })
    act(() => {
      sessionCtl.liveById.set(session.id, session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })
    focusRowAt(0)
    fireEvent.keyDown(list(), { key: 'Enter' })
    expect(sessionCtl.setActiveFn).toHaveBeenCalledWith('agent-1')
    expect(sessionCtl.resumeSessionFn).not.toHaveBeenCalled()
  })

  it('Enter is a no-op while the cursor sits nowhere', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'a', 'alpha', 1000)
    fireEvent.keyDown(list(), { key: 'Enter' })
    expect(sessionCtl.resumeSessionFn).not.toHaveBeenCalled()
  })
})

describe('SessionListBody — optimistic pending rows', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  function pushSession(session: IAcpSession) {
    const { sessionCtl } = harness
    act(() => {
      sessionCtl.liveById.set(session.id, session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })
  }

  it('shows a connecting live session immediately, above every history row', () => {
    const { history } = harness
    addEntry(history, 'old', 'older session', 3000)
    pushSession(makeFakeSession({ id: 'local-1', title: 'Codex 09:30' }))

    expect(rowOrder()).toEqual(['local-1', 'old'])
    const row = screen.getByTestId('session-row-local-1')
    expect(row.dataset['pending']).toBe('true')
    expect(within(row).getByLabelText('Connecting…')).toBeTruthy()
    // History-only affordances are hidden on the pending row.
    expect(within(row).queryByRole('button', { name: 'More actions…' })).toBeNull()
    expect(within(row).queryByRole('button', { name: 'Pin session' })).toBeNull()
    expect(within(row).queryByRole('button', { name: 'Rename session' })).toBeNull()
    expect(within(row).getByRole('button', { name: 'Remove session' })).toBeTruthy()
  })

  it('renders the pending row instead of the empty state when there is no history', () => {
    pushSession(makeFakeSession({ id: 'local-1' }))
    expect(screen.queryByText('No sessions yet.')).toBeNull()
    expect(screen.getByTestId('session-row-local-1')).toBeTruthy()
  })

  it('swaps the pending row for the history row in the same frame on attach — never two rows', () => {
    const { history } = harness
    const session = makeFakeSession({ id: 'local-1' })
    pushSession(session)
    expect(rowOrder()).toEqual(['local-1'])

    act(() => {
      session.sessionIdOnAgent.set('agent-1', undefined)
      history.add({ agentId: 'fake', sessionIdOnAgent: 'agent-1', title: 'Codex 09:30' })
    })
    expect(rowOrder()).toEqual(['agent-1'])
    expect(screen.queryByTestId('session-row-local-1')).toBeNull()
    expect(screen.getByTestId('session-row-agent-1').dataset['pending']).toBe('false')
  })

  it('keeps the failed-start row in the list and flips the glyph to the error badge', () => {
    const session = makeFakeSession({ id: 'local-1' })
    pushSession(session)
    act(() => {
      session.status.set('errored', undefined)
    })
    expect(rowOrder()).toEqual(['local-1'])
    expect(screen.getByLabelText('Failed to start')).toBeTruthy()
    expect(screen.queryByLabelText('Connecting…')).toBeNull()
  })

  // The turn's prompt RPC returning is not the end of the work: a
  // `run_in_background` task keeps the row busy, and a row carrying no glyph at
  // all reads as finished — the one signal a side task has, since side tasks
  // never enter the list.
  it('marks a row whose prompt RPC settled but background tasks still run', () => {
    const session = makeFakeSession({ id: 'local-1', status: 'idle' })
    pushSession(session)
    // Settled with nothing left running: no glyph, the row reads as finished.
    expect(screen.queryByLabelText('Background tasks still running')).toBeNull()

    act(() => {
      session.backgroundTaskCount.set(1, undefined)
    })
    expect(screen.getByLabelText('Background tasks still running')).toBeTruthy()

    act(() => {
      session.backgroundTaskCount.set(0, undefined)
    })
    expect(screen.queryByLabelText('Background tasks still running')).toBeNull()
  })

  it('marks a running row and a row waiting for the user, and clears the mark when idle', () => {
    const session = makeFakeSession({ id: 'local-1', status: 'running' })
    pushSession(session)
    expect(screen.getByLabelText('Agent is working').dataset['status']).toBe('running')

    act(() => {
      session.status.set('idle', undefined)
    })
    expect(screen.queryByLabelText('Agent is working')).toBeNull()

    act(() => {
      session.pendingPermission.set({} as AcpPendingPermission, undefined)
    })
    expect(screen.getByLabelText('Waiting for your response').dataset['status']).toBe('ask')

    act(() => {
      session.pendingPermission.set(undefined, undefined)
    })
    expect(screen.queryByLabelText('Waiting for your response')).toBeNull()
  })

  it('deleting a pending row only closes the live session — no deleteOnAgent, no history churn', async () => {
    const { history, sessionCtl } = harness
    const removeSpy = vi.spyOn(history, 'removeDeleted')
    pushSession(makeFakeSession({ id: 'local-1' }))

    fireEvent.click(screen.getByRole('button', { name: 'Remove session' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(sessionCtl.closeSessionFn).toHaveBeenCalledWith('local-1')
    expect(sessionCtl.deleteOnAgentFn).not.toHaveBeenCalled()
    expect(removeSpy).not.toHaveBeenCalled()
    expect(rowOrder()).toEqual([])
  })

  it('deleting a parent row cascades its side tasks and closes their tabs', async () => {
    const { history, sessionCtl, groups, inst, confirm } = harness
    addEntry(history, 'parent', 'parent session', 2000)
    addEntry(history, 'child', 'side task', 1000, 'fake', '/work', { sideTaskOf: 'parent' })
    groups.activeGroup.openEditor(
      inst.createInstance(AcpSessionEditorInput, 'parent', 'fake', undefined),
      { activate: true, pinned: true },
    )
    groups.activeGroup.openEditor(
      inst.createInstance(AcpSessionEditorInput, 'child', 'fake', undefined),
      { activate: true, pinned: true },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Remove session' }))
    await waitFor(() => expect(rowOrder()).toEqual([]))

    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      detail: 'This also deletes its 1 side task(s) and their history.',
    })
    expect(sessionCtl.deleteOnAgentFn.mock.calls.map((call) => call[0])).toEqual([
      'parent',
      'child',
    ])
    expect(history.get('child')).toBeUndefined()
    expect(sessionTabs(groups)).toHaveLength(0)
  })

  it('activates the pending session on click with its local id', () => {
    const { sessionCtl } = harness
    pushSession(makeFakeSession({ id: 'local-1' }))
    fireEvent.click(screen.getByTestId('session-row-local-1'))
    expect(sessionCtl.setActiveFn).toHaveBeenCalledWith('local-1')
  })

  it('does not render a pending row for a resume-in-progress (history row already exists)', () => {
    const { history } = harness
    addEntry(history, 'durable-1', 'resumed session', 1000)
    // A resume shares the durable id with its history row: the live session's
    // local id IS the agent id, and the row must not duplicate while loading.
    pushSession(makeFakeSession({ id: 'durable-1', title: 'resumed session' }))
    expect(rowOrder()).toEqual(['durable-1'])
  })

  it('drops pending rows when the live session list is cleared (workspace swap)', () => {
    const { sessionCtl } = harness
    pushSession(makeFakeSession({ id: 'local-1' }))
    expect(rowOrder()).toEqual(['local-1'])
    act(() => {
      sessionCtl.sessions.set([], undefined)
    })
    expect(rowOrder()).toEqual([])
  })

  it('ranks pending rows above pinned history rows', () => {
    const { history } = harness
    addEntry(history, 'pinned-1', 'pinned session', 1000)
    act(() => {
      history.setHistoryPinned('pinned-1', true)
    })
    pushSession(makeFakeSession({ id: 'local-1' }))
    expect(rowOrder()).toEqual(['local-1', 'pinned-1'])
  })

  it('buckets a background-waiting session as in_progress for the status filter', () => {
    const { history, filterService } = harness
    addEntry(history, 'agent-bg', 'background session', 1000)
    const session = makeFakeSession({ id: 'agent-bg', status: 'idle' })
    session.backgroundTaskCount.set(1, undefined)
    pushSession(session)

    // Idle + background tasks → display status 'background' → in_progress
    // bucket, so excluding in_progress hides the row while the agent still works.
    act(() => {
      filterService.toggleStatus('in_progress')
    })
    expect(rowOrder()).toEqual([])

    act(() => {
      filterService.toggleStatus('in_progress')
    })
    expect(rowOrder()).toEqual(['agent-bg'])
  })
})

describe('SessionListBody — transcriptless empty rows', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  function pushSession(session: IAcpSession) {
    const { sessionCtl } = harness
    act(() => {
      sessionCtl.liveById.set(session.id, session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })
  }

  it('hides a leftover empty row that has no live session behind it', () => {
    const { history } = harness
    addEntry(history, 'empty-1', 'Codex 15:17', 1000, 'fake', '/work', { hasMessages: false })
    addEntry(history, 'used-1', 'real session', 900)

    expect(rowOrder()).toEqual(['used-1'])
  })

  it('keeps the empty row while its live session is resident', () => {
    const { history } = harness
    addEntry(history, 'empty-1', 'Codex 15:17', 1000, 'fake', '/work', { hasMessages: false })
    pushSession(makeFakeSession({ id: 'empty-1', status: 'idle', sessionIdOnAgent: 'empty-1' }))

    expect(rowOrder()).toEqual(['empty-1'])
  })

  it('keeps the empty row when its live session attaches a durable id later', () => {
    const { history } = harness
    const session = makeFakeSession({ id: 'local-1', status: 'idle' })
    pushSession(session)
    // The handshake sets the durable id on the session without changing the
    // sessions array — the visibility lookup must follow the observable.
    act(() => {
      session.sessionIdOnAgent.set('durable-1', undefined)
    })
    addEntry(history, 'durable-1', 'Echo 10:00', 1000, 'fake', '/work', { hasMessages: false })

    expect(rowOrder()).toEqual(['durable-1'])
  })

  it('hides the empty row once the live session closes', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'empty-1', 'Codex 15:17', 1000, 'fake', '/work', { hasMessages: false })
    pushSession(makeFakeSession({ id: 'empty-1', status: 'idle', sessionIdOnAgent: 'empty-1' }))
    expect(rowOrder()).toEqual(['empty-1'])

    act(() => {
      sessionCtl.liveById.delete('empty-1')
      sessionCtl.sessions.set([], undefined)
    })
    expect(rowOrder()).toEqual([])
  })
})

describe('SessionListBody — dormant rows', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  function pushSession(session: IAcpSession) {
    const { sessionCtl } = harness
    act(() => {
      sessionCtl.liveById.set(session.id, session)
      sessionCtl.sessions.set([...sessionCtl.sessions.get(), session], undefined)
    })
  }

  it('marks a reclaimed row asleep while keeping its live badges', () => {
    const { history } = harness
    addEntry(history, 'agent-1', 'reclaimed session', 1000)
    const session = makeFakeSession({
      id: 'agent-1',
      status: 'closed',
      sessionIdOnAgent: 'agent-1',
      dormant: true,
    })
    session.configOptions.set(
      [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          name: 'Model',
          currentValue: 'opus',
          options: [{ value: 'opus', name: 'Opus 4.7' }],
        },
      ],
      undefined,
    )
    pushSession(session)

    const row = screen.getByTestId('session-row-agent-1')
    const glyph = within(row).getByLabelText(
      'Session asleep to save memory — wakes when you use it',
    )
    expect(glyph.dataset['status']).toBe('dormant')
    // The reaper only stopped the process, so the row keeps reading its live
    // view-model rather than degrading to the plain history row.
    expect(within(row).getByText('Opus 4.7')).toBeTruthy()
  })

  it('wakes a dormant row in place on click instead of resuming a second session', () => {
    const { history, sessionCtl } = harness
    addEntry(history, 'agent-1', 'reclaimed session', 1000)
    const session = makeFakeSession({
      id: 'agent-1',
      status: 'closed',
      sessionIdOnAgent: 'agent-1',
      dormant: true,
    })
    pushSession(session)

    fireEvent.click(screen.getByTestId('session-row-agent-1'))
    expect(sessionCtl.setActiveFn).toHaveBeenCalledWith('agent-1')
    expect(session.ensureAwake).toHaveBeenCalledTimes(1)
    expect(sessionCtl.resumeSessionFn).not.toHaveBeenCalled()
  })
})

describe('SessionListBody — subdirectory vs foreign scoping', () => {
  it('shows a subdirectory row under workspace scope', async () => {
    const harness = await makeHarness({ scope: 'workspace' })
    addEntry(harness.history, 'sub', 'sub session', 1000, 'fake', '/work/sub')
    expect(rowOrder()).toEqual(['sub'])
    harness.dispose()
  })

  it('marks a subdirectory row as not foreign and keeps the rename button', async () => {
    const harness = await makeHarness()
    addEntry(harness.history, 'sub', 'sub session', 1000, 'fake', '/work/sub')
    const row = screen.getByTestId('session-row-sub')
    expect(row.dataset['foreign']).toBe('false')
    expect(screen.getByRole('button', { name: 'Rename session' })).toBeTruthy()
    harness.dispose()
  })

  it('activates a subdirectory row via resumeSession, not a read-only preview', async () => {
    const harness = await makeHarness()
    addEntry(harness.history, 'sub', 'sub session', 1000, 'fake', '/work/sub')
    fireEvent.click(screen.getByTestId('session-row-sub'))
    expect(harness.sessionCtl.resumeSessionFn).toHaveBeenCalledWith('sub')
    expect(sessionTabs(harness.groups)).toHaveLength(0)
    harness.dispose()
  })

  it('opens a foreign row as a read-only preview tab', async () => {
    const harness = await makeHarness()
    const entry = addEntry(harness.history, 'far', 'far session', 1000, 'fake', '/other')
    fireEvent.click(screen.getByTestId('session-row-far'))
    expect(harness.sessionCtl.resumeSessionFn).not.toHaveBeenCalled()
    const tabs = sessionTabs(harness.groups)
    expect(tabs).toHaveLength(1)
    expect(tabs[0]!.sessionId).toBe(entry.id)
    harness.dispose()
  })

  // Regression: IEditorService.openEditor dedupes only inside the active group,
  // so a preview whose tab already lives in another group got duplicated there.
  it('focuses a foreign preview tab sitting in another group instead of duplicating it', async () => {
    const harness = await makeHarness()
    const entry = addEntry(harness.history, 'far', 'far session', 1000, 'fake', '/other')
    const left = harness.groups.activeGroup
    const right = harness.groups.addGroup(left, GroupDirection.Right)
    // Both groups keep a tab: an *empty* group is auto-closed on the next model
    // change, and `addEntry` fires exactly one.
    left.openEditor(harness.inst.createInstance(AcpSessionEditorInput, 'other', 'fake', undefined))
    const existing = harness.inst.createInstance(
      AcpSessionEditorInput,
      entry.id,
      'fake',
      'far session',
    )
    right.openEditor(existing, { activate: false, pinned: true })
    harness.groups.activateGroup(left)

    fireEvent.click(screen.getByTestId('session-row-far'))

    expect(left.editors).toHaveLength(1)
    expect(right.editors).toHaveLength(1)
    expect(sessionTabs(harness.groups)).toHaveLength(2)
    expect(harness.groups.activeGroup).toBe(right)
    expect(right.activeEditor).toBe(existing)
    harness.dispose()
  })

  it('keeps a same-path row foreign when the authority differs', async () => {
    const harness = await makeHarness({
      folder: URI.from({ scheme: REMOTE_SCHEME, authority: 'host-1', path: '/repo' }),
    })
    addEntry(harness.history, 'r', 'remote session', 1000, 'fake', '/repo', { authority: 'host-2' })
    const row = screen.getByTestId('session-row-r')
    expect(row.dataset['foreign']).toBe('true')
    expect(screen.queryByRole('button', { name: 'Rename session' })).toBeNull()
    harness.dispose()
  })

  it('shows a folded relative-path chip for a subdirectory row', async () => {
    const harness = await makeHarness()
    addEntry(harness.history, 'deep', 'deep session', 1000, 'fake', '/work/a/b/c')
    const row = screen.getByTestId('session-row-deep')
    expect(row.textContent).toContain('a/…/c')
    expect(row.querySelector('[data-tooltip="/work/a/b/c"]')).toBeTruthy()
    harness.dispose()
  })
})

describe('SessionListBody — activating an already-open session', () => {
  /** A live, resident session plus its history row — the row the user clicks. */
  async function openHarness(): Promise<Harness> {
    const harness = await makeHarness()
    addEntry(harness.history, 'agent-1', 'live session', 1000)
    const session = makeFakeSession({
      id: 'agent-1',
      status: 'idle',
      sessionIdOnAgent: 'agent-1',
    })
    act(() => {
      harness.sessionCtl.liveById.set(session.id, session)
      harness.sessionCtl.sessions.set([...harness.sessionCtl.sessions.get(), session], undefined)
    })
    return harness
  }

  function sessionTab(harness: Harness, activate = true): AcpSessionEditorInput {
    const tab = harness.inst.createInstance(
      AcpSessionEditorInput,
      'agent-1',
      'fake',
      'live session',
    )
    harness.groups.activeGroup.openEditor(tab, { activate, pinned: true })
    return tab
  }

  // Regression: switching the active session was all this did, and the
  // activeSession autorun deliberately bails when the tab sits in another group
  // (it must not duplicate it) — so clicking the row did nothing at all.
  it('activates the group holding the session tab instead of doing nothing', async () => {
    const harness = await openHarness()
    const left = harness.groups.activeGroup
    const right = harness.groups.addGroup(left, GroupDirection.Right)
    // Both groups keep a tab: an *empty* group is auto-closed on the next model
    // change, and the tab we open below is exactly such a change.
    left.openEditor(harness.inst.createInstance(AcpSessionEditorInput, 'other', 'fake', undefined))
    const tab = harness.inst.createInstance(
      AcpSessionEditorInput,
      'agent-1',
      'fake',
      'live session',
    )
    right.openEditor(tab, { activate: false, pinned: true })
    harness.groups.activateGroup(left)

    fireEvent.click(screen.getByTestId('session-row-agent-1'))

    expect(harness.groups.activeGroup).toBe(right)
    expect(right.activeEditor).toBe(tab)
    expect(left.editors).toHaveLength(1)
    expect(sessionTabs(harness.groups)).toHaveLength(2)
    expect(harness.widgets.focusSessionInput).toHaveBeenCalledWith('agent-1')
    expect(harness.sessionCtl.resumeSessionFn).not.toHaveBeenCalled()
    harness.dispose()
  })

  it('re-activates the tab of the session that is already the active editor', async () => {
    const harness = await openHarness()
    const group = harness.groups.activeGroup
    const tab = sessionTab(harness)
    expect(group.activeEditor).toBe(tab)
    const activationId = group.activationId

    fireEvent.click(screen.getByTestId('session-row-agent-1'))

    // The activation id is what EditorGroupView's focus pass keys on, so
    // bumping it is exactly "focus went back to this editor".
    expect(group.activationId).toBeGreaterThan(activationId)
    expect(harness.groups.activeGroup).toBe(group)
    expect(group.editors).toHaveLength(1)
    expect(harness.widgets.focusSessionInput).toHaveBeenCalledWith('agent-1')
    harness.dispose()
  })

  it('still keys on the local id, not the durable one', async () => {
    const harness = await makeHarness()
    addEntry(harness.history, 'durable-1', 'resumed session', 1000)
    const session = makeFakeSession({
      id: 'local-1',
      status: 'idle',
      sessionIdOnAgent: 'durable-1',
    })
    act(() => {
      // The real service resolves either id (`_findSession`), and the history
      // row is keyed by the durable one while the tab/widgets use the local one.
      harness.sessionCtl.liveById.set(session.id, session)
      harness.sessionCtl.liveById.set('durable-1', session)
      harness.sessionCtl.sessions.set([...harness.sessionCtl.sessions.get(), session], undefined)
    })
    const group = harness.groups.activeGroup
    const tab = harness.inst.createInstance(
      AcpSessionEditorInput,
      'local-1',
      'fake',
      'resumed session',
    )
    group.openEditor(tab, { activate: true, pinned: true })

    fireEvent.click(screen.getByTestId('session-row-durable-1'))

    // Tabs and chat widgets are keyed by the local id, so a reveal that looked
    // up the row's durable id would miss and open a second tab.
    expect(group.editors).toHaveLength(1)
    expect(group.activeEditor).toBe(tab)
    expect(harness.widgets.focusSessionInput).toHaveBeenCalledWith('local-1')
    harness.dispose()
  })

  it('Ctrl+Enter opens the chat in a side group', async () => {
    const harness = await openHarness()
    focusRowAt(0)

    fireEvent.keyDown(list(), { key: 'Enter', ctrlKey: true })

    expect(harness.groups.groups).toHaveLength(2)
    const side = harness.groups.groups[1]!
    expect(side.editors).toHaveLength(1)
    expect(side.editors[0]).toBeInstanceOf(AcpSessionEditorInput)
    expect(sessionTabs(harness.groups)).toHaveLength(1)
    expect(harness.auxCalls).toHaveLength(0)
    harness.dispose()
  })

  it('Alt+Enter moves the chat into a new window', async () => {
    const harness = await openHarness()
    focusRowAt(0)

    fireEvent.keyDown(list(), { key: 'Enter', altKey: true })

    await vi.waitFor(() => expect(harness.auxCalls).toHaveLength(1))
    expect((harness.auxCalls[0]?.options as { mode?: string }).mode).toBe('open')
    expect(harness.groups.groups).toHaveLength(1)
    harness.dispose()
  })
})

describe('SessionListBody — automation provenance', () => {
  let harness: Harness
  beforeEach(async () => {
    harness = await makeHarness()
  })
  afterEach(() => {
    harness.dispose()
  })

  it('shows a trigger badge and the verdict summary on an automated row', () => {
    const { history } = harness
    addEntry(history, 'auto-1', 'triggered session', 1000, 'fake', '/work', {
      automation: {
        triggerId: 'swarm-triage',
        triggerName: 'Swarm 分诊',
        eventKey: 'swarm:42',
        runId: 'run-1',
      },
    })
    act(() => {
      history.setAutomationResult('auto-1', {
        verdict: 'escalate',
        summary: 'needs a human',
        outcome: 'completed',
      })
    })

    const badge = screen.getByTestId('session-row-auto-1-automation')
    expect(badge.getAttribute('aria-label')).toContain('Swarm 分诊')
    expect(badge.getAttribute('aria-label')).toContain('swarm:42')
    const summary = screen.getByTestId('session-row-auto-1-automation-summary')
    expect(summary.textContent).toContain('Needs review')
    expect(summary.textContent).toContain('needs a human')
  })

  it('omits the badge and summary for manual rows', () => {
    addEntry(harness.history, 'manual-1', 'manual session', 1000)
    expect(screen.queryByTestId('session-row-manual-1-automation')).toBeNull()
    expect(screen.queryByTestId('session-row-manual-1-automation-summary')).toBeNull()
  })

  it('offers View Report on an automated row and dispatches the command', () => {
    addEntry(harness.history, 'auto-1', 'triggered session', 1000, 'fake', '/work', {
      automation: {
        triggerId: 'swarm-triage',
        triggerName: 'Swarm 分诊',
        eventKey: 'swarm:42',
        runId: 'run-1',
      },
    })
    fireEvent.contextMenu(screen.getByTestId('session-row-auto-1'), { detail: 1 })

    fireEvent.click(screen.getByText('View Report'))

    expect(harness.executeCommand).toHaveBeenCalledWith('workbench.action.triggers.viewReport', {
      sessionId: 'auto-1',
    })
  })

  it('opens the report from the trigger badge without activating the row', () => {
    addEntry(harness.history, 'auto-1', 'triggered session', 1000, 'fake', '/work', {
      automation: {
        triggerId: 'swarm-triage',
        triggerName: 'Swarm 分诊',
        eventKey: 'swarm:42',
        runId: 'run-1',
      },
    })

    fireEvent.click(screen.getByTestId('session-row-auto-1-automation'))

    expect(harness.executeCommand).toHaveBeenCalledWith('workbench.action.triggers.viewReport', {
      sessionId: 'auto-1',
    })
    expect(sessionTabs(harness.groups)).toEqual([])
  })

  it('hides View Report on a manual row', () => {
    addEntry(harness.history, 'manual-1', 'manual session', 1000)
    fireEvent.contextMenu(screen.getByTestId('session-row-manual-1'), { detail: 1 })

    expect(screen.queryByText('View Report')).toBeNull()
  })

  it('filters the list by session source', () => {
    const { history, filterService } = harness
    addEntry(history, 'manual-1', 'manual session', 1000)
    addEntry(history, 'auto-1', 'triggered session', 2000, 'fake', '/work', {
      automation: {
        triggerId: 'swarm-triage',
        triggerName: 'Swarm 分诊',
        eventKey: 'swarm:42',
        runId: 'run-1',
      },
    })

    act(() => filterService.setSourceFilter('trigger'))
    expect(rowOrder()).toEqual(['auto-1'])

    act(() => filterService.setSourceFilter('manual'))
    expect(rowOrder()).toEqual(['manual-1'])

    act(() => filterService.setSourceFilter('all'))
    expect(rowOrder()).toEqual(['auto-1', 'manual-1'])
  })
})
