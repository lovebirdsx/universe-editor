/*---------------------------------------------------------------------------------------------
 *  Tests for ChatBody / ChatScroll — mouse click selects a timeline item (so
 *  Alt+J/K navigate relative to it) and the focused item survives an unmount →
 *  remount cycle via AcpChatViewStateCache (editor-tab / session switch).
 *--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { render, cleanup, act, fireEvent } from '@testing-library/react'
import {
  Action2,
  Emitter,
  Event,
  IConfigurationService,
  ICommandService,
  IContextKeyService,
  ContextKeyService,
  IEditorGroupsService,
  type IEditorGroupsService as IEditorGroupsServiceType,
  IEditorResolverService,
  IFileSearchService,
  IFileService,
  GroupDirection,
  InstantiationService,
  IUriIdentityService,
  IWorkspaceService,
  MenuId,
  observableValue,
  registerAction2,
  ServiceCollection,
  URI,
  localize2,
  type ISettableObservable,
  type ServicesAccessor,
} from '@universe-editor/platform'
import type {
  IEditorGroup,
  IFileSearchService as IFileSearchServiceType,
  IFileService as IFileServiceType,
  IUriIdentityService as IUriIdentityServiceType,
  IWorkspaceService as IWorkspaceServiceType,
} from '@universe-editor/platform'
import type {
  AcpMessage,
  AcpPendingElicitation,
  AcpPendingPermission,
  AcpPlanEntry,
  AcpRecoveryState,
  AcpSessionStatus,
  AcpToolCall,
  AcpUsage,
  IAcpSession,
  SelectionContext,
  TimelineItem,
} from '../../../services/acp/session/acpSessionService.js'
import type { CollapseMode } from '../../../services/acp/session/acpChatViewStateCache.js'
import { nextCollapseMode } from '../../../services/acp/session/acpCollapseMode.js'
import { IAcpSessionService } from '../../../services/acp/session/acpSessionService.js'
import {
  IAcpSessionHistoryService,
  type AcpSessionHistoryEntry,
  type IAcpSessionHistoryService as IAcpSessionHistoryServiceType,
} from '../../../services/acp/session/acpSessionHistory.js'
import { IAcpAgentRegistry } from '../../../services/acp/acpAgentRegistry.js'
import {
  IAcpChatWidgetService,
  type AcpChatWidget,
  type IAcpChatWidgetService as IAcpChatWidgetServiceType,
} from '../../../services/acp/session/acpChatWidgetService.js'
import {
  AcpChatViewStateCache,
  type AcpChatScrollPersister,
  type AcpChatScrollSnapshot,
} from '../../../services/acp/session/acpChatViewStateCache.js'
import { AcpSessionOutlineRegistry } from '../../../services/acp/session/acpSessionOutlineRegistry.js'
import { MarkdownPreviewRegistry } from '../../../services/editor/MarkdownPreviewRegistry.js'
import { memoryTrimmedNotice } from '../../../services/acp/session/acpSession.js'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { __resetVimSurfacesForTests, getActiveVimSurface } from '@universe-editor/workbench-ui'
import { ChatBody } from '../ChatBody.js'
import { AcpSessionEditorInput } from '../../../services/acp/session/acpSessionEditorInput.js'
import { ServicesContext } from '../../useService.js'
import { EditorGroupsService } from '../../../services/editor/EditorGroupsService.js'
import { EditorGroupContext, EditorPresentationIdContext } from '../../editor/EditorGroupContext.js'
import styles from '../agents.module.css'
import { IAcpPromptHistoryService } from '../../../services/acp/session/acpPromptHistoryService.js'
import { IAcpSlashCommandUsageService } from '../../../services/acp/session/acpSlashCommandUsageService.js'
import { ISessionBookmarkService } from '../../../services/acp/session/sessionBookmarkService.js'
import { IFocusScopeService } from '../../../services/focus/FocusScopeService.js'
import { FakeFocusScopeService } from '../../../services/focus/testing/fakeFocusScopeService.js'

afterEach(() => {
  cleanup()
  __resetVimSurfacesForTests()
  AcpChatViewStateCache._resetForTests()
  AcpSessionOutlineRegistry._resetForTests()
  MarkdownPreviewRegistry._resetForTests()
})

class FakeScrollPersister implements AcpChatScrollPersister {
  readonly store = new Map<string, AcpChatScrollSnapshot>()
  readonly saved: Array<{ sessionId: string; snapshot: AcpChatScrollSnapshot }> = []
  initialize(): Promise<void> {
    return Promise.resolve()
  }
  get(sessionId: string): AcpChatScrollSnapshot | undefined {
    return this.store.get(sessionId)
  }
  save(sessionId: string, snapshot: AcpChatScrollSnapshot): void {
    this.saved.push({ sessionId, snapshot })
    this.store.set(sessionId, snapshot)
  }
}

const focusedClass = styles['timelineSlotFocused'] as string
const emptySessionClass = styles['chatEmptySession'] as string

class CaptureChatContextArgAction extends Action2 {
  static readonly ID = 'test.acpChatContext.captureArg'
  constructor() {
    super({
      id: CaptureChatContextArgAction.ID,
      title: localize2('test.acpChatContext.captureArg', 'Capture Session Arg'),
      menu: [{ id: MenuId.AcpChatContext, group: 'z_test', order: 1 }],
    })
  }

  override run(_accessor: ServicesAccessor): void {}
}

function makeMessage(id: string, text: string): AcpMessage {
  return { id, role: 'agent', text, blocks: [{ type: 'text', text }], streaming: false }
}

function makeSession(
  id: string,
  items: readonly TimelineItem[],
  opts: {
    isReplayingHistory?: boolean
    forkSupported?: boolean
    rewindSupported?: boolean
    readOnly?: boolean
    dormant?: boolean
    status?: AcpSessionStatus
    recoveryState?: AcpRecoveryState
    queuedPromptMessageIds?: readonly string[]
    plan?: readonly AcpPlanEntry[]
    cwd?: string
    automation?: IAcpSession['automation']
  } = {},
): IAcpSession {
  const collapseMode = observableValue<CollapseMode>('t.collapse', 'default')
  return {
    id,
    agentId: 'fake',
    title: 'Fake',
    sessionIdOnAgent: observableValue<string | undefined>('t.sidOnAgent', id),
    authority: undefined,
    automation: opts.automation,
    cwd: opts.cwd,
    messages: observableValue<readonly AcpMessage[]>('t.messages', []),
    toolCalls: observableValue<readonly AcpToolCall[]>('t.toolCalls', []),
    plan: observableValue<readonly AcpPlanEntry[]>('t.plan', opts.plan ?? []),
    timeline: observableValue<readonly TimelineItem[]>('t.timeline', items),
    status: observableValue<AcpSessionStatus>('t.status', opts.status ?? 'idle'),
    queuedPromptMessageIds: observableValue<ReadonlySet<string>>(
      't.queued',
      new Set(opts.queuedPromptMessageIds ?? []),
    ),
    isDormant: observableValue<boolean>('t.dormant', opts.dormant ?? false),
    isReplayingHistory: observableValue<boolean>('t.replay', opts.isReplayingHistory ?? false),
    usage: observableValue<AcpUsage | undefined>('t.usage', undefined),
    pendingPermission: observableValue<AcpPendingPermission | undefined>('t.perm', undefined),
    pendingElicitation: observableValue('t.elicitation', undefined),
    backgroundTaskCount: observableValue<number>('t.bg', 0),
    configOptions: observableValue<readonly SessionConfigOption[]>('t.cfg', []),
    availableCommands: observableValue('t.cmds', []),
    mcpServers: observableValue('t.mcp', []),
    mcpServerSelection: observableValue<readonly string[] | null>('t.mcpSel', null),
    collapseMode,
    accumulatedRunningMs: observableValue('t.arm', 0),
    runningStartedAt: observableValue<number | undefined>('t.rsa', undefined),
    imageSupported: observableValue<boolean>('t.imageSupported', false),
    forkSupported: observableValue<boolean>('t.forkSupported', opts.forkSupported ?? false),
    rewindSupported: observableValue<boolean>('t.rewindSupported', opts.rewindSupported ?? false),
    readOnly: opts.readOnly ?? false,
    onDidCancelForRestore: Event.None,
    setCollapseMode: (next: CollapseMode) => collapseMode.set(next, undefined),
    cycleCollapseMode: () => {
      collapseMode.set(nextCollapseMode(collapseMode.get()), undefined)
    },
    presentPermission: () => {},
    recoveryState: observableValue<AcpRecoveryState | undefined>('t.recovery', opts.recoveryState),
    cancelRecovery: () => {},
    retryRecovery: () => Promise.resolve(),
    sendPrompt: vi.fn().mockResolvedValue(undefined),
    cancelTurn: vi.fn().mockResolvedValue(undefined),
    close: () => Promise.resolve(),
    setConfigOption: () => Promise.resolve(),
  } as unknown as IAcpSession
}

const stubFileService = {
  _serviceBrand: undefined,
  async listRecursive() {
    return []
  },
} as unknown as IFileServiceType

const stubFileSearch = {
  _serviceBrand: undefined,
  async search() {
    return {
      results: [],
      limitHit: false,
      filesWalked: 0,
      directoriesWalked: 0,
      durationMs: 0,
    }
  },
} as IFileSearchServiceType

const stubWorkspaceService = {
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

function workspaceWithFolder(folder: string): IWorkspaceServiceType {
  return {
    ...stubWorkspaceService,
    current: { folder: URI.file(folder), name: 'workspace' },
  } as unknown as IWorkspaceServiceType
}

interface InstantiationOverrides {
  widget?: Partial<IAcpChatWidgetServiceType>
  history?: Partial<IAcpSessionHistoryServiceType>
  groups?: IEditorGroupsServiceType
  workspace?: IWorkspaceServiceType
  uriIdentity?: IUriIdentityServiceType
  config?: IConfigurationService
}

function makeInstantiation(
  onRegister?: (w: AcpChatWidget) => void,
  onCommand?: (id: string, ...args: unknown[]) => void,
  overrides: InstantiationOverrides = {},
) {
  const services = new ServiceCollection()
  services.set(IContextKeyService, new ContextKeyService())
  services.set(IAcpSessionService, {
    _serviceBrand: undefined,
    activeSession: observableValue<IAcpSession | undefined>('t.active', undefined),
    mcpServerDefinitions: observableValue('t.mcpDefs', []),
    getById: () => undefined,
  } as unknown as IAcpSessionService)
  services.set(IAcpSessionHistoryService, {
    _serviceBrand: undefined,
    entries: observableValue<readonly AcpSessionHistoryEntry[]>('t.sessionHistory', []),
    get: () => undefined,
    ...overrides.history,
  } as unknown as IAcpSessionHistoryService)
  services.set(IEditorGroupsService, overrides.groups ?? new EditorGroupsService())
  services.set(IAcpAgentRegistry, {
    _serviceBrand: undefined,
    defaultAgentId: () => 'fake',
  } as unknown as IAcpAgentRegistry)
  services.set(IAcpChatWidgetService, {
    _serviceBrand: undefined,
    lastFocusedWidget: undefined,
    register: (w: AcpChatWidget) => {
      onRegister?.(w)
      return { dispose() {} }
    },
    focusSessionInput: () => false,
    focusSession: () => false,
    setTurnRunning: () => {},
    setHasSelection: () => {},
    setReadOnly: () => {},
    setForkSupported: () => {},
    setRewindSupported: () => {},
    setSessionAutomation: () => {},
    setSlotTarget: () => {},
    setContextTarget: () => {},
    setPopoverOpen: () => {},
    setFindVisible: () => {},
    setImageUndoState: () => {},
    ...overrides.widget,
  } as unknown as IAcpChatWidgetService)
  services.set(IEditorResolverService, {
    _serviceBrand: undefined,
    openEditor: () => Promise.resolve(undefined),
  } as unknown as IEditorResolverService)
  services.set(IFileService, stubFileService)
  services.set(IFileSearchService, stubFileSearch)
  services.set(IWorkspaceService, overrides.workspace ?? stubWorkspaceService)
  services.set(IUriIdentityService, overrides.uriIdentity ?? stubUriIdentity)
  services.set(IFocusScopeService, new FakeFocusScopeService())
  services.set(
    IConfigurationService,
    overrides.config ??
      ({
        _serviceBrand: undefined,
        get: () => undefined,
        onDidChangeConfiguration: Event.None,
      } as unknown as IConfigurationService),
  )
  services.set(ICommandService, {
    _serviceBrand: undefined,
    executeCommand: (id: string, ...args: unknown[]) => {
      onCommand?.(id, ...args)
      return Promise.resolve(undefined)
    },
  } as unknown as ICommandService)
  services.set(IAcpPromptHistoryService, {
    _serviceBrand: undefined,
    entries: observableValue<readonly string[]>('t.history', []),
    push: () => {},
  } as IAcpPromptHistoryService)
  services.set(IAcpSlashCommandUsageService, {
    _serviceBrand: undefined,
    entries: observableValue<readonly string[]>('t.slashUsage', []),
    record: () => {},
  } as IAcpSlashCommandUsageService)
  services.set(ISessionBookmarkService, {
    _serviceBrand: undefined,
    revision: observableValue<number>('t.bookmarks.revision', 0),
    initialize: () => Promise.resolve(),
    toggle: () => {},
    jump: () => {},
    clearActiveSession: () => {},
    bookmarksForSession: () => new Map<string, number>(),
    list: () => [],
  } as unknown as ISessionBookmarkService)
  return new InstantiationService(services)
}

function renderChat(session: IAcpSession, overrides: InstantiationOverrides = {}) {
  const inst = makeInstantiation(undefined, undefined, overrides)
  return render(
    <ServicesContext.Provider value={inst}>
      <ChatBody session={session} />
    </ServicesContext.Provider>,
  )
}

function renderChatWithWidget(session: IAcpSession, overrides: InstantiationOverrides = {}) {
  const widgetRef: { current?: AcpChatWidget } = {}
  const inst = makeInstantiation(
    (w) => {
      widgetRef.current = w
    },
    undefined,
    overrides,
  )
  const result = render(
    <ServicesContext.Provider value={inst}>
      <ChatBody session={session} />
    </ServicesContext.Provider>,
  )
  return { ...result, widgetRef }
}

function createTestConfig(values: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(values))
  const emitter = new Emitter<{ affectsConfiguration(key: string): boolean }>()
  const service = {
    _serviceBrand: undefined,
    get: (key: string) => store.get(key),
    onDidChangeConfiguration: emitter.event,
  } as unknown as IConfigurationService
  return {
    service,
    set(key: string, value: unknown) {
      store.set(key, value)
      emitter.fire({ affectsConfiguration: (candidate) => candidate === key })
    },
  }
}

function slotEl(container: HTMLElement, key: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-timeline-key="${key}"]`)
  if (!el) throw new Error(`no slot for ${key}`)
  return el
}

const makeTaskCall = (id: string, children: AcpToolCall['children']): AcpToolCall => ({
  id,
  title: 'Task',
  // 'other' defaults to collapsed under the default mode — the tests drive the
  // chevron to expand, exercising the same fold state the renderer consults.
  kind: 'other',
  status: 'completed',
  text: '',
  blocks: [],
  diffs: [],
  ...(children !== undefined ? { children } : {}),
})

const childMessage = (id: string, text: string) =>
  ({ kind: 'message', id, message: makeMessage(id, text) }) as const

const childToolCall = (id: string, title: string) =>
  ({
    kind: 'toolCall',
    id,
    call: { id, title, kind: 'read', status: 'completed', text: '', blocks: [], diffs: [] },
  }) as const

/** Any card by sticky key — the only locator that reaches nested (sub-agent) cards. */
function stickyEl(container: HTMLElement, key: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-sticky-key="${key}"]`)
  if (!el) throw new Error(`no element for sticky key ${key}`)
  return el
}

// The first toggle in a card's subtree is the card's own: an expanded card renders
// its children — nested toggles included — below its header.
function collapseToggle(el: HTMLElement): HTMLElement {
  const toggle = el.querySelector<HTMLElement>('[data-testid="acp-collapsible-toggle"]')
  if (!toggle) throw new Error('no collapse toggle')
  return toggle
}

function toggleStickyCard(container: HTMLElement, key: string): void {
  act(() => {
    fireEvent.click(collapseToggle(stickyEl(container, key)))
  })
}

function toggleCard(container: HTMLElement, key: string): void {
  act(() => {
    fireEvent.click(collapseToggle(slotEl(container, key)))
  })
}

describe('ChatBody — click to focus a timeline item', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
  ]

  it('marks the clicked timeline item as focused', () => {
    const { container } = renderChat(makeSession('s1', items))
    const second = slotEl(container, 'm:b')
    expect(second.className).not.toContain(focusedClass)
    act(() => {
      fireEvent.click(second)
    })
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
  })

  it('passes the session id and the clicked card to chat context menu commands', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const command = vi.fn()
      const setSlotTarget = vi.fn()
      const inst = makeInstantiation(undefined, command, { widget: { setSlotTarget } })
      const oneMessage: readonly TimelineItem[] = [
        { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
      ]
      const { container, getByText } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s-menu', oneMessage)} />
        </ServicesContext.Provider>,
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:a',
      })
      // The card descriptor the menu `when` clauses read — an agent message is a
      // foldable card but carries no rewind / fork anchor.
      expect(setSlotTarget).toHaveBeenCalledWith({
        slotKey: 'm:a',
        messageId: undefined,
        card: true,
        message: true,
        collapsed: false,
        userMessage: false,
        subAgent: false,
        nested: false,
        createdFile: undefined,
      })
    } finally {
      disposable.dispose()
    }
  })

  it('drops the card from the args when the click resolves to no item', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const command = vi.fn()
      const setSlotTarget = vi.fn()
      const inst = makeInstantiation(undefined, command, { widget: { setSlotTarget } })
      const { container, getByText } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s-menu', items)} />
        </ServicesContext.Provider>,
      )

      // The plan bar's pseudo slot key resolves to no timeline item, and the
      // container itself carries no key at all — neither may reach the args.
      fireEvent.contextMenu(container.querySelector('[data-testid="acp-timeline"]')!, { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
      })
      expect(setSlotTarget).toHaveBeenCalledWith(undefined)
    } finally {
      disposable.dispose()
    }
  })

  it('pulls DOM focus into the scroll container so Alt+J/K can fire', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = container.querySelector<HTMLElement>(
      '[data-testid="acp-timeline"]',
    )!.parentElement!
    expect(scroll).not.toBe(container.ownerDocument.activeElement)
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    expect(container.ownerDocument.activeElement).toBe(scroll)
  })

  it('opens the menu on the focused slot via the ContextMenu key with the first row highlighted', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const { container, getByRole, getByText } = renderChat(makeSession('s1', items))
      act(() => {
        fireEvent.click(slotEl(container, 'm:b'))
      })
      const scroll = container.querySelector<HTMLElement>(
        '[data-testid="acp-timeline"]',
      )!.parentElement!
      fireEvent.keyDown(scroll, { key: 'ContextMenu' })
      const menu = getByRole('menu')
      expect(menu.querySelector('[data-active]')).not.toBeNull()
      fireEvent.click(getByText('Capture Session Arg'))
    } finally {
      disposable.dispose()
    }
  })

  it('pulls DOM focus into the scroll container on keyboard navigation', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = container.querySelector<HTMLElement>(
      '[data-testid="acp-timeline"]',
    )!.parentElement!
    // Focus elsewhere (the real-world case: the prompt Monaco owns focus).
    const outside = container.ownerDocument.createElement('button')
    container.ownerDocument.body.appendChild(outside)
    outside.focus()
    expect(container.ownerDocument.activeElement).toBe(outside)
    try {
      act(() => {
        widgetRef.current!.moveTimeline('next')
      })
      expect(container.ownerDocument.activeElement).toBe(scroll)
      expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    } finally {
      outside.remove()
    }
  })

  it('does not claim Ctrl+J/K', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = container.querySelector<HTMLElement>(
      '[data-testid="acp-timeline"]',
    )!.parentElement!
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    expect(container.ownerDocument.activeElement).toBe(scroll)

    // The registry no longer claims these strokes; they reach the global
    // dispatcher (Toggle Panel / chord leader / Replace / select-line).
    expect(fireEvent.keyDown(scroll, { key: 'k', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(scroll, { key: 'j', ctrlKey: true })).toBe(true)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
  })

  it('does not claim Ctrl+J/K even inside an editable control', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = container.querySelector<HTMLElement>(
      '[data-testid="acp-timeline"]',
    )!.parentElement!
    const input = container.ownerDocument.createElement('input')
    scroll.appendChild(input)
    act(() => input.focus())

    expect(fireEvent.keyDown(input, { key: 'j', ctrlKey: true, bubbles: true })).toBe(true)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
    expect(slotEl(container, 'm:b').className).not.toContain(focusedClass)
  })

  it('opens the menu via the ContextMenu key right after keyboard navigation moved focus', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const { container, getByRole, widgetRef } = renderChatWithWidget(makeSession('s1', items))
      act(() => {
        widgetRef.current!.moveTimeline('next')
      })
      const scroll = container.querySelector<HTMLElement>(
        '[data-testid="acp-timeline"]',
      )!.parentElement!
      fireEvent.keyDown(scroll, { key: 'ContextMenu' })
      const menu = getByRole('menu')
      expect(menu.querySelector('[data-active]')).not.toBeNull()
    } finally {
      disposable.dispose()
    }
  })

  it('keeps exactly one menu when Chromium re-dispatches contextmenu on keyup', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const { container, getAllByRole } = renderChat(makeSession('s1', items))
      act(() => {
        fireEvent.click(slotEl(container, 'm:b'))
      })
      const scroll = container.querySelector<HTMLElement>(
        '[data-testid="acp-timeline"]',
      )!.parentElement!
      fireEvent.keyDown(scroll, { key: 'ContextMenu' })
      // detail:0 + button:-1 is Chromium's keyup re-dispatch after the
      // ContextMenu key — it must not re-anchor or re-open the menu the keydown
      // already raised. (button:-1 is the half that separates it from a
      // CDP-driven right-click, which also reports detail 0.)
      fireEvent.contextMenu(scroll, { detail: 0, button: -1 })
      expect(getAllByRole('menu')).toHaveLength(1)
    } finally {
      disposable.dispose()
    }
  })

  it('restores the focused item after an unmount → remount cycle', () => {
    const session = makeSession('s1', items)
    const first = renderChat(session)
    act(() => {
      fireEvent.click(slotEl(first.container, 'm:b'))
    })
    first.unmount()

    expect(AcpChatViewStateCache.load('s1')?.focusedKey).toBe('m:b')

    const second = renderChat(makeSession('s1', items))
    expect(slotEl(second.container, 'm:b').className).toContain(focusedClass)
  })

  it('does not leak the focused item across different sessions', () => {
    const a = renderChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(a.container, 'm:b'))
    })
    a.unmount()

    const b = renderChat(makeSession('s2', items))
    expect(slotEl(b.container, 'm:b').className).not.toContain(focusedClass)
    expect(slotEl(b.container, 'm:a').className).not.toContain(focusedClass)
  })
})

function scrollEl(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!.parentElement!
}

/** Which chat surface currently owns DOM focus — the same split the editor-tab
 *  focus restore keys on (prompt input vs. the timeline the message cards live in). */
function focusedSurface(): 'prompt' | 'timeline' | 'none' {
  const active = document.activeElement
  if (!(active instanceof Element)) return 'none'
  if (active.closest('[data-testid="acp-prompt"]')) return 'prompt'
  if (active.closest('[data-testid="acp-chat"]')) return 'timeline'
  return 'none'
}

function renderEditorChat(
  session: IAcpSession,
  autoFocus = true,
  prepare?: (groups: EditorGroupsService) => void,
) {
  const widgetRef: { current?: AcpChatWidget } = {}
  const groups = new EditorGroupsService()
  prepare?.(groups)
  const inst = makeInstantiation(
    (w) => {
      widgetRef.current = w
    },
    undefined,
    { groups },
  )
  // Mirrors EditorGroupView, which wraps every editor component in
  // EditorGroupContext — the focus restore only fires for an active group.
  const result = render(
    <ServicesContext.Provider value={inst}>
      <EditorGroupContext.Provider value={groups.activeGroup}>
        <ChatBody session={session} autoFocus={autoFocus} />
      </EditorGroupContext.Provider>
    </ServicesContext.Provider>,
  )
  return { ...result, widgetRef, groups, inst }
}

describe('ChatBody — Vim list surface', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
    { kind: 'message', id: 'c', message: makeMessage('c', 'third') },
  ]

  function scrollOf(container: HTMLElement): HTMLElement {
    return container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!.parentElement!
  }

  function activeSurface() {
    const active = getActiveVimSurface(document)
    expect(active).toBeDefined()
    return active!
  }

  it('registers a stable list surface keyed by the session id and moves with counts', () => {
    const { container } = renderChat(makeSession('s-vim', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    expect(container.ownerDocument.activeElement).toBe(scrollOf(container))
    expect(activeSurface().surfaceKey).toBe('list:chat:s-vim')

    act(() => activeSurface().surface.actions.move?.('down', 2))
    expect(slotEl(container, 'm:c').className).toContain(focusedClass)
    act(() => activeSurface().surface.actions.move?.('up', 1))
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)

    act(() => activeSurface().surface.actions.first?.(0))
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    act(() => activeSurface().surface.actions.last?.(0))
    expect(slotEl(container, 'm:c').className).toContain(focusedClass)
  })

  it('folds the focused card and raises its context menu', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const { container, getByRole, getByText } = renderChat(makeSession('s-vim-menu', items))
      act(() => {
        fireEvent.click(slotEl(container, 'm:a'))
      })
      const before = collapseToggle(slotEl(container, 'm:a')).getAttribute('aria-expanded')
      act(() => activeSurface().surface.actions.activate?.(1, false))
      expect(collapseToggle(slotEl(container, 'm:a')).getAttribute('aria-expanded')).not.toBe(
        before,
      )

      act(() => activeSurface().surface.actions.contextMenu?.(1))
      expect(getByRole('menu')).toBeTruthy()
      fireEvent.click(getByText('Capture Session Arg'))
    } finally {
      disposable.dispose()
    }
  })

  it('scrolls the timeline with Ctrl+e/y without changing the focused card', () => {
    const { container } = renderChat(makeSession('s-vim-scroll', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    const scroll = scrollOf(container)
    scroll.scrollTop = 200

    act(() => activeSurface().surface.actions.scrollViewport?.('up', 2))
    expect(scroll.scrollTop).toBe(104)
    act(() => activeSurface().surface.actions.scrollViewport?.('down', 1))
    expect(scroll.scrollTop).toBe(152)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })

  it('hands the keyboard to the card surface and back, layer by layer', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-vim-card', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    const widget = widgetRef.current!
    expect(widget.isCardVimActive()).toBe(false)

    act(() => {
      expect(widget.enterCardVim('visual')).toBe(true)
    })
    expect(widget.isCardVimActive()).toBe(true)
    // The editor surface outranks the list surface sharing the container.
    expect(activeSurface().surfaceKey).toBe('editor:chat-card:s-vim-card')

    const press = (key: string): void => {
      act(() => {
        activeSurface().surface.actions.handleStroke?.(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        )
      })
    }

    // First Esc leaves Visual but stays in the card.
    press('Escape')
    expect(widget.isCardVimActive()).toBe(true)
    expect(activeSurface().surfaceKey).toBe('editor:chat-card:s-vim-card')

    // Second Esc exits the card; the timeline list surface takes over again.
    press('Escape')
    expect(widget.isCardVimActive()).toBe(false)
    expect(activeSurface().surfaceKey).toBe('list:chat:s-vim-card')
  })

  it('is not active while focus sits outside the timeline', () => {
    const { container } = renderChat(makeSession('s-vim-out', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    expect(activeSurface().surfaceKey).toBe('list:chat:s-vim-out')

    const outside = container.ownerDocument.createElement('input')
    container.ownerDocument.body.appendChild(outside)
    try {
      act(() => outside.focus())
      expect(getActiveVimSurface(document)).toBeUndefined()
    } finally {
      outside.remove()
    }
  })
})

describe('ChatBody — link hints include the pinned first user message', () => {
  function rect(top: number, left: number, right: number, bottom: number): DOMRect {
    return {
      x: left,
      y: top,
      top,
      left,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect
  }

  it('collects links from the sticky first-user bar alongside the timeline', () => {
    const items: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'u1',
        message: {
          id: 'u1',
          role: 'user',
          text: 'see https://example.com/first',
          blocks: [{ type: 'text', text: 'see https://example.com/first' }],
          streaming: false,
        },
      },
      { kind: 'message', id: 'a1', message: makeMessage('a1', 'answer') },
    ]
    const { container } = renderChat(makeSession('s-hints', items))
    const scroll = container.querySelector<HTMLElement>(
      '[data-testid="acp-timeline"]',
    )!.parentElement!
    const bar = container.querySelector<HTMLElement>('[data-testid="acp-user-bar"]')!
    const pinnedLink = bar.querySelector<HTMLAnchorElement>('a')!
    expect(pinnedLink).not.toBeNull()

    scroll.getBoundingClientRect = () => rect(100, 0, 600, 1000)
    bar.getBoundingClientRect = () => rect(0, 0, 600, 80)
    pinnedLink.getBoundingClientRect = () => rect(10, 10, 200, 22)

    act(() => {
      fireEvent.click(slotEl(container, 'm:a1'))
    })
    const active = getActiveVimSurface(document)
    expect(active).toBeDefined()
    act(() => active!.surface.actions.showLinkHints?.('default'))

    const hints = container.querySelectorAll<HTMLElement>('[data-testid="md-link-hint"]')
    expect(hints).toHaveLength(1)
    expect(hints[0]!.style.top).toBe('10px')
  })
})

describe('ChatBody — link hints survive streaming updates', () => {
  const RealRO = globalThis.ResizeObserver

  afterEach(() => {
    globalThis.ResizeObserver = RealRO
    FakeResizeObserver.instances = []
  })

  function rect(top: number, left: number, right: number, bottom: number): DOMRect {
    return {
      x: left,
      y: top,
      top,
      left,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect
  }

  function renderRunningChat() {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'a',
        message: makeMessage('a', 'see [docs](https://example.com/docs)'),
      },
      { kind: 'message', id: 'b', message: makeMessage('b', 'working') },
    ]
    const session = makeSession('s-hints-running', items, { status: 'running' })
    const view = renderChat(session)
    const scroll = scrollEl(view.container)
    const content = view.container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 2000
    act(() => {
      fireEvent.scroll(scroll)
    })
    stubRect(scroll, 800, 300)
    const link = view.container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/docs"]',
    )!
    expect(link).not.toBeNull()
    link.getBoundingClientRect = () => rect(10, 10, 120, 22)
    return { ...view, session, items, scroll, content, link }
  }

  function showHints(container: HTMLElement): void {
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    const surface = getActiveVimSurface(document)
    expect(surface).toBeDefined()
    act(() => surface!.surface.actions.showLinkHints?.('default'))
  }

  function hintCount(container: HTMLElement): number {
    return container.querySelectorAll('[data-testid="md-link-hint"]').length
  }

  function pushTail(session: IAcpSession, items: readonly TimelineItem[], text: string): void {
    const timeline = session.timeline as ISettableObservable<readonly TimelineItem[]>
    act(() => {
      timeline.set(
        [items[0]!, { kind: 'message', id: 'b', message: makeMessage('b', text) }],
        undefined,
      )
    })
  }

  function pressEscape(): void {
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
  }

  it('keeps hints and the scroll position while the tail streams', () => {
    const { container, session, items, scroll, content } = renderRunningChat()
    showHints(container)
    expect(hintCount(container)).toBe(1)

    pushTail(session, items, 'working and the tail keeps growing')
    expect(hintCount(container)).toBe(1)

    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true })
    stubRectHeight(content, 2300)
    fireObservers(content)
    expect(hintCount(container)).toBe(1)
    expect(scroll.scrollTop).toBe(2000)
  })

  it('catches up to the bottom when hints close while still following', () => {
    const { container, session, items, scroll } = renderRunningChat()
    showHints(container)
    pushTail(session, items, 'working and the tail keeps growing')
    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true })
    expect(scroll.scrollTop).toBe(2000)

    pressEscape()
    expect(hintCount(container)).toBe(0)
    expect(scroll.scrollTop).toBe(2300)
  })

  it('lets a user scroll dismiss hints without snapping back', () => {
    const { container, scroll } = renderRunningChat()
    showHints(container)
    act(() => {
      scroll.scrollTop = 500
      fireEvent.scroll(scroll)
    })
    expect(hintCount(container)).toBe(0)
    expect(scroll.scrollTop).toBe(500)
  })

  it('does not drop the follow state when the column narrows during hints', () => {
    const { container, scroll, content } = renderRunningChat()
    showHints(container)
    stubRectHeight(content, 0)
    fireObservers(content)
    stubRect(scroll, 450, 300)
    fireObservers(content)
    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true })

    pressEscape()
    expect(scroll.scrollTop).toBe(2300)
  })
})

describe('ChatBody — focus surface survives an editor tab round trip', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
  ]

  it('focuses the prompt input on a first mount with no remembered surface', () => {
    renderEditorChat(makeSession('s1', items))
    expect(focusedSurface()).toBe('prompt')
  })

  it('records the prompt surface when focus moves back into the prompt input', () => {
    const { container } = renderEditorChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('timeline')

    const promptHost = container.querySelector<HTMLElement>('.native-edit-context')
    expect(promptHost).not.toBeNull()
    act(() => {
      promptHost!.focus()
    })
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('prompt')
  })

  it('records the timeline surface when a message card takes focus', () => {
    const { container } = renderEditorChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    expect(focusedSurface()).toBe('timeline')
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBe('timeline')
  })

  // The user-reported bug: focus a message card, switch to another editor tab
  // and back (which unmounts + remounts the chat) — focus landed in the prompt
  // input again instead of the card the user left on.
  it('restores the timeline focus on remount instead of the prompt', () => {
    const first = renderEditorChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(first.container, 'm:b'))
    })
    expect(first.container.ownerDocument.activeElement).toBe(scrollEl(first.container))
    first.unmount()

    const second = renderEditorChat(makeSession('s1', items))
    expect(focusedSurface()).toBe('timeline')
    expect(second.container.ownerDocument.activeElement).toBe(scrollEl(second.container))
  })

  it('restores the prompt focus on remount when the input was last focused', () => {
    const first = renderEditorChat(makeSession('s1', items))
    const promptHost = first.container.querySelector<HTMLElement>('.native-edit-context')!
    act(() => {
      promptHost.focus()
    })
    first.unmount()

    const second = renderEditorChat(makeSession('s1', items))
    expect(focusedSurface()).toBe('prompt')
    expect(second.container.ownerDocument.activeElement).not.toBe(scrollEl(second.container))
  })

  it('does not steal focus when the host did not ask for it (read-only session)', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    try {
      // A read-only (foreign-workspace) session editor renders ChatBody with
      // `autoFocus={false}` (see AcpSessionEditor) — the mount restore must stay
      // out of the way instead of pulling focus into the chat.
      renderChat(makeSession('s1', items))
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })

  // EditorGroupView renders the active editor as `<Component input={active} />`
  // without a key, so clicking another session tab swaps the session prop on this
  // very component instead of remounting it — the restore has to re-arm per session.
  it('restores the incoming session surface when the editor swaps sessions in place', () => {
    const first = renderEditorChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(first.container, 'm:a'))
    })
    expect(focusedSurface()).toBe('timeline')
    AcpChatViewStateCache.setFocusSurface('s2', 'timeline')

    first.rerender(
      <ServicesContext.Provider value={first.inst}>
        <EditorGroupContext.Provider value={first.groups.activeGroup}>
          <ChatBody session={makeSession('s2', items)} autoFocus />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    expect(focusedSurface()).toBe('timeline')
    expect(first.container.ownerDocument.activeElement).toBe(scrollEl(first.container))
  })

  // Startup restores every group's active editor at once; only the group the user
  // is actually working in may claim keyboard focus.
  it('does not steal focus into an inactive editor group', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')
    const groups = new EditorGroupsService()
    const home = groups.activeGroup
    groups.activateGroup(groups.addGroup(home, GroupDirection.Right))
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    try {
      expect(home.isActive).toBe(false)
      render(
        <ServicesContext.Provider value={makeInstantiation()}>
          <EditorGroupContext.Provider value={home}>
            <ChatBody session={makeSession('s1', items)} autoFocus />
          </EditorGroupContext.Provider>
        </ServicesContext.Provider>,
      )
      expect(document.activeElement).toBe(outside)
    } finally {
      outside.remove()
    }
  })

  // Vim tab-strip h/l activates the session tab while keeping DOM focus on the
  // tab. Pulling the keyboard into the prompt there would turn the next h/l into
  // an editor motion; Enter/Escape from the strip focuses the prompt explicitly.
  it('leaves focus alone while the activation preserves focus', () => {
    const { container } = renderEditorChat(makeSession('s1', items), true, (groups) => {
      groups.activeGroup.preserveFocusOnActivation?.(true)
    })
    expect(focusedSurface()).toBe('none')
    expect(AcpChatViewStateCache.loadFocusSurface('s1')).toBeUndefined()
    expect(container.ownerDocument.activeElement).not.toBe(scrollEl(container))
  })

  it('does not restore the timeline while the activation preserves focus', () => {
    AcpChatViewStateCache.setFocusSurface('s1', 'timeline')
    renderEditorChat(makeSession('s1', items), true, (groups) => {
      groups.activeGroup.preserveFocusOnActivation?.(true)
    })
    expect(focusedSurface()).toBe('none')
  })

  it('does not let a stale expanded Mermaid snapshot suppress focus restoration', () => {
    const group = {
      id: 7,
      activeEditor: { id: 'editor:session' },
      isActive: true,
      lastActivationPreservedFocus: false,
    } as unknown as IEditorGroup
    const store = AcpChatViewStateCache.mermaidViewState('s1', '7:editor:session')
    store.write('fence', {
      source: 'graph TD; A-->B',
      inline: { scale: 1, x: 0, y: 0 },
      expanded: true,
      subgraphs: [],
    })

    render(
      <ServicesContext.Provider value={makeInstantiation()}>
        <EditorGroupContext.Provider value={group}>
          <ChatBody session={makeSession('s1', items)} autoFocus />
        </EditorGroupContext.Provider>
      </ServicesContext.Provider>,
    )
    expect(focusedSurface()).toBe('prompt')
  })

  it('keys Mermaid view state by its own slot editor id while the group shows another editor', () => {
    const group = {
      id: 7,
      activeEditor: { id: 'editor:other' },
      isActive: true,
      lastActivationPreservedFocus: false,
    } as unknown as IEditorGroup
    const spy = vi.spyOn(AcpChatViewStateCache, 'mermaidViewState')
    try {
      render(
        <ServicesContext.Provider value={makeInstantiation()}>
          <EditorGroupContext.Provider value={group}>
            <EditorPresentationIdContext.Provider value="editor:hidden">
              <ChatBody session={makeSession('s1', items)} />
            </EditorPresentationIdContext.Provider>
          </EditorGroupContext.Provider>
        </ServicesContext.Provider>,
      )
      expect(spy).toHaveBeenCalledWith('s1', '7:editor:hidden')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('ChatBody — Explore result back-link', () => {
  const RESULT_PATH = '/repo/.claude/explore-results/a.md'

  function makeSpawnCall(): AcpToolCall {
    return {
      id: 'spawn',
      title: 'Explore the repo',
      kind: 'think',
      status: 'completed',
      text: '',
      blocks: [],
      diffs: [],
      subagent: true,
    }
  }

  function makeResultCall(): AcpToolCall {
    return {
      id: 'explore-result',
      title: 'Saved Explore result: a.md',
      kind: 'edit',
      status: 'completed',
      text: '',
      blocks: [],
      diffs: [{ path: RESULT_PATH, oldText: '', newText: '# Report\n' }],
      exploreResultOf: 'spawn',
    }
  }

  const linkedItems = (result: AcpToolCall | null = makeResultCall()): readonly TimelineItem[] => [
    { kind: 'toolCall', id: 'spawn', call: makeSpawnCall() },
    { kind: 'message', id: 'm1', message: makeMessage('m1', 'between') },
    ...(result !== null ? [{ kind: 'toolCall', id: result.id, call: result } as const] : []),
  ]

  function jumpButton(container: HTMLElement): HTMLElement | null {
    return slotEl(container, 't:spawn').querySelector<HTMLElement>(
      '[data-testid="acp-toolcall-explore-result-jump"]',
    )
  }

  it('offers a jump action on the spawn card when a result card exists', () => {
    const { container } = renderChat(makeSession('s1', linkedItems()))
    expect(jumpButton(container)).not.toBeNull()
  })

  it('offers no action when the Explore run saved no report', () => {
    const { container } = renderChat(makeSession('s1', linkedItems(null)))
    expect(jumpButton(container)).toBeNull()
  })

  it('focuses the result card on jump without expanding it', () => {
    const { container } = renderChat(makeSession('s1', linkedItems()))
    // The result card is a folded whole-file write.
    expect(
      collapseToggle(slotEl(container, 't:explore-result')).getAttribute('aria-expanded'),
    ).toBe('false')

    act(() => {
      fireEvent.click(jumpButton(container)!)
    })

    expect(slotEl(container, 't:explore-result').className).toContain(focusedClass)
    expect(slotEl(container, 't:spawn').className).not.toContain(focusedClass)
    // Jumping only locates the card; it stays folded.
    expect(
      collapseToggle(slotEl(container, 't:explore-result')).getAttribute('aria-expanded'),
    ).toBe('false')
  })
})

describe('ChatBody — context menu fragment targets', () => {
  const CHIP_CONTEXT: SelectionContext = {
    uri: 'file:///w/src/a.ts',
    relPath: 'src/a.ts',
    text: 'const x = 1',
    startLine: 12,
    endLine: 40,
    languageId: 'typescript',
  }

  function makeUserMessage(id: string, text: string): AcpMessage {
    return { id, role: 'user', text, blocks: [{ type: 'text', text }], streaming: false }
  }

  function renderWithCapture(session: IAcpSession, setContextTarget = vi.fn()) {
    const command = vi.fn()
    const inst = makeInstantiation(undefined, command, { widget: { setContextTarget } })
    const result = render(
      <ServicesContext.Provider value={inst}>
        <ChatBody session={session} />
      </ServicesContext.Provider>,
    )
    return { command, setContextTarget, ...result }
  }

  it('resolves an image block as an image target', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const src = 'data:image/png;base64,QUJD'
      const items: readonly TimelineItem[] = [
        {
          kind: 'message',
          id: 'a',
          message: {
            id: 'a',
            role: 'agent',
            text: '',
            blocks: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }],
            streaming: false,
          },
        },
      ]
      const { container, getByText, command, setContextTarget } = renderWithCapture(
        makeSession('s-menu', items),
      )

      fireEvent.contextMenu(container.querySelector('[data-testid="acp-image-block"]')!, {
        detail: 1,
      })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(setContextTarget).toHaveBeenCalledWith('image')
      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:a',
        target: { kind: 'image', src },
      })
    } finally {
      disposable.dispose()
    }
  })

  it('resolves a resource link as a path target', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const items: readonly TimelineItem[] = [
        {
          kind: 'message',
          id: 'a',
          message: {
            id: 'a',
            role: 'agent',
            text: '',
            blocks: [{ type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'a.ts' }],
            streaming: false,
          },
        },
      ]
      const { container, getByText, command, setContextTarget } = renderWithCapture(
        makeSession('s-menu', items),
      )

      fireEvent.contextMenu(container.querySelector('[data-testid="acp-resource-link"]')!, {
        detail: 1,
      })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(setContextTarget).toHaveBeenCalledWith('path')
      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:a',
        target: { kind: 'path', uri: 'file:///w/src/a.ts' },
      })
    } finally {
      disposable.dispose()
    }
  })

  it('resolves a selection-context chip as a text target', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      // The first user message renders in the StickyUserMessageBar (outside the
      // scroll container that owns the context-menu handler), so the chip lives
      // on a follow-up user message.
      const items: readonly TimelineItem[] = [
        { kind: 'message', id: 'u1', message: makeUserMessage('u1', 'first') },
        { kind: 'message', id: 'a1', message: makeMessage('a1', 'answer') },
        {
          kind: 'message',
          id: 'u2',
          message: { ...makeUserMessage('u2', 'follow up'), selectionContexts: [CHIP_CONTEXT] },
        },
      ]
      const { container, getByText, command, setContextTarget } = renderWithCapture(
        makeSession('s-menu', items),
      )

      fireEvent.contextMenu(
        container.querySelector('[data-testid="acp-selection-context-chip"]')!,
        { detail: 1 },
      )
      fireEvent.click(getByText('Capture Session Arg'))

      expect(setContextTarget).toHaveBeenCalledWith('text')
      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:u2',
        target: { kind: 'text', text: CHIP_CONTEXT.text },
      })
    } finally {
      disposable.dispose()
    }
  })

  it('clears the fragment keys when the cursor is on plain text', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const items: readonly TimelineItem[] = [
        { kind: 'message', id: 'a', message: makeMessage('a', 'plain') },
      ]
      const { container, getByText, command, setContextTarget } = renderWithCapture(
        makeSession('s-menu', items),
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(setContextTarget).toHaveBeenCalledWith(undefined)
      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:a',
      })
    } finally {
      disposable.dispose()
    }
  })

  it('opens the link menu instead of the card menu on a Markdown link', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const text = '[target](src/a.ts:10)'
      const items: readonly TimelineItem[] = [
        {
          kind: 'message',
          id: 'a',
          message: {
            id: 'a',
            role: 'agent',
            text,
            blocks: [{ type: 'text', text }],
            streaming: false,
          },
        },
      ]
      const { container, getByText, queryByText, setContextTarget } = renderWithCapture(
        makeSession('s-link-menu', items),
      )
      const link = container.querySelector<HTMLAnchorElement>('a[href="src/a.ts:10"]')
      expect(link).not.toBeNull()

      fireEvent.contextMenu(link!, { detail: 1, clientX: 10, clientY: 10 })

      expect(getByText('Open')).toBeDefined()
      expect(getByText('Copy')).toBeDefined()
      expect(queryByText('Capture Session Arg')).toBeNull()
      expect(setContextTarget).not.toHaveBeenCalled()

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      expect(getByText('Capture Session Arg')).toBeDefined()
    } finally {
      disposable.dispose()
    }
  })
})

describe('ChatBody — context menu card targets', () => {
  const makeTaskCall = (id: string, children: AcpToolCall['children']): AcpToolCall => ({
    id,
    title: 'Task',
    kind: 'other',
    status: 'completed',
    text: '',
    blocks: [],
    diffs: [],
    ...(children !== undefined ? { children } : {}),
  })
  const childMessage = (id: string, text: string) =>
    ({ kind: 'message', id, message: makeMessage(id, text) }) as const
  const userItem = (id: string, text: string): TimelineItem => ({
    kind: 'message',
    id,
    message: { id, role: 'user', text, blocks: [{ type: 'text', text }], streaming: false },
  })
  const writeItem = (id: string, path: string): TimelineItem => ({
    kind: 'toolCall',
    id,
    call: {
      id,
      title: `Write ${path}`,
      kind: 'edit',
      status: 'completed',
      text: '',
      blocks: [],
      diffs: [{ path, oldText: '', newText: '# hi\n' }],
    },
  })

  function renderWithCapture(
    session: IAcpSession,
    widget: Record<string, unknown> = {},
  ): ReturnType<typeof render> & {
    command: ReturnType<typeof vi.fn>
    setSlotTarget: ReturnType<typeof vi.fn>
    widgetRef: { current?: AcpChatWidget }
  } {
    const command = vi.fn()
    const setSlotTarget = vi.fn()
    const widgetRef: { current?: AcpChatWidget } = {}
    const inst = makeInstantiation((w) => (widgetRef.current = w), command, {
      widget: { setSlotTarget, ...widget },
    })
    const result = render(
      <ServicesContext.Provider value={inst}>
        <ChatBody session={session} />
      </ServicesContext.Provider>,
    )
    return { command, setSlotTarget, widgetRef, ...result }
  }

  const stickyEl = (container: HTMLElement, key: string): HTMLElement => {
    const el = container.querySelector<HTMLElement>(`[data-sticky-key="${key}"]`)
    if (!el) throw new Error(`no element for sticky key ${key}`)
    return el
  }

  it('resolves a nested sub-agent card by its composite key', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const session = makeSession('s-menu', [
        userItem('u', 'top question'),
        { kind: 'toolCall', id: 'task', call: makeTaskCall('task', [childMessage('sm1', 'sub')]) },
      ])
      const { container, getByText, command, setSlotTarget } = renderWithCapture(session)

      // Sub-agent children only mount once the parent card is expanded.
      act(() => {
        fireEvent.click(
          slotEl(container, 't:task').querySelector('[data-testid="acp-collapsible-toggle"]')!,
        )
      })
      fireEvent.contextMenu(stickyEl(container, 't:task/m:sm1'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 't:task/m:sm1',
      })
      expect(setSlotTarget).toHaveBeenCalledWith({
        slotKey: 't:task/m:sm1',
        messageId: undefined,
        card: true,
        message: true,
        collapsed: false,
        userMessage: false,
        subAgent: false,
        nested: true,
        createdFile: undefined,
      })
    } finally {
      disposable.dispose()
    }
  })

  it('marks a sub-agent parent card and carries its own fold state', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const session = makeSession('s-menu', [
        userItem('u', 'top question'),
        { kind: 'toolCall', id: 'task', call: makeTaskCall('task', [childMessage('sm1', 'sub')]) },
      ])
      const { container, getByText, setSlotTarget } = renderWithCapture(session)

      fireEvent.contextMenu(slotEl(container, 't:task'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      // 'other' tools fold under the default mode, so the shared store — not a
      // snapshot taken here — is what reports the card as collapsed.
      expect(setSlotTarget).toHaveBeenCalledWith(
        expect.objectContaining({
          slotKey: 't:task',
          subAgent: true,
          nested: false,
          collapsed: true,
        }),
      )
    } finally {
      disposable.dispose()
    }
  })

  it('resolves a whole-file write card to its preview affordance', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const session = makeSession('s-menu', [writeItem('w', '/repo/notes.md')])
      const { container, getByText, setSlotTarget } = renderWithCapture(session)

      fireEvent.contextMenu(slotEl(container, 't:w'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(setSlotTarget).toHaveBeenCalledWith(
        expect.objectContaining({ slotKey: 't:w', card: true, createdFile: 'preview' }),
      )
    } finally {
      disposable.dispose()
    }
  })

  it('carries the message id of a user turn into the args', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const session = makeSession('s-menu', [
        userItem('u1', 'first'),
        { kind: 'message', id: 'a1', message: makeMessage('a1', 'answer') },
        {
          kind: 'message',
          id: 'u2',
          message: {
            id: 'u2',
            role: 'user',
            text: 'follow up',
            blocks: [],
            streaming: false,
            messageId: 'msg-7',
          },
        },
      ])
      const { container, getByText, command, setSlotTarget } = renderWithCapture(session)

      fireEvent.contextMenu(slotEl(container, 'm:u2'), { detail: 1 })
      fireEvent.click(getByText('Capture Session Arg'))

      expect(command).toHaveBeenCalledWith(CaptureChatContextArgAction.ID, {
        sessionId: 's-menu',
        slotKey: 'm:u2',
        messageId: 'msg-7',
      })
      expect(setSlotTarget).toHaveBeenCalledWith(
        expect.objectContaining({ slotKey: 'm:u2', userMessage: true, messageId: 'msg-7' }),
      )
    } finally {
      disposable.dispose()
    }
  })

  it('gates rewind on the session and read-only state', () => {
    const disposable = registerAction2(CaptureChatContextArgAction)
    try {
      const items = [userItem('u1', 'first'), userItem('u2', 'second')]
      const openOn = (session: IAcpSession, readOnly: boolean): void => {
        const setRewindSupported = vi.fn()
        const inst = makeInstantiation(undefined, vi.fn(), { widget: { setRewindSupported } })
        const { container, getByText } = render(
          <ServicesContext.Provider value={inst}>
            <ChatBody session={session} readOnly={readOnly} />
          </ServicesContext.Provider>,
        )
        // The *second* user message: the first is pinned in the sticky bar, which
        // repeats `data-timeline-key` and answers with its own handler.
        fireEvent.contextMenu(slotEl(container, 'm:u2'), { detail: 1 })
        expect(setRewindSupported).toHaveBeenCalledWith(
          readOnly ? false : session.rewindSupported.get(),
        )
        fireEvent.click(getByText('Capture Session Arg'))
        // The menu's onClose runs before the command and resets the key.
        expect(setRewindSupported).toHaveBeenLastCalledWith(false)
      }

      const rewindable = makeSession('s-menu', items, { rewindSupported: true })
      openOn(rewindable, false)
      // A read-only (foreign-workspace) preview must not offer it even though the
      // session advertises the capability.
      openOn(rewindable, true)
      openOn(makeSession('s-menu', items), false)
    } finally {
      disposable.dispose()
    }
  })
})

// Drives the content-growth ResizeObserver: happy-dom's built-in RO never emits,
// so a test captures each live observer's callback + observed node and fires it
// on demand. Restored after each case.
class FakeResizeObserver {
  static instances: Array<{ cb: () => void; nodes: Element[] }> = []
  private readonly rec: { cb: () => void; nodes: Element[] }
  constructor(cb: () => void) {
    this.rec = { cb, nodes: [] }
    FakeResizeObserver.instances.push(this.rec)
  }
  observe(node: Element): void {
    this.rec.nodes.push(node)
  }
  unobserve(): void {}
  disconnect(): void {
    const i = FakeResizeObserver.instances.indexOf(this.rec)
    if (i !== -1) FakeResizeObserver.instances.splice(i, 1)
  }
}

function stubRect(el: Element, width: number, height: number): void {
  ;(el as HTMLElement).getBoundingClientRect = (() =>
    ({
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON() {},
    }) as DOMRect) as never
}

function stubRectHeight(el: Element, height: number): void {
  stubRect(el, 0, height)
}

function fireObservers(node: Element): void {
  act(() => {
    for (const o of FakeResizeObserver.instances) {
      if (o.nodes.includes(node)) o.cb()
    }
  })
}

describe('ChatBody — re-pin on async content growth', () => {
  const RealRO = globalThis.ResizeObserver

  afterEach(() => {
    globalThis.ResizeObserver = RealRO
    FakeResizeObserver.instances = []
  })

  // Regression for "Edit card only shows half": a card can grow AFTER its
  // timeline mutation — an inline diff streams in, an image decodes, Monaco
  // colorizes — leaving the model (and tailContentSignature) unchanged. Without a
  // content-size observer the view would not re-pin and the tail would sit half
  // below the fold until the next slot bumps timeline.length. Growing the content
  // element's box while stuck must pull the container back to the bottom.
  it('scrolls back to the bottom when the content box grows while pinned', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    const content = container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!

    // Fresh session with no saved state → stuck (bottom-pinned) by default.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 0

    // Content grows (e.g. an edit card's inline diff streamed in) with no timeline
    // mutation. Fire the content observer that observed the timeline element.
    stubRectHeight(content, 5000)
    act(() => {
      for (const o of FakeResizeObserver.instances) {
        if (o.nodes.includes(content)) o.cb()
      }
    })

    // scrollToBottomStable pins synchronously on its first frame.
    expect(scroll.scrollTop).toBe(2000)
  })

  it('does not scroll when the content box grows while the user has scrolled up', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    const content = container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!

    // User scrolls up → not stuck.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 200
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(false)

    stubRectHeight(content, 5000)
    act(() => {
      for (const o of FakeResizeObserver.instances) {
        if (o.nodes.includes(content)) o.cb()
      }
    })

    // Position held — growth must not yank a user who scrolled away.
    expect(scroll.scrollTop).toBe(200)
  })

  // Opening an editor group beside the chat halves its width. The reflow makes
  // every line wrap once more, so the content grows without ANY new content.
  // Re-pinning here is the "last message jumps to the top" bug. In virtual mode
  // the width change and the taller measurement arrive in separate observer
  // cycles, so dropping `stick` (not merely skipping one callback) is what
  // stops the later cycle from pinning.
  it('treats a layout width shrink as reflow, not content growth', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    const content = container.querySelector<HTMLElement>('[data-testid="acp-timeline"]')!

    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 1700

    // happy-dom has no layout: establish the pre-split width baseline by hand.
    stubRect(scroll, 800, 300)
    stubRectHeight(content, 0)
    fireObservers(content)

    // Split: the column narrows while the virtual spacer still reports its old
    // height — the height growth arrives in a later observer cycle.
    stubRect(scroll, 450, 300)
    fireObservers(content)
    expect(scroll.scrollTop).toBe(1700)

    // The virtualizer now writes the taller measured height back. The stick was
    // already dropped, so even a same-width growth must not pin.
    Object.defineProperty(scroll, 'scrollHeight', { value: 6000, configurable: true })
    stubRectHeight(content, 6000)
    fireObservers(content)
    expect(scroll.scrollTop).toBe(1700)
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(false)
  })

  // The chatBody itself also loses height when siblings reflow, which used to be
  // an unconditional re-pin. A pure height shrink (width unchanged) must keep
  // doing that; only width changes are reflow.
  it('still re-pins when chatBody height shrinks with an unchanged width', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)

    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    stubRect(scroll, 800, 300)
    fireObservers(scroll)

    Object.defineProperty(scroll, 'clientHeight', { value: 200, configurable: true })
    fireObservers(scroll)
    expect(scroll.scrollTop).toBe(2000)
  })
})

describe('ChatBody — re-pin when the turn settles and the fork footer mounts', () => {
  const RealRO = globalThis.ResizeObserver

  afterEach(() => {
    globalThis.ResizeObserver = RealRO
    FakeResizeObserver.instances = []
  })

  // Regression for "fork footer sits half below the fold at turn end": the
  // ForkTipFooter mounts OUTSIDE the observed [data-testid="acp-timeline"]
  // element on whichever status flip settles the turn ('running' → 'idle', or
  // 'errored' → the idle reaper's 'closed' + dormant seal), so the growth
  // observer never sees it. The tail signature is also already stable by the
  // time the status flips (the last chunk arrived first), so without `status`
  // in the re-pin effect's deps nothing re-runs and scrollTop stays where it
  // was before the footer grew the content by ~30px.
  it('re-pins to the bottom when the fork footer mounts on idle while pinned', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const session = makeSession('s1', items, { forkSupported: true, status: 'running' })
    const setStatus = (
      session.status as ReturnType<typeof observableValue<AcpSessionStatus>>
    ).set.bind(session.status)
    const { container } = renderChat(session)
    const scroll = scrollEl(container)

    // Footer is gated on idle — hidden while running.
    expect(container.querySelector('[data-testid="acp-fork-tip-footer"]')).toBeNull()

    // Pinned at the bottom of the content as it was mid-turn.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 1700

    // Turn settles: footer mounts, growing the scrollable content. happy-dom
    // does not do layout, so model the growth by bumping scrollHeight.
    act(() => {
      Object.defineProperty(scroll, 'scrollHeight', { value: 2030, configurable: true })
      setStatus('idle', undefined)
    })
    expect(container.querySelector('[data-testid="acp-fork-tip-footer"]')).not.toBeNull()

    // scrollToBottomStable pins synchronously on its first frame.
    expect(scroll.scrollTop).toBe(2030)
  })

  it('does not re-pin on idle when the user has scrolled up', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const session = makeSession('s1', items, { forkSupported: true, status: 'running' })
    const setStatus = (
      session.status as ReturnType<typeof observableValue<AcpSessionStatus>>
    ).set.bind(session.status)
    const { container } = renderChat(session)
    const scroll = scrollEl(container)

    // User scrolls up mid-turn → not stuck.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 200
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(false)

    act(() => {
      Object.defineProperty(scroll, 'scrollHeight', { value: 2030, configurable: true })
      setStatus('idle', undefined)
    })

    // The footer mounting must not yank a user who scrolled away.
    expect(scroll.scrollTop).toBe(200)
  })

  it('re-pins when the idle reaper reclaims an errored session and surfaces the footer', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const session = makeSession('s1', items, { forkSupported: true, status: 'errored' })
    const setStatus = (
      session.status as ReturnType<typeof observableValue<AcpSessionStatus>>
    ).set.bind(session.status)
    const setDormant = (session.isDormant as ReturnType<typeof observableValue<boolean>>).set.bind(
      session.isDormant,
    )
    const { container } = renderChat(session)
    const scroll = scrollEl(container)

    // An errored session has no footer while its process is still alive.
    expect(container.querySelector('[data-testid="acp-fork-tip-footer"]')).toBeNull()

    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 1700

    // The reaper's seal turns it dormant, which surfaces the footer.
    act(() => {
      Object.defineProperty(scroll, 'scrollHeight', { value: 2030, configurable: true })
      setDormant(true, undefined)
      setStatus('closed', undefined)
    })
    expect(container.querySelector('[data-testid="acp-fork-tip-footer"]')).not.toBeNull()
    expect(scroll.scrollTop).toBe(2030)
  })
})

describe('ChatBody — fork footer on a reclaimed session', () => {
  it('keeps the fork footer once the idle reaper seals the session', () => {
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    ]
    const session = makeSession('s1', items, {
      forkSupported: true,
      status: 'closed',
      dormant: true,
    })
    const { container } = renderChat(session)
    expect(container.querySelector('[data-testid="acp-fork-tip-footer"]')).not.toBeNull()
  })
})

describe('ChatBody — timeline keyboard handle', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
    { kind: 'message', id: 'c', message: makeMessage('c', 'third') },
  ]

  it('moves to first/last item and updates the focused slot', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 500

    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    expect(slotEl(container, 'm:c').className).not.toContain(focusedClass)
    expect(scroll.scrollTop).toBe(0)

    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(slotEl(container, 'm:c').className).toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
    expect(scroll.scrollTop).toBe(1000)
  })

  it('page scrolling keeps the focused slot unchanged', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })

    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    scroll.scrollTop = 400

    act(() => {
      widgetRef.current!.scrollTimeline('pageDown')
    })
    expect(scroll.scrollTop).toBe(700)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)

    act(() => {
      widgetRef.current!.scrollTimeline('pageUp')
    })
    expect(scroll.scrollTop).toBe(400)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })

  // The first user message is sliced out of displayTimeline (the sticky bar above
  // the scroll container renders it), but it is part of the keyboard navigation
  // sequence: Alt+Home / repeated Alt+K must reach it, with the bar highlighting.
  it('reaches the first user message pinned in the sticky bar', () => {
    const userItems: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'u',
        message: {
          id: 'u',
          role: 'user',
          text: 'top question',
          blocks: [{ type: 'text', text: 'top question' }],
          streaming: false,
        },
      },
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
      { kind: 'message', id: 'b', message: makeMessage('b', 'answer two') },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', userItems))
    const bar = container.querySelector<HTMLElement>('[data-testid="acp-user-bar"]')!
    expect(bar.getAttribute('data-timeline-key')).toBe('m:u')
    // The focus ring lives on the card (inset from the chat edge), not the
    // full-width bar, so the workbench boundary sash can't paint over it.
    const barCard = container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!

    // Alt+K all the way up from the bottom stops at the sticky bar, not the row
    // below it — and cannot step past it.
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(barCard.className).toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(barCard.className).toContain(focusedClass)

    // Copy-focused-message resolves text through the full timeline too.
    expect(widgetRef.current!.getFocusedText()).toBe('top question')

    // Alt+Home lands on the bar directly; Alt+J hands focus back to the first
    // in-list row.
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(barCard.className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(barCard.className).not.toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
  })

  // Regression: Alt+F (toggleCollapse) on the focused first-user bar was a no-op —
  // the bar kept its own private collapse state, blind to ChatScroll's override
  // store. It must fold/expand like any in-list slot, via Alt+F, the chevron,
  // and Ctrl+Alt+F mode cycles alike.
  it('toggleCollapse folds the focused first user message in the sticky bar', () => {
    const userItems: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'u',
        message: {
          id: 'u',
          role: 'user',
          text: 'top question',
          blocks: [{ type: 'text', text: 'top question' }],
          streaming: false,
        },
      },
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', userItems))
    const barExpanded = (): string | null =>
      slotEl(container, 'm:u').querySelector('button')!.getAttribute('aria-expanded')

    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(barExpanded()).toBe('true')
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(barExpanded()).toBe('false')
    // Folded through the shared store, so it persists like any in-list override.
    expect(AcpChatViewStateCache.load('s1')?.collapse?.overrides).toContainEqual(['m:u', true])
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(barExpanded()).toBe('true')

    // The bar's chevron routes through the same shared store.
    act(() => {
      fireEvent.click(slotEl(container, 'm:u').querySelector('button')!)
    })
    expect(barExpanded()).toBe('false')
    act(() => {
      fireEvent.click(slotEl(container, 'm:u').querySelector('button')!)
    })
    expect(barExpanded()).toBe('true')

    // A mode cycle (Ctrl+Alt+F) folds the bar together with everything else.
    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    expect(barExpanded()).toBe('false')
  })
})

describe('ChatBody — pinned plan bar keyboard navigation', () => {
  // The plan lives on `session.plan`, outside the timeline, and renders as a
  // pinned bar above the scroll container. It is a keyboard-navigation stop
  // (key `p:plan`) right after the first user message — same treatment as the
  // sticky first-user bar. Regression: Alt+J/K could never land on it and
  // Alt+P no-opped while a plan streamed mid-turn (no switch_mode card).
  const planEntries: readonly AcpPlanEntry[] = [
    { content: 'first step', status: 'completed' },
    { content: 'second step', status: 'in_progress' },
  ]
  const userItem = (id: string, text: string): TimelineItem => ({
    kind: 'message',
    id,
    message: { id, role: 'user', text, blocks: [{ type: 'text', text }], streaming: false },
  })
  const navItems: readonly TimelineItem[] = [
    userItem('u', 'top question'),
    { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'answer two') },
  ]
  const planCard = (container: HTMLElement): HTMLElement =>
    container.querySelector<HTMLElement>('[data-testid="acp-plan"]')!
  const userBarCard = (container: HTMLElement): HTMLElement =>
    container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!

  it('walks first user message → plan bar → in-list items with Alt+J, and back with Alt+K', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-plan-nav', navItems, { plan: planEntries }),
    )

    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(userBarCard(container).className).toContain(focusedClass)

    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(planCard(container).className).toContain(focusedClass)
    expect(userBarCard(container).className).not.toContain(focusedClass)

    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    expect(planCard(container).className).not.toContain(focusedClass)

    // Back up: in-list item → plan bar → user bar, stopping at the top.
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(planCard(container).className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(userBarCard(container).className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(userBarCard(container).className).toContain(focusedClass)
  })

  it('jumpToPlan focuses the pinned plan bar and its text is copyable', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-plan-jump', navItems, { plan: planEntries }),
    )
    act(() => {
      widgetRef.current!.jumpToPlan()
    })
    expect(planCard(container).className).toContain(focusedClass)
    expect(widgetRef.current!.getFocusedText()).toBe('first step\nsecond step')
  })

  it('jumpToPlan still lands on the latest ExitPlanMode card when no plan bar exists', () => {
    const switchModeCall: AcpToolCall = {
      id: 'sw1',
      title: 'Ready to code?',
      kind: 'switch_mode',
      status: 'completed',
      text: '',
      blocks: [],
      diffs: [],
    }
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      { kind: 'toolCall', id: 'sw1', call: switchModeCall },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-plan-fallback', items))
    expect(container.querySelector('[data-testid="acp-plan"]')).toBeNull()
    act(() => {
      widgetRef.current!.jumpToPlan()
    })
    expect(slotEl(container, 't:sw1').className).toContain(focusedClass)
  })

  it('toggleCollapse folds the focused plan bar (Alt+F parity with the user bar)', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-plan-fold', navItems, { plan: planEntries }),
    )
    const planExpanded = (): string | null =>
      planCard(container).querySelector('button')!.getAttribute('aria-expanded')

    act(() => {
      widgetRef.current!.jumpToPlan()
    })
    expect(planExpanded()).toBe('true')
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(planExpanded()).toBe('false')
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(planExpanded()).toBe('true')
  })

  it('Alt+H folds the focused plan bar, Alt+L unfolds it (tree Left/Right parity)', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-plan-level', navItems, { plan: planEntries }),
    )
    const planExpanded = (): string | null =>
      planCard(container).querySelector('button')!.getAttribute('aria-expanded')

    act(() => {
      widgetRef.current!.jumpToPlan()
    })
    expect(planExpanded()).toBe('true')

    // Folding is idempotent — a second Alt+H must not flip it back open — and the
    // focus stays on the bar, there being no parent above a pinned row.
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(planExpanded()).toBe('false')
    expect(planCard(container).className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(planExpanded()).toBe('false')

    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(planExpanded()).toBe('true')

    // Alt+F still toggles from there — both routes drive the same state.
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(planExpanded()).toBe('false')
  })
})

describe('ChatBody — empty session hint', () => {
  it('shows only session-scoped hints before the first visible item', () => {
    const { container } = renderChat(makeSession('s1', []))
    expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-chat"]')?.className).toContain(
      emptySessionClass,
    )

    const text = container.textContent ?? ''
    // Global / creation actions (new, resume, choose agent) belong to the
    // session list, not this session's page — they must not leak into the hint.
    expect(text).not.toContain('New session')
    expect(text).not.toContain('Resume previous')
    expect(text).not.toContain('Choose agent')
    expect(text).toContain('Commands')
    expect(text).toContain('Mention files')
    expect(text).toContain('Add context')
    expect(text).toContain('Ctrl+Alt+I')
    expect(text).toContain('Alt+Up/Down')
    expect(text).toContain('Alt+Home/End')
    expect(text).toContain('Ctrl+Alt+F')
  })

  it('hides the hint once a visible user message exists', () => {
    const user: AcpMessage = {
      id: 'u1',
      role: 'user',
      text: 'hello',
      blocks: [{ type: 'text', text: 'hello' }],
      streaming: false,
    }
    const { container } = renderChat(
      makeSession('s1', [{ kind: 'message', id: 'u1', message: user }]),
    )
    expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).toBeNull()
    expect(container.querySelector('[data-testid="acp-timeline"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-chat"]')?.className).not.toContain(
      emptySessionClass,
    )
  })

  it('keeps the hint for settled agent messages with no visible content', () => {
    const hidden = makeMessage('empty-agent', '   ')
    const { container } = renderChat(
      makeSession('s1', [{ kind: 'message', id: hidden.id, message: hidden }]),
    )
    expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-timeline"]')).toBeNull()
  })

  it('shows the loading placeholder (not the empty hint) while a resumed session replays history', () => {
    // Repro: on resume the session is registered (getById hits → ChatBody renders)
    // BEFORE session/load replays its history, so the timeline is transiently
    // empty. It must show the "Resuming…" placeholder, not flash the empty-session
    // hint, until the replay populates the timeline.
    const { container } = renderChat(makeSession('s1', [], { isReplayingHistory: true }))
    expect(container.querySelector('[data-testid="acp-session-replaying"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).toBeNull()
    // The chat container stays mounted (its ref drives widget registration); the
    // placeholder renders inside it instead of the timeline.
    expect(container.querySelector('[data-testid="acp-chat"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-timeline"]')).toBeNull()
  })

  it('renders the timeline (not the placeholder) once replayed content has landed', () => {
    // Even while the replay flag is still set, any visible timeline content means
    // history has started arriving — render it rather than the spinner.
    const user: AcpMessage = {
      id: 'u1',
      role: 'user',
      text: 'hello',
      blocks: [{ type: 'text', text: 'hello' }],
      streaming: false,
    }
    const { container } = renderChat(
      makeSession('s1', [{ kind: 'message', id: 'u1', message: user }], {
        isReplayingHistory: true,
      }),
    )
    expect(container.querySelector('[data-testid="acp-session-replaying"]')).toBeNull()
    expect(container.querySelector('[data-testid="acp-timeline"]')).not.toBeNull()
  })
})

describe('ChatBody — connecting state and queued prompts', () => {
  const userTurn = (id: string, messageId: string, text: string): TimelineItem => ({
    kind: 'message',
    id,
    message: {
      id,
      role: 'user',
      text,
      blocks: [{ type: 'text', text }],
      streaming: false,
      messageId,
    },
  })

  it('shows a connecting bar while the initial handshake is in flight', () => {
    const { container } = renderChat(makeSession('s-connecting', [], { status: 'connecting' }))
    const bar = container.querySelector('[data-testid="acp-session-connecting"]')
    expect(bar).not.toBeNull()
    expect(bar?.textContent).toContain('Connecting to agent')
  })

  it('leaves reconnect status to the recovery bar', () => {
    const { container } = renderChat(
      makeSession('s-recovering', [], {
        status: 'connecting',
        recoveryState: {
          phase: 'reconnecting',
          attempt: 1,
          maxAttempts: 3,
          reason: 'crash',
        },
      }),
    )
    expect(container.querySelector('[data-testid="acp-session-connecting"]')).toBeNull()
    expect(container.querySelector('[data-testid="acp-recovery-bar"]')).not.toBeNull()
  })

  it('marks a queued follow-up prompt inside the timeline', () => {
    const { container } = renderChat(
      makeSession(
        's-queued-followup',
        [userTurn('u1', 'mid-1', 'first prompt'), userTurn('u2', 'mid-2', 'follow-up prompt')],
        { status: 'connecting', queuedPromptMessageIds: ['mid-2'] },
      ),
    )
    const indicators = container.querySelectorAll('[data-testid="acp-user-message-queued"]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]?.textContent).toContain('Waiting to send')
    expect(indicators[0]?.closest('[data-testid="acp-user-bar"]')).toBeNull()
  })

  it('marks the pinned first prompt as queued while it waits for the connection', () => {
    const { container } = renderChat(
      makeSession('s-queued-first', [userTurn('u1', 'mid-1', 'first prompt')], {
        status: 'connecting',
        queuedPromptMessageIds: ['mid-1'],
      }),
    )
    const indicator = container.querySelector('[data-testid="acp-user-message-queued"]')
    expect(indicator).not.toBeNull()
    expect(indicator?.closest('[data-testid="acp-user-bar"]')).not.toBeNull()
  })
})

describe('ChatBody — cwd pill placement', () => {
  const workspaceOverrides = (): InstantiationOverrides => ({
    workspace: workspaceWithFolder('X:/workspace'),
  })

  const userMessage: TimelineItem = {
    kind: 'message',
    id: 'u1',
    message: {
      id: 'u1',
      role: 'user',
      text: 'hello',
      blocks: [{ type: 'text', text: 'hello' }],
      streaming: false,
    },
  }
  it('docks the pill above the prompt input for a blank session with a subdirectory cwd', () => {
    const { container } = renderChat(makeSession('s-blank', [], { cwd: 'X:/workspace/apps' }), {
      workspace: workspaceWithFolder('X:/workspace'),
    })
    const pill = container.querySelector('[data-testid="acp-session-cwd"]')
    expect(pill).not.toBeNull()
    // Inside the prompt form (not at the top of the chat container).
    expect(pill!.closest('form')).not.toBeNull()
    expect(pill!.closest('[data-testid="acp-chat"]')).not.toBeNull()
  })

  it('moves the pill into the sticky user bar header once a user message exists', () => {
    const { container } = renderChat(
      makeSession('s-started', [userMessage], { cwd: 'X:/workspace/apps' }),
      workspaceOverrides(),
    )
    const pill = container.querySelector('[data-testid="acp-session-cwd"]')
    expect(pill).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-user-bar"]')?.contains(pill)).toBe(true)
    // No duplicate: the prompt input renders no pill for a started session.
    const pills = container.querySelectorAll('[data-testid="acp-session-cwd"]')
    expect(pills.length).toBe(1)
  })

  it('renders no pill for a root-level cwd', () => {
    const { container } = renderChat(
      makeSession('s-root', [], { cwd: 'X:/workspace' }),
      workspaceOverrides(),
    )
    expect(container.querySelector('[data-testid="acp-session-cwd"]')).toBeNull()
  })
})

describe('ChatBody — auto-retry continuation', () => {
  const autoRetryTurn = (id: string, text = '继续'): TimelineItem => ({
    kind: 'message',
    id,
    message: {
      id,
      role: 'user',
      text,
      blocks: [{ type: 'text', text }],
      streaming: false,
      autoRetry: true,
    },
  })

  const authoredTurn = (id: string, text: string): TimelineItem => ({
    kind: 'message',
    id,
    message: {
      id,
      role: 'user',
      text,
      blocks: [{ type: 'text', text }],
      streaming: false,
    },
  })

  it('renders the continuation as one compact row instead of a user bubble', () => {
    const { container } = renderChat(makeSession('s-retry', [autoRetryTurn('ar1')]))
    expect(container.querySelector('[data-testid="acp-auto-retry-row"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-user-message-body"]')).toBeNull()
    expect(container.textContent).not.toContain('继续')
  })

  it('keeps the row in the timeline while pinning the first authored turn', () => {
    const { container } = renderChat(
      makeSession('s-retry-first', [autoRetryTurn('ar1'), authoredTurn('u1', 'hello')]),
    )
    expect(container.querySelector('[data-testid="acp-auto-retry-row"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="acp-user-bar"]')?.textContent).toContain('hello')
  })

  it('docks the cwd pill when only a continuation exists', () => {
    const { container } = renderChat(
      makeSession('s-retry-only', [autoRetryTurn('ar1')], { cwd: 'X:/workspace/apps' }),
      { workspace: workspaceWithFolder('X:/workspace') },
    )
    expect(container.querySelector('[data-testid="acp-user-bar"]')).toBeNull()
    const pill = container.querySelector('[data-testid="acp-session-cwd"]')
    expect(pill).not.toBeNull()
    expect(pill!.closest('form')).not.toBeNull()
  })
})

describe('ChatBody — widget registration during resume', () => {
  // Regression for 50d30bd8: resuming a session renders the "Resuming…" loading
  // placeholder while its history replays. The placeholder early-returned BEFORE
  // the `ref={containerRef}` chat container mounted, so the register effect saw a
  // null ref and never registered the widget. Because the effect's deps don't
  // include `isReplayingHistory`, it also never re-ran once the replay finished —
  // leaving `lastFocusedWidget` undefined forever, so Ctrl+Alt+I and every
  // timeline-navigation command went dead for resumed sessions.
  it('registers the chat widget while a resumed session is still replaying history', () => {
    const { widgetRef } = renderChatWithWidget(makeSession('s1', [], { isReplayingHistory: true }))
    expect(widgetRef.current).toBeDefined()
  })

  it('keeps a registered, navigable widget after the replay finishes', () => {
    const session = makeSession('s1', [], { isReplayingHistory: true })
    const { container, widgetRef } = renderChatWithWidget(session)
    act(() => {
      ;(session.timeline as ReturnType<typeof observableValue<readonly TimelineItem[]>>).set(
        [
          { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
          { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
        ],
        undefined,
      )
      ;(session.isReplayingHistory as ReturnType<typeof observableValue<boolean>>).set(
        false,
        undefined,
      )
    })
    expect(widgetRef.current).toBeDefined()
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })
})

describe('ChatBody — scroll position persistence', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
  ]

  it('persists scrollTop and non-stuck on user scroll', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 200
    act(() => {
      fireEvent.scroll(scroll)
    })
    const state = AcpChatViewStateCache.load('s1')
    expect(state?.scrollTop).toBe(200)
    expect(state?.stuck).toBe(false)
  })

  it('records stuck=true when scrolled to the bottom', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 700
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(true)
  })

  it('restores scrollTop on remount when previously non-stuck', () => {
    AcpChatViewStateCache.save('s1', { scrollTop: 150, stuck: false, focusedKey: null })
    const { container } = renderChat(makeSession('s1', items))
    expect(scrollEl(container).scrollTop).toBe(150)
  })

  it('does not force a scrollTop when previously stuck (stays bottom-pinned)', () => {
    AcpChatViewStateCache.save('s1', { scrollTop: 150, stuck: true, focusedKey: null })
    const { container } = renderChat(makeSession('s1', items))
    expect(scrollEl(container).scrollTop).toBe(0)
  })

  // Regression: React detaches the DOM subtree before running the unmount effect
  // cleanup, so in a real browser the scroll container reports scrollTop 0 at that
  // point. The unmount flush must not clobber the position handleScroll already
  // saved with that 0. We simulate the detach by forcing scrollTop to read 0
  // right before unmount (happy-dom otherwise keeps the last value on a detached
  // node, which is why the real bug never surfaced in jsdom-style tests).
  it('keeps the saved scrollTop when the container is detached on unmount', () => {
    const { container, unmount } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 150
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s1')?.scrollTop).toBe(150)

    // Simulate a detached element: scrollTop reads 0.
    Object.defineProperty(scroll, 'scrollTop', { value: 0, configurable: true })
    unmount()

    expect(AcpChatViewStateCache.load('s1')?.scrollTop).toBe(150)
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(false)
  })

  it('focusTimeline leaves scrollTop, focused key, and stuck state untouched', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 200
    act(() => {
      fireEvent.scroll(scroll)
    })
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })

    const before = AcpChatViewStateCache.load('s1')
    expect(before?.scrollTop).toBe(200)
    expect(before?.focusedKey).toBe('m:b')
    expect(before?.stuck).toBe(false)

    act(() => {
      widgetRef.current!.focusTimeline()
    })

    expect(document.activeElement).toBe(scroll)
    expect(scroll.scrollTop).toBe(200)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
    const after = AcpChatViewStateCache.load('s1')
    expect(after?.scrollTop).toBe(200)
    expect(after?.focusedKey).toBe('m:b')
    expect(after?.stuck).toBe(false)
  })

  // Ctrl+Alt+I from the prompt input while pinned to the bottom: the newest
  // reply starts above the viewport, so the toggle lands its top just below the
  // sticky header instead of leaving the user to page up.
  it('reveals the last message from its top when the timeline was pinned to the bottom', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 4700
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s1')?.stuck).toBe(true)

    // Viewport-relative geometry: the container starts at 0 and the newest row
    // begins 2000px above it (the row is partly off-screen above the viewport).
    ;(scroll as HTMLElement).getBoundingClientRect = (() => ({ top: 0 }) as DOMRect) as never
    const target = container.querySelector<HTMLElement>('[data-sticky-key="m:b"]')!
    ;(target as HTMLElement).getBoundingClientRect = (() => ({ top: -2000 }) as DOMRect) as never
    const header = target.querySelector<HTMLElement>(
      'button[data-testid="acp-collapsible-toggle"]',
    )!
    ;(header as HTMLElement).getBoundingClientRect = (() => ({ height: 24 }) as DOMRect) as never

    act(() => {
      widgetRef.current!.focusTimeline({ revealLastItem: true })
    })

    // 4700 + (-2000) - (24 + 8) → the row's top lands just under the sticky header.
    expect(scroll.scrollTop).toBe(2668)
    expect(document.activeElement).toBe(scroll)
  })

  it('leaves the scroll position alone when the timeline is not pinned to the bottom', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 200
    act(() => {
      fireEvent.scroll(scroll)
    })
    ;(scroll as HTMLElement).getBoundingClientRect = (() => ({ top: 0 }) as DOMRect) as never
    const target = container.querySelector<HTMLElement>('[data-sticky-key="m:b"]')!
    ;(target as HTMLElement).getBoundingClientRect = (() => ({ top: -2000 }) as DOMRect) as never

    act(() => {
      widgetRef.current!.focusTimeline({ revealLastItem: true })
    })

    expect(document.activeElement).toBe(scroll)
    expect(scroll.scrollTop).toBe(200)
  })

  it('restores a persisted snapshot keyed by the durable agent id', () => {
    const persister = new FakeScrollPersister()
    persister.store.set('durable-1', { scrollTop: 150, stuck: false })
    AcpChatViewStateCache.attachPersister(persister)
    const session = makeSession('local-1', items)
    ;(session.sessionIdOnAgent as ISettableObservable<string | undefined>).set(
      'durable-1',
      undefined,
    )

    const { container } = renderChat(session)

    expect(scrollEl(container).scrollTop).toBe(150)
    // The mount flush lands under the durable key, not the per-instance local id.
    expect(persister.saved.at(-1)?.sessionId).toBe('durable-1')
  })

  it('restores the persisted position while history replay is still streaming', () => {
    const persister = new FakeScrollPersister()
    persister.store.set('durable-2', { scrollTop: 150, stuck: false })
    AcpChatViewStateCache.attachPersister(persister)

    const { container } = renderChat(makeSession('durable-2', items, { isReplayingHistory: true }))

    expect(scrollEl(container).scrollTop).toBe(150)
  })

  it('does not write a default snapshot on unmount when nothing was ever saved', () => {
    const persister = new FakeScrollPersister()
    AcpChatViewStateCache.attachPersister(persister)
    const { unmount } = renderChat(makeSession('s1', items))
    // Simulate the entry being absent at unmount: hydration not landed yet, or
    // the LRU dropped it. The flush must not synthesize {scrollTop: 0, stuck}.
    AcpChatViewStateCache.clear('s1')
    persister.store.clear()
    const before = persister.saved.length

    unmount()

    expect(persister.saved.length).toBe(before)
    expect(AcpChatViewStateCache.load('s1')).toBeUndefined()
  })
})

describe('ChatBody — collapse', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
  ]

  function ariaExpanded(container: HTMLElement, key: string): string | null {
    return slotEl(container, key).querySelector('button')!.getAttribute('aria-expanded')
  }

  it('agent and thought messages both start expanded', () => {
    const thought: AcpMessage = {
      id: 'c',
      role: 'thought',
      text: 'pondering',
      blocks: [{ type: 'text', text: 'pondering' }],
      streaming: false,
    }
    const { container } = renderChat(
      makeSession('s1', [
        { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
        { kind: 'message', id: 'c', message: thought },
      ]),
    )
    expect(ariaExpanded(container, 'm:a')).toBe('true')
    expect(ariaExpanded(container, 'm:c')).toBe('true')
  })

  it('starts a user-decision (question) card expanded and follows explicit modes', () => {
    const question: TimelineItem = {
      kind: 'toolCall',
      id: 'ask',
      call: {
        id: 'ask',
        title: 'Asking for your input',
        kind: 'other',
        status: 'completed',
        text: 'Pick a color',
        blocks: [{ type: 'text', text: 'Pick a color' }],
        diffs: [],
        requiresUserDecision: true,
      },
    }
    const session = makeSession('s1', [question])
    const { container } = renderChat(session)
    const expanded = (): string | null =>
      collapseToggle(slotEl(container, 't:ask')).getAttribute('aria-expanded')

    expect(expanded()).toBe('true')
    act(() => session.setCollapseMode('collapsed'))
    expect(expanded()).toBe('false')
    act(() => session.setCollapseMode('onlyMessage'))
    expect(expanded()).toBe('true')
  })

  it('toggleCollapse flips the focused item', () => {
    const { container, widgetRef } = renderChatWithWidget(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    expect(ariaExpanded(container, 'm:b')).toBe('true')
    act(() => {
      widgetRef.current!.toggleCollapse()
    })
    expect(ariaExpanded(container, 'm:b')).toBe('false')
    expect(ariaExpanded(container, 'm:a')).toBe('true')
  })

  it('cycleCollapseMode walks all five display modes', () => {
    const session = makeSession('s1', items)
    const { container, widgetRef } = renderChatWithWidget(session)
    expect(ariaExpanded(container, 'm:a')).toBe('true')
    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    expect(ariaExpanded(container, 'm:a')).toBe('false')
    expect(ariaExpanded(container, 'm:b')).toBe('false')
    act(() => {
      widgetRef.current!.cycleCollapseMode() // expanded
    })
    expect(ariaExpanded(container, 'm:a')).toBe('true')
    expect(ariaExpanded(container, 'm:b')).toBe('true')
    act(() => {
      widgetRef.current!.cycleCollapseMode() // hideThinking
    })
    expect(session.collapseMode.get()).toBe('hideThinking')
    expect(ariaExpanded(container, 'm:a')).toBe('true')
    act(() => {
      widgetRef.current!.cycleCollapseMode() // onlyMessage
    })
    expect(session.collapseMode.get()).toBe('onlyMessage')
    // Every agent reply survives under Only Message.
    expect(ariaExpanded(container, 'm:a')).toBe('true')
    expect(ariaExpanded(container, 'm:b')).toBe('true')
    act(() => {
      widgetRef.current!.cycleCollapseMode() // back to default
    })
    expect(session.collapseMode.get()).toBe('default')
    expect(ariaExpanded(container, 'm:a')).toBe('true')
  })

  it('restores the collapse state after an unmount → remount cycle', () => {
    const first = renderChatWithWidget(makeSession('s1', items))
    act(() => {
      fireEvent.click(slotEl(first.container, 'm:b'))
    })
    act(() => {
      first.widgetRef.current!.toggleCollapse()
    })
    expect(ariaExpanded(first.container, 'm:b')).toBe('false')
    first.unmount()

    expect(AcpChatViewStateCache.load('s1')?.collapse?.overrides).toContainEqual(['m:b', true])

    const second = renderChat(makeSession('s1', items))
    expect(ariaExpanded(second.container, 'm:b')).toBe('false')
    expect(ariaExpanded(second.container, 'm:a')).toBe('true')
  })
})

describe('ChatBody — display modes', () => {
  const roleMessage = (
    id: string,
    role: AcpMessage['role'],
    text: string,
    streaming = false,
  ): Extract<TimelineItem, { kind: 'message' }> => ({
    kind: 'message',
    id,
    message: { id, role, text, blocks: [{ type: 'text', text }], streaming },
  })
  const toolItem = (
    id: string,
    kind: AcpToolCall['kind'],
    status: AcpToolCall['status'] = 'completed',
    overrides: Partial<AcpToolCall> = {},
  ): TimelineItem => ({
    kind: 'toolCall',
    id,
    call: { id, title: id, kind, status, text: '', blocks: [], diffs: [], ...overrides },
  })

  it('hideThinking removes top-level thoughts and thoughts inside an open sub-agent card', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: makeTaskCall('task', [
        { kind: 'message', id: 'th', message: roleMessage('th', 'thought', 'inner').message },
        childMessage('sm', 'inner reply'),
      ]),
    }
    const session = makeSession('s1', [
      roleMessage('u', 'user', 'question'),
      roleMessage('t1', 'thought', 'pondering'),
      task,
    ])
    const { container } = renderChat(session)

    act(() => session.setCollapseMode('hideThinking'))
    expect(container.querySelector('[data-timeline-key="m:t1"]')).toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/m:th"]')).toBeNull()
    act(() => fireEvent.click(collapseToggle(slotEl(container, 't:task'))))
    expect(container.querySelector('[data-sticky-key="t:task/m:th"]')).toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/m:sm"]')).not.toBeNull()
  })

  it('onlyMessage keeps users, every agent reply, sub-agent and user-decision cards', () => {
    const session = makeSession('s1', [
      roleMessage('u1', 'user', 'turn 1'),
      roleMessage('a1', 'agent', 'intermediate'),
      toolItem('read', 'read'),
      roleMessage('a2', 'agent', 'final reply'),
      {
        kind: 'toolCall',
        id: 'sub',
        call: makeTaskCall('sub', [childMessage('sm', 'child')]),
      },
      {
        kind: 'toolCall',
        id: 'ask',
        call: {
          id: 'ask',
          title: 'Asking for your input',
          kind: 'other',
          status: 'completed',
          text: '',
          blocks: [],
          diffs: [],
          requiresUserDecision: true,
        },
      },
      roleMessage('u2', 'user', 'turn 2'),
      roleMessage('a3', 'agent', 'answer'),
    ])
    const { container } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(container.querySelector('[data-timeline-key="m:a1"]')).not.toBeNull()
    expect(container.querySelector('[data-timeline-key="t:read"]')).toBeNull()
    expect(container.querySelector('[data-timeline-key="m:a2"]')).not.toBeNull()
    expect(container.querySelector('[data-timeline-key="t:sub"]')).not.toBeNull()
    expect(container.querySelector('[data-timeline-key="t:ask"]')).not.toBeNull()
    expect(container.querySelector('[data-timeline-key="m:u2"]')).not.toBeNull()
    expect(container.querySelector('[data-timeline-key="m:a3"]')).not.toBeNull()
  })

  it('onlyMessage filters the inside of an open sub-agent card too', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: makeTaskCall('task', [
        childMessage('sm', 'kept'),
        { kind: 'message', id: 'th', message: roleMessage('th', 'thought', 'hidden').message },
        childToolCall('read', 'Read'),
        {
          kind: 'toolCall',
          id: 'plan',
          call: {
            id: 'plan',
            title: 'Plan',
            kind: 'switch_mode',
            status: 'completed',
            text: '',
            blocks: [],
            diffs: [],
          },
        },
        {
          kind: 'message',
          id: 'empty',
          message: { id: 'empty', role: 'agent', text: '', blocks: [], streaming: false },
        },
      ]),
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'go'), task])
    const { container } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    toggleCard(container, 't:task')
    expect(container.querySelector('[data-sticky-key="t:task/m:sm"]')).not.toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/m:th"]')).toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/t:read"]')).toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/t:plan"]')).not.toBeNull()
    expect(container.querySelector('[data-sticky-key="t:task/m:empty"]')).toBeNull()
    expect(slotEl(container, 't:task')).toBeTruthy()
  })

  it('moves focus off a nested slot onlyMessage hides', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: makeTaskCall('task', [childToolCall('read', 'Read'), childMessage('sm', 'kept')]),
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'go'), task])
    const { container } = renderChatWithWidget(session)
    toggleCard(container, 't:task')
    act(() => fireEvent.click(stickyEl(container, 't:task/t:read')))
    expect(stickyEl(container, 't:task/t:read').className).toContain(focusedClass)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(container.querySelector('[data-sticky-key="t:task/t:read"]')).toBeNull()
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
  })

  it('keyboard navigation skips nested slots onlyMessage hides', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: makeTaskCall('task', [childToolCall('read', 'Read'), childMessage('sm', 'kept')]),
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'go'), task])
    const { container, widgetRef } = renderChatWithWidget(session)
    act(() => session.setCollapseMode('onlyMessage'))
    toggleCard(container, 't:task')
    act(() => fireEvent.click(slotEl(container, 't:task')))
    act(() => widgetRef.current!.moveTimeline('next'))
    expect(stickyEl(container, 't:task/m:sm').className).toContain(focusedClass)
    expect(container.querySelector('[data-sticky-key="t:task/t:read"]')).toBeNull()
  })

  it('ignores an outline jump to a nested slot onlyMessage hides', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: makeTaskCall('task', [childToolCall('read', 'Read'), childMessage('sm', 'kept')]),
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'go'), task])
    const { container } = renderChatWithWidget(session)
    act(() => session.setCollapseMode('onlyMessage'))
    act(() => fireEvent.click(slotEl(container, 't:task')))
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    const controller = AcpSessionOutlineRegistry.get(session.id)
    act(() => controller!.scrollToKey('t:task/t:read'))
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
  })

  it('shows a tail activity line while the running streaming slot is hidden', () => {
    const session = makeSession(
      's1',
      [roleMessage('u', 'user', 'question'), roleMessage('th', 'thought', '…', true)],
      { status: 'running' },
    )
    const { queryByTestId, getByTestId } = renderChat(session)
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()

    act(() => session.setCollapseMode('hideThinking'))
    expect(getByTestId('acp-timeline-hidden-activity-primary').textContent).toBe('Thinking…')
    expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe('')

    act(() => session.setCollapseMode('onlyMessage'))
    expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe('…')

    act(() => session.setCollapseMode('default'))
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()
  })

  it('reports a hidden running tool as tool activity until it settles', () => {
    const session = makeSession(
      's1',
      [
        roleMessage('u', 'user', 'question'),
        roleMessage('a', 'agent', 'working on it'),
        toolItem('read', 'read', 'in_progress'),
      ],
      { status: 'running' },
    )
    const { getByTestId } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(getByTestId('acp-timeline-hidden-activity-primary').textContent).toBe('read')

    const settled = toolItem('read', 'read', 'completed', { durationMs: 1200 })
    act(() =>
      (session.timeline as ISettableObservable<readonly TimelineItem[]>).set(
        [roleMessage('u', 'user', 'question'), roleMessage('a', 'agent', 'working on it'), settled],
        undefined,
      ),
    )
    expect(getByTestId('acp-timeline-hidden-activity-primary').textContent).toBe('Thinking…')
    expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe(
      'Previous: read · 1s',
    )
  })

  it('shows the command and live elapsed time for a hidden running execute tool', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      vi.setSystemTime(1_000_000)
      const running = toolItem('exec', 'execute', 'in_progress', {
        title: 'pnpm test',
        rawInput: { description: 'Run tests', command: 'pnpm test' },
        startedAt: Date.now() - 5000,
      })
      const session = makeSession('s1', [roleMessage('u', 'user', 'question'), running], {
        status: 'running',
      })
      const { getByTestId } = renderChat(session)

      act(() => session.setCollapseMode('onlyMessage'))
      expect(getByTestId('acp-timeline-hidden-activity-primary').textContent).toBe('Run tests')
      expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe('pnpm test · 5s')

      act(() => vi.advanceTimersByTime(3000))
      expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe('pnpm test · 8s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits elapsed time when a running tool has no start anchor', () => {
    const running = toolItem('exec', 'execute', 'in_progress', {
      title: 'pnpm test',
      rawInput: { description: 'Run tests', command: 'pnpm test' },
    })
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), running], {
      status: 'running',
    })
    const { getByTestId } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe('pnpm test')
  })

  it('shows the previous tool and its failure reason after a hidden tool settles', () => {
    const failed = toolItem('exec', 'execute', 'failed', {
      title: 'pnpm test',
      rawInput: { description: 'Run tests', command: 'pnpm test' },
      text: '```\nboom\n```',
    })
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), failed], {
      status: 'running',
    })
    const { getByTestId } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(getByTestId('acp-timeline-hidden-activity-primary').textContent).toBe('Thinking…')
    expect(getByTestId('acp-timeline-hidden-activity-detail').textContent).toBe(
      'Previous: Run tests · failed: boom',
    )
  })

  it('uses the synthetic-denial wording instead of its misleading text', () => {
    const synthetic = toolItem('exec', 'execute', 'failed', {
      title: 'pnpm test',
      rawInput: { description: 'Run tests', command: 'pnpm test' },
      syntheticDenial: true,
      text: 'User rejected request',
    })
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), synthetic], {
      status: 'running',
    })
    const { getByTestId } = renderChat(session)

    act(() => session.setCollapseMode('onlyMessage'))
    const detail = getByTestId('acp-timeline-hidden-activity-detail').textContent ?? ''
    expect(detail).toContain('Previous: Run tests')
    expect(detail).toContain('Upstream interruption')
    expect(detail).not.toContain('User rejected request')
  })

  it('suppresses the tail activity line while a permission or elicitation is pending', () => {
    const session = makeSession(
      's1',
      [roleMessage('u', 'user', 'question'), roleMessage('th', 'thought', '…', true)],
      { status: 'running' },
    )
    const { queryByTestId } = renderChat(session)
    act(() => session.setCollapseMode('hideThinking'))
    expect(queryByTestId('acp-timeline-hidden-activity')).not.toBeNull()
    const pendingPermission = session.pendingPermission as ISettableObservable<
      AcpPendingPermission | undefined
    >
    const pendingElicitation = session.pendingElicitation as ISettableObservable<
      AcpPendingElicitation | undefined
    >

    const permission: AcpPendingPermission = {
      requestId: 'req-perm',
      toolCallId: 'read',
      title: 'Approve read',
      options: [],
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
      steerDraft: observableValue('steer:req-perm', ''),
    }
    act(() => pendingPermission.set(permission, undefined))
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()

    const elicitation: AcpPendingElicitation = {
      requestId: 'req-eli',
      request: {
        mode: 'form',
        sessionId: session.id,
        message: 'Need input',
        requestedSchema: { type: 'object', properties: {} },
      },
      resolve: () => {},
      cancel: () => {},
      resolveWithSource: () => {},
      cancelWithSource: () => {},
    }
    act(() => {
      pendingPermission.set(undefined, undefined)
      pendingElicitation.set(elicitation, undefined)
    })
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()
  })

  it('shows a running sub-agent hidden tail on its card, not at the timeline tail', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: {
        ...makeTaskCall('task', [
          {
            kind: 'toolCall',
            id: 'inner-read',
            call: {
              id: 'inner-read',
              title: 'inner-read',
              kind: 'read',
              status: 'in_progress',
              text: '',
              blocks: [],
              diffs: [],
            },
          },
        ]),
        subagent: true,
        status: 'in_progress',
      },
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), task], {
      status: 'running',
    })
    const { queryByTestId, getByTestId } = renderChat(session)
    act(() => session.setCollapseMode('onlyMessage'))
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()
    expect(getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('inner-read')

    const pendingPermission = session.pendingPermission as ISettableObservable<
      AcpPendingPermission | undefined
    >
    act(() =>
      pendingPermission.set(
        {
          requestId: 'req-perm',
          toolCallId: 'inner-read',
          title: 'Approve read',
          options: [],
          resolve: () => {},
          cancel: () => {},
          resolveWithSource: () => {},
          cancelWithSource: () => {},
          steerDraft: observableValue('steer:req-perm-inner', ''),
        },
        undefined,
      ),
    )
    expect(queryByTestId('acp-subagent-hidden-activity')).toBeNull()
  })

  it('keeps a running sub-agent activity row while it has no step yet', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: {
        ...makeTaskCall('task', []),
        subagent: true,
        status: 'in_progress',
      },
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), task], {
      status: 'running',
    })
    const { queryByTestId, getByTestId } = renderChat(session)
    act(() => session.setCollapseMode('onlyMessage'))
    expect(queryByTestId('acp-timeline-hidden-activity')).toBeNull()
    expect(getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('Thinking…')
    expect(getByTestId('acp-subagent-hidden-activity-detail').textContent).toBe('')
  })

  it('skips trailing sub-agent prose back to the last tool step', () => {
    const task: TimelineItem = {
      kind: 'toolCall',
      id: 'task',
      call: {
        ...makeTaskCall('task', [
          {
            kind: 'toolCall',
            id: 'inner-read',
            call: {
              id: 'inner-read',
              title: 'inner-read',
              kind: 'read',
              status: 'in_progress',
              text: '',
              blocks: [],
              diffs: [],
            },
          },
          childMessage('sm-agent', 'done reading'),
        ]),
        subagent: true,
        status: 'in_progress',
      },
    }
    const session = makeSession('s1', [roleMessage('u', 'user', 'question'), task], {
      status: 'running',
    })
    const { getByTestId } = renderChat(session)
    act(() => session.setCollapseMode('onlyMessage'))
    expect(getByTestId('acp-subagent-hidden-activity-primary').textContent).toBe('inner-read')
  })

  it('keyboard navigation skips slots hidden by the display mode', () => {
    const session = makeSession('s1', [
      roleMessage('u', 'user', 'question'),
      roleMessage('th', 'thought', 'pondering'),
      roleMessage('a', 'agent', 'answer'),
    ])
    const { container, widgetRef } = renderChatWithWidget(session)
    const barCard = container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!
    act(() => session.setCollapseMode('hideThinking'))

    act(() => widgetRef.current!.moveTimeline('first'))
    expect(barCard.className).toContain(focusedClass)
    act(() => widgetRef.current!.moveTimeline('next'))
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    expect(container.querySelector('[data-timeline-key="m:th"]')).toBeNull()
  })

  it('ignores a bookmark jump to a slot the display mode hides', () => {
    const session = makeSession('s1', [
      roleMessage('u', 'user', 'question'),
      roleMessage('th', 'thought', 'pondering'),
      roleMessage('a', 'agent', 'answer'),
    ])
    const { container } = renderChatWithWidget(session)
    act(() => session.setCollapseMode('hideThinking'))
    act(() => fireEvent.click(slotEl(container, 'm:a')))
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)

    const controller = AcpSessionOutlineRegistry.get(session.id)
    act(() => controller!.scrollToKey('m:th'))
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
  })

  it('moves keyboard focus off a slot the new display mode hides', () => {
    const session = makeSession('s1', [
      roleMessage('p1', 'agent', 'prelude 1'),
      roleMessage('p2', 'agent', 'prelude 2'),
      roleMessage('th', 'thought', 'pondering'),
      roleMessage('u', 'user', 'question'),
      roleMessage('a', 'agent', 'answer'),
    ])
    const { container } = renderChatWithWidget(session)
    act(() => fireEvent.click(slotEl(container, 'm:th')))
    expect(slotEl(container, 'm:th').className).toContain(focusedClass)

    act(() => session.setCollapseMode('onlyMessage'))
    expect(container.querySelector('[data-timeline-key="m:th"]')).toBeNull()
    expect(slotEl(container, 'm:p2').className).toContain(focusedClass)
  })

  it('publishes a filtered timeline to the outline', () => {
    const session = makeSession('s1', [
      roleMessage('u', 'user', 'question'),
      roleMessage('th', 'thought', 'pondering'),
      roleMessage('a', 'agent', 'answer'),
    ])
    renderChat(session)
    const controller = AcpSessionOutlineRegistry.get(session.id)
    expect(controller?.timeline.get().map((item) => item.id)).toEqual(['u', 'th', 'a'])

    act(() => session.setCollapseMode('hideThinking'))
    expect(controller?.timeline.get().map((item) => item.id)).toEqual(['u', 'a'])
  })
})

// Regression: the INNER content collapse (a long user message clamped by
// max-height / an execute tool call's terminal output → Expand/Collapse button)
// used component-local useState, so expanding then switching session / tab (an
// unmount → remount) snapped the content back to the clamp. It must persist via
// AcpChatViewStateCache like the outer per-slot fold does.
describe('ChatBody — inner content expansion persistence', () => {
  const RealScrollHeight = Object.getOwnPropertyDescriptor(
    globalThis.HTMLElement.prototype,
    'scrollHeight',
  )

  beforeEach(() => {
    // Force every measured inner box to overflow so the Expand/Collapse toggle
    // renders (happy-dom reports scrollHeight 0 otherwise).
    Object.defineProperty(globalThis.HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => 10000,
    })
  })

  afterEach(() => {
    if (RealScrollHeight) {
      Object.defineProperty(globalThis.HTMLElement.prototype, 'scrollHeight', RealScrollHeight)
    } else {
      delete (globalThis.HTMLElement.prototype as unknown as { scrollHeight?: unknown })
        .scrollHeight
    }
  })

  function makeUserMessage(id: string, text: string): AcpMessage {
    return { id, role: 'user', text, blocks: [{ type: 'text', text }], streaming: false }
  }

  function userToggle(container: HTMLElement, key: string): HTMLButtonElement {
    const btn = slotEl(container, key).querySelector<HTMLButtonElement>(
      '[data-testid="acp-user-message-toggle"]',
    )
    if (!btn) throw new Error(`no user-message toggle for ${key}`)
    return btn
  }

  // The first user message is lifted into the sticky bar (displayTimeline drops
  // it), so keep two and assert on the second, which stays in the list.
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeUserMessage('a', 'first user message') },
    {
      kind: 'message',
      id: 'b',
      message: makeUserMessage('b', 'a very long pasted log '.repeat(50)),
    },
  ]

  it('persists a long user message expansion across an unmount → remount cycle', () => {
    const first = renderChat(makeSession('s1', items))
    expect(userToggle(first.container, 'm:b').getAttribute('aria-expanded')).toBe('false')

    act(() => {
      fireEvent.click(userToggle(first.container, 'm:b'))
    })
    expect(userToggle(first.container, 'm:b').getAttribute('aria-expanded')).toBe('true')
    first.unmount()

    expect(AcpChatViewStateCache.load('s1')?.contentExpandedKeys ?? []).toContain('msg:m:b')

    const second = renderChat(makeSession('s1', items))
    expect(userToggle(second.container, 'm:b').getAttribute('aria-expanded')).toBe('true')
  })

  it('collapsing again removes the key so the default (clamped) is restored', () => {
    const first = renderChat(makeSession('s1', items))
    act(() => {
      fireEvent.click(userToggle(first.container, 'm:b'))
    })
    act(() => {
      fireEvent.click(userToggle(first.container, 'm:b'))
    })
    first.unmount()

    expect(AcpChatViewStateCache.load('s1')?.contentExpandedKeys ?? []).not.toContain('msg:m:b')

    const second = renderChat(makeSession('s1', items))
    expect(userToggle(second.container, 'm:b').getAttribute('aria-expanded')).toBe('false')
  })
})

describe('ChatBody — outline controller active-slot sync', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
    { kind: 'message', id: 'c', message: makeMessage('c', 'third') },
  ]

  it('fires onDidChangeActive and reports the new key when the keyboard selection moves', () => {
    const { widgetRef } = renderChatWithWidget(makeSession('s1', items))
    const controller = AcpSessionOutlineRegistry.get('s1')
    expect(controller).toBeDefined()

    let fires = 0
    const sub = controller!.onDidChangeActive(() => {
      fires += 1
    })

    // Alt+Down / Alt+Up equivalent: moving the session selection must surface to
    // the outline both as an event AND as an updated getActiveKey().
    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(controller!.getActiveKey()).toBe('m:a')
    expect(fires).toBeGreaterThan(0)

    const before = fires
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(controller!.getActiveKey()).toBe('m:b')
    expect(fires).toBeGreaterThan(before)

    sub.dispose()
  })

  it('reports the clicked slot as the active key', () => {
    const { container } = renderChat(makeSession('s1', items))
    const controller = AcpSessionOutlineRegistry.get('s1')!
    act(() => {
      fireEvent.click(slotEl(container, 'm:c'))
    })
    expect(controller.getActiveKey()).toBe('m:c')
  })

  // Repro for the reported bug: with the Sessions side panel AND the full-screen
  // session editor both mounted for the SAME active session, two ChatBody
  // instances register a controller under the same id. The outline reads
  // registry.get() (the last registered) — moving the selection in the OTHER
  // instance must still surface, or the outline highlight goes stale.
  it('keeps the active key in sync when two ChatBody instances share a session', () => {
    const session = makeSession('s1', items)
    const panel = renderChatWithWidget(session)
    const editor = renderChatWithWidget(session)

    const controller = AcpSessionOutlineRegistry.get('s1')!
    act(() => {
      panel.widgetRef.current!.moveTimeline('last')
    })
    expect(controller.getActiveKey()).toBe('m:c')

    act(() => {
      editor.widgetRef.current!.moveTimeline('first')
    })
    expect(controller.getActiveKey()).toBe('m:a')
  })

  // Repro for "works in a production build (e2e) but the outline highlight never
  // moves under `pnpm dev`". The only behavioural difference is React StrictMode
  // (main.tsx wraps the app in it; dev double-invokes effects mount→cleanup→mount
  // to surface unsafe effects, a no-op in production). If the active-slot emitter
  // is created with `useRef(new Emitter())` and disposed in an effect cleanup, the
  // StrictMode dry-run disposes it and the re-mount keeps firing on the dead
  // emitter — so onDidChangeActive never notifies and the outline stays stale.
  it('still fires onDidChangeActive under StrictMode (dev double-invoke)', () => {
    const widgetRef: { current?: AcpChatWidget } = {}
    const inst = makeInstantiation((w) => {
      widgetRef.current = w
    })
    render(
      <StrictMode>
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items)} />
        </ServicesContext.Provider>
      </StrictMode>,
    )

    const controller = AcpSessionOutlineRegistry.get('s1')
    expect(controller).toBeDefined()

    let fires = 0
    const sub = controller!.onDidChangeActive(() => {
      fires += 1
    })
    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(controller!.getActiveKey()).toBe('m:a')
    expect(fires).toBeGreaterThan(0)
    sub.dispose()
  })

  // Regression for "an outline click lands off and needs a second click": the
  // clicked row's real DOM rect is the authoritative target, so scrollToKey must
  // align scrollTop to it on the first call (the shared convergence loop's
  // synchronous first frame), not leave it at the estimate-derived position.
  // The landing is offset up by the target's header height plus a small gap so
  // sticky scroll does not pin the card onto itself and hide it (and its
  // bookmark badge) behind the sticky-header overlay.
  it('scrolls the clicked slot just below the sticky header on the first scrollToKey call', () => {
    const { container } = renderChat(makeSession('s1', items))
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 0
    // Container top at 0; the target row sits 500px below the viewport top.
    ;(scroll as HTMLElement).getBoundingClientRect = (() => ({ top: 0 }) as DOMRect) as never
    const target = container.querySelector<HTMLElement>('[data-sticky-key="m:c"]')!
    ;(target as HTMLElement).getBoundingClientRect = (() => ({ top: 500 }) as DOMRect) as never
    // Give the card header a measurable height so the reveal offset is exercised.
    const header = target.querySelector<HTMLElement>(
      'button[data-testid="acp-collapsible-toggle"]',
    )!
    ;(header as HTMLElement).getBoundingClientRect = (() => ({ height: 24 }) as DOMRect) as never

    const controller = AcpSessionOutlineRegistry.get('s1')!
    act(() => {
      controller.scrollToKey('m:c')
    })

    // scrollTop + (rowTop - containerTop) - (headerHeight + gap) = 0 + 500 - (24 + 8)
    // → the row's top lands just under the sticky header, accurate without a second click.
    expect(scroll.scrollTop).toBe(468)
    expect(controller.getActiveKey()).toBe('m:c')
  })
})

describe('ChatBody — compaction slot', () => {
  it('renders a running compaction card with status text', () => {
    const items: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'hi') },
      { kind: 'compaction', id: 'compaction:c1', compaction: { phase: 'running' } },
    ]
    const { container } = renderChat(makeSession('s-cmp', items))
    const card = container.querySelector<HTMLElement>('[data-testid="acp-compaction-card"]')
    expect(card).not.toBeNull()
    expect(card?.dataset['phase']).toBe('running')
    expect(card?.textContent).toContain('Compacting context')
  })

  it('renders the failure reason on a failed compaction', () => {
    const items: readonly TimelineItem[] = [
      { kind: 'compaction', id: 'compaction:c2', compaction: { phase: 'failed', reason: 'boom' } },
    ]
    const { container } = renderChat(makeSession('s-cmp2', items))
    const card = container.querySelector<HTMLElement>('[data-testid="acp-compaction-card"]')
    expect(card?.dataset['phase']).toBe('failed')
    expect(card?.textContent).toContain('boom')
  })

  it('shows the token change inline on a successful compaction', () => {
    const items: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c10',
        compaction: {
          phase: 'success',
          durationMs: 13_000,
          preTokens: 168_000,
          postTokens: 21_000,
        },
      },
    ]
    const { container } = renderChat(makeSession('s-cmp10', items))
    const tokens = container.querySelector<HTMLElement>('[data-testid="acp-compaction-tokens"]')
    expect(tokens?.textContent).toBe('168.0k → 21.0k tokens')
    const card = container.querySelector<HTMLElement>('[data-testid="acp-compaction-card"]')
    expect(card?.textContent).toContain('13s')
  })

  it('omits the token segment when the agent reported none or the run failed', () => {
    const successWithoutTokens: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c11',
        compaction: { phase: 'success', durationMs: 1_000 },
      },
    ]
    const { container } = renderChat(makeSession('s-cmp11', successWithoutTokens))
    expect(container.querySelector('[data-testid="acp-compaction-tokens"]')).toBeNull()

    const failed: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c12',
        compaction: {
          phase: 'failed',
          reason: 'boom',
          preTokens: 168_000,
          postTokens: 21_000,
        },
      },
    ]
    const { container: c2 } = renderChat(makeSession('s-cmp12', failed))
    expect(c2.querySelector('[data-testid="acp-compaction-tokens"]')).toBeNull()
  })

  it('shows a live stopwatch with estimated percent while running and freezes the total on settle', () => {
    const running: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c3',
        compaction: { phase: 'running', startedAt: Date.now() - 5_000 },
      },
    ]
    const { container } = renderChat(makeSession('s-cmp3', running))
    const timer = container.querySelector<HTMLElement>('[data-testid="acp-compaction-timer"]')
    // ~5s in against the 45s default → ~23%; assert the shape, not the value.
    expect(timer?.textContent).toMatch(/^\d{1,2}% · 5s$/)
    const bar = container.querySelector<HTMLElement>('[role="progressbar"]')
    expect(bar).not.toBeNull()
    const now = Number(bar?.getAttribute('aria-valuenow'))
    expect(now).toBeGreaterThan(0)
    expect(now).toBeLessThan(100)

    const settled: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c4',
        compaction: { phase: 'success', durationMs: 72_000 },
      },
    ]
    const { container: c2 } = renderChat(makeSession('s-cmp4', settled))
    const settledTimer = c2.querySelector<HTMLElement>('[data-testid="acp-compaction-timer"]')
    expect(settledTimer?.textContent).toBe('1:12')
    expect(c2.querySelector('[role="progressbar"]')).toBeNull()
  })

  it('paces the progress curve off the recorded estimate, not the fixed constant', () => {
    const card = (id: string, expectedDurationMs?: number): readonly TimelineItem[] => [
      {
        kind: 'compaction',
        id,
        compaction: {
          phase: 'running',
          startedAt: Date.now() - 10_000,
          ...(expectedDurationMs !== undefined ? { expectedDurationMs } : {}),
        },
      },
    ]
    const percentOf = (container: HTMLElement): number =>
      Number(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow'))
    // The curve is scaled so one expected duration lands at ~90%: the 10s record
    // here is deliberately not the 45s default, so the gap proves the bar
    // follows the recorded value (~90% after 10s) instead of the default (~40%).
    // Bands are loose on purpose — a slow render shifts the elapsed time, and
    // the point is the gap between the two curves, not the exact percentage.
    const estimated = renderChat(makeSession('s-cmp5', card('compaction:c5', 10_000)))
    const fixed = renderChat(makeSession('s-cmp6', card('compaction:c6')))
    expect(percentOf(estimated.container)).toBeGreaterThanOrEqual(88)
    expect(percentOf(estimated.container)).toBeLessThanOrEqual(92)
    expect(percentOf(fixed.container)).toBeGreaterThanOrEqual(38)
    expect(percentOf(fixed.container)).toBeLessThanOrEqual(42)
  })

  it('shows the fork action on an anchored successful card and dispatches afterCompaction', async () => {
    const commands: Array<{ id: string; args: unknown[] }> = []
    const inst = makeInstantiation(undefined, (id, ...args) => {
      commands.push({ id, args })
    })
    const items: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c-fork',
        compaction: { phase: 'success', forkAnchor: 'anchor-1' },
      },
    ]
    const { container } = render(
      <ServicesContext.Provider value={inst}>
        <ChatBody session={makeSession('s-fork', items, { forkSupported: true })} />
      </ServicesContext.Provider>,
    )
    const button = container.querySelector<HTMLButtonElement>('[data-testid="acp-compaction-fork"]')
    expect(button).not.toBeNull()
    await act(async () => {
      fireEvent.click(button!)
    })
    expect(commands).toEqual([
      {
        id: 'workbench.action.agent.forkSession',
        args: [{ sessionId: 's-fork', afterCompaction: 'anchor-1' }],
      },
    ])
  })

  it('hides the compaction fork action unless successful, anchored, forkable and writable', () => {
    const items: readonly TimelineItem[] = [
      {
        kind: 'compaction',
        id: 'compaction:c-hidden',
        compaction: { phase: 'success', forkAnchor: 'anchor-1' },
      },
    ]
    const cases = [
      { forkSupported: false },
      { forkSupported: true, readOnly: true },
      { forkSupported: true },
    ]
    const containers = cases.map((opts, index) => {
      if (index === 2) {
        return renderChat(
          makeSession(
            's-hidden-2',
            [
              {
                kind: 'compaction',
                id: 'compaction:c-hidden-2',
                compaction: { phase: 'success' },
              },
            ],
            opts,
          ),
        ).container
      }
      return renderChat(makeSession(`s-hidden-${index}`, items, opts)).container
    })
    for (const container of containers) {
      expect(container.querySelector('[data-testid="acp-compaction-fork"]')).toBeNull()
    }
  })
})

describe('ChatBody — side task affordances', () => {
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
  ]

  function makeSideTaskRow(
    sessionIdOnAgent: string,
    sideTaskOf: string,
    lastUsedAt: number,
    quoted = true,
  ): AcpSessionHistoryEntry {
    return {
      id: sessionIdOnAgent,
      agentId: 'fake',
      sessionIdOnAgent,
      title: `side ${sessionIdOnAgent}`,
      createdAt: lastUsedAt,
      lastUsedAt,
      sideTaskOf,
      ...(quoted ? { sideTaskQuote: `quote ${sessionIdOnAgent}` } : {}),
    }
  }

  function makeRow(sessionIdOnAgent: string, lastUsedAt: number): AcpSessionHistoryEntry {
    return {
      id: sessionIdOnAgent,
      agentId: 'fake',
      sessionIdOnAgent,
      title: `parent ${sessionIdOnAgent}`,
      createdAt: lastUsedAt,
      lastUsedAt,
    }
  }

  function makeHistory(entries: AcpSessionHistoryEntry[]): Partial<IAcpSessionHistoryServiceType> {
    return {
      entries: observableValue<readonly AcpSessionHistoryEntry[]>('t.sessionHistory', entries),
      get: (id: string) => entries.find((e) => e.sessionIdOnAgent === id),
    }
  }

  describe('context menu fork gating', () => {
    it('reports fork support when the agent supports fork and the chat is writable', () => {
      const setForkSupported = vi.fn()
      const inst = makeInstantiation(undefined, undefined, {
        widget: { setForkSupported },
      })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items, { forkSupported: true })} />
        </ServicesContext.Provider>,
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      expect(setForkSupported).toHaveBeenCalledWith(true)
    })

    it('reports no fork support in read-only (foreign) previews even when the agent forks', () => {
      const setForkSupported = vi.fn()
      const inst = makeInstantiation(undefined, undefined, {
        widget: { setForkSupported },
      })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items, { forkSupported: true })} readOnly />
        </ServicesContext.Provider>,
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      expect(setForkSupported).toHaveBeenCalledWith(false)
    })
  })

  describe('context menu automation gating', () => {
    it('reports automation when the session was started by a trigger', () => {
      const setSessionAutomation = vi.fn()
      const inst = makeInstantiation(undefined, undefined, {
        widget: { setSessionAutomation },
      })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody
            session={makeSession('s1', items, {
              automation: {
                triggerId: 'triage',
                triggerName: 'Triage',
                eventKey: 'swarm:1',
                runId: 'run-1',
              },
            })}
          />
        </ServicesContext.Provider>,
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      expect(setSessionAutomation).toHaveBeenCalledWith(true)
    })

    it('reports no automation for a manually created session', () => {
      const setSessionAutomation = vi.fn()
      const inst = makeInstantiation(undefined, undefined, {
        widget: { setSessionAutomation },
      })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items)} />
        </ServicesContext.Provider>,
      )

      fireEvent.contextMenu(slotEl(container, 'm:a'), { detail: 1 })
      expect(setSessionAutomation).toHaveBeenCalledWith(false)
    })
  })

  describe('SideTasksBar', () => {
    it('is hidden for a session without side tasks', () => {
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory([]) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items)} />
        </ServicesContext.Provider>,
      )
      expect(container.querySelector('[data-testid="acp-side-tasks-trigger"]')).toBeNull()
    })

    it('shows the parent chip, quote chip and side-tasks trigger on a nested side task', () => {
      const rows = [
        makeRow('s1', 4000),
        makeSideTaskRow('side-1', 's1', 1000),
        makeSideTaskRow('side-2', 's1', 2000),
        makeSideTaskRow('grand-1', 'side-1', 3000),
      ]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('side-1', items)} />
        </ServicesContext.Provider>,
      )
      const trigger = container.querySelector('[data-testid="acp-side-tasks-trigger"]')
      expect(trigger).not.toBeNull()
      // Only grand-1 hangs off side-1, so the trigger counts one child.
      expect(trigger?.textContent).toContain('(1)')
      expect(
        container
          .querySelector('[data-testid="acp-side-task-quote"]')
          ?.getAttribute('data-tooltip'),
      ).toBe('quote side-1')
      expect(container.querySelector('[data-testid="acp-side-task-parent"]')).not.toBeNull()
    })

    it('omits the parent chip when the parent row is gone', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('side-1', items)} />
        </ServicesContext.Provider>,
      )
      expect(container.querySelector('[data-testid="acp-side-task-parent"]')).toBeNull()
      // The quote chip is gated independently and still renders.
      expect(container.querySelector('[data-testid="acp-side-task-quote"]')).not.toBeNull()
    })

    it('omits the quote chip for a side task created without a selection', () => {
      const rows = [makeRow('s1', 4000), makeSideTaskRow('side-1', 's1', 1000, false)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('side-1', items)} />
        </ServicesContext.Provider>,
      )
      // The parent chip is gated on sideTaskOf alone, so it still renders.
      expect(container.querySelector('[data-testid="acp-side-task-parent"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="acp-side-task-quote"]')).toBeNull()
    })

    it('opens the picked side task in a right-split editor tab', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000), makeSideTaskRow('side-2', 's1', 2000)]
      const groups = new EditorGroupsService()
      const inst = makeInstantiation(undefined, undefined, {
        history: makeHistory(rows),
        groups,
      })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items)} />
        </ServicesContext.Provider>,
      )

      const trigger = container.querySelector<HTMLElement>(
        '[data-testid="acp-side-tasks-trigger"]',
      )!
      expect(trigger.textContent).toContain('(2)')

      fireEvent.click(trigger)
      const popover = container.querySelector('[data-testid="acp-side-tasks-popover"]')
      expect(popover).not.toBeNull()

      // Rows sort by lastUsedAt desc → side-2 first.
      const rowEls = [...container.querySelectorAll('[data-testid="acp-side-task-row"]')]
      expect(rowEls[0]?.textContent).toContain('side side-2')

      fireEvent.click(rowEls[0]!)

      // Popover closes, a right-split group is created and the tab for the
      // picked side task becomes its active editor.
      expect(container.querySelector('[data-testid="acp-side-tasks-popover"]')).toBeNull()
      expect(groups.groups.length).toBe(2)
      const active = groups.activeGroup.activeEditor
      expect(active).toBeInstanceOf(AcpSessionEditorInput)
      expect((active as AcpSessionEditorInput).sessionId).toBe('side-2')
    })
  })

  describe('side-task visual distinction', () => {
    it('marks the chat container of a side-task session with data-side-task', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('side-1', items)} />
        </ServicesContext.Provider>,
      )
      expect(
        container.querySelector('[data-testid="acp-chat"]')?.getAttribute('data-side-task'),
      ).toBe('true')
    })

    it('leaves a regular session chat unmarked', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', items)} />
        </ServicesContext.Provider>,
      )
      expect(
        container.querySelector('[data-testid="acp-chat"]')?.getAttribute('data-side-task'),
      ).toBeNull()
    })

    it('renders no empty-session hint for a blank side-task chat', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('side-1', [])} />
        </ServicesContext.Provider>,
      )
      expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).toBeNull()
      // The quote chip stays — it is the only top marker a fresh side task shows.
      expect(container.querySelector('[data-testid="acp-side-task-quote"]')).not.toBeNull()
    })

    it('keeps the empty-session hint for a blank regular chat', () => {
      const rows = [makeSideTaskRow('side-1', 's1', 1000)]
      const inst = makeInstantiation(undefined, undefined, { history: makeHistory(rows) })
      const { container } = render(
        <ServicesContext.Provider value={inst}>
          <ChatBody session={makeSession('s1', [])} />
        </ServicesContext.Provider>,
      )
      expect(container.querySelector('[data-testid="acp-empty-session-hint"]')).not.toBeNull()
    })
  })
})

describe('ChatBody — sub-agent keyboard navigation', () => {
  const userItem = (id: string, text: string): TimelineItem => ({
    kind: 'message',
    id,
    message: { id, role: 'user', text, blocks: [{ type: 'text', text }], streaming: false },
  })
  const navItems = (children: NonNullable<AcpToolCall['children']>): readonly TimelineItem[] => [
    userItem('u', 'top question'),
    { kind: 'toolCall', id: 'task', call: makeTaskCall('task', children) },
    { kind: 'message', id: 'a', message: makeMessage('a', 'after task') },
  ]

  const stickyEl = (container: HTMLElement, key: string): HTMLElement => {
    const el = container.querySelector<HTMLElement>(`[data-sticky-key="${key}"]`)
    if (!el) throw new Error(`no element for sticky key ${key}`)
    return el
  }
  const toggleCard = (container: HTMLElement, key: string): void => {
    act(() => {
      fireEvent.click(
        slotEl(container, key).querySelector('[data-testid="acp-collapsible-toggle"]')!,
      )
    })
  }

  it('Alt+J/K walk the visible rows — an expanded card descends into its children', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession(
        's-sub-nav',
        navItems([childMessage('sm1', 'sub one'), childMessage('sm2', 'sub two')]),
      ),
    )
    toggleCard(container, 't:task')
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).not.toBeNull()
    const userBarCard = container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!

    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    // Alt+J steps onto the first child of the expanded card, walks its siblings,
    // then continues at the next top-level item — the Explorer tree's rows.
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(slotEl(container, 't:task').className).not.toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(stickyEl(container, 't:task/m:sm2').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    // Clamp at the bottom end of the sequence instead of escaping it.
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)

    // Back up: last child → first child → the parent card's own row (a stop of
    // its own) → the sticky first-user bar, clamping there.
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(stickyEl(container, 't:task/m:sm2').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(userBarCard.className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(userBarCard.className).toContain(focusedClass)
  })

  it('Alt+H folds the focused card in place first, then steps out; Alt+L unfolds it again', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-fold-nav', navItems([childMessage('sm1', 'sub one')])),
    )
    toggleCard(container, 't:task')
    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })

    // Expanded card: the first Alt+H folds it and keeps the focus on its header…
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()
    // …only the second one steps out — there is no parent above the top level.
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    // Alt+L unfolds it in place, then a second Alt+L steps into the first child.
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).not.toBeNull()
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)

    // A sub-agent message folds the same way — fold in place, then step out to
    // the parent card.
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(
      stickyEl(container, 't:task/m:sm1')
        .querySelector('[data-testid="acp-collapsible-toggle"]')!
        .getAttribute('aria-expanded'),
    ).toBe('false')
    act(() => {
      widgetRef.current!.moveTimelineLevel('out')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    // Alt+L reopens the folded message — without it, Alt+H would strand it folded.
    const childToggle = (): HTMLElement =>
      stickyEl(container, 't:task/m:sm1').querySelector<HTMLElement>(
        '[data-testid="acp-collapsible-toggle"]',
      )!
    // Stepping in from the parent lands on the folded child without unfolding it…
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(childToggle().getAttribute('aria-expanded')).toBe('false')
    // …and only the next Alt+L unfolds it in place.
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(childToggle().getAttribute('aria-expanded')).toBe('true')
  })

  it('Alt+L on a folded card expands it in place; a second Alt+L steps in', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-expand', navItems([childMessage('sm1', 'sub one')])),
    )
    // kind 'other' starts collapsed under the default mode.
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()

    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    // Expanded in place — focus stays on the parent card.
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).not.toBeNull()
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
  })

  it('walks past a settled message that draws no row at all', () => {
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      {
        kind: 'message',
        id: 'empty',
        message: { id: 'empty', role: 'agent', text: '', blocks: [], streaming: false },
      },
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-sub-empty', items))
    // The slot renders nothing — a focus ring could never land on it.
    expect(container.querySelector('[data-timeline-key="m:empty"]')).toBeNull()

    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    // The invisible row is skipped, so the sticky first-user bar is next up.
    expect(
      container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!.className,
    ).toContain(focusedClass)
  })

  it('steps off a row that stops drawing instead of jumping to the timeline top', () => {
    const streaming: AcpMessage = {
      id: 'pending',
      role: 'agent',
      text: '',
      blocks: [],
      streaming: true,
    }
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      { kind: 'message', id: 'pending', message: streaming },
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
    ]
    const session = makeSession('s-sub-settle', items)
    const { container, widgetRef } = renderChatWithWidget(session)
    // An empty streaming card still draws a row (its caret), so it can hold focus…
    act(() => {
      fireEvent.click(slotEl(container, 'm:pending'))
    })
    expect(slotEl(container, 'm:pending').className).toContain(focusedClass)

    // …then the turn settles with nothing to show and the row stops drawing.
    act(() => {
      ;(session.timeline as ReturnType<typeof observableValue<readonly TimelineItem[]>>).set(
        [
          items[0]!,
          { kind: 'message', id: 'pending', message: { ...streaming, streaming: false } },
          items[2]!,
        ],
        undefined,
      )
    })
    expect(container.querySelector('[data-timeline-key="m:pending"]')).toBeNull()

    // The focus key still sits on that card — a step must move one row on, not
    // teleport to the end of the sequence.
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(
      container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!.className,
    ).toContain(focusedClass)
  })

  it('sticks to the bottom only when Alt+E lands on a top-level row', () => {
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
      {
        kind: 'toolCall',
        id: 'task',
        call: makeTaskCall('task', [childMessage('sm1', 'sub one')]),
      },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-sub-stick', items))

    // Folded, the trailing card is the last top-level row: "the newest content"
    // means following it, as before.
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
    expect(AcpChatViewStateCache.load('s-sub-stick')?.stuck).toBe(true)

    // Expanded, the last row is inside the card: reveal only — sticking the view
    // to the bottom would scroll the sub-timeline the user is inspecting away.
    toggleCard(container, 't:task')
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(AcpChatViewStateCache.load('s-sub-stick')?.stuck).toBe(false)
  })

  it('steps into the first child that draws a row', () => {
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      {
        kind: 'toolCall',
        id: 'task',
        call: makeTaskCall('task', [
          {
            kind: 'message',
            id: 'blank',
            message: { id: 'blank', role: 'agent', text: '', blocks: [], streaming: false },
          },
          childMessage('sm2', 'sub two'),
        ]),
      },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-sub-first', items))
    toggleCard(container, 't:task')
    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })

    // The blank first child draws nothing, so Alt+J lands on the next one…
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(stickyEl(container, 't:task/m:sm2').className).toContain(focusedClass)

    // …and so does Alt+L stepping in from the parent card.
    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:task/m:sm2').className).toContain(focusedClass)
  })

  it('leaves the children of a folded card out of the row walk', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-collapsed', navItems([childMessage('sm1', 'sub one')])),
    )
    // kind 'other' starts collapsed under the default mode — no sub timeline mounted.
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()

    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })
    act(() => {
      widgetRef.current!.moveTimeline('next')
    })
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    act(() => {
      widgetRef.current!.moveTimeline('prev')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
  })

  it('Alt+E/Alt+A land on the last/first visible row', () => {
    const items: readonly TimelineItem[] = [
      userItem('u', 'top question'),
      { kind: 'message', id: 'a', message: makeMessage('a', 'answer one') },
      {
        kind: 'toolCall',
        id: 'task',
        call: makeTaskCall('task', [
          childMessage('sm1', 'sub one'),
          childMessage('sm2', 'sub two'),
        ]),
      },
    ]
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-sub-last', items))
    const userBarCard = container.querySelector<HTMLElement>('[data-testid="acp-user-bar-card"]')!

    // Folded, the trailing task card is the last row on screen…
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    // …expanded, the last row is inside it.
    toggleCard(container, 't:task')
    act(() => {
      widgetRef.current!.moveTimeline('last')
    })
    expect(stickyEl(container, 't:task/m:sm2').className).toContain(focusedClass)

    // Alt+A reaches the sticky first-user bar from inside the sub-timeline too.
    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    expect(userBarCard.className).toContain(focusedClass)
  })

  it('copies the focused sub-agent message text', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession(
        's-sub-copy',
        navItems([childMessage('sm1', 'sub one'), childToolCall('sc1', 'Read')]),
      ),
    )
    toggleCard(container, 't:task')
    act(() => {
      fireEvent.click(slotEl(container, 't:task'))
    })
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(widgetRef.current!.getFocusedText()).toBe('sub one')
  })

  it('marks a clicked sub-agent message as focused', () => {
    const { container } = renderChat(
      makeSession('s-sub-click', navItems([childMessage('sm1', 'sub one')])),
    )
    toggleCard(container, 't:task')
    const child = stickyEl(container, 't:task/m:sm1')
    expect(child.className).not.toContain(focusedClass)
    act(() => {
      fireEvent.click(child)
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(slotEl(container, 't:task').className).not.toContain(focusedClass)
  })

  it('pulls focus back to the parent key when the focused child folds away', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-fold', navItems([childMessage('sm1', 'sub one')])),
    )
    toggleCard(container, 't:task')
    act(() => {
      fireEvent.click(stickyEl(container, 't:task/m:sm1'))
    })
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)

    // Chevron fold: the child unmounts, focus converges to the parent card.
    toggleCard(container, 't:task')
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()
    expect(slotEl(container, 't:task').className).toContain(focusedClass)

    // Re-expand, focus the child again, then fold everything via Ctrl+Alt+F.
    toggleCard(container, 't:task')
    act(() => {
      fireEvent.click(stickyEl(container, 't:task/m:sm1'))
    })
    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
  })

  it('persists a composite focusedKey and restores it while the parent stays expanded', () => {
    const items = navItems([childMessage('sm1', 'sub one')])
    const first = renderChatWithWidget(makeSession('s-sub-restore', items))
    toggleCard(first.container, 't:task')
    act(() => {
      fireEvent.click(stickyEl(first.container, 't:task/m:sm1'))
    })
    first.unmount()

    expect(AcpChatViewStateCache.load('s-sub-restore')?.focusedKey).toBe('t:task/m:sm1')

    const second = renderChat(makeSession('s-sub-restore', items))
    expect(stickyEl(second.container, 't:task/m:sm1').className).toContain(focusedClass)
  })

  it('falls back to the parent key on restore when the parent is collapsed', () => {
    const items = navItems([childMessage('sm1', 'sub one')])
    AcpChatViewStateCache.save('s-sub-restore-folded', {
      scrollTop: 0,
      stuck: true,
      focusedKey: 't:task/m:sm1',
      // No overrides: kind 'other' resolves collapsed under the default mode.
      collapse: { mode: 'default', overrides: [], openSubagent: null },
    })
    const { container } = renderChat(makeSession('s-sub-restore-folded', items))
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()
    expect(slotEl(container, 't:task').className).toContain(focusedClass)
  })

  // Repro for the reported outline bug: a folded card does not mount its body
  // (CollapsibleSlot), so a nested target has no DOM node to land on — revealing
  // it from the Outline silently left the card folded and the picked row hidden.
  // The reveal must unfold every blocking ancestor on the way in, like clicking a
  // symbol inside a folded region in a code editor.
  it('expands folded ancestors when the outline reveals a nested item', () => {
    const { container } = renderChatWithWidget(
      makeSession('s-sub-reveal', navItems([childMessage('sm1', 'sub one')])),
    )
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()

    const controller = AcpSessionOutlineRegistry.get('s-sub-reveal')!
    act(() => {
      controller.scrollToKey('t:task/m:sm1')
    })

    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).not.toBeNull()
    expect(stickyEl(container, 't:task/m:sm1').className).toContain(focusedClass)
    expect(controller.getActiveKey()).toBe('t:task/m:sm1')
  })

  it('expands the whole ancestor chain of a deeply nested target', () => {
    const nestedTask = {
      kind: 'toolCall',
      id: 'sub',
      call: makeTaskCall('sub', [childMessage('sm2', 'deep one')]),
    } as const
    const { container } = renderChatWithWidget(
      makeSession('s-sub-deep', navItems([childMessage('sm1', 'sub one'), nestedTask])),
    )
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()

    const controller = AcpSessionOutlineRegistry.get('s-sub-deep')!
    act(() => {
      controller.scrollToKey('t:task/t:sub/m:sm2')
    })

    expect(stickyEl(container, 't:task/m:sm1')).toBeTruthy()
    expect(stickyEl(container, 't:task/t:sub/m:sm2').className).toContain(focusedClass)
  })

  // A stale key (the card is gone) must not expand anything on its way — there is
  // no target to reveal, so the timeline's fold state stays as the user left it.
  it('leaves the fold state alone when the revealed key is stale', () => {
    const { container } = renderChatWithWidget(
      makeSession('s-sub-stale', navItems([childMessage('sm1', 'sub one')])),
    )
    const controller = AcpSessionOutlineRegistry.get('s-sub-stale')!
    act(() => {
      controller.scrollToKey('t:gone/m:sm1')
    })
    expect(container.querySelector('[data-testid="acp-subagent-timeline"]')).toBeNull()
  })
})

describe('ChatBody — one sub-agent card open at a time', () => {
  // Two Task cards so "opening a second one" has a first one to close. Both carry
  // a child message, which is what makes them sub-agent cards.
  const twoTasks = (): readonly TimelineItem[] => [
    { kind: 'toolCall', id: 'a', call: makeTaskCall('a', [childMessage('ma', 'from a')]) },
    { kind: 'toolCall', id: 'b', call: makeTaskCall('b', [childMessage('mb', 'from b')]) },
  ]
  const timelineOf = (container: HTMLElement): number =>
    container.querySelectorAll('[data-testid="acp-subagent-timeline"]').length

  it('folds the previously opened card when another one is opened', () => {
    const { container } = renderChatWithWidget(makeSession('s-sub-exclusive', twoTasks()))

    toggleCard(container, 't:a')
    expect(stickyEl(container, 't:a/m:ma')).toBeTruthy()

    toggleCard(container, 't:b')
    expect(timelineOf(container)).toBe(1)
    expect(stickyEl(container, 't:b/m:mb')).toBeTruthy()
    expect(collapseToggle(slotEl(container, 't:a')).getAttribute('aria-expanded')).toBe('false')
  })

  it('批量折叠同时关闭父卡，重开父卡后子卡仍保持折叠', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-batch-collapse', [
        { kind: 'toolCall', id: 'a', call: makeTaskCall('a', [childToolCall('sub', 'read')]) },
      ]),
    )
    toggleCard(container, 't:a')
    toggleStickyCard(container, 't:a/t:sub')
    expect(collapseToggle(stickyEl(container, 't:a/t:sub')).getAttribute('aria-expanded')).toBe(
      'true',
    )

    act(() => {
      widgetRef.current!.setSlotCollapsed(
        new Map([
          ['t:a', true],
          ['t:a/t:sub', true],
        ]),
      )
    })
    expect(collapseToggle(slotEl(container, 't:a')).getAttribute('aria-expanded')).toBe('false')
    expect(timelineOf(container)).toBe(0)

    toggleCard(container, 't:a')
    expect(collapseToggle(stickyEl(container, 't:a/t:sub')).getAttribute('aria-expanded')).toBe(
      'false',
    )
  })

  it('expandSlotTemporarily opens a folded message and restores the fold', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-message-image-expand', [
        { kind: 'message', id: 'a', message: makeMessage('a', 'hello') },
      ]),
    )
    toggleCard(container, 'm:a')
    expect(collapseToggle(slotEl(container, 'm:a')).getAttribute('aria-expanded')).toBe('false')

    let restore: () => void = () => {}
    act(() => {
      restore = widgetRef.current!.expandSlotTemporarily('m:a')
    })
    expect(collapseToggle(slotEl(container, 'm:a')).getAttribute('aria-expanded')).toBe('true')
    expect(
      slotEl(container, 'm:a').querySelector('[data-testid="acp-collapsible-body"]'),
    ).not.toBeNull()

    act(() => restore())
    expect(collapseToggle(slotEl(container, 'm:a')).getAttribute('aria-expanded')).toBe('false')
  })

  it('folds only itself when the open card is toggled again', () => {
    const { container } = renderChatWithWidget(makeSession('s-sub-toggle-off', twoTasks()))

    toggleCard(container, 't:a')
    toggleCard(container, 't:a')
    expect(timelineOf(container)).toBe(0)
  })

  it('keeps a single sub-agent card open in the "expand all" mode', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-expanded-mode', twoTasks()),
    )
    toggleCard(container, 't:a')

    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    act(() => {
      widgetRef.current!.cycleCollapseMode() // expanded
    })

    // 'expanded' opens everything except sub-agent cards: the one you had open
    // comes back, the other stays folded.
    expect(timelineOf(container)).toBe(1)
    expect(stickyEl(container, 't:a/m:ma')).toBeTruthy()
  })

  it('opens no sub-agent card at all when the mode is cycled to expanded', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-expanded-none', twoTasks()),
    )
    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    act(() => {
      widgetRef.current!.cycleCollapseMode() // expanded
    })
    expect(timelineOf(container)).toBe(0)
  })

  it('folds the open card on "collapse all", and hands it back on the next mode', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-collapse-all', twoTasks()),
    )
    toggleCard(container, 't:a')

    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    expect(timelineOf(container)).toBe(0)

    act(() => {
      widgetRef.current!.cycleCollapseMode() // expanded
    })
    expect(stickyEl(container, 't:a/m:ma')).toBeTruthy()
  })

  it('persists the open card (and no override for it) across a remount', () => {
    const items = twoTasks()
    const first = renderChatWithWidget(makeSession('s-sub-exclusive-restore', items))
    toggleCard(first.container, 't:a')
    first.unmount()

    const saved = AcpChatViewStateCache.load('s-sub-exclusive-restore')?.collapse
    expect(saved?.openSubagent).toBe('t:a')
    expect(saved?.overrides.some(([key]) => key === 't:a')).toBe(false)

    const second = renderChat(makeSession('s-sub-exclusive-restore', items))
    expect(stickyEl(second.container, 't:a/m:ma')).toBeTruthy()
  })

  it('designates the card Alt+L unfolds, closing the one open before it', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-exclusive-altl', twoTasks()),
    )
    toggleCard(container, 't:a')

    act(() => {
      fireEvent.click(slotEl(container, 't:b'))
    })
    act(() => {
      widgetRef.current!.moveTimelineLevel('in')
    })
    expect(stickyEl(container, 't:b/m:mb')).toBeTruthy()
    expect(timelineOf(container)).toBe(1)
  })

  it('designates the card an outline reveal unfolds, closing the one open before it', () => {
    const { container } = renderChatWithWidget(makeSession('s-sub-exclusive-reveal', twoTasks()))
    toggleCard(container, 't:a')

    const controller = AcpSessionOutlineRegistry.get('s-sub-exclusive-reveal')!
    act(() => {
      controller.scrollToKey('t:b/m:mb')
    })

    expect(stickyEl(container, 't:b/m:mb').className).toContain(focusedClass)
    expect(timelineOf(container)).toBe(1)
  })

  // The exclusivity rule counts *cards*, not everything that can fold: a nested
  // card lives inside an open one, so treating it as a card would fold the very
  // parent the user opened to reach it.
  it('does not fold the parent card when a nested card inside it is opened', () => {
    const nested = childToolCall('sub', 'nested read')
    const { container } = renderChatWithWidget(
      makeSession('s-sub-exclusive-nested', [
        { kind: 'toolCall', id: 'a', call: makeTaskCall('a', [nested]) },
      ]),
    )
    toggleCard(container, 't:a')
    toggleStickyCard(container, 't:a/t:sub')

    expect(timelineOf(container)).toBe(1)
    expect(collapseToggle(stickyEl(container, 't:a/t:sub')).getAttribute('aria-expanded')).toBe(
      'true',
    )
  })

  it('prefers a card opened while "collapse all" is on over the remembered one', () => {
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-sub-collapsed-pick', twoTasks()),
    )
    toggleCard(container, 't:a')

    act(() => {
      widgetRef.current!.cycleCollapseMode() // collapsed
    })
    expect(timelineOf(container)).toBe(0)

    // Clicking still works under "collapse all" — it is the mode's baseline that
    // folds everything, not a lock on the cards.
    toggleCard(container, 't:b')
    expect(stickyEl(container, 't:b/m:mb')).toBeTruthy()

    act(() => {
      widgetRef.current!.cycleCollapseMode() // expanded
    })
    expect(timelineOf(container)).toBe(1)
    expect(stickyEl(container, 't:b/m:mb')).toBeTruthy()
  })

  // A rewind or fork can take away the card the designation points at. Rendering
  // nothing open is the whole fallout — no stale fold state, no dead slot the user
  // has to clear before another card will open.
  it('renders nothing open when the remembered card is gone, and still opens another', () => {
    AcpChatViewStateCache.save('s-sub-gone-designation', {
      scrollTop: 0,
      stuck: true,
      focusedKey: null,
      collapse: { mode: 'default', overrides: [], openSubagent: 't:gone' },
    })
    const { container } = renderChatWithWidget(makeSession('s-sub-gone-designation', twoTasks()))
    expect(timelineOf(container)).toBe(0)

    toggleCard(container, 't:b')
    expect(timelineOf(container)).toBe(1)
    expect(stickyEl(container, 't:b/m:mb')).toBeTruthy()
  })
})

describe('ChatBody — memory-trimmed message bodies', () => {
  const items: readonly TimelineItem[] = [
    {
      kind: 'message',
      id: 't',
      message: { ...makeMessage('t', 'the surviving opening'), memoryTrimmed: true },
    },
    { kind: 'message', id: 'n', message: makeMessage('n', 'untouched reply') },
  ]

  it('marks the body as a surviving preview rather than passing the notice off as the message', () => {
    // The whole point of the marker: a reader scrolling back must not mistake a
    // clamped old reply for the complete one, and the notice must never be what
    // the message itself says.
    const { container, getByTestId } = renderChat(makeSession('s1', items))

    expect(getByTestId('acp-message-memory-trimmed').textContent).toBe(memoryTrimmedNotice())
    // The preview is still there — the notice explains it, it does not replace it.
    expect(slotEl(container, 'm:t').textContent).toContain('the surviving opening')
  })

  it('leaves an untouched message unmarked', () => {
    const { container } = renderChat(makeSession('s1', items))
    const untouched = slotEl(container, 'm:n')
    expect(untouched.querySelector('[data-testid="acp-message-memory-trimmed"]')).toBeNull()
    expect(untouched.textContent).toContain('untouched reply')
  })
})

describe('ChatBody — selected card follows the viewport while scrolling', () => {
  const FOLLOW_KEY = 'acp.timeline.followSelectionOnScroll'
  const items: readonly TimelineItem[] = [
    { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
    { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
    { kind: 'message', id: 'c', message: makeMessage('c', 'third') },
  ]

  let pendingFrames: Map<number, FrameRequestCallback>
  let nextFrameId: number

  function mockRect(top: number, bottom: number, left = 0, right = 500): DOMRect {
    return {
      x: left,
      y: top,
      top,
      bottom,
      left,
      right,
      width: right - left,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect
  }

  function prepareViewport(container: HTMLElement): HTMLElement {
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    scroll.getBoundingClientRect = () => mockRect(0, 300)
    return scroll
  }

  function placeCards(
    container: HTMLElement,
    positions: Record<string, readonly [number, number]>,
  ): void {
    for (const [key, [top, bottom]] of Object.entries(positions)) {
      slotEl(container, key).getBoundingClientRect = () => mockRect(top, bottom)
    }
  }

  function scrollBy(container: HTMLElement, delta: number): void {
    const scroll = scrollEl(container)
    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: 120 })
      scroll.scrollTop += delta
      fireEvent.scroll(scroll)
    })
  }

  function flushFramesFrom(mark: number): void {
    const batch = [...pendingFrames.entries()].filter(([id]) => id >= mark)
    for (const [id] of batch) pendingFrames.delete(id)
    if (batch.length === 0) return
    act(() => {
      for (const [, callback] of batch) callback(0)
    })
  }

  function pendingCountFrom(mark: number): number {
    return [...pendingFrames.keys()].filter((id) => id >= mark).length
  }

  beforeEach(() => {
    pendingFrames = new Map()
    nextFrameId = 1
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++
      pendingFrames.set(id, callback)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingFrames.delete(id)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the selection unchanged when the setting is off', () => {
    const { container } = renderChat(makeSession('s-follow-off', items))
    prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    scrollBy(container, 120)
    expect(pendingCountFrom(mark)).toBe(0)
    flushFramesFrom(mark)

    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
    expect(slotEl(container, 'm:b').className).not.toContain(focusedClass)
  })

  it('selects the top visible card on manual scroll without moving scrollTop or stealing focus', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container } = renderChat(makeSession('s-follow-on', items), {
      config: config.service,
    })
    const scroll = prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    expect(document.activeElement).toBe(scroll)
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    scrollBy(container, 120)
    const scrollTopAfterUserScroll = scroll.scrollTop
    flushFramesFrom(mark)

    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
    expect(slotEl(container, 'm:a').className).not.toContain(focusedClass)
    expect(scroll.scrollTop).toBe(scrollTopAfterUserScroll)
    expect(document.activeElement).toBe(scroll)
    expect(AcpChatViewStateCache.load('s-follow-on')?.focusedKey).toBe('m:b')
    expect(AcpSessionOutlineRegistry.get('s-follow-on')?.getActiveKey()).toBe('m:b')
  })

  it('throttles a burst of scroll events into one frame using the latest viewport', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container } = renderChat(makeSession('s-follow-burst', items), {
      config: config.service,
    })
    const scroll = prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    placeCards(container, {
      'm:a': [-260, -210],
      'm:b': [-200, -110],
      'm:c': [20, 130],
    })

    const mark = nextFrameId
    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: 100 })
      scroll.scrollTop += 40
      fireEvent.scroll(scroll)
      scroll.scrollTop += 40
      fireEvent.scroll(scroll)
    })
    expect(pendingCountFrom(mark)).toBe(1)
    flushFramesFrom(mark)

    expect(slotEl(container, 'm:c').className).toContain(focusedClass)
  })

  it('keeps an explicit selection locked through programmatic scroll until the next wheel', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-follow-lock', items), {
      config: config.service,
    })
    const scroll = prepareViewport(container)
    act(() => {
      widgetRef.current!.moveTimeline('first')
    })
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    act(() => {
      scroll.scrollTop = 200
      fireEvent.scroll(scroll)
    })
    expect(pendingCountFrom(mark)).toBe(0)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)

    scrollBy(container, 120)
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })

  it('locks after an outline jump so later programmatic scroll does not override it', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container } = renderChat(makeSession('s-follow-outline', items), {
      config: config.service,
    })
    prepareViewport(container)
    const controller = AcpSessionOutlineRegistry.get('s-follow-outline')!
    act(() => {
      controller.scrollToKey('m:b')
    })
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)

    placeCards(container, {
      'm:a': [10, 120],
      'm:b': [130, 240],
      'm:c': [250, 360],
    })
    const mark = nextFrameId
    act(() => {
      fireEvent.scroll(scrollEl(container))
    })
    expect(pendingCountFrom(mark)).toBe(0)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)

    scrollBy(container, 120)
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
  })

  it('follows confirmed scroll commands and keeps the lock on a no-op command', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-follow-cmd', items), {
      config: config.service,
    })
    const scroll = prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    act(() => {
      widgetRef.current!.scrollTimeline('down')
    })
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)

    // `top` cannot move a viewport already at 0, so it must not unlock.
    act(() => {
      fireEvent.click(slotEl(container, 'm:b'))
    })
    scroll.scrollTop = 0
    placeCards(container, {
      'm:a': [10, 120],
      'm:b': [130, 240],
      'm:c': [250, 360],
    })
    const noopMark = nextFrameId
    act(() => {
      widgetRef.current!.scrollTimeline('top')
    })
    expect(pendingCountFrom(noopMark)).toBe(0)
    act(() => {
      scroll.scrollTop = 20
      fireEvent.scroll(scroll)
    })
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })

  it('does not let a programmatic reveal-last scroll override the selection', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const revealItems: readonly TimelineItem[] = [
      { kind: 'message', id: 'a', message: makeMessage('a', 'first') },
      { kind: 'message', id: 'b', message: makeMessage('b', 'second') },
    ]
    const { container, widgetRef } = renderChatWithWidget(
      makeSession('s-follow-programmatic', revealItems),
      { config: config.service },
    )
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    scroll.scrollTop = 4700
    act(() => {
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s-follow-programmatic')?.stuck).toBe(true)

    placeCards(container, { 'm:a': [-400, -300], 'm:b': [600, 700] })
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    ;(scroll as HTMLElement).getBoundingClientRect = () => mockRect(0, 300)
    const target = container.querySelector<HTMLElement>('[data-sticky-key="m:b"]')!
    target.getBoundingClientRect = () => mockRect(-2000, -1900)
    const header = target.querySelector<HTMLElement>(
      'button[data-testid="acp-collapsible-toggle"]',
    )!
    header.getBoundingClientRect = () =>
      ({
        x: 0,
        y: -2000,
        top: -2000,
        bottom: -1976,
        left: 0,
        right: 100,
        width: 100,
        height: 24,
        toJSON: () => ({}),
      }) as DOMRect

    const mark = nextFrameId
    act(() => {
      widgetRef.current!.focusTimeline({ revealLastItem: true })
    })
    expect(scroll.scrollTop).not.toBe(4700)
    act(() => {
      fireEvent.scroll(scroll)
    })
    flushFramesFrom(mark)

    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
  })

  it('cancels a pending follow frame when the setting is turned off mid-scroll', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container } = renderChat(makeSession('s-follow-toggle', items), {
      config: config.service,
    })
    prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    scrollBy(container, 120)
    expect(pendingCountFrom(mark)).toBe(1)
    act(() => {
      config.set(FOLLOW_KEY, false)
    })
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)

    const offMark = nextFrameId
    scrollBy(container, 120)
    expect(pendingCountFrom(offMark)).toBe(0)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)
  })

  it('pauses while card Vim is active', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const { container, widgetRef } = renderChatWithWidget(makeSession('s-follow-vim', items), {
      config: config.service,
    })
    prepareViewport(container)
    act(() => {
      fireEvent.click(slotEl(container, 'm:a'))
    })
    act(() => {
      expect(widgetRef.current!.enterCardVim('visual')).toBe(true)
    })
    placeCards(container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })

    const mark = nextFrameId
    scrollBy(container, 120)
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:a').className).toContain(focusedClass)

    act(() => {
      widgetRef.current!.exitCardVim()
    })
    scrollBy(container, 120)
    flushFramesFrom(mark)
    expect(slotEl(container, 'm:b').className).toContain(focusedClass)
  })

  it('does not broadcast viewport-follow selections to another split of the same session', () => {
    const config = createTestConfig({ [FOLLOW_KEY]: true })
    const session = makeSession('s-follow-split', items)
    const left = renderChatWithWidget(session, { config: config.service })
    const right = renderChatWithWidget(session, { config: config.service })

    act(() => {
      fireEvent.click(slotEl(left.container, 'm:a'))
    })
    expect(slotEl(right.container, 'm:a').className).toContain(focusedClass)

    prepareViewport(left.container)
    placeCards(left.container, {
      'm:a': [-80, -10],
      'm:b': [10, 120],
      'm:c': [130, 240],
    })
    const mark = nextFrameId
    scrollBy(left.container, 120)
    flushFramesFrom(mark)

    expect(slotEl(left.container, 'm:b').className).toContain(focusedClass)
    expect(slotEl(right.container, 'm:a').className).toContain(focusedClass)
    expect(slotEl(right.container, 'm:b').className).not.toContain(focusedClass)

    act(() => {
      fireEvent.click(slotEl(right.container, 'm:c'))
    })
    expect(slotEl(left.container, 'm:c').className).toContain(focusedClass)
    expect(slotEl(right.container, 'm:c').className).toContain(focusedClass)
  })
})

// Regression: in onlyMessage (the shipped default) the streaming thought sits
// at the tail but is filtered out, so every chunk refreshes the bottom
// `TimelineHiddenActivity` row and re-runs the bottom-pin effect. Wheeling up
// used to be undone either by an already-scheduled scrollToBottomStable frame
// or by the 32px stick threshold keeping the follow armed on a slight scroll.
describe('ChatBody — upward wheel detaches bottom follow while the hidden tail streams', () => {
  let pendingFrames: Map<number, FrameRequestCallback>
  let nextFrameId: number

  function makeThought(text: string): AcpMessage {
    return {
      id: 'm:t',
      role: 'thought',
      text,
      blocks: [{ type: 'text', text }],
      streaming: true,
    }
  }

  function setup(id: string, scrollTop = 1700) {
    const initial: readonly TimelineItem[] = [
      {
        kind: 'message',
        id: 'm:u',
        message: {
          id: 'm:u',
          role: 'user',
          text: 'hello',
          blocks: [{ type: 'text', text: 'hello' }],
          streaming: false,
        },
      },
      { kind: 'message', id: 'm:a', message: makeMessage('m:a', 'reply') },
      { kind: 'message', id: 'm:t', message: makeThought('pondering') },
    ]
    const session = makeSession(id, initial, { status: 'running' })
    session.setCollapseMode('onlyMessage')
    const { container } = renderChat(session)
    const scroll = scrollEl(container)
    Object.defineProperty(scroll, 'clientHeight', { value: 300, configurable: true })
    Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true })
    scroll.scrollTop = scrollTop
    const setThought = (text: string): void => {
      const timeline = session.timeline as ISettableObservable<readonly TimelineItem[]>
      act(() => {
        timeline.set(
          [...initial.slice(0, 2), { kind: 'message', id: 'm:t', message: makeThought(text) }],
          undefined,
        )
      })
    }
    return { container, scroll, setThought }
  }

  function flushPendingFrames(): void {
    const batch = [...pendingFrames.values()]
    pendingFrames.clear()
    if (batch.length === 0) return
    act(() => {
      for (const callback of batch) callback(0)
    })
  }

  beforeEach(() => {
    pendingFrames = new Map()
    nextFrameId = 1
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++
      pendingFrames.set(id, callback)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingFrames.delete(id)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('cancels an already-scheduled bottom-pin frame when the user wheels up', () => {
    const { scroll, setThought } = setup('s-only-stream-race')

    // A streaming chunk re-arms the bottom-pin effect and schedules its next frame.
    setThought('pondering longer')
    expect(scroll.scrollTop).toBe(2000)
    expect(pendingFrames.size).toBeGreaterThan(0)

    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: -120 })
      scroll.scrollTop = 1200
      fireEvent.scroll(scroll)
    })
    flushPendingFrames()

    expect(scroll.scrollTop).toBe(1200)
    expect(AcpChatViewStateCache.load('s-only-stream-race')?.stuck).toBe(false)
  })

  it('does not reset a slight upward wheel inside the stick threshold on the next chunk', () => {
    const { scroll, setThought } = setup('s-only-stream-slight')

    // 12px up: still within STICK_THRESHOLD_PX (32), but the user has moved away.
    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: -12 })
      scroll.scrollTop = 1688
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s-only-stream-slight')?.stuck).toBe(false)

    setThought('pondering even longer')
    flushPendingFrames()

    expect(scroll.scrollTop).toBe(1688)
  })

  it('re-arms bottom follow after wheeling back down to the bottom', () => {
    const { scroll, setThought } = setup('s-only-stream-rearm')

    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: -12 })
      scroll.scrollTop = 1688
      fireEvent.scroll(scroll)
    })
    setThought('pondering even longer')

    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: 120 })
      scroll.scrollTop = 1700
      fireEvent.scroll(scroll)
    })
    expect(AcpChatViewStateCache.load('s-only-stream-rearm')?.stuck).toBe(true)

    setThought('pondering yet again')
    expect(scroll.scrollTop).toBe(2000)
  })

  it('keeps following when the content is not scrollable yet', () => {
    const { scroll, setThought } = setup('s-only-stream-short', 0)
    Object.defineProperty(scroll, 'scrollHeight', { value: 200, configurable: true })

    act(() => {
      fireEvent.wheel(scroll, { deltaX: 0, deltaY: -12 })
    })
    setThought('pondering after growing')

    expect(scroll.scrollTop).toBe(200)
  })
})

describe('ChatBody — message throughput in header row', () => {
  it('renders settled throughput inside the collapse header and keeps it visible when collapsed', () => {
    const settled: AcpMessage = {
      ...makeMessage('a', 'answer'),
      metrics: { ttftMs: 800, genMs: 3000, estimatedTokens: 60, tokensPerSecond: 20 },
    }
    const session = makeSession('s-throughput-header', [
      { kind: 'message', id: 'a', message: settled },
    ])
    const { container } = renderChat(session)
    const slot = slotEl(container, 'm:a')
    const toggle = collapseToggle(slot)
    const badge = toggle.querySelector<HTMLElement>('[data-testid="acp-message-throughput"]')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toContain('20')
    expect(badge!.textContent).toContain('tok/s')

    act(() => {
      fireEvent.click(toggle)
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.querySelector('[data-testid="acp-message-throughput"]')).not.toBeNull()
    expect(slot.querySelector('footer [data-testid="acp-message-throughput"]')).toBeNull()
  })

  it('renders a pure-thought segment speed on the thought message header', () => {
    const thought: AcpMessage = {
      ...makeMessage('t1', 'thinking'),
      role: 'thought',
      metrics: { ttftMs: 0, genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 },
    }
    const session = makeSession('s-throughput-thought', [
      { kind: 'message', id: 't1', message: thought },
    ])
    const { container } = renderChat(session)
    const toggle = collapseToggle(slotEl(container, 'm:t1'))
    expect(toggle.querySelector('[data-testid="acp-message-throughput"]')?.textContent).toContain(
      '8',
    )
  })

  it('does not render throughput for a user message even if metrics exist', () => {
    const user: AcpMessage = {
      ...makeMessage('u1', 'question'),
      role: 'user',
      metrics: { ttftMs: 0, genMs: 500, estimatedTokens: 4, tokensPerSecond: 8 },
    }
    const session = makeSession('s-throughput-user', [{ kind: 'message', id: 'u1', message: user }])
    const { container } = renderChat(session)
    const slot = slotEl(container, 'm:u1')
    expect(slot.querySelector('[data-testid="acp-message-throughput"]')).toBeNull()
  })
})
