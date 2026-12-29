/*---------------------------------------------------------------------------------------------
 *  Tests for apps/editor/src/renderer/services/acp/acpSessionEditorInput.ts
 *--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from 'vitest'
import {
  Emitter,
  Event,
  IInstantiationService,
  InstantiationService,
  IUriIdentityService,
  IWorkspaceService,
  ServiceCollection,
  URI,
  observableValue,
  type IDialogService,
  type ISettableObservable,
  type IWorkspaceService as IWorkspaceServiceType,
  type IUriIdentityService as IUriIdentityServiceType,
  type ServicesAccessor,
} from '@universe-editor/platform'
import { AcpSessionEditorInput } from '../acpSessionEditorInput.js'
import {
  IAcpSessionService,
  type AcpSessionStatus,
  type IAcpSession,
  type IAcpSessionService as IAcpSessionServiceType,
} from '../acpSessionService.js'
import {
  IAcpSessionHistoryService,
  type AcpSessionHistoryEntry,
  type IAcpSessionHistoryService as IAcpSessionHistoryServiceType,
} from '../acpSessionHistory.js'
import {
  IAcpChatWidgetService,
  type IAcpChatWidgetService as IAcpChatWidgetServiceType,
} from '../acpChatWidgetService.js'

const stubWorkspace: IWorkspaceServiceType = {
  _serviceBrand: undefined,
  current: null,
  onDidChangeWorkspace: Event.None,
  recent: [],
  onDidChangeRecent: Event.None,
} as unknown as IWorkspaceServiceType

const stubUriIdentity: IUriIdentityServiceType = {
  _serviceBrand: undefined,
  platform: 'linux',
  isEqual: (a?: URI, b?: URI) => a?.toString() === b?.toString(),
  isEqualOrParent: () => false,
  getComparisonKey: (uri: URI) => uri.toString(),
  arePathsEqual: (a?: string, b?: string) => a === b,
  getPathComparisonKey: (p: string) => p,
  relativePathUnder: (root: string, child: string) => {
    const normRoot = root.replace(/\\/g, '/').replace(/\/$/, '')
    const normChild = child.replace(/\\/g, '/')
    if (normChild === normRoot) return ''
    return normChild.startsWith(normRoot + '/') ? normChild.slice(normRoot.length + 1) : null
  },
  createResourceMap: () => new Map() as never,
  createResourceSet: () => new Set() as never,
} as unknown as IUriIdentityServiceType

function makeAccessor(
  rows: AcpSessionHistoryEntry[] = [],
  opts: {
    getById?: (id: string) => IAcpSession | undefined
    focusSession?: (id: string) => boolean
    focusSessionInput?: (id: string) => boolean
    workspace?: IWorkspaceServiceType
    uriIdentity?: IUriIdentityServiceType
  } = {},
): {
  accessor: ServicesAccessor
  inst: IInstantiationService
  history: IAcpSessionHistoryServiceType
} {
  const sessions = {
    _serviceBrand: undefined,
    sessions: observableValue<readonly IAcpSession[]>('test.sessions', []),
    activeSessionId: observableValue<string | undefined>('test.activeId', undefined),
    activeSession: observableValue<IAcpSession | undefined>('test.active', undefined),
    getById: opts.getById ?? (() => undefined),
    setActive() {},
    async createSession(): Promise<IAcpSession> {
      throw new Error('unused')
    },
    async resumeSession(): Promise<IAcpSession> {
      throw new Error('unused')
    },
    async closeSession() {},
    async tryRestoreActiveSession() {},
    requestHydrateIfNeeded() {},
    async refreshSessions() {},
    async deleteOnAgent(): Promise<'ok' | 'unsupported' | 'unknown' | 'error'> {
      return 'unsupported'
    },
  } as unknown as IAcpSessionServiceType
  const entries = observableValue<readonly AcpSessionHistoryEntry[]>('test.history', rows)
  const history = {
    _serviceBrand: undefined,
    entries,
    get: (id: string) => entries.get().find((e) => e.sessionIdOnAgent === id),
    list: () => [],
    async initialize() {},
  } as unknown as IAcpSessionHistoryServiceType
  const chatWidget = {
    _serviceBrand: undefined,
    focusSession: opts.focusSession ?? (() => false),
    focusSessionInput: opts.focusSessionInput ?? (() => false),
  } as unknown as IAcpChatWidgetServiceType
  const services = new ServiceCollection()
  services.set(IAcpSessionService, sessions)
  services.set(IAcpSessionHistoryService, history)
  services.set(IAcpChatWidgetService, chatWidget)
  services.set(IWorkspaceService, opts.workspace ?? stubWorkspace)
  services.set(IUriIdentityService, opts.uriIdentity ?? stubUriIdentity)
  const inst = new InstantiationService(services)
  const accessor: ServicesAccessor = { get: (id) => inst.invokeFunction((a) => a.get(id)) }
  return { accessor, inst, history }
}

function makeInput(sessionId: string, agentId?: string): AcpSessionEditorInput {
  const { inst } = makeAccessor()
  return inst.createInstance(AcpSessionEditorInput, sessionId, agentId, undefined)
}

describe('AcpSessionEditorInput', () => {
  it('serialize/deserialize round-trips sessionId and agentId', () => {
    const { accessor, inst } = makeAccessor()
    const input = inst.createInstance(AcpSessionEditorInput, 'sess-1', 'claude-code', undefined)
    const restored = AcpSessionEditorInput.deserialize(input.serialize(), accessor)
    expect(restored?.sessionId).toBe('sess-1')
    expect(restored?.agentId).toBe('claude-code')
  })

  it('serialize omits agentId when not provided so payload stays minimal', () => {
    const input = makeInput('sess-2')
    const payload = JSON.parse(input.serialize())
    expect(payload.sessionId).toBe('sess-2')
    expect('agentId' in payload).toBe(false)
  })

  it('serialize persists the current title so the tab can render it before history hydrates', () => {
    const { inst } = makeAccessor()
    const input = inst.createInstance(AcpSessionEditorInput, 'sess-2t', 'fake', '我的会话')
    const payload = JSON.parse(input.serialize())
    expect(payload.title).toBe('我的会话')
  })

  it('deserialize accepts payloads without agentId', () => {
    const { accessor } = makeAccessor()
    const restored = AcpSessionEditorInput.deserialize(
      JSON.stringify({ sessionId: 'sess-3' }),
      accessor,
    )
    expect(restored?.sessionId).toBe('sess-3')
    expect(restored?.agentId).toBeUndefined()
  })

  it('deserialize preserves persisted title even when no live session and no history entry exists', () => {
    const { accessor } = makeAccessor()
    const restored = AcpSessionEditorInput.deserialize(
      JSON.stringify({ sessionId: 'sess-3t', title: '上次的会话' }),
      accessor,
    )
    expect(restored?.getName()).toBe('上次的会话')
  })

  it('deserialize ignores malformed payloads', () => {
    const { accessor } = makeAccessor()
    expect(AcpSessionEditorInput.deserialize('not-json', accessor)).toBeNull()
    expect(
      AcpSessionEditorInput.deserialize(JSON.stringify({ sessionId: 42 }), accessor),
    ).toBeNull()
    expect(AcpSessionEditorInput.deserialize(42 as unknown, accessor)).toBeNull()
  })

  it('deserialize discards agentId of wrong type while keeping sessionId', () => {
    const { accessor } = makeAccessor()
    const restored = AcpSessionEditorInput.deserialize(
      JSON.stringify({ sessionId: 'sess-4', agentId: 7 }),
      accessor,
    )
    expect(restored?.sessionId).toBe('sess-4')
    expect(restored?.agentId).toBeUndefined()
  })

  it('resource is keyed by sessionId so two inputs with the same id collapse', () => {
    const { inst } = makeAccessor()
    const a = inst.createInstance(AcpSessionEditorInput, 'sess-9', 'fake', undefined)
    const b = inst.createInstance(AcpSessionEditorInput, 'sess-9', 'fake', undefined)
    expect(a.resource.toString()).toBe(b.resource.toString())
    expect(a.matches(b)).toBe(true)
  })

  it('resource path encodes the sessionId', () => {
    const input = makeInput('sess-10')
    expect(input.resource.path).toBe('/acp/session/sess-10')
  })

  it('focus() resolves a durable sessionId (split clone) to the live local id before routing', () => {
    const focusSession = vi.fn(() => true)
    const live = {
      id: 'local-1',
      sessionIdOnAgent: observableValue<string | undefined>('test.agentId', 'echo-1'),
    } as unknown as IAcpSession
    const { inst } = makeAccessor([], {
      getById: (id) => (id === 'echo-1' ? live : undefined),
      focusSession,
    })
    // A split clone round-trips serialize/deserialize, which stores the durable
    // sessionIdOnAgent — so its `sessionId` is the agent id, not the local id.
    const clone = inst.createInstance(AcpSessionEditorInput, 'echo-1', 'claude-code', undefined)
    expect(clone.focus()).toBe(true)
    expect(focusSession).toHaveBeenCalledWith('local-1')
  })

  // Group activation routes through focusSession (restore the surface the user
  // left on), never through focusSessionInput (which means "focus the prompt").
  it('focus() restores the remembered surface rather than always the prompt input', () => {
    const focusSession = vi.fn(() => true)
    const focusSessionInput = vi.fn(() => true)
    const { inst } = makeAccessor([], { focusSession, focusSessionInput })
    const input = inst.createInstance(AcpSessionEditorInput, 'sess-11', 'fake', undefined)
    expect(input.focus()).toBe(true)
    expect(focusSession).toHaveBeenCalledWith('sess-11')
    expect(focusSessionInput).not.toHaveBeenCalled()
  })

  it('focus() falls back to sessionId when the live session is gone', () => {
    const focusSession = vi.fn(() => false)
    const { inst } = makeAccessor([], { focusSession })
    const input = inst.createInstance(AcpSessionEditorInput, 'gone-1', 'claude-code', undefined)
    expect(input.focus()).toBe(false)
    expect(focusSession).toHaveBeenCalledWith('gone-1')
  })

  it('isSideTask is true only when the history row carries a sideTaskOf flag', () => {
    const sideRow: AcpSessionHistoryEntry = {
      id: 'side-1',
      agentId: 'fake',
      sessionIdOnAgent: 'side-1',
      title: 'side chat',
      createdAt: 1,
      lastUsedAt: 1,
      sideTaskOf: 'parent-1',
      sideTaskQuote: 'quoted',
    }
    const { inst } = makeAccessor([sideRow])
    expect(inst.createInstance(AcpSessionEditorInput, 'side-1', 'fake', undefined).isSideTask).toBe(
      true,
    )
    expect(inst.createInstance(AcpSessionEditorInput, 'sess-x', 'fake', undefined).isSideTask).toBe(
      false,
    )
  })

  it('opts into lazy layout-preserving keep-alive and forwards visibility', () => {
    const input = makeInput('sess-keep-alive')
    expect(input.keepAliveWhenInactive).toBe(true)
    expect(input.lazyKeepAliveMount).toBe(true)
    expect(input.preserveLayoutWhenInactive).toBe(true)
    expect(input.isVisible).toBe(true)
    input.setVisible(false)
    expect(input.isVisible).toBe(false)
    input.setVisible(true)
    expect(input.isVisible).toBe(true)
    input.dispose()
  })

  it('is reclaimable only while a live session exists', () => {
    const state: { live?: IAcpSession } = {}
    const { inst } = makeAccessor([], { getById: () => state.live })
    const input = inst.createInstance(AcpSessionEditorInput, 'sess-reclaim', 'fake', undefined)
    expect(input.reclaimableWhenHidden).toBe(false)

    state.live = { id: 'sess-reclaim' } as unknown as IAcpSession
    expect(input.reclaimableWhenHidden).toBe(true)
    input.dispose()
  })

  describe('cwd badge (hasSubdirCwd)', () => {
    const withWorkspace = (): IWorkspaceServiceType => ({
      ...stubWorkspace,
      current: { folder: URI.file('X:/workspace'), name: 'workspace' },
    })

    const rowWithCwd = (id: string, cwd: string): AcpSessionHistoryEntry => ({
      id,
      agentId: 'fake',
      sessionIdOnAgent: id,
      title: id,
      createdAt: 1,
      lastUsedAt: 1,
      cwd,
    })

    it('is false without a workspace or without a cwd', () => {
      const { inst } = makeAccessor([])
      expect(
        inst
          .createInstance(AcpSessionEditorInput, 'sess-nil', 'fake', undefined)
          .hasSubdirCwd.get(),
      ).toBe(false)
    })

    it('is false for a root-level cwd', () => {
      const { inst } = makeAccessor([rowWithCwd('sess-root', 'X:/workspace')], {
        workspace: withWorkspace(),
      })
      expect(
        inst
          .createInstance(AcpSessionEditorInput, 'sess-root', 'fake', undefined)
          .hasSubdirCwd.get(),
      ).toBe(false)
    })

    it('is true for a strict subdirectory cwd', () => {
      const rows = [rowWithCwd('sess-sub', 'X:/workspace/packages/platform')]
      const { inst } = makeAccessor(rows, { workspace: withWorkspace() })
      expect(
        inst
          .createInstance(AcpSessionEditorInput, 'sess-sub', 'fake', undefined)
          .hasSubdirCwd.get(),
      ).toBe(true)
    })

    it('is false for a cwd outside the workspace', () => {
      const { inst } = makeAccessor([rowWithCwd('sess-out', 'X:/other')], {
        workspace: withWorkspace(),
      })
      expect(
        inst
          .createInstance(AcpSessionEditorInput, 'sess-out', 'fake', undefined)
          .hasSubdirCwd.get(),
      ).toBe(false)
    })

    it('prefers the live session cwd and updates when the history row hydrates', () => {
      const live = {
        id: 'sess-live',
        cwd: 'X:/workspace/apps',
        sessionIdOnAgent: observableValue<string | undefined>('test.agentId', 'sess-live'),
      } as unknown as IAcpSession
      const { inst, history } = makeAccessor([], {
        workspace: withWorkspace(),
        getById: (id) => (id === 'sess-live' ? live : undefined),
      })
      const input = inst.createInstance(AcpSessionEditorInput, 'sess-live', 'fake', undefined)
      expect(input.hasSubdirCwd.get()).toBe(true)

      // History row appears later (e.g. a not-yet-live restored input): the
      // judgement flips accordingly without manual refresh.
      const input2 = inst.createInstance(AcpSessionEditorInput, 'sess-later', 'fake', undefined)
      expect(input2.hasSubdirCwd.get()).toBe(false)
      ;(history.entries as unknown as ISettableObservable<readonly AcpSessionHistoryEntry[]>).set(
        [rowWithCwd('sess-later', 'X:/workspace/apps/editor')],
        undefined,
      )
      expect(input2.hasSubdirCwd.get()).toBe(true)
    })

    it('stops tracking workspace changes after dispose', () => {
      const emitter = new Emitter<IWorkspaceServiceType['current']>()
      let current: IWorkspaceServiceType['current'] = null
      const workspace = {
        ...stubWorkspace,
        get current() {
          return current
        },
        onDidChangeWorkspace: emitter.event,
      } as unknown as IWorkspaceServiceType
      const rows = [rowWithCwd('sess-disp', 'X:/workspace/apps')]
      const { inst } = makeAccessor(rows, { workspace })
      const input = inst.createInstance(AcpSessionEditorInput, 'sess-disp', 'fake', undefined)
      // No workspace yet → badge off even though the cwd is a subdirectory shape.
      expect(input.hasSubdirCwd.get()).toBe(false)

      current = { folder: URI.file('X:/workspace'), name: 'workspace' }
      emitter.fire(current)
      expect(input.hasSubdirCwd.get()).toBe(true)

      input.dispose()
      current = null
      emitter.fire(null)
      // Listener released with the input → badge stays at its last value.
      expect(input.hasSubdirCwd.get()).toBe(true)
      emitter.dispose()
    })
  })

  describe('side task count', () => {
    const row = (id: string, sideTaskOf?: string): AcpSessionHistoryEntry => ({
      id,
      agentId: 'fake',
      sessionIdOnAgent: id,
      title: id,
      createdAt: 1,
      lastUsedAt: 1,
      ...(sideTaskOf !== undefined ? { sideTaskOf } : {}),
    })

    it('counts direct children only', () => {
      const rows = [
        row('parent'),
        row('side-a', 'parent'),
        row('side-b', 'parent'),
        row('grandchild', 'side-a'),
      ]
      const { inst } = makeAccessor(rows)
      const input = inst.createInstance(AcpSessionEditorInput, 'parent', 'fake', undefined)
      expect(input.sideTaskCount.get()).toBe(2)
    })

    it('is zero without side tasks', () => {
      const { inst } = makeAccessor([row('parent'), row('plain')])
      const input = inst.createInstance(AcpSessionEditorInput, 'parent', 'fake', undefined)
      expect(input.sideTaskCount.get()).toBe(0)
    })

    it('resolves the durable id when the tab still holds the local id', () => {
      const durableId = observableValue<string | undefined>('t.sid', undefined)
      const live = { id: 'local-parent', sessionIdOnAgent: durableId } as unknown as IAcpSession
      const rows = [row('durable-parent'), row('side-a', 'durable-parent')]
      const { inst } = makeAccessor(rows, { getById: () => live })
      const input = inst.createInstance(AcpSessionEditorInput, 'local-parent', 'fake', undefined)
      expect(input.sideTaskCount.get()).toBe(0)

      durableId.set('durable-parent', undefined)
      expect(input.sideTaskCount.get()).toBe(1)
    })

    it('tracks side-task additions and removals without rebuilding the input', () => {
      const { inst, history } = makeAccessor([row('parent')])
      const entries = history.entries as unknown as ISettableObservable<
        readonly AcpSessionHistoryEntry[]
      >
      const input = inst.createInstance(AcpSessionEditorInput, 'parent', 'fake', undefined)
      expect(input.sideTaskCount.get()).toBe(0)

      entries.set([row('parent'), row('side-a', 'parent')], undefined)
      expect(input.sideTaskCount.get()).toBe(1)

      entries.set([row('parent')], undefined)
      expect(input.sideTaskCount.get()).toBe(0)
    })

    it('does not change the tab title when the count changes', () => {
      const { inst, history } = makeAccessor([row('parent')])
      const entries = history.entries as unknown as ISettableObservable<
        readonly AcpSessionHistoryEntry[]
      >
      const input = inst.createInstance(AcpSessionEditorInput, 'parent', 'fake', undefined)
      const title = input.getName()

      entries.set([row('parent'), row('side-a', 'parent')], undefined)
      expect(input.getName()).toBe(title)
    })
  })

  describe('confirmClose', () => {
    function fakeSession(opts: {
      status?: AcpSessionStatus
      backgroundTasks?: number
    }): IAcpSession {
      return {
        id: 'sess-1',
        title: 'Session one',
        sessionIdOnAgent: observableValue<string | undefined>('t.sid', 'sess-1'),
        status: observableValue<AcpSessionStatus>('t.status', opts.status ?? 'idle'),
        isDormant: observableValue<boolean>('t.dormant', false),
        backgroundTaskCount: observableValue<number>('t.bg', opts.backgroundTasks ?? 0),
        pendingElicitation: observableValue('t.pe', undefined),
        pendingPermission: observableValue('t.pp', undefined),
      } as unknown as IAcpSession
    }

    function makeInput(session: IAcpSession): {
      input: AcpSessionEditorInput
      confirm: ReturnType<typeof vi.fn>
    } {
      const { inst } = makeAccessor([], { getById: () => session })
      const input = inst.createInstance(AcpSessionEditorInput, 'sess-1', 'claude-code', undefined)
      return { input, confirm: vi.fn().mockResolvedValue({ confirmed: false }) }
    }

    // Closing the tab disposes the session and kills the agent process under it.
    // The prompt RPC having settled is not the end of the work, so a background
    // task must still raise the confirmation instead of slipping through.
    it('asks before closing while background tasks outlive the settled turn', async () => {
      const { input, confirm } = makeInput(fakeSession({ status: 'idle', backgroundTasks: 1 }))
      const dialog = { confirm } as unknown as IDialogService

      expect(await input.confirmClose(dialog)).toBe(false)
      expect(confirm).toHaveBeenCalledTimes(1)
    })

    it('closes a genuinely settled session without asking', async () => {
      const { input, confirm } = makeInput(fakeSession({ status: 'idle' }))
      const dialog = { confirm } as unknown as IDialogService

      expect(await input.confirmClose(dialog)).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
    })

    it('asks while the turn is still in flight', async () => {
      const { input, confirm } = makeInput(fakeSession({ status: 'running' }))
      const dialog = { confirm } as unknown as IDialogService

      expect(await input.confirmClose(dialog)).toBe(false)
      expect(confirm).toHaveBeenCalledTimes(1)
    })
  })
})
